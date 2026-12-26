import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkoutLog } from '@/types';
import { buildExerciseLibraryContext, buildRoutineReviewContext, serializeLogDayContext } from './context-builders';

const DAY = '2027-03-15';

const ex = (exerciseId: string, muscleGroup: string, reps: number) => ({
  id: `${exerciseId}-row`, exerciseId, name: exerciseId, muscleGroup, performed: true, sets: [{ id: 's', reps, weight: 40 }], currentPR: null,
});
const log = (id: string, ...exercises: ReturnType<typeof ex>[]) =>
  ({ id, date: id.slice(0, 10), exercises, exerciseIds: exercises.map(e => e.exerciseId) }) as unknown as WorkoutLog;

test('log-day context: the history holds the earlier sessions of the same day, not the open or a later one', () => {
  const open = log(`${DAY}_2`, ex('row', 'Back', 12));
  const recent = [log('2027-03-08', ex('row', 'Back', 8)), log(DAY, ex('row', 'Back', 9)), open, log(`${DAY}_3`, ex('row', 'Back', 10))];
  const history = serializeLogDayContext(open, undefined, [], recent)!.exercises[0].history!;
  assert.deepEqual(history.map(s => [s.date, s.sets[0].reps]), [[DAY, 9], ['2027-03-08', 8]]);
});

test('routine-review context: Cardio and Other give no hard sets, and two sessions of a day count as one day', () => {
  const logs = [log(DAY, ex('row', 'Back', 10)), log(`${DAY}_2`, ex('bike', 'Cardio', 20), ex('sauna', 'Other', 10))];
  const { weeklySummaries } = buildRoutineReviewContext([], logs, {});
  assert.deepEqual(weeklySummaries.map(w => [w.totalSessions, w.volumeByMuscle]), [[1, { Back: 1 }]]);
});

test('routine-review context: the weekly volume facts leave Cardio and Other out', () => {
  const logs = [log(DAY, ex('bike', 'Cardio', 20), ex('sauna', 'Other', 10))];
  // 'v' is a weekly volume fact of one muscle group.
  assert.deepEqual(buildRoutineReviewContext([], logs, {}).facts.filter(f => f.t === 'v'), []);
});

test('exercise-library context: Cardio and Other have no weekly sets and keep their last date', () => {
  const exercises = [{ id: 'bike', name: 'bike', muscleGroup: 'Cardio' as const }, { id: 'sauna', name: 'sauna', muscleGroup: 'Other' as const }];
  const logs = [log(DAY, ex('bike', 'Cardio', 20), ex('sauna', 'Other', 10))];
  const { muscles } = buildExerciseLibraryContext(exercises, [], logs, {}, 1);
  const of = (group: string) => muscles.find(m => m.muscleGroup === group)!;
  assert.deepEqual([of('Cardio').avgWeeklySets, of('Other').avgWeeklySets], [0, 0]);
  assert.deepEqual(of('Cardio').exercises.map(e => e.lastDone), [DAY]);
});
