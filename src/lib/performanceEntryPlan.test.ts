import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExercisePerformanceEntry, LoggedSet } from '@/types';
import { bestPRFromLogs, liftedInLaterSession, needsEntryRevert, needsPRRescan, planEntryReplan, planEntryRevert, planPerformanceEntry } from './performanceEntryPlan';

const DAY = '2027-01-15';
const AT = 1_000_000;
const sets = (...rows: Array<[number, number]>): LoggedSet[] => rows.map(([reps, weight], i) => ({ id: `s${i}`, reps, weight }));
const entry = (over: Partial<ExercisePerformanceEntry> = {}): ExercisePerformanceEntry => ({
  lastPerformedDate: AT - 500,
  lastPerformedSets: [{ reps: 8, weight: 80 }],
  personalRecord: { reps: 8, weight: 80, date: AT - 500, logId: '2027-01-08' },
  ...over,
});
const plan = (existing: ExercisePerformanceEntry | null, s: LoggedSet[], prFromOtherLogs: ExercisePerformanceEntry['personalRecord'] = null) =>
  planPerformanceEntry({ existing, sets: s, logDate: DAY, achievedAtMs: AT, prFromOtherLogs });

test('planPerformanceEntry: a first entry gets the last sets and the best set as PR', () => {
  assert.deepEqual(plan(null, sets([8, 80], [6, 85])), {
    fields: {
      lastPerformedSets: [{ reps: 8, weight: 80 }, { reps: 6, weight: 85 }],
      lastPerformedDate: AT,
      personalRecord: { reps: 6, weight: 85, date: AT, logId: DAY },
    },
    clearPR: false,
  });
});

test('planPerformanceEntry: a PR only goes up; reps break a tie at equal weight', () => {
  assert.equal('personalRecord' in plan(entry(), sets([12, 75])).fields, false);
  assert.equal('personalRecord' in plan(entry(), sets([8, 80])).fields, false);
  assert.deepEqual(plan(entry(), sets([9, 80])).fields.personalRecord, { reps: 9, weight: 80, date: AT, logId: DAY });
});

test('planPerformanceEntry: an older log does not replace the last performance', () => {
  const result = plan(entry({ lastPerformedDate: AT + 1 }), sets([8, 70]));
  assert.deepEqual(result, { fields: {}, clearPR: false });
});

test('planPerformanceEntry: only sets with reps and weight above 0 are kept as the last performance', () => {
  const result = plan(null, [{ id: 'a', reps: 10, weight: 0 }, { id: 'b', reps: null, weight: 50 }]);
  assert.deepEqual(result, { fields: { lastPerformedSets: [], lastPerformedDate: AT }, clearPR: false });
});

const fromThisLog = entry({ personalRecord: { reps: 8, weight: 82.5, date: AT, logId: DAY } });
const other = { reps: 8, weight: 80, date: AT - 500, logId: '2027-01-08' };

test('needsPRRescan: only when the PR came from this log and today is now lower or empty', () => {
  assert.equal(needsPRRescan(fromThisLog, sets([8, 70]), DAY), true);
  assert.equal(needsPRRescan(fromThisLog, [], DAY), true);
  assert.equal(needsPRRescan(fromThisLog, sets([8, 82.5]), DAY), false);
  assert.equal(needsPRRescan(fromThisLog, sets([8, 85]), DAY), false);
  assert.equal(needsPRRescan(entry(), sets([8, 70]), DAY), false);
  assert.equal(needsPRRescan(null, sets([8, 70]), DAY), false);
});

test('planPerformanceEntry: a lowered set in the PR log falls back to the best of the other logs', () => {
  assert.deepEqual(plan(fromThisLog, sets([8, 70]), other).fields.personalRecord, other);
  // No other log is better: the PR is the lowered set of today.
  assert.deepEqual(plan(fromThisLog, sets([8, 70]), null).fields.personalRecord, { reps: 8, weight: 70, date: AT, logId: DAY });
  assert.deepEqual(plan(fromThisLog, sets([8, 70]), { ...other, weight: 60 }).fields.personalRecord, { reps: 8, weight: 70, date: AT, logId: DAY });
});

test('planPerformanceEntry: no set left and no other log clears the PR', () => {
  const result = plan(fromThisLog, []);
  assert.equal(result.clearPR, true);
  assert.equal('personalRecord' in result.fields, false);
  assert.equal(plan(fromThisLog, [], other).clearPR, false);
});

const toMs = (logId: string) => Number(logId.slice(-2));
const logsOf = (...rows: Array<[string, Record<string, unknown>]>) => rows.map(([id, data]) => ({ id, data }));

