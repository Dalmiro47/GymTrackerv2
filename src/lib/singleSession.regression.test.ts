// Regression: one session per day. The golden file holds the output of the pure
// functions and of the read tools as it was BEFORE several sessions per day were
// added. A difference here means a single-session day changed its behavior.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExerciseLibraryContext, buildRoutineReviewContext, serializeLogDayContext } from '@/lib/ai/context-builders';
import { deloadSignal, weekRows } from '@/lib/mcp/trainingSummary';
import type { RawDoc } from '@/lib/mcp/repo.server';
import { createReadTools, type ReadToolsRepo } from '@/lib/mcp/tools.read';
import type { ToolResult } from '@/lib/mcp/results';
import { exerciseSessions, planProgress, readCoachTarget } from '@/lib/nextTarget';
import { bestPRFromLogs, needsEntryRevert, needsPRRescan, planEntryReplan, planEntryRevert, planPerformanceEntry } from '@/lib/performanceEntryPlan';
import { countRepeatStreak } from '@/lib/repGoal';
import { buildWorkoutLogDoc, lastPerformedSession, lastSessionOrDeload, prefillSetsFrom } from '@/lib/workoutLogDoc';
import type { Exercise, LoggedSet, PerformedSession, WorkoutLog } from '@/types';
import golden from './singleSession.golden.json';

// ─── Fixtures (made up) ──────────────────────────────────────────────

const NOW = () => new Date('2027-03-17T12:00:00Z'); // Wednesday, ISO week 2027-W11
const TODAY = '2027-03-17';

const sets = (...pairs: Array<[number | null, number | null]>) =>
  pairs.map(([reps, weight], i) => ({ id: `s${i}`, reps, weight }));
const row = (exerciseId: string, name: string, muscleGroup: string, s: unknown, over: Record<string, unknown> = {}) => ({
  id: `${exerciseId}-row`, exerciseId, name, muscleGroup, sets: s, performed: true, ...over,
});
const bench = (s: unknown, over: Record<string, unknown> = {}) => row('bench', 'My Bench', 'Chest', s, over);
const rowing = (s: unknown, over: Record<string, unknown> = {}) => row('row', 'My Row', 'Back', s, over);
const squat = (s: unknown, over: Record<string, unknown> = {}) => row('squat', 'My Squat', 'Legs', s, over);

const log = (date: string, exercises: Array<{ exerciseId: string }>, extra: Record<string, unknown> = {}): RawDoc => ({
  id: date,
  data: { id: date, date, routineId: 'push', routineName: 'Push', exercises, exerciseIds: exercises.map(e => e.exerciseId), ...extra },
});

const LOGS: RawDoc[] = [
  log('2027-01-18', [bench(sets([8, 60], [8, 60])), rowing(sets([8, 50], [8, 50]))]),
  log('2027-01-25', [bench(sets([10, 60], [9, 60])), rowing(sets([8, 50], [8, 50])), squat(sets([5, 100]))]),
  log('2027-02-01', [bench(sets([12, 60], [12, 60])), rowing(sets([8, 50], [8, 50]))]),
  log('2027-02-08', [bench(sets([12, 60], [12, 60])), rowing(sets([8, 50], [8, 50]))]),
  log('2027-02-15', [bench(sets([6, 40])), rowing(sets([6, 30]))], { isDeload: true }),
  log('2027-02-22', [bench(sets([9, 62.5], [8, 62.5])), squat(sets([5, 100], [5, 105]), { performed: undefined })]),
  log('2027-03-01', [bench(sets([10, 62.5], [9, 62.5])), rowing(sets([8, 50], [8, 50]))]),
  log('2027-03-08', [bench(sets([10, 62.5], [10, 62.5])), rowing(sets([8, 50], [8, 50])), squat(sets([null, null]))]),
  log('2027-03-10', [bench(sets([10, 62.5], [10, 62.5]), { performed: false }), squat(sets([6, 100]))]),
  log('2027-03-15', [bench(sets([11, 62.5], [10, 62.5])), rowing(sets([8, 50], [8, 50]))], { notes: 'good', duration: 50 }),
  log(TODAY, [bench(sets([11, 62.5], [10, 62.5]), { performed: false }), rowing(sets([9, 50]))], {
    sessionOpen: true, startedAt: NOW().getTime() - 20 * 60_000,
  }),
];

const LIBRARY: Record<string, Record<string, unknown>> = {
  bench: { name: 'My Bench', muscleGroup: 'Chest', progressiveOverload: '8-12 reps', loadIncrementKg: 2.5 },
  row: {
    name: 'My Row', muscleGroup: 'Back', progressiveOverload: '8-12 reps',
    coachTarget: { sets: [{ weight: 52.5, reps: 8 }], reason: 'Try it', basedOnDate: '2027-03-17', setAtMs: 1 },
  },
  squat: { name: 'My Squat', muscleGroup: 'Legs', progressiveOverload: '5-8 reps', progressionSince: '2027-02-01' },
};

