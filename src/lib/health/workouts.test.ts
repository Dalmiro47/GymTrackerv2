import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealthIngestHandler, type HealthWriteDb } from './handler';
import {
  MAX_WORKOUTS_PER_DAY,
  WORKOUTS_FROM,
  buildWorkout,
  buildWorkoutDays,
  checkWorkout,
  checkWorkouts,
  createWorkoutReader,
  hrBandsPct,
  parseHeartRateLine,
  type HeartRateSample,
  type Workout,
} from './workouts';

// Every value below is invented. Export lines follow the Apple Health export.xml format.

const WATCH = '&lt;&lt;HKDevice: 0x1&gt;, name:Apple Watch, manufacturer:Apple Inc., model:Watch, hardware:Watch0,0&gt;';
const HR_TYPE = 'HKQuantityTypeIdentifierHeartRate';
const ms = (iso: string) => Date.parse(iso);

type ZoneInput = { min?: number; max?: number; durationMin: number };
type BlockOptions = {
  type?: string;
  start?: string;
  end?: string;
  durationMin?: number;
  durationUnit?: string;
  device?: string | null;
  indoor?: string | null;
  distance?: [number, string] | null;
  basal?: number | null;
  hr?: [number, number] | null;
  zones?: ZoneInput[] | null;
  /** More lines inside the block. */
  extra?: string[];
};

const ZONES: ZoneInput[] = [
  { max: 100, durationMin: 4 },
  { min: 100, max: 110, durationMin: 3 },
  { min: 110, max: 120, durationMin: 2 },
  { min: 120, max: 130, durationMin: 1 },
  { min: 130, durationMin: 0 },
];

const zoneGroup = (zones: ZoneInput[], type = HR_TYPE, unit = 'count/min') => [
  `  <WorkoutZoneGroup type="${type}" source="anything" unit="${unit}">`,
  ...zones.map(z => {
    const limits = `${z.min === undefined ? '' : `minimum="${z.min}" `}${z.max === undefined ? '' : `maximum="${z.max}" `}`;
    return `   <WorkoutZone ${limits}duration="${z.durationMin}" durationUnit="min"/>`;
  }),
  '  </WorkoutZoneGroup>',
];

/** One <Workout> block of ten minutes by default, one line per element. */
function block(o: BlockOptions = {}): string[] {
  const start = o.start ?? '2026-12-28 10:00:00 +0100';
  const end = o.end ?? '2026-12-28 10:10:00 +0100';
  const device = o.device === null ? '' : ` device="${o.device ?? WATCH}"`;
  const stat = (type: string, attrs: string) => `  <WorkoutStatistics type="${type}" startDate="${start}" endDate="${end}" ${attrs}/>`;
  const distance = o.distance === undefined ? ([0.8, 'km'] as const) : o.distance;
  const basal = o.basal === undefined ? 12.34 : o.basal;
  const hr = o.hr === undefined ? ([104.6, 126] as const) : o.hr;
  const zones = o.zones === undefined ? ZONES : o.zones;
  return [
    ` <Workout workoutActivityType="${o.type ?? 'HKWorkoutActivityTypeWalking'}" duration="${o.durationMin ?? 10}" ` +
      `durationUnit="${o.durationUnit ?? 'min'}" sourceName="Test Watch" sourceVersion="1"${device} creationDate="${end}" ` +
      `startDate="${start}" endDate="${end}">`,
    ...(o.indoor === null ? [] : [`  <MetadataEntry key="HKIndoorWorkout" value="${o.indoor ?? '0'}"/>`]),
    stat('HKQuantityTypeIdentifierActiveEnergyBurned', 'sum="40.06" unit="kcal"'),
    ...(basal === null ? [] : [stat('HKQuantityTypeIdentifierBasalEnergyBurned', `sum="${basal}" unit="kcal"`)]),
    ...(distance === null ? [] : [stat('HKQuantityTypeIdentifierDistanceWalkingRunning', `sum="${distance[0]}" unit="${distance[1]}"`)]),
    ...(hr === null ? [] : [stat(HR_TYPE, `average="${hr[0]}" minimum="80" maximum="${hr[1]}" unit="count/min"`)]),
    ...(zones === null ? [] : zoneGroup(zones)),
    ...(o.extra ?? []),
    ' </Workout>',
  ];
}

const pause = (type: 'Pause' | 'Resume', at: string) => `  <WorkoutEvent type="HKWorkoutEventType${type}" date="${at}"/>`;