test('bestPRFromLogs: the best set over every log, with the date of its log', () => {
  const logs = logsOf(
    ['2027-01-03', { exercises: [{ exerciseId: 'bench', sets: [{ reps: 8, weight: 80 }] }] }],
    ['2027-01-05', { exercises: [{ exerciseId: 'bench', sets: [{ reps: 5, weight: 90 }, { reps: 9, weight: 60 }] }] }],
    ['2027-01-07', { exercises: [{ exerciseId: 'row', sets: [{ reps: 5, weight: 200 }] }] }],
  );
  assert.deepEqual(bestPRFromLogs(logs, 'bench', '', {}, toMs), { reps: 5, weight: 90, date: 5, logId: '2027-01-05' });
  assert.deepEqual(bestPRFromLogs(logs, 'bench', '2027-01-05', {}, toMs), { reps: 8, weight: 80, date: 3, logId: '2027-01-03' });
  assert.equal(bestPRFromLogs(logs, 'dips', '', {}, toMs), null);
});

test('bestPRFromLogs: a planned exercise never counts; a deload log is skipped on request; no flag means performed', () => {
  const logs = logsOf(
    ['2027-01-03', { exercises: [{ exerciseId: 'bench', sets: [{ reps: 8, weight: 80 }] }] }],
    ['2027-01-05', { exercises: [{ exerciseId: 'bench', performed: false, sets: [{ reps: 5, weight: 100 }] }] }],
    ['2027-01-07', { isDeload: true, exercises: [{ exerciseId: 'bench', performed: true, sets: [{ reps: 5, weight: 95 }] }] }],
  );
  assert.deepEqual(bestPRFromLogs(logs, 'bench', '', {}, toMs), { reps: 5, weight: 95, date: 7, logId: '2027-01-07' });
  assert.deepEqual(bestPRFromLogs(logs, 'bench', '', { skipDeload: true }, toMs), { reps: 8, weight: 80, date: 3, logId: '2027-01-03' });
});

// toMs(DAY) is 15: an entry stamped with 15 was written by the log of DAY.
const benchLog = (id: string, setRows: Array<[number, number]>, over: Record<string, unknown> = {}, exercise: Record<string, unknown> = {}): [string, Record<string, unknown>] => [
  id,
  { date: id, isDeload: false, exercises: [{ exerciseId: 'bench', performed: true, sets: setRows.map(([reps, weight]) => ({ reps, weight })), ...exercise }], ...over },
];
const revert = (existing: Partial<ExercisePerformanceEntry> | null, logs: ReturnType<typeof logsOf>) =>
  planEntryRevert({ existing, logs, exerciseId: 'bench', logDate: DAY, logDateToMs: toMs });

test('planEntryRevert: an entry stamped by the log day goes back to the newest other lifted session; planned and deload logs are skipped', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 5, weight: 90 }], personalRecord: { reps: 8, weight: 80, date: 1, logId: '2027-01-01' } };
  const logs = logsOf(
    benchLog('2027-01-01', [[8, 80]]),
    benchLog(DAY, [[5, 90]]),
    benchLog('2027-01-12', [[8, 100]], { isDeload: true }),
    benchLog('2027-01-10', [[8, 95]], {}, { performed: false }),
    benchLog('2027-01-08', [[8, 80], [0, 80], [7, 80]]),
  );
  assert.equal(needsEntryRevert(existing, DAY, 15), true);
  // The PR came from another log: it stays.
  assert.deepEqual(revert(existing, logs), {
    fields: { lastPerformedSets: [{ reps: 8, weight: 80 }, { reps: 7, weight: 80 }], lastPerformedDate: 8 },
    clearPR: false,
  });
});

test('planEntryRevert: an entry another day stamped, or no entry, is left alone', () => {
  const existing = entry({ lastPerformedDate: 8 });
  const logs = logsOf(benchLog(DAY, [[5, 90]]), benchLog('2027-01-08', [[8, 80]]));
  assert.equal(needsEntryRevert(existing, DAY, 15), false);
  assert.deepEqual(revert(existing, logs), { fields: {}, clearPR: false });
  assert.equal(needsEntryRevert(null, DAY, 15), false);
  assert.deepEqual(revert(null, logs), { fields: {}, clearPR: false });
});

