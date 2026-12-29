import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageFromDateOfBirth } from '@/lib/age';
import { defaultExercises } from '@/lib/defaultExercises';
import { displayExerciseName } from '@/lib/exerciseDisplay';
import type { RawDoc } from './repo.server';
import type { ToolResult } from './results';
import { createReadTools, toolSchemas, type ReadToolsRepo } from './tools.read';

// Fake values only. The repo is a stub, so no test here reaches Firestore.
const NOW = () => new Date('2026-03-15T23:30:00Z');

// A seeded default whose Spanish name differs from the stored English one.
const seeded = defaultExercises.find(ex => displayExerciseName(ex, 'es') !== ex.name)!;
const seededEs = displayExerciseName(seeded, 'es');

type Seed = {
  routines?: RawDoc[];
  routine?: RawDoc | null;
  exercises?: RawDoc[];
  logs?: RawDoc[];
  /** Schedule documents, one per day; the id is the date. */
  schedule?: RawDoc[];
  scheduleTruncated?: boolean;
  /** Health documents, one per day; the id is the date. */
  health?: RawDoc[];
  healthTruncated?: boolean;
  /** Exercise documents by id, for getExercise. */
  library?: Record<string, Record<string, unknown>>;
  /** Performance entries by exercise id, for getPerformanceEntry. */
  entries?: Record<string, Record<string, unknown>>;
  /** Routine history rows by routine id. */
  history?: Record<string, RawDoc[]>;
  historyTruncated?: boolean;
  profile?: Record<string, unknown> | null;
  truncated?: boolean;
  fail?: boolean;
};

function fakeRepo(seed: Seed = {}, now: () => Date = NOW) {
  const calls: unknown[][] = [];
  const guard = () => {
    if (seed.fail) throw new Error('secret internal detail users/fake-owner');
  };
  const list = (rows: RawDoc[] | undefined) => ({ rows: rows ?? [], truncated: seed.truncated ?? false });
  const repo: ReadToolsRepo = {
    async listRoutines() { calls.push(['listRoutines']); guard(); return list(seed.routines); },
    async getRoutine(id) { calls.push(['getRoutine', id]); guard(); return seed.routine ?? null; },
    async listExercises(muscleGroup) { calls.push(['listExercises', muscleGroup]); guard(); return list(seed.exercises); },
    async getLogsSince(from, max) { calls.push(['getLogsSince', from, max]); guard(); return list(seed.logs); },
    async getLogsBetween(from, to, max) {
      calls.push(['getLogsBetween', from, to, max]);
      guard();
      return list((seed.logs ?? []).filter(doc => doc.id >= from && doc.id <= to));
    },
    async getScheduleBetween(from, to, max) {
      calls.push(['getScheduleBetween', from, to, max]);
      guard();
      return {
        rows: (seed.schedule ?? []).filter(doc => doc.id >= from && doc.id <= to),
        truncated: seed.scheduleTruncated ?? false,
      };
    },
    async getHealthBetween(from, to, max) {
      calls.push(['getHealthBetween', from, to, max]);
      guard();
      return {
        rows: (seed.health ?? []).filter(doc => doc.id >= from && doc.id <= to),
        truncated: seed.healthTruncated ?? false,
      };
    },
    async getProfile() { calls.push(['getProfile']); guard(); return seed.profile ?? null; },
    async getExercise(id) {
      calls.push(['getExercise', id]);
      guard();
      const data = seed.library?.[id];
      return data ? { id, data } : null;
    },
    async getPerformanceEntry(exerciseId) {
      calls.push(['getPerformanceEntry', exerciseId]);
      guard();
      return seed.entries?.[exerciseId] ?? null;
    },
    async listRoutineHistory(routineId) {
      calls.push(['listRoutineHistory', routineId]);
      guard();
      return { rows: seed.history?.[routineId] ?? [], truncated: seed.historyTruncated ?? false };
    },
  };
  return { repo, calls, tools: createReadTools(repo, now) };
}