function read(lines: string[]) {
  const reader = createWorkoutReader();
  const taken = lines.map(text => reader.push(text));
  reader.finish();
  return { workouts: reader.workouts, unreadable: reader.unreadable(), taken };
}

const START = ms('2026-12-28T10:00:00+01:00');
/** Samples as [seconds after 10:00:00, bpm, span in seconds]. */
const samples = (list: [number, number, number?][], base = START): HeartRateSample[] =>
  list.map(([at, bpm, span = 0]) => ({ startMs: base + at * 1000, endMs: base + (at + span) * 1000, bpm }));

function built(o: BlockOptions = {}, hr: HeartRateSample[] = []) {
  const { workouts, unreadable } = read(block(o));
  assert.equal(unreadable, 0);
  assert.equal(workouts.length, 1);
  return buildWorkout(workouts[0], hr);
}

function workoutOf(o: BlockOptions = {}, hr: HeartRateSample[] = []): Workout {
  const result = built(o, hr);
  assert.ok(result.ok, JSON.stringify(result));
  return result.workout;
}

const reasonOf = (o: BlockOptions, hr: HeartRateSample[] = []) => {
  const result = built(o, hr);
  return result.ok ? null : result.reason;
};

const VALID: Workout = {
  type: 'walking',
  indoor: false,
  startAt: START,
  endAt: START + 600_000,
  durationSec: 600,
  distanceM: 800,
  activeKcal: 40.1,
  totalKcal: 52.4,
  avgHr: 105,
  maxHr: 126,
  hrBands: { '104': 300, '115': 60 },
  zones: [
    { max: 100, sec: 240 },
    { min: 100, max: 110, sec: 180 },
    { min: 110, max: 120, sec: 120 },
    { min: 120, max: 130, sec: 60 },
    { min: 130, sec: 0 },
  ],
};
const DAY = '2026-12-28';
const check = (over: Record<string, unknown>, ymd = DAY) => checkWorkout({ ...VALID, ...over }, ymd);
const without = (key: keyof Workout) => {
  const copy: Record<string, unknown> = { ...VALID };
  delete copy[key];
  return checkWorkout(copy, DAY);
};

// ─── Reading the block ───────────────────────────────────────────────

test('read: a full block gives every stored field', () => {
  const workout = workoutOf({}, samples([[0, 104], [5, 104], [10, 115]]));
  assert.deepEqual(workout, { ...VALID, hrBands: { '104': 10, '115': 30 } });
  assert.equal(checkWorkout(workout, DAY), null);
});

test('read: the reader takes the lines of the block only, nested Records included', () => {
  const nested = `  <Record type="${HR_TYPE}" sourceName="T" device="${WATCH}" unit="count/min" startDate="2026-12-28 10:00:01 +0100" endDate="2026-12-28 10:00:01 +0100" value="99"/>`;
  const outside = ' <Record type="HKQuantityTypeIdentifierStepCount" value="1"/>';
  const lines = [outside, ...block({ extra: [nested] }), outside];
  const { taken, workouts } = read(lines);
  assert.deepEqual(taken, [false, ...lines.slice(1, -1).map(() => true), false]);
  assert.equal(workouts.length, 1);
});

test('read: a self-closing workout does not swallow the lines after it', () => {
  const line =
    ` <Workout workoutActivityType="HKWorkoutActivityTypeYoga" duration="10" durationUnit="min" sourceName="T" device="${WATCH}" ` +
    'startDate="2026-12-28 10:00:00 +0100" endDate="2026-12-28 10:10:00 +0100"/>';
  const { taken, workouts } = read([line, ' <Record type="x"/>']);
  assert.deepEqual(taken, [true, false]);
  const result = buildWorkout(workouts[0], []);
  assert.deepEqual(result, { ok: true, workout: { type: 'yoga', startAt: START, endAt: START + 600_000, durationSec: 600 } });
});

test('read: values inside a WorkoutActivity or a WorkoutRoute never replace those of the workout', () => {
  const workout = workoutOf({
    extra: [
      '  <WorkoutActivity uuid="0" startDate="2026-12-28 10:00:00 +0100">',
      `   <WorkoutStatistics type="${HR_TYPE}" average="1" maximum="2" unit="count/min"/>`,
      '   <WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" sum="9999" unit="kcal"/>',
      ...zoneGroup([{ max: 50, durationMin: 1 }]),
      '  </WorkoutActivity>',
      '  <WorkoutRoute sourceName="T">',
      '   <MetadataEntry key="HKIndoorWorkout" value="1"/>',
      '   <FileReference path="/x.gpx"/>',
      '  </WorkoutRoute>',
    ],
  });
  assert.deepEqual([workout.avgHr, workout.activeKcal, workout.indoor, workout.zones], [105, 40.1, false, VALID.zones]);
});

