import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultExercises } from '@/lib/defaultExercises';
import { displayExerciseName } from '@/lib/exerciseDisplay';
import { createRepo, MAX_HISTORY_LOGS, MAX_ROUTINE_HISTORY, MAX_ROUTINES, type ReadDb } from './repo.server';
import { createWriteRepo, type WriteDb } from './repo.write.server';
import type { ToolResult } from './results';
import { createReadTools } from './tools.read';
import { createWriteTools, MAX_ROUTINE_EXERCISES, writeToolSchemas } from './tools.write';
import { berlinMidnightMs } from './week';
import type { WorkoutLog } from '@/types';
import { planPerformanceEntry } from '@/lib/performanceEntryPlan';
import { buildWorkoutLogDoc, warmupConfigFor } from '@/lib/workoutLogDoc';
import golden from '../singleSession.golden.json';

// Fake values only. The tools run on the real read repo and the real write repo,
// over an in-memory fake db that records every call. The fake throws on anything
// that is not a read, `batch.create`, `batch.set`, `batch.update` or
// `batch.commit` (delete, add...). Its `create` fails the whole batch when the
// document exists, and its `update` when the document is missing, like Firestore.
const OWNER = 'fake-owner';
const ROOT = `users/${OWNER}/`;
const NOW_MS = 1_800_000_000_000;
const NOW = () => new Date(NOW_MS);
const TS = { sentinel: 'serverTimestamp' };
const REMOVE = { sentinel: 'removeField' };

type Data = Record<string, any>;
type Op = { kind: 'create' | 'set' | 'update'; path: string; data: Data; options?: unknown };
type Batch = { ops: Op[]; commits: number };

/** Firestore `update`: a dotted key is a field path, and the remove sentinel drops the key. */
function applyUpdate(current: Data, data: Data): Data {
  const next: Data = { ...current };
  for (const [key, value] of Object.entries(data)) {
    const [head, child] = key.split('.');
    if (child === undefined) {
      if (value === REMOVE) delete next[head];
      else next[head] = value;
    } else {
      next[head] = { ...next[head], [child]: value };
    }
  }
  return next;
}

const strict = <T extends object>(target: T, label: string): T =>
  new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'symbol' || prop === 'then' || prop in obj) return Reflect.get(obj, prop, receiver);
      throw new Error(`${label}.${String(prop)} must never be called`);
    },
  });

function fakeDb(
  seed: Record<string, Data> = {},
  hooks: {
    beforeCommit?: (store: Map<string, Data>) => void;
    failRead?: boolean;
    failCommit?: boolean;
    /** The `code` of the error an `update` on a missing document throws; default the gRPC number. */
    notFoundCode?: unknown;
    /** The clock of the tools; default NOW. */
    now?: () => Date;
    /** The most sessions start_workout may create on a day; default MAX_SESSIONS_PER_DAY. */
    maxSessionsPerDay?: number;
  } = {},
) {
  const store = new Map<string, Data>(Object.entries(seed).map(([path, data]) => [ROOT + path, data]));
  const batches: Batch[] = [];
  const idOf = (path: string) => path.split('/').pop()!;
  const snap = (path: string) => {
    const data = store.get(path);
    return strict({ id: idOf(path), exists: data !== undefined, data: () => data }, 'snapshot');
  };
  const readGuard = () => {
    if (hooks.failRead) throw new Error(`secret internal detail ${ROOT}`);
  };

  const query = (path: string, ops: unknown[][]): ReturnType<ReadDb['collection']> =>
    strict(
      {
        where: (field: string, op: string, value: unknown) => query(path, [...ops, ['where', field, op, value]]),
        orderBy: (field: string, direction?: string) => query(path, [...ops, ['orderBy', field, direction ?? 'asc']]),
        limit: (n: number) => query(path, [...ops, ['limit', n]]),
        async get() {
          readGuard();
          let rows = [...store.entries()].filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'));
          for (const op of ops) {
            if (op[0] === 'where') {
              const [, field, operator, value] = op as [string, string, string, any];
              rows = rows.filter(([, d]) => {
                const stored = d[field];
                if (operator === 'array-contains') return Array.isArray(stored) && stored.includes(value);
                if (operator === 'array-contains-any') return Array.isArray(stored) && stored.some(v => value.includes(v));
                if (operator === '>=') return stored !== undefined && stored >= value;
                if (operator === '<=') return stored !== undefined && stored <= value;
                return stored === value;
              });
            }
            if (op[0] === 'orderBy') {
              const field = op[1] as string;
              const sign = op[2] === 'desc' ? -1 : 1;
              rows = rows.filter(([, d]) => d[field] !== undefined).sort(([, a], [, b]) => (a[field] < b[field] ? -sign : a[field] > b[field] ? sign : 0));
            }
            if (op[0] === 'limit') rows = rows.slice(0, op[1] as number);
          }
          return strict({ docs: rows.map(([p]) => snap(p)) }, 'querySnapshot');
        },
      },
      'query',
    );

  const db: ReadDb & WriteDb = strict(
    {
      collection: (path: string) => query(path, []),
      doc: (path: string) =>
        strict(
          {
            path,
            async get() {
              readGuard();
              return snap(path);
            },
          },
          'docRef',
        ),
      batch() {
        const batch: Batch = { ops: [], commits: 0 };
        batches.push(batch);
        return strict(
          {
            create(ref: { path: string }, data: Data) {
              batch.ops.push({ kind: 'create', path: ref.path, data });
            },
            set(ref: { path: string }, data: Data, options: unknown) {
              batch.ops.push({ kind: 'set', path: ref.path, data, options });
            },
            update(ref: { path: string }, data: Data) {
              batch.ops.push({ kind: 'update', path: ref.path, data });
            },
            async commit() {
              batch.commits++;
              hooks.beforeCommit?.(store);
              if (hooks.failCommit) throw new Error(`secret internal detail ${ROOT}`);
              const taken = batch.ops.find(op => op.kind === 'create' && store.has(op.path));
              if (taken) throw Object.assign(new Error(`6 ALREADY_EXISTS: ${taken.path}`), { code: 6 });
              const gone = batch.ops.find(op => op.kind === 'update' && !store.has(op.path));
              if (gone) throw Object.assign(new Error(`5 NOT_FOUND: ${gone.path}`), { code: hooks.notFoundCode ?? 5 });
              for (const op of batch.ops) {
                if (op.kind === 'update') store.set(op.path, applyUpdate(store.get(op.path)!, op.data));
                else if (op.kind === 'set') store.set(op.path, applyUpdate(store.get(op.path) ?? {}, op.data));
                else store.set(op.path, op.data);
              }
            },
          },
          'batch',
        );
      },
    },
    'db',
  );

  const tools = createWriteTools({ repo: createRepo(db, OWNER), writes: createWriteRepo(db, OWNER, () => TS, () => REMOVE), now: hooks.now ?? NOW, maxSessionsPerDay: hooks.maxSessionsPerDay });
  const ops = () => batches.flatMap(b => b.ops);
  const get = (path: string) => store.get(ROOT + path);
  // The read tools on the same documents, to see what a write changes for the coach.
  const read = createReadTools(createRepo(db, OWNER), hooks.now ?? NOW);
  return { tools, read, batches, ops, get, store };
}

// A seeded default whose Spanish name differs from the stored English one.
const seeded = defaultExercises.find(ex => displayExerciseName(ex, 'es') !== ex.name)!;

const bench = { name: 'Bench Press', muscleGroup: 'Chest', targetNotes: 'Mid chest', exerciseSetup: 'Flat', progressiveOverload: '6-8', instructions: 'long text', dataAiHint: 'bench press', warmup: { template: 'HEAVY_BARBELL' } };
const dips = { name: 'Dips', muscleGroup: 'Triceps' };
const row = { name: 'Row', muscleGroup: 'Back', targetNotes: 'Lats' };

const entry = (id: string, ex: Data, setStructure = 'normal') => ({
  id,
  name: ex.name,
  muscleGroup: ex.muscleGroup,
  targetNotes: ex.targetNotes ?? '',
  exerciseSetup: ex.exerciseSetup ?? '',
  progressiveOverload: ex.progressiveOverload ?? '',
  dataAiHint: ex.dataAiHint ?? '',
  setStructure,
});

const CREATED_AT = { stored: 'createdAt' };
const pushDay = () => ({
  name: 'Push Day',
  description: 'Chest and triceps',
  order: 2,
  createdAt: CREATED_AT,
  updatedAt: { stored: 'updatedAt' },
  legacyField: 'keep me',
  exercises: [entry('bench-press_chest', bench, 'superset'), entry('dips_triceps', dips)],
});

const seed = (extra: Record<string, Data> = {}): Record<string, Data> => ({
  'exercises/bench-press_chest': bench,
  'exercises/dips_triceps': dips,
  'exercises/row_back': row,
  [`exercises/${seeded.id}`]: { name: seeded.name, muscleGroup: seeded.muscleGroup },
  'routines/push-day': pushDay(),
  ...extra,
});

const ok = (result: ToolResult) => {
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
};

/** The call was refused with `code`, and no batch was opened. */
const refused = (result: ToolResult, code: string, db: ReturnType<typeof fakeDb>) => {
  assert.equal(result.isError, true, `expected ${code}, got a success`);
  assert.match(result.content[0].text, new RegExp(`^${code}: `));
  assert.equal(db.batches.length, 0, `${code} must open no batch`);
};

const WRITE_PATH = new RegExp(`^users/${OWNER}/((routines|exercises|routineHistory)/[^/]+|schedule/\\d{4}-\\d{2}-\\d{2})$`);

/** Exactly one batch with one commit; every path is the owner's, in an allowed collection. */
const oneBatch = (db: ReturnType<typeof fakeDb>) => {
  assert.equal(db.batches.length, 1, 'exactly one batch');
  assert.equal(db.batches[0].commits, 1, 'exactly one commit');
  for (const op of db.batches[0].ops) assert.match(op.path, WRITE_PATH);
  return db.batches[0].ops;
};

const versionsOf = (ops: Op[]) => ops.filter(op => op.path.startsWith(`${ROOT}routineHistory/`));

// ─── Input validation ────────────────────────────────────────────────

test('schemas: exactly the twenty-one write tools, and none takes a uid', () => {
  assert.deepEqual(Object.keys(writeToolSchemas).sort(), [
    'add_exercise_to_routine', 'add_workout_exercise', 'create_exercise', 'create_routine', 'finish_workout', 'log_past_workout', 'log_set',
    'remove_exercise_from_routine', 'remove_last_set', 'remove_workout_exercise', 'reorder_routine_exercises',
    'reorder_workout_exercises', 'repeat_last', 'replace_exercise_in_routine', 'replace_workout_exercise',
    'set_coach_target', 'set_log_deload', 'set_routine_set_structure', 'set_schedule_day', 'start_workout', 'update_exercise',
  ]);
  for (const [name, schema] of Object.entries(writeToolSchemas)) {
    for (const key of Object.keys(schema.shape)) {
      assert.doesNotMatch(key, /uid|user|owner/i, `${name} must not take ${key}`);
    }
  }
});

test('schemas: create_exercise takes a stored muscle group key and bounded strings', () => {
  const s = writeToolSchemas.create_exercise;
  assert.deepEqual(s.parse({ name: '  Cable Fly ', muscleGroup: 'Chest' }), { name: 'Cable Fly', muscleGroup: 'Chest' });
  assert.equal(s.safeParse({ name: 'x'.repeat(80), muscleGroup: 'Chest', instructions: 'y'.repeat(2000) }).success, true);
  for (const bad of [
    { name: 'Cable Fly', muscleGroup: 'Pecho' },
    { name: 'Cable Fly', muscleGroup: 'chest' },
    { name: 'Cable Fly' },
    { name: 'x', muscleGroup: 'Chest' },
    { name: ' x ', muscleGroup: 'Chest' },
    { name: 'x'.repeat(81), muscleGroup: 'Chest' },
    { name: 'Cable Fly', muscleGroup: 'Chest', targetNotes: 'y'.repeat(2001) },
    { name: 'Cable Fly', muscleGroup: 'Chest', instructions: 'y'.repeat(2001) },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 60));
  }
});

test('schemas: create_routine name 3 to 80, description to 500, 1 to 30 safe ids', () => {
  const s = writeToolSchemas.create_routine;
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `ex-${i}`);
  assert.equal(s.safeParse({ name: 'Leg', exerciseIds: ids(30), description: 'd'.repeat(500) }).success, true);
  for (const bad of [
    { name: 'Le', exerciseIds: ids(1) },
    { name: 'x'.repeat(81), exerciseIds: ids(1) },
    { name: 'Legs', exerciseIds: [] },
    { name: 'Legs', exerciseIds: ids(31) },
    { name: 'Legs', exerciseIds: ['a/b'] },
    { name: 'Legs', exerciseIds: ids(1), description: 'd'.repeat(501) },
    { name: 'Legs' },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 60));
  }
});

test('schemas: routine edit tools refuse unsafe ids and bad positions', () => {
  const add = writeToolSchemas.add_exercise_to_routine;
  assert.equal(add.safeParse({ routineId: 'push-day', exerciseId: 'row_back' }).success, true);
  assert.equal(add.safeParse({ routineId: 'a/b', exerciseId: 'row_back' }).success, false);
  assert.equal(add.safeParse({ routineId: 'push-day', exerciseId: '..' }).success, false);
  assert.equal(add.safeParse({ routineId: 'push-day', exerciseId: 'row_back', index: -1 }).success, false);
  assert.equal(add.safeParse({ routineId: 'push-day', exerciseId: 'row_back', index: 1.5 }).success, false);
  assert.equal('setStructure' in add.shape, false);

  const replace = writeToolSchemas.replace_exercise_in_routine;
  assert.equal(replace.safeParse({ routineId: 'push-day', index: 0, expectedExerciseId: 'a', newExerciseId: 'b' }).success, true);
  assert.equal(replace.safeParse({ routineId: 'push-day', index: 0, newExerciseId: 'b' }).success, false);
  assert.equal(replace.safeParse({ routineId: 'push-day', index: -1, expectedExerciseId: 'a', newExerciseId: 'b' }).success, false);

  assert.equal(writeToolSchemas.remove_exercise_from_routine.safeParse({ routineId: 'push-day', exerciseId: '' }).success, false);
  assert.equal(writeToolSchemas.reorder_routine_exercises.safeParse({ routineId: 'push-day', exerciseIds: [] }).success, false);
});

// ─── create_exercise ─────────────────────────────────────────────────

test('create_exercise: one batch, one create, the same doc shape as the app, no history', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.create_exercise({ name: 'Cable Fly', muscleGroup: 'Chest', targetNotes: ' Lower chest ', progressiveOverload: '10-12' }));
  const ops = oneBatch(db);
  assert.deepEqual(ops, [
    {
      kind: 'create',
      path: `${ROOT}exercises/cable-fly_chest`,
      data: {
        name: 'Cable Fly',
        muscleGroup: 'Chest',
        targetNotes: 'Lower chest',
        exerciseSetup: '',
        progressiveOverload: '10-12',
        instructions: '',
        dataAiHint: 'cable fly',
      },
    },
  ]);
  assert.deepEqual(out, {
    ok: true,
    exercise: { id: 'cable-fly_chest', name: 'Cable Fly', muscleGroup: 'Chest', targetNotes: 'Lower chest', progressiveOverload: '10-12' },
  });
});

test('create_exercise: a duplicate name + muscle group writes nothing (stored and Spanish display names)', async () => {
  const stored = fakeDb(seed());
  refused(await stored.tools.create_exercise({ name: ' bench press ', muscleGroup: 'Chest' }), 'duplicate_exercise', stored);

  const spanish = fakeDb(seed());
  refused(
    await spanish.tools.create_exercise({ name: displayExerciseName(seeded, 'es'), muscleGroup: seeded.muscleGroup }),
    'duplicate_exercise',
    spanish,
  );
});

test('create_exercise: the same name in another muscle group is a different exercise', async () => {
  const db = fakeDb(seed());
  ok(await db.tools.create_exercise({ name: 'Dips', muscleGroup: 'Chest' }));
  assert.equal(oneBatch(db)[0].path, `${ROOT}exercises/dips_chest`);
});

test('create_exercise: a taken id gets the app suffix, and the taken doc is not touched', async () => {
  // The id is held by an exercise that was renamed, so the names do not collide.
  const db = fakeDb(seed({ 'exercises/cable-fly_chest': { name: 'Renamed', muscleGroup: 'Chest' }, 'exercises/cable-fly_chest-2': { name: 'Other', muscleGroup: 'Chest' } }));
  ok(await db.tools.create_exercise({ name: 'Cable Fly', muscleGroup: 'Chest' }));
  assert.equal(oneBatch(db)[0].path, `${ROOT}exercises/cable-fly_chest-3`);
  assert.deepEqual(db.get('exercises/cable-fly_chest'), { name: 'Renamed', muscleGroup: 'Chest' });
});

test('create_exercise: a name that gives no id, or 20 taken ids, writes nothing', async () => {
  const noSlug = fakeDb(seed());
  refused(await noSlug.tools.create_exercise({ name: '!!!', muscleGroup: 'Chest' }), 'id_unavailable', noSlug);

  const taken: Record<string, Data> = { 'exercises/cable-fly_chest': { name: 'T1', muscleGroup: 'Chest' } };
  for (let n = 2; n <= 20; n++) taken[`exercises/cable-fly_chest-${n}`] = { name: `T${n}`, muscleGroup: 'Chest' };
  const full = fakeDb(seed(taken));
  refused(await full.tools.create_exercise({ name: 'Cable Fly', muscleGroup: 'Chest' }), 'id_unavailable', full);
});

test('create on an id that appears before the commit: conflict, and nothing is overwritten', async () => {
  const racer = { name: 'Written by the app', muscleGroup: 'Chest' };
  const db = fakeDb(seed(), { beforeCommit: store => store.set(`${ROOT}exercises/cable-fly_chest`, racer) });
  const result = await db.tools.create_exercise({ name: 'Cable Fly', muscleGroup: 'Chest' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^conflict: /);
  assert.deepEqual(db.get('exercises/cable-fly_chest'), racer);

  const routineRacer = { name: 'Leg Day', order: 9, exercises: [] };
  const routines = fakeDb(seed(), { beforeCommit: store => store.set(`${ROOT}routines/leg-day`, routineRacer) });
  const routineResult = await routines.tools.create_routine({ name: 'Leg Day', exerciseIds: ['row_back'] });
  assert.match(routineResult.content[0].text, /^conflict: /);
  assert.deepEqual(routines.get('routines/leg-day'), routineRacer);
  // The batch is atomic: its history version was not written either.
  assert.equal([...routines.store.keys()].some(p => p.includes('/routineHistory/')), false);
});

// ─── create_routine ──────────────────────────────────────────────────

test('create_routine: one batch with the routine and its created version, source mcp', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.create_routine({ name: 'Pull Day', description: ' Back work ', exerciseIds: ['row_back', 'bench-press_chest'] }));
  const ops = oneBatch(db);
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[0], {
    kind: 'create',
    path: `${ROOT}routines/pull-day`,
    data: {
      name: 'Pull Day',
      description: 'Back work',
      exercises: [entry('row_back', row), entry('bench-press_chest', bench)],
      order: 3,
      createdAt: TS,
      updatedAt: TS,
    },
  });
  const version = ops[1];
  assert.equal(version.kind, 'create');
  assert.equal(version.path, `${ROOT}routineHistory/pull-day_${NOW_MS}`);
  assert.equal(version.data.id, `pull-day_${NOW_MS}`);
  assert.equal(version.data.routineId, 'pull-day');
  assert.equal(version.data.routineName, 'Pull Day');
  assert.equal(version.data.changeType, 'created');
  assert.equal(version.data.source, 'mcp');
  assert.equal(version.data.createdAtMs, NOW_MS);
  assert.equal(version.data.prevHash, null);
  assert.deepEqual(version.data.snapshot.exercises.map((e: Data) => e.id), ['row_back', 'bench-press_chest']);
  assert.deepEqual(out, {
    ok: true,
    routine: {
      id: 'pull-day',
      name: 'Pull Day',
      description: 'Back work',
      exercises: [
        { id: 'row_back', name: 'Row', muscleGroup: 'Back', setStructure: 'normal' },
        { id: 'bench-press_chest', name: 'Bench Press', muscleGroup: 'Chest', setStructure: 'normal' },
      ],
    },
    historyRecorded: true,
  });
});

test('create_routine: the first routine gets order 0 and an empty description', async () => {
  const db = fakeDb({ 'exercises/row_back': row });
  ok(await db.tools.create_routine({ name: 'Pull Day', exerciseIds: ['row_back'] }));
  const routine = oneBatch(db)[0].data;
  assert.equal(routine.order, 0);
  assert.equal(routine.description, '');
});

test('create_routine: a taken id gets the app suffix and the existing routine is not touched', async () => {
  const db = fakeDb(seed());
  const before = JSON.stringify(db.get('routines/push-day'));
  ok(await db.tools.create_routine({ name: 'Push Day', exerciseIds: ['row_back'] }));
  assert.equal(oneBatch(db)[0].path, `${ROOT}routines/push-day-2`);
  assert.equal(JSON.stringify(db.get('routines/push-day')), before);
});

test('create_routine: an id with history of a removed routine chains to its last version', async () => {
  const old = { id: 'leg-day_5', routineId: 'leg-day', routineName: 'Leg Day', changeType: 'deleted', source: 'routine-editor', createdAtMs: NOW_MS + 50, snapshot: { name: 'Leg Day', description: '', exercises: [] }, snapshotHash: 'aaaaaaaa', prevHash: null };
  const db = fakeDb(seed({ 'routineHistory/leg-day_5': old }));
  ok(await db.tools.create_routine({ name: 'Leg Day', exerciseIds: ['row_back'] }));
  const [version] = versionsOf(oneBatch(db));
  assert.equal(version.data.prevHash, 'aaaaaaaa');
  assert.equal(version.data.createdAtMs, NOW_MS + 51, 'after the latest stored version');
});

test('create_routine: an unknown exercise id, a repeated id or a name with no id writes nothing', async () => {
  const unknown = fakeDb(seed());
  refused(await unknown.tools.create_routine({ name: 'Pull Day', exerciseIds: ['row_back', 'nope'] }), 'not_found', unknown);

  const repeated = fakeDb(seed());
  refused(await repeated.tools.create_routine({ name: 'Pull Day', exerciseIds: ['row_back', 'row_back'] }), 'already_in_routine', repeated);

  const noSlug = fakeDb(seed());
  refused(await noSlug.tools.create_routine({ name: '!!!', exerciseIds: ['row_back'] }), 'id_unavailable', noSlug);

  const reserved = fakeDb(seed());
  refused(await reserved.tools.create_routine({ name: '__x__', exerciseIds: ['row_back'] }), 'id_unavailable', reserved);
});

// ─── add_exercise_to_routine ─────────────────────────────────────────

test('add: one batch, a merge of exercises + updatedAt only, plus baseline and updated versions', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }));
  const ops = oneBatch(db);
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0], {
    kind: 'set',
    path: `${ROOT}routines/push-day`,
    data: {
      exercises: [entry('bench-press_chest', bench, 'superset'), entry('dips_triceps', dips), entry('row_back', row)],
      updatedAt: TS,
    },
    options: { merge: true },
  });

  // The routine had no history: the planner backfills its pre-edit state first.
  const [baseline, updated] = versionsOf(ops);
  assert.equal(baseline.kind, 'create');
  assert.equal(baseline.data.changeType, 'baseline');
  assert.equal(baseline.data.source, 'backfill');
  assert.equal(baseline.data.snapshot.exercises.length, 2);
  assert.equal(updated.kind, 'create');
  assert.equal(updated.data.changeType, 'updated');
  assert.equal(updated.data.source, 'mcp');
  assert.equal(updated.data.prevHash, baseline.data.snapshotHash);
  assert.ok(baseline.data.createdAtMs < updated.data.createdAtMs);
  assert.equal(updated.path, `${ROOT}routineHistory/${updated.data.id}`);

  // The merge keeps every other field of the stored routine.
  const stored = db.get('routines/push-day')!;
  assert.equal(stored.name, 'Push Day');
  assert.equal(stored.description, 'Chest and triceps');
  assert.equal(stored.order, 2);
  assert.equal(stored.createdAt, CREATED_AT);
  assert.equal(stored.legacyField, 'keep me');
  assert.equal(stored.updatedAt, TS);
  assert.equal(stored.exercises.length, 3);

  assert.equal(out.historyRecorded, true);
  assert.deepEqual(out.routine.exercises.map((e: Data) => e.id), ['bench-press_chest', 'dips_triceps', 'row_back']);
});

test('add: `index` inserts at that position, 0 and end included', async () => {
  for (const [index, expected] of [
    [0, ['row_back', 'bench-press_chest', 'dips_triceps']],
    [1, ['bench-press_chest', 'row_back', 'dips_triceps']],
    [2, ['bench-press_chest', 'dips_triceps', 'row_back']],
  ] as const) {
    const db = fakeDb(seed());
    ok(await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back', index }));
    assert.deepEqual(oneBatch(db)[0].data.exercises.map((e: Data) => e.id), expected);
  }
});

test('add: with stored history the new version chains to the latest one and no baseline is written', async () => {
  const v1 = { id: 'push-day_1', routineId: 'push-day', routineName: 'Push Day', changeType: 'created', source: 'routine-editor', createdAtMs: NOW_MS - 2000, snapshot: {}, snapshotHash: '11111111', prevHash: null };
  const v2 = { ...v1, id: 'push-day_2', changeType: 'updated', createdAtMs: NOW_MS - 1000, snapshotHash: '22222222', prevHash: '11111111' };
  const other = { ...v1, id: 'other_9', routineId: 'other', createdAtMs: NOW_MS + 999, snapshotHash: '99999999' };
  const db = fakeDb(seed({ 'routineHistory/push-day_2': v2, 'routineHistory/push-day_1': v1, 'routineHistory/other_9': other }));
  ok(await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }));
  const versions = versionsOf(oneBatch(db));
  assert.equal(versions.length, 1);
  assert.equal(versions[0].data.changeType, 'updated');
  assert.equal(versions[0].data.source, 'mcp');
  assert.equal(versions[0].data.prevHash, '22222222');
  assert.equal(versions[0].data.createdAtMs, NOW_MS);
});

