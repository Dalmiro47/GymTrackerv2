import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHealthConfigHandler,
  createHealthIngestHandler,
  type HealthConfigDeps,
  type HealthIngestDeps,
  type HealthWriteDb,
} from './handler';

// Fake values only: nothing here is a real key or uid.
const KEY = 'h'.repeat(40);
const MCP_KEY = 'm'.repeat(40);
const OWNER = 'fake-owner';
const TS = { sentinel: 'serverTimestamp' };
const NOW = new Date('2026-11-15T12:30:00+01:00');
const URL = 'http://localhost/api/health/ingest';
const CONFIG_URL = 'http://localhost/api/health/config';
const CONFIG_PATH = `users/${OWNER}/healthSync/config`;
const STATUS_PATH = `users/${OWNER}/healthSync/status`;

type Data = Record<string, unknown>;
type SetOp = { path: string; data: Data; options: unknown };
type FakeOptions = {
  docs?: Record<string, Data>;
  /** Commits that fail: all, or the ones this returns true for (0 = the first). */
  failCommit?: boolean | ((index: number) => boolean);
  /** Commits that never settle. */
  hangCommit?: (index: number) => boolean;
  failRead?: boolean;
  failTxRead?: boolean;
  /** Runs every transaction body this many extra times, as Firestore does on contention. */
  retries?: number;
};

const isMap = (value: unknown): value is Data =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && value !== TS;

/** Firestore's `set` with merge: maps merge by key, but an EMPTY map replaces the stored one. */
function merge(target: Data, data: Data): Data {
  const out = { ...target };
  for (const [key, value] of Object.entries(data)) {
    const old = out[key];
    out[key] = isMap(value) && Object.keys(value).length > 0 ? merge(isMap(old) ? old : {}, value) : value;
  }
  return out;
}

function fakeDb(opts: FakeOptions = {}) {
  const batches: Array<{ ops: SetOp[]; commits: number }> = [];
  const store: Record<string, Data> = { ...opts.docs };
  const reads: string[] = [];
  const txReads: string[] = [];
  let calls = 0;
  let commits = 0;
  const read = (path: string) => {
    reads.push(path);
    if (opts.failRead) throw new Error('read failed');
    return { data: () => store[path] };
  };
  const commit = async (batch: { ops: SetOp[]; commits: number }) => {
    const index = commits++;
    batch.commits++;
    if (opts.hangCommit?.(index)) await new Promise(() => {});
    if (typeof opts.failCommit === 'function' ? opts.failCommit(index) : opts.failCommit) {
      throw new Error('commit failed');
    }
    for (const op of batch.ops) store[op.path] = merge(store[op.path] ?? {}, op.data);
  };
  const db: HealthWriteDb = {
    doc: (path: string) => ({ path, get: async () => read(path) }),
    batch() {
      const batch = { ops: [] as SetOp[], commits: 0 };
      batches.push(batch);
      return {
        set(ref, data, options) {
          batch.ops.push({ path: ref.path, data, options });
        },
        commit: () => commit(batch),
      };
    },
    async runTransaction(fn) {
      for (let attempt = 0; ; attempt++) {
        const batch = { ops: [] as SetOp[], commits: 0 };
        const result = await fn({
          async get(ref) {
            if (batch.ops.length > 0) throw new Error('a transaction must read before it writes');
            txReads.push(ref.path);
            if (opts.failTxRead) throw new Error('read failed');
            return read(ref.path);
          },
          set(ref, data, options) {
            batch.ops.push({ path: ref.path, data, options });
          },
        });
        if (attempt < (opts.retries ?? 0)) continue;
        batches.push(batch);
        await commit(batch);
        return result;
      }
    },
  };
  return {
    batches,
    store,
    reads,
    /** The reads made inside a transaction. */
    txReads,
    /** Every committed or attempted write to a health day, in order. */
    get dayOps() {
      return batches.flatMap(b => b.ops).filter(op => op.path.startsWith(`users/${OWNER}/health/`));
    },
    /** Every write to the status doc, in order. */
    get statusOps() {
      return batches.flatMap(b => b.ops).filter(op => op.path === STATUS_PATH);
    },
    get dbCalls() {
      return calls;
    },
    db: () => {
      calls++;
      return db;
    },
  };
}

type SetupOptions = FakeOptions & { admin?: boolean; now?: () => Date };