test('read: an unclosed block and a bad date or duration are unreadable', () => {
  const unclosed = read(block().slice(0, -1));
  assert.deepEqual([unclosed.unreadable, unclosed.workouts.length], [1, 0]);
  const reopened = read([...block().slice(0, -1), ...block()]);
  assert.deepEqual([reopened.unreadable, reopened.workouts.length], [1, 1]);
  assert.equal(read(block({ start: 'yesterday' })).unreadable, 1);
  assert.equal(read(block({ durationMin: Number.NaN })).unreadable, 1);
});

test('read: indoor is true for 1, false for 0 and absent when the key is missing', () => {
  assert.equal(workoutOf({ indoor: '1' }).indoor, true);
  assert.equal(workoutOf({ indoor: '0' }).indoor, false);
  assert.equal('indoor' in workoutOf({ indoor: null }), false);
});

test('read: an unknown type is kept without the Apple prefix; a name that is not one is invalid', () => {
  assert.equal(workoutOf({ type: 'HKWorkoutActivityTypeMadeUpSport2' }).type, 'madeUpSport2');
  assert.equal(reasonOf({ type: 'HKWorkoutActivityTypeBad name' }), 'bad_type');
  assert.equal(reasonOf({ type: 'SomethingElse' }), 'bad_type');
});

test('read: distance in km or m becomes whole metres; an unexpected unit is invalid, never guessed', () => {
  assert.equal(workoutOf({ distance: [1.2346, 'km'] }).distanceM, 1235);
  assert.equal(workoutOf({ distance: [750, 'm'] }).distanceM, 750);
  assert.equal('distanceM' in workoutOf({ distance: null }), false);
  assert.equal(reasonOf({ distance: [1, 'furlong'] }), 'bad_unit');
  assert.equal(reasonOf({ durationUnit: 'hr' }), 'bad_unit');
  const kj = '  <WorkoutStatistics type="HKQuantityTypeIdentifierBasalEnergyBurned" sum="50" unit="kJ"/>';
  assert.equal(reasonOf({ basal: null, extra: [kj] }), 'bad_unit');
});

test('read: no basal means no total kcal; no heart rate means neither average nor max', () => {
  const workout = workoutOf({ basal: null, hr: null, zones: null });
  assert.deepEqual(
    ['totalKcal', 'avgHr', 'maxHr', 'hrBands', 'zones'].filter(key => key in workout),
    [],
  );
  assert.equal(workout.activeKcal, 40.1);
});

// ─── Heart rate lines and bands ──────────────────────────────────────

const hrLine = (o: { type?: string; device?: string; unit?: string; value?: string; start?: string } = {}) => {
  const start = o.start ?? '2026-12-28 10:00:05 +0100';
  return (
    ` <Record type="${o.type ?? HR_TYPE}" sourceName="T" device="${o.device ?? WATCH}" unit="${o.unit ?? 'count/min'}" ` +
    `startDate="${start}" endDate="${start}" value="${o.value ?? '112'}">`
  );
};

test('heart rate line: a Watch sample is read; another type or device is not, and a bad value is unreadable', () => {
  assert.deepEqual(parseHeartRateLine(hrLine()), { startMs: START + 5000, endMs: START + 5000, bpm: 112 });
  assert.equal(parseHeartRateLine(hrLine({ type: 'HKQuantityTypeIdentifierRestingHeartRate' })), null);
  assert.equal(parseHeartRateLine(hrLine({ device: 'name:Band, model:Band 1' })), null);
  assert.equal(parseHeartRateLine(hrLine({ value: '' })), 'unreadable');
  assert.equal(parseHeartRateLine(hrLine({ start: 'x' })), 'unreadable');
  assert.equal(parseHeartRateLine(hrLine({ unit: 'count/s' })), 'unreadable');
});

const bandsOf = (list: [number, number, number?][], o: BlockOptions = {}) => workoutOf(o, samples(list)).hrBands;