test('add: refusals write nothing', async () => {
  const dup = fakeDb(seed());
  refused(await dup.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }), 'already_in_routine', dup);

  const noExercise = fakeDb(seed());
  refused(await noExercise.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'nope' }), 'not_found', noExercise);

  const noRoutine = fakeDb(seed());
  refused(await noRoutine.tools.add_exercise_to_routine({ routineId: 'nope', exerciseId: 'row_back' }), 'not_found', noRoutine);

  const pastEnd = fakeDb(seed());
  refused(await pastEnd.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back', index: 3 }), 'slot_mismatch', pastEnd);

  const many = Array.from({ length: MAX_ROUTINE_EXERCISES }, (_, i) => entry(`ex-${i}`, { name: `Ex ${i}`, muscleGroup: 'Chest' }));
  const full = fakeDb(seed({ 'routines/push-day': { ...pushDay(), exercises: many } }));
  refused(await full.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }), 'routine_full', full);
});

// ─── replace_exercise_in_routine ─────────────────────────────────────

test('replace: the slot keeps its position and set structure; one batch, source mcp', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 0, expectedExerciseId: 'bench-press_chest', newExerciseId: 'row_back' }));
  const ops = oneBatch(db);
  assert.deepEqual(ops[0].data, { exercises: [entry('row_back', row, 'superset'), entry('dips_triceps', dips)], updatedAt: TS });
  assert.deepEqual(ops[0].options, { merge: true });
  const versions = versionsOf(ops);
  assert.deepEqual(versions.map(v => [v.data.changeType, v.data.source]), [['baseline', 'backfill'], ['updated', 'mcp']]);
  assert.deepEqual(out.routine.exercises[0], { id: 'row_back', name: 'Row', muscleGroup: 'Back', setStructure: 'superset' });
});

test('replace: a wrong expected id writes nothing (slot_mismatch)', async () => {
  const wrongId = fakeDb(seed());
  refused(
    await wrongId.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 0, expectedExerciseId: 'dips_triceps', newExerciseId: 'row_back' }),
    'slot_mismatch',
    wrongId,
  );
  const pastEnd = fakeDb(seed());
  refused(
    await pastEnd.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 5, expectedExerciseId: 'bench-press_chest', newExerciseId: 'row_back' }),
    'slot_mismatch',
    pastEnd,
  );
});

test('replace: an exercise already in the routine, or an unknown one, writes nothing', async () => {
  const dup = fakeDb(seed());
  refused(
    await dup.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 0, expectedExerciseId: 'bench-press_chest', newExerciseId: 'dips_triceps' }),
    'already_in_routine',
    dup,
  );
  const unknown = fakeDb(seed());
  refused(
    await unknown.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 0, expectedExerciseId: 'bench-press_chest', newExerciseId: 'nope' }),
    'not_found',
    unknown,
  );
});

// ─── remove_exercise_from_routine ────────────────────────────────────

test('remove: one batch, the rest keep their order; the library exercise stays', async () => {
  const db = fakeDb(seed());
  ok(await db.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'bench-press_chest' }));
  const ops = oneBatch(db);
  assert.deepEqual(ops[0].data, { exercises: [entry('dips_triceps', dips)], updatedAt: TS });
  assert.deepEqual(versionsOf(ops).map(v => v.data.source), ['backfill', 'mcp']);
  assert.deepEqual(db.get('exercises/bench-press_chest'), bench);
});

test('remove: the last exercise, or one that is not in the routine, writes nothing', async () => {
  const last = fakeDb(seed({ 'routines/push-day': { ...pushDay(), exercises: [entry('dips_triceps', dips)] } }));
  refused(await last.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }), 'last_exercise', last);

  const absent = fakeDb(seed());
  refused(await absent.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'row_back' }), 'not_in_routine', absent);
});

// ─── reorder_routine_exercises ───────────────────────────────────────

test('reorder: one batch with the new order; entries keep their fields', async () => {
  const db = fakeDb(seed());
  ok(await db.tools.reorder_routine_exercises({ routineId: 'push-day', exerciseIds: ['dips_triceps', 'bench-press_chest'] }));
  const ops = oneBatch(db);
  assert.deepEqual(ops[0].data, { exercises: [entry('dips_triceps', dips), entry('bench-press_chest', bench, 'superset')], updatedAt: TS });
  assert.deepEqual(versionsOf(ops).map(v => [v.data.changeType, v.data.source]), [['baseline', 'backfill'], ['updated', 'mcp']]);
});

test('reorder: a different id set writes nothing (order_mismatch)', async () => {
  for (const exerciseIds of [
    ['dips_triceps'],
    ['dips_triceps', 'bench-press_chest', 'row_back'],
    ['dips_triceps', 'row_back'],
    ['dips_triceps', 'dips_triceps'],
  ]) {
    const db = fakeDb(seed());
    refused(await db.tools.reorder_routine_exercises({ routineId: 'push-day', exerciseIds }), 'order_mismatch', db);
  }
});

test('reorder: the same order records no new version', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.reorder_routine_exercises({ routineId: 'push-day', exerciseIds: ['bench-press_chest', 'dips_triceps'] }));
  assert.deepEqual(versionsOf(oneBatch(db)).map(v => v.data.changeType), ['baseline']);
  assert.equal(out.historyRecorded, false);
});

// ─── set_routine_set_structure ───────────────────────────────────────

/** A routine entry for the group tests; only the id and the structure matter. */
const g = (id: string, setStructure = 'normal') => entry(id, { name: id.toUpperCase(), muscleGroup: 'Chest' }, setStructure);
const armsDb = (exercises: Data[], extra: Record<string, Data> = {}) =>
  fakeDb(seed({ 'routines/arms': { name: 'Arms', description: '', order: 5, exercises }, ...extra }));
const structuresOf = (db: ReturnType<typeof fakeDb>) =>
  (db.get('routines/arms')!.exercises as Data[]).map(e => `${e.id}:${e.setStructure}`);

test('schemas: set_routine_set_structure takes a routine id, one of the five structures and 1 to 100 safe ids', () => {
  const s = writeToolSchemas.set_routine_set_structure;
  assert.deepEqual(Object.keys(s.shape).sort(), ['exerciseIds', 'routineId', 'setStructure']);
  for (const setStructure of ['normal', 'superset', 'triset', 'dropSet', 'restPause']) {
    assert.equal(s.safeParse({ routineId: 'arms', setStructure, exerciseIds: ['a', 'b'] }).success, true, setStructure);
  }
  for (const bad of [
    { routineId: 'arms', setStructure: 'giant set', exerciseIds: ['a'] },
    { routineId: 'arms', setStructure: 'Superset', exerciseIds: ['a', 'b'] },
    { routineId: 'arms', setStructure: 'superset', exerciseIds: [] },
    { routineId: 'arms', setStructure: 'superset', exerciseIds: ['a/b', 'c'] },
    { routineId: 'a/b', setStructure: 'superset', exerciseIds: ['a', 'b'] },
    { routineId: 'arms', setStructure: 'normal', exerciseIds: Array.from({ length: 101 }, (_, i) => `ex-${i}`) },
    { routineId: 'arms', exerciseIds: ['a', 'b'] },
    { routineId: 'arms', setStructure: 'superset' },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});

test('set structure: a superset on 2 consecutive ids is one batch with a baseline and an updated version, source mcp', async () => {
  const db = armsDb([g('a'), g('b'), g('c')]);
  const out = ok(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'b'] }));
  const ops = oneBatch(db);
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0], {
    kind: 'set',
    path: `${ROOT}routines/arms`,
    data: { exercises: [g('a', 'superset'), g('b', 'superset'), g('c')], updatedAt: TS },
    options: { merge: true },
  });
  const [baseline, updated] = versionsOf(ops);
  assert.deepEqual([baseline.data.changeType, baseline.data.source], ['baseline', 'backfill']);
  assert.deepEqual(baseline.data.snapshot.exercises.map((e: Data) => e.setStructure), ['normal', 'normal', 'normal']);
  assert.deepEqual([updated.data.changeType, updated.data.source], ['updated', 'mcp']);
  assert.deepEqual(updated.data.snapshot.exercises.map((e: Data) => e.setStructure), ['superset', 'superset', 'normal']);
  assert.equal(updated.data.prevHash, baseline.data.snapshotHash);
  assert.notEqual(updated.data.snapshotHash, baseline.data.snapshotHash);
  assert.equal(out.historyRecorded, true);
  assert.deepEqual(out.routine.exercises.map((e: Data) => e.setStructure), ['superset', 'superset', 'normal']);
  // The merge keeps the other fields of the routine.
  assert.equal(db.get('routines/arms')!.name, 'Arms');
  assert.equal(db.get('routines/arms')!.order, 5);
});

test('set structure: with stored history a pure structure change adds one updated version, source mcp', async () => {
  const v1 = { id: 'arms_1', routineId: 'arms', routineName: 'Arms', changeType: 'created', source: 'routine-editor', createdAtMs: NOW_MS - 1000, snapshot: {}, snapshotHash: '11111111', prevHash: null };
  const db = armsDb([g('a'), g('b'), g('c')], { 'routineHistory/arms_1': v1 });
  ok(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'dropSet', exerciseIds: ['c'] }));
  const versions = versionsOf(oneBatch(db));
  assert.deepEqual(versions.map(v => [v.data.changeType, v.data.source, v.data.prevHash]), [['updated', 'mcp', '11111111']]);
});

test('set structure: the order of the ids does not matter, their positions do', async () => {
  const reversed = armsDb([g('a'), g('b'), g('c'), g('d')]);
  ok(await reversed.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['c', 'b'] }));
  assert.deepEqual(structuresOf(reversed), ['a:normal', 'b:superset', 'c:superset', 'd:normal']);

  const triset = armsDb([g('a'), g('b'), g('c'), g('d')]);
  ok(await triset.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'triset', exerciseIds: ['d', 'b', 'c'] }));
  assert.deepEqual(structuresOf(triset), ['a:normal', 'b:triset', 'c:triset', 'd:triset']);

  const apart = armsDb([g('a'), g('b'), g('c'), g('d')]);
  refused(await apart.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'c'] }), 'not_consecutive', apart);

  const apartTriset = armsDb([g('a'), g('b'), g('c'), g('d')]);
  refused(await apartTriset.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'triset', exerciseIds: ['a', 'b', 'd'] }), 'not_consecutive', apartTriset);
});

test('set structure: a superset takes exactly 2 different ids and a triset exactly 3 (group_size)', async () => {
  for (const [setStructure, exerciseIds] of [
    ['superset', ['a']],
    ['superset', ['a', 'b', 'c']],
    ['superset', ['a', 'a']],
    ['triset', ['a', 'b']],
    ['triset', ['a', 'b', 'c', 'd']],
  ] as const) {
    const db = armsDb([g('a'), g('b'), g('c'), g('d')]);
    refused(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure, exerciseIds: [...exerciseIds] }), 'group_size', db);
  }
});

test('set structure: an unknown routine, an id outside the routine or a stored duplicate writes nothing', async () => {
  const noRoutine = armsDb([g('a'), g('b')]);
  refused(await noRoutine.tools.set_routine_set_structure({ routineId: 'nope', setStructure: 'superset', exerciseIds: ['a', 'b'] }), 'not_found', noRoutine);

  const absent = armsDb([g('a'), g('b')]);
  refused(await absent.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'row_back'] }), 'not_in_routine', absent);

  const twice = armsDb([g('a'), g('b'), g('a')]);
  refused(await twice.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'dropSet', exerciseIds: ['a'] }), 'conflict', twice);
});

test('set structure: a call that leaves an incomplete group writes nothing (incomplete_group)', async () => {
  // A third superset next to a pair.
  const third = armsDb([g('a', 'superset'), g('b', 'superset'), g('c'), g('d')]);
  const result = await third.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['b', 'c'] });
  refused(result, 'incomplete_group', third);
  assert.match(result.content[0].text, /incomplete superset.*"a", "b", "c"/);
  assert.match(result.content[0].text, /Nothing was written\./);

  for (const [setStructure, exerciseIds] of [
    ['normal', ['a']],
    ['dropSet', ['b']],
    ['triset', ['b', 'c', 'd']],
  ] as const) {
    const db = armsDb([g('a', 'superset'), g('b', 'superset'), g('c'), g('d', 'superset'), g('e', 'superset')]);
    refused(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure, exerciseIds: [...exerciseIds] }), 'incomplete_group', db);
  }

  // Two members of a triset to a superset leave the third one alone.
  const triset = armsDb([g('a', 'triset'), g('b', 'triset'), g('c', 'triset')]);
  refused(await triset.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'b'] }), 'incomplete_group', triset);
});

test('set structure: whole groups can be undone, added next to each other, or changed without a position rule', async () => {
  const undo = armsDb([g('a', 'superset'), g('b', 'superset'), g('c')]);
  ok(await undo.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'normal', exerciseIds: ['b', 'a'] }));
  assert.deepEqual(structuresOf(undo), ['a:normal', 'b:normal', 'c:normal']);

  const secondPair = armsDb([g('a', 'superset'), g('b', 'superset'), g('c'), g('d')]);
  ok(await secondPair.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['c', 'd'] }));
  assert.deepEqual(structuresOf(secondPair), ['a:superset', 'b:superset', 'c:superset', 'd:superset']);

  const dropSets = armsDb([g('a'), g('b'), g('c')]);
  ok(await dropSets.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'dropSet', exerciseIds: ['c', 'a'] }));
  assert.deepEqual(structuresOf(dropSets), ['a:dropSet', 'b:normal', 'c:dropSet']);

  const trisetToNormal = armsDb([g('a', 'triset'), g('b', 'triset'), g('c', 'triset')]);
  ok(await trisetToNormal.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'restPause', exerciseIds: ['a', 'b', 'c'] }));
  assert.deepEqual(structuresOf(trisetToNormal), ['a:restPause', 'b:restPause', 'c:restPause']);
});

test('set structure: an incomplete group that is already stored and untouched does not block a valid change', async () => {
  const lone = () => [g('a', 'superset'), g('x'), g('b'), g('c'), g('d', 'triset')];

  const unrelated = armsDb(lone());
  ok(await unrelated.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['b', 'c'] }));
  assert.deepEqual(structuresOf(unrelated), ['a:superset', 'x:normal', 'b:superset', 'c:superset', 'd:triset']);

  // One broken group is repaired while the other one stays.
  const repair = armsDb(lone());
  ok(await repair.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'normal', exerciseIds: ['a'] }));
  assert.deepEqual(structuresOf(repair), ['a:normal', 'x:normal', 'b:normal', 'c:normal', 'd:triset']);

  // The lone member gets its partner.
  const complete = armsDb([g('a', 'superset'), g('b'), g('c')]);
  ok(await complete.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'b'] }));
  assert.deepEqual(structuresOf(complete), ['a:superset', 'b:superset', 'c:normal']);

  // A change to the broken group that leaves it broken is still refused.
  const changed = armsDb([g('a', 'superset'), g('b', 'superset'), g('c', 'superset'), g('d')]);
  refused(await changed.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'dropSet', exerciseIds: ['b'] }), 'incomplete_group', changed);
});

test('set structure: a call that changes nothing answers ok and opens no batch', async () => {
  const db = armsDb([g('a', 'superset'), g('b', 'superset'), { ...g('c'), setStructure: undefined }]);
  const before = JSON.stringify(db.get('routines/arms'));
  const out = ok(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'superset', exerciseIds: ['a', 'b'] }));
  assert.equal(db.batches.length, 0);
  assert.equal(JSON.stringify(db.get('routines/arms')), before);
  assert.deepEqual(out, {
    ok: true,
    changed: false,
    routine: {
      id: 'arms',
      name: 'Arms',
      exercises: [
        { id: 'a', name: 'A', muscleGroup: 'Chest', setStructure: 'superset' },
        { id: 'b', name: 'B', muscleGroup: 'Chest', setStructure: 'superset' },
        { id: 'c', name: 'C', muscleGroup: 'Chest', setStructure: 'normal' },
      ],
    },
    historyRecorded: false,
  });

  // A stored entry without the field is normal already.
  const normal = ok(await db.tools.set_routine_set_structure({ routineId: 'arms', setStructure: 'normal', exerciseIds: ['c'] }));
  assert.equal(normal.changed, false);
  assert.equal(db.batches.length, 0);
});

// ─── Group guard on the other routine tools ──────────────────────────

test('add: a position inside a group writes nothing; before, after and between groups are fine', async () => {
  const pairs = () => [g('a', 'superset'), g('b', 'superset'), g('c', 'superset'), g('d', 'superset')];
  for (const index of [1, 3]) {
    const db = armsDb(pairs());
    const result = await db.tools.add_exercise_to_routine({ routineId: 'arms', exerciseId: 'row_back', index });
    refused(result, 'incomplete_group', db);
    assert.match(result.content[0].text, /Use a position before or after the group\./);
  }
  for (const index of [0, 2, 4, undefined]) {
    const db = armsDb(pairs());
    ok(await db.tools.add_exercise_to_routine({ routineId: 'arms', exerciseId: 'row_back', index }));
    assert.equal(structuresOf(db).length, 5);
  }
});

test('remove: a member of a group writes nothing; an exercise outside a group is removed', async () => {
  const list = () => [g('a', 'superset'), g('b', 'superset'), g('x'), g('c', 'triset'), g('d', 'triset'), g('e', 'triset')];
  for (const exerciseId of ['a', 'b', 'd']) {
    const db = armsDb(list());
    const result = await db.tools.remove_exercise_from_routine({ routineId: 'arms', exerciseId });
    refused(result, 'incomplete_group', db);
    assert.match(result.content[0].text, /set_routine_set_structure first\./);
  }
  const db = armsDb(list());
  ok(await db.tools.remove_exercise_from_routine({ routineId: 'arms', exerciseId: 'x' }));
  assert.deepEqual(structuresOf(db), ['a:superset', 'b:superset', 'c:triset', 'd:triset', 'e:triset']);

  // Removing the extra member of an incomplete run repairs it.
  const repair = armsDb([g('a', 'superset'), g('b', 'superset'), g('c', 'superset')]);
  ok(await repair.tools.remove_exercise_from_routine({ routineId: 'arms', exerciseId: 'c' }));
  assert.deepEqual(structuresOf(repair), ['a:superset', 'b:superset']);
});

test('reorder: an order that splits a group writes nothing; a group moved as a whole is stored', async () => {
  const list = () => [g('a', 'superset'), g('b', 'superset'), g('x'), g('y')];
  const split = armsDb(list());
  const result = await split.tools.reorder_routine_exercises({ routineId: 'arms', exerciseIds: ['a', 'x', 'b', 'y'] });
  refused(result, 'incomplete_group', split);
  assert.match(result.content[0].text, /Keep the exercises of a group next to each other/);

  const moved = armsDb(list());
  ok(await moved.tools.reorder_routine_exercises({ routineId: 'arms', exerciseIds: ['x', 'b', 'a', 'y'] }));
  assert.deepEqual(structuresOf(moved), ['x:normal', 'b:superset', 'a:superset', 'y:normal']);

  // Two pairs moved next to each other are still two pairs.
  const merged = armsDb([g('a', 'superset'), g('b', 'superset'), g('x'), g('c', 'superset'), g('d', 'superset')]);
  ok(await merged.tools.reorder_routine_exercises({ routineId: 'arms', exerciseIds: ['x', 'a', 'b', 'c', 'd'] }));
  assert.equal(merged.batches.length, 1);
});

test('reorder: an order that pairs a group differently writes nothing; swaps inside a pair and whole pairs moved are stored', async () => {
  const pairs = () => [g('a', 'superset'), g('b', 'superset'), g('c', 'superset'), g('d', 'superset')];
  const repaired = armsDb(pairs());
  const result = await repaired.tools.reorder_routine_exercises({ routineId: 'arms', exerciseIds: ['a', 'c', 'd', 'b'] });
  refused(result, 'incomplete_group', repaired);
  assert.match(result.content[0].text, /pair its exercises differently/);

  for (const exerciseIds of [['b', 'a', 'c', 'd'], ['c', 'd', 'a', 'b']]) {
    const db = armsDb(pairs());
    ok(await db.tools.reorder_routine_exercises({ routineId: 'arms', exerciseIds }));
    assert.deepEqual(structuresOf(db), exerciseIds.map(id => `${id}:superset`));
  }
});

test('replace: a swap inside a group is never refused and keeps the structure', async () => {
  const pair = armsDb([g('a', 'superset'), g('b', 'superset'), g('c')]);
  ok(await pair.tools.replace_exercise_in_routine({ routineId: 'arms', index: 1, expectedExerciseId: 'b', newExerciseId: 'row_back' }));
  assert.deepEqual(structuresOf(pair), ['a:superset', 'row_back:superset', 'c:normal']);

  // Also inside a group that is already incomplete: the swap does not change it.
  const broken = armsDb([g('a', 'superset'), g('b', 'superset'), g('c', 'superset')]);
  ok(await broken.tools.replace_exercise_in_routine({ routineId: 'arms', index: 2, expectedExerciseId: 'c', newExerciseId: 'row_back' }));
  assert.deepEqual(structuresOf(broken), ['a:superset', 'b:superset', 'row_back:superset']);
});

// ─── update_exercise ─────────────────────────────────────────────────

test('schemas: update_exercise takes the id and seven optional fields, and refuses every other key', () => {
  const s = writeToolSchemas.update_exercise;
  assert.deepEqual(Object.keys(s.shape).sort(), [
    'dumbbellLoad', 'exerciseId', 'exerciseSetup', 'loadIncrementKg', 'progressionSince', 'progressiveOverload', 'targetNotes', 'warmupTemplate',
  ]);
  assert.deepEqual(s.parse({ exerciseId: 'row_back', targetNotes: '  Lats ' }), { exerciseId: 'row_back', targetNotes: 'Lats' });
  for (const good of [
    { exerciseId: 'row_back', targetNotes: '', exerciseSetup: 'y'.repeat(2000), progressiveOverload: '8-12 reps' },
    { exerciseId: 'row_back', warmupTemplate: 'MACHINE_COMPOUND' },
    { exerciseId: 'row_back', loadIncrementKg: 0.25, dumbbellLoad: 'perHand' },
    { exerciseId: 'row_back', loadIncrementKg: 1.25, dumbbellLoad: 'total' },
    { exerciseId: 'row_back', loadIncrementKg: 25 },
    { exerciseId: 'row_back', loadIncrementKg: null, dumbbellLoad: null },
    { exerciseId: 'row_back', progressionSince: '2027-01-08' },
    { exerciseId: 'row_back', progressionSince: null },
  ]) {
    assert.equal(s.safeParse(good).success, true, JSON.stringify(good).slice(0, 80));
  }
  for (const bad of [
    { targetNotes: 'Lats' },
    { exerciseId: 'a/b', targetNotes: 'Lats' },
    { exerciseId: 'row_back', name: 'Renamed' },
    { exerciseId: 'row_back', muscleGroup: 'Chest' },
    { exerciseId: 'row_back', trackProgression: true },
    { exerciseId: 'row_back', setStructure: 'superset' },
    { exerciseId: 'row_back', instructions: 'x' },
    { exerciseId: 'row_back', targetNotes: 'y'.repeat(2001) },
    { exerciseId: 'row_back', targetNotes: null },
    { exerciseId: 'row_back', warmupTemplate: 'machine' },
    { exerciseId: 'row_back', warmupTemplate: null },
    { exerciseId: 'row_back', loadIncrementKg: 0 },
    { exerciseId: 'row_back', loadIncrementKg: -2.5 },
    { exerciseId: 'row_back', loadIncrementKg: 25.25 },
    { exerciseId: 'row_back', loadIncrementKg: 0.1 },
    { exerciseId: 'row_back', loadIncrementKg: '2.5' },
    { exerciseId: 'row_back', dumbbellLoad: 'each' },
    { exerciseId: 'row_back', progressionSince: '2027-02-30' },
    { exerciseId: 'row_back', progressionSince: '' },
    { exerciseId: 'row_back', coachTarget: null },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});

test('update_exercise: no field, or an unknown id, writes nothing', async () => {
  const empty = fakeDb(seed());
  refused(await empty.tools.update_exercise({ exerciseId: 'bench-press_chest' }), 'no_fields', empty);

  const unknown = fakeDb(seed());
  refused(await unknown.tools.update_exercise({ exerciseId: 'nope', targetNotes: 'x' }), 'not_found', unknown);
});

test('update_exercise: loadIncrementKg and dumbbellLoad are one update on the exercise and touch no routine', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', loadIncrementKg: 2.5, dumbbellLoad: 'perHand' }));
  assert.deepEqual(oneBatch(db), [
    {
      kind: 'update',
      path: `${ROOT}exercises/bench-press_chest`,
      data: { loadIncrementKg: 2.5, dumbbellLoad: 'perHand', userEdited: true, updatedAt: TS },
    },
  ]);
  // Every other stored field stays.
  assert.deepEqual(db.get('exercises/bench-press_chest'), { ...bench, loadIncrementKg: 2.5, dumbbellLoad: 'perHand', userEdited: true, updatedAt: TS });
  assert.deepEqual(out, {
    ok: true,
    changed: ['loadIncrementKg', 'dumbbellLoad'],
    exercise: {
      id: 'bench-press_chest',
      name: 'Bench Press',
      muscleGroup: 'Chest',
      targetNotes: 'Mid chest',
      exerciseSetup: 'Flat',
      progressiveOverload: '6-8',
      repRange: { min: 6, max: 8 },
      warmupTemplate: 'HEAVY_BARBELL',
      loadIncrementKg: 2.5,
      dumbbellLoad: 'perHand',
    },
    routinesUpdated: [],
  });
});

test('update_exercise: a text change goes to every routine that holds the exercise, in the same batch, source mcp', async () => {
  const pullDay = { name: 'Pull Day', order: 3, exercises: [entry('row_back', row)] };
  const legDay = { name: 'Leg Day', order: 4, exercises: [entry('row_back', row), entry('bench-press_chest', bench)] };
  const db = fakeDb(seed({ 'routines/pull-day': pullDay, 'routines/leg-day': legDay }));
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: ' Upper chest ' }));
  const ops = oneBatch(db);
  const edited = { ...bench, targetNotes: 'Upper chest' };

  assert.deepEqual(ops[0], {
    kind: 'update',
    path: `${ROOT}exercises/bench-press_chest`,
    data: { targetNotes: 'Upper chest', userEdited: true, updatedAt: TS },
  });
  const routineOps = ops.filter(op => op.path.startsWith(`${ROOT}routines/`));
  assert.deepEqual(routineOps, [
    {
      kind: 'set',
      path: `${ROOT}routines/push-day`,
      // The slot keeps its position and set structure.
      data: { exercises: [entry('bench-press_chest', edited, 'superset'), entry('dips_triceps', dips)], updatedAt: TS },
      options: { merge: true },
    },
    {
      kind: 'set',
      path: `${ROOT}routines/leg-day`,
      data: { exercises: [entry('row_back', row), entry('bench-press_chest', edited)], updatedAt: TS },
      options: { merge: true },
    },
  ]);
  // A routine without the exercise is not written.
  assert.equal(db.get('routines/pull-day'), pullDay);
  assert.equal(db.get('routines/push-day')!.legacyField, 'keep me');

  // One baseline (the state before) and one mcp version per routine.
  const versions = versionsOf(ops);
  assert.equal(routineOps.length + versions.length + 1, ops.length);
  for (const routineId of ['push-day', 'leg-day']) {
    const own = versions.filter(v => v.data.routineId === routineId);
    assert.deepEqual(own.map(v => [v.kind, v.data.changeType, v.data.source]), [
      ['create', 'baseline', 'backfill'],
      ['create', 'updated', 'mcp'],
    ]);
    assert.equal(own[1].data.prevHash, own[0].data.snapshotHash);
    const snapshotEntry = own[1].data.snapshot.exercises.find((e: Data) => e.id === 'bench-press_chest');
    assert.equal(snapshotEntry.targetNotes, 'Upper chest');
  }
  assert.deepEqual(out.changed, ['targetNotes']);
  assert.equal(out.exercise.targetNotes, 'Upper chest');
  assert.deepEqual(out.routinesUpdated, [
    { id: 'push-day', name: 'Push Day', historyRecorded: true },
    { id: 'leg-day', name: 'Leg Day', historyRecorded: true },
  ]);
});

