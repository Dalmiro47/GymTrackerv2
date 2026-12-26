// server-only: src/lib/mcp/trainingSummary.ts
// Pure helpers of get_training_summary: the training weeks and the deload signal.
// Weeks are ISO weeks of the log's calendar day; the caller passes Berlin's today.
import { givesHardSets, sessionKind } from '@/lib/sessionKind';
import { addDays, isoWeekOf } from './week';

type StoredLog = Record<string, unknown>;

/** The hard-set rule of the app's coach (context-builders.ts): 5 to 30 reps, performed, not in a deload. */
const MIN_HARD_REPS = 5;
const MAX_HARD_REPS = 30;

const STALLED_FOR_DELOAD = 3;
const WEEKS_FOR_DELOAD = 6;

export type WeekRow = {
  week: string;
  /** Days, like `deloadSessions`. */
  sessions: number;
  deloadSessions: number;
  daysTrained: number;
  /** Performed sessions by kind, deloads included. */
  strengthSessions: number;
  cardioSessions: number;
  hardSets: Record<string, number>;
};
export type DeloadSignal = {
  suggested: boolean;
  reasons: Array<'stalled_exercises' | 'weeks_without_deload'>;
  /** Full weeks since the last week with a deload or with no session; null with no session at all. */
  weeksSinceDeload: number | null;
};

const objects = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null) : [];

const performedOf = (log: StoredLog) => objects(log.exercises).filter(ex => ex.performed !== false);

/** The last `weeks` ISO weeks up to the one of `today`, oldest first; a week with no session has zeros. */
export function weekRows(logs: StoredLog[], today: string, weeks: number): WeekRow[] {
  const rows = new Map<string, WeekRow>();
  for (let back = weeks - 1; back >= 0; back--) {
    const week = isoWeekOf(addDays(today, -7 * back));
    rows.set(week, { week, sessions: 0, deloadSessions: 0, daysTrained: 0, strengthSessions: 0, cardioSessions: 0, hardSets: {} });
  }
  // `sessions` and `deloadSessions` count days, also with several sessions on one.
  const days = new Set<string>();
  const deloadDays = new Set<string>();
  for (const log of logs) {
    const day = String(log.date);
    const row = rows.get(isoWeekOf(day));
    const performed = performedOf(log);
    if (!row || performed.length === 0) continue;
    if (!days.has(day)) {
      row.sessions += 1;
      row.daysTrained += 1;
    }
    days.add(day);
    const kind = sessionKind(log.exercises);
    if (kind === 'strength') row.strengthSessions += 1;
    if (kind === 'cardio') row.cardioSessions += 1;
    if (log.isDeload === true) {
      if (!deloadDays.has(day)) row.deloadSessions += 1;
      deloadDays.add(day);
      continue;
    }
    for (const ex of performed.filter(e => givesHardSets(e.muscleGroup))) {
      const hard = objects(ex.sets).filter(s => Number(s.reps) >= MIN_HARD_REPS && Number(s.reps) <= MAX_HARD_REPS).length;
      const group = typeof ex.muscleGroup === 'string' && ex.muscleGroup ? ex.muscleGroup : 'Unknown';
      if (hard > 0) row.hardSets[group] = (row.hardSets[group] ?? 0) + hard;
    }
  }
  return [...rows.values()];
}

/** Whether a deload is due, and why. `logs` is the whole window, not only the weeks that are shown. Strength sessions only. */
export function deloadSignal(logs: StoredLog[], today: string, stalledExercises: number): DeloadSignal {
  const weeks = new Map<string, { deload: boolean }>();
  for (const log of logs) {
    // A cardio or other session neither makes a trained week nor counts as a deload.
    if (sessionKind(log.exercises) !== 'strength') continue;
    const week = isoWeekOf(String(log.date));
    weeks.set(week, { deload: weeks.get(week)?.deload === true || log.isDeload === true });
  }

  let weeksSinceDeload: number | null = null;
  if (weeks.size > 0) {
    weeksSinceDeload = 0;
    // The current week is not over: it can only reset the count.
    if (!weeks.get(isoWeekOf(today))?.deload) {
      while (weeks.get(isoWeekOf(addDays(today, -7 * (weeksSinceDeload + 1))))?.deload === false) weeksSinceDeload += 1;
    }
  }

  const reasons: DeloadSignal['reasons'] = [];
  if (stalledExercises >= STALLED_FOR_DELOAD) reasons.push('stalled_exercises');
  if (weeksSinceDeload !== null && weeksSinceDeload >= WEEKS_FOR_DELOAD) reasons.push('weeks_without_deload');
  return { suggested: reasons.length > 0, reasons, weeksSinceDeload };
}
