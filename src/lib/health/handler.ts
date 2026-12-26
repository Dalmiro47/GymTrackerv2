// server-only: src/lib/health/handler.ts
import { isValidAccessKey, readKeyConfig, unauthorized, type AuthDeps } from '../mcp/auth';
import { createRequestLimiter, type RequestLimits } from '../mcp/limits';
import { berlinYmd } from '../mcp/week';
import {
  buildConfigResponse,
  buildStatusUpdate,
  dropsByGroup,
  groupsSucceeded,
  isFieldEnabled,
  parseSyncConfig,
  parseSyncStatus,
  syncConfigPath,
  syncStatusPath,
  type IngestError,
} from './config';
import { datesToRead, parseHealthEntries, planDayWrites } from './ingest';

/** The largest body the route reads, in bytes. The Shortcut sends well under 1 KB. */
export const MAX_BODY_BYTES = 4096;
/** The header that carries HEALTH_INGEST_KEY. The key is never read from the URL. */
export const INGEST_KEY_HEADER = 'x-ingest-key';

export type HealthWriteDocRef = { readonly path: string };

type HealthSnapshot = { data(): Record<string, unknown> | undefined };
export type HealthReadDocRef = HealthWriteDocRef & { get(): Promise<HealthSnapshot> };

/** The slice of the Admin SDK's Firestore the config route may use: one doc read, no write. */
export type HealthReadDb = { doc(path: string): HealthReadDocRef };

/** The write that records an error: a merge. No create, update or delete exists here. */
export type HealthWriteBatch = {
  set(ref: HealthWriteDocRef, data: Record<string, unknown>, options: { merge: true }): unknown;
  commit(): Promise<unknown>;
};

/** One ingest: reads the stored days before today, then merges the days and the status. */
export type HealthTransaction = {
  get(ref: HealthReadDocRef): Promise<HealthSnapshot>;
  set(ref: HealthWriteDocRef, data: Record<string, unknown>, options: { merge: true }): unknown;
};

/** The slice of the Admin SDK's Firestore the ingest route may use. `adminDb()` satisfies it. */
export type HealthWriteDb = HealthReadDb & {
  batch(): HealthWriteBatch;
  runTransaction<T>(fn: (tx: HealthTransaction) => Promise<T>): Promise<T>;
};

/**
 * What the route needs from outside. The route file passes the real env and Admin
 * SDK; tests pass fakes, so they never load an env file or reach Firestore.
 */
export type HealthIngestDeps = AuthDeps & {
  /** Called only after auth passed. */
  db: () => HealthWriteDb;
  /** The Admin SDK's `FieldValue.serverTimestamp()`; stamps `updatedAt`. */
  serverTimestamp: () => unknown;
  now?: () => Date;
  limits?: RequestLimits;
  /** The longest an error answer waits for its code to be recorded. */
  recordTimeoutMs?: number;
};

/** What the config route needs from outside. */
export type HealthConfigDeps = AuthDeps & {
  /** Called only after auth passed. */
  db: () => HealthReadDb;
  now?: () => Date;
  limits?: RequestLimits;
};

const DEFAULT_LIMITS: RequestLimits = { perMinute: 10, perHour: 60 };
const RECORD_TIMEOUT_MS = 3_000;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

/** The owner uid when `x-ingest-key` is right (constant-time check), else null. The uid comes from env. */
function authorizeIngest(req: Request, deps: AuthDeps): string | null {
  const config = readKeyConfig(deps, { keyVar: 'HEALTH_INGEST_KEY', tag: 'health' });
  if (!config || !isValidAccessKey(req.headers.get(INGEST_KEY_HEADER), config.accessKey)) return null;
  return config.ownerUid;
}

/**
 * Best effort: stores the code and time of a failed request in the status doc. It never
 * throws and never waits longer than the timeout, so it cannot change the response.
 */
