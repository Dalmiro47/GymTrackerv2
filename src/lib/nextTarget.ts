// The progression engine: the next target of an exercise and its stall count, from
// its past sessions. Pure and with no Firestore import; the MCP tools are its
// only callers, and the app's own cues (repGoal.ts, progression.ts) do not use it.
import { isBetterPR, pickBestSet } from '@/lib/pr';
import type { RepRange } from '@/lib/repGoal';
import { snapToHalf } from '@/lib/rounding';
import { compareSessionIds, parseSessionId } from '@/lib/sessionId';
import { lastPerformedSession } from '@/lib/workoutLogDoc';
import type { CoachTarget, LoggedSet } from '@/types';

type TargetSet = { reps: number; weight: number };

/** One session where the exercise was lifted, with at least one set that has reps. `id` only on a later session of a day. */
export type TargetSession = { id?: string; date: string; isDeload: boolean; sets: TargetSet[] };

type TargetReason = 'no_range' | 'no_session' | 'mixed_weights' | 'missing_sets' | 'increase' | 'confirm_top' | 'add_rep';

type EngineTarget = {
  source: 'engine';
  reason: TargetReason;
  /** One weight for every set, one per set when they differ, or null when it is not known. */
  weight: number | number[] | null;
  reps: number[] | null;
  /** The session the target comes from; a deload only when there is no other. */
  basedOn: { date: string; isDeload: boolean } | null;
  /** The weight to go up from, only with the reason `increase`. */
  increaseFrom?: number;
};

/** The coach's own target: `reason` is their text, and a hold has no weight and no reps. */
type CoachNextTarget = { source: 'coach'; reason: string; basedOn: EngineTarget['basedOn'] } & (
  | { weight: number | number[]; reps: number[] }
  | { hold: true }
);

export type NextTarget = EngineTarget | CoachNextTarget;

export type ProgressInput = {
  /** The past sessions of one exercise, oldest first (`exerciseSessions`). */
  sessions: TargetSession[];
  range: RepRange | null;
  /** The smallest weight step of the exercise. Without it the engine never guesses one. */
  loadIncrementKg?: number | null;
  /** Sessions before this day (YYYY-MM-DD) do not count. */
  progressionSince?: string | null;
  /** The stored coach target; ignored once a session newer than its base day is in `sessions`. */
  coachTarget?: CoachTarget | null;
};

export type Progress = {
  nextTarget: NextTarget;
  stalledSessions: number;
  stalled: boolean;
  lastValidSession: { date: string; weight: number | number[]; reps: number[] } | null;
};

/** This many sessions in a row with no progress are a stall. */
const STALL_SESSIONS = 3;

/** The sessions of one exercise in stored logs, oldest first. A plan and a session with no reps are left out. */
export function exerciseSessions(logs: Record<string, unknown>[], exerciseId: string): TargetSession[] {
  return logs
    .flatMap(log => {
      // The mark is kept beside the session, so a deload is read here as any other log.
      const session = lastPerformedSession([{ ...log, isDeload: false }], exerciseId);
      const sets = (session?.sets ?? [])
        .map(s => ({ reps: Number(s.reps) || 0, weight: Number(s.weight) || 0 }))
        .filter(s => s.reps > 0);
      if (!session || sets.length === 0) return [];
      return [{ ...(session.id ? { id: session.id } : {}), date: session.date, isDeload: log.isDeload === true, sets }];
    })
    .sort((a, b) => compareSessionIds(idOf(a), idOf(b)));
}

const idOf = (session: TargetSession) => session.id ?? session.date;

const repsOf = (session: TargetSession) => session.sets.map(s => s.reps);

/** The weight of every set, or null when they differ. */
const uniformWeight = (session: Pick<TargetSession, 'sets'>): number | null =>
  session.sets.every(s => s.weight === session.sets[0].weight) ? session.sets[0].weight : null;

const weightOf = (session: Pick<TargetSession, 'sets'>) => uniformWeight(session) ?? session.sets.map(s => s.weight);

const isShort = (session: TargetSession, previous: TargetSession | undefined) =>
  previous !== undefined && session.sets.length < previous.sets.length;

/** Every set at the top of the range, at one weight, with no missing set. */
const isTop = (session: TargetSession, previous: TargetSession | undefined, range: RepRange | null) =>
  range !== null && uniformWeight(session) !== null && !isShort(session, previous) && session.sets.every(s => s.reps >= range.max);

/** The rules in order; the first match wins. `valid` holds the sessions that count, oldest first. */
function engineTarget(
  valid: TargetSession[],
  deload: TargetSession | undefined,
  range: RepRange | null,
  loadIncrementKg: number | null,
): EngineTarget {
  const empty = { source: 'engine', weight: null, reps: null, basedOn: null } as const;
  if (!range) return { ...empty, reason: 'no_range' };
  const base = valid.at(-1) ?? deload;
  if (!base) return { ...empty, reason: 'no_session' };

  const previous = valid.at(-2);
  const reps = repsOf(base);
  const target = { source: 'engine', weight: weightOf(base), reps, basedOn: { date: base.date, isDeload: base.isDeload } } as const;

  const weight = uniformWeight(base);
  if (weight === null) return { ...target, reason: 'mixed_weights' };

  if (previous && isShort(base, previous)) {
    const fill = Math.max(reps[reps.length - 1] - 1, range.min);
    return { ...target, reason: 'missing_sets', reps: [...reps, ...Array<number>(previous.sets.length - reps.length).fill(fill)] };
  }

  if (isTop(base, previous, range)) {
    const confirmed =
      previous !== undefined &&
      uniformWeight(previous) === weight &&
      previous.sets.length >= reps.length &&
      isTop(previous, valid.at(-3), range);
    if (!confirmed) return { ...target, reason: 'confirm_top' };
    return {
      ...target,
      reason: 'increase',
      weight: weight > 0 && loadIncrementKg ? snapToHalf(weight + loadIncrementKg) : null,
      reps: reps.map(() => range.min),
      increaseFrom: weight,
    };
  }

  const weakest = reps.indexOf(Math.min(...reps));
  return { ...target, reason: 'add_rep', reps: reps.map((r, i) => (i === weakest ? r + 1 : r)) };
}