test('update_exercise: a rep range change rewrites the routine copy but records no new version, like the app', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', progressiveOverload: '8-12 reps' }));
  const ops = oneBatch(db);
  assert.deepEqual(ops[0].data, { progressiveOverload: '8-12 reps', userEdited: true, updatedAt: TS });
  assert.deepEqual(ops[1].data.exercises[0], entry('bench-press_chest', { ...bench, progressiveOverload: '8-12 reps' }, 'superset'));
  // The history hash does not hold the rep range: only the backfilled baseline is written.
  assert.deepEqual(versionsOf(ops).map(v => v.data.changeType), ['baseline']);
  assert.deepEqual(out.exercise.repRange, { min: 8, max: 12 });
  assert.deepEqual(out.routinesUpdated, [{ id: 'push-day', name: 'Push Day', historyRecorded: false }]);
});

test('update_exercise: the routine copy gets the three text fields as the library holds them after the change', async () => {
  const stale = { ...pushDay(), exercises: [{ ...entry('bench-press_chest', bench, 'superset'), exerciseSetup: 'Old setup' }, entry('dips_triceps', dips)] };
  const db = fakeDb(seed({ 'routines/push-day': stale }));
  ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', progressiveOverload: '5-8 reps' }));
  assert.deepEqual(oneBatch(db)[1].data.exercises[0], entry('bench-press_chest', { ...bench, progressiveOverload: '5-8 reps' }, 'superset'));
});

test('update_exercise: an empty string clears a text field', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', exerciseSetup: '' }));
  const ops = oneBatch(db);
  assert.deepEqual(ops[0].data, { exerciseSetup: '', userEdited: true, updatedAt: TS });
  assert.equal(ops[1].data.exercises[0].exerciseSetup, '');
  assert.equal('exerciseSetup' in out.exercise, false);
});

test('update_exercise: warmupTemplate writes the field path only, keeps the other warm-up keys and touches no routine', async () => {
  const withRounding = { ...bench, warmup: { template: 'HEAVY_BARBELL', roundingIncrementKg: 2.5, overrideSteps: [{ type: 'LABEL', reps: '10', rest: '60s' }] } };
  const db = fakeDb(seed({ 'exercises/bench-press_chest': withRounding }));
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', warmupTemplate: 'MACHINE_COMPOUND' }));
  assert.deepEqual(oneBatch(db), [
    {
      kind: 'update',
      path: `${ROOT}exercises/bench-press_chest`,
      data: { 'warmup.template': 'MACHINE_COMPOUND', userEdited: true, updatedAt: TS },
    },
  ]);
  assert.deepEqual(db.get('exercises/bench-press_chest')!.warmup, { ...withRounding.warmup, template: 'MACHINE_COMPOUND' });
  assert.deepEqual(out.changed, ['warmupTemplate']);
  assert.equal(out.exercise.warmupTemplate, 'MACHINE_COMPOUND');

  // An exercise with no stored warm-up gets a warm-up that holds the template.
  const bare = fakeDb(seed());
  ok(await bare.tools.update_exercise({ exerciseId: 'row_back', warmupTemplate: 'ISOLATION' }));
  assert.deepEqual(bare.get('exercises/row_back')!.warmup, { template: 'ISOLATION' });
});

test('update_exercise: null removes loadIncrementKg and dumbbellLoad', async () => {
  const stored = { ...bench, loadIncrementKg: 5, dumbbellLoad: 'total' };
  const db = fakeDb(seed({ 'exercises/bench-press_chest': stored }));
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', loadIncrementKg: null, dumbbellLoad: null }));
  assert.deepEqual(oneBatch(db), [
    {
      kind: 'update',
      path: `${ROOT}exercises/bench-press_chest`,
      data: { loadIncrementKg: REMOVE, dumbbellLoad: REMOVE, userEdited: true, updatedAt: TS },
    },
  ]);
  const after = db.get('exercises/bench-press_chest')!;
  assert.equal('loadIncrementKg' in after, false);
  assert.equal('dumbbellLoad' in after, false);
  assert.deepEqual(out.changed, ['loadIncrementKg', 'dumbbellLoad']);
  assert.equal('loadIncrementKg' in out.exercise, false);
  assert.equal('dumbbellLoad' in out.exercise, false);

  // One of the two: the other stays.
  const one = fakeDb(seed({ 'exercises/bench-press_chest': stored }));
  ok(await one.tools.update_exercise({ exerciseId: 'bench-press_chest', dumbbellLoad: null }));
  assert.equal(one.get('exercises/bench-press_chest')!.loadIncrementKg, 5);
  assert.equal('dumbbellLoad' in one.get('exercises/bench-press_chest')!, false);
});

test('update_exercise: values equal to the stored ones open no batch', async () => {
  const stored = { ...bench, loadIncrementKg: 5 };
  const db = fakeDb(seed({ 'exercises/bench-press_chest': stored }));
  const out = ok(
    await db.tools.update_exercise({
      exerciseId: 'bench-press_chest',
      targetNotes: 'Mid chest',
      warmupTemplate: 'HEAVY_BARBELL',
      loadIncrementKg: 5,
      // Not stored, so there is nothing to remove.
      dumbbellLoad: null,
    }),
  );
  assert.equal(db.batches.length, 0);
  assert.deepEqual(out.changed, []);
  assert.deepEqual(out.routinesUpdated, []);
  assert.equal(out.exercise.loadIncrementKg, 5);
  assert.equal(db.get('exercises/bench-press_chest'), stored);
});

test('update_exercise: only the changed fields are written', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Mid chest', loadIncrementKg: 2.5 }));
  assert.deepEqual(oneBatch(db), [
    { kind: 'update', path: `${ROOT}exercises/bench-press_chest`, data: { loadIncrementKg: 2.5, userEdited: true, updatedAt: TS } },
  ]);
  assert.deepEqual(out.changed, ['loadIncrementKg']);
});

test('update_exercise: an exercise removed before the commit fails the batch; no document appears and no routine changes', async () => {
  const db = fakeDb(seed(), { beforeCommit: store => store.delete(`${ROOT}exercises/bench-press_chest`) });
  const routineBefore = JSON.stringify(db.get('routines/push-day'));
  const result = await db.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest', loadIncrementKg: 2.5 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^conflict: /);
  assert.doesNotMatch(result.content[0].text, /fake-owner|users\//);
  assert.equal(db.store.has(`${ROOT}exercises/bench-press_chest`), false);
  assert.equal(JSON.stringify(db.get('routines/push-day')), routineBefore);
  assert.equal([...db.store.keys()].some(p => p.includes('/routineHistory/')), false);
});

test('update_exercise: a missing document is a conflict for the numeric gRPC code and for the string form', async () => {
  for (const notFoundCode of [5, 'not-found']) {
    const db = fakeDb(seed(), { notFoundCode, beforeCommit: store => store.delete(`${ROOT}exercises/bench-press_chest`) });
    const result = await db.tools.update_exercise({ exerciseId: 'bench-press_chest', loadIncrementKg: 2.5 });
    assert.equal(result.isError, true, `code ${String(notFoundCode)}`);
    assert.match(result.content[0].text, /^conflict: .*Nothing was written\./, `code ${String(notFoundCode)}`);
    assert.equal(db.store.has(`${ROOT}exercises/bench-press_chest`), false);
  }
  // Any other failure of the commit stays write_failed.
  const other = fakeDb(seed(), { notFoundCode: 13, beforeCommit: store => store.delete(`${ROOT}exercises/bench-press_chest`) });
  const result = await other.tools.update_exercise({ exerciseId: 'bench-press_chest', loadIncrementKg: 2.5 });
  assert.match(result.content[0].text, /^write_failed: /);
});

test('update_exercise: a routine list or a routine the tool cannot read in full refuses a text change', async () => {
  const many: Record<string, Data> = {};
  for (let i = 0; i <= MAX_ROUTINES; i++) many[`routines/r-${i}`] = { name: `R ${i}`, order: 10 + i, exercises: [entry('row_back', row)] };
  const truncated = fakeDb(seed(many));
  refused(await truncated.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest' }), 'conflict', truncated);

  const unreadable = { ...pushDay(), exercises: [{ name: 'No id', muscleGroup: 'Chest' }, entry('bench-press_chest', bench)] };
  const badEntry = fakeDb(seed({ 'routines/push-day': unreadable }));
  refused(await badEntry.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest' }), 'conflict', badEntry);

  const badVersion = fakeDb(seed({ 'routineHistory/push-day_1': { routineId: 'push-day', snapshotHash: 'x' } }));
  refused(await badVersion.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest' }), 'conflict', badVersion);

  // A library-only field reads no routine, so the same data does not stop it.
  const libraryOnly = fakeDb(seed(many));
  ok(await libraryOnly.tools.update_exercise({ exerciseId: 'bench-press_chest', loadIncrementKg: 2.5 }));
  assert.equal(oneBatch(libraryOnly).length, 1);
});

test('update_exercise: a failed commit is write_failed, and nothing changed', async () => {
  const db = fakeDb(seed(), { failCommit: true });
  const before = JSON.stringify([...db.store.entries()]);
  const result = await db.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^write_failed: /);
  assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
  assert.equal(JSON.stringify([...db.store.entries()]), before);
});

// ─── History and stored data the tools cannot trust ──────────────────

test('a truncated history read refuses with conflict and writes nothing', async () => {
  const history: Record<string, Data> = {};
  for (let i = 0; i <= MAX_ROUTINE_HISTORY; i++) {
    history[`routineHistory/push-day_${i}`] = { routineId: 'push-day', createdAtMs: i, snapshotHash: 'x' };
  }
  const db = fakeDb(seed(history));
  refused(await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }), 'conflict', db);
});

test('a stored version or routine entry the tool cannot read refuses with conflict', async () => {
  const badVersion = fakeDb(seed({ 'routineHistory/push-day_1': { routineId: 'push-day', snapshotHash: 'x' } }));
  refused(await badVersion.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }), 'conflict', badVersion);

  const badEntry = fakeDb(seed({ 'routines/push-day': { ...pushDay(), exercises: [{ name: 'No id', muscleGroup: 'Chest' }, entry('dips_triceps', dips)] } }));
  refused(await badEntry.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }), 'conflict', badEntry);

  const twice = fakeDb(seed({ 'routines/push-day': { ...pushDay(), exercises: [entry('dips_triceps', dips), entry('dips_triceps', dips), entry('row_back', row)] } }));
  refused(await twice.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }), 'conflict', twice);
});

// ─── All tools together ──────────────────────────────────────────────

test('every routine tool: exactly one batch and one commit, owner paths only, new versions with source mcp', async () => {
  const calls: Array<(t: ReturnType<typeof fakeDb>['tools']) => Promise<ToolResult>> = [
    t => t.create_routine({ name: 'Pull Day', exerciseIds: ['row_back'] }),
    t => t.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back', index: 0 }),
    t => t.replace_exercise_in_routine({ routineId: 'push-day', index: 1, expectedExerciseId: 'dips_triceps', newExerciseId: 'row_back' }),
    t => t.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }),
    t => t.reorder_routine_exercises({ routineId: 'push-day', exerciseIds: ['dips_triceps', 'bench-press_chest'] }),
  ];
  for (const call of calls) {
    const db = fakeDb(seed());
    ok(await call(db.tools));
    const ops = oneBatch(db);
    const routineOps = ops.filter(op => op.path.startsWith(`${ROOT}routines/`));
    const versions = versionsOf(ops);
    assert.equal(routineOps.length, 1, 'one routine write');
    assert.equal(routineOps.length + versions.length, ops.length, 'only the routine and its versions');
    assert.ok(versions.length >= 1);
    for (const version of versions) {
      assert.equal(version.kind, 'create');
      // The only version that is not from this tool is the planner's backfilled baseline.
      assert.equal(version.data.source, version.data.changeType === 'baseline' ? 'backfill' : 'mcp');
    }
    assert.equal(versions.filter(v => v.data.source === 'mcp').length, 1);
  }
});

// ─── set_schedule_day ────────────────────────────────────────────────

// NOW is Friday 2027-01-15, 09:00 in Berlin: the window is Monday 2027-01-11 to 2027-02-12.
const MONDAY = '2027-01-11';
const TODAY = '2027-01-15';
const LAST_DAY = '2027-02-12';

test('schemas: set_schedule_day takes a real date and 0 to 3 strict items', () => {
  const s = writeToolSchemas.set_schedule_day;
  assert.deepEqual(
    s.parse({ date: TODAY, items: [{ kind: 'routine', routineId: 'push-day' }, { kind: 'activity', activity: '  boxing ' }] }),
    { date: TODAY, items: [{ kind: 'routine', routineId: 'push-day' }, { kind: 'activity', activity: 'boxing' }] },
  );
  assert.equal(s.safeParse({ date: TODAY, items: [] }).success, true);
  assert.equal(s.safeParse({ date: TODAY, items: [{ kind: 'rest' }] }).success, true);
  assert.equal(s.safeParse({ date: TODAY, items: [{ kind: 'activity', activity: 'x'.repeat(40) }] }).success, true);
  const rest = { kind: 'rest' };
  for (const bad of [
    { items: [] },
    { date: TODAY },
    { date: '2027-02-30', items: [] },
    { date: '2027-1-15', items: [] },
    { date: 'tomorrow', items: [] },
    { date: '2027-W02', items: [] },
    { date: TODAY, items: [rest, rest, rest, rest] },
    { date: TODAY, items: [{ kind: 'gym' }] },
    { date: TODAY, items: [{}] },
    { date: TODAY, items: [{ kind: 'routine' }] },
    { date: TODAY, items: [{ kind: 'routine', routineId: 'a/b' }] },
    // The name comes from the routine, never from the input.
    { date: TODAY, items: [{ kind: 'routine', routineId: 'push-day', routineName: 'Hacked' }] },
    { date: TODAY, items: [{ kind: 'activity' }] },
    { date: TODAY, items: [{ kind: 'activity', activity: '   ' }] },
    { date: TODAY, items: [{ kind: 'activity', activity: 'x'.repeat(41) }] },
    { date: TODAY, items: [{ kind: 'rest', activity: 'boxing' }] },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});

test('set_schedule_day: one batch, one merge at schedule/{date}; the routine name is the stored one', async () => {
  const db = fakeDb(seed());
  const out = ok(await db.tools.set_schedule_day({
    date: TODAY,
    items: [{ kind: 'routine', routineId: 'push-day' }, { kind: 'activity', activity: ' boxing ' }],
  }));
  const items = [
    { kind: 'routine', routineId: 'push-day', routineName: 'Push Day' },
    { kind: 'activity', activity: 'boxing' },
  ];
  assert.deepEqual(oneBatch(db), [
    { kind: 'set', path: `${ROOT}schedule/${TODAY}`, data: { date: TODAY, items, updatedAt: TS }, options: { merge: true } },
  ]);
  assert.deepEqual(out, { ok: true, date: TODAY, scheduled: items });
  // No routine, exercise, history or log document is touched.
  assert.deepEqual(db.get('routines/push-day'), pushDay());
});

test('set_schedule_day: a second call replaces the items of the day and leaves other days alone', async () => {
  const db = fakeDb(seed({
    [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'rest' }], note: 'kept' },
    [`schedule/${MONDAY}`]: { date: MONDAY, items: [{ kind: 'activity', activity: 'swim' }] },
  }));
  ok(await db.tools.set_schedule_day({ date: TODAY, items: [{ kind: 'routine', routineId: 'push-day' }, { kind: 'activity', activity: 'boxing' }] }));
  ok(await db.tools.set_schedule_day({ date: TODAY, items: [{ kind: 'activity', activity: 'run' }] }));
  assert.equal(db.batches.length, 2);
  // Nothing of the first two states is left; a field the tool does not know stays (merge).
  assert.deepEqual(db.get(`schedule/${TODAY}`), { date: TODAY, items: [{ kind: 'activity', activity: 'run' }], updatedAt: TS, note: 'kept' });
  assert.deepEqual(db.get(`schedule/${MONDAY}`), { date: MONDAY, items: [{ kind: 'activity', activity: 'swim' }] });
});

test('set_schedule_day: empty items clear the day; the document stays, with no items', async () => {
  const db = fakeDb(seed({ [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'rest' }] } }));
  const out = ok(await db.tools.set_schedule_day({ date: TODAY, items: [] }));
  assert.deepEqual(out, { ok: true, date: TODAY, scheduled: null });
  assert.deepEqual(oneBatch(db), [
    { kind: 'set', path: `${ROOT}schedule/${TODAY}`, data: { date: TODAY, items: [], updatedAt: TS }, options: { merge: true } },
  ]);
  assert.deepEqual(db.get(`schedule/${TODAY}`), { date: TODAY, items: [], updatedAt: TS });

  // A rest day is one item.
  const rest = fakeDb(seed());
  assert.deepEqual(ok(await rest.tools.set_schedule_day({ date: TODAY, items: [{ kind: 'rest' }] })).scheduled, [{ kind: 'rest' }]);
});

test('set_schedule_day: the window is Monday of the current Berlin week to today + 28; outside it nothing is written', async () => {
  const rest = [{ kind: 'rest' as const }];
  for (const date of [MONDAY, '2027-01-13', TODAY, LAST_DAY]) {
    const db = fakeDb(seed());
    ok(await db.tools.set_schedule_day({ date, items: rest }));
    assert.equal(oneBatch(db)[0].path, `${ROOT}schedule/${date}`);
  }
  for (const date of ['2027-01-10', '2027-02-13', '2026-01-15', '2028-01-15', '2027-02-30', 'today', '../routines/push-day']) {
    const db = fakeDb(seed());
    const result = await db.tools.set_schedule_day({ date, items: rest });
    refused(result, 'out_of_window', db);
    assert.match(result.content[0].text, /2027-01-11 to 2027-02-12/);
  }

  // 00:30 on a Monday in Berlin is still Sunday in UTC: the Berlin date decides.
  const berlinMonday = { now: () => new Date('2026-03-15T23:30:00Z') };
  for (const date of ['2026-03-16', '2026-04-13']) {
    const db = fakeDb(seed(), berlinMonday);
    ok(await db.tools.set_schedule_day({ date, items: rest }));
  }
  for (const date of ['2026-03-15', '2026-03-09', '2026-04-14']) {
    const db = fakeDb(seed(), berlinMonday);
    refused(await db.tools.set_schedule_day({ date, items: rest }), 'out_of_window', db);
  }
});

test('set_schedule_day: an unknown routine writes nothing (not_found), also next to valid items', async () => {
  const db = fakeDb(seed());
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [{ kind: 'routine', routineId: 'no-such-day' }] }), 'not_found', db);
  refused(
    await db.tools.set_schedule_day({
      date: TODAY,
      items: [{ kind: 'routine', routineId: 'push-day' }, { kind: 'activity', activity: 'boxing' }, { kind: 'routine', routineId: 'no-such-day' }],
    }),
    'not_found',
    db,
  );
  assert.equal(db.get(`schedule/${TODAY}`), undefined);
});

test('set_schedule_day: rest next to another item, a routine listed twice or more than 3 items writes nothing', async () => {
  const db = fakeDb(seed({ 'routines/pull-day': { name: 'Pull Day', order: 3, exercises: [] } }));
  const push = { kind: 'routine' as const, routineId: 'push-day' };
  const boxing = { kind: 'activity' as const, activity: 'boxing' };
  const rest = { kind: 'rest' as const };
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [rest, boxing] }), 'rest_not_alone', db);
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [push, rest] }), 'rest_not_alone', db);
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [rest, rest] }), 'rest_not_alone', db);
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [push, boxing, push] }), 'duplicate_routine', db);
  refused(await db.tools.set_schedule_day({ date: TODAY, items: [boxing, boxing, boxing, boxing] }), 'too_many_items', db);

  // Two different routines and an activity on one day are fine.
  const out = ok(await db.tools.set_schedule_day({ date: TODAY, items: [push, { kind: 'routine', routineId: 'pull-day' }, boxing] }));
  assert.deepEqual(out.scheduled.map((item: { kind: string; routineName?: string }) => item.routineName ?? item.kind), ['Push Day', 'Pull Day', 'activity']);
  oneBatch(db);
});

test('set_schedule_day: a failed commit is write_failed with no internal detail', async () => {
  const db = fakeDb(seed(), { failCommit: true });
  const result = await db.tools.set_schedule_day({ date: TODAY, items: [{ kind: 'rest' }] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^write_failed: /);
  assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
  assert.equal(db.get(`schedule/${TODAY}`), undefined);
});

// ─── Failures ────────────────────────────────────────────────────────

test('a failed read is write_failed with no internal detail, and opens no batch', async () => {
  const db = fakeDb(seed(), { failRead: true });
  const results = [
    await db.tools.create_exercise({ name: 'Cable Fly', muscleGroup: 'Chest' }),
    await db.tools.create_routine({ name: 'Pull Day', exerciseIds: ['row_back'] }),
    await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' }),
    await db.tools.replace_exercise_in_routine({ routineId: 'push-day', index: 0, expectedExerciseId: 'bench-press_chest', newExerciseId: 'row_back' }),
    await db.tools.remove_exercise_from_routine({ routineId: 'push-day', exerciseId: 'dips_triceps' }),
    await db.tools.reorder_routine_exercises({ routineId: 'push-day', exerciseIds: ['dips_triceps', 'bench-press_chest'] }),
    await db.tools.update_exercise({ exerciseId: 'bench-press_chest', targetNotes: 'Upper chest' }),
    await db.tools.set_schedule_day({ date: MONDAY, items: [{ kind: 'routine', routineId: 'push-day' }] }),
  ];
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^write_failed: /);
    assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
  }
  assert.equal(db.batches.length, 0);
});