test('planEntryRevert: a PR from the log day is rescanned over the other logs, or cleared when none backs one', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 5, weight: 90 }], personalRecord: { reps: 5, weight: 90, date: 15, logId: DAY } };
  assert.deepEqual(revert(existing, logsOf(benchLog(DAY, [[5, 90]]), benchLog('2027-01-08', [[8, 80]]), benchLog('2027-01-03', [[6, 82.5]]))), {
    fields: {
      lastPerformedSets: [{ reps: 8, weight: 80 }],
      lastPerformedDate: 8,
      personalRecord: { reps: 6, weight: 82.5, date: 3, logId: '2027-01-03' },
    },
    clearPR: false,
  });
  // No other log: the last performance is empty and the PR goes.
  assert.deepEqual(revert(existing, logsOf(benchLog(DAY, [[5, 90]]))), {
    fields: { lastPerformedSets: [], lastPerformedDate: null },
    clearPR: true,
  });
  // Only the PR came from the log day: the last performance stays.
  const prOnly = { ...existing, lastPerformedDate: 16 };
  assert.equal(needsEntryRevert(prOnly, DAY, 15), true);
  assert.deepEqual(revert(prOnly, logsOf(benchLog(DAY, [[5, 90]]), benchLog('2027-01-08', [[8, 80]]))), {
    fields: { personalRecord: { reps: 8, weight: 80, date: 8, logId: '2027-01-08' } },
    clearPR: false,
  });
});

test('planEntryRevert: a deload log never backs the PR', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 5, weight: 90 }], personalRecord: { reps: 5, weight: 90, date: 15, logId: DAY } };
  const logs = logsOf(benchLog(DAY, [[5, 90]]), benchLog('2027-01-12', [[8, 100]], { isDeload: true }), benchLog('2027-01-08', [[8, 80]]));
  assert.deepEqual(revert(existing, logs).fields.personalRecord, { reps: 8, weight: 80, date: 8, logId: '2027-01-08' });
});

test('planEntryRevert: keepIfNoOther leaves the entry when no other session was lifted outside a deload', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 5, weight: 90 }], personalRecord: { reps: 5, weight: 90, date: 15, logId: DAY } };
  const keep = (logs: ReturnType<typeof logsOf>) =>
    planEntryRevert({ existing, logs, exerciseId: 'bench', logDate: DAY, logDateToMs: toMs, keepIfNoOther: true });
  const none = logsOf(
    benchLog(DAY, [[5, 90]]),
    benchLog('2027-01-12', [[8, 100]], { isDeload: true }),
    benchLog('2027-01-10', [[8, 95]], {}, { performed: false }),
    benchLog('2027-01-09', []),
  );
  assert.deepEqual(keep(none), { fields: {}, clearPR: false });
  assert.deepEqual(keep([...none, ...logsOf(benchLog('2027-01-08', [[8, 80]]))]), {
    fields: { lastPerformedSets: [{ reps: 8, weight: 80 }], lastPerformedDate: 8, personalRecord: { reps: 8, weight: 80, date: 8, logId: '2027-01-08' } },
    clearPR: false,
  });
});

test('planEntryReplan: an entry backed by another deload goes to the newest valid session, also when that is not this log', () => {
  const existing = { lastPerformedDate: 20, lastPerformedSets: [{ reps: 5, weight: 99 }], personalRecord: { reps: 5, weight: 99, date: 20, logId: '2027-01-20' } };
  const deload = benchLog('2027-01-20', [[5, 99]], { isDeload: true });
  const replan = (logs: ReturnType<typeof logsOf>) =>
    planEntryReplan({ existing, logs, exerciseId: 'bench', sets: sets([5, 90]), logDate: DAY, logDateToMs: toMs });
  const own = { reps: 5, weight: 90, date: 15, logId: DAY };
  assert.deepEqual(replan(logsOf(deload, benchLog(DAY, [[5, 90]]))), {
    fields: { lastPerformedSets: [{ reps: 5, weight: 90 }], lastPerformedDate: 15, personalRecord: own },
    clearPR: false,
  });
  assert.deepEqual(replan(logsOf(deload, benchLog('2027-01-18', [[6, 80]]), benchLog(DAY, [[5, 90]]))), {
    fields: { lastPerformedSets: [{ reps: 6, weight: 80 }], lastPerformedDate: 18, personalRecord: own },
    clearPR: false,
  });
});

// ─── Several sessions on one day ─────────────────────────────────────

const SECOND = `${DAY}_2`;
/** Like toMs, but it refuses an id: the planner must pass the day of the id. */
const dayToMs = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? toMs(day) : NaN);
const sessionLog = (id: string, setRows: Array<[number, number]>, over: Record<string, unknown> = {}, exercise: Record<string, unknown> = {}) =>
  benchLog(id, setRows, { date: id.slice(0, 10), ...over }, exercise);

test('liftedInLaterSession: a later session of the same day that lifted the exercise outside a deload', () => {
  const first = sessionLog(DAY, [[8, 80]]);
  const lifted = (...rows: Array<[string, Record<string, unknown>]>) => liftedInLaterSession(logsOf(first, ...rows), 'bench', DAY);
  assert.equal(lifted(sessionLog(SECOND, [[8, 80]])), true);
  assert.equal(lifted(sessionLog(SECOND, [[8, 80]], {}, { performed: false })), false);
  assert.equal(lifted(sessionLog(SECOND, [[8, 80]], { isDeload: true })), false);
  assert.equal(lifted(sessionLog(SECOND, [])), false);
  assert.equal(lifted(sessionLog('2027-01-16', [[8, 80]])), false);
  assert.equal(liftedInLaterSession(logsOf(first, sessionLog(SECOND, [[8, 80]])), 'bench', SECOND), false);
  assert.equal(liftedInLaterSession(logsOf(first, sessionLog(SECOND, [[8, 80]])), 'row', DAY), false);
});