test('bands: whole bpm, a non-integer reading is rounded down; 115 and 120 have their own band', () => {
  assert.deepEqual(bandsOf([[0, 114.9], [10, 115], [20, 119.9], [30, 120], [40, 121]]), {
    '114': 10, '115': 10, '119': 10, '120': 10, '121': 30,
  });
});

test('bands: a sample counts until the next one, at most 30 s', () => {
  assert.deepEqual(bandsOf([[0, 100], [30, 101], [61, 102], [100, 103]]), { '100': 30, '101': 30, '102': 30, '103': 30 });
});

test('bands: the last sample stops at the end of the workout; samples outside the window never count', () => {
  assert.deepEqual(bandsOf([[-10, 90], [590, 100], [601, 95]]), { '100': 10 });
});

test('bands: a record spanning more than 30 s enters no band, and it ends the sample before it', () => {
  assert.deepEqual(bandsOf([[0, 100], [10, 110, 480], [500, 101]]), { '100': 10, '101': 30 });
  assert.deepEqual(bandsOf([[0, 100, 30]]), { '100': 30 });
  assert.equal(workoutOf({}, samples([[0, 110, 600]])).hrBands, undefined);
});

test('bands: time in a pause does not count, resumed or not', () => {
  const resumed = [pause('Pause', '2026-12-28 10:00:10 +0100'), pause('Resume', '2026-12-28 10:00:40 +0100')];
  assert.deepEqual(bandsOf([[0, 100], [20, 101], [30, 102], [50, 103]], { durationMin: 9.5, extra: resumed, zones: null }), {
    '100': 10, '102': 10, '103': 30,
  });
  const open = [pause('Pause', '2026-12-28 10:00:10 +0100')];
  assert.deepEqual(bandsOf([[0, 100], [20, 101]], { durationMin: 1 / 6, extra: open, zones: null }), { '100': 10 });
});

test('bands: no sample gives no hrBands key; a reading outside 25 to 250 is invalid', () => {
  assert.equal('hrBands' in workoutOf({}, []), false);
  assert.equal(reasonOf({}, samples([[0, 24]])), 'bad_bands');
  assert.equal(reasonOf({}, samples([[0, 251]])), 'bad_bands');
  assert.deepEqual(bandsOf([[0, 25], [10, 250.9]]), { '25': 10, '250': 30 });
});

test('hrBandsPct: the bands over the duration as a whole percent, 0 without bands', () => {
  assert.equal(hrBandsPct(VALID), 60);
  assert.equal(hrBandsPct({ ...VALID, hrBands: undefined }), 0);
});

// ─── Zones ───────────────────────────────────────────────────────────

test('zones: five entries in order, any source, no limit where the export has none; none without a group', () => {
  assert.deepEqual(workoutOf().zones, VALID.zones);
  const capped = [...ZONES.slice(0, 4), { min: 130, max: 180, durationMin: 0 }];
  assert.deepEqual(workoutOf({ zones: capped }).zones?.[4], { min: 130, max: 180, sec: 0 });
  assert.equal('zones' in workoutOf({ zones: null }), false);
});

test('zones: a group of another type is ignored; two heart rate groups are invalid', () => {
  const power = zoneGroup([{ max: 100, durationMin: 5 }], 'HKQuantityTypeIdentifierRunningPower', 'W');
  assert.deepEqual(workoutOf({ extra: power }).zones, VALID.zones);
  assert.equal('zones' in workoutOf({ zones: null, extra: power }), false);
  assert.equal(reasonOf({ extra: zoneGroup(ZONES) }), 'zones_group');
  assert.equal(reasonOf({ zones: null, extra: zoneGroup(ZONES, HR_TYPE, 'count/s') }), 'bad_unit');
});

