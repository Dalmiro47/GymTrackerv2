import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exerciseSessions, planProgress, readCoachTarget, type ProgressInput, type TargetSession } from './nextTarget';

// Made-up sessions, one per day from 2027-01-01, oldest first.
const DELOAD = 'deload';
type Shape = [reps: number[], weight: number, deload?: typeof DELOAD];
const day = (i: number) => `2027-01-${String(i + 1).padStart(2, '0')}`;
const sessionsOf = (...shapes: Shape[]): TargetSession[] =>
  shapes.map(([reps, weight, deload], i) => ({ date: day(i), isDeload: deload === DELOAD, sets: reps.map(r => ({ reps: r, weight })) }));
const progress = (range: [number, number] | null, shapes: Shape[], over: Partial<ProgressInput> = {}) =>
  planProgress({ sessions: sessionsOf(...shapes), range: range && { min: range[0], max: range[1] }, ...over });

type Golden = {
  name: string;
  range: [number, number];
  shapes: Shape[];
  over?: Partial<ProgressInput>;
  target: Record<string, unknown>;
  stalledSessions?: number;
  stalled?: boolean;
};

const add = (reps: number[], weight: number) => ({ reason: 'add_rep', weight, reps });
const golden: Golden[] = [
  { name: '8-12: 10/9x60, 11/9x60 -> 11/10x60', range: [8, 12], shapes: [[[10, 9], 60], [[11, 9], 60]], target: add([11, 10], 60) },
  {
    name: '8-12: 12/12x30 twice, no step -> increase from 30, weight null',
    range: [8, 12], shapes: [[[12, 12], 30], [[12, 12], 30]],
    target: { reason: 'increase', weight: null, reps: [8, 8], increaseFrom: 30 },
  },
  {
    name: '8-12: 12/12x30 twice, step 2.5 -> 8/8x32.5',
    range: [8, 12], shapes: [[[12, 12], 30], [[12, 12], 30]], over: { loadIncrementKg: 2.5 },
    target: { reason: 'increase', weight: 32.5, reps: [8, 8], increaseFrom: 30 },
  },
  { name: '8-12: 8/8x80 after 12/12x75 -> 9/8x80', range: [8, 12], shapes: [[[12, 12], 75], [[8, 8], 80]], target: add([9, 8], 80) },
  { name: '12-15: 13/13x40, 14/13x40 -> 14/14x40', range: [12, 15], shapes: [[[13, 13], 40], [[14, 13], 40]], target: add([14, 14], 40) },
  { name: '12-15: 14/14x55, 15/14x55 -> 15/15x55', range: [12, 15], shapes: [[[14, 14], 55], [[15, 14], 55]], target: add([15, 15], 55) },
  {
    name: '12-15: 15/14x15, 15/15x15 -> repeat 15/15x15, confirm_top',
    range: [12, 15], shapes: [[[15, 14], 15], [[15, 15], 15]], target: { reason: 'confirm_top', weight: 15, reps: [15, 15] },
  },
  { name: '8-12: 11/11x50, 12x50 -> 12/11x50, missing_sets', range: [8, 12], shapes: [[[11, 11], 50], [[12], 50]], target: { reason: 'missing_sets', weight: 50, reps: [12, 11] } },
  { name: '10-15: 11/11x75, 12x75 -> 12/11x75, missing_sets', range: [10, 15], shapes: [[[11, 11], 75], [[12], 75]], target: { reason: 'missing_sets', weight: 75, reps: [12, 11] } },
  {
    name: '5-7: 7/7x105, 5/5x105, 5/5x105 -> 6/5x105, stalledSessions 2',
    range: [5, 7], shapes: [[[7, 7], 105], [[5, 5], 105], [[5, 5], 105]], target: add([6, 5], 105), stalledSessions: 2, stalled: false,
  },
  {
    name: '6-10: 8/7x10 four times -> 8/8x10, stalledSessions 3, stalled',
    range: [6, 10], shapes: [[[8, 7], 10], [[8, 7], 10], [[8, 7], 10], [[8, 7], 10]], target: add([8, 8], 10), stalledSessions: 3, stalled: true,
  },
  { name: '12-15, one set: 11x80 -> 12x80', range: [12, 15], shapes: [[[11], 80]], target: add([12], 80) },
  {
    name: '8-12: 9/8x80, then a deload 8/8x70 -> 9/9x80, based on the first session',
    range: [8, 12], shapes: [[[9, 8], 80], [[8, 8], 70, DELOAD]], target: { ...add([9, 9], 80), basedOn: { date: day(0), isDeload: false } },
  },
  {
    name: '8-12: only a deload 10/10x50 -> 11/10x50, basedOn deload',
    range: [8, 12], shapes: [[[10, 10], 50, DELOAD]], target: { ...add([11, 10], 50), basedOn: { date: day(0), isDeload: true } },
  },
  {
    name: '6-10: 8/7x10, 8/7x10, 8x10, 8/7x10, 8/7x10 -> stalledSessions 3',
    range: [6, 10], shapes: [[[8, 7], 10], [[8, 7], 10], [[8], 10], [[8, 7], 10], [[8, 7], 10]], target: add([8, 8], 10), stalledSessions: 3, stalled: true,
  },
  {
    name: '8-12: 10/10/10x40, 10/10, 10/10, 11/10, 11/11, 12/11 -> stalledSessions 0',
    range: [8, 12], shapes: [[[10, 10, 10], 40], [[10, 10], 40], [[10, 10], 40], [[11, 10], 40], [[11, 11], 40], [[12, 11], 40]],
    target: add([12, 12], 40), stalledSessions: 0, stalled: false,
  },
];