test('a failed commit is write_failed with no internal detail, and the stored routine is unchanged', async () => {
  const db = fakeDb(seed(), { failCommit: true });
  const before = JSON.stringify(db.get('routines/push-day'));
  const result = await db.tools.add_exercise_to_routine({ routineId: 'push-day', exerciseId: 'row_back' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^write_failed: /);
  assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
  assert.equal(JSON.stringify(db.get('routines/push-day')), before);
});

// ─── Workout session: start_workout, log_set, finish_workout ─────────
// NOW is 2027-01-15 09:00 in Berlin.

const YESTERDAY = '2027-01-14';
const LAST_WEEK = '2027-01-08';
const BENCH = 'bench-press_chest';
const DIPS = 'dips_triceps';
const LOG_PATH = new RegExp(`^users/${OWNER}/(workoutLogs/\\d{4}-\\d{2}-\\d{2}|performanceEntries/[^/]+)$`);

const benchEntry = () => ({
  lastPerformedDate: berlinMidnightMs(LAST_WEEK),
  lastPerformedSets: [{ reps: 8, weight: 80 }, { reps: 7, weight: 80 }],
  personalRecord: { reps: 8, weight: 80, date: berlinMidnightMs(LAST_WEEK), logId: LAST_WEEK },
});

const lastWeekLog = () => ({
  id: LAST_WEEK,
  date: LAST_WEEK,
  routineId: 'push-day',
  routineName: 'Push Day',
  notes: '',
  isDeload: false,
  exerciseIds: [BENCH, DIPS],
  exercises: [
    { id: 'old-row-1', exerciseId: BENCH, name: 'Bench Press', muscleGroup: 'Chest', performed: true, sets: [{ id: 'o1', reps: 8, weight: 80 }, { id: 'o2', reps: 7, weight: 80 }] },
    { id: 'old-row-2', exerciseId: DIPS, name: 'Dips', muscleGroup: 'Triceps', performed: true, sets: [{ id: 'o3', reps: 10, weight: 0 }] },
  ],
});

const gymSeed = (extra: Record<string, Data> = {}) =>
  seed({
    [`workoutLogs/${LAST_WEEK}`]: lastWeekLog(),
    [`performanceEntries/${BENCH}`]: benchEntry(),
    ...extra,
  });

const setId = (date: string, exerciseId: string, index: number) => `set-${date}-${exerciseId}-${index}-${NOW_MS}`;

/** The open log `start_workout` stores for push-day on `date`. */
const openLog = (date = TODAY): Data => ({
  id: date,
  date,
  routineId: 'push-day',
  routineName: 'Push Day',
  notes: '',
  isDeload: false,
  deloadApplied: false,
  sessionOpen: true,
  startedAt: NOW_MS,
  exerciseIds: [BENCH, DIPS],
  exercises: [
    {
      id: `${BENCH}-${date}-0-${NOW_MS}`,
      exerciseId: BENCH,
      name: 'Bench Press',
      muscleGroup: 'Chest',
      exerciseSetup: 'Flat',
      progressiveOverload: '6-8',
      notes: '',
      sets: [{ id: setId(date, BENCH, 0), reps: 8, weight: 80 }, { id: setId(date, BENCH, 1), reps: 7, weight: 80 }],
      warmupConfig: { template: 'HEAVY_BARBELL' },
      setStructure: 'superset',
      performed: false,
    },
    {
      id: `${DIPS}-${date}-1-${NOW_MS}`,
      exerciseId: DIPS,
      name: 'Dips',
      muscleGroup: 'Triceps',
      exerciseSetup: '',
      progressiveOverload: '',
      notes: '',
      sets: [{ id: setId(date, DIPS, 0), reps: 10, weight: 0 }],
      warmupConfig: { template: 'BODYWEIGHT', isWeightedBodyweight: false },
      performed: false,
    },
  ],
});

const withOpenLog = (extra: Record<string, Data> = {}, date = TODAY) => gymSeed({ [`workoutLogs/${date}`]: openLog(date), ...extra });

/** `count` batches so far; the last one has one commit and only log and performance entry paths. */
const lastLogBatch = (db: ReturnType<typeof fakeDb>, count: number) => {
  assert.equal(db.batches.length, count, `expected ${count} batches`);
  const batch = db.batches[count - 1];
  assert.equal(batch.commits, 1);
  for (const op of batch.ops) assert.match(op.path, LOG_PATH);
  return batch.ops;
};

test('schemas: start_workout takes an optional routine id and nothing else', () => {
  const s = writeToolSchemas.start_workout;
  assert.deepEqual(s.parse({}), {});
  assert.deepEqual(s.parse({ routineId: 'push-day' }), { routineId: 'push-day' });
  assert.equal(s.safeParse({ routineId: 'a/b' }).success, false);
  assert.equal(s.safeParse({ routineId: 'push-day', date: TODAY }).success, false);
});

test('schemas: log_set takes reps 1 to 99, weight 0 to 999 in 0.5 steps and a set number from 1', () => {
  const s = writeToolSchemas.log_set;
  const base = { exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 };
  assert.deepEqual(s.parse(base), base);
  assert.equal(s.safeParse({ ...base, weight: 0, reps: 99, setNumber: 20, overwrite: true }).success, true);
  assert.equal(s.safeParse({ ...base, weight: 999 }).success, true);
  for (const bad of [
    { ...base, weight: 82.3 },
    { ...base, weight: -5 },
    { ...base, weight: 999.5 },
    { ...base, weight: '80' },
    { ...base, reps: 0 },
    { ...base, reps: 100 },
    { ...base, reps: 7.5 },
    { ...base, setNumber: 0 },
    { ...base, setNumber: 21 },
    { ...base, setNumber: 1.5 },
    { ...base, exerciseId: 'a/b' },
    { ...base, overwrite: 'yes' },
    { ...base, date: TODAY },
    { exerciseId: BENCH, setNumber: 1, weight: 80 },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
  }
});

test('schemas: finish_workout takes coach notes of 1 to 2000 characters', () => {
  const s = writeToolSchemas.finish_workout;
  assert.deepEqual(s.parse({ coachNotes: '  Good session ' }), { coachNotes: 'Good session' });
  assert.equal(s.safeParse({ coachNotes: 'x'.repeat(2000) }).success, true);
  assert.equal(s.safeParse({ coachNotes: 'x'.repeat(2001) }).success, false);
  assert.equal(s.safeParse({ coachNotes: '   ' }).success, false);
  assert.equal(s.safeParse({}).success, false);
  // durationMin is optional: whole minutes from 1 to 300.
  assert.deepEqual(s.parse({ coachNotes: 'x', durationMin: 75 }), { coachNotes: 'x', durationMin: 75 });
  assert.equal(s.safeParse({ coachNotes: 'x', durationMin: 1 }).success, true);
  assert.equal(s.safeParse({ coachNotes: 'x', durationMin: 300 }).success, true);
  for (const durationMin of [0, 301, 45.5, -10, '60', null]) {
    assert.equal(s.safeParse({ coachNotes: 'x', durationMin }).success, false, `durationMin ${String(durationMin)} should be refused`);
  }
  assert.equal(s.safeParse({ coachNotes: 'x', duration: 60 }).success, false);
});

test('start_workout: one create at workoutLogs/{today in Berlin}; every exercise planned, with the sets of the last session', async () => {
  const db = fakeDb(gymSeed());
  const out = ok(await db.tools.start_workout({ routineId: 'push-day' }));
  const ops = lastLogBatch(db, 1);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].kind, 'create');
  assert.equal(ops[0].path, `${ROOT}workoutLogs/${TODAY}`);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), openLog());
  assert.equal(out.ok, true);
  assert.equal(out.date, TODAY);
  assert.equal(out.routineId, 'push-day');
  assert.equal(out.routineName, 'Push Day');
  assert.deepEqual(out.exercises.map((ex: Data) => [ex.exerciseId, ex.status]), [[BENCH, 'planned'], [DIPS, 'planned']]);
  assert.deepEqual(out.next, { exerciseId: BENCH, name: 'Bench Press' });
  // No performance entry is written at the start: nothing was lifted.
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
});

test('start_workout: the date is the Berlin day, also when UTC is still the day before', async () => {
  // 2027-01-15 23:30 UTC is 2027-01-16 00:30 in Berlin.
  const db = fakeDb(gymSeed(), { now: () => new Date('2027-01-15T23:30:00Z') });
  const out = ok(await db.tools.start_workout({ routineId: 'push-day' }));
  assert.equal(out.date, '2027-01-16');
  assert.equal(db.get('workoutLogs/2027-01-16')!.sessionOpen, true);
});

test('start_workout: the sets come from the newest log that is not a deload, then from the performance entry, else none', async () => {
  const deload = { ...lastWeekLog(), id: '2027-01-12', date: '2027-01-12', isDeload: true, exercises: [{ ...lastWeekLog().exercises[0], sets: [{ id: 'x', reps: 8, weight: 40 }] }], exerciseIds: [BENCH] };
  const db = fakeDb(
    seed({
      'workoutLogs/2027-01-12': deload,
      [`performanceEntries/${DIPS}`]: { lastPerformedDate: 1, lastPerformedSets: [{ reps: 12, weight: 5 }], personalRecord: null },
      'routines/push-day': { ...pushDay(), exercises: [entry(BENCH, bench), entry(DIPS, dips), entry('row_back', row)] },
    }),
  );
  ok(await db.tools.start_workout({ routineId: 'push-day' }));
  const stored = db.get(`workoutLogs/${TODAY}`)!;
  // Bench: only a deload log holds it and it has no entry, so it starts with no set.
  assert.deepEqual(stored.exercises[0].sets, []);
  assert.deepEqual(stored.exercises[1].sets, [{ id: setId(TODAY, DIPS, 0), reps: 12, weight: 5 }]);
  assert.deepEqual(stored.exercises[2].sets, []);
  assert.equal(stored.exercises.every((ex: Data) => ex.performed === false), true);
});

test('start_workout: with no routine id it takes the one routine scheduled today', async () => {
  const scheduled = { date: TODAY, items: [{ kind: 'activity', activity: 'boxing' }, { kind: 'routine', routineId: 'push-day', routineName: 'Old name' }] };
  const db = fakeDb(gymSeed({ [`schedule/${TODAY}`]: scheduled }));
  const out = ok(await db.tools.start_workout({}));
  assert.equal(out.routineId, 'push-day');
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.routineName, 'Push Day');
});

test('start_workout: no routine scheduled today, or more than one, writes nothing', async () => {
  const none = fakeDb(gymSeed());
  refused(await none.tools.start_workout({}), 'no_scheduled_routine', none);
  const rest = fakeDb(gymSeed({ [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'rest' }] } }));
  refused(await rest.tools.start_workout({}), 'no_scheduled_routine', rest);
  const two = fakeDb(
    gymSeed({
      'routines/pull-day': { name: 'Pull Day', order: 3, exercises: [entry('row_back', row)] },
      [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'routine', routineId: 'push-day', routineName: 'Push Day' }, { kind: 'routine', routineId: 'pull-day', routineName: 'Pull Day' }] },
    }),
  );
  const result = await two.tools.start_workout({});
  refused(result, 'ambiguous_schedule', two);
  assert.match(result.content[0].text, /push-day/);
  assert.match(result.content[0].text, /pull-day/);
});

test('start_workout: a log of today that exists is never touched; its routine needs repeat, also when it is only planned', async () => {
  const planned = openLog();
  delete planned.sessionOpen;
  const db = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: planned }));
  refused(await db.tools.start_workout({ routineId: 'push-day' }), 'routine_done_today', db);
  assert.equal(ok(await db.tools.start_workout({ routineId: 'push-day', repeat: true })).sessionId, `${TODAY}_2`);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), planned);
  const finished = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: { ...openLog(), sessionOpen: false, coachNotes: 'done' } }));
  refused(await finished.tools.start_workout({ routineId: 'push-day' }), 'routine_done_today', finished);
});

test('start_workout: an open session of today or yesterday refuses a new one (session_open)', async () => {
  const today = fakeDb(withOpenLog());
  refused(await today.tools.start_workout({ routineId: 'push-day' }), 'session_open', today);
  const yesterday = fakeDb(withOpenLog({}, YESTERDAY));
  const result = await yesterday.tools.start_workout({ routineId: 'push-day' });
  refused(result, 'session_open', yesterday);
  assert.match(result.content[0].text, new RegExp(YESTERDAY));
  assert.equal(yesterday.get(`workoutLogs/${TODAY}`), undefined);
});

test('start_workout: an unknown routine, an empty one or one with an exercise twice writes nothing', async () => {
  const db = fakeDb(gymSeed());
  refused(await db.tools.start_workout({ routineId: 'nope' }), 'not_found', db);
  const empty = fakeDb(gymSeed({ 'routines/push-day': { ...pushDay(), exercises: [] } }));
  refused(await empty.tools.start_workout({ routineId: 'push-day' }), 'conflict', empty);
  const twice = fakeDb(gymSeed({ 'routines/push-day': { ...pushDay(), exercises: [entry(BENCH, bench), entry(BENCH, bench)] } }));
  refused(await twice.tools.start_workout({ routineId: 'push-day' }), 'conflict', twice);
});

test('start_workout: a log created at the same time is a conflict and is not overwritten', async () => {
  const other = { id: TODAY, date: TODAY, notes: 'from the app', exercises: [], exerciseIds: [] };
  const db = fakeDb(gymSeed(), { beforeCommit: store => store.set(`${ROOT}workoutLogs/${TODAY}`, other) });
  const result = await db.tools.start_workout({ routineId: 'push-day' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^conflict: /);
  assert.equal(db.get(`workoutLogs/${TODAY}`), other);
});

test('log_set: the first set replaces the copied sets and marks the exercise performed; one batch with its performance entry', async () => {
  const db = fakeDb(withOpenLog());
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const ops = lastLogBatch(db, 1);
  assert.deepEqual(ops.map(op => [op.kind, op.path]), [
    ['update', `${ROOT}workoutLogs/${TODAY}`],
    ['set', `${ROOT}performanceEntries/${BENCH}`],
  ]);
  assert.deepEqual(Object.keys(ops[0].data).sort(), ['exerciseIds', 'exercises']);
  const stored = db.get(`workoutLogs/${TODAY}`)!;
  assert.deepEqual(stored.exercises[0], { ...openLog().exercises[0], performed: true, sets: [{ id: setId(TODAY, BENCH, 0), reps: 8, weight: 82.5 }] });
  // The other exercise and every root field stay as stored.
  assert.deepEqual(stored.exercises[1], openLog().exercises[1]);
  assert.deepEqual({ ...stored, exercises: null }, { ...openLog(), exercises: null });
  assert.deepEqual(out, {
    ok: true,
    changed: true,
    date: TODAY,
    sessionId: TODAY,
    exercise: { exerciseId: BENCH, name: 'Bench Press', sets: [{ setNumber: 1, weight: 82.5, reps: 8 }] },
    personalRecord: { weight: 82.5, reps: 8 },
    newPersonalRecord: true,
    next: { exerciseId: DIPS, name: 'Dips' },
  });
});

test('log_set: get_current_workout returns the new PR once a set of the open session beats it', async () => {
  const db = fakeDb(withOpenLog());
  const benchPR = async () => {
    const { session } = ok(await db.read.get_current_workout({}));
    return session.exercises.find((ex: Data) => ex.exerciseId === BENCH).personalRecord;
  };
  assert.deepEqual(await benchPR(), { weight: 80, reps: 8 });
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  assert.deepEqual(await benchPR(), { weight: 82.5, reps: 8 });
});

test('log_set: a PR goes up with the Berlin midnight of the log day as its date', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const midnight = Date.parse('2027-01-14T23:00:00Z');
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    lastPerformedDate: midnight,
    lastPerformedSets: [{ reps: 8, weight: 82.5 }],
    personalRecord: { reps: 8, weight: 82.5, date: midnight, logId: TODAY },
  });
  // A set that is not better keeps the PR.
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 80, reps: 8 }));
  assert.equal(out.newPersonalRecord, false);
  assert.deepEqual(out.personalRecord, { weight: 82.5, reps: 8 });
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 8, weight: 82.5, date: midnight, logId: TODAY });
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.lastPerformedSets, [{ reps: 8, weight: 82.5 }, { reps: 8, weight: 80 }]);
});

test('log_set: in summer time the PR date is 22:00 UTC of the day before', async () => {
  const day = '2026-07-06';
  const db = fakeDb(seed({ [`workoutLogs/${day}`]: openLog(day) }), { now: () => new Date('2026-07-06T16:00:00Z') });
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 60, reps: 5 }));
  const entryNow = db.get(`performanceEntries/${BENCH}`)!;
  assert.equal(entryNow.lastPerformedDate, Date.parse('2026-07-05T22:00:00Z'));
  assert.equal(entryNow.personalRecord.date, Date.parse('2026-07-05T22:00:00Z'));
});

test('log_set: the next set is appended; a gap in the set number writes nothing', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6 }));
  assert.deepEqual(out.exercise.sets, [{ setNumber: 1, weight: 82.5, reps: 8 }, { setNumber: 2, weight: 82.5, reps: 6 }]);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exercises[0].sets, [
    { id: setId(TODAY, BENCH, 0), reps: 8, weight: 82.5 },
    { id: setId(TODAY, BENCH, 1), reps: 6, weight: 82.5 },
  ]);
  const result = await db.tools.log_set({ exerciseId: BENCH, setNumber: 4, weight: 82.5, reps: 6 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^set_number: /);
  assert.equal(db.batches.length, 2);

  // On a planned exercise the copied sets do not count: the first set is number 1.
  const fresh = fakeDb(withOpenLog());
  refused(await fresh.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 80, reps: 8 }), 'set_number', fresh);
});

test('log_set: a retry with the same values writes nothing and answers changed false', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const before = structuredClone(db.get(`workoutLogs/${TODAY}`));
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  assert.equal(out.changed, false);
  assert.deepEqual(out.exercise.sets, [{ setNumber: 1, weight: 82.5, reps: 8 }]);
  assert.equal(db.batches.length, 1);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), before);
});

test('log_set: a different value at a logged set number needs overwrite (set_exists)', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const result = await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^set_exists: /);
  assert.equal(db.batches.length, 1);

  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8, overwrite: true }));
  assert.equal(out.changed, true);
  lastLogBatch(db, 2);
  // The set keeps its id.
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exercises[0].sets, [{ id: setId(TODAY, BENCH, 0), reps: 8, weight: 85 }]);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 8, weight: 85, date: berlinMidnightMs(TODAY), logId: TODAY });
});

test('log_set: an overwrite that lowers the set behind the PR rescans the other logs, and the PR goes down', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 825, reps: 8 }));
  assert.equal(db.get(`performanceEntries/${BENCH}`)!.personalRecord.weight, 825);
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8, overwrite: true }));
  // 82.5 today is still above the 80 of last week.
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 8, weight: 82.5, date: berlinMidnightMs(TODAY), logId: TODAY });
  assert.deepEqual(out.personalRecord, { weight: 82.5, reps: 8 });

  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 70, reps: 8, overwrite: true }));
  // Now last week is the best log: the PR is its set, with its date and log id.
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, {
    reps: 8,
    weight: 80,
    date: berlinMidnightMs(LAST_WEEK),
    logId: LAST_WEEK,
  });
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.lastPerformedSets, [{ reps: 8, weight: 70 }]);
  lastLogBatch(db, 3);
});

test('log_set: the PR rescan skips planned exercises, and with no other log the PR is the lowered set', async () => {
  const plannedCopy = { ...lastWeekLog(), id: '2027-01-10', date: '2027-01-10', exercises: [{ ...lastWeekLog().exercises[0], performed: false, sets: [{ id: 'p', reps: 8, weight: 200 }] }], exerciseIds: [BENCH] };
  const db = fakeDb(seed({ [`workoutLogs/${TODAY}`]: openLog(), 'workoutLogs/2027-01-10': plannedCopy }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 90, reps: 5 }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 60, reps: 5, overwrite: true }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 5, weight: 60, date: berlinMidnightMs(TODAY), logId: TODAY });
});

test('log_set: a set with weight 0 is stored, and is no PR', async () => {
  const db = fakeDb(withOpenLog());
  const out = ok(await db.tools.log_set({ exerciseId: DIPS, setNumber: 1, weight: 0, reps: 12 }));
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exercises[1].sets, [{ id: setId(TODAY, DIPS, 0), reps: 12, weight: 0 }]);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.exercises[1].performed, true);
  assert.equal(out.personalRecord, null);
  assert.equal(out.newPersonalRecord, false);
  assert.deepEqual(db.get(`performanceEntries/${DIPS}`), { lastPerformedDate: berlinMidnightMs(TODAY), lastPerformedSets: [] });
  // Bench is still planned, so it is the next exercise.
  assert.deepEqual(out.next, { exerciseId: BENCH, name: 'Bench Press' });
});

test('log_set: no open session writes nothing (no_session): no log, a planned log, a finished log, an open log older than yesterday', async () => {
  const args = { exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 };
  const none = fakeDb(gymSeed());
  refused(await none.tools.log_set(args), 'no_session', none);
  const planned = openLog();
  delete planned.sessionOpen;
  const app = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: planned }));
  refused(await app.tools.log_set(args), 'no_session', app);
  const closed = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: { ...openLog(), sessionOpen: false } }));
  refused(await closed.tools.log_set(args), 'no_session', closed);
  const old = fakeDb(gymSeed({ 'workoutLogs/2027-01-13': openLog('2027-01-13') }));
  refused(await old.tools.log_set(args), 'no_session', old);
});

test('log_set: a session started yesterday stays open after midnight and keeps its date', async () => {
  const db = fakeDb(withOpenLog({}, YESTERDAY));
  const out = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  assert.equal(out.date, YESTERDAY);
  assert.equal(db.get(`workoutLogs/${TODAY}`), undefined);
  assert.equal(db.get(`workoutLogs/${YESTERDAY}`)!.exercises[0].performed, true);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 8, weight: 82.5, date: berlinMidnightMs(YESTERDAY), logId: YESTERDAY });
});

test('log_set: an exercise that is not in the open log writes nothing (not_in_log)', async () => {
  const db = fakeDb(withOpenLog());
  refused(await db.tools.log_set({ exerciseId: 'row_back', setNumber: 1, weight: 60, reps: 8 }), 'not_in_log', db);
});

test('log_set: an exercise that is in the open log more than once writes nothing (ambiguous_exercise)', async () => {
  const log = openLog();
  log.exercises.push({ ...log.exercises[0], id: 'second-row' });
  log.exerciseIds.push(BENCH);
  const db = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: log }));
  refused(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 }), 'ambiguous_exercise', db);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), log);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  // An exercise that is there once can still be logged.
  ok(await db.tools.log_set({ exerciseId: DIPS, setNumber: 1, weight: 0, reps: 10 }));
});

test('log_set: a log removed before the commit is a conflict; no log and no performance entry appear', async () => {
  const db = fakeDb(withOpenLog(), { beforeCommit: store => store.delete(`${ROOT}workoutLogs/${TODAY}`) });
  const result = await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 100, reps: 8 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^conflict: /);
  assert.equal(db.get(`workoutLogs/${TODAY}`), undefined);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
});

test('log_set: a deload log gets the set and no performance entry, like the app', async () => {
  const db = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: { ...openLog(), isDeload: true } }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 100, reps: 8 }));
  const ops = lastLogBatch(db, 1);
  assert.equal(ops.length, 1);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
});

test('finish_workout: one update of coachNotes, sessionOpen and duration; untouched exercises stay planned', async () => {
  const db = fakeDb(withOpenLog({ [`workoutLogs/${TODAY}`]: { ...openLog(), startedAt: NOW_MS - 62 * 60_000 } }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  const before = db.get(`workoutLogs/${TODAY}`)!;
  const out = ok(await db.tools.finish_workout({ coachNotes: 'Bench up 2.5 kg. Dips skipped.' }));
  const ops = lastLogBatch(db, 2);
  assert.deepEqual(ops, [
    { kind: 'update', path: `${ROOT}workoutLogs/${TODAY}`, data: { coachNotes: 'Bench up 2.5 kg. Dips skipped.', sessionOpen: false, duration: 62 } },
  ]);
  // startedAt stays on the log.
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), { ...before, coachNotes: 'Bench up 2.5 kg. Dips skipped.', sessionOpen: false, duration: 62 });
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.startedAt, NOW_MS - 62 * 60_000);
  assert.deepEqual(out, { ok: true, date: TODAY, sessionId: TODAY, performed: 1, planned: 1, duration: 62, coachNotes: 'Bench up 2.5 kg. Dips skipped.' });
});

test('finish_workout: after it the session is closed: log_set and a second finish write nothing', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.finish_workout({ coachNotes: 'Done.' }));
  const set = await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 });
  assert.match(set.content[0].text, /^no_session: /);
  const again = await db.tools.finish_workout({ coachNotes: 'Again.' });
  assert.match(again.content[0].text, /^no_session: /);
  assert.equal(db.batches.length, 1);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.coachNotes, 'Done.');
});

test('finish_workout: no open session writes nothing; a session of yesterday can be finished', async () => {
  const none = fakeDb(gymSeed());
  refused(await none.tools.finish_workout({ coachNotes: 'x' }), 'no_session', none);
  const db = fakeDb(withOpenLog({}, YESTERDAY));
  const out = ok(await db.tools.finish_workout({ coachNotes: 'Late one.' }));
  assert.equal(out.date, YESTERDAY);
  assert.equal(db.get(`workoutLogs/${YESTERDAY}`)!.sessionOpen, false);
});

test('workout tools: a failed read or commit is write_failed with no internal detail', async () => {
  const read = fakeDb(withOpenLog(), { failRead: true });
  for (const result of [
    await read.tools.start_workout({ routineId: 'push-day' }),
    await read.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 }),
    await read.tools.finish_workout({ coachNotes: 'x' }),
  ]) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^write_failed: /);
    assert.doesNotMatch(result.content[0].text, /secret|users\//);
  }
  assert.equal(read.batches.length, 0);

  const commit = fakeDb(withOpenLog(), { failCommit: true });
  const result = await commit.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 });
  assert.match(result.content[0].text, /^write_failed: /);
  assert.match(result.content[0].text, /get_current_workout/);
  assert.doesNotMatch(result.content[0].text, /secret|users\/|routine/);
  assert.deepEqual(commit.get(`workoutLogs/${TODAY}`), openLog());
});

// ─── Parity: a session written by the MCP equals one saved by the app ─