const body = (result: ToolResult) => {
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const routineDoc: RawDoc = {
  id: 'push-day',
  data: {
    name: 'Push Day',
    description: 'Chest and triceps',
    order: 0,
    createdAt: { _seconds: 1 },
    exercises: [
      { id: seeded.id, name: seeded.name, muscleGroup: seeded.muscleGroup, setStructure: 'superset', dataAiHint: 'x' },
      { id: 'my-lift', name: 'My Lift', muscleGroup: 'Back' },
    ],
  },
};

const log = (date: string, exercises: Record<string, unknown>[], extra: Record<string, unknown> = {}): RawDoc => ({
  id: date,
  data: { id: date, date, exercises, exerciseIds: exercises.map(e => e.exerciseId), ...extra },
});

// ─── Input validation ────────────────────────────────────────────────

test('schemas: exactly the ten read tools, and none takes a uid', () => {
  assert.deepEqual(Object.keys(toolSchemas).sort(), [
    'get_current_workout', 'get_exercise_history', 'get_health', 'get_profile', 'get_recent_logs', 'get_routine', 'get_training_summary',
    'get_week_status', 'list_exercises', 'list_routines',
  ]);
  for (const [name, schema] of Object.entries(toolSchemas)) {
    for (const key of Object.keys(schema.shape)) {
      assert.doesNotMatch(key, /uid|user|owner/i, `${name} must not take ${key}`);
    }
  }
});

test('schemas: get_recent_logs days is an integer from 1 to 90, default 14', () => {
  const s = toolSchemas.get_recent_logs;
  assert.deepEqual(s.parse({}), { days: 14 });
  assert.deepEqual(s.parse({ days: 90 }), { days: 90 });
  for (const days of [0, 91, 1.5, -1, '7', null]) {
    assert.equal(s.safeParse({ days }).success, false, `days ${String(days)} should be refused`);
  }
});

test('schemas: get_exercise_history bounds and defaults', () => {
  const s = toolSchemas.get_exercise_history;
  assert.deepEqual(s.parse({ exerciseId: 'bench-press' }), { exerciseId: 'bench-press', days: 120, limit: 10 });
  assert.equal(s.safeParse({ exerciseId: 'x', days: 365, limit: 30 }).success, true);
  assert.equal(s.safeParse({ exerciseId: 'x', days: 366 }).success, false);
  assert.equal(s.safeParse({ exerciseId: 'x', days: 0 }).success, false);
  assert.equal(s.safeParse({ exerciseId: 'x', limit: 31 }).success, false);
  assert.equal(s.safeParse({ exerciseId: 'x', limit: 0 }).success, false);
  assert.equal(s.safeParse({}).success, false);
});

test('schemas: ids refuse empty, a slash and more than 200 chars', () => {
  for (const parse of [
    (id: unknown) => toolSchemas.get_routine.safeParse({ id }),
    (id: unknown) => toolSchemas.get_exercise_history.safeParse({ exerciseId: id }),
  ]) {
    assert.equal(parse('push-day').success, true);
    for (const bad of ['', 'a/b', 'x'.repeat(201), 7, undefined]) {
      assert.equal(parse(bad).success, false);
    }
  }
});

test('schemas: list_exercises takes only a stored muscle group key', () => {
  const s = toolSchemas.list_exercises;
  assert.deepEqual(s.parse({}), {});
  assert.deepEqual(s.parse({ muscleGroup: 'Chest' }), { muscleGroup: 'Chest' });
  assert.equal(s.safeParse({ muscleGroup: 'Pecho' }).success, false);
  assert.equal(s.safeParse({ muscleGroup: 'chest' }).success, false);
});

test('schemas: get_week_status takes an optional ISO week id only', () => {
  const s = toolSchemas.get_week_status;
  assert.deepEqual(s.parse({}), {});
  assert.deepEqual(s.parse({ week: '2026-W46' }), { week: '2026-W46' });
  for (const week of ['2026-46', '2026-W1', '2026-w46', '2026-W46-1', '', 46, null]) {
    assert.equal(s.safeParse({ week }).success, false, `week ${String(week)} should be refused`);
  }
});

// ─── Routines ────────────────────────────────────────────────────────

test('list_routines: compact shape, set structure defaults to normal', async () => {
  const { tools } = fakeRepo({ routines: [routineDoc], profile: { language: 'en' } });
  assert.deepEqual(body(await tools.list_routines({})), {
    returned: 1,
    truncated: false,
    routines: [
      {
        id: 'push-day',
        name: 'Push Day',
        description: 'Chest and triceps',
        order: 0,
        exercises: [
          // A superset with no partner.
          { id: seeded.id, name: seeded.name, muscleGroup: seeded.muscleGroup, setStructure: 'superset', groupIncomplete: true },
          { id: 'my-lift', name: 'My Lift', muscleGroup: 'Back', setStructure: 'normal' },
        ],
      },
    ],
  });
});

test('get_routine and list_routines: a group number per full superset or triset, groupIncomplete on a broken run', async () => {
  const e = (id: string, setStructure?: string) => ({ id, name: id, muscleGroup: 'Chest', ...(setStructure ? { setStructure } : {}) });
  const doc: RawDoc = {
    id: 'arms',
    data: {
      name: 'Arms',
      order: 0,
      exercises: [
        e('a', 'superset'), e('b', 'superset'), e('c', 'superset'), e('d', 'superset'),
        e('x'),
        e('e', 'triset'), e('f', 'triset'), e('g', 'triset'),
        e('y', 'dropSet'),
        e('h', 'superset'), e('i', 'superset'), e('j', 'superset'),
        e('k', 'triset'),
      ],
    },
  };
  const expected = [
    ['a', 1, undefined], ['b', 1, undefined], ['c', 2, undefined], ['d', 2, undefined],
    ['x', undefined, undefined],
    ['e', 3, undefined], ['f', 3, undefined], ['g', 3, undefined],
    ['y', undefined, undefined],
    // 3 supersets: the app links the first two; the whole run is flagged.
    ['h', 4, true], ['i', 4, true], ['j', undefined, true],
    ['k', undefined, true],
  ];
  const marks = (exercises: Array<Record<string, unknown>>) => exercises.map(ex => [ex.id, ex.group, ex.groupIncomplete]);

  const one = body(await fakeRepo({ routine: doc }).tools.get_routine({ id: 'arms' }));
  assert.deepEqual(marks(one.exercises), expected);
  // Absent, not null or false, when it does not apply.
  assert.equal('group' in one.exercises[4], false);
  assert.equal('groupIncomplete' in one.exercises[0], false);

  const all = body(await fakeRepo({ routines: [doc] }).tools.list_routines({}));
  assert.deepEqual(marks(all.routines[0].exercises), expected);
});

test('names: displayName only for an untouched seeded exercise on a Spanish profile', async () => {
  const es = body(await fakeRepo({ routines: [routineDoc], profile: { language: 'es' } }).tools.list_routines({}));
  assert.equal(es.routines[0].exercises[0].name, seeded.name);
  assert.equal(es.routines[0].exercises[0].displayName, seededEs);
  assert.equal('displayName' in es.routines[0].exercises[1], false);

  // No profile doc, or an unknown language, means English: stored names only.
  for (const profile of [null, { language: 'fr' }]) {
    const en = body(await fakeRepo({ routines: [routineDoc], profile }).tools.list_routines({}));
    assert.equal('displayName' in en.routines[0].exercises[0], false);
  }
});

test('names: a renamed seeded exercise keeps the user name', async () => {
  const renamed: RawDoc = { id: seeded.id, data: { name: 'My Rename', muscleGroup: seeded.muscleGroup } };
  const out = body(await fakeRepo({ exercises: [renamed], profile: { language: 'es' } }).tools.list_exercises({}));
  assert.equal(out.exercises[0].name, 'My Rename');
  assert.equal('displayName' in out.exercises[0], false);
});

test('list_routines: passes the truncated flag through', async () => {
  const out = body(await fakeRepo({ routines: [routineDoc], truncated: true }).tools.list_routines({}));
  assert.equal(out.truncated, true);
});

test('get_routine: one routine, or an error result when missing', async () => {
  const found = fakeRepo({ routine: routineDoc });
  const out = body(await found.tools.get_routine({ id: 'push-day' }));
  assert.equal(out.id, 'push-day');
  assert.equal(out.exercises.length, 2);
  assert.deepEqual(found.calls.find(c => c[0] === 'getRoutine'), ['getRoutine', 'push-day']);

  const missing = await fakeRepo().tools.get_routine({ id: 'nope' });
  assert.equal(missing.isError, true);
});

test('get_routine: rep range joined from the exercise library, old fields untouched', async () => {
  const { tools, calls } = fakeRepo({
    routine: {
      id: 'push-day',
      data: {
        name: 'Push Day',
        order: 0,
        exercises: [
          { id: 'bench', name: 'Bench', muscleGroup: 'Chest', setStructure: 'superset', progressiveOverload: '5-8 reps' },
          { id: 'plank', name: 'Plank', muscleGroup: 'Abs', progressiveOverload: '10-12 reps' },
          { id: 'dips', name: 'Dips', muscleGroup: 'Triceps', progressiveOverload: '6-10 reps' },
          { id: 'bench', name: 'Bench', muscleGroup: 'Chest' },
        ],
      },
    },
    library: {
      // The library wins over the routine's stored copy, even when the library has no numeric range.
      bench: { name: 'Bench', progressiveOverload: '8-12 reps' },
      plank: { name: 'Plank', progressiveOverload: 'As long as possible' },
      dips: { name: 'Dips' },
    },
  });
  const out = body(await tools.get_routine({ id: 'push-day' }));
  assert.deepEqual(out.exercises, [
    { id: 'bench', name: 'Bench', muscleGroup: 'Chest', setStructure: 'superset', groupIncomplete: true, progressiveOverload: '8-12 reps', repRange: { min: 8, max: 12 } },
    { id: 'plank', name: 'Plank', muscleGroup: 'Abs', setStructure: 'normal', progressiveOverload: 'As long as possible', repRange: null },
    { id: 'dips', name: 'Dips', muscleGroup: 'Triceps', setStructure: 'normal', repRange: null },
    { id: 'bench', name: 'Bench', muscleGroup: 'Chest', setStructure: 'normal', progressiveOverload: '8-12 reps', repRange: { min: 8, max: 12 } },
  ]);
  // One read per distinct exercise.
  assert.deepEqual(calls.filter(c => c[0] === 'getExercise').map(c => c[1]).sort(), ['bench', 'dips', 'plank']);
});

test('get_routine: an exercise missing from the library keeps the stored range and says so', async () => {
  const { tools, calls } = fakeRepo({
    routine: {
      id: 'push-day',
      data: {
        name: 'Push Day',
        exercises: [
          { id: 'gone', name: 'Gone', muscleGroup: 'Back', progressiveOverload: '10-15 reps' },
          { id: 'gone-bare', name: 'Gone Bare', muscleGroup: 'Back', progressiveOverload: '' },
          { id: 'bad/id', name: 'Bad Id', muscleGroup: 'Back' },
        ],
      },
    },
  });
  const out = body(await tools.get_routine({ id: 'push-day' }));
  assert.deepEqual(out.exercises, [
    { id: 'gone', name: 'Gone', muscleGroup: 'Back', setStructure: 'normal', progressiveOverload: '10-15 reps', repRange: { min: 10, max: 15 }, inLibrary: false },
    { id: 'gone-bare', name: 'Gone Bare', muscleGroup: 'Back', setStructure: 'normal', repRange: null, inLibrary: false },
    { id: 'bad/id', name: 'Bad Id', muscleGroup: 'Back', setStructure: 'normal', repRange: null, inLibrary: false },
  ]);
  // An id that is not one path segment is never read.
  assert.deepEqual(calls.filter(c => c[0] === 'getExercise').map(c => c[1]).sort(), ['gone', 'gone-bare']);
});

test('list_routines: no library join (the rep range is in get_routine only)', async () => {
  const { tools, calls } = fakeRepo({ routines: [routineDoc] });
  const out = body(await tools.list_routines({}));
  assert.equal('repRange' in out.routines[0].exercises[0], false);
  assert.equal(calls.some(c => c[0] === 'getExercise'), false);
});

// ─── Exercises ───────────────────────────────────────────────────────

test('list_exercises: passes the filter, sorts by stored name, drops heavy fields', async () => {
  const { tools, calls } = fakeRepo({
    exercises: [
      { id: 'b', data: { name: 'Bravo', muscleGroup: 'Chest', targetNotes: 'Upper', instructions: 'long', warmup: {} } },
      { id: 'a', data: { name: 'alpha', muscleGroup: 'Chest', progressiveOverload: '8-12', exerciseSetup: 'Seat 4' } },
    ],
  });
  const out = body(await tools.list_exercises({ muscleGroup: 'Chest' }));
  assert.deepEqual(calls.find(c => c[0] === 'listExercises'), ['listExercises', 'Chest']);
  assert.deepEqual(out, {
    returned: 2,
    truncated: false,
    exercises: [
      { id: 'a', name: 'alpha', muscleGroup: 'Chest', progressiveOverload: '8-12', exerciseSetup: 'Seat 4' },
      { id: 'b', name: 'Bravo', muscleGroup: 'Chest', targetNotes: 'Upper' },
    ],
  });
});

test('list_exercises and get_routine: warm-up template, load increment and dumbbell mode, only when stored', async () => {
  const machine = {
    name: 'Chest Press',
    muscleGroup: 'Chest',
    warmup: { template: 'MACHINE_COMPOUND', roundingIncrementKg: 2.5 },
    loadIncrementKg: 5,
    trackProgression: true,
  };
  const dumbbell = { name: 'DB Curl', muscleGroup: 'Biceps', loadIncrementKg: 1.25, dumbbellLoad: 'perHand' };
  // Values the app could not have written are not passed on.
  const odd = { name: 'Odd', muscleGroup: 'Abs', loadIncrementKg: '5', dumbbellLoad: 'each', warmup: 'NONE' };

  const listed = body(
    await fakeRepo({
      exercises: [
        { id: 'chest-press', data: machine },
        { id: 'db-curl', data: dumbbell },
        { id: 'odd', data: odd },
      ],
    }).tools.list_exercises({}),
  );
  assert.deepEqual(listed.exercises, [
    { id: 'chest-press', name: 'Chest Press', muscleGroup: 'Chest', warmupTemplate: 'MACHINE_COMPOUND', loadIncrementKg: 5 },
    { id: 'db-curl', name: 'DB Curl', muscleGroup: 'Biceps', loadIncrementKg: 1.25, dumbbellLoad: 'perHand' },
    { id: 'odd', name: 'Odd', muscleGroup: 'Abs' },
  ]);

  const routine = body(
    await fakeRepo({
      routine: {
        id: 'arms',
        data: {
          name: 'Arms',
          exercises: [
            { id: 'chest-press', name: 'Chest Press', muscleGroup: 'Chest' },
            { id: 'db-curl', name: 'DB Curl', muscleGroup: 'Biceps' },
            // Gone from the library: the routine copy holds none of these fields.
            { id: 'gone', name: 'Gone', muscleGroup: 'Back', loadIncrementKg: 5 },
          ],
        },
      },
      library: { 'chest-press': machine, 'db-curl': dumbbell },
    }).tools.get_routine({ id: 'arms' }),
  );
  assert.deepEqual(routine.exercises, [
    { id: 'chest-press', name: 'Chest Press', muscleGroup: 'Chest', setStructure: 'normal', repRange: null, warmupTemplate: 'MACHINE_COMPOUND', loadIncrementKg: 5 },
    { id: 'db-curl', name: 'DB Curl', muscleGroup: 'Biceps', setStructure: 'normal', repRange: null, loadIncrementKg: 1.25, dumbbellLoad: 'perHand' },
    { id: 'gone', name: 'Gone', muscleGroup: 'Back', setStructure: 'normal', repRange: null, inLibrary: false },
  ]);
});

// ─── Logs ────────────────────────────────────────────────────────────

const benchSets = [{ id: 's1', reps: 8, weight: 80 }, { id: 's2', reps: null, weight: null }];

test('get_recent_logs: UTC cutoff, bounded read, planned vs performed', async () => {
  const { tools, calls } = fakeRepo({
    logs: [
      log('2026-03-14', [
        { id: 'row-1', exerciseId: 'bench', name: 'Bench', muscleGroup: 'Chest', sets: benchSets, performed: false, notes: 'easy' },
        { id: 'row-2', exerciseId: 'row', name: 'Row', muscleGroup: 'Back', sets: [], setStructure: 'superset', setStructureOverride: 'dropSet' },
        { id: 'row-3', exerciseId: 'curl', name: 'Curl', muscleGroup: 'Biceps', sets: [], performed: true, setStructure: 'triset' },
      ], { routineId: 'push-day', routineName: 'Push Day', isDeload: true, notes: 'tired', deloadParams: {} }),
    ],
  });
  const out = body(await tools.get_recent_logs({ days: 14 }));
  assert.deepEqual(calls.find(c => c[0] === 'getLogsSince'), ['getLogsSince', '2026-03-01', 75]);
  assert.deepEqual(out, {
    days: 14,
    from: '2026-03-01',
    returned: 1,
    truncated: false,
    logs: [
      {
        date: '2026-03-14',
        sessionId: '2026-03-14',
        kind: 'strength',
        routineId: 'push-day',
        routineName: 'Push Day',
        isDeload: true,
        notes: 'tired',
        exercises: [
          { exerciseId: 'bench', name: 'Bench', muscleGroup: 'Chest', setStructure: 'normal', status: 'planned', sets: ['8x80'], notes: 'easy' },
          { exerciseId: 'row', name: 'Row', muscleGroup: 'Back', setStructure: 'dropSet', status: 'performed', sets: [] },
          { exerciseId: 'curl', name: 'Curl', muscleGroup: 'Biceps', setStructure: 'triset', status: 'performed', sets: [] },
        ],
      },
    ],
  });
});

test('get_recent_logs: a log with no exercises array still maps', async () => {
  const out = body(await fakeRepo({ logs: [{ id: '2026-03-10', data: { date: '2026-03-10' } }] }).tools.get_recent_logs({ days: 14 }));
  assert.deepEqual(out.logs, [{ date: '2026-03-10', sessionId: '2026-03-10', kind: 'other', isDeload: false, exercises: [] }]);
});

test('get_exercise_history: filters by exerciseId in code, newest first, capped by limit', async () => {
  const bench = (performed?: boolean) => ({ id: 'row', exerciseId: 'bench', name: 'Bench', muscleGroup: 'Chest', sets: benchSets, ...(performed === undefined ? {} : { performed }) });
  const other = { id: 'row', exerciseId: 'squat', name: 'Squat', muscleGroup: 'Legs', sets: [] };
  const { tools, calls } = fakeRepo({
    logs: [
      log('2026-03-14', [bench(false), other]),
      log('2026-03-10', [other]),
      log('2026-03-07', [bench()], { isDeload: true }),
      log('2026-03-01', [bench(true)]),
    ],
  });
  const out = body(await tools.get_exercise_history({ exerciseId: 'bench', days: 120, limit: 2 }));
  assert.deepEqual(calls.find(c => c[0] === 'getLogsSince'), ['getLogsSince', '2025-11-15', 605]);
  assert.deepEqual(out, {
    exerciseId: 'bench',
    name: 'Bench',
    days: 120,
    from: '2025-11-15',
    returned: 2,
    truncated: true,
    sessions: [
      { date: '2026-03-14', sessionId: '2026-03-14', isDeload: false, status: 'planned', sets: ['8x80'] },
      { date: '2026-03-07', sessionId: '2026-03-07', isDeload: true, status: 'performed', sets: ['8x80'] },
    ],
  });
});

test('get_exercise_history: no session in the window is an empty list, not an error', async () => {
  const out = body(await fakeRepo({ logs: [] }).tools.get_exercise_history({ exerciseId: 'bench', days: 120, limit: 10 }));
  assert.equal(out.returned, 0);
  assert.equal(out.name, null);
  assert.deepEqual(out.sessions, []);
});

test('every read tool that returns sets gives "<reps>x<kg>" strings: decimals, zero weight, a missing value', async () => {
  const sets = [
    { id: 'a', reps: 10, weight: 52.5 },
    { id: 'b', reps: 12, weight: 0 },
    { id: 'c', reps: null, weight: 50 },
    { id: 'd', reps: 12, weight: null },
    { id: 'e', reps: null, weight: null },
  ];
  const expected = ['10x52.5', '12x0', '?x50', '12x?'];
  const lift = { exerciseId: 'bench', name: 'Bench', muscleGroup: 'Chest', sets };
  const { tools } = fakeRepo({ logs: [log('2026-03-16', [lift], { sessionOpen: true }), log('2026-03-09', [lift])] });

  const results = [
    await tools.get_recent_logs({ days: 14 }),
    await tools.get_exercise_history({ exerciseId: 'bench', days: 120, limit: 10 }),
    await tools.get_current_workout({}),
    await tools.get_week_status({ week: '2026-W12' }),
  ];
  // No indentation: a result is the shortest JSON of its value.
  for (const result of results) assert.equal(result.content[0].text, JSON.stringify(body(result)));

  const [recent, history, current, week] = results.map(body);
  assert.deepEqual(recent.logs[0].exercises[0].sets, expected);
  assert.deepEqual(history.sessions[0].sets, expected);
  assert.deepEqual(current.session.exercises[0].sets, expected);
  assert.deepEqual(current.session.exercises[0].lastSession.sets, expected);
  assert.deepEqual(week.days[0].session.exercises[0].sets, expected);
});

// ─── Week status ─────────────────────────────────────────────────────

const ms = (iso: string) => new Date(iso).getTime();
const version = (routineId: string, iso: string, changeType: string, exerciseIds: string[]): RawDoc => ({
  id: `${routineId}_${ms(iso)}`,
  data: {
    routineId,
    changeType,
    createdAtMs: ms(iso),
    snapshot: { name: 'x', description: '', exercises: exerciseIds.map(id => ({ id, name: `Name ${id}`, muscleGroup: 'Chest' })) },
  },
});
const routine = (id: string, name: string, exerciseIds: string[]): RawDoc => ({
  id,
  data: { name, order: 0, exercises: exerciseIds.map(exId => ({ id: exId, name: `Name ${exId}`, muscleGroup: 'Chest' })) },
});
const lifted = (exerciseId: string, performed?: boolean) => ({
  id: `row-${exerciseId}`, exerciseId, name: `Name ${exerciseId}`, muscleGroup: 'Chest', sets: benchSets,
  ...(performed === undefined ? {} : { performed }),
});
// Friday 2026-11-13, 10:00 in Berlin.
const FRIDAY = () => new Date('2026-11-13T09:00:00Z');

test('get_week_status: the default week follows the Berlin date, not UTC', async () => {
  // Sunday 23:30 Berlin.
  const sunday = fakeRepo({}, () => new Date('2026-03-15T22:30:00Z'));
  const a = body(await sunday.tools.get_week_status({}));
  assert.deepEqual([a.week, a.monday, a.sunday, a.today], ['2026-W11', '2026-03-09', '2026-03-15', '2026-03-15']);
  assert.deepEqual(sunday.calls.find(c => c[0] === 'getLogsBetween'), ['getLogsBetween', '2026-03-09', '2026-03-15', 35]);

  // Monday 00:30 Berlin, still Sunday in UTC.
  const b = body(await fakeRepo().tools.get_week_status({}));
  assert.deepEqual([b.week, b.monday, b.sunday, b.today], ['2026-W12', '2026-03-16', '2026-03-22', '2026-03-16']);
  assert.equal(b.timeZone, 'Europe/Berlin');

  // The last Sunday of October at 23:30 CET: a fixed summer offset would say Monday.
  const c = body(await fakeRepo({}, () => new Date('2026-10-25T22:30:00Z')).tools.get_week_status({}));
  assert.deepEqual([c.week, c.today], ['2026-W43', '2026-10-25']);
  const d = body(await fakeRepo({}, () => new Date('2026-10-25T23:30:00Z')).tools.get_week_status({}));
  assert.deepEqual([d.week, d.today], ['2026-W44', '2026-10-26']);
});

test('get_week_status: an explicit week, and an error result for a week that does not exist', async () => {
  const { tools, calls } = fakeRepo({ logs: [log('2026-11-01', [lifted('a')]), log('2026-11-02', [lifted('a')]), log('2026-11-09', [lifted('a')])] }, FRIDAY);
  const out = body(await tools.get_week_status({ week: '2026-W45' }));
  assert.deepEqual([out.week, out.monday, out.sunday, out.today], ['2026-W45', '2026-11-02', '2026-11-08', '2026-11-13']);
  assert.equal(out.days.length, 7);
  assert.deepEqual(out.days.filter((d: { session: unknown }) => d.session).map((d: { date: string }) => d.date), ['2026-11-02']);

  const before = calls.length;
  for (const week of ['2025-W53', '2026-W54', '2026-W00']) {
    const bad = await tools.get_week_status({ week });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /2026-W46/);
  }
  assert.equal(calls.length, before, 'a bad week must not read anything');
});

