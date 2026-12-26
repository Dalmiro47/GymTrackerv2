import { test } from 'node:test';
import assert from 'node:assert/strict';
import { givesHardSets, sessionKind } from './sessionKind';

const ex = (muscleGroup: string | undefined, performed?: boolean) => ({ muscleGroup, performed });

test('sessionKind: strength with one performed exercise outside Cardio and Other, else cardio, else other', () => {
  assert.equal(sessionKind([ex('Back')]), 'strength');
  assert.equal(sessionKind([ex('Cardio'), ex('Chest')]), 'strength');
  // No muscle group is an older log: it stays a strength session.
  assert.equal(sessionKind([ex(undefined)]), 'strength');
  assert.equal(sessionKind([ex('Cardio'), ex('Other')]), 'cardio');
  assert.equal(sessionKind([ex('Other')]), 'other');
  // A planned exercise does not count.
  assert.equal(sessionKind([ex('Chest', false), ex('Cardio', true)]), 'cardio');
  assert.equal(sessionKind([ex('Chest', false)]), 'other');
  assert.equal(sessionKind(undefined), 'other');
});

test('givesHardSets: every muscle group but Cardio and Other', () => {
  assert.deepEqual(['Chest', 'Unknown', 'Cardio', 'Other'].map(givesHardSets), [true, true, false, false]);
});