const ROUTINE: RawDoc = {
  id: 'push',
  data: {
    name: 'Push', order: 0,
    exercises: [
      { id: 'bench', name: 'My Bench', muscleGroup: 'Chest' },
      { id: 'row', name: 'My Row', muscleGroup: 'Back' },
      { id: 'squat', name: 'My Squat', muscleGroup: 'Legs' },
    ],
  },
};

const PROFILE = { language: 'en', daysPerWeekTarget: 3, goal: 'strength' };

const newestFirst = [...LOGS].sort((a, b) => b.id.localeCompare(a.id));
const dataNewestFirst = newestFirst.map(d => d.data);

function repo(): ReadToolsRepo {
  const list = (rows: RawDoc[]) => ({ rows, truncated: false });
  const between = (from: string, to: string) => LOGS.filter(d => d.id >= from && d.id <= to);
  return {
    async listRoutines() { return list([ROUTINE]); },
    async getRoutine() { return ROUTINE; },
    async listExercises() { return list(Object.entries(LIBRARY).map(([id, data]) => ({ id, data }))); },
    async getLogsSince(from, max) { return list(newestFirst.filter(d => d.id >= from).slice(0, max)); },
    async getLogsBetween(from, to, max) { return list(between(from, to).slice(0, max)); },
    async getScheduleBetween(from, to) {
      const day = { id: TODAY, data: { date: TODAY, items: [{ kind: 'routine', routineId: 'push', routineName: 'Push' }] } };
      return list(TODAY >= from && TODAY <= to ? [day] : []);
    },
    async getHealthBetween() { return list([]); },
    async getProfile() { return PROFILE; },
    async getExercise(id) { return LIBRARY[id] ? { id, data: LIBRARY[id] } : null; },
    async getPerformanceEntry() { return null; },
    async listRoutineHistory() { return list([]); },
  };
}

const body = (result: ToolResult) => {
  assert.notEqual(result.isError, true, result.content[0].text);
  return JSON.parse(result.content[0].text);
};

// ─── Capture ─────────────────────────────────────────────────────────