test('zones: a wrong count, limits that overlap, fall or are missing inside, and a sum too high are invalid', () => {
  assert.equal(reasonOf({ zones: ZONES.slice(0, 4) }), 'zones_count');
  assert.equal(reasonOf({ zones: [...ZONES, { min: 140, durationMin: 0 }] }), 'zones_count');
  const zone = (i: number, over: Partial<ZoneInput>) => ZONES.map((z, k) => (k === i ? { ...z, ...over } : z));
  assert.equal(reasonOf({ zones: zone(2, { min: 109 }) }), 'zones_limits');
  assert.equal(reasonOf({ zones: zone(2, { min: 120 }) }), 'zones_limits');
  assert.equal(reasonOf({ zones: zone(1, { min: undefined }) }), 'zones_limits');
  assert.equal(reasonOf({ zones: zone(3, { max: undefined }) }), 'zones_limits');
  assert.equal(reasonOf({ zones: zone(0, { min: 0 }) }), 'zones_limits');
  assert.equal(reasonOf({ zones: zone(1, { min: 100.5 }) }), 'zones_limits');
  // The zones hold 600 s of a 600 s workout: 5 s more pass, 6 s more do not.
  assert.equal(reasonOf({ zones: zone(4, { durationMin: 5 / 60 }) }), null);
  assert.equal(reasonOf({ zones: zone(4, { durationMin: 6 / 60 }) }), 'zones_sum');
});

test('zones: five zones that add up to 0 seconds are no data, so the key is left out; a bad group still refuses', () => {
  const none = ZONES.map(z => ({ ...z, durationMin: 0 }));
  const workout = workoutOf({ zones: none });
  assert.equal('zones' in workout, false);
  assert.equal(checkWorkout(workout, DAY), null);
  assert.equal(reasonOf({ zones: none.slice(1) }), 'zones_count');
  assert.equal(reasonOf({ zones: none.map((z, i) => (i === 2 ? { ...z, min: 109 } : z)) }), 'zones_limits');
  assert.equal(check({ zones: VALID.zones!.map(z => ({ ...z, sec: 0 })) }), 'zones_empty');
  assert.equal(check({ zones: VALID.zones!.map((z, i) => ({ ...z, sec: i === 0 ? 1 : 0 })) }), null);
});

// ─── The validator ───────────────────────────────────────────────────

test('validator: a valid workout passes, also with the optional keys left out', () => {
  assert.equal(check({}), null);
  for (const key of ['indoor', 'distanceM', 'totalKcal', 'hrBands', 'zones'] as const) assert.equal(without(key), null, key);
});

test('validator: a value that is not an object, an unknown key and a missing required key are refused', () => {
  for (const value of [null, [], 'x', 3]) assert.equal(checkWorkout(value, DAY), 'not_an_object');
  assert.equal(check({ route: [] }), 'unknown_key');
  assert.equal(check({ indoor: undefined }), 'bad_indoor');
  assert.equal(without('type'), 'bad_type');
  assert.equal(without('startAt'), 'bad_time');
  assert.equal(without('durationSec'), 'bad_duration');
});

test('validator: every field has its limits', () => {
  const cases: [Record<string, unknown>, string | null][] = [
    [{ type: 'Walking' }, 'bad_type'],
    [{ type: 'w' }, 'bad_type'],
    [{ type: 'a'.repeat(51) }, 'bad_type'],
    [{ type: 'a'.repeat(50) }, null],
    [{ indoor: 'unknown' }, 'bad_indoor'],
    [{ endAt: START }, 'bad_time'],
    [{ startAt: START + 0.5 }, 'bad_time'],
    [{ startAt: String(START) }, 'bad_time'],
    [{ durationSec: 0 }, 'bad_duration'],
    [{ durationSec: 599.5 }, 'bad_duration'],
    [{ durationSec: 603 }, null],
    [{ durationSec: 604 }, 'bad_duration'],
    [{ endAt: START + 90_000_000, durationSec: 86_401 }, 'bad_duration'],
    [{ distanceM: -1 }, 'bad_distance'],
    [{ distanceM: 300_000 }, null],
    [{ distanceM: 300_001 }, 'bad_distance'],
    [{ distanceM: 1.5 }, 'bad_distance'],
    [{ activeKcal: -0.1 }, 'bad_kcal'],
    [{ activeKcal: 40.12 }, 'bad_kcal'],
    [{ activeKcal: 60 }, 'bad_kcal'],
    [{ totalKcal: 10_000.1 }, 'bad_kcal'],
    [{ activeKcal: undefined }, 'bad_kcal'],
    [{ avgHr: 24 }, 'bad_hr'],
    [{ maxHr: 251 }, 'bad_hr'],
    [{ maxHr: 104 }, 'bad_hr'],
    [{ avgHr: 105.5 }, 'bad_hr'],
    [{ hrBands: [] }, 'bad_bands'],
    [{ hrBands: {} }, 'bad_bands'],
    [{ hrBands: { '24': 1 } }, 'bad_bands'],
    [{ hrBands: { '251': 1 } }, 'bad_bands'],
    [{ hrBands: { '0100': 1 } }, 'bad_bands'],
    [{ hrBands: { '100.5': 1 } }, 'bad_bands'],
    [{ hrBands: { '100': 0 } }, 'bad_bands'],
    [{ hrBands: { '100': 1.5 } }, 'bad_bands'],
    [{ hrBands: { '100': 300, '101': 302 } }, null],
    [{ hrBands: { '100': 300, '101': 303 } }, 'bands_sum'],
    [{ zones: {} }, 'zones_count'],
    [{ zones: [...VALID.zones!.slice(0, 4), { min: 130, sec: 0.5 }] }, 'bad_zone'],
    [{ zones: [...VALID.zones!.slice(0, 4), { min: 130, sec: 0, name: 'z5' }] }, 'bad_zone'],
  ];
  for (const [over, expected] of cases) assert.equal(check(over), expected, JSON.stringify(over));
});