function setup(env: Record<string, string | undefined> = {}, opts: SetupOptions = {}) {
  const fake = fakeDb(opts);
  const deps: HealthIngestDeps & HealthConfigDeps = {
    env: { HEALTH_INGEST_KEY: KEY, MCP_ACCESS_KEY: MCP_KEY, MCP_OWNER_UID: OWNER, ...env },
    isAdminConfigured: () => opts.admin ?? true,
    db: fake.db,
    serverTimestamp: () => TS,
    now: opts.now ?? (() => NOW),
    recordTimeoutMs: 20,
  };
  return { fake, handler: createHealthIngestHandler(deps), config: createHealthConfigHandler(deps) };
}

const post = (body: string, headers: Record<string, string> = { 'x-ingest-key': KEY }) =>
  new Request(URL, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

const SHORTCUT_BODY = JSON.stringify({
  v: 1,
  sentAt: '2026-11-15T12:28:03+01:00',
  today: {
    date: '2026-11-15',
    steps: '558',
    restingHr: '48',
    hrvMs: '35.20404606393311',
    activeKcal: '48.88800000000001',
    respRate: '14.72222222222222',
  },
  weighIn: { weightKg: '81.95', bodyFatPct: '16.3', at: '2026-11-15T08:50:13+01:00' },
  yesterday: {
    date: '2026-11-14',
    steps: '7903',
    restingHr: '50',
    hrvMs: '50.77541666721584',
    activeKcal: '534.1300000000002',
    respRate: '14.38372093023256',
  },
});

test('the Shortcut payload: 200, both days in one batch with one commit, merge writes under the owner', async () => {
  const { fake, handler } = setup();
  const res = await handler(post(SHORTCUT_BODY));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { ok: true, written: ['2026-11-14', '2026-11-15'], dropped: [] });

  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].commits, 1);
  const ops = fake.batches[0].ops;
  assert.deepEqual(
    ops.map(op => op.path),
    [`users/${OWNER}/health/2026-11-14`, `users/${OWNER}/health/2026-11-15`, STATUS_PATH],
  );
  for (const op of ops) assert.deepEqual(op.options, { merge: true });
  assert.deepEqual(ops[1].data, {
    date: '2026-11-15',
    steps: 558,
    restingHr: 48,
    hrvMs: 35.2,
    activeKcal: 48.9,
    respRate: 14.7,
    weightKg: 81.95,
    bodyFatPct: 16.3,
    weighInAt: Date.parse('2026-11-15T08:50:13+01:00'),
    activitySentAt: NOW.getTime(),
    recoverySentAt: NOW.getTime(),
    updatedAt: TS,
  });
  assert.deepEqual(ops[0].data, {
    date: '2026-11-14',
    steps: 7903,
    restingHr: 50,
    hrvMs: 50.8,
    activeKcal: 534.1,
    respRate: 14.4,
    activitySentAt: NOW.getTime(),
    recoverySentAt: NOW.getTime(),
    updatedAt: TS,
  });
  assert.deepEqual(ops[2].data, {
    lastSuccessAt: { activity: NOW.getTime(), recovery: NOW.getTime(), body: NOW.getTime() },
    lastDropped: { activity: [], recovery: [], body: [] },
  });
});

test('"" fields are absent from the merge data: no null, no delete sentinel', async () => {
  const { fake, handler } = setup();
  const res = await handler(
    post(JSON.stringify({ v: 1, today: { date: '2026-11-15', steps: '', restingHr: '', respRate: '15' } })),
  );
  assert.equal(res.status, 200);
  const data = fake.batches[0].ops[0].data;
  assert.deepEqual(data, { date: '2026-11-15', respRate: 15, recoverySentAt: NOW.getTime(), updatedAt: TS });
  assert.ok(Object.values(data).every(v => v !== null && v !== undefined));
});

test('dropped fields are reported with a 200', async () => {
  const { handler } = setup();
  const res = await handler(
    post(
      JSON.stringify({
        v: 1,
        today: { date: '2026-11-15', steps: 'abc', hrvMs: '40' },
        yesterday: { date: '2026-11-12', steps: '9000' },
      }),
    ),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    written: ['2026-11-15'],
    dropped: [
      { field: 'today.steps', reason: 'not_a_number' },
      { field: 'yesterday.date', reason: 'date_out_of_window' },
    ],
  });
});

