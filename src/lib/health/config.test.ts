import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SYNC_CONFIG,
  GROUP_FIELDS,
  HEALTH_GROUPS,
  LOOKBACK_DAYS,
  MIN_INTERVAL_MINUTES,
  buildConfigResponse,
  buildStatusUpdate,
  clampInt,
  dropsByGroup,
  groupsSucceeded,
  isFieldEnabled,
  parseSyncConfig,
  parseSyncProblems,
  parseSyncStatus,
  type HealthSyncConfig,
} from './config';
import type { Dropped, HealthEntry } from './ingest';

const NOW = new Date('2026-11-15T12:30:00+01:00');
const MINUTE = 60_000;
const at = (iso: string) => Date.parse(iso);

const config = (over: Partial<HealthSyncConfig> = {}): HealthSyncConfig => ({ ...DEFAULT_SYNC_CONFIG, ...over });

// ─── Groups ──────────────────────────────────────────────────────────

test('groups: the fields of each group, every field in exactly one group', () => {
  assert.deepEqual(GROUP_FIELDS, {
    activity: ['steps', 'activeKcal'],
    recovery: ['restingHr', 'hrvMs', 'respRate', 'vo2max', 'vo2maxAt'],
    sleep: ['sleepMin', 'sleepStartAt', 'sleepEndAt'],
    body: ['weightKg', 'bodyFatPct', 'weighInAt'],
  });
  const all = Object.values(GROUP_FIELDS).flat();
  assert.equal(new Set(all).size, all.length);
});

const TODAY = '2026-11-15';
const entry = (source: HealthEntry['source'], date: string, fields: HealthEntry['fields']): HealthEntry => ({ source, date, fields });

test('groupsSucceeded: a group succeeds when any entry has one of its fields', () => {
  assert.deepEqual(groupsSucceeded([], TODAY), []);
  assert.deepEqual(groupsSucceeded([entry('days', '2026-11-10', { steps: 0 })], TODAY), ['activity']);
  assert.deepEqual(
    groupsSucceeded(
      [entry('weighIn', '2026-11-14', { weightKg: 82, weighInAt: 1 }), entry('vo2max', '2026-11-13', { vo2max: 45, vo2maxAt: 1 })],
      TODAY,
    ),
    ['recovery', 'body'],
  );
});

test('groupsSucceeded: sleep needs sleepMin for Berlin today from the today block', () => {
  assert.deepEqual(groupsSucceeded([entry('today', TODAY, { sleepMin: 431 })], TODAY), ['sleep']);
  assert.deepEqual(groupsSucceeded([entry('today', TODAY, { sleepStartAt: 1, sleepEndAt: 2 })], TODAY), []);
  assert.deepEqual(groupsSucceeded([entry('today', '2026-11-14', { sleepMin: 431 })], TODAY), []);
  assert.deepEqual(groupsSucceeded([entry('yesterday', '2026-11-14', { sleepMin: 431 })], TODAY), []);
  assert.deepEqual(groupsSucceeded([entry('yesterday', TODAY, { sleepMin: 431 })], TODAY), []);
});

const drop = (field: string, reason: Dropped['reason'] = 'out_of_range'): Dropped => ({ field, reason });

test('dropsByGroup: a field drop goes to the group of the field', () => {
  const drops = ['today.steps', 'days[2].hrvMs', 'today.sleepStart', 'weighIn.weightKg', 'weighIn.at', 'vo2max.value', 'vo2max'].map(
    field => drop(field),
  );
  assert.deepEqual(dropsByGroup(drops, {}), {
    activity: [drops[0]],
    recovery: [drops[1], drops[5], drops[6]],
    sleep: [drops[2]],
    body: [drops[3], drops[4]],
  });
});

test('dropsByGroup: a dropped block goes to the groups it carried, or to all it may carry when that is unknown', () => {
  const badDate = drop('today.date', 'invalid_date');
  assert.deepEqual(dropsByGroup([badDate], { today: { date: 'x', sleepMin: '400', steps: '' } }), { sleep: [badDate] });
  assert.deepEqual(dropsByGroup([badDate], { today: {} }), { activity: [badDate], recovery: [badDate], sleep: [badDate] });

  const entryDate = drop('days[1].date', 'date_out_of_window');
  assert.deepEqual(dropsByGroup([entryDate], { days: [{ hrvMs: '40' }, { steps: '5', sleepMin: '1' }] }), { activity: [entryDate] });

  const tooMany = drop('days', 'too_many_entries');
  assert.deepEqual(dropsByGroup([tooMany], { days: [{ hrvMs: '40' }, null] }), { recovery: [tooMany] });
  assert.deepEqual(dropsByGroup([tooMany], { days: 'x' }), { activity: [tooMany], recovery: [tooMany] });
});

// ─── Config doc ──────────────────────────────────────────────────────

const DEFAULTS = {
  enabled: true,
  lookbackDays: 2,
  minIntervalMinutes: 180,
  groups: { activity: true, recovery: true, sleep: true, body: true },
};

