// server-only: src/lib/health/workouts.ts
// Pure reading, building and validation of Apple Watch workouts for the Apple Health
// importer (scripts/health-backfill/run.mts), and the validator get_health reads them
// with. No Firebase and no fs import. It also holds the helpers for one export line
// that backfill.ts shares.
//
// Rules:
// - Only Watch workouts count. A workout belongs to the Berlin day of its start.
// - The fields come from the direct children of <Workout>. `duration` excludes pauses.
// - zones are Apple's own totals (its WorkoutZoneGroup of heart rate), with the limits in
//   force that day: the main source for time in zone. Five zones of 0 seconds mean no data,
//   not zero minutes, so the key is left out.
// - hrBands are the seconds per whole bpm, from the Watch heart rate samples: a sample
//   counts until the next one, at most 30 s, pauses excluded. A record that spans more
//   than 30 s is an average Apple condensed, so it enters no band: the bands are an estimate, usually
//   low, and zones are the reference.
// - One invalid workout drops the list of its day: the write is fill only, so an
//   incomplete list would stay for good.
import { berlinYmd, isRealYmd } from '../mcp/week';

/** The first Berlin day whose workouts are stored. Earlier ones are only checked and counted. */
export const WORKOUTS_FROM = '2026-12-28';
export const MAX_WORKOUTS_PER_DAY = 10;
/** The longest a heart rate sample counts, and the longest span of a record that enters a band. */
const SAMPLE_CAP_MS = 30_000;
const MIN_BPM = 25;
const MAX_BPM = 250;
const ZONE_COUNT = 5;

// ─── Export lines (shared with backfill.ts) ──────────────────────────

/** The recording device, from the generic model in the `device` attribute. */
export type Device = 'watch' | 'phone' | 'other';

export const ATTR = /([A-Za-z_][\w.-]*)="([^"]*)"/g;
const ENTITY = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** The export's date format: "2026-03-10 09:00:00 +0100". */
const EXPORT_DATE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/;
const MODEL = /model:([^,>]*)/;

const decode = (text: string) =>
  text.replace(ENTITY, (match, entity: string) => {
    if (entity[0] !== '#') return NAMED_ENTITIES[entity];
    const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });

/** The attributes of one tag, entities decoded. */
export function attrsOf(text: string): Record<string, string | undefined> {
  const attrs: Record<string, string | undefined> = {};
  for (const [, name, value] of text.matchAll(ATTR)) attrs[name] = decode(value);
  return attrs;
}

/** Epoch ms of an export date, or null when it is not one. */
export function exportDateMs(text: string | undefined): number | null {
  const m = text === undefined ? null : EXPORT_DATE.exec(text);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, sign, oh, om] = m;
  if (!isRealYmd(`${y}-${mo}-${d}`) || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  const offsetMs = (Number(oh) * 60 + Number(om)) * 60_000 * (sign === '-' ? -1 : 1);
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) - offsetMs;
}

export function deviceOf(raw: string | undefined): Device {
  const model = raw === undefined ? undefined : MODEL.exec(raw)?.[1].trim();
  return model === 'Watch' ? 'watch' : model === 'iPhone' ? 'phone' : 'other';
}

// ─── The stored shape ────────────────────────────────────────────────

/** One heart rate zone, from `min` up to but not including `max`. No limit: the export has none there. */
export type WorkoutZone = { min?: number; max?: number; sec: number };

/** One entry of `workouts` on users/{uid}/health/{YYYY-MM-DD}. */
export type Workout = {
  /** Apple's activity type without its prefix, e.g. "walking". */
  type: string;
  /** Absent when Apple does not say. */
  indoor?: boolean;
  /** Epoch ms. */
  startAt: number;
  endAt: number;
  /** Pauses excluded. */
  durationSec: number;
  distanceM?: number;
  activeKcal?: number;
  /** Active + basal. */
  totalKcal?: number;
  avgHr?: number;
  maxHr?: number;
  /** Seconds per whole bpm; the key is the bpm. */
  hrBands?: Record<string, number>;
  /** Apple's five heart rate zones, lowest first. Absent when Apple has no time in any. */
  zones?: WorkoutZone[];
};