test('planPerformanceEntry: session 1 edited after session 2 keeps the last performance of session 2; a better set still gives a PR', () => {
  const existing = entry({ lastPerformedDate: AT, lastPerformedSets: [{ reps: 10, weight: 80 }] });
  const input = { existing, logDate: DAY, achievedAtMs: AT, prFromOtherLogs: null, laterSessionLifted: true };
  assert.deepEqual(planPerformanceEntry({ ...input, sets: sets([8, 70]) }), { fields: {}, clearPR: false });
  assert.deepEqual(planPerformanceEntry({ ...input, sets: sets([6, 90]) }), {
    fields: { personalRecord: { reps: 6, weight: 90, date: AT, logId: DAY } },
    clearPR: false,
  });
});

test('planPerformanceEntry: an entry with lastPerformedDate NaN is refreshed by the next save', () => {
  const result = plan(entry({ lastPerformedDate: NaN }), sets([8, 70]));
  assert.deepEqual(result.fields, { lastPerformedSets: [{ reps: 8, weight: 70 }], lastPerformedDate: AT });
});

test('planEntryRevert: each of two sessions of a day with the same exercise; the other one still counts', () => {
  const logs = logsOf(sessionLog('2027-01-08', [[8, 80]]), sessionLog(DAY, [[8, 90]]), sessionLog(SECOND, [[6, 95]]));
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 6, weight: 95 }], personalRecord: { reps: 6, weight: 95, date: 15, logId: SECOND } };
  const of = (logDate: string) => planEntryRevert({ existing, logs, exerciseId: 'bench', logDate, logDateToMs: dayToMs });
  assert.deepEqual(of(DAY), { fields: { lastPerformedSets: [{ reps: 6, weight: 95 }], lastPerformedDate: 15 }, clearPR: false });
  assert.deepEqual(of(SECOND), {
    fields: { lastPerformedSets: [{ reps: 8, weight: 90 }], lastPerformedDate: 15, personalRecord: { reps: 8, weight: 90, date: 15, logId: DAY } },
    clearPR: false,
  });
});

test('planEntryRevert: of the sessions of one day, the newest is the last performance, in any read order', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [], personalRecord: null };
  const logs = logsOf(sessionLog(`${DAY}_3`, [[5, 50]]), sessionLog(SECOND, [[6, 60]]), sessionLog(DAY, [[7, 70]]));
  const out = planEntryRevert({ existing, logs, exerciseId: 'bench', logDate: `${DAY}_3`, logDateToMs: dayToMs });
  assert.deepEqual(out.fields, { lastPerformedSets: [{ reps: 6, weight: 60 }], lastPerformedDate: 15 });
});

test('bestPRFromLogs: a PR of a later session keeps its id and has the date of its day', () => {
  assert.deepEqual(bestPRFromLogs(logsOf(sessionLog(SECOND, [[6, 95]])), 'bench', '', {}, dayToMs), {
    reps: 6, weight: 95, date: 15, logId: SECOND,
  });
});

test('planEntryReplan: an unmarked first session does not replace the last performance of a later one', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 6, weight: 95 }], personalRecord: { reps: 6, weight: 95, date: 15, logId: SECOND } };
  const logs = logsOf(sessionLog(DAY, [[8, 90]], { isDeload: true }), sessionLog(SECOND, [[6, 95]]));
  const out = planEntryReplan({ existing, logs, exerciseId: 'bench', sets: sets([8, 90]), logDate: DAY, logDateToMs: dayToMs });
  // The entry already holds session 2: nothing is written over it.
  assert.deepEqual(out, { fields: {}, clearPR: false });
});

test('planEntryReplan: an unmarked second session is the last performance of the day', () => {
  const existing = { lastPerformedDate: 15, lastPerformedSets: [{ reps: 8, weight: 90 }], personalRecord: { reps: 8, weight: 90, date: 15, logId: DAY } };
  const logs = logsOf(sessionLog(DAY, [[8, 90]]), sessionLog(SECOND, [[6, 80]], { isDeload: true }));
  const out = planEntryReplan({ existing, logs, exerciseId: 'bench', sets: sets([6, 80]), logDate: SECOND, logDateToMs: dayToMs });
  assert.deepEqual(out.fields, { lastPerformedSets: [{ reps: 6, weight: 80 }], lastPerformedDate: 15 });
});