test('get_week_status: performed, planned, skipped and extra exercises; sets only when performed', async () => {
  const { tools } = fakeRepo({
    routines: [routine('push-day', 'Push Day', ['a', 'b', 'c']), routine('legs', 'Legs', ['x'])],
    logs: [
      log('2026-11-09', [lifted('a', true), lifted('b', false), lifted('z')], { routineId: 'push-day', routineName: 'Push Day', notes: 'ok' }),
    ],
    profile: { daysPerWeekTarget: 4 },
  }, FRIDAY);
  const out = body(await tools.get_week_status({}));
  const first = {
    sessionId: '2026-11-09',
    kind: 'strength',
    routineId: 'push-day',
    routineName: 'Push Day',
    isDeload: false,
    status: 'performed',
    routineBasis: 'current',
    notes: 'ok',
    exercises: [
      { exerciseId: 'a', name: 'Name a', status: 'performed', sets: ['8x80'] },
      { exerciseId: 'b', name: 'Name b', status: 'planned' },
      { exerciseId: 'z', name: 'Name z', status: 'performed', sets: ['8x80'], inRoutine: false },
      { exerciseId: 'c', name: 'Name c', status: 'skipped' },
    ],
  };
  assert.deepEqual(out.days[0], { date: '2026-11-09', session: first, sessions: [first], scheduled: null });
  assert.deepEqual(
    out.days.slice(1),
    ['10', '11', '12', '13', '14', '15'].map(d => ({ date: `2026-11-${d}`, session: null, sessions: [], scheduled: null })),
  );
  assert.equal(out.daysPerWeekTarget, 4);
  assert.equal(out.sessionsDone, 1);
  assert.equal(out.sessionsRemaining, 3);
  assert.deepEqual(out.routinesNotDone, [{ id: 'legs', name: 'Legs' }]);
  assert.equal(out.truncated, false);
});

