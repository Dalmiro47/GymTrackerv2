import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SESSIONS_PER_DAY,
  MAX_SESSION_SEQ,
  buildSessionId,
  claimSessionId,
  compareSessionIds,
  isUnstoredLaterSession,
  nextSessionId,
  parseSessionId,
  pickSession,
  sessionDay,
  sessionIdsOfDay,
  sessionLabels,
  sessionRow,
  sessionsBefore,
} from './sessionId';

const DAY = '2027-03-15';

test('the two limits: creation, and the fixed maximum of ids and reads', () => {
  assert.equal(MAX_SESSIONS_PER_DAY, 5);
  assert.equal(MAX_SESSION_SEQ, 5);
});

test('parseSessionId: the day is session 1, _2 to _5 are the later ones', () => {
  assert.deepEqual(parseSessionId(DAY), { day: DAY, seq: 1 });
  assert.deepEqual(parseSessionId(`${DAY}_2`), { day: DAY, seq: 2 });
  assert.deepEqual(parseSessionId(`${DAY}_5`), { day: DAY, seq: 5 });
  for (const bad of [`${DAY}_1`, `${DAY}_6`, `${DAY}_0`, `${DAY}_02`, `${DAY}_`, `${DAY}-2`, '2027-02-30', '2027-02-30_2', '2027-3-15', '', 'x', null, 5]) {
    assert.equal(parseSessionId(bad), null, `${String(bad)} should not parse`);
  }
});

test('buildSessionId and sessionDay: the inverse of parsing; a value that is no session id keeps itself as its day', () => {
  assert.equal(buildSessionId(DAY, 1), DAY);
  assert.equal(buildSessionId(DAY, 3), `${DAY}_3`);
  for (const [day, seq] of [[DAY, 0], [DAY, 6], [DAY, 1.5], ['2027-02-30', 1]] as const) {
    assert.throws(() => buildSessionId(day, seq));
  }
  assert.equal(sessionDay(`${DAY}_4`), DAY);
  assert.equal(sessionDay(DAY), DAY);
  assert.equal(sessionDay('other-id'), 'other-id');
});

test('compareSessionIds: by day, then by sequence', () => {
  const ids = ['2027-03-16', `${DAY}_2`, '2027-03-14_5', DAY, `${DAY}_5`];
  assert.deepEqual(ids.sort(compareSessionIds), ['2027-03-14_5', DAY, `${DAY}_2`, `${DAY}_5`, '2027-03-16']);
  assert.equal(compareSessionIds(DAY, DAY), 0);
});

test('nextSessionId: follows the highest number of the day, also after a gap', () => {
  assert.equal(nextSessionId(DAY, []), DAY);
  assert.equal(nextSessionId(DAY, ['2027-03-14_5']), DAY);
  assert.equal(nextSessionId(DAY, [DAY]), `${DAY}_2`);
  assert.equal(nextSessionId(DAY, [`${DAY}_3`, DAY]), `${DAY}_4`);
  assert.equal(nextSessionId(DAY, [`${DAY}_2`]), `${DAY}_3`);
  assert.equal(nextSessionId(DAY, [`${DAY}_5`]), null);
});

test('nextSessionId: limit 1 allows the first session only; a limit over the fixed maximum is the maximum', () => {
  assert.equal(nextSessionId(DAY, [], 1), DAY);
  assert.equal(nextSessionId(DAY, [DAY], 1), null);
  assert.equal(nextSessionId(DAY, [`${DAY}_5`], 9), null);
  // A stored later session still parses at any limit.
  assert.deepEqual(parseSessionId(`${DAY}_2`), { day: DAY, seq: 2 });
});

test('sessionsBefore: the sessions before the given one, newest first; a log with no id counts by its date', () => {
  const logs = [{ id: '2027-03-14' }, { id: `${DAY}_2` }, { date: '2027-03-10' }, { id: DAY }, { id: `${DAY}_3` }, { id: '2027-03-16' }];
  assert.deepEqual(sessionsBefore(logs, `${DAY}_2`), [{ id: DAY }, { id: '2027-03-14' }, { date: '2027-03-10' }]);
  assert.deepEqual(sessionsBefore(logs, DAY), [{ id: '2027-03-14' }, { date: '2027-03-10' }]);
});

test('sessionIdsOfDay: every id a day can hold, in order', () => {
  assert.deepEqual(sessionIdsOfDay(DAY), [DAY, `${DAY}_2`, `${DAY}_3`, `${DAY}_4`, `${DAY}_5`]);
});

test('pickSession: the wanted session when the day has it, else the last one', () => {
  const ids = [DAY, `${DAY}_2`];
  assert.equal(pickSession(ids, null), `${DAY}_2`);
  assert.equal(pickSession(ids, DAY), DAY);
  assert.equal(pickSession(ids, `${DAY}_4`), `${DAY}_2`);
  assert.equal(pickSession([`${DAY}_3`, DAY], null), `${DAY}_3`);
  assert.equal(pickSession([], DAY), null);
});