/** Why a workout or a list is refused. Never holds a value. */
export type WorkoutReason =
  | 'not_an_object' | 'unknown_key' | 'bad_type' | 'bad_indoor' | 'bad_time' | 'wrong_day' | 'bad_duration'
  | 'bad_distance' | 'bad_kcal' | 'bad_hr' | 'bad_bands' | 'bands_sum'
  | 'zones_count' | 'bad_zone' | 'zones_limits' | 'zones_sum' | 'zones_empty' | 'zones_group' | 'bad_unit'
  | 'not_a_list' | 'empty_list' | 'too_many' | 'not_in_order' | 'before_first_day';

const WORKOUT_KEYS = new Set([
  'type', 'indoor', 'startAt', 'endAt', 'durationSec', 'distanceM', 'activeKcal', 'totalKcal', 'avgHr', 'maxHr', 'hrBands', 'zones',
]);
const TYPE_NAME = /^[a-z][A-Za-z0-9]{1,49}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const oneDecimal = (value: number) => Math.round(value * 10) / 10;
const isKcal = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= 10_000 && oneDecimal(value) === value;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function checkBands(bands: unknown, durationSec: number): WorkoutReason | null {
  if (!isObject(bands)) return 'bad_bands';
  const entries = Object.entries(bands);
  const valid = entries.every(([key, sec]) => String(Number(key)) === key && isWhole(Number(key), MIN_BPM, MAX_BPM) && isWhole(sec, 1, 86_400));
  if (entries.length === 0 || !valid) return 'bad_bands';
  // Each band is rounded on its own.
  return sum(Object.values(bands) as number[]) > durationSec + entries.length ? 'bands_sum' : null;
}

function checkZones(zones: unknown, durationSec: number): WorkoutReason | null {
  if (!Array.isArray(zones) || zones.length !== ZONE_COUNT) return 'zones_count';
  let last = 0;
  for (const [i, zone] of zones.entries()) {
    if (!isObject(zone) || !isWhole(zone.sec, 0, 86_400) || Object.keys(zone).some(key => !['min', 'max', 'sec'].includes(key))) {
      return 'bad_zone';
    }
    // Only the first zone may have no lower limit, and only the last one no upper limit.
    if (!('min' in zone) ? i > 0 : !isWhole(zone.min, 1, MAX_BPM) || zone.min < last) return 'zones_limits';
    if (!('max' in zone)) {
      if (i < ZONE_COUNT - 1) return 'zones_limits';
    } else {
      if (!isWhole(zone.max, 1, MAX_BPM) || zone.max <= Number(zone.min ?? 0)) return 'zones_limits';
      last = zone.max;
    }
  }
  const total = sum(zones.map(zone => zone.sec));
  if (total === 0) return 'zones_empty';
  return total > durationSec + ZONE_COUNT ? 'zones_sum' : null;
}

/** Checks one stored or built workout of Berlin day `ymd`: null when valid, else the first failing rule. */
export function checkWorkout(value: unknown, ymd: string): WorkoutReason | null {
  if (!isObject(value)) return 'not_an_object';
  if (Object.keys(value).some(key => !WORKOUT_KEYS.has(key))) return 'unknown_key';
  const { type, startAt, endAt, durationSec, activeKcal, totalKcal, avgHr, maxHr } = value;
  if (typeof type !== 'string' || !TYPE_NAME.test(type)) return 'bad_type';
  if ('indoor' in value && typeof value.indoor !== 'boolean') return 'bad_indoor';
  if (!isWhole(startAt, 1, 8.64e15) || !isWhole(endAt, 1, 8.64e15) || endAt <= startAt) return 'bad_time';
  if (berlinYmd(new Date(startAt)) !== ymd) return 'wrong_day';
  if (!isWhole(durationSec, 1, 86_400) || durationSec > (endAt - startAt) / 1000 + 3) return 'bad_duration';
  if ('distanceM' in value && !isWhole(value.distanceM, 0, 300_000)) return 'bad_distance';
  if ('activeKcal' in value && !isKcal(activeKcal)) return 'bad_kcal';
  if ('totalKcal' in value && (!isKcal(totalKcal) || !isKcal(activeKcal) || totalKcal < activeKcal)) return 'bad_kcal';
  if ('avgHr' in value || 'maxHr' in value) {
    if (!isWhole(avgHr, MIN_BPM, MAX_BPM) || !isWhole(maxHr, MIN_BPM, MAX_BPM) || maxHr < avgHr) return 'bad_hr';
  }
  const bands = 'hrBands' in value ? checkBands(value.hrBands, durationSec) : null;
  return bands ?? ('zones' in value ? checkZones(value.zones, durationSec) : null);
}