for (const { name, range, shapes, over, target, stalledSessions, stalled } of golden) {
  test(`golden: ${name}`, () => {
    const out = progress(range, shapes, over);
    const last = shapes.length - 1;
    assert.deepEqual(out.nextTarget, { source: 'engine', basedOn: { date: day(last), isDeload: false }, ...target });
    if (stalledSessions !== undefined) assert.equal(out.stalledSessions, stalledSessions);
    if (stalled !== undefined) assert.equal(out.stalled, stalled);
  });
}

const targetOf = (...args: Parameters<typeof progress>) => {
  const { reason, weight, reps } = progress(...args).nextTarget as Record<string, unknown>;
  return { reason, weight, reps };
};

test('nextTarget: no numeric range is no_range, no session is no_session; both have no weight, no reps and no base', () => {
  const none = { source: 'engine', weight: null, reps: null, basedOn: null };
  assert.deepEqual(progress(null, [[[10, 10], 40]]).nextTarget, { ...none, reason: 'no_range' });
  const empty = progress([8, 12], []);
  assert.deepEqual(empty.nextTarget, { ...none, reason: 'no_session' });
  assert.deepEqual([empty.stalledSessions, empty.stalled, empty.lastValidSession], [0, false, null]);
});

test('nextTarget: sets at different weights repeat as they were, one weight per set', () => {
  const sessions: TargetSession[] = [{ date: day(0), isDeload: false, sets: [{ reps: 12, weight: 40 }, { reps: 12, weight: 35 }] }];
  const { nextTarget } = planProgress({ sessions, range: { min: 8, max: 12 } });
  assert.deepEqual(nextTarget, { source: 'engine', reason: 'mixed_weights', weight: [40, 35], reps: [12, 12], basedOn: { date: day(0), isDeload: false } });
});

test('nextTarget: each missing set gets the last logged reps minus 1, never under the range', () => {
  assert.deepEqual(targetOf([8, 12], [[[11, 11, 11], 50], [[12], 50]]), { reason: 'missing_sets', weight: 50, reps: [12, 11, 11] });
  assert.deepEqual(targetOf([8, 12], [[[8, 8], 80], [[8], 80]]), { reason: 'missing_sets', weight: 80, reps: [8, 8] });
});

test('nextTarget: a session with missing sets is never a top session, so the next one only confirms', () => {
  assert.deepEqual(targetOf([8, 12], [[[12, 12], 30], [[12], 30], [[12], 30]], { loadIncrementKg: 2.5 }), { reason: 'confirm_top', weight: 30, reps: [12] });
});