test('get_week_status: an all-planned session is not done; a deload session is', async () => {
  const { tools } = fakeRepo({
    routines: [routine('push-day', 'Push Day', ['a']), routine('legs', 'Legs', ['x'])],
    logs: [
      log('2026-11-10', [lifted('a', false)], { routineId: 'push-day', routineName: 'Push Day' }),
      log('2026-11-11', [lifted('x')], { routineId: 'legs', routineName: 'Legs', isDeload: true }),
      log('2026-11-12', [lifted('q', true)]),
      log('2026-11-13', [], { notes: 'rest' }),
    ],
  }, FRIDAY);
  const out = body(await tools.get_week_status({}));
  const session = (date: string) => out.days.find((d: { date: string }) => d.date === date).session;

  assert.equal(session('2026-11-10').status, 'planned');
  assert.equal('sets' in session('2026-11-10').exercises[0], false);
  assert.equal(session('2026-11-11').status, 'performed');
  assert.equal(session('2026-11-11').isDeload, true);
  // A log with no routine: no basis, nothing skipped, nothing marked as outside a routine.
  assert.deepEqual(session('2026-11-12'), {
    sessionId: '2026-11-12',
    kind: 'strength',
    isDeload: false,
    status: 'performed',
    exercises: [{ exerciseId: 'q', name: 'Name q', status: 'performed', sets: ['8x80'] }],
  });
  assert.deepEqual(session('2026-11-13'), { sessionId: '2026-11-13', kind: 'other', isDeload: false, status: 'planned', notes: 'rest', exercises: [] });

  assert.equal(out.sessionsDone, 2);
  // No target in the profile: no remaining count, never a guess.
  assert.equal(out.daysPerWeekTarget, null);
  assert.equal(out.sessionsRemaining, null);
  assert.deepEqual(out.routinesNotDone, [{ id: 'push-day', name: 'Push Day' }]);
});

test('get_week_status: sessionsRemaining never goes below zero', async () => {
  const { tools } = fakeRepo({
    logs: [log('2026-11-09', [lifted('a')]), log('2026-11-10', [lifted('a')]), log('2026-11-11', [lifted('a')])],
    profile: { daysPerWeekTarget: 2 },
  }, FRIDAY);
  const out = body(await tools.get_week_status({}));
  assert.equal(out.sessionsDone, 3);
  assert.equal(out.sessionsRemaining, 0);
});

test('get_week_status: the routine version of the day comes from history', async () => {
  const basisOf = async (seed: Seed) => {
    const out = body(await fakeRepo({
      routines: [routine('push-day', 'Push Day', ['now'])],
      logs: [log('2026-11-10', [lifted('a')], { routineId: 'push-day' })],
      ...seed,
    }, FRIDAY).tools.get_week_status({}));
    const s = out.days[1].session;
    return [s.routineBasis, s.exercises.filter((e: { status: string }) => e.status === 'skipped').map((e: { exerciseId: string }) => e.exerciseId)];
  };

  // history: the newest version on or before the day. 22:30Z on the 10th is 23:30 in Berlin, the
  // same day; 23:30Z is already the 11th in Berlin and must not count.
  assert.deepEqual(await basisOf({ history: { 'push-day': [
    version('push-day', '2026-11-10T23:30:00Z', 'updated', ['late']),
    version('push-day', '2026-11-01T10:00:00Z', 'created', ['old']),
    version('push-day', '2026-11-10T22:30:00Z', 'updated', ['same-day']),
  ] } }), ['history', ['same-day']]);

  // baseline: every version is newer than the day, and the oldest one is the pre-history state.
  assert.deepEqual(await basisOf({ history: { 'push-day': [
    version('push-day', '2026-11-12T10:00:01Z', 'updated', ['after']),
    version('push-day', '2026-11-12T10:00:00Z', 'baseline', ['before']),
  ] } }), ['baseline', ['before']]);

  // current: no history, so the routine document is the version.
  assert.deepEqual(await basisOf({}), ['current', ['now']]);

  // unknown: the routine was created after the day, the history is cut off, or nothing is left.
  assert.deepEqual(await basisOf({ history: { 'push-day': [version('push-day', '2026-11-12T10:00:00Z', 'created', ['x'])] } }), ['unknown', []]);
  assert.deepEqual(await basisOf({ historyTruncated: true, history: { 'push-day': [version('push-day', '2026-11-01T10:00:00Z', 'created', ['x'])] } }), ['unknown', []]);
  assert.deepEqual(await basisOf({ routines: [] }), ['unknown', []]);
});

test('get_week_status: a deleted routine still has its last version; an unlisted one is read by id', async () => {
  const deleted = body(await fakeRepo({
    logs: [log('2026-11-10', [lifted('a')], { routineId: 'old-day', routineName: 'Old Day' })],
    history: { 'old-day': [
      version('old-day', '2026-11-01T10:00:00Z', 'created', ['a', 'b']),
      version('old-day', '2026-11-12T10:00:00Z', 'deleted', ['a', 'b']),
    ] },
  }, FRIDAY).tools.get_week_status({}));
  assert.equal(deleted.days[1].session.routineBasis, 'history');
  assert.deepEqual(deleted.days[1].session.exercises.map((e: { exerciseId: string; status: string }) => [e.exerciseId, e.status]), [['a', 'performed'], ['b', 'skipped']]);
  assert.deepEqual(deleted.routinesNotDone, []);

  // list_routines leaves out a routine with no `order`; the tool then reads it by id.
  const unlisted = fakeRepo({
    routine: routine('push-day', 'Push Day', ['a', 'c']),
    logs: [log('2026-11-10', [lifted('a')], { routineId: 'push-day' })],
  }, FRIDAY);
  const out = body(await unlisted.tools.get_week_status({}));
  assert.deepEqual(unlisted.calls.find(c => c[0] === 'getRoutine'), ['getRoutine', 'push-day']);
  assert.equal(out.days[1].session.routineBasis, 'current');
  assert.equal(out.days[1].session.exercises[1].status, 'skipped');
});

test('get_week_status: displayName for a seeded exercise on a Spanish profile, skipped ones included', async () => {
  const out = body(await fakeRepo({
    routines: [{ id: 'push-day', data: { name: 'Push Day', order: 0, exercises: [{ id: seeded.id, name: seeded.name, muscleGroup: seeded.muscleGroup }] } }],
    logs: [log('2026-11-10', [], { routineId: 'push-day' })],
    profile: { language: 'es' },
  }, FRIDAY).tools.get_week_status({}));
  assert.deepEqual(out.days[1].session.exercises, [
    { exerciseId: seeded.id, name: seeded.name, displayName: seededEs, status: 'skipped' },
  ]);
});

// ─── Schedule in the week status ─────────────────────────────────────

const scheduleDay = (date: string, items: unknown): RawDoc => ({ id: date, data: { date, items, updatedAt: { _seconds: 1 } } });

test('get_week_status: with no schedule every day has scheduled null, and the week is read once', async () => {
  const { tools, calls } = fakeRepo({ logs: [log('2026-11-10', [lifted('a')])] }, FRIDAY);
  const out = body(await tools.get_week_status({}));
  assert.equal(out.days.length, 7);
  for (const day of out.days) {
    assert.deepEqual(Object.keys(day).sort(), ['date', 'scheduled', 'session', 'sessions']);
    assert.equal(day.scheduled, null);
  }
  assert.deepEqual(calls.filter(c => c[0] === 'getScheduleBetween'), [['getScheduleBetween', '2026-11-09', '2026-11-15', 7]]);
  // The schedule adds no top-level field.
  assert.deepEqual(Object.keys(out).sort(), [
    'cardioSessions', 'days', 'daysPerWeekTarget', 'daysTrained', 'monday', 'routinesNotDone', 'sessionsDone',
    'sessionsRemaining', 'strengthSessions', 'sunday', 'timeZone', 'today', 'truncated', 'week',
  ]);
});

