// server-only: src/lib/health/ingest.ts
// Pure parsing and validation of the health payload an iOS Shortcut posts to
// /api/health/ingest, and the plan of what to write over the stored days. No Firebase
// import: the handler reads the stored days and writes what this returns.
//
// Rules: "" or a missing value means "do not write that field" (never null, never a
// delete). A value that does not parse or is out of range drops that field only and
// is reported. A day block is accepted only for today or yesterday in Berlin; a
// weigh-in or a VO2 max sample goes to the Berlin day of its `at`, up to 30 days back.
// The sleep window of last night is read from the `today` block only, both times or none.
// An entry of `days` holds activity and recovery values only, for today and the 6 days before.
import { addDays, berlinMidnightMs, berlinYmd, isRealYmd } from '../mcp/week';

export type HealthFields = {
  steps?: number;
  activeKcal?: number;
  restingHr?: number;
  hrvMs?: number;
  respRate?: number;
  sleepMin?: number;
  weightKg?: number;
  bodyFatPct?: number;
  /** The weigh-in instant in epoch milliseconds. */
  weighInAt?: number;
  /** Start of last night's sleep window (awake time included), epoch ms. */
  sleepStartAt?: number;
  /** End of last night's sleep window, epoch ms. */
  sleepEndAt?: number;
  /** Apple Watch Cardio Fitness estimate, ml/kg/min, 1 decimal. */
  vo2max?: number;
  /** The VO2 max sample instant in epoch milliseconds. */
  vo2maxAt?: number;
};

export type DropReason =
  | 'not_a_number'
  | 'out_of_range'
  | 'invalid_block'
  | 'invalid_date'
  | 'date_out_of_window'
  | 'duplicate_date'
  | 'missing_at'
  | 'invalid_at'
  | 'at_out_of_window'
  | 'missing_pair'
  | 'bad_sleep_window'
  | 'group_disabled'
  | 'too_many_entries';

export type Dropped = { field: string; reason: DropReason };

export type ParsedHealth = {
  /** Fields to write per Berlin day (YYYY-MM-DD). A day with no valid field is absent. */
  days: Record<string, HealthFields>;
  dropped: Dropped[];
};

/** The accepted fields of one payload block, for one Berlin day. Never empty. */
export type HealthEntry = {
  source: 'today' | 'yesterday' | 'days' | 'weighIn' | 'vo2max';
  date: string;
  fields: HealthFields;
};

export type ParsedEntries = { entries: HealthEntry[]; dropped: Dropped[] };

/** The most entries `days` may hold, and its window in Berlin days, today included. */
export const MAX_DAY_ENTRIES = 7;
/** How far back a weigh-in may be, in days. */
export const WEIGH_IN_MAX_AGE_DAYS = 30;
/** Clock skew allowed for a weigh-in in the future. */
const FUTURE_SKEW_MS = 5 * 60_000;
/** Clock skew allowed for the end of the sleep window, after the server's now. */
const SLEEP_END_SKEW_MS = 10 * 60_000;
/** The longest sleep window accepted. */
const SLEEP_MAX_MS = 16 * 3_600_000;
const HOUR_MS = 3_600_000;

type Rule = {
  decimals: number;
  min: number;
  max: number;
  /** A value that rounds to 0 means "no data": not written and not reported. */
  zeroIsEmpty?: boolean;
};

const DAY_RULES = {
  steps: { decimals: 0, min: 0, max: 100_000 },
  activeKcal: { decimals: 1, min: 0, max: 10_000 },
  restingHr: { decimals: 0, min: 25, max: 150 },
  hrvMs: { decimals: 1, min: 1, max: 300 },
  respRate: { decimals: 1, min: 4, max: 40 },
  sleepMin: { decimals: 0, min: 0, max: 1440, zeroIsEmpty: true },
} satisfies Record<string, Rule>;

/** What an entry of `days` may hold: the day fields without sleep. */
const { sleepMin: _sleepMin, ...DAYS_ENTRY_RULES } = DAY_RULES;

const WEIGH_IN_RULES = {
  weightKg: { decimals: 2, min: 30, max: 250 },
  bodyFatPct: { decimals: 1, min: 3, max: 60 },
} satisfies Record<string, Rule>;

const VO2MAX_RULES = {
  value: { decimals: 1, min: 10, max: 90 },
} satisfies Record<string, Rule>;

const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
/** A date-time with an explicit offset; a time with no zone is ambiguous. */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