/** Checks the `workouts` list of Berlin day `ymd`: valid workouts by rising start, 1 to 10. */
export function checkWorkouts(value: unknown, ymd: string): WorkoutReason | null {
  if (!Array.isArray(value)) return 'not_a_list';
  if (value.length === 0) return 'empty_list';
  if (value.length > MAX_WORKOUTS_PER_DAY) return 'too_many';
  for (const workout of value) {
    const reason = checkWorkout(workout, ymd);
    if (reason) return reason;
  }
  return value.some((workout, i) => i > 0 && workout.startAt <= value[i - 1].startAt) ? 'not_in_order' : null;
}

/** checkWorkouts for a list that is about to be stored: also not before the first day. */
export const checkStoredWorkouts = (value: unknown, ymd: string): WorkoutReason | null =>
  ymd < WORKOUTS_FROM ? 'before_first_day' : checkWorkouts(value, ymd);

/** The seconds in the bands over the duration, as a whole percent. */
export const hrBandsPct = (workout: Workout): number =>
  Math.round((sum(Object.values(workout.hrBands ?? {})) / workout.durationSec) * 100);

// ─── Reading the export ──────────────────────────────────────────────

type Attrs = Record<string, string | undefined>;

/** One <Workout> block as read: its direct children, not converted yet. */
export type RawWorkout = {
  type: string;
  device: Device;
  startMs: number;
  endMs: number;
  duration: number;
  durationUnit?: string;
  indoor?: string;
  stats: Attrs[];
  events: { type?: string; ms: number | null }[];
  /** The heart rate zone groups. */
  zoneGroups: { unit?: string; zones: Attrs[] }[];
};

const HEART_RATE = 'HKQuantityTypeIdentifierHeartRate';

/** Reads <Workout> blocks line by line; every tag of an Apple Health export sits on one line. */
export function createWorkoutReader() {
  const workouts: RawWorkout[] = [];
  let unreadable = 0;
  let inside = false;
  let current: RawWorkout | null = null;
  /** The open elements inside the block, outermost first. */
  let open: string[] = [];
  let zones: Attrs[] | null = null;

  const close = () => {
    if (current) workouts.push(current);
    else unreadable++;
    inside = false;
  };

  const start = (attrs: Attrs) => {
    const startMs = exportDateMs(attrs.startDate);
    const endMs = exportDateMs(attrs.endDate);
    const duration = attrs.duration ? Number(attrs.duration) : NaN;
    inside = true;
    open = [];
    zones = null;
    current =
      startMs === null || endMs === null || !Number.isFinite(duration)
        ? null
        : {
            type: attrs.workoutActivityType ?? '',
            device: deviceOf(attrs.device),
            startMs,
            endMs,
            duration,
            durationUnit: attrs.durationUnit,
            stats: [],
            events: [],
            zoneGroups: [],
          };
  };

  const child = (name: string, attrs: Attrs) => {
    if (!current) return;
    if (open.length === 0) {
      if (name === 'MetadataEntry' && attrs.key === 'HKIndoorWorkout') current.indoor = attrs.value;
      else if (name === 'WorkoutStatistics') current.stats.push(attrs);
      else if (name === 'WorkoutEvent') current.events.push({ type: attrs.type, ms: exportDateMs(attrs.date) });
      else if (name === 'WorkoutZoneGroup') {
        zones = [];
        if (attrs.type === HEART_RATE) current.zoneGroups.push({ unit: attrs.unit, zones });
      }
    } else if (name === 'WorkoutZone' && open.length === 1 && open[0] === 'WorkoutZoneGroup') {
      zones?.push(attrs);
    }
  };

  return {
    workouts,
    /** Blocks with no readable start, end or duration, or with no end tag. */
    unreadable: () => unreadable,
    /** True when the line belongs to a workout, so no other parser may count it. */
    push(line: string): boolean {
      const text = line.trim();
      if (text.startsWith('<Workout ')) {
        if (inside) unreadable++;
        start(attrsOf(text));
        if (text.endsWith('/>')) close();
        return true;
      }
      if (!inside) return false;
      if (text === '</Workout>') {
        close();
      } else if (text.startsWith('</')) {
        open.pop();
      } else {
        const name = /^<([A-Za-z]+)/.exec(text)?.[1];
        if (name) {
          child(name, attrsOf(text));
          if (!text.endsWith('/>') && !text.endsWith(`</${name}>`)) open.push(name);
        }
      }
      return true;
    },
    /** Call once after the last line. */
    finish() {
      if (inside) unreadable++;
      inside = false;
    },
  };
}