test('nothing valid: 200 with no batch', async () => {
  const { fake, handler } = setup();
  const res = await handler(post(JSON.stringify({ v: 1, today: { date: '2026-11-15', steps: '' } })));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, written: [], dropped: [] });
  assert.equal(fake.batches.length, 0);
});

const UNAUTHORIZED = { error: 'unauthorized' };

async function assert401(res: Response, fake: ReturnType<typeof fakeDb>) {
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), UNAUTHORIZED);
  assert.equal(fake.dbCalls, 0);
  assert.equal(fake.batches.length, 0);
}

test('auth: wrong key, missing header and the MCP key all give the same 401 with no db call', async () => {
  const variants: Array<Record<string, string>> = [{ 'x-ingest-key': 'x'.repeat(40) }, {}, { 'x-ingest-key': MCP_KEY }];
  for (const headers of variants) {
    const { fake, handler } = setup();
    await assert401(await handler(post(SHORTCUT_BODY, headers)), fake);
  }
});

test('auth: the key in the query string is not accepted', async () => {
  const { fake, handler } = setup();
  const req = new Request(`${URL}?key=${KEY}`, { method: 'POST', body: SHORTCUT_BODY });
  await assert401(await handler(req), fake);
});

test('auth: missing env, a 31-char key, a missing owner and no Admin SDK all give 401', async () => {
  const cases: Array<[Record<string, string | undefined>, boolean]> = [
    [{ HEALTH_INGEST_KEY: undefined }, true],
    [{ HEALTH_INGEST_KEY: 'h'.repeat(31) }, true],
    [{ MCP_OWNER_UID: undefined }, true],
    [{}, false],
  ];
  for (const [env, admin] of cases) {
    const key = env.HEALTH_INGEST_KEY ?? KEY;
    const { fake, handler } = setup(env, { admin });
    await assert401(await handler(post(SHORTCUT_BODY, { 'x-ingest-key': key })), fake);
  }
});

test('auth runs before the body: a wrong key with bad JSON is 401', async () => {
  const { fake, handler } = setup();
  await assert401(await handler(post('{not json', { 'x-ingest-key': 'x'.repeat(40) })), fake);
});

test('400: too large by content-length, too large by body, bad JSON, not an object, wrong v; no day is written, the code is recorded', async () => {
  const big = JSON.stringify({ v: 1, pad: 'x'.repeat(5000) });
  const cases: Array<[Request, string]> = [
    [post('{}', { 'x-ingest-key': KEY, 'content-length': '5000' }), 'too_large'],
    [post(big), 'too_large'],
    [post('{not json'), 'bad_json'],
    [post('[1,2]'), 'bad_json'],
    [post('null'), 'bad_json'],
    [post(JSON.stringify({ v: 2, today: { date: '2026-11-15', steps: '1' } })), 'bad_version'],
    [post(JSON.stringify({ today: { date: '2026-11-15', steps: '1' } })), 'bad_version'],
  ];
  for (const [req, error] of cases) {
    const { fake, handler } = setup();
    const res = await handler(req);
    assert.equal(res.status, 400, error);
    assert.deepEqual(await res.json(), { error });
    assert.deepEqual(fake.dayOps, []);
    assert.deepEqual(fake.store, { [STATUS_PATH]: { lastErrorCode: error, lastErrorAt: NOW.getTime() } });
  }
});

test('v may be the string "1"', async () => {
  const { handler } = setup();
  const res = await handler(post(JSON.stringify({ v: '1', today: { date: '2026-11-15', steps: '1' } })));
  assert.equal(res.status, 200);
});

test('a failed commit is a 500 with no detail', async () => {
  const { handler } = setup({}, { failCommit: true });
  const res = await handler(post(SHORTCUT_BODY));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'server_error' });
});

test('rate limit: the 11th request in a minute is a 429', async () => {
  const { handler } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await handler(post(SHORTCUT_BODY))).status, 200);
  assert.equal((await handler(post(SHORTCUT_BODY))).status, 429);
});