test('validator: only one of average and max heart rate is refused, and so is a total without active kcal', () => {
  assert.equal(without('avgHr'), 'bad_hr');
  assert.equal(without('maxHr'), 'bad_hr');
  assert.equal(without('activeKcal'), 'bad_kcal');
});

test('validator: the start is on the Berlin day, in winter and in summer; crossing midnight is fine', () => {
  const at = (iso: string) => ({ startAt: ms(iso), endAt: ms(iso) + 600_000 });
  assert.equal(check(at('2026-12-28T23:00:00Z')), 'wrong_day');
  assert.equal(check(at('2026-12-28T23:00:00Z'), '2026-12-29'), null);
  assert.equal(check(at('2026-07-01T22:00:00Z'), '2026-07-02'), null);
  assert.equal(check(at('2026-07-01T21:55:00Z'), '2026-07-01'), null);
});

test('validator: the list of a day is not empty, holds at most 10, in order, with no repeated start', () => {
  const at = (i: number): Workout => ({ ...VALID, startAt: START + i * 700_000, endAt: START + i * 700_000 + 600_000 });
  const list = (n: number) => Array.from({ length: n }, (_, i) => at(i));
  assert.equal(checkWorkouts(list(MAX_WORKOUTS_PER_DAY), DAY), null);
  assert.equal(checkWorkouts(list(MAX_WORKOUTS_PER_DAY + 1), DAY), 'too_many');
  assert.equal(checkWorkouts([], DAY), 'empty_list');
  assert.equal(checkWorkouts({}, DAY), 'not_a_list');
  assert.equal(checkWorkouts([at(1), at(0)], DAY), 'not_in_order');
  assert.equal(checkWorkouts([at(0), at(0)], DAY), 'not_in_order');
  assert.equal(checkWorkouts([at(0), { ...at(1), type: 'X' }], DAY), 'bad_type');
});

// ─── The days of an export ───────────────────────────────────────────

const daysOf = (blocks: string[][], hr: HeartRateSample[] = []) => buildWorkoutDays(read(blocks.flat()).workouts, hr);

test('days: the first day is 2026-02-13; an earlier workout is checked and counted, never in a day', () => {
  assert.equal(WORKOUTS_FROM, '2026-02-13');
  const { days, stats } = daysOf([
    block({ start: '2026-02-12 10:00:00 +0100', end: '2026-02-12 10:10:00 +0100' }),
    block({ start: '2026-02-12 10:30:00 +0100', end: '2026-02-12 10:40:00 +0100', zones: ZONES.slice(1) }),
    block({ start: '2026-02-13 10:00:00 +0100', end: '2026-02-13 10:10:00 +0100' }),
  ]);
  assert.deepEqual([...days.keys()], ['2026-02-13']);
  assert.deepEqual([stats.read, stats.valid, stats.invalid], [3, 2, { zones_count: 1 }]);
});

test('days: a workout belongs to the Berlin day of its start and its bands run past midnight', () => {
  const start = ms('2026-12-28T23:55:00+01:00');
  const { days } = daysOf(
    [block({ start: '2026-12-28 22:55:00 +0000', end: '2026-12-28 23:05:00 +0000' })],
    samples([[290, 100], [310, 101]], start),
  );
  assert.deepEqual([...days.keys()], ['2026-12-28']);
  assert.deepEqual(days.get('2026-12-28')?.[0].hrBands, { '100': 20, '101': 30 });
});