test('parity: start, two sets and finish store the log and the performance entry the app save stores', async () => {
  const db = fakeDb(gymSeed());
  ok(await db.tools.start_workout({ routineId: 'push-day' }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6 }));
  ok(await db.tools.finish_workout({ coachNotes: 'Bench up.' }));

  // The same session as the app holds it at Save (useTrainingLog.saveCurrentLog): the UI-only
  // fields are still there, bench was edited and dips still equals its prefill.
  const benchSets = [
    { id: setId(TODAY, BENCH, 0), reps: 8, weight: 82.5, isProvisional: false },
    { id: setId(TODAY, BENCH, 1), reps: 6, weight: 82.5, isProvisional: false },
  ];
  const appPayload: WorkoutLog = {
    id: TODAY,
    date: TODAY,
    routineId: 'push-day',
    routineName: 'Push Day',
    notes: '',
    isDeload: false,
    deloadApplied: false,
    deloadParams: undefined,
    exerciseIds: [BENCH, DIPS],
    exercises: [
      {
        id: `${BENCH}-${TODAY}-0-${NOW_MS}`,
        exerciseId: BENCH,
        name: 'Bench Press',
        muscleGroup: 'Chest',
        exerciseSetup: 'Flat',
        progressiveOverload: '6-8',
        sets: benchSets,
        notes: '',
        personalRecordDisplay: 'PR: 8x82.5kg',
        currentPR: { reps: 8, weight: 82.5 },
        prefill: { sets: [{ reps: 8, weight: 80 }, { reps: 7, weight: 80 }], lastPerformedDate: berlinMidnightMs(LAST_WEEK) },
        progressionStepKg: null,
        repeatStreak: 0,
        warmupConfig: { template: 'HEAVY_BARBELL' },
        setStructure: 'superset',
        setStructureOverride: null,
        performed: true,
      },
      {
        id: `${DIPS}-${TODAY}-1-${NOW_MS}`,
        exerciseId: DIPS,
        name: 'Dips',
        muscleGroup: 'Triceps',
        exerciseSetup: '',
        progressiveOverload: '',
        sets: [{ id: setId(TODAY, DIPS, 0), reps: 10, weight: 0, isProvisional: true }],
        notes: '',
        personalRecordDisplay: 'PR: N/A',
        currentPR: null,
        isProvisional: true,
        prefill: { sets: [{ reps: 10, weight: 0 }], lastPerformedDate: null },
        progressionStepKg: null,
        repeatStreak: 0,
        warmupConfig: { template: 'BODYWEIGHT', isWeightedBodyweight: false },
        setStructure: 'normal',
        setStructureOverride: null,
        performed: false,
      },
    ],
  };
  const app = buildWorkoutLogDoc(TODAY, appPayload);

  // The log: the same document, plus the two fields only the MCP session writes.
  // The app sends no duration, so its document has none; the MCP session adds startedAt and duration.
  const { sessionOpen, coachNotes, startedAt, duration, ...mcpLog } = db.get(`workoutLogs/${TODAY}`)!;
  assert.deepEqual(mcpLog, app.doc);
  assert.equal(sessionOpen, false);
  assert.equal(coachNotes, 'Bench up.');
  assert.equal(startedAt, NOW_MS);
  assert.equal(duration, 1);

  // The performance entry: what the app's save plans for the performed exercise, merged into the stored entry.
  const plan = planPerformanceEntry({
    existing: benchEntry(),
    sets: benchSets,
    logDate: TODAY,
    achievedAtMs: berlinMidnightMs(TODAY),
    prFromOtherLogs: null,
  });
  assert.equal(plan.clearPR, false);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), { ...benchEntry(), ...plan.fields });
  // A planned exercise gets no performance entry, as in the app.
  assert.equal(db.get(`performanceEntries/${DIPS}`), undefined);
  for (const op of db.ops()) assert.match(op.path, LOG_PATH);
  assert.equal(db.batches.length, 4);
});

// ─── Workout duration ────────────────────────────────────────────────

const startedMinutesAgo = (minutes: number, extra: Data = {}) =>
  gymSeed({ [`workoutLogs/${TODAY}`]: { ...openLog(), startedAt: NOW_MS - minutes * 60_000, ...extra } });

test('start_workout: startedAt is the start instant in epoch milliseconds', async () => {
  const db = fakeDb(gymSeed());
  ok(await db.tools.start_workout({ routineId: 'push-day' }));
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.startedAt, NOW_MS);
  assert.equal('duration' in db.get(`workoutLogs/${TODAY}`)!, false);
});

test('finish_workout: duration is finish minus startedAt in whole minutes, at least 1', async () => {
  for (const [minutes, expected] of [[61.6, 62], [61.4, 61], [0, 1], [0.2, 1], [180, 180]] as const) {
    const db = fakeDb(startedMinutesAgo(minutes));
    const out = ok(await db.tools.finish_workout({ coachNotes: 'Done.' }));
    assert.equal(out.duration, expected, `${minutes} minutes`);
    assert.equal(db.get(`workoutLogs/${TODAY}`)!.duration, expected);
  }
});

test('finish_workout: durationMin wins over the computed value', async () => {
  const db = fakeDb(startedMinutesAgo(62));
  const out = ok(await db.tools.finish_workout({ coachNotes: 'Done.', durationMin: 45 }));
  assert.equal(out.duration, 45);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.duration, 45);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.sessionOpen, false);
});

test('finish_workout: a computed duration over 180 minutes with no durationMin writes nothing (duration_suspect)', async () => {
  const db = fakeDb(startedMinutesAgo(181));
  const result = await db.tools.finish_workout({ coachNotes: 'Done.' });
  refused(result, 'duration_suspect', db);
  assert.match(result.content[0].text, /durationMin/);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.sessionOpen, true);
  assert.equal('coachNotes' in db.get(`workoutLogs/${TODAY}`)!, false);

  // With durationMin the same session closes, also above 180.
  const out = ok(await db.tools.finish_workout({ coachNotes: 'Done.', durationMin: 200 }));
  assert.equal(out.duration, 200);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.duration, 200);
});

test('finish_workout: a session left open since yesterday is suspect, and durationMin closes it', async () => {
  const db = fakeDb(gymSeed({ [`workoutLogs/${YESTERDAY}`]: { ...openLog(YESTERDAY), startedAt: NOW_MS - 15 * 3_600_000 } }));
  refused(await db.tools.finish_workout({ coachNotes: 'Late.' }), 'duration_suspect', db);
  const out = ok(await db.tools.finish_workout({ coachNotes: 'Late.', durationMin: 70 }));
  assert.equal(out.date, YESTERDAY);
  assert.equal(db.get(`workoutLogs/${YESTERDAY}`)!.duration, 70);
});

test('finish_workout: a log with no readable startedAt, or one in the future, needs durationMin', async () => {
  for (const startedAt of [undefined, 'yesterday', NaN, NOW_MS + 5 * 60_000]) {
    const log = { ...openLog(), startedAt };
    if (startedAt === undefined) delete log.startedAt;
    const db = fakeDb(gymSeed({ [`workoutLogs/${TODAY}`]: log }));
    refused(await db.tools.finish_workout({ coachNotes: 'Done.' }), 'duration_suspect', db);
    const out = ok(await db.tools.finish_workout({ coachNotes: 'Done.', durationMin: 50 }));
    assert.equal(out.duration, 50);
  }
});

test('log_set: startedAt stays on the log', async () => {
  const db = fakeDb(startedMinutesAgo(30));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.startedAt, NOW_MS - 30 * 60_000);
});

// ─── Session edits: add, remove, replace, reorder, remove_last_set, repeat_last ─

const FLY = 'fly_chest';
const CURL = 'curl_biceps';
const PRESS = 'press_shoulders';
const ROW = 'row_back';
const ROW_LOG_DAY = '2027-01-10';

/** A past log where row was lifted, so a new row exercise has sets to copy. */
const rowLog = () => ({
  id: ROW_LOG_DAY,
  date: ROW_LOG_DAY,
  notes: '',
  isDeload: false,
  exerciseIds: [ROW],
  exercises: [{ id: 'old-row', exerciseId: ROW, name: 'Row', muscleGroup: 'Back', performed: true, sets: [{ id: 'r1', reps: 10, weight: 50 }] }],
});

const editSeed = (log: Data = openLog(), extra: Record<string, Data> = {}) =>
  gymSeed({
    [`exercises/${FLY}`]: { name: 'Fly', muscleGroup: 'Chest' },
    [`exercises/${CURL}`]: { name: 'Curl', muscleGroup: 'Biceps' },
    [`exercises/${PRESS}`]: { name: 'Press', muscleGroup: 'Shoulders' },
    [`workoutLogs/${ROW_LOG_DAY}`]: rowLog(),
    [`workoutLogs/${TODAY}`]: log,
    ...extra,
  });

/** A stored row of the open log; planned with no set unless `over` says otherwise. */
const logRow = (exerciseId: string, over: Data = {}): Data => ({
  id: `${exerciseId}-row`,
  exerciseId,
  name: exerciseId,
  muscleGroup: 'Chest',
  notes: '',
  sets: [],
  performed: false,
  ...over,
});
const logWith = (...rows: Data[]): Data => ({ ...openLog(), exercises: rows, exerciseIds: rows.map(row => row.exerciseId) });
const ssRow = (id: string) => logRow(id, { setStructure: 'superset' });
const triRow = (id: string) => logRow(id, { setStructure: 'triset' });
const idsIn = (db: ReturnType<typeof fakeDb>) => db.get(`workoutLogs/${TODAY}`)!.exercises.map((ex: Data) => ex.exerciseId);
/** Refused with `code`; earlier calls of the test may have written. */
const failed = (result: ToolResult, code: string) => {
  assert.equal(result.isError, true, `expected ${code}, got a success`);
  assert.match(result.content[0].text, new RegExp(`^${code}: `));
};
/** The row stored for row_back at `index`, with the sets of rowLog. */
const plannedRowRow = (index: number, over: Data = {}) => ({
  id: `${ROW}-${TODAY}-${index}-${NOW_MS}`,
  exerciseId: ROW,
  name: 'Row',
  muscleGroup: 'Back',
  exerciseSetup: '',
  progressiveOverload: '',
  notes: '',
  sets: [{ id: setId(TODAY, ROW, 0), reps: 10, weight: 50 }],
  warmupConfig: warmupConfigFor({ name: 'Row' }),
  performed: false,
  ...over,
});

test('schemas: the session edit tools take strict keys with bounded numbers', () => {
  const s = writeToolSchemas;
  assert.deepEqual(s.add_workout_exercise.parse({ exerciseId: ROW, index: 0 }), { exerciseId: ROW, index: 0 });
  assert.equal(s.add_workout_exercise.safeParse({ exerciseId: ROW, index: 30 }).success, true);
  assert.deepEqual(s.remove_workout_exercise.parse({ exerciseId: BENCH, confirm: true }), { exerciseId: BENCH, confirm: true });
  assert.deepEqual(s.replace_workout_exercise.parse({ exerciseId: BENCH, newExerciseId: ROW }), { exerciseId: BENCH, newExerciseId: ROW });
  assert.deepEqual(s.reorder_workout_exercises.parse({ exerciseIds: [DIPS, BENCH] }), { exerciseIds: [DIPS, BENCH] });
  assert.deepEqual(s.remove_last_set.parse({ exerciseId: BENCH, setNumber: 20 }), { exerciseId: BENCH, setNumber: 20 });
  assert.deepEqual(s.repeat_last.parse({ exerciseId: BENCH }), { exerciseId: BENCH });
  const bad: Array<[{ safeParse(v: unknown): { success: boolean } }, Data]> = [
    [s.add_workout_exercise, { exerciseId: ROW, index: -1 }],
    [s.add_workout_exercise, { exerciseId: ROW, index: 31 }],
    [s.add_workout_exercise, { exerciseId: ROW, index: 1.5 }],
    [s.add_workout_exercise, { exerciseId: ROW, position: 1 }],
    [s.add_workout_exercise, { exerciseId: 'a/b' }],
    [s.remove_workout_exercise, { exerciseId: BENCH, confirm: 'yes' }],
    [s.remove_workout_exercise, { exerciseId: BENCH, date: TODAY }],
    [s.replace_workout_exercise, { exerciseId: BENCH }],
    [s.reorder_workout_exercises, { exerciseIds: [] }],
    [s.remove_last_set, { exerciseId: BENCH }],
    [s.remove_last_set, { exerciseId: BENCH, setNumber: 0 }],
    [s.remove_last_set, { exerciseId: BENCH, setNumber: 21 }],
    [s.repeat_last, { exerciseId: BENCH, overwrite: true }],
  ];
  for (const [schema, input] of bad) assert.equal(schema.safeParse(input).success, false, JSON.stringify(input));
});

test('add_workout_exercise: a planned row at the end, with the sets of its last session; one update and no performance entry', async () => {
  const db = fakeDb(editSeed());
  const out = ok(await db.tools.add_workout_exercise({ exerciseId: ROW }));
  const ops = lastLogBatch(db, 1);
  assert.deepEqual(ops.map(op => [op.kind, op.path]), [['update', `${ROOT}workoutLogs/${TODAY}`]]);
  const stored = db.get(`workoutLogs/${TODAY}`)!;
  assert.deepEqual(stored.exercises, [...openLog().exercises, plannedRowRow(2)]);
  assert.deepEqual(stored.exerciseIds, [BENCH, DIPS, ROW]);
  assert.deepEqual({ ...stored, exercises: null, exerciseIds: null }, { ...openLog(), exercises: null, exerciseIds: null });
  assert.equal(db.get(`performanceEntries/${ROW}`), undefined);
  assert.equal(out.changed, true);
  assert.equal(out.date, TODAY);
  assert.deepEqual(out.added, { exerciseId: ROW, name: 'Row', index: 2 });
  assert.deepEqual(out.exercises.map((ex: Data) => [ex.exerciseId, ex.status]), [[BENCH, 'planned'], [DIPS, 'planned'], [ROW, 'planned']]);
  assert.deepEqual(out.next, { exerciseId: BENCH, name: 'Bench Press' });
});

test('add_workout_exercise: at an index; the sets come from the performance entry when no log holds the exercise, else none', async () => {
  const log = logWith(logRow(BENCH), logRow(DIPS));
  const db = fakeDb(editSeed(log, { [`performanceEntries/${FLY}`]: { lastPerformedDate: 1, lastPerformedSets: [{ reps: 12, weight: 20 }] } }));
  ok(await db.tools.add_workout_exercise({ exerciseId: FLY, index: 0 }));
  ok(await db.tools.add_workout_exercise({ exerciseId: CURL, index: 1 }));
  assert.deepEqual(idsIn(db), [FLY, CURL, BENCH, DIPS]);
  const [fly, curl] = db.get(`workoutLogs/${TODAY}`)!.exercises;
  assert.deepEqual(fly.sets, [{ id: setId(TODAY, FLY, 0), reps: 12, weight: 20 }]);
  assert.deepEqual(curl.sets, []);
  assert.equal(fly.performed, false);
  assert.equal(curl.performed, false);
  assert.equal('setStructure' in fly, false);
});

test('add_workout_exercise: an exercise already in the log, a full log, an index past the end or an unknown exercise writes nothing', async () => {
  const db = fakeDb(editSeed());
  const twice = await db.tools.add_workout_exercise({ exerciseId: DIPS });
  refused(twice, 'already_in_log', db);
  assert.match(twice.content[0].text, /index 1/);
  refused(await db.tools.add_workout_exercise({ exerciseId: ROW, index: 3 }), 'slot_mismatch', db);
  refused(await db.tools.add_workout_exercise({ exerciseId: 'nope' }), 'not_found', db);
  const rows = Array.from({ length: MAX_ROUTINE_EXERCISES }, (_, i) => logRow(`ex-${i}`));
  const full = fakeDb(editSeed(logWith(...rows)));
  refused(await full.tools.add_workout_exercise({ exerciseId: ROW }), 'log_full', full);
});

test('add_workout_exercise: an index inside a superset or a triset writes nothing (incomplete_group); between the groups it is added', async () => {
  const log = () => logWith(ssRow(BENCH), ssRow(FLY), triRow(CURL), triRow(PRESS), triRow(DIPS));
  for (const index of [1, 3, 4]) {
    const db = fakeDb(editSeed(log()));
    const result = await db.tools.add_workout_exercise({ exerciseId: ROW, index });
    refused(result, 'incomplete_group', db);
    assert.match(result.content[0].text, /before or after the group/);
  }
  for (const index of [0, 2, 5]) {
    const db = fakeDb(editSeed(log()));
    ok(await db.tools.add_workout_exercise({ exerciseId: ROW, index }));
    assert.equal(idsIn(db)[index], ROW);
  }
});

test('remove_workout_exercise: a planned exercise goes in one update; no performance entry is written; a retry is not_in_log', async () => {
  const db = fakeDb(editSeed());
  const out = ok(await db.tools.remove_workout_exercise({ exerciseId: DIPS }));
  const ops = lastLogBatch(db, 1);
  assert.equal(ops.length, 1);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exercises, [openLog().exercises[0]]);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exerciseIds, [BENCH]);
  assert.deepEqual(out.removed, { exerciseId: DIPS, name: 'Dips', setsRemoved: 0 });
  assert.deepEqual(out.ungrouped, []);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  failed(await db.tools.remove_workout_exercise({ exerciseId: DIPS }), 'not_in_log');
  assert.equal(db.batches.length, 1);
});

test('remove_workout_exercise: logged sets need confirm true (has_logged_sets); with it the entry goes back to the last session', async () => {
  const db = fakeDb(editSeed());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 }));
  assert.equal(db.get(`performanceEntries/${BENCH}`)!.personalRecord.logId, TODAY);
  const result = await db.tools.remove_workout_exercise({ exerciseId: BENCH });
  failed(result, 'has_logged_sets');
  assert.match(result.content[0].text, /confirm true/);
  assert.equal(db.batches.length, 1);

  const out = ok(await db.tools.remove_workout_exercise({ exerciseId: BENCH, confirm: true }));
  const ops = lastLogBatch(db, 2);
  assert.deepEqual(ops.map(op => [op.kind, op.path]), [
    ['update', `${ROOT}workoutLogs/${TODAY}`],
    ['set', `${ROOT}performanceEntries/${BENCH}`],
  ]);
  assert.deepEqual(idsIn(db), [DIPS]);
  // Last week is the newest lifted session again: its sets, its date and its PR.
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.deepEqual(out.removed, { exerciseId: BENCH, name: 'Bench Press', setsRemoved: 1 });
  assert.deepEqual(out.personalRecord, { weight: 80, reps: 8 });
});

test('remove_workout_exercise: a performed exercise with no set, stamped today by an app save, gets its entry back; an entry of another day stays', async () => {
  const stampedToday = { ...benchEntry(), lastPerformedDate: berlinMidnightMs(TODAY), lastPerformedSets: [] };
  const log = () => logWith(logRow(BENCH, { performed: true, sets: [] }), logRow(DIPS));
  const db = fakeDb(editSeed(log(), { [`performanceEntries/${BENCH}`]: stampedToday }));
  // No logged set: no confirm is needed.
  ok(await db.tools.remove_workout_exercise({ exerciseId: BENCH }));
  assert.equal(lastLogBatch(db, 1).length, 2);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());

  const other = fakeDb(editSeed(log()));
  ok(await other.tools.remove_workout_exercise({ exerciseId: BENCH }));
  assert.deepEqual(lastLogBatch(other, 1).map(op => op.path), [`${ROOT}workoutLogs/${TODAY}`]);
  assert.deepEqual(other.get(`performanceEntries/${BENCH}`), benchEntry());
});

test('remove_workout_exercise: the rest of its superset or triset becomes normal in this log only', async () => {
  const db = fakeDb(editSeed(logWith(logRow(BENCH), triRow(FLY), triRow(CURL), triRow(PRESS), logRow(DIPS))));
  const out = ok(await db.tools.remove_workout_exercise({ exerciseId: CURL }));
  const stored = db.get(`workoutLogs/${TODAY}`)!.exercises;
  assert.deepEqual(stored, [logRow(BENCH), { ...triRow(FLY), setStructureOverride: 'normal' }, { ...triRow(PRESS), setStructureOverride: 'normal' }, logRow(DIPS)]);
  assert.deepEqual(out.ungrouped, [FLY, PRESS]);
  assert.deepEqual(out.exercises.map((ex: Data) => ex.setStructure), ['normal', 'normal', 'normal', 'normal']);
  assert.deepEqual(db.get('routines/push-day'), pushDay());

  // In a run of 4 supersets, the first pair loses its partner and the second pair stays.
  const pairs = fakeDb(editSeed(logWith(ssRow(BENCH), ssRow(FLY), ssRow(CURL), ssRow(PRESS))));
  ok(await pairs.tools.remove_workout_exercise({ exerciseId: BENCH }));
  assert.deepEqual(pairs.get(`workoutLogs/${TODAY}`)!.exercises, [{ ...ssRow(FLY), setStructureOverride: 'normal' }, ssRow(CURL), ssRow(PRESS)]);
});

test('remove_workout_exercise: the last exercise, an unknown one or one twice writes nothing', async () => {
  const last = fakeDb(editSeed(logWith(logRow(BENCH))));
  refused(await last.tools.remove_workout_exercise({ exerciseId: BENCH }), 'last_exercise', last);
  const db = fakeDb(editSeed());
  refused(await db.tools.remove_workout_exercise({ exerciseId: ROW }), 'not_in_log', db);
  const twice = fakeDb(editSeed(logWith(logRow(BENCH), logRow(DIPS), logRow(BENCH, { id: 'second' }))));
  refused(await twice.tools.remove_workout_exercise({ exerciseId: BENCH }), 'ambiguous_exercise', twice);
});

test('remove_workout_exercise: on a deload log only the log changes', async () => {
  const stamped = { lastPerformedDate: berlinMidnightMs(TODAY), lastPerformedSets: [{ reps: 8, weight: 100 }], personalRecord: { reps: 8, weight: 100, date: berlinMidnightMs(TODAY), logId: TODAY } };
  const log = { ...logWith(logRow(BENCH, { performed: true, sets: [{ id: 's', reps: 8, weight: 100 }] }), logRow(DIPS)), isDeload: true };
  const db = fakeDb(editSeed(log, { [`performanceEntries/${BENCH}`]: stamped }));
  ok(await db.tools.remove_workout_exercise({ exerciseId: BENCH, confirm: true }));
  assert.equal(lastLogBatch(db, 1).length, 1);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), stamped);
});

test('replace_workout_exercise: the new exercise takes the slot, its set structure and override, with copied sets; no performance entry', async () => {
  const db = fakeDb(editSeed());
  const out = ok(await db.tools.replace_workout_exercise({ exerciseId: BENCH, newExerciseId: ROW }));
  assert.equal(lastLogBatch(db, 1).length, 1);
  const stored = db.get(`workoutLogs/${TODAY}`)!;
  assert.deepEqual(stored.exercises, [plannedRowRow(0, { setStructure: 'superset' }), openLog().exercises[1]]);
  assert.deepEqual(stored.exerciseIds, [ROW, DIPS]);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.deepEqual(out.replaced, { exerciseId: BENCH, newExerciseId: ROW, index: 0 });

  const override = fakeDb(editSeed(logWith(logRow(BENCH), ssRow(FLY), logRow(DIPS, { setStructure: 'superset', setStructureOverride: 'dropSet' }))));
  ok(await override.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: ROW }));
  const row = override.get(`workoutLogs/${TODAY}`)!.exercises[2];
  assert.equal(row.setStructure, 'superset');
  assert.equal(row.setStructureOverride, 'dropSet');
});

test('replace_workout_exercise: logged sets, a new id in the log or unknown ids write nothing; a retry answers changed false', async () => {
  const db = fakeDb(editSeed());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 }));
  failed(await db.tools.replace_workout_exercise({ exerciseId: BENCH, newExerciseId: ROW }), 'has_logged_sets');
  failed(await db.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: BENCH }), 'already_in_log');
  failed(await db.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: 'nope' }), 'not_found');
  failed(await db.tools.replace_workout_exercise({ exerciseId: FLY, newExerciseId: ROW }), 'not_in_log');
  assert.equal(db.batches.length, 1);

  ok(await db.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: ROW }));
  const before = structuredClone(db.get(`workoutLogs/${TODAY}`));
  const again = ok(await db.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: ROW }));
  assert.equal(again.changed, false);
  assert.equal(db.batches.length, 2);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), before);
});

test('replace_workout_exercise: a performed exercise with no set, stamped today by an app save, gets its entry back; not on a deload log', async () => {
  const stampedToday = { ...benchEntry(), lastPerformedDate: berlinMidnightMs(TODAY), lastPerformedSets: [] };
  const log = logWith(logRow(BENCH, { performed: true, sets: [] }), logRow(DIPS));
  const db = fakeDb(editSeed(log, { [`performanceEntries/${BENCH}`]: stampedToday }));
  const out = ok(await db.tools.replace_workout_exercise({ exerciseId: BENCH, newExerciseId: ROW }));
  assert.deepEqual(lastLogBatch(db, 1).map(op => [op.kind, op.path]), [
    ['update', `${ROOT}workoutLogs/${TODAY}`],
    ['set', `${ROOT}performanceEntries/${BENCH}`],
  ]);
  assert.deepEqual(idsIn(db), [ROW, DIPS]);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.deepEqual(out.personalRecord, { weight: 80, reps: 8 });

  const deload = fakeDb(editSeed({ ...log, isDeload: true }, { [`performanceEntries/${BENCH}`]: stampedToday }));
  ok(await deload.tools.replace_workout_exercise({ exerciseId: BENCH, newExerciseId: ROW }));
  assert.equal(lastLogBatch(deload, 1).length, 1);
  assert.deepEqual(deload.get(`performanceEntries/${BENCH}`), stampedToday);
});