test('config: a missing doc or one that is not an object gives the defaults', () => {
  for (const data of [undefined, null, 'x', 5, []]) assert.deepEqual(parseSyncConfig(data), DEFAULTS);
});

test('config: valid values are kept, with inclusive bounds', () => {
  const stored = {
    enabled: false,
    lookbackDays: 7,
    minIntervalMinutes: 0,
    groups: { activity: false, recovery: true, sleep: false, body: true },
  };
  assert.deepEqual(parseSyncConfig(stored), stored);
  assert.equal(parseSyncConfig({ lookbackDays: 2 }).lookbackDays, 2);
  assert.equal(parseSyncConfig({ minIntervalMinutes: 1440 }).minIntervalMinutes, 1440);
});

test('config: an invalid field falls back alone, the valid ones stay', () => {
  for (const lookbackDays of [1, 8, 2.5, '5', null, NaN]) {
    assert.deepEqual(parseSyncConfig({ lookbackDays, minIntervalMinutes: 60 }), { ...DEFAULTS, minIntervalMinutes: 60 });
  }
  for (const minIntervalMinutes of [-1, 1441, 1.5, '60', Infinity]) {
    assert.deepEqual(parseSyncConfig({ lookbackDays: 5, minIntervalMinutes }), { ...DEFAULTS, lookbackDays: 5 });
  }
  assert.equal(parseSyncConfig({ enabled: 'false' }).enabled, true);
  assert.deepEqual(parseSyncConfig({ groups: { sleep: false, body: 0 } }).groups, { ...DEFAULTS.groups, sleep: false });
  assert.deepEqual(parseSyncConfig({ groups: 'none' }).groups, DEFAULTS.groups);
});

test('isFieldEnabled: follows the group of the field, and enabled false turns all off', () => {
  const noSleep = config({ groups: { ...DEFAULTS.groups, sleep: false } });
  assert.equal(isFieldEnabled(noSleep, 'sleepStartAt'), false);
  assert.equal(isFieldEnabled(noSleep, 'steps'), true);
  const off = config({ enabled: false });
  for (const field of Object.values(GROUP_FIELDS).flat()) {
    assert.equal(isFieldEnabled(off, field), false);
    assert.equal(isFieldEnabled(DEFAULT_SYNC_CONFIG, field), true);
  }
});

// ─── Status doc ──────────────────────────────────────────────────────

test('status: reads the valid instants only', () => {
  assert.deepEqual(parseSyncStatus(undefined), {});
  assert.deepEqual(parseSyncStatus({ lastSuccessAt: 'x' }), {});
  assert.deepEqual(
    parseSyncStatus({ lastSuccessAt: { activity: 1000, recovery: '1000', sleep: NaN, body: 1e20, other: 5 } }),
    { activity: 1000 },
  );
});

test('status update: only the groups that succeeded or had drops, and drops as field and reason only', () => {
  const steps = { field: 'today.steps', reason: 'out_of_range' as const, value: 999999 };
  assert.deepEqual(buildStatusUpdate(['body', 'activity'], { activity: [steps], sleep: [steps] }, NOW), {
    lastSuccessAt: { activity: NOW.getTime(), body: NOW.getTime() },
    lastDropped: {
      activity: [{ field: 'today.steps', reason: 'out_of_range' }],
      sleep: [{ field: 'today.steps', reason: 'out_of_range' }],
      body: [],
    },
  });
});

test('status update: no empty map is ever written (it would erase the stored one)', () => {
  assert.equal(buildStatusUpdate([], {}, NOW), null);
  assert.deepEqual(buildStatusUpdate([], { sleep: [] }, NOW), null);
  assert.deepEqual(buildStatusUpdate([], { sleep: [drop('today.sleepMin')] }, NOW), {
    lastDropped: { sleep: [drop('today.sleepMin')] },
  });
});

test('clampInt: rounds and keeps the value inside the range', () => {
  assert.equal(clampInt(9, LOOKBACK_DAYS), 7);
  assert.equal(clampInt(0, LOOKBACK_DAYS), 2);
  assert.equal(clampInt(1441, MIN_INTERVAL_MINUTES), 1440);
  assert.equal(clampInt(59.6, MIN_INTERVAL_MINUTES), 60);
});

test('problems: reads what an ingest stored, per group, and the last error', () => {
  const stored = {
    ...buildStatusUpdate(['activity'], { sleep: [drop('today.sleepMin')] }, NOW),
    lastErrorCode: 'bad_json',
    lastErrorAt: 5,
  };
  assert.deepEqual(parseSyncProblems(stored), {
    dropped: [{ group: 'sleep', field: 'today.sleepMin', reason: 'out_of_range' }],
    lastError: { code: 'bad_json', at: 5 },
  });
});