test('isUnstoredLaterSession: a later number the day does not hold yet', () => {
  assert.equal(isUnstoredLaterSession(DAY, []), false);
  assert.equal(isUnstoredLaterSession(`${DAY}_2`, [DAY]), true);
  assert.equal(isUnstoredLaterSession(`${DAY}_2`, [DAY, `${DAY}_2`]), false);
});

test('sessionRow: no session no row; one session only "+"; two or more buttons and "+"', () => {
  assert.deepEqual(sessionRow(DAY, [], DAY), { buttons: [], canAdd: false });
  assert.deepEqual(sessionRow(DAY, [DAY], DAY), { buttons: [], canAdd: true });
  assert.deepEqual(sessionRow(DAY, [DAY, `${DAY}_2`], `${DAY}_2`), { buttons: [DAY, `${DAY}_2`], canAdd: true });
  // The stored ids of the day shown before are not this day's.
  assert.deepEqual(sessionRow('2027-03-16', [DAY, `${DAY}_2`], null), { buttons: [], canAdd: false });
});

test('sessionRow: an unsaved new session has its button and hides "+"', () => {
  assert.deepEqual(sessionRow(DAY, [DAY], `${DAY}_2`), { buttons: [DAY, `${DAY}_2`], canAdd: false });
});

test('sessionRow: no "+" at the limit, and stored sessions still show at any limit', () => {
  assert.deepEqual(sessionRow(DAY, sessionIdsOfDay(DAY), DAY), { buttons: sessionIdsOfDay(DAY), canAdd: false });
  assert.deepEqual(sessionRow(DAY, [`${DAY}_5`], `${DAY}_5`), { buttons: [], canAdd: false });
  assert.deepEqual(sessionRow(DAY, [DAY], DAY, 1), { buttons: [], canAdd: false });
  assert.deepEqual(sessionRow(DAY, [DAY, `${DAY}_2`], DAY, 1), { buttons: [DAY, `${DAY}_2`], canAdd: false });
});

test('claimSessionId: the next free number, never another session, null when the day is full', () => {
  const stored = (id: string, ...rows: string[]) => ({ id, exercises: rows.map(row => ({ id: row })) });
  assert.equal(claimSessionId(DAY, [], ['a']), DAY);
  assert.equal(claimSessionId(DAY, [stored(DAY, 'x')], ['a']), `${DAY}_2`);
  assert.equal(claimSessionId(DAY, [stored(`${DAY}_3`, 'x')], ['a']), `${DAY}_4`);
  assert.equal(claimSessionId(DAY, sessionIdsOfDay(DAY).map(id => stored(id, 'x')), ['a']), null);
  // No rows on either side is no proof that a session is ours.
  assert.equal(claimSessionId(DAY, [{ id: DAY }], []), `${DAY}_2`);
});

test('claimSessionId: a stored session that shares a row id is this one (the reply to an earlier try was lost)', () => {
  const stored = [{ id: DAY, exercises: [{ id: 'x' }] }, { id: `${DAY}_2`, exercises: [{ id: 'a' }, { id: 'b' }] }];
  assert.equal(claimSessionId(DAY, stored, ['b', 'c']), `${DAY}_2`);
});

const ROUTINES = [{ id: 'u', name: 'Upper A (Chest/Shoulders/Triceps)' }, { id: 'c', name: 'Cardio' }];
const numbered = (n: number) => `Session ${n}`;

test('sessionLabels: the routine name; "Session {n}" by position only for a session with no routine', () => {
  assert.deepEqual(
    sessionLabels([{ routineId: 'u' }, {}, { routineId: 'c' }, { routineId: null, routineName: null }], ROUTINES, numbered),
    ['Upper A (Chest/Shoulders/Triceps)', 'Session 2', 'Cardio', 'Session 4'],
  );
  assert.deepEqual(sessionLabels([], ROUTINES, numbered), []);
});

test('sessionLabels: a repeated routine gets its count from the second one on', () => {
  assert.deepEqual(
    sessionLabels([{ routineId: 'c' }, { routineId: 'u' }, { routineId: 'c' }, { routineId: 'c' }], ROUTINES, numbered),
    ['Cardio', 'Upper A (Chest/Shoulders/Triceps)', 'Cardio 2', 'Cardio 3'],
  );
});

test('sessionLabels: the current name of the routine, else the name stored in the log', () => {
  assert.deepEqual(
    sessionLabels(
      [{ routineId: 'c', routineName: 'Old cardio name' }, { routineId: 'gone', routineName: 'Deleted routine' }, { routineId: 'gone' }],
      ROUTINES,
      numbered,
    ),
    ['Cardio', 'Deleted routine', 'Session 3'],
  );
});
