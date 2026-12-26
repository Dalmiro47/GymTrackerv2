import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countSessionsInWeek, deloadDates, monthLogFlags, summarizeDeloads } from './deload';

// 2027-03-15 is a Monday.
const MONDAY = '2027-03-15';
const TUESDAY = '2027-03-16';

test('countSessionsInWeek: counts sessions, not days, from Monday to today', () => {
  const logs = [{ date: MONDAY }, { date: MONDAY }, { date: TUESDAY }, { date: '2027-03-14' }, { date: '2027-03-18' }];
  assert.equal(countSessionsInWeek(logs, new Date(2027, 2, 17)), 3);
});

test('deloadDates: each deload day once, oldest first', () => {
  const logs = [{ date: TUESDAY, isDeload: true }, { date: MONDAY, isDeload: true }, { date: MONDAY, isDeload: true }, { date: '2027-03-17' }];
  assert.deepEqual(deloadDates(logs), [MONDAY, TUESDAY]);
});

test('summarizeDeloads: two deload sessions on one day are one deload day', () => {
  const logs = [{ date: MONDAY, isDeload: true }, { date: MONDAY, isDeload: true }, { date: MONDAY }];
  assert.deepEqual(summarizeDeloads(logs, new Date(2027, 2, 15), new Date(2027, 2, 17)), { deloadDays: 1, restWeeks: 0, total: 1 });
});

test('monthLogFlags: one mark per day, a deload marks the day, one entry per session', () => {
  const logs = [{ date: MONDAY }, { date: MONDAY, isDeload: true }, { date: TUESDAY }, { date: TUESDAY }];
  assert.deepEqual(monthLogFlags(logs), {
    logged: [TUESDAY],
    deload: [MONDAY],
    sessions: [MONDAY, MONDAY, TUESDAY, TUESDAY],
  });
  assert.deepEqual(monthLogFlags([]), { logged: [], deload: [], sessions: [] });
});