test('problems: a missing doc or malformed values give none', () => {
  const none = { dropped: [], lastError: null };
  for (const data of [undefined, 'x', { lastDropped: [1], lastErrorCode: 5, lastErrorAt: 5 }, { lastErrorCode: 'bad_json', lastErrorAt: 'x' }]) {
    assert.deepEqual(parseSyncProblems(data), none);
  }
  assert.deepEqual(parseSyncProblems({ lastDropped: { sleep: ['x', { field: 1, reason: 'y' }], other: [drop('a')] } }), none);
});

// ─── due ─────────────────────────────────────────────────────────────

const due = (cfg: HealthSyncConfig, last: Parameters<typeof buildConfigResponse>[1], now = NOW) => {
  const { groups } = buildConfigResponse(cfg, last, now);
  return Object.fromEntries(HEALTH_GROUPS.map(g => [g, groups[g].due]));
};

test('response: never synced, defaults', () => {
  assert.deepEqual(buildConfigResponse(DEFAULT_SYNC_CONFIG, {}, NOW), {
    v: 1,
    enabled: true,
    lookbackDays: 2,
    minIntervalMinutes: 180,
    groups: {
      activity: { enabled: true, due: true, days: 2 },
      recovery: { enabled: true, due: true, days: 2 },
      sleep: { enabled: true, due: true },
      body: { enabled: true, due: true },
    },
  });
});

test('due: per group, true from exactly minIntervalMinutes on', () => {
  const now = NOW.getTime();
  assert.deepEqual(
    due(DEFAULT_SYNC_CONFIG, { activity: now - 180 * MINUTE, recovery: now - 180 * MINUTE + 1, sleep: now - MINUTE }),
    { activity: true, recovery: false, sleep: false, body: true },
  );
});

test('due: an interval of 0 is always due', () => {
  const now = NOW.getTime();
  assert.equal(due(config({ minIntervalMinutes: 0 }), { activity: now }).activity, true);
});

test('due: false for a disabled group, and for every group when enabled is false', () => {
  assert.deepEqual(due(config({ groups: { ...DEFAULTS.groups, sleep: false } }), {}), {
    activity: true,
    recovery: true,
    sleep: false,
    body: true,
  });
  assert.deepEqual(due(config({ enabled: false }), {}), { activity: false, recovery: false, sleep: false, body: false });
});

// ─── days ────────────────────────────────────────────────────────────

const days = (lookbackDays: number, last: number | undefined, now = NOW) =>
  buildConfigResponse(config({ lookbackDays }), { activity: last }, now).groups.activity.days;

test('days: never synced is the whole lookback', () => {
  assert.equal(days(7, undefined), 7);
  assert.equal(days(2, undefined), 2);
});

test('days: Berlin calendar days from the last success to today, both included, at least 2', () => {
  assert.equal(days(7, at('2026-11-15T12:00:00+01:00')), 2);
  assert.equal(days(7, at('2026-11-14T23:59:00+01:00')), 2);
  assert.equal(days(7, at('2026-11-13T23:59:00+01:00')), 3);
  assert.equal(days(7, at('2026-11-11T20:00:00+01:00')), 5, 'a gap of 4 days');
  assert.equal(days(7, at('2026-11-09T00:00:00+01:00')), 7);
});

test('days: a gap over the cap is the cap', () => {
  assert.equal(days(7, at('2026-11-01T12:00:00+01:00')), 7);
  assert.equal(days(4, at('2026-11-10T12:00:00+01:00')), 4);
  assert.equal(days(2, at('2026-11-10T12:00:00+01:00')), 2);
});

test('days: activity and recovery each use their own last success', () => {
  const { groups } = buildConfigResponse(
    config({ lookbackDays: 7 }),
    { activity: at('2026-11-15T09:00:00+01:00'), recovery: at('2026-11-12T09:00:00+01:00') },
    NOW,
  );
  assert.equal(groups.activity.days, 2);
  assert.equal(groups.recovery.days, 4);
  assert.deepEqual(Object.keys(groups.sleep), ['enabled', 'due']);
  assert.deepEqual(Object.keys(groups.body), ['enabled', 'due']);
});

test('days: the count uses the Berlin day, not the UTC day', () => {
  // 23:30 UTC on Nov 12 is 00:30 on Nov 13 in Berlin.
  assert.equal(days(7, at('2026-11-12T23:30:00Z')), 3);
});

test('days: correct across both clock changes', () => {
  // Clocks go forward on 2026-03-29 (a 23-hour day): 23h40 of elapsed time touch 3 days.
  assert.equal(days(7, at('2026-03-28T23:30:00+01:00'), new Date('2026-03-30T00:10:00+02:00')), 3);
  assert.equal(days(7, at('2026-03-26T12:00:00+01:00'), new Date('2026-03-30T00:10:00+02:00')), 5);
  // Clocks go back on 2026-10-25 (a 25-hour day): 48h45 of elapsed time touch only 2 days.
  assert.equal(days(7, at('2026-10-24T00:05:00+02:00'), new Date('2026-10-25T23:50:00+01:00')), 2);
  assert.equal(days(7, at('2026-10-23T23:50:00+02:00'), new Date('2026-10-26T00:05:00+01:00')), 4);
});