test('get_week_status: scheduled holds the items of the day; empty or unreadable items read as null', async () => {
  const { tools } = fakeRepo({
    routines: [routine('push-day', 'Push Day', ['a'])],
    logs: [log('2026-11-10', [lifted('a')], { routineId: 'push-day', routineName: 'Push Day' })],
    schedule: [
      // A day with a session: both are returned, and the stored name is not refreshed.
      scheduleDay('2026-11-10', [{ kind: 'routine', routineId: 'push-day', routineName: 'Old Name', extra: 'x' }]),
      scheduleDay('2026-11-11', [{ kind: 'rest' }]),
      scheduleDay('2026-11-12', []),
      scheduleDay('2026-11-13', [{ kind: 'gym' }, { kind: 'activity' }, 'rest']),
      scheduleDay('2026-11-14', [
        { kind: 'routine', routineId: 'gone-day', routineName: 'Gone Day' },
        { kind: 'activity', activity: 'boxing' },
        { kind: 'nonsense' },
      ]),
      // Outside the week: never returned.
      scheduleDay('2026-11-16', [{ kind: 'rest' }]),
    ],
  }, FRIDAY);
  const out = body(await tools.get_week_status({}));
  const scheduled = Object.fromEntries(out.days.map((d: { date: string; scheduled: unknown }) => [d.date, d.scheduled]));
  assert.deepEqual(scheduled, {
    '2026-11-09': null,
    '2026-11-10': [{ kind: 'routine', routineId: 'push-day', routineName: 'Old Name' }],
    '2026-11-11': [{ kind: 'rest' }],
    '2026-11-12': null,
    '2026-11-13': null,
    '2026-11-14': [
      { kind: 'routine', routineId: 'gone-day', routineName: 'Gone Day' },
      { kind: 'activity', activity: 'boxing' },
    ],
    '2026-11-15': null,
  });
  // The schedule changes nothing else: one session, done, on the 10th.
  assert.equal(out.days[1].session.status, 'performed');
  assert.equal(out.days[2].session, null);
  assert.equal(out.sessionsDone, 1);
  assert.deepEqual(out.routinesNotDone, []);
  assert.equal(out.truncated, false);
});

test('get_week_status: an explicit week reads the schedule of that week; a cut-off schedule read sets truncated', async () => {
  const { tools, calls } = fakeRepo({
    schedule: [scheduleDay('2026-11-04', [{ kind: 'activity', activity: 'boxing' }]), scheduleDay('2026-11-11', [{ kind: 'rest' }])],
    scheduleTruncated: true,
  }, FRIDAY);
  const out = body(await tools.get_week_status({ week: '2026-W45' }));
  assert.deepEqual(calls.find(c => c[0] === 'getScheduleBetween'), ['getScheduleBetween', '2026-11-02', '2026-11-08', 7]);
  assert.deepEqual(
    out.days.filter((d: { scheduled: unknown }) => d.scheduled).map((d: { date: string; scheduled: unknown }) => [d.date, d.scheduled]),
    [['2026-11-04', [{ kind: 'activity', activity: 'boxing' }]]],
  );
  assert.equal(out.truncated, true);
});

// ─── Profile ─────────────────────────────────────────────────────────

test('get_profile: coach fields and language only, never identity fields', async () => {
  const { tools } = fakeRepo({
    profile: {
      goal: 'Strength',
      daysPerWeekTarget: 4,
      constraints: ['left knee'],
      trainingAge: 'Intermediate',
      sessionTimeTargetMin: 60,
      language: 'es',
      dateOfBirth: '1990-01-01',
      email: 'someone@example.test',
      name: 'Someone',
      heightCm: 180,
      weightKg: 80,
      gender: 'Man',
      seedVersion: 2,
      deletedDefaultIds: ['x'],
    },
  });
  const out = body(await tools.get_profile({}));
  assert.deepEqual(Object.keys(out).sort(), [
    'age', 'constraints', 'daysPerWeekTarget', 'goal', 'language', 'sessionTimeTargetMin', 'trainingAge',
  ]);
  assert.equal(out.language, 'es');
  assert.equal(out.age, ageFromDateOfBirth('1990-01-01'));
  assert.doesNotMatch(JSON.stringify(out), /example\.test|1990-01-01|Someone/);
});

test('get_profile: no profile doc gives the default language only', async () => {
  assert.deepEqual(body(await fakeRepo().tools.get_profile({})), { language: 'en' });
});

// ─── Failures ────────────────────────────────────────────────────────

test('a repo failure is a generic error result with no internal detail', async () => {
  const { tools } = fakeRepo({ fail: true });
  const results = [
    await tools.list_routines({}),
    await tools.get_routine({ id: 'push-day' }),
    await tools.list_exercises({}),
    await tools.get_recent_logs({ days: 14 }),
    await tools.get_exercise_history({ exerciseId: 'bench', days: 120, limit: 10 }),
    await tools.get_profile({}),
    await tools.get_week_status({}),
  ];
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
  }
});

// ─── Workout session ─────────────────────────────────────────────────
// NOW is 2026-03-16 00:30 in Berlin: today is the 16th, yesterday the 15th.

test('get_recent_logs: coachNotes when stored; sessionOpen true only while the session is open', async () => {
  const set = [{ id: 's', reps: 8, weight: 80 }];
  const { tools } = fakeRepo({
    logs: [
      log('2026-03-16', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: true }),
      log('2026-03-14', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: false, coachNotes: 'Add 2.5 kg next time.', duration: 62, startedAt: 5 }),
      log('2026-03-12', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }]),
    ],
  });
  const out = body(await tools.get_recent_logs({ days: 14 }));
  // duration (whole minutes) only when stored; startedAt is never returned.
  assert.equal(out.logs[1].duration, 62);
  assert.equal('duration' in out.logs[0], false);
  assert.equal('duration' in out.logs[2], false);
  assert.equal(out.logs.some((l: object) => 'startedAt' in l), false);
  assert.equal(out.logs[0].sessionOpen, true);
  assert.equal('coachNotes' in out.logs[0], false);
  assert.equal(out.logs[1].coachNotes, 'Add 2.5 kg next time.');
  assert.equal('sessionOpen' in out.logs[1], false);
  assert.equal('sessionOpen' in out.logs[2], false);
  assert.equal('coachNotes' in out.logs[2], false);
});

test('get_week_status: sessionOpen true only while the session is open, and no coachNotes', async () => {
  const set = [{ id: 's', reps: 8, weight: 80 }];
  const { tools } = fakeRepo({
    logs: [
      log('2026-03-16', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: true }),
      log('2026-03-17', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: false, coachNotes: 'x' }),
    ],
  });
  const out = body(await tools.get_week_status({}));
  assert.equal(out.days[0].session.sessionOpen, true);
  assert.equal('sessionOpen' in out.days[1].session, false);
  assert.equal('coachNotes' in out.days[0].session, false);
  assert.equal('coachNotes' in out.days[1].session, false);
});

test('schemas: get_current_workout takes no input', () => {
  assert.deepEqual(toolSchemas.get_current_workout.parse({}), {});
});

test('get_current_workout: no open session of today or yesterday is session null, not an error', async () => {
  const set = [{ id: 's', reps: 8, weight: 80 }];
  const { tools, calls } = fakeRepo({
    logs: [
      log('2026-03-16', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }]),
      log('2026-03-15', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: false }),
      log('2026-03-14', [{ exerciseId: 'my-lift', name: 'My Lift', sets: set }], { sessionOpen: true }),
    ],
  });
  assert.deepEqual(body(await tools.get_current_workout({})), { today: '2026-03-16', timeZone: 'Europe/Berlin', session: null });
  // One bounded read of two days, and nothing else.
  assert.deepEqual(calls, [['getLogsBetween', '2026-03-15', '2026-03-16', 10]]);
});

const openSession = (date: string) =>
  log(
    date,
    [
      {
        exerciseId: seeded.id,
        name: seeded.name,
        muscleGroup: seeded.muscleGroup,
        setStructure: 'superset',
        performed: true,
        sets: [{ id: 'a', reps: 8, weight: 82.5 }, { id: 'b', reps: 6, weight: 82.5 }],
      },
      {
        exerciseId: 'my-lift',
        name: 'My Lift',
        muscleGroup: 'Back',
        setStructure: 'normal',
        setStructureOverride: 'superset',
        exerciseSetup: 'old setup',
        progressiveOverload: '10-12 reps',
        performed: false,
        sets: [{ id: 'c', reps: 10, weight: 50 }],
      },
      { exerciseId: 'gone', name: 'Gone Lift', muscleGroup: 'Legs', progressiveOverload: '5-8 reps', performed: false, sets: [] },
    ],
    // NOW is 23:30:00 UTC: the session started 44 minutes and 30 seconds ago.
    { routineId: 'push-day', routineName: 'Push Day', sessionOpen: true, notes: 'tired', startedAt: Date.parse('2026-03-15T22:45:30Z') },
  );

const history = [
  // A deload and a planned copy are not a last session.
  log('2026-03-13', [{ exerciseId: 'my-lift', name: 'My Lift', sets: [{ id: 'x', reps: 10, weight: 20 }] }], { isDeload: true }),
  log('2026-03-11', [{ exerciseId: 'my-lift', name: 'My Lift', performed: false, sets: [{ id: 'x', reps: 10, weight: 50 }] }]),
  log('2026-03-09', [
    { exerciseId: 'my-lift', name: 'My Lift', sets: [{ id: 'x', reps: 10, weight: 50 }, { id: 'y', reps: 9, weight: 50 }] },
    { exerciseId: seeded.id, name: seeded.name, sets: [{ id: 'z', reps: 8, weight: 80 }] },
  ]),
];