test('reorder_workout_exercises: a new order in one update; the same order writes nothing', async () => {
  const db = fakeDb(editSeed());
  const out = ok(await db.tools.reorder_workout_exercises({ exerciseIds: [DIPS, BENCH] }));
  assert.equal(lastLogBatch(db, 1).length, 1);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exercises, [openLog().exercises[1], openLog().exercises[0]]);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`)!.exerciseIds, [DIPS, BENCH]);
  assert.equal(out.changed, true);
  const again = ok(await db.tools.reorder_workout_exercises({ exerciseIds: [DIPS, BENCH] }));
  assert.equal(again.changed, false);
  assert.equal(db.batches.length, 1);
});

test('reorder_workout_exercises: a missing, extra or repeated id, or a log with an exercise twice, writes nothing', async () => {
  const db = fakeDb(editSeed());
  for (const exerciseIds of [[BENCH], [BENCH, DIPS, ROW], [BENCH, BENCH], [BENCH, ROW]]) {
    refused(await db.tools.reorder_workout_exercises({ exerciseIds }), 'order_mismatch', db);
  }
  const twice = fakeDb(editSeed(logWith(logRow(BENCH), logRow(DIPS), logRow(BENCH, { id: 'second' }))));
  refused(await twice.tools.reorder_workout_exercises({ exerciseIds: [BENCH, DIPS] }), 'ambiguous_exercise', twice);
});

test('reorder_workout_exercises: a split triset or new superset pairs write nothing (incomplete_group); a whole group can move', async () => {
  const pairs = () => logWith(ssRow(BENCH), ssRow(FLY), logRow(DIPS), ssRow(CURL), ssRow(PRESS));
  const repaired = fakeDb(editSeed(pairs()));
  refused(await repaired.tools.reorder_workout_exercises({ exerciseIds: [BENCH, CURL, PRESS, FLY, DIPS] }), 'incomplete_group', repaired);
  const trio = fakeDb(editSeed(logWith(triRow(BENCH), triRow(FLY), triRow(CURL), logRow(DIPS))));
  refused(await trio.tools.reorder_workout_exercises({ exerciseIds: [BENCH, DIPS, FLY, CURL] }), 'incomplete_group', trio);
  const moved = fakeDb(editSeed(pairs()));
  ok(await moved.tools.reorder_workout_exercises({ exerciseIds: [DIPS, CURL, PRESS, FLY, BENCH] }));
  assert.deepEqual(idsIn(moved), [DIPS, CURL, PRESS, FLY, BENCH]);
});

test('remove_last_set: the last set goes; when it held the PR the other logs are scanned and the PR goes down', async () => {
  const db = fakeDb(editSeed());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 90, reps: 5 }));
  assert.equal(db.get(`performanceEntries/${BENCH}`)!.personalRecord.weight, 90);
  const out = ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 2 }));
  assert.equal(lastLogBatch(db, 3).length, 2);
  const row = db.get(`workoutLogs/${TODAY}`)!.exercises[0];
  assert.deepEqual(row.sets, [{ id: setId(TODAY, BENCH, 0), reps: 8, weight: 82.5 }]);
  assert.equal(row.performed, true);
  // 82.5 today still beats the 80 of last week.
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    lastPerformedDate: berlinMidnightMs(TODAY),
    lastPerformedSets: [{ reps: 8, weight: 82.5 }],
    personalRecord: { reps: 8, weight: 82.5, date: berlinMidnightMs(TODAY), logId: TODAY },
  });
  assert.deepEqual(out.removedSet, { setNumber: 2, weight: 90, reps: 5 });
  assert.deepEqual(out.exercise, { exerciseId: BENCH, name: 'Bench Press', status: 'performed', sets: [{ setNumber: 1, weight: 82.5, reps: 8 }] });
  assert.deepEqual(out.personalRecord, { weight: 82.5, reps: 8 });
});

test('remove_last_set: a set number that is not the last one, or a retry, writes nothing (set_number); a planned exercise has none (no_logged_set)', async () => {
  const db = fakeDb(editSeed());
  refused(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }), 'no_logged_set', db);
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6 }));
  failed(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }), 'set_number');
  ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 2 }));
  failed(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 2 }), 'set_number');
  assert.equal(db.batches.length, 3);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.exercises[0].sets.length, 1);
});

test('remove_last_set: at zero sets the exercise is planned again with its copied sets, and the entry goes back to the last session', async () => {
  const db = fakeDb(editSeed());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 }));
  const out = ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }));
  assert.equal(lastLogBatch(db, 2).length, 2);
  // The row reads as start_workout stored it.
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), openLog());
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.equal(out.exercise.status, 'planned');
  assert.deepEqual(out.exercise.sets, []);
  assert.deepEqual(out.personalRecord, { weight: 80, reps: 8 });
  assert.deepEqual(out.next, { exerciseId: BENCH, name: 'Bench Press' });
});

test('remove_last_set: on a deload log only the log changes', async () => {
  const log = { ...openLog(), isDeload: true };
  const db = fakeDb(editSeed(log));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 100, reps: 8 }));
  ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }));
  assert.equal(lastLogBatch(db, 2).length, 1);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), log);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
});

test('repeat_last: the sets of the last lifted session that is not a deload are logged in one call', async () => {
  const deload = { ...lastWeekLog(), id: '2027-01-12', date: '2027-01-12', isDeload: true, exercises: [{ ...lastWeekLog().exercises[0], sets: [{ id: 'd', reps: 8, weight: 40 }] }], exerciseIds: [BENCH] };
  const planned = { ...lastWeekLog(), id: '2027-01-11', date: '2027-01-11', exercises: [{ ...lastWeekLog().exercises[0], performed: false, sets: [{ id: 'p', reps: 8, weight: 200 }] }], exerciseIds: [BENCH] };
  const db = fakeDb(editSeed(openLog(), { 'workoutLogs/2027-01-12': deload, 'workoutLogs/2027-01-11': planned }));
  const out = ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  const ops = lastLogBatch(db, 1);
  assert.deepEqual(ops.map(op => [op.kind, op.path]), [
    ['update', `${ROOT}workoutLogs/${TODAY}`],
    ['set', `${ROOT}performanceEntries/${BENCH}`],
  ]);
  const row = db.get(`workoutLogs/${TODAY}`)!.exercises[0];
  assert.deepEqual(row.sets, [{ id: setId(TODAY, BENCH, 0), reps: 8, weight: 80 }, { id: setId(TODAY, BENCH, 1), reps: 7, weight: 80 }]);
  assert.equal(row.performed, true);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    ...benchEntry(),
    lastPerformedDate: berlinMidnightMs(TODAY),
    lastPerformedSets: [{ reps: 8, weight: 80 }, { reps: 7, weight: 80 }],
  });
  assert.equal(out.changed, true);
  assert.equal(out.from, LAST_WEEK);
  assert.deepEqual(out.exercise.sets, [{ setNumber: 1, weight: 80, reps: 8 }, { setNumber: 2, weight: 80, reps: 7 }]);
  assert.deepEqual(out.personalRecord, { weight: 80, reps: 8 });
  assert.equal(out.newPersonalRecord, false);
  assert.deepEqual(out.next, { exerciseId: DIPS, name: 'Dips' });
});

test('repeat_last: with no stored PR the best copied set is a new PR', async () => {
  const noPR: Data = benchEntry();
  delete noPR.personalRecord;
  const db = fakeDb(editSeed(openLog(), { [`performanceEntries/${BENCH}`]: noPR }));
  const out = ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  assert.equal(out.newPersonalRecord, true);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, { reps: 8, weight: 80, date: berlinMidnightMs(TODAY), logId: TODAY });
});

test('repeat_last: a retry answers changed false; other logged sets are has_logged_sets; no lifted session is no_last_session', async () => {
  const db = fakeDb(editSeed());
  ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  const again = ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  assert.equal(again.changed, false);
  assert.equal(db.batches.length, 1);

  const other = fakeDb(editSeed());
  ok(await other.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 }));
  failed(await other.tools.repeat_last({ exerciseId: BENCH }), 'has_logged_sets');
  assert.equal(other.batches.length, 1);

  const none = fakeDb(editSeed(logWith(logRow(BENCH), logRow(FLY))));
  refused(await none.tools.repeat_last({ exerciseId: FLY }), 'no_last_session', none);
});

test('repeat_last: at most the first 20 valid sets are copied, the limit of log_set', async () => {
  // 25 sets, with an empty row first that is not a set.
  const many = [{ id: 'z', reps: 0, weight: 80 }, ...Array.from({ length: 25 }, (_, i) => ({ id: `m${i}`, reps: i + 1, weight: 60 }))];
  const db = fakeDb(editSeed(openLog(), { [`workoutLogs/${LAST_WEEK}`]: { ...lastWeekLog(), exercises: [{ ...lastWeekLog().exercises[0], sets: many }] } }));
  const out = ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  const sets = db.get(`workoutLogs/${TODAY}`)!.exercises[0].sets;
  assert.equal(sets.length, 20);
  assert.deepEqual(sets[0], { id: setId(TODAY, BENCH, 0), reps: 1, weight: 60 });
  assert.deepEqual(sets[19], { id: setId(TODAY, BENCH, 19), reps: 20, weight: 60 });
  assert.equal(out.exercise.sets.length, 20);
  // A retry compares with the same 20 sets and writes nothing.
  assert.equal(ok(await db.tools.repeat_last({ exerciseId: BENCH })).changed, false);
  assert.equal(db.batches.length, 1);
});

test('repeat_last: on a deload log the sets are logged and no performance entry is written', async () => {
  const db = fakeDb(editSeed({ ...openLog(), isDeload: true }));
  ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  assert.equal(lastLogBatch(db, 1).length, 1);
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.exercises[0].performed, true);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
});

/** One call of each session edit tool, on a log where bench has a logged set and dips is planned. */
const editCalls = (db: ReturnType<typeof fakeDb>) => [
  () => db.tools.add_workout_exercise({ exerciseId: ROW }),
  () => db.tools.remove_workout_exercise({ exerciseId: DIPS }),
  () => db.tools.replace_workout_exercise({ exerciseId: DIPS, newExerciseId: ROW }),
  () => db.tools.reorder_workout_exercises({ exerciseIds: [DIPS, BENCH] }),
  () => db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }),
  () => db.tools.repeat_last({ exerciseId: DIPS }),
];

test('session edit tools: no open session writes nothing (no_session); an exercise twice is ambiguous_exercise', async () => {
  const none = fakeDb(gymSeed());
  for (const call of editCalls(none)) refused(await call(), 'no_session', none);
  const twice = fakeDb(editSeed(logWith(logRow(BENCH), logRow(DIPS), logRow(BENCH, { id: 'second' }))));
  for (const call of [
    () => twice.tools.remove_workout_exercise({ exerciseId: BENCH }),
    () => twice.tools.replace_workout_exercise({ exerciseId: BENCH, newExerciseId: ROW }),
    () => twice.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }),
    () => twice.tools.repeat_last({ exerciseId: BENCH }),
  ]) {
    refused(await call(), 'ambiguous_exercise', twice);
  }
});

test('session edit tools: a log removed before the commit is a conflict; a failed read is write_failed with no internal detail', async () => {
  const setup = (hooks: Parameters<typeof fakeDb>[1]) =>
    fakeDb(editSeed(logWith(logRow(BENCH, { performed: true, sets: [{ id: 's', reps: 8, weight: 80 }] }), logRow(DIPS))), hooks);
  for (let i = 0; i < 6; i++) {
    const db = setup({ beforeCommit: store => store.delete(`${ROOT}workoutLogs/${TODAY}`) });
    failed(await editCalls(db)[i](), 'conflict');
    assert.equal(db.get(`workoutLogs/${TODAY}`), undefined);
    assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
    const read = setup({ failRead: true });
    const result = await editCalls(read)[i]();
    refused(result, 'write_failed', read);
    assert.doesNotMatch(result.content[0].text, /secret|users\//);
  }
});

// ─── set_log_deload ──────────────────────────────────────────────────

const COMEBACK = '2027-01-12';
/** A closed log where bench was lifted heavier than last week and dips was only planned. */
const comebackLog = (over: Data = {}): Data => ({
  id: COMEBACK,
  date: COMEBACK,
  routineId: 'push-day',
  routineName: 'Push Day',
  notes: 'log note',
  isDeload: false,
  deloadApplied: false,
  exerciseIds: [BENCH, DIPS],
  exercises: [
    { id: 'c1', exerciseId: BENCH, name: 'Bench Press', muscleGroup: 'Chest', notes: 'row note', performed: true, sets: [{ id: 'k1', reps: 9, weight: 85 }, { id: 'k2', reps: 6, weight: 85 }] },
    { id: 'c2', exerciseId: DIPS, name: 'Dips', muscleGroup: 'Triceps', notes: '', performed: false, sets: [{ id: 'k3', reps: 10, weight: 0 }] },
  ],
  ...over,
});
const comebackEntry = (): Data => ({
  lastPerformedDate: berlinMidnightMs(COMEBACK),
  lastPerformedSets: [{ reps: 9, weight: 85 }, { reps: 6, weight: 85 }],
  personalRecord: { reps: 9, weight: 85, date: berlinMidnightMs(COMEBACK), logId: COMEBACK },
});
const comebackSeed = (extra: Record<string, Data> = {}, log: Data = comebackLog()) =>
  gymSeed({ [`workoutLogs/${COMEBACK}`]: log, [`performanceEntries/${BENCH}`]: comebackEntry(), ...extra });
const FLAGS_ON = { isDeload: true, deloadApplied: true };
const FLAGS_OFF = { isDeload: false, deloadApplied: false };

test('schemas: set_log_deload takes a real day and a boolean, and nothing else', () => {
  const s = writeToolSchemas.set_log_deload;
  assert.deepEqual(s.parse({ date: COMEBACK, isDeload: true }), { date: COMEBACK, isDeload: true });
  for (const bad of [{ date: COMEBACK }, { isDeload: true }, { date: '2027-02-30', isDeload: true }, { date: COMEBACK, isDeload: 'yes' }, { date: COMEBACK, isDeload: true, notes: 'x' }]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad));
  }
});

test('set_log_deload: a mark writes the two flags and gives the entry back to the other logs, in one batch', async () => {
  const db = fakeDb(comebackSeed());
  const out = ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true }));
  assert.deepEqual(lastLogBatch(db, 1), [
    { kind: 'update', path: `${ROOT}workoutLogs/${COMEBACK}`, data: FLAGS_ON },
    { kind: 'set', path: `${ROOT}performanceEntries/${BENCH}`, data: benchEntry(), options: { merge: true } },
  ]);
  assert.deepEqual(db.get(`workoutLogs/${COMEBACK}`), { ...comebackLog(), ...FLAGS_ON });
  assert.deepEqual(out, {
    ok: true,
    changed: true,
    date: COMEBACK,
    sessionId: COMEBACK,
    isDeload: true,
    entries: [{ exerciseId: BENCH, name: 'Bench Press', result: 'restored', personalRecord: { weight: 80, reps: 8 } }],
  });
});

test('set_log_deload: mark then unmark leaves the log and the performance entries as they were', async () => {
  const db = fakeDb(comebackSeed());
  ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true }));
  const out = ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: false }));
  assert.deepEqual(lastLogBatch(db, 2)[0], { kind: 'update', path: `${ROOT}workoutLogs/${COMEBACK}`, data: FLAGS_OFF });
  assert.deepEqual(db.get(`workoutLogs/${COMEBACK}`), comebackLog());
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), comebackEntry());
  assert.equal(db.get(`performanceEntries/${DIPS}`), undefined);
  assert.deepEqual(out.entries, [{ exerciseId: BENCH, name: 'Bench Press', result: 'replanned', personalRecord: { weight: 85, reps: 9 } }]);
});

test('set_log_deload: with no other lifted session outside a deload the entry stays, and the round trip changes nothing', async () => {
  const others = {
    [`workoutLogs/${LAST_WEEK}`]: { ...lastWeekLog(), isDeload: true },
    'workoutLogs/2027-01-05': { ...lastWeekLog(), id: '2027-01-05', date: '2027-01-05', exercises: [{ ...lastWeekLog().exercises[0], performed: false }] },
    'workoutLogs/2027-01-04': { ...lastWeekLog(), id: '2027-01-04', date: '2027-01-04', exercises: [{ ...lastWeekLog().exercises[0], sets: [] }] },
  };
  const db = fakeDb(comebackSeed(others));
  const out = ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true }));
  assert.deepEqual(lastLogBatch(db, 1), [{ kind: 'update', path: `${ROOT}workoutLogs/${COMEBACK}`, data: FLAGS_ON }]);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), comebackEntry());
  assert.deepEqual(out.entries, [{ exerciseId: BENCH, name: 'Bench Press', result: 'kept', personalRecord: { weight: 85, reps: 9 } }]);
  ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: false }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), comebackEntry());
});

test('set_log_deload: an entry this log did not stamp is left alone, and no history is read for it', async () => {
  const db = fakeDb(comebackSeed({ [`performanceEntries/${BENCH}`]: { ...benchEntry(), lastPerformedDate: berlinMidnightMs(YESTERDAY) } }));
  const out = ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true }));
  assert.equal(lastLogBatch(db, 1).length, 1);
  assert.deepEqual(out.entries, []);
});

test('set_log_deload: an unmark never replaces a newer last performance, and the PR still counts', async () => {
  const newer = { ...lastWeekLog(), id: YESTERDAY, date: YESTERDAY };
  const stored = { ...benchEntry(), lastPerformedDate: berlinMidnightMs(YESTERDAY) };
  const db = fakeDb(comebackSeed({ [`workoutLogs/${YESTERDAY}`]: newer, [`performanceEntries/${BENCH}`]: stored }, comebackLog(FLAGS_ON)));
  ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: false }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), { ...stored, personalRecord: comebackEntry().personalRecord });
});

test('set_log_deload: on an unmark, an entry that another deload log backs does not count as newer', async () => {
  // Both sessions were marked with no other one, so the newer deload still backs the entry.
  const deload = { ...lastWeekLog(), id: YESTERDAY, date: YESTERDAY, ...FLAGS_ON };
  const stored = {
    lastPerformedDate: berlinMidnightMs(YESTERDAY),
    lastPerformedSets: [{ reps: 5, weight: 90 }],
    personalRecord: { reps: 5, weight: 90, date: berlinMidnightMs(YESTERDAY), logId: YESTERDAY },
  };
  const db = fakeDb(comebackSeed(
    { [`workoutLogs/${LAST_WEEK}`]: { ...lastWeekLog(), isDeload: true }, [`workoutLogs/${YESTERDAY}`]: deload, [`performanceEntries/${BENCH}`]: stored },
    comebackLog(FLAGS_ON),
  ));
  ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: false }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), comebackEntry());
});

test('set_log_deload: an open session can be marked; later sets stamp no entry and an unmark plans it', async () => {
  const db = fakeDb(withOpenLog());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 8 }));
  ok(await db.tools.set_log_deload({ date: TODAY, isDeload: true }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 85, reps: 7 }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.equal(db.get(`workoutLogs/${TODAY}`)!.sessionOpen, true);
  ok(await db.tools.set_log_deload({ date: TODAY, isDeload: false }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    lastPerformedDate: berlinMidnightMs(TODAY),
    lastPerformedSets: [{ reps: 8, weight: 85 }, { reps: 7, weight: 85 }],
    personalRecord: { reps: 8, weight: 85, date: berlinMidnightMs(TODAY), logId: TODAY },
  });
});

test('set_log_deload: the stored value again writes nothing (changed false)', async () => {
  for (const isDeload of [true, false]) {
    const db = fakeDb(comebackSeed({}, comebackLog(isDeload ? FLAGS_ON : FLAGS_OFF)));
    assert.deepEqual(ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload })), { ok: true, changed: false, date: COMEBACK, sessionId: COMEBACK, isDeload, entries: [] });
    assert.equal(db.batches.length, 0);
  }
});

test('set_log_deload: no log, a future day, and an unmark of a log with reduced sets write nothing', async () => {
  const db = fakeDb(comebackSeed({}, comebackLog({ ...FLAGS_ON, deloadParams: { volumeMultiplier: 0.5, intensityMultiplier: 0.9 } })));
  refused(await db.tools.set_log_deload({ date: '2027-01-11', isDeload: true }), 'not_found', db);
  refused(await db.tools.set_log_deload({ date: '2027-01-16', isDeload: true }), 'out_of_window', db);
  refused(await db.tools.set_log_deload({ date: COMEBACK, isDeload: false }), 'deload_reduced', db);
});

test('set_log_deload: too many logs, a failed read and a log removed before the commit change nothing', async () => {
  const many = Object.fromEntries(
    Array.from({ length: MAX_HISTORY_LOGS + 1 }, (_, i) => [`workoutLogs/old-${i}`, { date: '2025-01-01', exerciseIds: [BENCH], exercises: [] }]),
  );
  const full = fakeDb(comebackSeed(many));
  refused(await full.tools.set_log_deload({ date: COMEBACK, isDeload: true }), 'conflict', full);
  const read = fakeDb(comebackSeed(), { failRead: true });
  refused(await read.tools.set_log_deload({ date: COMEBACK, isDeload: true }), 'write_failed', read);
  const gone = fakeDb(comebackSeed(), { beforeCommit: store => store.delete(`${ROOT}workoutLogs/${COMEBACK}`) });
  failed(await gone.tools.set_log_deload({ date: COMEBACK, isDeload: true }), 'conflict');
  assert.deepEqual(gone.get(`performanceEntries/${BENCH}`), comebackEntry());
});

test('log_set: the PR rescan skips a log marked as a deload', async () => {
  const pr = { reps: 8, weight: 90, date: berlinMidnightMs(TODAY), logId: TODAY };
  const log = logWith(logRow(BENCH, { performed: true, sets: [{ id: 's', reps: 8, weight: 90 }] }), logRow(DIPS));
  const db = fakeDb(editSeed(log, {
    [`workoutLogs/${COMEBACK}`]: comebackLog(FLAGS_ON),
    [`performanceEntries/${BENCH}`]: { ...benchEntry(), personalRecord: pr },
  }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 60, reps: 8, overwrite: true }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, benchEntry().personalRecord);
});

test('repeat_last: with only deload sessions the newest of them is copied', async () => {
  const db = fakeDb(editSeed(openLog(), { [`workoutLogs/${LAST_WEEK}`]: { ...lastWeekLog(), ...FLAGS_ON } }));
  const out = ok(await db.tools.repeat_last({ exerciseId: BENCH }));
  assert.equal(out.from, LAST_WEEK);
  assert.deepEqual(out.exercise.sets, [{ setNumber: 1, weight: 80, reps: 8 }, { setNumber: 2, weight: 80, reps: 7 }]);
  assert.equal(ok(await db.tools.repeat_last({ exerciseId: BENCH })).changed, false);
});

// ─── progressionSince and set_coach_target ───────────────────────────

test('update_exercise: progressionSince is a day up to today, touches no routine, and null removes it', async () => {
  const db = fakeDb(gymSeed());
  refused(await db.tools.update_exercise({ exerciseId: BENCH, progressionSince: '2027-01-16' }), 'out_of_window', db);
  const out = ok(await db.tools.update_exercise({ exerciseId: BENCH, progressionSince: TODAY }));
  assert.deepEqual(out.changed, ['progressionSince']);
  assert.equal(out.exercise.progressionSince, TODAY);
  assert.deepEqual(db.ops().map(op => [op.path, op.data]), [[`${ROOT}exercises/${BENCH}`, { progressionSince: TODAY, userEdited: true, updatedAt: TS }]]);
  assert.deepEqual(ok(await db.tools.update_exercise({ exerciseId: BENCH, progressionSince: TODAY })).changed, []);
  assert.equal(db.batches.length, 1);
  const cleared = ok(await db.tools.update_exercise({ exerciseId: BENCH, progressionSince: null }));
  assert.equal('progressionSince' in cleared.exercise, false);
  assert.equal('progressionSince' in db.get(`exercises/${BENCH}`)!, false);
});

test('schemas: set_coach_target takes bounded sets, a hold or a clear, and a short reason', () => {
  const s = writeToolSchemas.set_coach_target;
  const sets = [{ weight: 82.5, reps: 6 }];
  assert.deepEqual(s.parse({ exerciseId: BENCH, sets, reason: ' Go ' }), { exerciseId: BENCH, sets, reason: 'Go' });
  for (const bad of [
    { exerciseId: BENCH, sets: [], reason: 'x' },
    { exerciseId: BENCH, sets: Array.from({ length: 21 }, () => sets[0]), reason: 'x' },
    { exerciseId: BENCH, sets: [{ weight: 82.3, reps: 6 }], reason: 'x' },
    { exerciseId: BENCH, sets: [{ weight: 82.5, reps: 0 }], reason: 'x' },
    { exerciseId: BENCH, sets: [{ weight: 82.5 }], reason: 'x' },
    { exerciseId: BENCH, hold: false, reason: 'x' },
    { exerciseId: BENCH, clear: false },
    { exerciseId: BENCH, hold: true, reason: 'x'.repeat(201) },
    { exerciseId: BENCH, hold: true, reason: ' ' },
    { exerciseId: 'a/b', hold: true, reason: 'x' },
  ]) assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 80));
});

const COACH_SETS = [{ weight: 82.5, reps: 6 }, { weight: 82.5, reps: 6 }];

test('set_coach_target: one update on the exercise, dated on its newest performed log; the same values again write nothing', async () => {
  const planned = { ...lastWeekLog(), id: YESTERDAY, date: YESTERDAY, exercises: lastWeekLog().exercises.map(ex => ({ ...ex, performed: false })) };
  const db = fakeDb(gymSeed({ [`workoutLogs/${YESTERDAY}`]: planned }));
  const target = { sets: COACH_SETS, reason: 'Next step', basedOnDate: LAST_WEEK, basedOnLogId: LAST_WEEK, setAtMs: NOW_MS };
  const out = ok(await db.tools.set_coach_target({ exerciseId: BENCH, sets: COACH_SETS, reason: 'Next step' }));
  assert.deepEqual(out, { ok: true, changed: true, exerciseId: BENCH, coachTarget: target });
  assert.deepEqual(db.ops(), [{ kind: 'update', path: `${ROOT}exercises/${BENCH}`, data: { coachTarget: target, updatedAt: TS } }]);
  assert.equal('userEdited' in db.get(`exercises/${BENCH}`)!, false);
  assert.deepEqual(ok(await db.tools.set_coach_target({ exerciseId: BENCH, sets: COACH_SETS, reason: 'Next step' })), { ...out, changed: false });
  assert.equal(db.batches.length, 1);
});

test('set_coach_target: a hold replaces the sets, a clear takes the target off, and a second clear writes nothing', async () => {
  const db = fakeDb(gymSeed());
  ok(await db.tools.set_coach_target({ exerciseId: BENCH, sets: COACH_SETS, reason: 'Next step' }));
  ok(await db.tools.set_coach_target({ exerciseId: BENCH, hold: true, reason: 'Rest it' }));
  assert.deepEqual(db.get(`exercises/${BENCH}`)!.coachTarget, { hold: true, reason: 'Rest it', basedOnDate: LAST_WEEK, basedOnLogId: LAST_WEEK, setAtMs: NOW_MS });
  assert.deepEqual(ok(await db.tools.set_coach_target({ exerciseId: BENCH, clear: true })), { ok: true, changed: true, exerciseId: BENCH, coachTarget: null });
  assert.equal('coachTarget' in db.get(`exercises/${BENCH}`)!, false);
  assert.equal(ok(await db.tools.set_coach_target({ exerciseId: BENCH, clear: true })).changed, false);
  assert.equal(db.batches.length, 3);
  // Never lifted: no base day.
  ok(await db.tools.set_coach_target({ exerciseId: ROW, hold: true, reason: 'New lift' }));
  assert.equal(db.get(`exercises/${ROW}`)!.coachTarget.basedOnDate, null);
});

test('set_coach_target: not exactly one action, no reason, or an unknown exercise writes nothing', async () => {
  const db = fakeDb(gymSeed());
  for (const input of [{}, { reason: 'x' }, { sets: COACH_SETS, hold: true as const, reason: 'x' }, { hold: true as const, clear: true as const, reason: 'x' }, { sets: COACH_SETS }, { hold: true as const }]) {
    refused(await db.tools.set_coach_target({ exerciseId: BENCH, ...input }), 'bad_target', db);
  }
  refused(await db.tools.set_coach_target({ exerciseId: 'nope', clear: true }), 'not_found', db);
});

test('set_coach_target: the target stays active while sets are logged and expires after that session', async () => {
  let nowMs = NOW_MS;
  const db = fakeDb(gymSeed(), { now: () => new Date(nowMs) });
  const targetNow = async () => {
    const { session } = ok(await db.read.get_current_workout({}));
    return session.exercises.find((ex: Data) => ex.exerciseId === BENCH).nextTarget;
  };
  ok(await db.tools.set_coach_target({ exerciseId: BENCH, sets: COACH_SETS, reason: 'Next step' }));
  ok(await db.tools.start_workout({ routineId: 'push-day' }));
  const active = { source: 'coach', reason: 'Next step', weight: 82.5, reps: [6, 6], basedOn: { date: LAST_WEEK, isDeload: false } };
  assert.deepEqual(await targetNow(), active);
  for (const setNumber of [1, 2]) {
    ok(await db.tools.log_set({ exerciseId: BENCH, setNumber, weight: 82.5, reps: 6 }));
    assert.deepEqual(await targetNow(), active);
  }
  ok(await db.tools.finish_workout({ coachNotes: 'Done.' }));

  nowMs += 2 * 86_400_000;
  const writes = db.batches.length;
  ok(await db.tools.start_workout({ routineId: 'push-day' }));
  assert.deepEqual(await targetNow(), { source: 'engine', reason: 'add_rep', weight: 82.5, reps: [7, 6], basedOn: { date: TODAY, isDeload: false } });
  const summary = ok(await db.read.get_training_summary({ weeks: 1 }));
  assert.equal(summary.exercises.find((ex: Data) => ex.exerciseId === BENCH).nextTarget.source, 'engine');
  // Only the new session was written: the expired target is still stored.
  assert.equal(db.batches.length, writes + 1);
  assert.equal(db.get(`exercises/${BENCH}`)!.coachTarget.reason, 'Next step');
});

// ─── Regression: one session per day ─────────────────────────────────

/** A full session through the tool handlers: every answer, every write and every stored document. */
async function singleSessionFlow() {
  let nowMs = NOW_MS;
  const db = fakeDb(
    gymSeed({
      [`exercises/${FLY}`]: { name: 'Fly', muscleGroup: 'Chest' },
      [`exercises/${CURL}`]: { name: 'Curl', muscleGroup: 'Biceps' },
      [`workoutLogs/${ROW_LOG_DAY}`]: rowLog(),
      [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'routine', routineId: 'push-day', routineName: 'Push Day' }] },
    }),
    { now: () => new Date(nowMs) },
  );
  const { tools, read } = db;
  const answers: unknown[] = [];
  const call = async (result: Promise<ToolResult>) => {
    const { content, isError } = await result;
    answers.push(isError ? { error: content[0].text } : JSON.parse(content[0].text));
  };
  await call(tools.start_workout({}));
  await call(read.get_current_workout({}));
  await call(tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  await call(tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 7 }));
  await call(tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6, overwrite: true }));
  await call(tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6 }));
  await call(tools.repeat_last({ exerciseId: DIPS }));
  await call(tools.remove_last_set({ exerciseId: DIPS, setNumber: 1 }));
  await call(tools.log_set({ exerciseId: DIPS, setNumber: 1, weight: 0, reps: 12 }));
  await call(tools.add_workout_exercise({ exerciseId: ROW }));
  await call(tools.log_set({ exerciseId: ROW, setNumber: 1, weight: 55, reps: 10 }));
  await call(tools.remove_workout_exercise({ exerciseId: ROW, confirm: true }));
  await call(tools.add_workout_exercise({ exerciseId: FLY }));
  await call(tools.replace_workout_exercise({ exerciseId: FLY, newExerciseId: CURL }));
  await call(tools.reorder_workout_exercises({ exerciseIds: [CURL, BENCH, DIPS] }));
  await call(read.get_current_workout({}));
  await call(tools.start_workout({ routineId: 'push-day' }));
  nowMs += 45 * 60_000;
  await call(tools.finish_workout({ coachNotes: 'Solid.' }));
  await call(tools.log_set({ exerciseId: BENCH, setNumber: 3, weight: 82.5, reps: 5 }));
  await call(tools.set_coach_target({ exerciseId: BENCH, sets: COACH_SETS, reason: 'Next step' }));
  await call(tools.set_log_deload({ date: TODAY, isDeload: true }));
  await call(tools.set_log_deload({ date: TODAY, isDeload: false }));
  await call(read.get_current_workout({}));
  await call(read.get_week_status({}));
  await call(read.get_recent_logs({ days: 14 }));
  await call(read.get_exercise_history({ exerciseId: BENCH, days: 120, limit: 10 }));
  await call(read.get_training_summary({ weeks: 2 }));
  const docs = Object.fromEntries([...db.store].map(([path, data]) => [path.slice(ROOT.length), data] as const).sort(([a], [b]) => a.localeCompare(b)));
  return JSON.parse(JSON.stringify({ answers, writes: db.batches.map(b => b.ops), docs }));
}

/** The golden answers, writes and documents are from BEFORE several sessions per day. Only the listed additions are taken out. */
const withoutSessionFields = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v) => (['sessionId', 'basedOnLogId', 'daysTrained', 'strengthSessions', 'cardioSessions'].includes(key) ? undefined : v));

/** A golden READ answer with its logged sets as strings; write answers keep the set objects. */
const withStringSets = (answer: Data): Data =>
  ['session', 'week', 'logs', 'sessions'].some(key => key in answer)
    ? JSON.parse(JSON.stringify(answer), (key, v) =>
        key === 'sets' && Array.isArray(v) ? v.map((s: Data) => `${s.reps ?? '?'}x${s.weight ?? '?'}`) : v,
      )
    : answer;

test('regression: one session per day, a full session gives the same answers, writes and documents', async () => {
  const flow = withoutSessionFields(await singleSessionFlow()) as { answers: Data[] };
  // New with several sessions per day: `kind` of a recent log and `sessions` of a week day.
  const before = withoutSessionFields(golden.flow) as { answers: Data[] };
  for (const answer of [...flow.answers, ...before.answers]) {
    // An error keeps its code; its text may name the session.
    if (answer.error) answer.error = answer.error.split(':')[0];
  }
  for (const answer of flow.answers) {
    for (const log of answer.logs ?? []) delete log.kind;
    for (const day of answer.week ? answer.days : []) {
      delete day.sessions;
      delete day.session?.kind;
    }
    // Added to get_current_workout later; the write answers keep their own personalRecord.
    for (const ex of answer.session?.exercises ?? []) delete ex.personalRecord;
  }
  assert.deepEqual(flow, { ...before, answers: before.answers.map(withStringSets) });
});

// ─── Several sessions per day ────────────────────────────────────────

const S2 = `${TODAY}_2`;
const RUN = 'running_cardio';
const SUNDAY = () => new Date('2027-01-17T12:00:00Z');

/** Upper A (bench, dips) and Cardio, beside the gym seed. */
const twoRoutines = (extra: Record<string, Data> = {}) =>
  gymSeed({
    [`exercises/${RUN}`]: { name: 'Running', muscleGroup: 'Cardio' },
    'routines/upper-a': { name: 'Upper A', order: 3, exercises: [entry(BENCH, bench), entry(DIPS, dips)] },
    'routines/cardio': { name: 'Cardio', order: 4, exercises: [entry(RUN, { name: 'Running', muscleGroup: 'Cardio' })] },
    ...extra,
  });

const liftedRow = (exerciseId: string, muscleGroup: string, ...pairs: Array<[number, number]>): Data => ({
  id: `${exerciseId}-row`,
  exerciseId,
  name: exerciseId,
  muscleGroup,
  performed: true,
  sets: pairs.map(([reps, weight], i) => ({ id: `s${i}`, reps, weight })),
});
const benchRow = (...pairs: Array<[number, number]>) => liftedRow(BENCH, 'Chest', ...pairs);

/** A closed stored session; `id` may be a later session of a day. */
const stored = (id: string, rows: Data[] = [benchRow([8, 80])], over: Data = {}): Record<string, Data> => ({
  [`workoutLogs/${id}`]: {
    id,
    date: id.slice(0, 10),
    routineId: 'push-day',
    routineName: 'Push Day',
    isDeload: false,
    deloadApplied: false,
    exercises: rows,
    exerciseIds: rows.map(row => row.exerciseId),
    ...over,
  },
});

const logIds = (db: ReturnType<typeof fakeDb>) =>
  [...db.store.keys()].filter(path => path.startsWith(`${ROOT}workoutLogs/`)).map(path => path.split('/').pop()!).sort();

const summaryExercise = async (db: ReturnType<typeof fakeDb>, exerciseId: string) =>
  ok(await db.read.get_training_summary({ weeks: 1 })).exercises.find((ex: Data) => ex.exerciseId === exerciseId);

test('sessions: cardio after Upper A on one day leaves the Upper A document, entries and targets untouched', async () => {
  let nowMs = NOW_MS;
  const db = fakeDb(twoRoutines(), { now: () => new Date(nowMs) });
  ok(await db.tools.start_workout({ routineId: 'upper-a' }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 7 }));
  ok(await db.tools.log_set({ exerciseId: DIPS, setNumber: 1, weight: 0, reps: 12 }));
  ok(await db.tools.finish_workout({ coachNotes: 'Upper done.' }));
  const upper = JSON.stringify(db.get(`workoutLogs/${TODAY}`));
  const entries = () => JSON.stringify([db.get(`performanceEntries/${BENCH}`), db.get(`performanceEntries/${DIPS}`)]);
  const targets = async () => [(await summaryExercise(db, BENCH)).nextTarget, (await summaryExercise(db, DIPS)).nextTarget];
  const entriesBefore = entries();
  const targetsBefore = await targets();

  nowMs += 3_600_000;
  const started = ok(await db.tools.start_workout({ routineId: 'cardio' }));
  assert.equal(started.sessionId, S2);
  assert.equal(started.date, TODAY);
  ok(await db.tools.log_set({ exerciseId: RUN, setNumber: 1, weight: 0, reps: 25 }));
  ok(await db.tools.finish_workout({ coachNotes: 'Run done.', durationMin: 25 }));

  assert.deepEqual(logIds(db), [LAST_WEEK, TODAY, S2]);
  assert.equal(db.get(`workoutLogs/${S2}`)!.id, S2);
  assert.equal(db.get(`workoutLogs/${S2}`)!.date, TODAY);
  assert.equal(JSON.stringify(db.get(`workoutLogs/${TODAY}`)), upper);
  assert.equal(entries(), entriesBefore);
  assert.deepEqual(await targets(), targetsBefore);
  const week = ok(await db.read.get_week_status({}));
  assert.deepEqual([week.daysTrained, week.strengthSessions, week.cardioSessions, week.sessionsDone], [1, 1, 1, 1]);
  const day = week.days.find((d: Data) => d.date === TODAY);
  assert.deepEqual(day.sessions.map((s: Data) => [s.sessionId, s.kind]), [[TODAY, 'strength'], [S2, 'cardio']]);
  assert.equal(day.session.sessionId, TODAY);
});

test('sessions: the same routine twice is refused, then accepted with repeat and prefilled from the first', async () => {
  const db = fakeDb(twoRoutines({ [`schedule/${TODAY}`]: { date: TODAY, items: [{ kind: 'routine', routineId: 'upper-a', routineName: 'Upper A' }] } }));
  ok(await db.tools.start_workout({ routineId: 'upper-a' }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 85, reps: 5 }));
  ok(await db.tools.finish_workout({ coachNotes: 'First.', durationMin: 40 }));
  const writes = db.batches.length;
  // With a routine id, and with the one from the schedule.
  for (const input of [{ routineId: 'upper-a' }, {}, { repeat: false }]) {
    const result = await db.tools.start_workout(input);
    failed(result, 'routine_done_today');
    assert.match(result.content[0].text, new RegExp(`"${TODAY}"`));
    assert.match(result.content[0].text, /Upper A/);
  }
  assert.equal(db.batches.length, writes);

  assert.equal(ok(await db.tools.start_workout({ routineId: 'upper-a', repeat: true })).sessionId, S2);
  assert.deepEqual(db.get(`workoutLogs/${S2}`)!.exercises[0].sets.map((s: Data) => [s.weight, s.reps]), [[85, 5]]);
  // Past sessions are every session before the open one, the earlier one of today included.
  const { session } = ok(await db.read.get_current_workout({}));
  assert.equal(session.sessionId, S2);
  assert.equal(session.date, TODAY);
  const current = session.exercises.find((ex: Data) => ex.exerciseId === BENCH);
  assert.deepEqual(current.lastSession, { date: TODAY, sets: ['5x85'] });
  assert.deepEqual(current.nextTarget.basedOn, { date: TODAY, isDeload: false });
  assert.equal(ok(await db.tools.repeat_last({ exerciseId: BENCH })).from, TODAY);
});

test('sessions: an exercise of both sessions gets the first one\'s entry back from the second, the PR included', async () => {
  const db = fakeDb(twoRoutines());
  ok(await db.tools.start_workout({ routineId: 'upper-a' }));
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await db.tools.finish_workout({ coachNotes: 'First.', durationMin: 40 }));
  const first = structuredClone(db.get(`performanceEntries/${BENCH}`)!);
  assert.equal(first.personalRecord.logId, TODAY);
  ok(await db.tools.start_workout({ routineId: 'upper-a', repeat: true }));

  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 90, reps: 8 }));
  assert.equal(db.get(`performanceEntries/${BENCH}`)!.personalRecord.logId, S2);
  // A correction downwards: the PR goes back to the first session.
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 60, reps: 8, overwrite: true }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, first.personalRecord);

  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 90, reps: 8, overwrite: true }));
  ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 1 }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), first);

  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 90, reps: 8 }));
  ok(await db.tools.remove_workout_exercise({ exerciseId: BENCH, confirm: true }));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), first);
});

test('sessions: an open session with a later performed one of the day keeps the later last performance', async () => {
  const last = (reps: number, weight: number) => ({
    lastPerformedDate: berlinMidnightMs(TODAY),
    lastPerformedSets: [{ reps, weight }],
    personalRecord: { reps, weight, date: berlinMidnightMs(TODAY), logId: S2 },
  });
  const db = fakeDb(withOpenLog({
    ...stored(S2, [benchRow([5, 90]), liftedRow(DIPS, 'Triceps', [15, 0])]),
    [`performanceEntries/${BENCH}`]: last(5, 90),
    [`performanceEntries/${DIPS}`]: last(15, 0),
  }));
  const performance = (exerciseId: string) => {
    const { lastPerformedDate, lastPerformedSets } = db.get(`performanceEntries/${exerciseId}`)!;
    return [lastPerformedDate, lastPerformedSets.map((s: Data) => [s.reps, s.weight])];
  };
  const bench90 = performance(BENCH);
  const dips15 = performance(DIPS);
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 100, reps: 3 }));
  assert.deepEqual(performance(BENCH), bench90);
  assert.equal(db.get(`performanceEntries/${BENCH}`)!.personalRecord.logId, TODAY, 'the PR still moves');
  ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 80, reps: 5 }));
  ok(await db.tools.remove_last_set({ exerciseId: BENCH, setNumber: 2 }));
  assert.deepEqual(performance(BENCH), bench90);
  ok(await db.tools.repeat_last({ exerciseId: DIPS }));
  assert.deepEqual(performance(DIPS), dips15);
  // A mark and an unmark of the earlier session keep it too.
  ok(await db.tools.set_log_deload({ date: TODAY, sessionId: TODAY, isDeload: true }));
  assert.deepEqual(performance(BENCH), bench90);
  ok(await db.tools.set_log_deload({ date: TODAY, sessionId: TODAY, isDeload: false }));
  assert.deepEqual(performance(BENCH), bench90);
  assert.deepEqual(performance(DIPS), dips15);
});

test('sessions: two concurrent starts give one document and one conflict; a retried start gets session_open', async () => {
  const db = fakeDb(gymSeed());
  const results = await Promise.all([db.tools.start_workout({ routineId: 'push-day' }), db.tools.start_workout({ routineId: 'push-day' })]);
  assert.deepEqual(results.map(r => r.isError === true).sort(), [false, true]);
  const lost = results.find(r => r.isError)!;
  failed(lost, 'conflict');
  assert.match(lost.content[0].text, /get_current_workout/);
  assert.deepEqual(logIds(db), [LAST_WEEK, TODAY]);

  const writes = db.batches.length;
  const retried = await db.tools.start_workout({ routineId: 'push-day' });
  failed(retried, 'session_open');
  assert.match(retried.content[0].text, new RegExp(`"${TODAY}"`));
  assert.match(retried.content[0].text, /Push Day/);
  assert.equal(db.batches.length, writes);
});

test('sessions: a day holds five; the sixth is log_exists, and session_open comes first', async () => {
  const day = (count: number, over: Data = {}) =>
    Object.assign({}, ...Array.from({ length: count }, (_, i) => stored(i === 0 ? TODAY : `${TODAY}_${i + 1}`, undefined, over)));
  const four = fakeDb(twoRoutines(day(4)));
  assert.equal(ok(await four.tools.start_workout({ routineId: 'upper-a' })).sessionId, `${TODAY}_5`);
  const five = fakeDb(twoRoutines(day(5)));
  // Before the routine is looked at.
  for (const routineId of ['upper-a', 'push-day', 'nope']) refused(await five.tools.start_workout({ routineId }), 'log_exists', five);
  const open = fakeDb(twoRoutines(day(5, { sessionOpen: true })));
  refused(await open.tools.start_workout({ routineId: 'upper-a' }), 'session_open', open);
});

test('sessions: with a limit of one the second start is log_exists, and a stored "_2" still reads in every tool', async () => {
  const db = fakeDb(twoRoutines(stored(TODAY)), { maxSessionsPerDay: 1 });
  refused(await db.tools.start_workout({ routineId: 'upper-a' }), 'log_exists', db);

  const two = fakeDb(twoRoutines({ ...stored(TODAY), ...stored(S2, [benchRow([6, 85])], { sessionOpen: true }) }), { maxSessionsPerDay: 1 });
  assert.equal(ok(await two.read.get_current_workout({})).session.sessionId, S2);
  assert.deepEqual(ok(await two.read.get_recent_logs({ days: 1 })).logs.map((l: Data) => l.sessionId), [S2, TODAY]);
  const history = ok(await two.read.get_exercise_history({ exerciseId: BENCH, days: 1, limit: 10 }));
  assert.deepEqual(history.sessions.map((s: Data) => s.sessionId), [S2, TODAY]);
  assert.deepEqual(ok(await two.read.get_week_status({})).days[4].sessions.map((s: Data) => s.sessionId), [TODAY, S2]);
  assert.equal(ok(await two.read.get_training_summary({ weeks: 1 })).weeks[0].strengthSessions, 2);
  ok(await two.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 85, reps: 5 }));
});

test('sessions: a "_2" session open past midnight still takes sets and finishes', async () => {
  // 00:30 in Berlin on the day after.
  const db = fakeDb(twoRoutines({ ...stored(TODAY), ...stored(S2, [benchRow([8, 80])], { sessionOpen: true, startedAt: Date.parse('2027-01-15T22:50:00Z') }) }), {
    now: () => new Date('2027-01-15T23:30:00Z'),
  });
  const current = ok(await db.read.get_current_workout({})).session;
  assert.deepEqual([current.sessionId, current.date], [S2, TODAY]);
  const logged = ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 95, reps: 3 }));
  assert.deepEqual([logged.sessionId, logged.date], [S2, TODAY]);
  const entry95 = db.get(`performanceEntries/${BENCH}`)!;
  assert.equal(entry95.lastPerformedDate, berlinMidnightMs(TODAY));
  assert.deepEqual(entry95.personalRecord, { reps: 3, weight: 95, date: berlinMidnightMs(TODAY), logId: S2 });
  const done = ok(await db.tools.finish_workout({ coachNotes: 'Late.' }));
  assert.deepEqual([done.sessionId, done.date, done.duration], [S2, TODAY, 40]);
  assert.equal(db.get(`workoutLogs/${S2}`)!.sessionOpen, false);
});

test('sessions: set_log_deload asks for the session when the day has two, and changes only that one', async () => {
  const second = `${COMEBACK}_2`;
  const entry90 = {
    lastPerformedDate: berlinMidnightMs(COMEBACK),
    lastPerformedSets: [{ reps: 5, weight: 90 }],
    personalRecord: { reps: 5, weight: 90, date: berlinMidnightMs(COMEBACK), logId: second },
  };
  const db = fakeDb(comebackSeed({ ...stored(second, [benchRow([5, 90])]), [`performanceEntries/${BENCH}`]: entry90 }));
  const ambiguous = await db.tools.set_log_deload({ date: COMEBACK, isDeload: true });
  refused(ambiguous, 'ambiguous_session', db);
  assert.match(ambiguous.content[0].text, new RegExp(`"${COMEBACK}".*"${second}"`));
  assert.match(ambiguous.content[0].text, /Push Day/);
  // Not a session of that day, and one that does not exist.
  for (const sessionId of [LAST_WEEK, `${COMEBACK}_3`, 'nope']) {
    refused(await db.tools.set_log_deload({ date: COMEBACK, sessionId, isDeload: true }), 'not_found', db);
  }

  // The first session backs nothing while the second one holds the entry.
  const unbacked = ok(await db.tools.set_log_deload({ date: COMEBACK, sessionId: COMEBACK, isDeload: true }));
  assert.deepEqual(unbacked.entries, []);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), entry90);
  ok(await db.tools.set_log_deload({ date: COMEBACK, sessionId: COMEBACK, isDeload: false }));
  assert.deepEqual(db.get(`workoutLogs/${COMEBACK}`), comebackLog());

  const first = JSON.stringify(db.get(`workoutLogs/${COMEBACK}`));
  const marked = ok(await db.tools.set_log_deload({ date: COMEBACK, sessionId: second, isDeload: true }));
  assert.equal(marked.sessionId, second);
  assert.equal(db.get(`workoutLogs/${second}`)!.isDeload, true);
  assert.equal(JSON.stringify(db.get(`workoutLogs/${COMEBACK}`)), first);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, comebackEntry().personalRecord);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.lastPerformedSets.map((s: Data) => [s.reps, s.weight]), [[9, 85], [6, 85]]);

  ok(await db.tools.set_log_deload({ date: COMEBACK, sessionId: second, isDeload: false }));
  assert.equal(db.get(`workoutLogs/${second}`)!.isDeload, false);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.personalRecord, entry90.personalRecord);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`)!.lastPerformedSets.map((s: Data) => [s.reps, s.weight]), [[5, 90]]);
});

