import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countRepeatStreak } from './repGoal';

const session = (date: string, reps: number) => ({ date, sets: [{ reps, weight: 40 }] });

// The caller passes the sessions before the open one only, so an earlier session of the same day counts.
test('countRepeatStreak: equal sessions of one day count once', () => {
  assert.equal(countRepeatStreak([session('2027-03-15', 8), session('2027-03-15', 8), session('2027-03-10', 8)]), 2);
  assert.equal(countRepeatStreak([session('2027-03-15', 8), session('2027-03-15', 8)]), 0);
  assert.equal(countRepeatStreak([session('2027-03-15', 8), session('2027-03-10', 9)]), 0);
  assert.equal(countRepeatStreak([]), 0);
  assert.equal(countRepeatStreak(undefined), 0);
});