test('the sleep window and VO2 max reach the merge data as ms, with no null', async () => {
  const { fake, handler } = setup();
  const res = await handler(
    post(
      JSON.stringify({
        v: 1,
        today: {
          date: '2026-11-15',
          sleepStart: '2026-11-14T23:12:45+01:00',
          sleepEnd: '2026-11-15T07:03:10+01:00',
        },
        vo2max: { value: '44,87', at: '2026-11-13T10:21:00+01:00' },
      }),
    ),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, written: ['2026-11-13', '2026-11-15'], dropped: [] });
  const ops = fake.batches[0].ops;
  assert.deepEqual(ops[0].data, {
    date: '2026-11-13',
    vo2max: 44.9,
    vo2maxAt: Date.parse('2026-11-13T10:21:00+01:00'),
    updatedAt: TS,
  });
  assert.deepEqual(ops[1].data, {
    date: '2026-11-15',
    sleepStartAt: Date.parse('2026-11-14T23:12:45+01:00'),
    sleepEndAt: Date.parse('2026-11-15T07:03:10+01:00'),
    updatedAt: TS,
  });
});

// ─── Status per group ────────────────────────────────────────────────

const HOUR = 3_600_000;
const ACTIVITY_BODY = JSON.stringify({ v: 1, today: { date: '2026-11-15', steps: '558', activeKcal: '48.9' } });
const BAD_SLEEP_BODY = JSON.stringify({
  v: 1,
  today: { date: '2026-11-15', sleepStart: '2026-11-14T23:00:00+01:00', sleepEnd: '' },
});
const SLEEP_BODY = JSON.stringify({ v: 1, today: { date: '2026-11-15', sleepMin: '431' } });

test('status: a failed sleep post right after an activity success does not advance sleep', async () => {
  const oldSleep = NOW.getTime() - 24 * HOUR;
  const { fake, handler, config } = setup({}, { docs: { [STATUS_PATH]: { lastSuccessAt: { sleep: oldSleep } } } });
  assert.equal((await handler(post(ACTIVITY_BODY))).status, 200);
  const res = await handler(post(BAD_SLEEP_BODY));
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).written, []);
  assert.deepEqual(fake.store[STATUS_PATH], {
    lastSuccessAt: { activity: NOW.getTime(), sleep: oldSleep },
    lastDropped: {
      activity: [],
      sleep: [
        { field: 'today.sleepStart', reason: 'missing_pair' },
        { field: 'today.sleepEnd', reason: 'missing_pair' },
      ],
    },
  });
  const { groups } = await (await config(get())).json();
  assert.equal(groups.activity.due, false);
  assert.equal(groups.sleep.due, true);
});

test('status: activity succeeds and sleep fails in one payload', async () => {
  const { fake, handler } = setup();
  await handler(
    post(JSON.stringify({ v: 1, today: { date: '2026-11-15', steps: '10', sleepStart: 'x', sleepEnd: 'y' } })),
  );
  assert.deepEqual(fake.store[STATUS_PATH].lastSuccessAt, { activity: NOW.getTime() });
});

test('status: it goes in the same transaction as the days, so a failed commit advances nothing', async () => {
  const { fake, handler } = setup({}, { failCommit: index => index === 0 });
  assert.equal((await handler(post(SLEEP_BODY))).status, 500);
  assert.equal(fake.batches[0].ops.length, 2);
  assert.deepEqual(fake.store, { [STATUS_PATH]: { lastErrorCode: 'server_error', lastErrorAt: NOW.getTime() } });
});

test('status: no health value is ever stored in it', async () => {
  const { fake, handler } = setup();
  await handler(post(JSON.stringify({ v: 1, today: { date: '2026-11-15', steps: '999999', hrvMs: '41.7' } })));
  assert.deepEqual(fake.store[STATUS_PATH], {
    lastSuccessAt: { recovery: NOW.getTime() },
    lastDropped: { activity: [{ field: 'today.steps', reason: 'out_of_range' }], recovery: [] },
  });
});

test('a retry of the same payload is idempotent: same health values, one status', async () => {
  let now = NOW;
  const values = (store: Record<string, Data>) =>
    Object.entries(store)
      .filter(([path]) => path !== STATUS_PATH)
      .map(([path, { activitySentAt: _a, recoverySentAt: _r, ...rest }]) => [path, rest]);
  const { fake, handler } = setup({}, { now: () => now });
  const first = await (await handler(post(SHORTCUT_BODY))).json();
  const daysAfterFirst = structuredClone(values(fake.store));
  now = new Date(NOW.getTime() + 60_000);
  const second = await (await handler(post(SHORTCUT_BODY))).json();
  assert.deepEqual(second, first);
  assert.deepEqual(values(fake.store), daysAfterFirst);
  const at = now.getTime();
  assert.deepEqual(fake.store[STATUS_PATH], {
    lastSuccessAt: { activity: at, recovery: at, body: at },
    lastDropped: { activity: [], recovery: [], body: [] },
  });
});

