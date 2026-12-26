// src/lib/health/config.ts
// Pure logic of the remote health sync configuration: the field groups, the config and
// status docs (users/{uid}/healthSync/config and /status) and the answer of
// GET /api/health/config. Shared by the health routes and the settings card, so it must
// never import Firebase, a server module or a "use client" module.
import { berlinYmd } from '../mcp/week';
import type { Dropped, HealthEntry, HealthFields } from './ingest';

export const HEALTH_GROUPS = ['activity', 'recovery', 'sleep', 'body'] as const;
export type HealthGroup = (typeof HEALTH_GROUPS)[number];

/** The fields of each group. Every field of `HealthFields` is in exactly one. */
export const GROUP_FIELDS = {
  activity: ['steps', 'activeKcal'],
  recovery: ['restingHr', 'hrvMs', 'respRate', 'vo2max', 'vo2maxAt'],
  sleep: ['sleepMin', 'sleepStartAt', 'sleepEndAt'],
  body: ['weightKg', 'bodyFatPct', 'weighInAt'],
} as const satisfies Record<HealthGroup, readonly (keyof HealthFields)[]>;

export type HealthSyncConfig = {
  enabled: boolean;
  /** How many days back the Shortcut may send, today included. */
  lookbackDays: number;
  minIntervalMinutes: number;
  groups: Record<HealthGroup, boolean>;
};

export const DEFAULT_SYNC_CONFIG: HealthSyncConfig = {
  enabled: true,
  lookbackDays: 2,
  minIntervalMinutes: 180,
  groups: { activity: true, recovery: true, sleep: true, body: true },
};

export type IntRange = { min: number; max: number };
export const LOOKBACK_DAYS: IntRange = { min: 2, max: 7 };
export const MIN_INTERVAL_MINUTES: IntRange = { min: 0, max: 1440 };
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const syncConfigPath = (uid: string) => `users/${uid}/healthSync/config`;
export const syncStatusPath = (uid: string) => `users/${uid}/healthSync/status`;

const asMap = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const boolOr = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);

/** `value` as a whole number inside the range. */
export const clampInt = (value: number, { min, max }: IntRange) => Math.min(max, Math.max(min, Math.round(value)));

const intOr = (value: unknown, { min, max }: IntRange, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;

/** The stored config. A missing doc or an invalid field gives the default, field by field. */
export function parseSyncConfig(data: unknown): HealthSyncConfig {
  const doc = asMap(data);
  const groups = asMap(doc.groups);
  const defaults = DEFAULT_SYNC_CONFIG;
  return {
    enabled: boolOr(doc.enabled, defaults.enabled),
    lookbackDays: intOr(doc.lookbackDays, LOOKBACK_DAYS, defaults.lookbackDays),
    minIntervalMinutes: intOr(doc.minIntervalMinutes, MIN_INTERVAL_MINUTES, defaults.minIntervalMinutes),
    groups: {
      activity: boolOr(groups.activity, defaults.groups.activity),
      recovery: boolOr(groups.recovery, defaults.groups.recovery),
      sleep: boolOr(groups.sleep, defaults.groups.sleep),
      body: boolOr(groups.body, defaults.groups.body),
    },
  };
}

/** Epoch ms of the last success per group. A group with no entry never synced. */
export type LastSuccess = Partial<Record<HealthGroup, number>>;

/** The last successes in the status doc. A value that is not a real instant is left out. */
export function parseSyncStatus(data: unknown): LastSuccess {
  const stored = asMap(asMap(data).lastSuccessAt);
  const out: LastSuccess = {};
  for (const group of HEALTH_GROUPS) {
    const value = stored[group];
    if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) out[group] = value;
  }
  return out;
}

/** The error codes the ingest route answers and records. */
export type IngestError = 'too_large' | 'bad_json' | 'bad_version' | 'server_error';

export type SyncProblems = {
  dropped: { group: HealthGroup; field: string; reason: string }[];
  lastError: { code: string; at: number } | null;
};

/** The drops and the last error in the status doc, for display. A malformed entry is left out. */
export function parseSyncProblems(data: unknown): SyncProblems {
  const doc = asMap(data);
  const stored = asMap(doc.lastDropped);
  const dropped: SyncProblems['dropped'] = [];
  for (const group of HEALTH_GROUPS) {
    const list = stored[group];
    for (const item of Array.isArray(list) ? list : []) {
      const { field, reason } = asMap(item);
      if (typeof field === 'string' && typeof reason === 'string') dropped.push({ group, field, reason });
    }
  }
  const { lastErrorCode: code, lastErrorAt: at } = doc;
  const isError = typeof code === 'string' && typeof at === 'number' && Number.isFinite(new Date(at).getTime());
  return { dropped, lastError: isError ? { code, at } : null };
}

const groupEnabled = (config: HealthSyncConfig, group: HealthGroup) => config.enabled && config.groups[group];

/** False when the group of `field` is off, or when the whole sync is. */
export function isFieldEnabled(config: HealthSyncConfig, field: keyof HealthFields): boolean {
  return HEALTH_GROUPS.some(
    group => groupEnabled(config, group) && (GROUP_FIELDS[group] as readonly string[]).includes(field),
  );
}