const sessionLibrary = {
  [seeded.id]: { name: seeded.name, muscleGroup: seeded.muscleGroup, progressiveOverload: '6-8 reps', exerciseSetup: 'Flat', loadIncrementKg: 2.5 },
  'my-lift': { name: 'My Lift', muscleGroup: 'Back', progressiveOverload: '8-10 reps', warmup: { template: 'MACHINE_COMPOUND' }, dumbbellLoad: 'perHand' },
};

test('get_current_workout: the open log with done sets, the next exercise and each target', async () => {
  const { tools, calls } = fakeRepo({
    logs: [openSession('2026-03-16'), ...history],
    library: sessionLibrary,
    entries: { [seeded.id]: { personalRecord: { reps: 5, weight: 90, date: 1, logId: '2025-06-01' } } },
    profile: { language: 'es' },
  });
  const out = body(await tools.get_current_workout({}));
  assert.equal(out.today, '2026-03-16');
  const session = out.session;
  assert.equal(session.date, '2026-03-16');
  assert.equal(session.routineId, 'push-day');
  assert.equal(session.routineName, 'Push Day');
  assert.equal(session.sessionOpen, true);
  assert.equal(session.notes, 'tired');
  // The first exercise that is still planned.
  assert.equal(session.next, 'my-lift');
  // Whole minutes since the start, rounded down.
  assert.equal(session.elapsedMin, 44);

  const [first, second, third] = session.exercises;
  assert.deepEqual(first, {
    exerciseId: seeded.id,
    name: seeded.name,
    displayName: seededEs,
    muscleGroup: seeded.muscleGroup,
    setStructure: 'superset',
    group: 1,
    status: 'performed',
    sets: ['8x82.5', '6x82.5'],
    exerciseSetup: 'Flat',
    progressiveOverload: '6-8 reps',
    repRange: { min: 6, max: 8 },
    loadIncrementKg: 2.5,
    lastSession: { date: '2026-03-09', sets: ['8x80'] },
    // The stored PR, better than every set of the logs, with no date and no logId.
    personalRecord: { weight: 90, reps: 5 },
    nextTarget: { source: 'engine', reason: 'confirm_top', weight: 80, reps: [8], basedOn: { date: '2026-03-09', isDeload: false } },
  });
  // A planned exercise has no sets of its own: the stored ones are a copy. The override is the structure.
  assert.deepEqual(second, {
    exerciseId: 'my-lift',
    name: 'My Lift',
    muscleGroup: 'Back',
    setStructure: 'superset',
    group: 1,
    status: 'planned',
    progressiveOverload: '8-10 reps',
    repRange: { min: 8, max: 10 },
    warmupTemplate: 'MACHINE_COMPOUND',
    dumbbellLoad: 'perHand',
    lastSession: { date: '2026-03-09', sets: ['10x50', '9x50'] },
    personalRecord: null,
    nextTarget: { source: 'engine', reason: 'add_rep', weight: 50, reps: [10, 10], basedOn: { date: '2026-03-09', isDeload: false } },
  });
  // Gone from the library: the log's copy of the range, and no last session.
  assert.deepEqual(third, {
    exerciseId: 'gone',
    name: 'Gone Lift',
    muscleGroup: 'Legs',
    setStructure: 'normal',
    status: 'planned',
    progressiveOverload: '5-8 reps',
    repRange: { min: 5, max: 8 },
    inLibrary: false,
    lastSession: null,
    personalRecord: null,
    nextTarget: { source: 'engine', reason: 'no_session', weight: null, reps: null, basedOn: null },
  });

  assert.deepEqual(calls[0], ['getLogsBetween', '2026-03-15', '2026-03-16', 10]);
  // The history read is bounded: 180 days back from the session day.
  assert.deepEqual(calls.find(c => c[0] === 'getLogsSince'), ['getLogsSince', '2025-09-17', 910]);
});

test('get_current_workout: personalRecord is the stored PR, or null when there is none or it is not valid', async () => {
  const pr = (personalRecord: unknown) => ({ 'my-lift': { lastPerformedDate: 1, personalRecord } });
  const cases: Array<[string, Record<string, Record<string, unknown>>, unknown]> = [
    ['a stored PR, without its date and logId', pr({ reps: 5, weight: 60, date: 1, logId: '2025-06-01' }), { weight: 60, reps: 5 }],
    ['weight 0 is a bodyweight PR', pr({ reps: 12, weight: 0, date: 1, logId: '2025-06-01' }), { weight: 0, reps: 12 }],
    ['no entry', {}, null],
    ['an entry without the field', { 'my-lift': { lastPerformedDate: 1 } }, null],
    ['null', pr(null), null],
    ['not an object', pr('60x5'), null],
    ['weight is a string', pr({ reps: 5, weight: '60' }), null],
    ['weight is NaN', pr({ reps: 5, weight: NaN }), null],
    ['reps is infinite', pr({ reps: Infinity, weight: 60 }), null],
    ['no reps', pr({ weight: 60 }), null],
  ];
  for (const [label, entries, expected] of cases) {
    const { tools } = fakeRepo({ logs: [openSession('2026-03-16'), ...history], library: sessionLibrary, entries });
    const [, second] = body(await tools.get_current_workout({})).session.exercises;
    assert.deepEqual(second.personalRecord, expected, label);
  }
});

test('get_current_workout: one performance entry read per distinct safe exercise id', async () => {
  const lift = (exerciseId: string) => ({ exerciseId, name: 'My Lift', muscleGroup: 'Back', performed: false, sets: [] });
  const { tools, calls } = fakeRepo({
    logs: [log('2026-03-16', [lift('my-lift'), lift('other'), lift('my-lift'), lift('bad/id')], { sessionOpen: true })],
    entries: { 'my-lift': { personalRecord: { reps: 5, weight: 60 } } },
  });
  const { exercises } = body(await tools.get_current_workout({})).session;
  assert.deepEqual(calls.filter(c => c[0] === 'getPerformanceEntry'), [['getPerformanceEntry', 'my-lift'], ['getPerformanceEntry', 'other']]);
  // Every row has the key, the repeated one and the one with a bad id included.
  assert.deepEqual(exercises.map((ex: { personalRecord: unknown }) => ex.personalRecord), [{ weight: 60, reps: 5 }, null, { weight: 60, reps: 5 }, null]);
});

test('get_current_workout: a session started yesterday is still the current one; next is null when nothing is planned', async () => {
  const session = openSession('2026-03-15');
  const exercises = (session.data.exercises as Record<string, unknown>[]).map(ex => ({ ...ex, performed: true }));
  const { tools } = fakeRepo({ logs: [{ id: session.id, data: { ...session.data, exercises } }], library: sessionLibrary });
  const out = body(await tools.get_current_workout({}));
  assert.equal(out.today, '2026-03-16');
  assert.equal(out.session.date, '2026-03-15');
  assert.equal(out.session.next, null);
  assert.equal(out.session.exercises.every((ex: { status: string }) => ex.status === 'performed'), true);
});

test('get_current_workout: with an open log on both days, today wins', async () => {
  const { tools } = fakeRepo({ logs: [openSession('2026-03-15'), openSession('2026-03-16')], library: sessionLibrary });
  assert.equal(body(await tools.get_current_workout({})).session.date, '2026-03-16');
});

test('get_current_workout: a repo failure is a generic error result', async () => {
  const result = await fakeRepo({ fail: true }).tools.get_current_workout({});
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /secret|users\//);
});

test('get_current_workout: elapsedMin is null when the log has no readable start or the start is in the future', async () => {
  for (const startedAt of [undefined, 'soon', Date.parse('2026-03-15T23:40:00Z')]) {
    const session = openSession('2026-03-16');
    const { tools } = fakeRepo({ logs: [{ id: session.id, data: { ...session.data, startedAt } }], library: sessionLibrary });
    assert.equal(body(await tools.get_current_workout({})).session.elapsedMin, null);
  }
});

// ─── get_health ──────────────────────────────────────────────────────

const healthDay = (date: string, data: Record<string, unknown> = {}): RawDoc => ({ id: date, data: { date, ...data } });

test('schemas: get_health takes optional real YYYY-MM-DD dates only', () => {
  const s = toolSchemas.get_health;
  assert.deepEqual(s.parse({}), {});
  assert.deepEqual(s.parse({ from: '2026-11-01', to: '2026-11-15' }), { from: '2026-11-01', to: '2026-11-15' });
  for (const value of ['2026-1-5', '2026-02-30', '15.11.2026', '2026-11-15T00:00', '', 20261115, null]) {
    assert.equal(s.safeParse({ from: value }).success, false, `from ${String(value)} should be refused`);
    assert.equal(s.safeParse({ to: value }).success, false, `to ${String(value)} should be refused`);
  }
});

test('get_health: the default is the last 30 Berlin days, not UTC ones', async () => {
  // NOW is 2026-03-15T23:30Z, already 2026-03-16 in Berlin.
  const { tools, calls } = fakeRepo();
  const out = body(await tools.get_health({}));
  assert.deepEqual(calls, [['getHealthBetween', '2026-02-15', '2026-03-16', 30]]);
  assert.equal(out.from, '2026-02-15');
  assert.equal(out.to, '2026-03-16');
  assert.equal(out.today, '2026-03-16');
  assert.equal(out.timeZone, 'Europe/Berlin');
  assert.deepEqual(out.days, []);
  assert.equal(out.returned, 0);
  assert.equal(out.truncated, false);
});

test('get_health: only from reads up to today; only to reads the 30 days ending on to; both read that range', async () => {
  const onlyFrom = fakeRepo();
  body(await onlyFrom.tools.get_health({ from: '2026-03-01' }));
  assert.deepEqual(onlyFrom.calls, [['getHealthBetween', '2026-03-01', '2026-03-16', 16]]);

  const onlyTo = fakeRepo();
  body(await onlyTo.tools.get_health({ to: '2026-01-31' }));
  assert.deepEqual(onlyTo.calls, [['getHealthBetween', '2026-01-02', '2026-01-31', 30]]);

  const both = fakeRepo();
  body(await both.tools.get_health({ from: '2026-03-10', to: '2026-03-10' }));
  assert.deepEqual(both.calls, [['getHealthBetween', '2026-03-10', '2026-03-10', 1]]);
});