// ─── Disabled groups ─────────────────────────────────────────────────

test('disabled group: its fields are dropped as group_disabled, the others are written', async () => {
  const { fake, handler } = setup({}, { docs: { [CONFIG_PATH]: { groups: { recovery: false } } } });
  const res = await handler(post(SHORTCUT_BODY));
  assert.deepEqual(await res.json(), {
    ok: true,
    written: ['2026-11-14', '2026-11-15'],
    dropped: ['today', 'yesterday'].flatMap(block =>
      ['restingHr', 'hrvMs', 'respRate'].map(name => ({ field: `${block}.${name}`, reason: 'group_disabled' })),
    ),
  });
  assert.deepEqual(fake.dayOps[0].data, {
    date: '2026-11-14',
    steps: 7903,
    activeKcal: 534.1,
    activitySentAt: NOW.getTime(),
    updatedAt: TS,
  });
  assert.deepEqual(fake.store[STATUS_PATH].lastSuccessAt, { activity: NOW.getTime(), body: NOW.getTime() });
});

test('enabled false: every field is dropped, no day is written, no group advances', async () => {
  const { fake, handler } = setup({}, { docs: { [CONFIG_PATH]: { enabled: false } } });
  const res = await handler(post(SHORTCUT_BODY));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.written, []);
  assert.equal(body.dropped.length, 12);
  assert.ok(body.dropped.every((d: { reason: string }) => d.reason === 'group_disabled'));
  assert.deepEqual(fake.dayOps, []);
  const { lastSuccessAt, lastDropped } = fake.store[STATUS_PATH] as { lastSuccessAt?: Data; lastDropped: Record<string, unknown[]> };
  assert.equal(lastSuccessAt, undefined);
  assert.deepEqual(Object.entries(lastDropped).map(([group, drops]) => [group, drops.length]), [
    ['activity', 4],
    ['recovery', 6],
    ['body', 2],
  ]);
});

test('a config that cannot be read is a 500 with no day written: a disabled group is never written by accident', async () => {
  const { fake, handler } = setup({}, { failRead: true });
  assert.equal((await handler(post(SHORTCUT_BODY))).status, 500);
  assert.deepEqual(fake.dayOps, []);
});

// ─── Past days ───────────────────────────────────────────────────────

const dayPath = (date: string) => `users/${OWNER}/health/${date}`;
const PAST = '2026-11-12';
const LATE_BODY = JSON.stringify({
  v: 1,
  today: { date: '2026-11-15', steps: '100' },
  days: [
    { date: PAST, steps: '9000', activeKcal: '500' },
    { date: '2026-11-11', steps: '8000', activeKcal: '400' },
  ],
});

test('days[]: an open day is completed, a historic day is kept, and written lists only the dates written', async () => {
  const open = { date: PAST, steps: 4000, activeKcal: 200, activitySentAt: Date.parse(`${PAST}T20:00:00+01:00`) };
  const historic = { date: '2026-11-11', steps: 7000, activeKcal: 300 };
  const { fake, handler } = setup({}, { docs: { [dayPath(PAST)]: open, [dayPath('2026-11-11')]: historic } });
  const res = await handler(post(LATE_BODY));
  assert.deepEqual(await res.json(), { ok: true, written: [PAST, '2026-11-15'], dropped: [] });
  assert.deepEqual(fake.store[dayPath(PAST)], {
    date: PAST,
    steps: 9000,
    activeKcal: 500,
    activitySentAt: NOW.getTime(),
    updatedAt: TS,
  });
  assert.deepEqual(fake.store[dayPath('2026-11-11')], historic);
  assert.deepEqual([...fake.txReads].sort(), [dayPath('2026-11-11'), dayPath(PAST)]);
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].commits, 1);
});

test('days[]: a retry with late data changes no health value, and a rerun of the transaction body is safe', async () => {
  let now = NOW;
  const { fake, handler } = setup({}, { now: () => now, retries: 1 });
  assert.deepEqual((await (await handler(post(LATE_BODY))).json()).written, ['2026-11-11', PAST, '2026-11-15']);
  const pastDay = structuredClone(fake.store[dayPath(PAST)]);
  now = new Date(NOW.getTime() + 60_000);
  assert.deepEqual((await (await handler(post(LATE_BODY))).json()).written, ['2026-11-15']);
  assert.deepEqual(fake.store[dayPath(PAST)], pastDay);
});