export type HeartRateSample = { startMs: number; endMs: number; bpm: number };

/** One Watch heart rate `<Record` line; null for any other line. */
export function parseHeartRateLine(line: string): HeartRateSample | 'unreadable' | null {
  if (!line.includes(`type="${HEART_RATE}"`)) return null;
  const attrs = attrsOf(line);
  if (deviceOf(attrs.device) !== 'watch') return null;
  const startMs = exportDateMs(attrs.startDate);
  const endMs = exportDateMs(attrs.endDate);
  const bpm = attrs.value ? Number(attrs.value) : NaN;
  if (startMs === null || endMs === null || !Number.isFinite(bpm) || attrs.unit !== 'count/min') return 'unreadable';
  return { startMs, endMs, bpm };
}

// ─── Building ────────────────────────────────────────────────────────

/** The time from start to end without the pauses; a pause that never ends runs to the end. */
function activeSpans(raw: RawWorkout): [number, number][] {
  const spans: [number, number][] = [];
  let from: number | null = raw.startMs;
  const events = raw.events.flatMap(e => (e.ms === null ? [] : [{ type: e.type, ms: e.ms }])).sort((a, b) => a.ms - b.ms);
  for (const { type, ms } of events) {
    if (type === 'HKWorkoutEventTypePause' && from !== null) {
      spans.push([from, ms]);
      from = null;
    } else if (type === 'HKWorkoutEventTypeResume' && from === null) {
      from = ms;
    }
  }
  if (from !== null) spans.push([from, raw.endMs]);
  return spans;
}

/** The samples that start inside the workout. `sorted` is by start. */
function samplesOf(raw: RawWorkout, sorted: readonly HeartRateSample[]): HeartRateSample[] {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle].startMs < raw.startMs) low = middle + 1;
    else high = middle;
  }
  const samples: HeartRateSample[] = [];
  for (let i = low; i < sorted.length && sorted[i].startMs < raw.endMs; i++) samples.push(sorted[i]);
  return samples;
}

const isCondensed = (sample: HeartRateSample) => sample.endMs - sample.startMs > SAMPLE_CAP_MS;

function bandsOf(raw: RawWorkout, samples: HeartRateSample[]): Record<string, number> {
  const spans = activeSpans(raw);
  const msPerBpm = new Map<number, number>();
  samples.forEach((sample, i) => {
    if (isCondensed(sample)) return;
    const until = Math.min(samples[i + 1]?.startMs ?? raw.endMs, sample.startMs + SAMPLE_CAP_MS, raw.endMs);
    const counted = sum(spans.map(([from, to]) => Math.max(0, Math.min(until, to) - Math.max(sample.startMs, from))));
    const bpm = Math.floor(sample.bpm);
    msPerBpm.set(bpm, (msPerBpm.get(bpm) ?? 0) + counted);
  });
  return Object.fromEntries(
    [...msPerBpm].sort(([a], [b]) => a - b).flatMap(([bpm, ms]) => (Math.round(ms / 1000) > 0 ? [[String(bpm), Math.round(ms / 1000)]] : [])),
  );
}