test('get_health: from after to, and a span over 366 days, are error results that read nothing', async () => {
  const reversed = fakeRepo();
  const r1 = await reversed.tools.get_health({ from: '2026-03-10', to: '2026-03-09' });
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /2026-03-10 is after to 2026-03-09/);
  assert.deepEqual(reversed.calls, []);

  const future = fakeRepo();
  const r2 = await future.tools.get_health({ from: '2026-04-01' });
  assert.equal(r2.isError, true);
  assert.deepEqual(future.calls, []);

  const tooLong = fakeRepo();
  const r3 = await tooLong.tools.get_health({ from: '2025-01-01', to: '2026-01-02' });
  assert.equal(r3.isError, true);
  assert.match(r3.content[0].text, /367 days; the most is 366/);
  assert.deepEqual(tooLong.calls, []);

  // Exactly 366 days passes (2024 is a leap year).
  const max = fakeRepo();
  body(await max.tools.get_health({ from: '2024-01-01', to: '2024-12-31' }));
  assert.deepEqual(max.calls, [['getHealthBetween', '2024-01-01', '2024-12-31', 366]]);
});

test('get_health: only days with data, oldest first, missing and non-numeric fields left out, no updatedAt', async () => {
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-03-14', { steps: 9000, sleepMin: 431, weightKg: 81.95, updatedAt: { _seconds: 1 } }),
      healthDay('2026-03-02', {
        steps: 12000, activeKcal: 512.5, restingHr: 54, hrvMs: 48.2, respRate: 14.1, sleepMin: 402,
        bodyFatPct: 18.4, updatedAt: { _seconds: 1 },
      }),
      healthDay('2026-03-08', { steps: 'many', restingHr: null, hrvMs: Number.NaN, respRate: 15 }),
      healthDay('2026-01-01', { steps: 1 }),
    ],
  });
  const out = body(await tools.get_health({}));
  assert.equal(out.returned, 3);
  assert.deepEqual(out.days, [
    { date: '2026-03-02', steps: 12000, activeKcal: 512.5, restingHr: 54, hrvMs: 48.2, respRate: 14.1, sleepMin: 402, bodyFatPct: 18.4 },
    { date: '2026-03-08', respRate: 15 },
    { date: '2026-03-14', steps: 9000, sleepMin: 431, weightKg: 81.95 },
  ]);
});

test('get_health: returns the sleep stage minutes and exerciseMin; non-numeric values are left out', async () => {
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-03-10', {
        sleepMin: 410, sleepCoreMin: 280, sleepDeepMin: 60, sleepRemMin: 70, sleepAwakeMin: 12, exerciseMin: 30,
      }),
      healthDay('2026-03-11', { sleepCoreMin: '280', sleepDeepMin: null, exerciseMin: 0 }),
    ],
  });
  const out = body(await tools.get_health({}));
  assert.deepEqual(out.days, [
    { date: '2026-03-10', sleepMin: 410, sleepCoreMin: 280, sleepDeepMin: 60, sleepRemMin: 70, sleepAwakeMin: 12, exerciseMin: 30 },
    { date: '2026-03-11', exerciseMin: 0 },
  ]);
});

test('get_health: weighInAt is Berlin local time with its offset, winter and summer', async () => {
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-01-10', { weightKg: 82.1, weighInAt: Date.parse('2026-01-10T06:42:10Z') }),
      healthDay('2026-02-20', { weightKg: 81.8, weighInAt: Date.parse('2026-02-19T23:30:00Z') }),
    ],
  }, () => new Date('2026-07-20T10:00:00Z'));
  const winter = body(await tools.get_health({ from: '2026-01-01', to: '2026-02-28' }));
  assert.deepEqual(winter.days.map((d: { weighInAt: string }) => d.weighInAt), [
    '2026-01-10T07:42:10+01:00',
    '2026-02-20T00:30:00+01:00',
  ]);

  const summer = fakeRepo({ health: [healthDay('2026-07-20', { weighInAt: Date.parse('2026-07-20T05:05:05Z') })] });
  const out = body(await summer.tools.get_health({ from: '2026-07-01', to: '2026-07-31' }));
  assert.deepEqual(out.days, [{ date: '2026-07-20', weighInAt: '2026-07-20T07:05:05+02:00' }]);
});

test('get_health: passes the truncated flag through; a repo failure is a generic error result', async () => {
  const cut = fakeRepo({ health: [healthDay('2026-03-16', { steps: 10 })], healthTruncated: true });
  assert.equal(body(await cut.tools.get_health({})).truncated, true);

  const failing = fakeRepo({ fail: true });
  const result = await failing.tools.get_health({});
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, /secret|fake-owner|users\//);
});

test('get_health: vo2max is a number; sleepStartAt, sleepEndAt and vo2maxAt are Berlin ISO, winter and summer', async () => {
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-01-10', {
        sleepStartAt: Date.parse('2026-01-09T22:15:00Z'),
        sleepEndAt: Date.parse('2026-01-10T05:40:30Z'),
        vo2max: 44.8,
        vo2maxAt: Date.parse('2026-01-10T09:21:33Z'),
      }),
      healthDay('2026-07-20', {
        sleepStartAt: Date.parse('2026-07-19T21:00:00Z'),
        sleepEndAt: Date.parse('2026-07-20T04:30:00Z'),
        vo2max: 45.1,
        vo2maxAt: Date.parse('2026-07-20T16:00:00Z'),
      }),
    ],
  }, () => new Date('2026-07-21T10:00:00Z'));
  const out = body(await tools.get_health({ from: '2026-01-01', to: '2026-07-21' }));
  assert.deepEqual(out.days, [
    {
      date: '2026-01-10',
      vo2max: 44.8,
      sleepStartAt: '2026-01-09T23:15:00+01:00',
      sleepEndAt: '2026-01-10T06:40:30+01:00',
      vo2maxAt: '2026-01-10T10:21:33+01:00',
    },
    {
      date: '2026-07-20',
      vo2max: 45.1,
      sleepStartAt: '2026-07-19T23:00:00+02:00',
      sleepEndAt: '2026-07-20T06:30:00+02:00',
      vo2maxAt: '2026-07-20T18:00:00+02:00',
    },
  ]);
});

test('get_health: a missing or non-numeric new field is left out', async () => {
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-03-10', { steps: 10, vo2max: 'n/a', sleepStartAt: null, vo2maxAt: Number.NaN }),
      healthDay('2026-03-11', { sleepEndAt: Date.parse('2026-03-11T05:00:00Z') }),
    ],
  });
  const out = body(await tools.get_health({ from: '2026-03-10', to: '2026-03-11' }));
  assert.deepEqual(out.days, [
    { date: '2026-03-10', steps: 10 },
    { date: '2026-03-11', sleepEndAt: '2026-03-11T06:00:00+01:00' },
  ]);
});

// A made-up workout, as the importer stores it.
const storedWorkout = (startIso: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'walking', indoor: true, startAt: Date.parse(startIso), endAt: Date.parse(startIso) + 600_000, durationSec: 600,
  distanceM: 800, activeKcal: 40, totalKcal: 52, avgHr: 105, maxHr: 126, hrBands: { '114': 100, '115': 200 },
  zones: [{ max: 100, sec: 240 }, { min: 100, max: 110, sec: 180 }, { min: 110, max: 120, sec: 120 }, { min: 120, max: 130, sec: 60 }, { min: 130, sec: 0 }],
  ...over,
});

test('get_health: workouts come with Berlin ISO times and hrBandsPct; a malformed one is left out', async () => {
  const good = storedWorkout('2026-03-10T09:00:00Z');
  const { hrBands: _bands, ...noBands } = storedWorkout('2026-03-13T09:00:00Z');
  const { tools } = fakeRepo({
    health: [
      healthDay('2026-03-10', { steps: 10, workouts: [good, storedWorkout('2026-03-10T12:00:00Z', { durationSec: '600' }), null] }),
      healthDay('2026-03-11', { steps: 20, workouts: 'none' }),
      healthDay('2026-03-12', { steps: 30 }),
      healthDay('2026-03-13', { workouts: [noBands] }),
    ],
  });
  const out = body(await tools.get_health({ from: '2026-03-10', to: '2026-03-13' }));
  const shown = { ...good, startAt: '2026-03-10T10:00:00+01:00', endAt: '2026-03-10T10:10:00+01:00', hrBandsPct: 50 };
  assert.deepEqual(out.days.slice(0, 3), [
    { date: '2026-03-10', steps: 10, workouts: [shown] },
    { date: '2026-03-11', steps: 20 },
    { date: '2026-03-12', steps: 30 },
  ]);
  assert.equal(out.days[3].workouts[0].hrBandsPct, 0);
  assert.equal('hrBands' in out.days[3].workouts[0], false);
  assert.equal('hrBandsOmitted' in out, false);
});

test('get_health: a range of 31 days keeps hrBands; 32 days leaves them out and says so', async () => {
  const seed = { health: [healthDay('2026-03-10', { workouts: [storedWorkout('2026-03-10T09:00:00Z')] })] };
  const short = body(await fakeRepo(seed).tools.get_health({ from: '2026-02-14', to: '2026-03-16' }));
  assert.deepEqual(short.days[0].workouts[0].hrBands, { '114': 100, '115': 200 });
  assert.equal('hrBandsOmitted' in short, false);

  const long = body(await fakeRepo(seed).tools.get_health({ from: '2026-02-13', to: '2026-03-16' }));
  const [workout] = long.days[0].workouts;
  assert.equal(long.hrBandsOmitted, true);
  assert.equal('hrBands' in workout, false);
  assert.deepEqual([workout.hrBandsPct, workout.avgHr, workout.zones.length], [50, 105, 5]);
});