test('nextTarget: an increase needs the same weight and at least as many sets in the session before', () => {
  const step = { loadIncrementKg: 2.5 };
  assert.equal(targetOf([8, 12], [[[12, 12], 32.5], [[12, 12], 30]], step).reason, 'confirm_top');
  assert.equal(targetOf([8, 12], [[[12, 12], 30], [[12, 12, 12], 30]], step).reason, 'confirm_top');
  assert.equal(targetOf([8, 12], [[[14, 12], 30], [[13, 12], 30]], step).reason, 'increase');
});

test('nextTarget: an increase lands on the nearest 0.5 kg, halves up; bodyweight never gets a weight', () => {
  const twice = (weight: number): Shape[] => [[[12, 12], weight], [[12, 12], weight]];
  assert.equal(targetOf([8, 12], twice(30), { loadIncrementKg: 1.25 }).weight, 31.5);
  assert.equal(targetOf([8, 12], twice(30), { loadIncrementKg: 0.25 }).weight, 30.5);
  assert.deepEqual(progress([8, 12], twice(0), { loadIncrementKg: 2.5 }).nextTarget, {
    source: 'engine', reason: 'increase', weight: null, reps: [8, 8], increaseFrom: 0, basedOn: { date: day(1), isDeload: false },
  });
});

test('nextTarget: progressionSince hides every session before it, also a deload', () => {
  const shapes: Shape[] = [[[12, 12], 30], [[12, 12], 30]];
  assert.equal(targetOf([8, 12], shapes, { progressionSince: day(1) }).reason, 'confirm_top');
  assert.equal(targetOf([8, 12], shapes, { progressionSince: day(2) }).reason, 'no_session');
  assert.equal(targetOf([8, 12], [[[10, 10], 50, DELOAD]], { progressionSince: day(1) }).reason, 'no_session');
});

test('stalled: a weight change restarts the count, and a better session does too', () => {
  const flat: Shape[] = [[[9, 9], 40], [[9, 9], 40], [[9, 9], 40], [[9, 9], 40]];
  assert.equal(progress([8, 12], flat).stalledSessions, 3);
  assert.equal(progress([8, 12], [...flat, [[9, 9], 42.5]]).stalledSessions, 0);
  assert.equal(progress([8, 12], [...flat, [[10, 9], 40]]).stalledSessions, 0);
  assert.equal(progress([8, 12], [...flat, [[10, 9], 40], [[9, 9], 40]]).stalledSessions, 1);
});

test('stalled: a top session, a short one, a deload and mixed weights do not count', () => {
  assert.equal(progress([8, 12], [[[12, 12], 30], [[12, 12], 30], [[12, 12], 30], [[12, 12], 30]]).stalledSessions, 0);
  assert.equal(progress([8, 12], [[[9, 9], 40], [[9, 9], 40], [[9, 9], 40, DELOAD], [[9], 40]]).stalledSessions, 1);
  const mixed: TargetSession = { date: day(9), isDeload: false, sets: [{ reps: 9, weight: 40 }, { reps: 9, weight: 35 }] };
  const sessions = [...sessionsOf([[9, 9], 40], [[9, 9], 40]), mixed];
  assert.equal(planProgress({ sessions, range: { min: 8, max: 12 } }).stalledSessions, 1);
});

test('stalled: a set count restarts at once when it goes up, and only on its second session when it goes down', () => {
  const two: Shape[] = [[[9, 9], 40], [[9, 9], 40], [[9, 9], 40]];
  assert.equal(progress([8, 12], [...two, [[8, 8, 8], 40]]).stalledSessions, 0);
  assert.equal(progress([8, 12], [...two, [[9], 40]]).stalledSessions, 2);
  assert.equal(progress([8, 12], [...two, [[9], 40], [[9], 40]]).stalledSessions, 0);
  assert.equal(progress([8, 12], [...two, [[9], 40], [[9], 40], [[9], 40]]).stalledSessions, 1);
});