test('sessions: set_log_deload with one session takes the date only, also when that session is a "_2"', async () => {
  const db = fakeDb(gymSeed(stored(`${COMEBACK}_2`)));
  const out = ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true }));
  assert.equal(out.sessionId, `${COMEBACK}_2`);
  assert.equal(db.get(`workoutLogs/${COMEBACK}_2`)!.isDeload, true);
  assert.equal(ok(await db.tools.set_log_deload({ date: COMEBACK, isDeload: true })).sessionId, `${COMEBACK}_2`);
});

test('sessions: a coach target set after "_2" does not expire by it; an old target without basedOnLogId does', async () => {
  const sessions = { ...stored(TODAY, [benchRow([8, 82.5])]), ...stored(S2, [benchRow([5, 85])]) };
  const db = fakeDb(gymSeed(sessions));
  const set = ok(await db.tools.set_coach_target({ exerciseId: BENCH, hold: true, reason: 'Rest it' }));
  assert.deepEqual(set.coachTarget, { hold: true, reason: 'Rest it', basedOnDate: TODAY, basedOnLogId: S2, setAtMs: NOW_MS });
  assert.equal((await summaryExercise(db, BENCH)).nextTarget.source, 'coach');
  // A newer session ends it.
  db.store.set(`${ROOT}workoutLogs/${TODAY}_3`, stored(`${TODAY}_3`)[`workoutLogs/${TODAY}_3`]);
  assert.equal((await summaryExercise(db, BENCH)).nextTarget.source, 'engine');

  const old = { hold: true, reason: 'Rest it', basedOnDate: TODAY, setAtMs: 1 };
  const before = fakeDb(gymSeed({ ...sessions, [`exercises/${BENCH}`]: { ...bench, coachTarget: old } }));
  assert.equal((await summaryExercise(before, BENCH)).nextTarget.source, 'engine');
  // The same values again write once, to add basedOnLogId.
  assert.equal(ok(await before.tools.set_coach_target({ exerciseId: BENCH, hold: true, reason: 'Rest it' })).changed, true);
  assert.equal(ok(await before.tools.set_coach_target({ exerciseId: BENCH, hold: true, reason: 'Rest it' })).changed, false);
  assert.equal(before.batches.length, 1);
});