test('get_current_workout: with only deload sessions, lastSession is the newest one with isDeload true', async () => {
  const { tools } = fakeRepo({ logs: [openSession('2026-03-16'), history[0], history[1]], library: sessionLibrary });
  const [, second] = body(await tools.get_current_workout({})).session.exercises;
  assert.deepEqual(second.lastSession, { date: '2026-03-13', sets: ['10x20'], isDeload: true });
});

test('get_current_workout: nextTarget stays the same while the sets of the session are logged', async () => {
  const targetsWith = async (sets: Array<{ reps: number; weight: number }>) => {
    const session = openSession('2026-03-16');
    const exercises = (session.data.exercises as Record<string, unknown>[]).map(ex => ({ ...ex, performed: sets.length > 0, sets }));
    const { tools } = fakeRepo({ logs: [{ id: session.id, data: { ...session.data, exercises } }, ...history], library: sessionLibrary });
    return body(await tools.get_current_workout({})).session.exercises.map((ex: { nextTarget: unknown }) => ex.nextTarget);
  };
  const before = await targetsWith([]);
  assert.deepEqual(await targetsWith([{ reps: 10, weight: 50 }]), before);
  assert.deepEqual(await targetsWith([{ reps: 10, weight: 50 }, { reps: 10, weight: 50 }]), before);
});

// ─── get_training_summary ────────────────────────────────────────────

const workRow = (exerciseId: string, reps: number[], weight = 50, over: Record<string, unknown> = {}) => ({
  exerciseId, name: 'My Lift', muscleGroup: 'Back', performed: true, sets: reps.map((r, i) => ({ id: `s${i}`, reps: r, weight })), ...over,
});
const libraryDoc = (id: string, data: Record<string, unknown> = {}): RawDoc => ({ id, data: { name: 'My Lift', muscleGroup: 'Back', progressiveOverload: '8-10 reps', ...data } });
const inRoutine = (id: string, ...exercises: Array<[string, string]>): RawDoc => ({
  id, data: { name: id, order: 0, exercises: exercises.map(([exId, muscleGroup]) => ({ id: exId, name: 'Routine copy', muscleGroup })) },
});

test('schemas: get_training_summary weeks is an integer from 1 to 26, default 6', () => {
  const s = toolSchemas.get_training_summary;
  assert.deepEqual(s.parse({}), { weeks: 6 });
  assert.deepEqual(s.parse({ weeks: 26 }), { weeks: 26 });
  for (const weeks of [0, 27, 1.5, '6', null]) assert.equal(s.safeParse({ weeks }).success, false, String(weeks));
});

test('get_training_summary: each routine exercise once, Cardio and Other out, with target, stall and last valid session', async () => {
  const { tools, calls } = fakeRepo({
    routines: [
      inRoutine('a', ['my-lift', 'Back'], ['bike', 'Cardio'], ['stretch', 'Other']),
      inRoutine('b', [seeded.id, seeded.muscleGroup], ['my-lift', 'Back'], ['gone', 'Legs']),
    ],
    exercises: [
      libraryDoc('my-lift', { progressionSince: '2026-02-01' }),
      libraryDoc('bike', { muscleGroup: 'Cardio' }),
      libraryDoc('unused'),
      libraryDoc(seeded.id, { name: seeded.name, muscleGroup: seeded.muscleGroup }),
    ],
    logs: [
      log('2026-03-17', [workRow('my-lift', [10, 10], 99)]),
      log('2026-03-10', [workRow('my-lift', [9, 8])], { isDeload: true }),
      log('2026-03-03', [workRow('my-lift', [9, 8])]),
      log('2026-01-20', [workRow('my-lift', [10, 10])]),
    ],
    profile: { language: 'es' },
  });
  const out = body(await tools.get_training_summary({ weeks: 2 }));
  assert.equal(out.today, '2026-03-16');
  const none = { source: 'engine', reason: 'no_session', weight: null, reps: null, basedOn: null };
  assert.deepEqual(out.exercises, [
    {
      exerciseId: 'my-lift',
      name: 'My Lift',
      muscleGroup: 'Back',
      progressionSince: '2026-02-01',
      stalledSessions: 0,
      stalled: false,
      nextTarget: { source: 'engine', reason: 'add_rep', weight: 50, reps: [9, 9], basedOn: { date: '2026-03-03', isDeload: false } },
      lastValidSession: { date: '2026-03-03', weight: 50, reps: [9, 8] },
    },
    { exerciseId: seeded.id, name: seeded.name, displayName: seededEs, muscleGroup: seeded.muscleGroup, stalledSessions: 0, stalled: false, nextTarget: none, lastValidSession: null },
    { exerciseId: 'gone', name: 'Routine copy', muscleGroup: 'Legs', inLibrary: false, stalledSessions: 0, stalled: false, nextTarget: { ...none, reason: 'no_range' }, lastValidSession: null },
  ]);
  // The log of tomorrow is not read; the weeks are the asked ones, the deload signal sees the whole window.
  assert.deepEqual(out.weeks.map((w: { week: string }) => w.week), ['2026-W11', '2026-W12']);
  assert.equal(out.deload.weeksSinceDeload, 0);
  // Four reads, the logs bounded to one document per day.
  assert.deepEqual(calls.map(c => c[0]).sort(), ['getLogsBetween', 'getProfile', 'listExercises', 'listRoutines']);
  assert.deepEqual(calls.find(c => c[0] === 'getLogsBetween'), ['getLogsBetween', '2025-09-17', '2026-03-16', 910]);
});

test('get_training_summary: on a Sunday the oldest of 26 weeks still starts on its Monday', async () => {
  const { tools, calls } = fakeRepo({ logs: [log('2025-09-15', [workRow('my-lift', [10])])] }, () => new Date('2026-03-15T11:00:00Z'));
  const out = body(await tools.get_training_summary({ weeks: 26 }));
  assert.deepEqual(calls.find(c => c[0] === 'getLogsBetween'), ['getLogsBetween', '2025-09-15', '2026-03-15', 910]);
  assert.deepEqual(out.weeks[0], { week: '2025-W38', sessions: 1, deloadSessions: 0, daysTrained: 1, strengthSessions: 1, cardioSessions: 0, hardSets: { Back: 1 } });
});

test('get_training_summary: a stalled exercise counts for the deload only when its last valid session is at most 42 days old', async () => {
  const ids = ['lift-a', 'lift-b', 'lift-c'];
  const reasons = async (dates: string[]) => {
    const { tools } = fakeRepo({
      routines: [inRoutine('a', ...ids.map((id): [string, string] => [id, 'Back']))],
      exercises: ids.map(id => libraryDoc(id)),
      // The current week has a deload, so only the stalled exercises can give a reason.
      logs: [log('2026-03-16', [workRow('other', [10])], { isDeload: true }), ...dates.map(date => log(date, ids.map(id => workRow(id, [9, 9]))))],
    });
    const out = body(await tools.get_training_summary({ weeks: 6 }));
    assert.equal(out.exercises.every((ex: { stalled: boolean }) => ex.stalled), true);
    return out.deload;
  };
  // 42 days before 2026-03-16 is 2026-02-02.
  assert.deepEqual(await reasons(['2026-02-02', '2026-01-30', '2026-01-28', '2026-01-26']), { suggested: true, reasons: ['stalled_exercises'], weeksSinceDeload: 0 });
  assert.deepEqual(await reasons(['2026-02-01', '2026-01-30', '2026-01-28', '2026-01-26']), { suggested: false, reasons: [], weeksSinceDeload: 0 });
});

test('get_training_summary: 25 exercises and 26 weeks stay under 30,000 characters, and a repo failure is a generic error', async t => {
  const groups = ['Chest', 'Back', 'Legs', 'Shoulders', 'Biceps', 'Triceps', 'Abs'];
  const ids = Array.from({ length: 25 }, (_, i) => `incline-dumbbell-bench-press-neutral-grip-${i}`);
  const groupOf = (i: number) => groups[i % groups.length];
  const name = 'Incline Dumbbell Bench Press Neutral Grip Long';
  const { tools } = fakeRepo({
    routines: [inRoutine('a', ...ids.map((id, i): [string, string] => [id, groupOf(i)]))],
    exercises: ids.map((id, i) => libraryDoc(id, { name, muscleGroup: groupOf(i), progressionSince: '2025-09-20', coachTarget: LONG_COACH_TARGET })),
    logs: Array.from({ length: 180 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 2, 16 - i)).toISOString().slice(0, 10);
      return log(date, ids.map((id, n) => ({ ...workRow(id, [12, 11, 11, 10, 10], 102.5), muscleGroup: groupOf(n) })), { isDeload: i % 40 === 39 });
    }),
  });
  const result = await tools.get_training_summary({ weeks: 26 });
  const out = body(result);
  assert.equal(out.exercises.length, 25);
  assert.equal(out.weeks.length, 26);
  t.diagnostic(`get_training_summary size: ${result.content[0].text.length} characters`);
  assert.ok(result.content[0].text.length < 30_000, String(result.content[0].text.length));

  const failed = await fakeRepo({ fail: true }).tools.get_training_summary({ weeks: 6 });
  assert.equal(failed.isError, true);
  assert.doesNotMatch(failed.content[0].text, /secret|users\//);
});

/** The longest reason set_coach_target takes, on 5 sets of different weights. */
const LONG_COACH_TARGET = {
  sets: [105, 102.5, 100, 97.5, 95].map(weight => ({ weight, reps: 12 })), reason: 'x'.repeat(200), basedOnDate: '2026-03-16', setAtMs: 1,
};