const TYPE_PREFIX = 'HKWorkoutActivityType';
const METRES: Record<string, number | undefined> = { km: 1000, m: 1 };

function typeOf(raw: RawWorkout): string {
  const name = raw.type.startsWith(TYPE_PREFIX) ? raw.type.slice(TYPE_PREFIX.length) : '';
  return name.charAt(0).toLowerCase() + name.slice(1);
}

export type BuiltWorkout = { ok: true; workout: Workout } | { ok: false; reason: WorkoutReason };

/** Builds one workout and runs it through checkWorkout. `sorted` holds the heart rate samples by start. */
export function buildWorkout(raw: RawWorkout, sorted: readonly HeartRateSample[]): BuiltWorkout {
  const invalid = (reason: WorkoutReason): BuiltWorkout => ({ ok: false, reason });
  const stat = (matches: (type: string) => boolean) => raw.stats.find(s => matches(s.type ?? ''));
  const active = stat(type => type === 'HKQuantityTypeIdentifierActiveEnergyBurned');
  const basal = stat(type => type === 'HKQuantityTypeIdentifierBasalEnergyBurned');
  const distance = stat(type => type.startsWith('HKQuantityTypeIdentifierDistance'));
  const heart = stat(type => type === HEART_RATE);
  const [group, ...moreGroups] = raw.zoneGroups;

  const metres = distance && METRES[distance.unit ?? ''];
  if (
    raw.durationUnit !== 'min' ||
    [active, basal].some(s => s && s.unit !== 'kcal') ||
    (distance && metres === undefined) ||
    [heart, group].some(s => s && s.unit !== 'count/min') ||
    group?.zones.some(zone => zone.durationUnit !== 'min')
  ) {
    return invalid('bad_unit');
  }
  if (moreGroups.length > 0) return invalid('zones_group');

  const workout: Workout = {
    type: typeOf(raw),
    startAt: raw.startMs,
    endAt: raw.endMs,
    durationSec: Math.round(raw.duration * 60),
  };
  if (raw.indoor === '1' || raw.indoor === '0') workout.indoor = raw.indoor === '1';
  // A missing or unreadable number becomes NaN, which checkWorkout refuses.
  if (distance && metres) workout.distanceM = Math.round(Number(distance.sum) * metres);
  if (active) workout.activeKcal = oneDecimal(Number(active.sum));
  if (active && basal) workout.totalKcal = oneDecimal(Number(active.sum) + Number(basal.sum));
  if (heart) {
    workout.avgHr = Math.round(Number(heart.average));
    workout.maxHr = Math.round(Number(heart.maximum));
  }
  const bands = bandsOf(raw, samplesOf(raw, sorted));
  if (Object.keys(bands).length > 0) workout.hrBands = bands;
  if (group) {
    workout.zones = group.zones.map(zone => ({
      ...(zone.minimum === undefined ? {} : { min: Number(zone.minimum) }),
      ...(zone.maximum === undefined ? {} : { max: Number(zone.maximum) }),
      sec: Math.round(Number(zone.duration) * 60),
    }));
    // A well-formed group with no time in any zone is no data. Any other fault still refuses.
    if (checkZones(workout.zones, workout.durationSec) === 'zones_empty') delete workout.zones;
  }
  const reason = checkWorkout(workout, berlinYmd(new Date(raw.startMs)));
  return reason ? invalid(reason) : { ok: true, workout };
}

// ─── The days of an export ───────────────────────────────────────────

type ZoneMatch = { match: number; differ: number };