type NumberResult = { kind: 'empty' } | { kind: 'bad' } | { kind: 'ok'; value: number };

/**
 * A string or a finite number. A lone comma is the decimal point ("81,95");
 * a value with both a comma and a dot, more than one comma, hex or Infinity is bad.
 */
function readNumber(raw: unknown): NumberResult {
  if (raw === undefined || raw === null) return { kind: 'empty' };
  if (typeof raw === 'number') return Number.isFinite(raw) ? { kind: 'ok', value: raw } : { kind: 'bad' };
  if (typeof raw !== 'string') return { kind: 'bad' };
  let text = raw.trim();
  if (text === '') return { kind: 'empty' };
  const commas = text.split(',').length - 1;
  if (commas > 1 || (commas === 1 && text.includes('.'))) return { kind: 'bad' };
  text = text.replace(',', '.');
  if (!DECIMAL.test(text)) return { kind: 'bad' };
  const value = Number(text);
  return Number.isFinite(value) ? { kind: 'ok', value } : { kind: 'bad' };
}

const round = (value: number, decimals: number) => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

type InstantResult = { kind: 'empty' } | { kind: 'bad' } | { kind: 'ok'; ms: number };

/** An ISO date-time with an offset, as epoch ms. "", null or missing is empty. */
function readInstant(raw: unknown): InstantResult {
  const at = typeof raw === 'string' ? raw.trim() : raw;
  if (at === undefined || at === null || at === '') return { kind: 'empty' };
  const ms = typeof at === 'string' && ISO_WITH_OFFSET.test(at) ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? { kind: 'ok', ms } : { kind: 'bad' };
}

/**
 * Berlin clock bounds of the sleep window of day `ymd`. Clocks change only between
 * 02:00 and 03:00, so each bound is counted back from a midnight with no change between:
 * 18:00 of the previous day from midnight of `ymd`, 12:00 and 14:00 from the next midnight.
 * 12:00 is the cutoff up to which sleepMin counts segments.
 */