test('days: workouts are sorted by start; a workout that is not from the Watch is excluded and counted', () => {
  const { days, stats } = daysOf([
    block({ start: '2026-12-28 12:00:00 +0100', end: '2026-12-28 12:10:00 +0100', type: 'HKWorkoutActivityTypeRunning' }),
    block(),
    block({ start: '2026-12-28 14:00:00 +0100', end: '2026-12-28 14:10:00 +0100', device: null }),
  ]);
  assert.deepEqual(days.get(DAY)?.map(w => w.type), ['walking', 'running']);
  assert.deepEqual([stats.read, stats.notWatch, stats.byType], [2, 1, { running: 1, walking: 1 }]);
});

test('days: one invalid workout, or a repeated start, drops the whole list of that day only', () => {
  const next = { start: '2026-12-29 10:00:00 +0100', end: '2026-12-29 10:10:00 +0100' };
  const later = { start: '2026-12-28 12:00:00 +0100', end: '2026-12-28 12:10:00 +0100' };
  const bad = daysOf([block(), block({ ...later, zones: ZONES.slice(1) }), block(next)]);
  assert.deepEqual([...bad.days.keys()], ['2026-12-29']);
  assert.deepEqual(bad.stats.droppedDays, [{ date: DAY, reason: 'zones_count' }]);
  const repeated = daysOf([block(), block(), block(next)]);
  assert.deepEqual([...repeated.days.keys()], ['2026-12-29']);
  assert.deepEqual(repeated.stats.droppedDays, [{ date: DAY, reason: 'not_in_order' }]);
});

test('days: the bands are compared with the zones, condensed workouts apart, no zone time not compared', () => {
  // One sample every 10 s: 240 s at 90, 180 s at 105, 120 s at 115, 60 s at 125, as ZONES.
  const bpm = (i: number) => (i < 24 ? 90 : i < 42 ? 105 : i < 54 ? 115 : 125);
  const full = Array.from({ length: 60 }, (_, i): [number, number] => [i * 10, bpm(i)]);
  const at = (hour: number) => ({ start: `2026-12-28 ${hour}:00:00 +0100`, end: `2026-12-28 ${hour}:10:00 +0100` });
  const hr = [
    ...samples(full),
    ...samples(full.slice(0, 30), START + 3_600_000),
    ...samples([[0, 90, 300], ...full.slice(30)], START + 7_200_000),
  ];
  const none = ZONES.map(z => ({ ...z, durationMin: 0 }));
  const { stats } = daysOf([block(at(10)), block(at(11)), block(at(12)), block({ ...at(13), zones: none }), block({ ...at(14), zones: null })], hr);
  assert.deepEqual(
    [stats.withZones, stats.condensed, stats.noZoneTime, stats.zoneMatch, stats.condensedZoneMatch],
    [3, 1, 1, { match: 1, differ: 1 }, { match: 0, differ: 1 }],
  );
});

// ─── The daily ingest ────────────────────────────────────────────────

test('ingest: a send for the same day never writes workouts, also when the payload names them', async () => {
  const written: { data: Record<string, unknown>; options: unknown }[] = [];
  const db = {
    doc: (path: string) => ({
      path,
      get: async () => ({ data: () => (path.includes('/health/') ? { date: DAY, workouts: [VALID] } : undefined) }),
    }),
    batch: () => assert.fail('no batch expected'),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        get: async (ref: { get(): Promise<unknown> }) => ref.get(),
        set: (ref: { path: string }, data: Record<string, unknown>, options: unknown) => {
          if (ref.path.includes('/health/')) written.push({ data, options });
        },
      }),
  } as unknown as HealthWriteDb;
  const key = 'k'.repeat(40);
  const handler = createHealthIngestHandler({
    env: { HEALTH_INGEST_KEY: key, MCP_OWNER_UID: 'owner-1' },
    isAdminConfigured: () => true,
    db: () => db,
    serverTimestamp: () => 'now',
    now: () => new Date('2026-12-28T18:00:00Z'),
  });
  const body = JSON.stringify({ v: 1, workouts: [], today: { date: DAY, steps: 1234, workouts: [] } });
  const res = await handler(new Request('https://example.test/', { method: 'POST', body, headers: { 'x-ingest-key': key } }));
  assert.equal(res.status, 200);
  assert.equal(written.length, 1);
  assert.deepEqual(written[0].options, { merge: true });
  assert.equal(written[0].data.steps, 1234);
  assert.equal('workouts' in written[0].data, false);
});