const toMs = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`);
const logged = (...pairs: Array<[number, number]>) => sets(...pairs) as LoggedSet[];
const entry = (lastDay: string | null, prDay: string, weight = 62.5, reps = 11) => ({
  lastPerformedDate: lastDay === null ? null : toMs(lastDay),
  lastPerformedSets: [{ reps, weight }],
  personalRecord: { reps, weight, date: toMs(prDay), logId: prDay },
});

function capturePure() {
  const workoutLogs = LOGS.map(d => d.data) as unknown as WorkoutLog[];
  const range = { min: 8, max: 12 };
  const save = (existing: ReturnType<typeof entry> | null, s: LoggedSet[], day: string, other: ReturnType<typeof bestPRFromLogs> = null) => ({
    rescan: needsPRRescan(existing, s, day),
    plan: planPerformanceEntry({ existing, sets: s, logDate: day, achievedAtMs: toMs(day), prFromOtherLogs: other }),
  });
  const revert = (existing: ReturnType<typeof entry>, day: string, keepIfNoOther?: boolean) => ({
    needed: needsEntryRevert(existing, day, toMs(day)),
    plan: planEntryRevert({ existing, logs: LOGS, exerciseId: 'bench', logDate: day, logDateToMs: toMs, keepIfNoOther }),
  });
  // The repeat streak counts the sessions before the day; its callers may or may not filter by day themselves.
  const streak: (s: PerformedSession[], beforeDate: string) => number = countRepeatStreak;
  const rowSessions: PerformedSession[] = dataNewestFirst.flatMap(d => {
    if (d.isDeload === true || String(d.date) >= TODAY) return [];
    const ex = (d.exercises as Array<Record<string, unknown>>).find(e => e.exerciseId === 'row');
    return ex ? [{ date: String(d.date), sets: ex.sets as PerformedSession['sets'] }] : [];
  });
  const exercises = Object.entries(LIBRARY).map(([id, data]) => ({ id, ...data })) as unknown as Exercise[];
  const routines = [ROUTINE.data] as unknown as Parameters<typeof buildRoutineReviewContext>[0];
  const target = readCoachTarget(LIBRARY.row.coachTarget);

  return {
    logDoc: buildWorkoutLogDoc('2027-03-15', LOGS[9].data as unknown as WorkoutLog),
    prefill: ['bench', 'row', 'squat', 'none'].map(id => prefillSetsFrom(dataNewestFirst, id)),
    lastPerformed: ['bench', 'row', 'squat', 'none'].map(id => lastPerformedSession(dataNewestFirst, id)),
    lastOrDeload: ['bench', 'row', 'none'].map(id => lastSessionOrDeload(dataNewestFirst.slice(4), id)),
    saves: [
      save(null, logged([10, 60]), '2027-03-15'),
      save(entry('2027-03-08', '2027-03-08'), logged([10, 65]), '2027-03-15'),
      save(entry('2027-03-15', '2027-03-08'), logged([10, 40]), '2027-03-01'),
      save(entry('2027-03-15', '2027-03-15'), logged([5, 50]), '2027-03-15', { reps: 10, weight: 62.5, date: toMs('2027-03-08'), logId: '2027-03-08' }),
      save(entry('2027-03-15', '2027-03-15'), [], '2027-03-15'),
    ],
    bestPR: ['bench', 'row', 'squat'].map(id => bestPRFromLogs(LOGS, id, '2027-03-15', { skipDeload: true }, toMs)),
    reverts: [
      revert(entry('2027-03-15', '2027-03-15'), '2027-03-15'),
      revert(entry('2027-03-15', '2027-03-08'), '2027-03-08'),
      revert(entry('2027-03-15', '2027-03-15'), '2027-03-15', true),
    ],
    replan: planEntryReplan({
      existing: entry('2027-02-15', '2027-02-15', 40, 6), logs: LOGS, exerciseId: 'bench', sets: logged([6, 40]), logDate: '2027-02-15', logDateToMs: toMs,
    }),
    progress: ['bench', 'row', 'squat'].map(id => {
      const sessions = exerciseSessions(LOGS.map(d => d.data), id);
      return { sessions, progress: planProgress({ sessions, range, loadIncrementKg: 2.5, progressionSince: '2027-01-20' }) };
    }),
    coachTarget: {
      read: target,
      active: planProgress({ sessions: exerciseSessions(LOGS.map(d => d.data), 'row'), range, coachTarget: target }),
    },
    streak: [streak(rowSessions, TODAY), streak([], TODAY)],
    weekRows: weekRows(LOGS.map(d => d.data), TODAY, 10),
    deload: deloadSignal(LOGS.map(d => d.data), TODAY, 1),
    logDayContext: serializeLogDayContext(workoutLogs[10], { goal: 'strength' }, exercises, workoutLogs.slice(0, 10)),
    routineContext: buildRoutineReviewContext(routines, workoutLogs, { goal: 'strength' }, [], exercises),
    libraryContext: buildExerciseLibraryContext(exercises, routines, workoutLogs, {}, 8),
  };
}

async function captureReadTools() {
  const tools = createReadTools(repo(), NOW);
  return {
    list_routines: body(await tools.list_routines({})),
    get_routine: body(await tools.get_routine({ id: 'push' })),
    list_exercises: body(await tools.list_exercises({})),
    get_recent_logs: body(await tools.get_recent_logs({ days: 30 })),
    get_exercise_history: body(await tools.get_exercise_history({ exerciseId: 'bench', days: 120, limit: 10 })),
    get_profile: body(await tools.get_profile({})),
    get_current_workout: body(await tools.get_current_workout({})),
    get_training_summary: body(await tools.get_training_summary({ weeks: 10 })),
    get_week_status: body(await tools.get_week_status({})),
    get_week_status_previous: body(await tools.get_week_status({ week: '2027-W10' })),
    get_health: body(await tools.get_health({})),
  };
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));

// The fields that several sessions per day added. `kind` and `sessions` exist in other places too, so they are taken out below.
const ADDED = ['sessionId', 'daysTrained', 'strengthSessions', 'cardioSessions'];
const withoutAdded = (v: unknown) => JSON.parse(JSON.stringify(v), (key, value) => (ADDED.includes(key) ? undefined : value));

test('regression: one session per day, the pure functions give the same output', () => {
  assert.deepEqual(withoutAdded(capturePure()), golden.pure);
});

// The golden file holds each logged set of the read tools as an object; they answer "<reps>x<weight>" now.
type GoldenSet = { reps: number | null; weight: number | null };
const withStringSets = (v: unknown) =>
  JSON.parse(JSON.stringify(v), (key, value) =>
    key === 'sets' && Array.isArray(value) ? value.map((s: GoldenSet) => `${s.reps ?? '?'}x${s.weight ?? '?'}`) : value,
  );

test('regression: one session per day, the read tools give the same output', async () => {
  const out = withoutAdded(await captureReadTools());
  for (const log of out.get_recent_logs.logs) delete log.kind;
  for (const week of [out.get_week_status, out.get_week_status_previous]) {
    for (const day of week.days) {
      delete day.sessions;
      delete day.session?.kind;
    }
  }
  // Not in ADDED: the golden output of the pure functions holds a personalRecord too.
  for (const ex of out.get_current_workout.session.exercises) delete ex.personalRecord;
  assert.deepEqual(out, withStringSets(golden.readTools));
});