/**
 * Sessions in a row that do not beat the best total of reps since the last change of
 * weight. A session at the top of the range or with sets at different weights is
 * skipped. More sets restart the count at once. Fewer sets restart it only when the
 * next session has the same lower number: one short session is skipped.
 */
function countStalled(valid: TargetSession[], range: RepRange | null): number {
  let run: { weight: number; count: number; best: number } | null = null;
  let short: { count: number; total: number } | null = null;
  let stalled = 0;
  valid.forEach((session, i) => {
    const weight = uniformWeight(session);
    if (weight === null) return;
    const count = session.sets.length;
    const total = repsOf(session).reduce((sum, r) => sum + r, 0);

    if (!run || weight !== run.weight || count > run.count) {
      run = { weight, count, best: total };
      short = null;
      stalled = 0;
    } else if (count < run.count) {
      if (short?.count === count) {
        run = { weight, count, best: Math.max(total, short.total) };
        short = null;
        stalled = 0;
      } else {
        short = { count, total };
      }
    } else {
      short = null;
      if (total > run.best) {
        run.best = total;
        stalled = 0;
      } else if (!isTop(session, valid[i - 1], range)) {
        stalled += 1;
      }
    }
  });
  return stalled;
}

/** The `coachTarget` of a stored exercise (read as unknown), or null when it is absent or not a full target. */
export function readCoachTarget(value: unknown): CoachTarget | null {
  if (typeof value !== 'object' || value === null) return null;
  const { sets, hold, reason, basedOnDate, basedOnLogId, setAtMs } = value as Record<string, unknown>;
  if (typeof reason !== 'string' || !reason || (basedOnDate !== null && typeof basedOnDate !== 'string')) return null;
  const logId = parseSessionId(basedOnLogId) ? { basedOnLogId: basedOnLogId as string } : {};
  const common = { reason, basedOnDate, ...logId, setAtMs: Number(setAtMs) || 0 };
  if (hold === true) return { hold, ...common };
  if (!Array.isArray(sets) || sets.length === 0) return null;
  const isSet = (s: unknown): s is TargetSet =>
    typeof s === 'object' && s !== null && Number.isFinite((s as TargetSet).weight) && Number.isFinite((s as TargetSet).reps);
  return sets.every(isSet) ? { sets: sets.map(({ weight, reps }) => ({ weight, reps })), ...common } : null;
}

/** The coach target while no newer session exists. A deload counts as a session here, and so does one before progressionSince. */
function activeCoachTarget(target: CoachTarget | null | undefined, sessions: TargetSession[]): CoachNextTarget | null {
  if (!target) return null;
  const { basedOnDate, reason } = target;
  // A target with no session id is based on the first session of its day.
  const baseId = target.basedOnLogId ?? basedOnDate;
  if (sessions.some(s => baseId === null || basedOnDate === null || compareSessionIds(idOf(s), baseId) > 0)) return null;
  const base = sessions.find(s => idOf(s) === baseId);
  const common = { source: 'coach', reason, basedOn: base ? { date: base.date, isDeload: base.isDeload } : null } as const;
  return 'hold' in target ? { ...common, hold: true } : { ...common, weight: weightOf(target), reps: target.sets.map(s => s.reps) };
}

const totalReps = (session: TargetSession) => repsOf(session).reduce((sum, r) => sum + r, 0);

/** True when `a` beats `b`: the better best set, else more reps in total. */
function beats(a: TargetSession, b: TargetSession): boolean {
  const bestA = pickBestSet(a.sets as LoggedSet[]);
  const bestB = pickBestSet(b.sets as LoggedSet[]);
  if (isBetterPR(bestA, bestB)) return true;
  return !isBetterPR(bestB, bestA) && totalReps(a) > totalReps(b);
}

/**
 * One session per day, the best one and on a tie the later one, so two sessions
 * of a day never confirm a top or count as a stall. `sessions` is oldest first.
 */
function bestPerDay(sessions: TargetSession[]): TargetSession[] {
  const days = new Map<string, TargetSession>();
  for (const session of sessions) {
    const held = days.get(session.date);
    if (!held || !beats(held, session)) days.set(session.date, session);
  }
  return [...days.values()];
}

/** The next target, the stall count and the last valid session of one exercise. */
export function planProgress({ sessions, range, loadIncrementKg, progressionSince, coachTarget }: ProgressInput): Progress {
  const counted = progressionSince ? sessions.filter(s => s.date >= progressionSince) : sessions;
  const valid = bestPerDay(counted.filter(s => !s.isDeload));
  const deload = counted.filter(s => s.isDeload).at(-1);
  const last = valid.at(-1);
  const stalledSessions = countStalled(valid, range);
  return {
    nextTarget: activeCoachTarget(coachTarget, sessions) ?? engineTarget(valid, deload, range, loadIncrementKg ?? null),
    stalledSessions,
    stalled: stalledSessions >= STALL_SESSIONS,
    lastValidSession: last ? { date: last.date, weight: weightOf(last), reps: repsOf(last) } : null,
  };
}