test('exerciseSessions: performed rows with reps only, oldest first; no flag means performed and no weight is 0', () => {
  const log = (date: string, exercise: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ date, exercises: [{ exerciseId: 'row', ...exercise }], ...over });
  const logs = [
    log('2027-01-09', { sets: [{ reps: 8, weight: 50 }, { reps: 0, weight: 50 }, { reps: null, weight: null }] }),
    log('2027-01-08', { performed: false, sets: [{ reps: 8, weight: 50 }] }),
    log('2027-01-07', { performed: true, sets: [] }),
    log('2027-01-05', { performed: true, sets: [{ reps: 12, weight: null }] }, { isDeload: true }),
    log('2027-01-06', { exerciseId: 'other', sets: [{ reps: 8, weight: 50 }] }),
    { date: '2027-01-04' },
  ];
  assert.deepEqual(exerciseSessions(logs, 'row'), [
    { date: '2027-01-05', isDeload: true, sets: [{ reps: 12, weight: 0 }] },
    { date: '2027-01-09', isDeload: false, sets: [{ reps: 8, weight: 50 }] },
  ]);
});

const coach = (over: Record<string, unknown> = {}) =>
  readCoachTarget({ sets: [{ weight: 62.5, reps: 8 }, { weight: 62.5, reps: 8 }], reason: 'Try the next step', basedOnDate: day(1), setAtMs: 1, ...over });
const twoSessions: Shape[] = [[[10, 9], 60], [[11, 9], 60]];

test('coach target: an active one replaces the engine target, also with no range; stall and last session stay', () => {
  const engine = progress([8, 12], twoSessions);
  const out = progress([8, 12], twoSessions, { coachTarget: coach() });
  assert.deepEqual(out.nextTarget, { source: 'coach', reason: 'Try the next step', weight: 62.5, reps: [8, 8], basedOn: { date: day(1), isDeload: false } });
  assert.deepEqual({ ...out, nextTarget: null }, { ...engine, nextTarget: null });
  assert.equal(progress(null, twoSessions, { coachTarget: coach() }).nextTarget.source, 'coach');
  const mixed = coach({ sets: [{ weight: 62.5, reps: 8 }, { weight: 60, reps: 10 }] });
  assert.deepEqual((progress([8, 12], twoSessions, { coachTarget: mixed }).nextTarget as { weight: unknown }).weight, [62.5, 60]);
});

test('coach target: a hold has no weight and no reps', () => {
  const hold = coach({ sets: undefined, hold: true, reason: 'Keep it here' });
  assert.deepEqual(progress([8, 12], twoSessions, { coachTarget: hold }).nextTarget, {
    source: 'coach', reason: 'Keep it here', hold: true, basedOn: { date: day(1), isDeload: false },
  });
});

test('coach target: any newer performed session ends it, also a deload; with no session at the start, the first one does', () => {
  const source = (shapes: Shape[], over: Record<string, unknown> = {}) => progress([8, 12], shapes, { coachTarget: coach(over) }).nextTarget.source;
  assert.equal(source([...twoSessions, [[8, 8], 62.5]]), 'engine');
  assert.equal(source([...twoSessions, [[8, 8], 40, DELOAD]]), 'engine');
  assert.equal(source([], { basedOnDate: null }), 'coach');
  assert.equal(source([[[8, 8], 60]], { basedOnDate: null }), 'engine');
});

test('coach target: progressionSince does not hide the session that ends it', () => {
  const out = progress([8, 12], [...twoSessions, [[8, 8], 62.5]], { coachTarget: coach(), progressionSince: day(5) });
  assert.equal(out.nextTarget.reason, 'no_session');
});

test('readCoachTarget: a stored value that is not a full target is no target', () => {
  for (const bad of [undefined, null, 'x', {}, coach({ sets: [] }), coach({ sets: [{ weight: '60', reps: 8 }] }), coach({ sets: undefined }), coach({ reason: '' }), coach({ basedOnDate: 5 })]) {
    assert.equal(readCoachTarget(bad), null);
  }
});