function sleepBounds(ymd: string) {
  const nextMidnight = berlinMidnightMs(addDays(ymd, 1));
  return {
    earliestStart: berlinMidnightMs(ymd) - 6 * HOUR_MS,
    startBefore: nextMidnight - 12 * HOUR_MS,
    endBefore: nextMidnight - 10 * HOUR_MS,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads the fields of `rules` from `block` into `out`, reporting each drop under `prefix`.
 * A value sent for a field that is not enabled is dropped as group_disabled, valid or not.
 */
function readFields(
  block: Record<string, unknown>,
  rules: Record<string, Rule>,
  prefix: string,
  out: Record<string, number>,
  dropped: Dropped[],
  enabled: (name: string) => boolean,
) {
  for (const [name, rule] of Object.entries(rules)) {
    const parsed = readNumber(block[name]);
    if (parsed.kind === 'empty') continue;
    const value = parsed.kind === 'ok' ? round(parsed.value, rule.decimals) : NaN;
    if (rule.zeroIsEmpty && value === 0) continue;
    if (!enabled(name)) {
      dropped.push({ field: `${prefix}.${name}`, reason: 'group_disabled' });
      continue;
    }
    if (parsed.kind === 'bad') {
      dropped.push({ field: `${prefix}.${name}`, reason: 'not_a_number' });
      continue;
    }
    if (value < rule.min || value > rule.max) {
      dropped.push({ field: `${prefix}.${name}`, reason: 'out_of_range' });
      continue;
    }
    out[name] = value;
  }
}

/**
 * Parses an already-decoded payload object (the handler checks JSON, size and `v`).
 * Unknown keys and `sentAt` are ignored. `now` decides today in Berlin. A field that
 * `isEnabled` refuses is dropped as group_disabled; by default every field is enabled.
 */
export function parseHealthEntries(
  payload: Record<string, unknown>,
  now: Date,
  isEnabled: (field: keyof HealthFields) => boolean = () => true,
): ParsedEntries {
  const today = berlinYmd(now);
  const yesterday = addDays(today, -1);
  const entries: HealthEntry[] = [];
  const dropped: Dropped[] = [];
  const seen = new Set<string>();

  const addEntry = (source: HealthEntry['source'], date: string, fields: Record<string, number>) => {
    if (Object.keys(fields).length > 0) entries.push({ source, date, fields });
  };

  /** One block of day values. `path` names it in `dropped`; `oldest` is the first day it may hold. */
  const readDayBlock = (source: 'today' | 'yesterday' | 'days', path: string, block: unknown, oldest: string) => {
    if (block === undefined || block === null) return;
    const drop = (field: string, reason: DropReason) => void dropped.push({ field, reason });
    if (!isObject(block)) return drop(path, 'invalid_block');
    const date = block.date;
    if (!isRealYmd(date)) return drop(`${path}.date`, 'invalid_date');
    if (date < oldest || date > today) return drop(`${path}.date`, 'date_out_of_window');
    if (seen.has(date)) return drop(`${path}.date`, 'duplicate_date');
    seen.add(date);
    const fields: Record<string, number> = {};
    const rules = source === 'days' ? DAYS_ENTRY_RULES : DAY_RULES;
    readFields(block, rules, path, fields, dropped, name => isEnabled(name as keyof typeof DAY_RULES));
    if (source === 'today') readSleepWindow(block, date, fields);
    addEntry(source, date, fields);
  };

  // The first block that names a date wins: today, yesterday, then `days` in order.
  readDayBlock('today', 'today', payload.today, yesterday);
  readDayBlock('yesterday', 'yesterday', payload.yesterday, yesterday);
  const list = payload.days;
  if (Array.isArray(list)) {
    if (list.length > MAX_DAY_ENTRIES) dropped.push({ field: 'days', reason: 'too_many_entries' });
    else list.forEach((block, i) => readDayBlock('days', `days[${i}]`, block, addDays(today, 1 - MAX_DAY_ENTRIES)));
  } else if (list !== undefined && list !== null) {
    dropped.push({ field: 'days', reason: 'invalid_block' });
  }

  /** Both sleep times or none; any failure drops both with the same reason. */
  function readSleepWindow(block: Record<string, unknown>, date: string, out: Record<string, number>) {
    const start = readInstant(block.sleepStart);
    const end = readInstant(block.sleepEnd);
    const dropBoth = (reason: DropReason) => {
      dropped.push({ field: 'today.sleepStart', reason }, { field: 'today.sleepEnd', reason });
    };
    if (start.kind === 'empty' && end.kind === 'empty') return;
    if (!isEnabled('sleepStartAt')) return dropBoth('group_disabled');
    if (start.kind === 'empty' || end.kind === 'empty') return dropBoth('missing_pair');
    if (start.kind === 'bad' || end.kind === 'bad') return dropBoth('invalid_at');
    const bounds = sleepBounds(date);
    if (start.ms < bounds.earliestStart || end.ms > now.getTime() + SLEEP_END_SKEW_MS) {
      return dropBoth('at_out_of_window');
    }
    if (
      end.ms <= start.ms ||
      end.ms - start.ms > SLEEP_MAX_MS ||
      start.ms >= bounds.startBefore ||
      end.ms >= bounds.endBefore
    ) {
      return dropBoth('bad_sleep_window');
    }
    out.sleepStartAt = start.ms;
    out.sleepEndAt = end.ms;
  }

  /**
   * Writes `fields` plus `atField` to the Berlin day of `block.at`, from 30 days back
   * to a few minutes ahead. Shared by the weigh-in and VO2 max blocks.
   */
  const addByAt = (
    block: Record<string, unknown>,
    prefix: 'weighIn' | 'vo2max',
    fields: Record<string, number>,
    atField: string,
  ) => {
    if (Object.keys(fields).length === 0) return;
    const at = readInstant(block.at);
    if (at.kind === 'empty') {
      dropped.push({ field: `${prefix}.at`, reason: 'missing_at' });
    } else if (at.kind === 'bad') {
      dropped.push({ field: `${prefix}.at`, reason: 'invalid_at' });
    } else {
      const date = berlinYmd(new Date(at.ms));
      const oldest = addDays(today, -WEIGH_IN_MAX_AGE_DAYS);
      if (date < oldest || date > today || at.ms > now.getTime() + FUTURE_SKEW_MS) {
        dropped.push({ field: `${prefix}.at`, reason: 'at_out_of_window' });
      } else {
        addEntry(prefix, date, { ...fields, [atField]: at.ms });
      }
    }
  };

  const weighIn = payload.weighIn;
  if (weighIn !== undefined && weighIn !== null) {
    if (!isObject(weighIn)) {
      dropped.push({ field: 'weighIn', reason: 'invalid_block' });
    } else {
      const fields: Record<string, number> = {};
      readFields(weighIn, WEIGH_IN_RULES, 'weighIn', fields, dropped, name =>
        isEnabled(name as keyof typeof WEIGH_IN_RULES),
      );
      addByAt(weighIn, 'weighIn', fields, 'weighInAt');
    }
  }

  const vo2max = payload.vo2max;
  if (vo2max !== undefined && vo2max !== null) {
    if (!isObject(vo2max)) {
      dropped.push({ field: 'vo2max', reason: 'invalid_block' });
    } else {
      const read: Record<string, number> = {};
      readFields(vo2max, VO2MAX_RULES, 'vo2max', read, dropped, () => isEnabled('vo2max'));
      addByAt(vo2max, 'vo2max', read.value === undefined ? {} : { vo2max: read.value }, 'vo2maxAt');
    }
  }

  return { entries, dropped };
}

/** `parseHealthEntries` with every field enabled, merged per Berlin day. */
export function parseHealthPayload(payload: Record<string, unknown>, now: Date): ParsedHealth {
  const { entries, dropped } = parseHealthEntries(payload, now);
  const days: Record<string, HealthFields> = {};
  for (const { date, fields } of entries) days[date] = { ...days[date], ...fields };
  return { days, dropped };
}

// ─── Write plan ──────────────────────────────────────────────────────

/**
 * The groups that carry a `SentAt` (server time of the last send, epoch ms) on the day
 * doc, with the fields a day block can send. VO2 max is not one: it has its own block.
 */
export const SENT_AT_GROUPS = [
  { sentAt: 'activitySentAt', fields: ['steps', 'activeKcal'] },
  { sentAt: 'recoverySentAt', fields: ['restingHr', 'hrvMs', 'respRate'] },
] as const;

type StoredDay = Record<string, unknown>;

/** True when the doc has the key, whatever its value. */
const has = (doc: StoredDay, field: string) => Object.prototype.hasOwnProperty.call(doc, field);

/** The days before today in `entries`: the ones `planDayWrites` needs the stored doc of. */
export function datesToRead(entries: readonly HealthEntry[], now: Date): string[] {
  const today = berlinYmd(now);
  return [...new Set(entries.map(entry => entry.date))].filter(date => date < today);
}

/**
 * What to merge into each day doc. A date with nothing to write is absent.
 *
 * Today and yesterday: last write wins. On a day before yesterday a value never replaces
 * a stored one, except an activity or recovery value of a group whose SentAt is before
 * the Berlin midnight that ends the day: the day was still open then, so the stored value
 * is partial. A day with no SentAt (the importer, old data) is kept. A weigh-in or VO2 max
 * is written there whole, or not at all when the doc has any of its fields.
 *
 * SentAt always moves today. On any earlier day, yesterday included, it moves only when
 * the entry carried every stored field of the group: a field that was not sent can then
 * still be completed.
 */
export function planDayWrites(
  entries: readonly HealthEntry[],
  stored: Record<string, StoredDay | undefined>,
  now: Date,
): Record<string, Record<string, number>> {
  const today = berlinYmd(now);
  const yesterday = addDays(today, -1);
  const plan: Record<string, Record<string, number>> = {};

  for (const { source, date, fields } of entries) {
    const values = fields as Record<string, number>;
    const doc = stored[date] ?? {};
    const isProtected = date < yesterday;
    const update: Record<string, number> = {};

    if (!isProtected) {
      Object.assign(update, values);
    } else if (source === 'weighIn' || source === 'vo2max') {
      const block = source === 'weighIn' ? ['weightKg', 'bodyFatPct', 'weighInAt'] : ['vo2max', 'vo2maxAt'];
      if (!block.some(field => has(doc, field))) Object.assign(update, values);
    }

    // The weigh-in and VO2 max blocks hold none of these fields, so they never stamp.
    const dayEnd = berlinMidnightMs(addDays(date, 1));
    for (const group of SENT_AT_GROUPS) {
      if (isProtected) {
        const sentAt = doc[group.sentAt];
        const open = typeof sentAt === 'number' && sentAt < dayEnd;
        for (const field of group.fields) {
          if (has(values, field) && (open || !has(doc, field))) update[field] = values[field];
        }
      }
      const writes = group.fields.some(field => has(update, field));
      const carriesAll = group.fields.every(field => has(values, field) || !has(doc, field));
      if (writes && (date === today || carriesAll)) update[group.sentAt] = now.getTime();
    }

    // The blocks of one date never share a field: a date has one day block.
    if (Object.keys(update).length > 0) plan[date] = { ...plan[date], ...update };
  }
  return plan;
}