async function recordError(deps: HealthIngestDeps, uid: string, code: IngestError, now: Date): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const db = deps.db();
    const batch = db.batch();
    batch.set(db.doc(syncStatusPath(uid)), { lastErrorCode: code, lastErrorAt: now.getTime() }, { merge: true });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), deps.recordTimeoutMs ?? RECORD_TIMEOUT_MS);
    });
    await Promise.race([batch.commit(), timeout]);
  } catch {
    console.error('[health] record_error_failed');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Builds the handler for POST /api/health/ingest. The key in `x-ingest-key` is
 * checked in constant time before the body is read, and the owner uid always comes
 * from env (MCP_OWNER_UID), never from the request. Every refusal of auth is the
 * same 401. One transaction reads the stored days before today, plans the writes
 * (`planDayWrites` protects the days before yesterday) and writes them with the sync status.
 * Fields of a group the sync config turns off are dropped. `written` lists the days that
 * changed; a protected value is accepted but not reported.
 */
export function createHealthIngestHandler(deps: HealthIngestDeps) {
  const limiter = createRequestLimiter(deps.limits ?? DEFAULT_LIMITS);

  return async function handler(req: Request): Promise<Response> {
    const uid = authorizeIngest(req, deps);
    if (!uid) return unauthorized();

    const limited = limiter.check();
    if (limited) return limited;

    const now = deps.now?.() ?? new Date();
    const fail = async (status: 400 | 500, error: IngestError) => {
      await recordError(deps, uid, error, now);
      return json(status, { error });
    };

    const declared = Number(req.headers.get('content-length') ?? '0');
    if (declared > MAX_BODY_BYTES) return fail(400, 'too_large');

    try {
      const text = await req.text();
      if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return fail(400, 'too_large');

      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        return fail(400, 'bad_json');
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return fail(400, 'bad_json');
      const body = payload as Record<string, unknown>;
      if (body.v !== 1 && body.v !== '1') return fail(400, 'bad_version');

      const db = deps.db();
      // A failed read is a 500, not the defaults: a group that is off must never be written.
      const config = parseSyncConfig((await db.doc(syncConfigPath(uid)).get()).data());
      const { entries, dropped } = parseHealthEntries(body, now, field => isFieldEnabled(config, field));
      const status = buildStatusUpdate(groupsSucceeded(entries, berlinYmd(now)), dropsByGroup(dropped, body), now);
      const dayRef = (date: string) => db.doc(`users/${uid}/health/${date}`);

      let written: string[] = [];
      if (entries.length > 0 || status) {
        // Firestore may run this body again on contention: it must only read, plan and set.
        written = await db.runTransaction(async tx => {
          const stored = Object.fromEntries(
            await Promise.all(datesToRead(entries, now).map(async date => [date, (await tx.get(dayRef(date))).data()] as const)),
          );
          const plan = planDayWrites(entries, stored, now);
          const dates = Object.keys(plan).sort();
          for (const date of dates) {
            tx.set(dayRef(date), { date, ...plan[date], updatedAt: deps.serverTimestamp() }, { merge: true });
          }
          if (status) tx.set(db.doc(syncStatusPath(uid)), status, { merge: true });
          return dates;
        });
      }

      return json(200, { ok: true, written, dropped });
    } catch {
      console.error('[health] request_failed');
      return fail(500, 'server_error');
    }
  };
}

/**
 * Builds the handler for GET /api/health/config: which groups the Shortcut should send
 * now, and how many days. Same key check as the ingest route, its own rate limit, and
 * reads only. The answer holds no secret, uid, URL or health value.
 */
export function createHealthConfigHandler(deps: HealthConfigDeps) {
  const limiter = createRequestLimiter(deps.limits ?? DEFAULT_LIMITS);

  return async function handler(req: Request): Promise<Response> {
    const uid = authorizeIngest(req, deps);
    if (!uid) return unauthorized();

    const limited = limiter.check();
    if (limited) return limited;

    try {
      const db = deps.db();
      const [config, status] = await Promise.all([
        db.doc(syncConfigPath(uid)).get(),
        db.doc(syncStatusPath(uid)).get(),
      ]);
      return json(
        200,
        buildConfigResponse(parseSyncConfig(config.data()), parseSyncStatus(status.data()), deps.now?.() ?? new Date()),
      );
    } catch {
      console.error('[health] config_failed');
      return json(500, { error: 'server_error' });
    }
  };
}