/** Counts only: nothing here holds a health value. */
export type WorkoutStats = {
  /** Watch workouts, whatever their day. */
  read: number;
  notWatch: number;
  valid: number;
  invalid: Partial<Record<WorkoutReason, number>>;
  byType: Record<string, number>;
  /** Workouts with at least one heart rate record that spans more than 30 s. */
  condensed: number;
  withZones: number;
  /** Valid workouts whose zone group holds no time: stored without zones. */
  noZoneTime: number;
  zoneMatch: ZoneMatch;
  condensedZoneMatch: ZoneMatch;
  /** Days from WORKOUTS_FROM on that get no list, with the first reason. */
  droppedDays: { date: string; reason: WorkoutReason }[];
};

/** A zone may differ from Apple's by this share of Apple's total zone time. */
const ZONE_TOLERANCE = 0.02;

/** True when the bands give every zone within 2% of Apple's total zone time. */
function bandsMatchZones(workout: Workout, zones: WorkoutZone[]): boolean {
  const total = sum(zones.map(zone => zone.sec));
  const bands = Object.entries(workout.hrBands ?? {}).map(([bpm, sec]) => ({ bpm: Number(bpm), sec }));
  return zones.every(({ min = 0, max = Infinity, sec }, i) => {
    // A reading above the limit of the last zone is still in it.
    const upTo = i === zones.length - 1 ? Infinity : max;
    const mine = sum(bands.filter(band => band.bpm >= min && band.bpm < upTo).map(band => band.sec));
    return Math.abs(mine - sec) <= total * ZONE_TOLERANCE;
  });
}

/**
 * Builds and checks every Watch workout, and groups the valid ones per Berlin day, by
 * start. A day before WORKOUTS_FROM is only counted. A day with an invalid workout or an
 * invalid list is left out whole.
 */
export function buildWorkoutDays(
  raws: readonly RawWorkout[],
  samples: readonly HeartRateSample[],
): { days: Map<string, Workout[]>; stats: WorkoutStats } {
  const sorted = [...samples].sort((a, b) => a.startMs - b.startMs);
  const stats: WorkoutStats = {
    read: 0, notWatch: 0, valid: 0, invalid: {}, byType: {}, condensed: 0, withZones: 0, noZoneTime: 0,
    zoneMatch: { match: 0, differ: 0 }, condensedZoneMatch: { match: 0, differ: 0 }, droppedDays: [],
  };
  const days = new Map<string, Workout[]>();
  const refused = new Map<string, WorkoutReason>();

  for (const raw of [...raws].sort((a, b) => a.startMs - b.startMs)) {
    if (raw.device !== 'watch') {
      stats.notWatch++;
      continue;
    }
    stats.read++;
    const type = typeOf(raw);
    const typeName = TYPE_NAME.test(type) ? type : '(bad name)';
    stats.byType[typeName] = (stats.byType[typeName] ?? 0) + 1;
    const condensed = samplesOf(raw, sorted).some(isCondensed);
    if (condensed) stats.condensed++;

    const date = berlinYmd(new Date(raw.startMs));
    const built = buildWorkout(raw, sorted);
    if (!built.ok) {
      stats.invalid[built.reason] = (stats.invalid[built.reason] ?? 0) + 1;
      if (!refused.has(date)) refused.set(date, built.reason);
      continue;
    }
    stats.valid++;
    if (built.workout.zones) {
      stats.withZones++;
      const match = bandsMatchZones(built.workout, built.workout.zones);
      (condensed ? stats.condensedZoneMatch : stats.zoneMatch)[match ? 'match' : 'differ']++;
    } else if (raw.zoneGroups.length > 0) {
      stats.noZoneTime++;
    }
    days.set(date, [...(days.get(date) ?? []), built.workout]);
  }

  for (const date of [...new Set([...days.keys(), ...refused.keys()])].sort()) {
    const reason = refused.get(date) ?? checkWorkouts(days.get(date), date);
    if (reason === null && date >= WORKOUTS_FROM) continue;
    days.delete(date);
    if (reason !== null && date >= WORKOUTS_FROM) stats.droppedDays.push({ date, reason });
  }
  return { days, stats };
}