test('protected values are accepted: no drop, no day written, and the group still succeeds', async () => {
  const { fake, handler } = setup({}, {
    docs: { [dayPath(PAST)]: { date: PAST, steps: 7000, weightKg: 80 }, [STATUS_PATH]: { lastSuccessAt: { activity: 5, body: 5 } } },
  });
  const res = await handler(
    post(
      JSON.stringify({
        v: 1,
        days: [{ date: PAST, steps: '1' }],
        weighIn: { weightKg: '82', at: `${PAST}T08:00:00+01:00` },
      }),
    ),
  );
  assert.deepEqual(await res.json(), { ok: true, written: [], dropped: [] });
  assert.deepEqual(fake.dayOps, []);
  assert.deepEqual(fake.store[STATUS_PATH].lastSuccessAt, { activity: NOW.getTime(), body: NOW.getTime() });
});

test('yesterday is read in the transaction, and a partial post leaves its SentAt alone', async () => {
  const path = dayPath('2026-11-14');
  const sentAt = Date.parse('2026-11-14T20:00:00+01:00');
  const { fake, handler } = setup({}, {
    docs: { [path]: { date: '2026-11-14', steps: 4000, activeKcal: 200, activitySentAt: sentAt } },
  });
  await handler(post(JSON.stringify({ v: 1, yesterday: { date: '2026-11-14', steps: '9000' } })));
  assert.deepEqual(fake.txReads, [path]);
  assert.deepEqual(fake.store[path], { date: '2026-11-14', steps: 9000, activeKcal: 200, activitySentAt: sentAt, updatedAt: TS });
});

test('the fake transaction throws on a read after a write, as Firestore does', async () => {
  const db = fakeDb().db();
  const ref = db.doc(dayPath(PAST));
  await assert.rejects(
    db.runTransaction(async tx => {
      tx.set(ref, { steps: 1 }, { merge: true });
      return tx.get(ref);
    }),
    /read before it writes/,
  );
});

test('a day read that fails inside the transaction is a 500 and nothing is written', async () => {
  const { fake, handler } = setup({}, { failTxRead: true });
  assert.equal((await handler(post(LATE_BODY))).status, 500);
  assert.deepEqual(fake.dayOps, []);
  assert.deepEqual(Object.keys(fake.store), [STATUS_PATH]);
  assert.equal(fake.store[STATUS_PATH].lastSuccessAt, undefined);
});

// ─── Sleep and drops, one POST per group ─────────────────────────────

test('sleep: sleepMin of yesterday is written but does not advance sleep; today does, even with a bad window', async () => {
  const { fake, handler } = setup();
  const yesterday = await handler(post(JSON.stringify({ v: 1, yesterday: { date: '2026-11-14', sleepMin: '400' } })));
  assert.deepEqual((await yesterday.json()).written, ['2026-11-14']);
  assert.equal(STATUS_PATH in fake.store, false);
  await handler(
    post(JSON.stringify({ v: 1, today: { date: '2026-11-15', sleepMin: '431', sleepStart: 'x', sleepEnd: 'y' } })),
  );
  assert.deepEqual(fake.store[STATUS_PATH].lastSuccessAt, { sleep: NOW.getTime() });
});

test('drops: a clean post of another group keeps them, a clean post of the same group clears them', async () => {
  const { fake, handler } = setup();
  await handler(post(JSON.stringify({ v: 1, today: { date: '2026-11-10', sleepMin: '431' } })));
  await handler(post(ACTIVITY_BODY));
  const sleepDrop = { field: 'today.date', reason: 'date_out_of_window' };
  assert.deepEqual(fake.store[STATUS_PATH].lastDropped, { sleep: [sleepDrop], activity: [] });
  await handler(post(SLEEP_BODY));
  assert.deepEqual(fake.store[STATUS_PATH].lastDropped, { sleep: [], activity: [] });
});

test('a full 7-day payload fits in the body limit', async () => {
  const days = Array.from({ length: 7 }, (_, i) => ({
    date: `2026-11-${String(15 - i).padStart(2, '0')}`,
    steps: '12345',
    activeKcal: '534.1300000000002',
    restingHr: '50',
    hrvMs: '50.77541666721584',
    respRate: '14.38372093023256',
  }));
  const { handler } = setup();
  const res = await handler(post(JSON.stringify({ ...JSON.parse(SHORTCUT_BODY), days }, null, 2)));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).written.length, 7);
});

