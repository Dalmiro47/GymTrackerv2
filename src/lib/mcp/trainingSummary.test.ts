import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deloadSignal, weekRows } from './trainingSummary';

// Made-up logs. 2027-03-17 is a Wednesday in ISO week 2027-W11.
const TODAY = '2027-03-17';
const lift = (reps: number[], over: Record<string, unknown> = {}) => ({
  exerciseId: 'row', muscleGroup: 'Back', performed: true, sets: reps.map(r => ({ reps: r, weight: 50 })), ...over,
});
const log = (date: string, over: Record<string, unknown> = {}, ...exercises: Record<string, unknown>[]) => ({
  date, exercises: exercises.length > 0 ? exercises : [lift([10, 10])], ...over,
});

test('weekRows: oldest first, the current week last, an empty week included', () => {
  const rows = weekRows([log('2027-03-15'), log('2027-03-01')], TODAY, 3);
  assert.deepEqual(rows, [
    { week: '2027-W09', sessions: 1, deloadSessions: 0, daysTrained: 1, strengthSessions: 1, cardioSessions: 0, hardSets: { Back: 2 } },
    { week: '2027-W10', sessions: 0, deloadSessions: 0, daysTrained: 0, strengthSessions: 0, cardioSessions: 0, hardSets: {} },
    { week: '2027-W11', sessions: 1, deloadSessions: 0, daysTrained: 1, strengthSessions: 1, cardioSessions: 0, hardSets: { Back: 2 } },
  ]);
});

test('weekRows: hard sets are 5 to 30 reps of performed exercises outside a deload; a planned log is no session', () => {
  const rows = weekRows(
    [
      log('2027-03-15', {}, lift([4, 5, 30, 31]), lift([10], { muscleGroup: 'Chest' }), lift([10], { performed: false })),
      log('2027-03-16', { isDeload: true }),
      log('2027-03-17', {}, lift([10], { performed: false })),
    ],
    TODAY,
    1,
  );
  assert.deepEqual(rows, [{ week: '2027-W11', sessions: 2, deloadSessions: 1, daysTrained: 2, strengthSessions: 2, cardioSessions: 0, hardSets: { Back: 2, Chest: 1 } }]);
});

test('weekRows: the weeks cross a year with their ISO names, Monday to Sunday', () => {
  // 2027-01-03 is the Sunday of 2026-W53.
  const rows = weekRows([log('2027-01-04'), log('2027-01-03'), log('2026-12-28')], '2027-01-05', 2);
  assert.deepEqual(rows.map(r => [r.week, r.sessions]), [['2026-W53', 2], ['2027-W01', 1]]);
});

const mondays = (...dates: string[]) => dates.map(date => log(date));
const SIX_WEEKS = ['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22', '2027-03-01', '2027-03-08'];

test('deloadSignal: full weeks after the last deload week or empty week; the current week does not count', () => {
  const weeksOf = (logs: Record<string, unknown>[]) => deloadSignal(logs, TODAY, 0).weeksSinceDeload;
  // With neither, the weeks count from the first log.
  assert.equal(weeksOf(mondays(...SIX_WEEKS, '2027-03-15')), 6);
  assert.equal(weeksOf([...mondays(...SIX_WEEKS), log('2027-02-10', { isDeload: true })]), 4);
  assert.equal(weeksOf([...mondays(...SIX_WEEKS), log('2027-03-16', { isDeload: true })]), 0);
  assert.equal(weeksOf(mondays('2027-02-01', '2027-02-08', '2027-02-22', '2027-03-01', '2027-03-08')), 3);
  // The current week may still be empty: it is not a full week.
  assert.equal(weeksOf(mondays('2027-03-08')), 1);
  assert.equal(weeksOf([]), null);
});

test('deloadSignal: suggested from 6 weeks or from 3 stalled exercises, with each reason', () => {
  assert.deepEqual(deloadSignal(mondays(...SIX_WEEKS), TODAY, 2), { suggested: true, reasons: ['weeks_without_deload'], weeksSinceDeload: 6 });
  assert.deepEqual(deloadSignal(mondays(...SIX_WEEKS), TODAY, 3).reasons, ['stalled_exercises', 'weeks_without_deload']);
  assert.deepEqual(deloadSignal(mondays('2027-03-08'), TODAY, 2), { suggested: false, reasons: [], weeksSinceDeload: 1 });
});

// ─── Cardio, Other and several sessions on one day ───────────────────

const cardio = (over: Record<string, unknown> = {}) => lift([20], { exerciseId: 'bike', muscleGroup: 'Cardio', ...over });
const sauna = () => lift([10], { exerciseId: 'sauna', muscleGroup: 'Other' });

test('weekRows: Cardio and Other give no hard sets; the session still counts', () => {
  assert.deepEqual(weekRows([log('2027-03-15', {}, cardio(), sauna())], TODAY, 1), [
    { week: '2027-W11', sessions: 1, deloadSessions: 0, daysTrained: 1, strengthSessions: 0, cardioSessions: 1, hardSets: {} },
  ]);
});

test('weekRows: sessions and deloadSessions count days; a normal session beside a deload keeps its hard sets', () => {
  const day = '2027-03-15';
  const rows = weekRows([log(day, { isDeload: true }), log(day, { id: `${day}_2` }), log(day, { id: `${day}_3`, isDeload: true })], TODAY, 1);
  assert.deepEqual(rows, [{ week: '2027-W11', sessions: 1, deloadSessions: 1, daysTrained: 1, strengthSessions: 3, cardioSessions: 0, hardSets: { Back: 2 } }]);
});

test('deloadSignal: a cardio-only week and a deload-marked cardio session do not change weeksSinceDeload', () => {
  const strength = mondays('2027-02-01', '2027-02-08', '2027-02-22', '2027-03-01', '2027-03-08');
  const extra = [
    // Alone in a week without strength work: it does not make a trained week.
    log('2027-02-15', {}, cardio()),
    // Beside strength work: it does not make a deload week.
    log('2027-03-09', { isDeload: true }, cardio()),
    log('2027-03-10', { isDeload: true }, sauna()),
  ];
  assert.equal(deloadSignal(strength, TODAY, 0).weeksSinceDeload, 3);
  assert.deepEqual(deloadSignal([...strength, ...extra], TODAY, 0), deloadSignal(strength, TODAY, 0));
  assert.equal(deloadSignal(extra, TODAY, 0).weeksSinceDeload, null);
});

test('a cardio session after a strength session of the day changes no hard set and no signal', () => {
  const strength = mondays(...SIX_WEEKS, '2027-03-15');
  const both = [...strength, log('2027-03-15', { id: '2027-03-15_2' }, cardio())];
  // The one difference: the cardio session is counted.
  const counted = weekRows(strength, TODAY, 6).map(row => (row.week === '2027-W11' ? { ...row, cardioSessions: 1 } : row));
  assert.deepEqual(weekRows(both, TODAY, 6), counted);
  assert.deepEqual(deloadSignal(both, TODAY, 0), deloadSignal(strength, TODAY, 0));
});