test('sessions: two on each of seven days are all returned by every read tool, none cut off', async () => {
  const days = ['11', '12', '13', '14', '15', '16', '17'].map(d => `2027-01-${d}`);
  const logs = Object.assign({}, ...days.flatMap(day => [stored(day), stored(`${day}_2`)]));
  const db = fakeDb(seed(logs), { now: SUNDAY });
  const ids = days.flatMap(day => [day, `${day}_2`]);
  const newestFirst = [...ids].reverse();

  const recent = ok(await db.read.get_recent_logs({ days: 7 }));
  assert.deepEqual([recent.truncated, recent.logs.map((l: Data) => l.sessionId)], [false, newestFirst]);
  assert.equal(recent.logs.every((l: Data) => l.kind === 'strength'), true);
  const history = ok(await db.read.get_exercise_history({ exerciseId: BENCH, days: 7, limit: 30 }));
  assert.deepEqual([history.truncated, history.sessions.map((s: Data) => s.sessionId)], [false, newestFirst]);
  const week = ok(await db.read.get_week_status({}));
  assert.equal(week.truncated, false);
  assert.deepEqual(week.days.flatMap((d: Data) => d.sessions.map((s: Data) => s.sessionId)), ids);
  assert.deepEqual([week.sessionsDone, week.daysTrained, week.strengthSessions, week.cardioSessions], [7, 7, 14, 0]);
  const summary = ok(await db.read.get_training_summary({ weeks: 1 }));
  assert.equal(summary.truncated, undefined);
  assert.deepEqual(summary.weeks[0], { week: '2027-W02', sessions: 7, deloadSessions: 0, daysTrained: 7, strengthSessions: 14, cardioSessions: 0, hardSets: { Chest: 14 } });
  assert.equal(summary.exercises.find((ex: Data) => ex.exerciseId === BENCH).lastValidSession.date, '2027-01-17');
});

test('sessions: with five on each of yesterday and today the open one is still found', async () => {
  const logs = Object.assign({}, ...[YESTERDAY, TODAY].flatMap(day => [1, 2, 3, 4, 5].map(n => stored(n === 1 ? day : `${day}_${n}`))));
  logs[`workoutLogs/${TODAY}_5`].sessionOpen = true;
  const db = fakeDb(gymSeed(logs));
  assert.equal(ok(await db.read.get_current_workout({})).session.sessionId, `${TODAY}_5`);
  assert.equal(ok(await db.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 80, reps: 8 })).sessionId, `${TODAY}_5`);
});

test('sessions: the week shows every session of a day; `session` is the first performed strength one, else the first', async () => {
  const run = liftedRow(RUN, 'Cardio', [25, 0]);
  const planned = { ...benchRow([8, 80]), performed: false };
  const db = fakeDb(twoRoutines({
    ...stored('2027-01-11', [run]),
    ...stored('2027-01-11_2', [planned]),
    ...stored('2027-01-11_3', [benchRow([8, 80])], { isDeload: true }),
    ...stored('2027-01-12', [planned]),
    ...stored('2027-01-12_2', [run]),
  }));
  const out = ok(await db.read.get_week_status({}));
  assert.deepEqual(out.days[0].sessions.map((s: Data) => [s.sessionId, s.kind, s.status]), [
    ['2027-01-11', 'cardio', 'performed'], ['2027-01-11_2', 'other', 'planned'], ['2027-01-11_3', 'strength', 'performed'],
  ]);
  assert.equal(out.days[0].session.sessionId, '2027-01-11_3');
  assert.equal(out.days[1].session.sessionId, '2027-01-12');
  assert.deepEqual([out.days[2].session, out.days[2].sessions], [null, []]);
  assert.deepEqual([out.sessionsDone, out.daysTrained, out.strengthSessions, out.cardioSessions], [2, 2, 1, 2]);
  assert.equal(out.routinesNotDone.some((r: Data) => r.id === 'push-day'), false);
});

test('sessions: every session tool answer holds sessionId', async () => {
  const db = fakeDb(editSeed(openLog(), { ...stored(`${TODAY}_2`) }));
  // The open one is the later session.
  db.store.set(`${ROOT}workoutLogs/${S2}`, { ...openLog(), id: S2 });
  db.store.set(`${ROOT}workoutLogs/${TODAY}`, { ...openLog(), sessionOpen: false });
  const calls: Array<[string, () => Promise<ToolResult>]> = [
    ['log_set', () => db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 })],
    ['log_set again', () => db.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 80, reps: 8 })],
    ['repeat_last', () => db.tools.repeat_last({ exerciseId: DIPS })],
    ['repeat_last again', () => db.tools.repeat_last({ exerciseId: DIPS })],
    ['remove_last_set', () => db.tools.remove_last_set({ exerciseId: DIPS, setNumber: 1 })],
    ['add_workout_exercise', () => db.tools.add_workout_exercise({ exerciseId: FLY })],
    ['replace_workout_exercise', () => db.tools.replace_workout_exercise({ exerciseId: FLY, newExerciseId: CURL })],
    ['replace_workout_exercise again', () => db.tools.replace_workout_exercise({ exerciseId: FLY, newExerciseId: CURL })],
    ['reorder_workout_exercises', () => db.tools.reorder_workout_exercises({ exerciseIds: [CURL, BENCH, DIPS] })],
    ['reorder_workout_exercises again', () => db.tools.reorder_workout_exercises({ exerciseIds: [CURL, BENCH, DIPS] })],
    ['remove_workout_exercise', () => db.tools.remove_workout_exercise({ exerciseId: CURL })],
    ['finish_workout', () => db.tools.finish_workout({ coachNotes: 'Done.' })],
  ];
  for (const [name, call] of calls) assert.equal(ok(await call()).sessionId, S2, name);
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), { ...openLog(), sessionOpen: false });
});

test('sessions: the new arguments are optional', () => {
  assert.deepEqual(writeToolSchemas.start_workout.parse({ repeat: true }), { repeat: true });
  assert.equal(writeToolSchemas.start_workout.safeParse({ repeat: 'yes' }).success, false);
  const mark = { date: TODAY, sessionId: S2, isDeload: true };
  assert.deepEqual(writeToolSchemas.set_log_deload.parse(mark), mark);
  assert.equal(writeToolSchemas.set_log_deload.safeParse({ ...mark, sessionId: 'a/b' }).success, false);
});

// ─── log_past_workout: a finished workout of a past day, in one call ─

const PAST = { date: YESTERDAY, exercises: [{ exerciseId: RUN, sets: [{ weight: 0, reps: 55 }] }], durationMin: 55, coachNotes: 'Football match.' };
const benchPast = (date: string, ...sets: Array<{ weight: number; reps: number }>) =>
  ({ date, exercises: [{ exerciseId: BENCH, sets }], durationMin: 40, coachNotes: 'Bench only.' });
const everyLog = (db: ReturnType<typeof fakeDb>) =>
  Object.fromEntries([...db.store].filter(([path]) => path.startsWith(`${ROOT}workoutLogs/`)).map(([path, data]) => [path.slice(ROOT.length), JSON.stringify(data)]));
const snapshot = (db: ReturnType<typeof fakeDb>) => JSON.stringify([...db.store]);

test('schemas: log_past_workout is strict, with the bounds of log_set and finish_workout', () => {
  const s = writeToolSchemas.log_past_workout;
  assert.equal(s.safeParse(PAST).success, true);
  assert.equal(s.safeParse({ ...PAST, routineId: 'cardio', startTime: '18:05', repeat: true }).success, true);
  const withSets = (sets: unknown) => ({ ...PAST, exercises: [{ exerciseId: RUN, sets }] });
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ exerciseId: `ex-${i}`, sets: [{ weight: 0, reps: 1 }] }));
  assert.equal(s.safeParse({ ...PAST, exercises: many(30) }).success, true);
  assert.equal(s.safeParse(withSets(Array(20).fill({ weight: 999, reps: 99 }))).success, true);
  const { durationMin: _d, ...noDuration } = PAST;
  const { coachNotes: _c, ...noNotes } = PAST;
  const { date: _date, ...noDate } = PAST;
  for (const bad of [
    noDuration, noNotes, noDate,
    { ...PAST, date: '2027-02-30' }, { ...PAST, date: `${YESTERDAY}_2` },
    { ...PAST, exercises: [] }, { ...PAST, exercises: many(31) },
    withSets([]), withSets(Array(21).fill({ weight: 0, reps: 1 })),
    withSets([{ weight: 80.3, reps: 1 }]), withSets([{ weight: -1, reps: 1 }]), withSets([{ weight: 1000, reps: 1 }]),
    withSets([{ weight: 0, reps: 0 }]), withSets([{ weight: 0, reps: 100 }]), withSets([{ weight: 0, reps: 1.5 }]), withSets([{ reps: 5 }]),
    withSets([{ weight: 0, reps: 1, isWarmup: true }]),
    { ...PAST, exercises: [{ ...PAST.exercises[0], exerciseId: 'a/b' }] },
    { ...PAST, exercises: [{ ...PAST.exercises[0], name: 'x' }] },
    { ...PAST, durationMin: 0 }, { ...PAST, durationMin: 301 }, { ...PAST, durationMin: 1.5 },
    { ...PAST, coachNotes: '  ' }, { ...PAST, coachNotes: 'x'.repeat(2001) },
    { ...PAST, startTime: '24:00' }, { ...PAST, startTime: '9:00' }, { ...PAST, startTime: '18:60' },
    { ...PAST, routineId: 'a/b' }, { ...PAST, sessionId: S2 }, { ...PAST, isDeload: true },
  ]) {
    assert.equal(s.safeParse(bad).success, false, JSON.stringify(bad).slice(0, 120));
  }
});

test('log_past_workout: a cardio exercise of yesterday is exactly one new log; every other log is unchanged', async () => {
  const db = fakeDb(twoRoutines());
  const before = everyLog(db);
  const out = ok(await db.tools.log_past_workout(PAST));
  assert.deepEqual(out, {
    ok: true,
    date: YESTERDAY,
    sessionId: YESTERDAY,
    routine: null,
    duration: 55,
    exercises: [{ exerciseId: RUN, name: 'Running', sets: [{ setNumber: 1, weight: 0, reps: 55 }], personalRecord: null, newPersonalRecord: false }],
  });
  const { [`workoutLogs/${YESTERDAY}`]: added, ...others } = everyLog(db);
  assert.ok(added);
  assert.deepEqual(others, before);

  assert.equal(db.batches.length, 1);
  assert.equal(db.batches[0].commits, 1);
  assert.deepEqual(db.ops().map(op => [op.kind, op.path.slice(ROOT.length)]), [['create', `workoutLogs/${YESTERDAY}`], ['set', `performanceEntries/${RUN}`]]);
  // No routine field and no startedAt: neither was given.
  assert.deepEqual(db.get(`workoutLogs/${YESTERDAY}`), {
    id: YESTERDAY,
    date: YESTERDAY,
    exercises: [{
      id: `${RUN}-${YESTERDAY}-0-${NOW_MS}`,
      exerciseId: RUN,
      name: 'Running',
      muscleGroup: 'Cardio',
      exerciseSetup: '',
      progressiveOverload: '',
      notes: '',
      sets: [{ id: setId(YESTERDAY, RUN, 0), reps: 55, weight: 0 }],
      warmupConfig: warmupConfigFor({ name: 'Running' }),
      performed: true,
    }],
    exerciseIds: [RUN],
    notes: '',
    isDeload: false,
    deloadApplied: false,
    sessionOpen: false,
    duration: 55,
    coachNotes: 'Football match.',
    recordedAt: TS,
  });
  // As a live save of weight 0: the day counts as the last performance, with no PR.
  assert.deepEqual(db.get(`performanceEntries/${RUN}`), { lastPerformedSets: [], lastPerformedDate: berlinMidnightMs(YESTERDAY) });
});

test('log_past_workout: every read tool shows the log; get_current_workout stays null, or keeps the live session of today', async () => {
  for (const live of [false, true]) {
    const db = fakeDb(twoRoutines(live ? { [`workoutLogs/${TODAY}`]: openLog() } : {}));
    const current = () => db.read.get_current_workout({});
    const before = (await current()).content[0].text;
    const openBefore = JSON.stringify(db.get(`workoutLogs/${TODAY}`));
    ok(await db.tools.log_past_workout(PAST));

    assert.equal((await current()).content[0].text, before);
    assert.equal(JSON.parse(before).session?.sessionId, live ? TODAY : undefined);
    assert.equal(JSON.stringify(db.get(`workoutLogs/${TODAY}`)), openBefore);

    const log = ok(await db.read.get_recent_logs({ days: 7 })).logs.find((l: Data) => l.date === YESTERDAY);
    assert.deepEqual([log.sessionId, log.kind, log.duration, log.coachNotes], [YESTERDAY, 'cardio', 55, 'Football match.']);
    assert.equal('sessionOpen' in log, false);
    assert.deepEqual(log.exercises.map((ex: Data) => [ex.exerciseId, ex.status, ex.sets]), [[RUN, 'performed', ['55x0']]]);

    const week = ok(await db.read.get_week_status({}));
    assert.deepEqual([week.daysTrained, week.strengthSessions, week.cardioSessions], [1, 0, 1]);
    const day = week.days.find((d: Data) => d.date === YESTERDAY);
    assert.deepEqual(day.sessions.map((s: Data) => [s.sessionId, s.kind]), [[YESTERDAY, 'cardio']]);

    const history = ok(await db.read.get_exercise_history({ exerciseId: RUN, days: 30, limit: 10 }));
    assert.deepEqual(history.sessions, [{ date: YESTERDAY, sessionId: YESTERDAY, isDeload: false, status: 'performed', sets: ['55x0'] }]);

    const summary = ok(await db.read.get_training_summary({ weeks: 1 }));
    assert.deepEqual([summary.weeks[0].daysTrained, summary.weeks[0].cardioSessions], [1, 1]);
  }
});

test('log_past_workout: a second session of a day is "_2" and the first stays the same; a full day is log_exists', async () => {
  const db = fakeDb(twoRoutines(stored(YESTERDAY)));
  const first = JSON.stringify(db.get(`workoutLogs/${YESTERDAY}`));
  const out = ok(await db.tools.log_past_workout({ ...PAST, routineId: 'cardio' }));
  assert.equal(out.sessionId, `${YESTERDAY}_2`);
  assert.equal(out.date, YESTERDAY);
  assert.deepEqual(out.routine, { id: 'cardio', name: 'Cardio' });
  assert.equal(JSON.stringify(db.get(`workoutLogs/${YESTERDAY}`)), first);
  const log = db.get(`workoutLogs/${YESTERDAY}_2`)!;
  assert.deepEqual([log.id, log.date, log.routineId, log.routineName], [`${YESTERDAY}_2`, YESTERDAY, 'cardio', 'Cardio']);

  const full = fakeDb(twoRoutines(Object.assign({}, ...[1, 2, 3, 4, 5].map(n => stored(n === 1 ? YESTERDAY : `${YESTERDAY}_${n}`)))));
  refused(await full.tools.log_past_workout(PAST), 'log_exists', full);
});

test('log_past_workout: the window is 90 days ago to today in Berlin', async () => {
  for (const date of ['2027-01-16', '2026-10-16']) {
    const db = fakeDb(twoRoutines());
    refused(await db.tools.log_past_workout({ ...PAST, date }), 'out_of_window', db);
  }
  for (const date of [TODAY, '2026-10-17']) {
    assert.equal(ok(await fakeDb(twoRoutines()).tools.log_past_workout({ ...PAST, date })).sessionId, date);
  }
  // 00:30 in Berlin is still the day before in UTC.
  const night = fakeDb(twoRoutines(), { now: () => new Date('2027-01-15T23:30:00Z') });
  assert.equal(ok(await night.tools.log_past_workout({ ...PAST, date: '2027-01-16' })).date, '2027-01-16');
});

test('log_past_workout: an unknown exercise or routine, or a repeated exercise, writes nothing', async () => {
  const db = fakeDb(twoRoutines());
  const nope = { exerciseId: 'nope', sets: [{ weight: 0, reps: 1 }] };
  refused(await db.tools.log_past_workout({ ...PAST, exercises: [...PAST.exercises, nope] }), 'not_found', db);
  refused(await db.tools.log_past_workout({ ...PAST, routineId: 'nope' }), 'not_found', db);
  refused(await db.tools.log_past_workout({ ...PAST, exercises: [...PAST.exercises, ...PAST.exercises] }), 'duplicate_exercise', db);
  const unnamed = fakeDb(twoRoutines({ [`exercises/${RUN}`]: { muscleGroup: 'Cardio' } }));
  refused(await unnamed.tools.log_past_workout(PAST), 'conflict', unnamed);
});

test('log_past_workout: an open log of that day is session_open, also with repeat; one of another day does not block', async () => {
  for (const repeat of [undefined, true]) {
    const db = fakeDb(twoRoutines({ [`workoutLogs/${YESTERDAY}`]: openLog(YESTERDAY) }));
    refused(await db.tools.log_past_workout({ ...PAST, repeat }), 'session_open', db);
  }
  const db = fakeDb(twoRoutines({ [`workoutLogs/${TODAY}`]: openLog() }));
  ok(await db.tools.log_past_workout(PAST));
  assert.deepEqual(db.get(`workoutLogs/${TODAY}`), openLog());
});

test('log_past_workout: possible_duplicate names the sessions that share an exercise or the routine; repeat true allows it', async () => {
  const seedDay = () => twoRoutines({ ...stored(YESTERDAY, [benchRow([8, 80])], { routineId: 'cardio', routineName: 'Cardio' }), ...stored(`${YESTERDAY}_2`, [liftedRow(DIPS, 'Triceps', [10, 0])]) });
  const cases: Array<[Parameters<ReturnType<typeof fakeDb>['tools']['log_past_workout']>[0], string]> = [
    [benchPast(YESTERDAY, { weight: 60, reps: 5 }), YESTERDAY],
    [{ ...PAST, exercises: [{ exerciseId: DIPS, sets: [{ weight: 0, reps: 5 }] }] }, `${YESTERDAY}_2`],
    [{ ...PAST, routineId: 'cardio' }, YESTERDAY],
  ];
  for (const [input, sessionId] of cases) {
    const db = fakeDb(seedDay());
    const result = await db.tools.log_past_workout(input);
    refused(result, 'possible_duplicate', db);
    assert.deepEqual(result.content[0].text.match(/"2027-[^"]*"/g), [`"${sessionId}"`]);
    refused(await db.tools.log_past_workout({ ...input, repeat: false }), 'possible_duplicate', db);
    const before = everyLog(db);
    assert.equal(ok(await db.tools.log_past_workout({ ...input, repeat: true })).sessionId, `${YESTERDAY}_3`);
    const { [`workoutLogs/${YESTERDAY}_3`]: _added, ...others } = everyLog(db);
    assert.deepEqual(others, before);
  }
  // Another exercise with no routine is a different session.
  const db = fakeDb(seedDay());
  assert.equal(ok(await db.tools.log_past_workout(PAST)).sessionId, `${YESTERDAY}_3`);
});

test('log_past_workout: a retry of the same call writes nothing; two calls at once give one log', async () => {
  const db = fakeDb(twoRoutines());
  ok(await db.tools.log_past_workout(PAST));
  const after = snapshot(db);
  failed(await db.tools.log_past_workout(PAST), 'possible_duplicate');
  assert.equal(db.batches.length, 1);
  assert.equal(snapshot(db), after);

  const race = fakeDb(twoRoutines());
  const results = await Promise.all([race.tools.log_past_workout(PAST), race.tools.log_past_workout(PAST)]);
  assert.equal(results.filter(r => !r.isError).length, 1);
  assert.match(results.find(r => r.isError)!.content[0].text, /^conflict: /);
  assert.deepEqual(logIds(race), [LAST_WEEK, YESTERDAY]);
});

test('log_past_workout: an older workout with a worse set changes no PR and no last performance', async () => {
  const db = fakeDb(gymSeed());
  const out = ok(await db.tools.log_past_workout(benchPast('2027-01-05', { weight: 70, reps: 8 })));
  assert.deepEqual(out.exercises[0].personalRecord, { weight: 80, reps: 8 });
  assert.equal(out.exercises[0].newPersonalRecord, false);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), benchEntry());
  assert.equal(db.ops().length, 1, 'only the log is written');
});

test('log_past_workout: an older workout with a better set raises the PR only, dated on its day', async () => {
  const db = fakeDb(gymSeed());
  const out = ok(await db.tools.log_past_workout(benchPast('2027-01-05', { weight: 70, reps: 8 }, { weight: 90, reps: 3 })));
  assert.deepEqual(out.exercises[0].personalRecord, { weight: 90, reps: 3 });
  assert.equal(out.exercises[0].newPersonalRecord, true);
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    ...benchEntry(),
    personalRecord: { reps: 3, weight: 90, date: berlinMidnightMs('2027-01-05'), logId: '2027-01-05' },
  });
});

test('log_past_workout: the newest workout becomes the last performance', async () => {
  const db = fakeDb(gymSeed());
  ok(await db.tools.log_past_workout(benchPast(YESTERDAY, { weight: 70, reps: 8 })));
  assert.deepEqual(db.get(`performanceEntries/${BENCH}`), {
    ...benchEntry(),
    lastPerformedSets: [{ reps: 8, weight: 70 }],
    lastPerformedDate: berlinMidnightMs(YESTERDAY),
  });
});

test('log_past_workout: startTime is Berlin time, in winter and in summer; without it there is no startedAt', async () => {
  const startOf = async (date: string, startTime: string | undefined, now: () => Date = NOW) => {
    const db = fakeDb(twoRoutines(), { now });
    ok(await db.tools.log_past_workout({ ...PAST, date, startTime }));
    return db.get(`workoutLogs/${date}`)!;
  };
  assert.equal((await startOf(YESTERDAY, '18:05')).startedAt, Date.parse('2027-01-14T17:05:00Z'));
  assert.equal((await startOf('2026-10-20', '18:05')).startedAt, Date.parse('2026-10-20T16:05:00Z'));
  assert.equal((await startOf(TODAY, '09:00')).startedAt, NOW_MS);
  assert.equal('startedAt' in (await startOf(YESTERDAY, undefined)), false);
});

test('log_past_workout: a start in the future, or one the clock change skips, writes nothing', async () => {
  const db = fakeDb(twoRoutines());
  refused(await db.tools.log_past_workout({ ...PAST, date: TODAY, startTime: '09:01' }), 'bad_start_time', db);
  const spring = fakeDb(twoRoutines(), { now: () => new Date('2027-04-01T10:00:00Z') });
  refused(await spring.tools.log_past_workout({ ...PAST, date: '2027-03-28', startTime: '02:30' }), 'bad_start_time', spring);
  ok(await spring.tools.log_past_workout({ ...PAST, date: '2027-03-28', startTime: '03:00' }));
});

test('log_past_workout: a failed batch or a taken id writes neither the log nor the entries', async () => {
  const input = benchPast(YESTERDAY, { weight: 90, reps: 3 });
  const down = fakeDb(gymSeed(), { failCommit: true });
  const before = snapshot(down);
  const result = await down.tools.log_past_workout(input);
  failed(result, 'write_failed');
  assert.doesNotMatch(result.content[0].text, /secret|users\//);
  assert.match(result.content[0].text, /get_recent_logs/);
  assert.equal(snapshot(down), before);

  const other = { id: YESTERDAY, date: YESTERDAY, notes: 'saved by the app' };
  const taken = fakeDb(gymSeed(), { beforeCommit: store => void store.set(`${ROOT}workoutLogs/${YESTERDAY}`, other) });
  failed(await taken.tools.log_past_workout(input), 'conflict');
  assert.deepEqual(taken.get(`workoutLogs/${YESTERDAY}`), other);
  assert.deepEqual(taken.get(`performanceEntries/${BENCH}`), benchEntry());

  const unread = fakeDb(gymSeed(), { failRead: true });
  refused(await unread.tools.log_past_workout(input), 'write_failed', unread);
});

test('log_past_workout: parity, the same documents as start_workout, log_set and finish_workout store', async () => {
  const live = fakeDb(twoRoutines());
  ok(await live.tools.start_workout({ routineId: 'upper-a' }));
  ok(await live.tools.log_set({ exerciseId: BENCH, setNumber: 1, weight: 82.5, reps: 8 }));
  ok(await live.tools.log_set({ exerciseId: BENCH, setNumber: 2, weight: 82.5, reps: 6 }));
  ok(await live.tools.log_set({ exerciseId: DIPS, setNumber: 1, weight: 0, reps: 12 }));
  ok(await live.tools.finish_workout({ coachNotes: 'Done.', durationMin: 45 }));

  const past = fakeDb(twoRoutines());
  ok(await past.tools.log_past_workout({
    date: TODAY,
    routineId: 'upper-a',
    startTime: '09:00',
    durationMin: 45,
    coachNotes: ' Done. ',
    exercises: [
      { exerciseId: BENCH, sets: [{ weight: 82.5, reps: 8 }, { weight: 82.5, reps: 6 }] },
      { exerciseId: DIPS, sets: [{ weight: 0, reps: 12 }] },
    ],
  }));
  const { recordedAt, ...log } = past.get(`workoutLogs/${TODAY}`)!;
  assert.equal(recordedAt, TS);
  assert.deepEqual(log, live.get(`workoutLogs/${TODAY}`));
  for (const id of [BENCH, DIPS]) assert.deepEqual(past.get(`performanceEntries/${id}`), live.get(`performanceEntries/${id}`));
});

test('log_past_workout: an app save of that log keeps recordedAt, duration and coachNotes', async () => {
  const db = fakeDb(twoRoutines());
  ok(await db.tools.log_past_workout(PAST));
  const log = db.get(`workoutLogs/${YESTERDAY}`)!;
  // What the Training Log page loads and sends back (useTrainingLog): none of the MCP-only fields.
  const { doc, clearFields } = buildWorkoutLogDoc(YESTERDAY, {
    id: YESTERDAY, date: YESTERDAY, exercises: log.exercises, exerciseIds: log.exerciseIds, notes: 'edited', isDeload: false, deloadApplied: false,
  });
  const merged: Data = { ...log, ...doc };
  for (const field of clearFields) delete merged[field];
  assert.deepEqual(merged, { ...log, notes: 'edited' });
});