/**
 * The groups that a request synced: at least one accepted field, also when the stored
 * day kept its own value. Sleep needs last night: `sleepMin` in the `today` block, for
 * Berlin `today`. The sleep window alone, or the sleep of yesterday, does not count.
 */
export function groupsSucceeded(entries: readonly HealthEntry[], today: string): HealthGroup[] {
  return HEALTH_GROUPS.filter(group =>
    entries.some(({ source, date, fields }) =>
      group === 'sleep'
        ? source === 'today' && date === today && fields.sleepMin !== undefined
        : GROUP_FIELDS[group].some(field => fields[field] !== undefined),
    ),
  );
}

/** The group of each key a day block of the payload may hold. */
const DAY_BLOCK_KEYS: Record<string, HealthGroup> = {
  steps: 'activity',
  activeKcal: 'activity',
  restingHr: 'recovery',
  hrvMs: 'recovery',
  respRate: 'recovery',
  sleepMin: 'sleep',
  sleepStart: 'sleep',
  sleepEnd: 'sleep',
};

const isSent = (value: unknown) =>
  value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');

/**
 * The groups a drop belongs to. A field has one. A whole block (a bad date, say) belongs
 * to the groups it carried values of, or to every group it may hold when it shows none.
 */
function dropGroups(field: string, payload: Record<string, unknown>): HealthGroup[] {
  const [, block, index, leaf] = /^(\w+)(?:\[(\d+)\])?(?:\.(\w+))?$/.exec(field) ?? [];
  if (block === 'weighIn') return ['body'];
  if (block === 'vo2max') return ['recovery'];
  if (leaf && DAY_BLOCK_KEYS[leaf]) return [DAY_BLOCK_KEYS[leaf]];

  const raw = payload[block];
  const blocks = !Array.isArray(raw) ? [raw] : index === undefined ? raw : [raw[Number(index)]];
  const mayHold = HEALTH_GROUPS.filter(group => group !== 'body' && !(block === 'days' && group === 'sleep'));
  const carried = mayHold.filter(group =>
    blocks.some(item => Object.entries(asMap(item)).some(([key, value]) => DAY_BLOCK_KEYS[key] === group && isSent(value))),
  );
  return carried.length > 0 ? carried : mayHold;
}

export type GroupDrops = Partial<Record<HealthGroup, Dropped[]>>;

/** The drops of a request per group, so a later post of one group leaves the others alone. */
export function dropsByGroup(dropped: readonly Dropped[], payload: Record<string, unknown>): GroupDrops {
  const out: GroupDrops = {};
  for (const drop of dropped) {
    for (const group of dropGroups(drop.field, payload)) (out[group] ??= []).push(drop);
  }
  return out;
}

/**
 * The status merge data of one ingest, or null when there is nothing to record. Only the
 * groups that succeeded get `lastSuccessAt`. `lastDropped` is one list per group (field
 * and reason only), replaced when the group succeeded or had drops in this request. An
 * empty map is never included: a merge write of one would replace the stored map.
 */
export function buildStatusUpdate(succeeded: readonly HealthGroup[], drops: GroupDrops, now: Date) {
  const touched = HEALTH_GROUPS.filter(group => succeeded.includes(group) || drops[group]?.length);
  if (touched.length === 0) return null;
  return {
    ...(succeeded.length > 0 && {
      lastSuccessAt: Object.fromEntries(succeeded.map(group => [group, now.getTime()])) as LastSuccess,
    }),
    lastDropped: Object.fromEntries(
      touched.map(group => [group, (drops[group] ?? []).map(({ field, reason }) => ({ field, reason }))]),
    ),
  };
}

/** Berlin calendar days from `from` to `to`, both included. Plain dates, so clock changes do not count. */
const berlinDaySpan = (from: Date, to: Date) =>
  (Date.parse(berlinYmd(to)) - Date.parse(berlinYmd(from))) / DAY_MS + 1;

/** The answer of GET /api/health/config: what the Shortcut should send now. */
export function buildConfigResponse(config: HealthSyncConfig, lastSuccess: LastSuccess, now: Date) {
  const state = (group: HealthGroup) => {
    const last = lastSuccess[group];
    const elapsed = last === undefined || now.getTime() - last >= config.minIntervalMinutes * MINUTE_MS;
    return { enabled: config.groups[group], due: groupEnabled(config, group) && elapsed };
  };
  const days = (group: HealthGroup) => {
    const last = lastSuccess[group];
    if (last === undefined) return config.lookbackDays;
    return clampInt(berlinDaySpan(new Date(last), now), { min: LOOKBACK_DAYS.min, max: config.lookbackDays });
  };
  return {
    v: 1,
    enabled: config.enabled,
    lookbackDays: config.lookbackDays,
    minIntervalMinutes: config.minIntervalMinutes,
    groups: {
      activity: { ...state('activity'), days: days('activity') },
      recovery: { ...state('recovery'), days: days('recovery') },
      sleep: state('sleep'),
      body: state('body'),
    },
  };
}