// ─── Error recording ─────────────────────────────────────────────────

test('error recording: it keeps the last success, and its own failure or hang does not change the response', async () => {
  const kept = setup({}, { docs: { [STATUS_PATH]: { lastSuccessAt: { activity: 5 } } } });
  await kept.handler(post('{not json'));
  assert.deepEqual(kept.fake.store[STATUS_PATH], {
    lastSuccessAt: { activity: 5 },
    lastErrorCode: 'bad_json',
    lastErrorAt: NOW.getTime(),
  });

  for (const opts of [{ failCommit: true }, { hangCommit: () => true }]) {
    const { handler } = setup({}, opts);
    const res = await handler(post('{not json'));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'bad_json' });
  }
});

test('error recording: a 401 and a 429 record nothing', async () => {
  const { fake, handler } = setup();
  await handler(post('{not json', { 'x-ingest-key': 'x'.repeat(40) }));
  assert.equal(fake.dbCalls, 0);
  for (let i = 0; i < 10; i++) await handler(post(ACTIVITY_BODY));
  const before = fake.batches.length;
  assert.equal((await handler(post('{not json'))).status, 429);
  assert.equal(fake.batches.length, before);
});

// ─── GET /api/health/config ──────────────────────────────────────────

const get = (headers: Record<string, string> = { 'x-ingest-key': KEY }, url = CONFIG_URL) => new Request(url, { headers });

test('config: no docs gives the defaults, all due, with no-store and no write', async () => {
  const { fake, config } = setup();
  const res = await config(get());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), {
    v: 1,
    enabled: true,
    lookbackDays: 2,
    minIntervalMinutes: 180,
    groups: {
      activity: { enabled: true, due: true, days: 2 },
      recovery: { enabled: true, due: true, days: 2 },
      sleep: { enabled: true, due: true },
      body: { enabled: true, due: true },
    },
  });
  assert.deepEqual([...fake.reads].sort(), [CONFIG_PATH, STATUS_PATH]);
  assert.equal(fake.batches.length, 0);
});

test('config: the response has only the agreed keys: no secret, uid, URL, health value or status detail', async () => {
  const { config } = setup({}, {
    docs: {
      [CONFIG_PATH]: { lookbackDays: 7, note: 'https://example.com', weightKg: 81.95 },
      [STATUS_PATH]: {
        lastSuccessAt: { activity: Date.parse('2026-11-11T12:00:00+01:00') },
        lastDropped: [{ field: 'today.steps', reason: 'out_of_range' }],
        lastErrorCode: 'bad_json',
        lastErrorAt: 1,
      },
    },
  });
  const text = await (await config(get())).text();
  for (const secret of [KEY, MCP_KEY, OWNER, 'http', '81.95', 'today.steps', 'bad_json', 'last']) {
    assert.ok(!text.includes(secret), secret);
  }
  const body = JSON.parse(text);
  assert.deepEqual(Object.keys(body), ['v', 'enabled', 'lookbackDays', 'minIntervalMinutes', 'groups']);
  assert.deepEqual(body.groups.activity, { enabled: true, due: true, days: 5 });
});

test('config auth: wrong key, no key, the MCP key, the key in the URL and a bad setup give the same 401 with no db call', async () => {
  const requests = [get({ 'x-ingest-key': 'x'.repeat(40) }), get({}), get({ 'x-ingest-key': MCP_KEY }), get({}, `${CONFIG_URL}?key=${KEY}`)];
  for (const req of requests) {
    const { fake, config } = setup();
    await assert401(await config(req), fake);
  }
  const setups: Array<[Record<string, string | undefined>, boolean]> = [
    [{ HEALTH_INGEST_KEY: undefined }, true],
    [{ MCP_OWNER_UID: undefined }, true],
    [{}, false],
  ];
  for (const [env, admin] of setups) {
    const { fake, config } = setup(env, { admin });
    await assert401(await config(get()), fake);
  }
});

test('config rate limit: 10 a minute, counted apart from ingest', async () => {
  const { handler, config } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await config(get())).status, 200);
  assert.equal((await config(get())).status, 429);
  assert.equal((await handler(post(ACTIVITY_BODY))).status, 200);
});

test('config: a failed read is a 500 with no detail', async () => {
  const { config } = setup({}, { failRead: true });
  const res = await config(get());
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'server_error' });
});
