// server-only: src/lib/mcp/tools.read.ts
// The read tools of the MCP endpoint. No tool takes a uid: the repo is already
// bound to MCP_OWNER_UID. Tool schemas use zod 4 (the `zod4` alias); the app's
// own schemas stay on zod 3.
import { z } from 'zod4';
import type { McpServer } from '@modelcontextprotocol/server';
import { toCoachProfile } from '@/lib/ai/context-builders';
import { MUSCLE_GROUPS_LIST } from '@/lib/constants';
import { displayExerciseName } from '@/lib/exerciseDisplay';
import { WORKOUTS_FROM, checkWorkout, hrBandsPct, type Workout } from '@/lib/health/workouts';
import { DEFAULT_LANGUAGE, isLanguage, type Language } from '@/i18n';
import { exerciseSessions, planProgress, readCoachTarget } from '@/lib/nextTarget';
import { parseRepRange } from '@/lib/repGoal';
import { MAX_SESSION_SEQ, compareSessionIds, sessionDay, sessionsBefore } from '@/lib/sessionId';
import { sessionKind } from '@/lib/sessionKind';
import { groupMarks } from '@/lib/setStructureGroups';
import { lastSessionOrDeload } from '@/lib/workoutLogDoc';
import { withTimeout } from './limits';
import { MAX_HEALTH_DAYS, isSafeDocId, type McpRepo, type McpWriteReads, type RawDoc, type RawList } from './repo.server';
import { errorResult, jsonResult, type ToolResult } from './results';
import { readScheduleItems } from './schedule';
import { deloadSignal, weekRows } from './trainingSummary';
import { WEEK_TIME_ZONE, addDays, berlinYmd, isRealYmd, isoWeekOf, weekRange } from './week';

/** How far back get_current_workout and get_training_summary look for the sessions of each exercise. */
const LAST_SESSION_WINDOW_DAYS = 180;

/** A stalled exercise counts for the deload signal only when its last valid session is at most this old. */
const STALL_FRESH_DAYS = 42;

/** get_health with no `from`: this many days, ending on `to`. */
const DEFAULT_HEALTH_DAYS = 30;
/** get_health leaves hrBands out over a longer range than this, to keep the answer small. */
const MAX_HR_BANDS_DAYS = 31;

/** What the read tools read: the base repo plus three single-purpose reads the write tools also use. */
export type ReadToolsRepo = McpRepo & Pick<McpWriteReads, 'getExercise' | 'getPerformanceEntry' | 'listRoutineHistory'>;

// ─── Input schemas ───────────────────────────────────────────────────

const docId = z
  .string()
  .min(1)
  .max(200)
  .refine(isSafeDocId, { message: 'must be a plain id with no "/"' });

const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'must be a date like 2026-11-15' })
  .refine(v => isRealYmd(v), { message: 'must be a real calendar day' });

export const toolSchemas = {
  list_routines: z.object({}),
  get_routine: z.object({
    id: docId.describe('Routine id from list_routines'),
  }),
  list_exercises: z.object({
    muscleGroup: z.enum(MUSCLE_GROUPS_LIST).optional().describe('Filter by muscle group (stored English key)'),
  }),
  get_recent_logs: z.object({
    days: z.number().int().min(1).max(90).default(14).describe('How many days back, 1 to 90'),
  }),
  get_exercise_history: z.object({
    exerciseId: docId.describe('Exercise id from list_exercises, a routine or a log'),
    days: z.number().int().min(1).max(365).default(120).describe('How many days back to search, 1 to 365'),
    limit: z.number().int().min(1).max(30).default(10).describe('Most sessions to return, 1 to 30'),
  }),
  get_profile: z.object({}),
  get_current_workout: z.object({}),
  get_training_summary: z.object({
    weeks: z.number().int().min(1).max(26).default(6).describe('How many ISO weeks, the current one included, 1 to 26'),
  }),
  get_week_status: z.object({
    week: z
      .string()
      .regex(/^\d{4}-W\d{2}$/, { message: 'must be an ISO week like 2026-W46' })
      .optional()
      .describe('ISO week "YYYY-Www"; default the current week in Europe/Berlin'),
  }),
  get_health: z.object({
    from: ymd.optional().describe('First day, YYYY-MM-DD; default `to` minus 29 days'),
    to: ymd.optional().describe('Last day, YYYY-MM-DD; default today in Europe/Berlin'),
  }),
};

type Args<K extends keyof typeof toolSchemas> = z.infer<(typeof toolSchemas)[K]>;

// ─── Field helpers (stored documents are read as unknown) ────────────

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null) : [];

/**
 * `name` is always the stored name: it is what logs, routines and ids are built
 * on. `displayName` is added only when the app shows something else, which is an
 * untouched seeded exercise on a Spanish profile.
 */
function names(libraryId: string | undefined, storedName: unknown, language: Language) {
  const name = str(storedName) ?? '';
  const shown = displayExerciseName({ exerciseId: libraryId, name }, language);
  return shown !== name ? { name, displayName: shown } : { name };
}

/** Equipment facts of a library exercise; each key is present only when the document holds a valid value. */
function equipmentOf(data: Record<string, unknown>) {
  const warmup = typeof data.warmup === 'object' && data.warmup !== null ? (data.warmup as Record<string, unknown>) : {};
  return {
    warmupTemplate: str(warmup.template),
    loadIncrementKg: num(data.loadIncrementKg) ?? undefined,
    dumbbellLoad: data.dumbbellLoad === 'perHand' || data.dumbbellLoad === 'total' ? data.dumbbellLoad : undefined,
  };
}

/** What the progression engine takes from a library exercise (null when it is gone from the library). */
const progressFieldsOf = (lib: RawDoc | null) => ({
  loadIncrementKg: num(lib?.data.loadIncrementKg),
  progressionSince: str(lib?.data.progressionSince),
  coachTarget: readCoachTarget(lib?.data.coachTarget),
});

/** The stored PR of a performance entry, the one the app shows; null when there is none or a value is not a number. Weight 0 is valid. */
function storedPR(entry: Record<string, unknown> | null) {
  const pr = entry?.personalRecord as { weight?: unknown; reps?: unknown } | null | undefined;
  const weight = num(pr?.weight);
  const reps = num(pr?.reps);
  return weight === null || reps === null ? null : { weight, reps };
}

const languageOf = (profile: Record<string, unknown> | null): Language =>
  isLanguage(profile?.language) ? profile.language : DEFAULT_LANGUAGE;

function routineOut(doc: RawDoc, language: Language) {
  const exercises = records(doc.data.exercises).map(ex => ({
    id: str(ex.id) ?? '',
    ...names(str(ex.id), ex.name, language),
    muscleGroup: str(ex.muscleGroup) ?? '',
    setStructure: str(ex.setStructure) ?? 'normal',
  }));
  // `group` and `groupIncomplete`, each present only when it applies.
  const marks = groupMarks(exercises);
  return {
    id: doc.id,
    name: str(doc.data.name) ?? '',
    description: str(doc.data.description),
    order: num(doc.data.order) ?? undefined,
    exercises: exercises.map((ex, i) => ({ ...ex, ...marks[i] })),
  };
}

/** Working sets as logged, each "<reps>x<weight in kg>" with "?" for a missing value; a fully empty row is not a set. */
const setsOut = (v: unknown) =>
  records(v)
    .map(s => ({ reps: num(s.reps), weight: num(s.weight) }))
    .filter(s => s.reps !== null || s.weight !== null)
    .map(s => `${s.reps ?? '?'}x${s.weight ?? '?'}`);

/**
 * `performed === false` means the exercise was saved as a plan: its sets are a
 * copy of the last session, not a lift. `undefined` predates the flag and counts
 * as performed.
 */
const statusOf = (ex: Record<string, unknown>) => (ex.performed === false ? 'planned' : 'performed');

const logDate = (doc: RawDoc) => str(doc.data.date) ?? sessionDay(doc.id);

/** Logs in session order, the oldest first; the repo orders them by day only. */
const inSessionOrder = (rows: RawDoc[]) => [...rows].sort((a, b) => compareSessionIds(a.id, b.id));

/** `sessionOpen: true` while a workout session started by start_workout is not finished; nothing otherwise. */
const openMark = (doc: RawDoc) => (doc.data.sessionOpen === true ? { sessionOpen: true as const } : {});

/** UTC calendar day `days` before `now`, as YYYY-MM-DD. */
function cutoffYmd(now: Date, days: number): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days));
  return d.toISOString().slice(0, 10);
}

// ─── Health ──────────────────────────────────────────────────────────

/** The numeric fields of a health day, as /api/health/ingest and the importer (stages, exerciseMin) store them. */
const HEALTH_FIELDS = [
  'steps', 'activeKcal', 'restingHr', 'hrvMs', 'respRate', 'sleepMin', 'weightKg', 'bodyFatPct', 'vo2max',
  'sleepCoreMin', 'sleepDeepMin', 'sleepRemMin', 'sleepAwakeMin', 'exerciseMin',
] as const;
/** The instants of a health day, stored as epoch ms and returned as Berlin ISO. */
const HEALTH_TIMES = ['weighInAt', 'sleepStartAt', 'sleepEndAt', 'vo2maxAt'] as const;

const berlinClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: WEEK_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'longOffset',
});

/** An instant as Berlin local time with its offset, e.g. "2026-11-15T07:42:10+01:00". */
function berlinIso(ms: number): string {
  const parts = berlinClock.formatToParts(new Date(ms));
  const pick = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  // "GMT+01:00"; a zero offset prints as plain "GMT".
  const offset = pick('timeZoneName').replace('GMT', '') || '+00:00';
  return `${pick('year')}-${pick('month')}-${pick('day')}T${pick('hour')}:${pick('minute')}:${pick('second')}${offset}`;
}

/** The valid workouts of a health day, as get_health returns them; a malformed one is left out. */
function healthWorkouts(stored: unknown, ymd: string, withBands: boolean) {
  return (Array.isArray(stored) ? stored : [])
    .filter((w): w is Workout => checkWorkout(w, ymd) === null)
    .map(({ hrBands, ...workout }) => ({
      ...workout,
      startAt: berlinIso(workout.startAt),
      endAt: berlinIso(workout.endAt),
      ...(withBands && hrBands ? { hrBands } : {}),
      hrBandsPct: hrBandsPct({ ...workout, hrBands }),
    }));
}

/** Calendar days from `from` to `to`, both included. */
const spanDays = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

// ─── Week status ─────────────────────────────────────────────────────

type PlanExercise = { id: string; name: unknown };
/** Where the routine's exercise list for a log day came from. */
type RoutineBasis = 'history' | 'baseline' | 'current' | 'unknown';
type RoutinePlan = { basis: RoutineBasis; exercises: PlanExercise[] | null };

const planExercises = (v: unknown): PlanExercise[] =>
  records(v).flatMap(ex => {
    const id = str(ex.id);
    return id ? [{ id, name: ex.name }] : [];
  });

/**
 * A log stores `routineId` but no routine version, so the version used on `date`
 * is inferred from the routine history:
 *  - history:  the newest version created on or before that day (Berlin date). An
 *              edit made later on the same day counts as that day's version.
 *  - baseline: no version that old, but the oldest one is a baseline: it records
 *              the state the routine had before history started.
 *  - current:  the routine has no history at all, so it never changed: the
 *              routine document is the version.
 *  - unknown:  anything else (history cut off, or the log is older than the
 *              routine). No exercise is reported as skipped.
 */
function routinePlanOn(date: string, history: RawList, current: RawDoc | null): RoutinePlan {
  const unknown: RoutinePlan = { basis: 'unknown', exercises: null };
  if (history.truncated) return unknown;
  const versions = history.rows
    .flatMap(row => {
      const createdAtMs = num(row.data.createdAtMs);
      const snapshot = row.data.snapshot;
      if (createdAtMs === null || typeof snapshot !== 'object' || snapshot === null) return [];
      return [{
        createdAtMs,
        changeType: str(row.data.changeType),
        exercises: planExercises((snapshot as Record<string, unknown>).exercises),
      }];
    })
    .sort((a, b) => a.createdAtMs - b.createdAtMs);

  if (versions.length === 0) {
    return current ? { basis: 'current', exercises: planExercises(current.data.exercises) } : unknown;
  }
  const onOrBefore = versions.filter(v => berlinYmd(new Date(v.createdAtMs)) <= date);
  if (onOrBefore.length > 0) return { basis: 'history', exercises: onOrBefore[onOrBefore.length - 1].exercises };
  if (versions[0].changeType === 'baseline') return { basis: 'baseline', exercises: versions[0].exercises };
  return unknown;
}

// ─── Handlers ────────────────────────────────────────────────────────

/** Runs a tool body; a failure is logged as a short code and answered with a generic message. */
async function safe(code: string, message: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch {
    // The error itself is not logged: Firestore messages can carry the document path.
    console.error(`[mcp] ${code}_failed`);
    return errorResult(message);
  }
}

export function createReadTools(repo: ReadToolsRepo, now: () => Date = () => new Date()) {
  return {
    list_routines: (_args: Args<'list_routines'>) =>
      safe('list_routines', 'Could not read the routines. Try again later.', async () => {
        const [list, profile] = await Promise.all([repo.listRoutines(), repo.getProfile()]);
        const language = languageOf(profile);
        return jsonResult({
          returned: list.rows.length,
          truncated: list.truncated,
          routines: list.rows.map(doc => routineOut(doc, language)),
        });
      }),

    get_routine: ({ id }: Args<'get_routine'>) =>
      safe('get_routine', 'Could not read the routine. Try again later.', async () => {
        const [doc, profile] = await Promise.all([repo.getRoutine(id), repo.getProfile()]);
        if (!doc) return errorResult(`No routine with id "${id}".`);
        const out = routineOut(doc, languageOf(profile));
        // The rep range lives on the exercise document; the routine only keeps a copy.
        const stored = records(doc.data.exercises);
        const ids = [...new Set(out.exercises.map(ex => ex.id).filter(isSafeDocId))];
        const library = new Map(
          await Promise.all(ids.map(async exId => [exId, await repo.getExercise(exId)] as const)),
        );
        return jsonResult({
          ...out,
          exercises: out.exercises.map((ex, i) => {
            const lib = library.get(ex.id) ?? null;
            const progressiveOverload = str(lib ? lib.data.progressiveOverload : stored[i].progressiveOverload);
            return {
              ...ex,
              progressiveOverload,
              repRange: parseRepRange(progressiveOverload),
              // Library fields only: the routine's copy does not hold them.
              ...(lib ? equipmentOf(lib.data) : {}),
              // Only present when false: the exercise is gone from the library.
              ...(lib ? {} : { inLibrary: false }),
            };
          }),
        });
      }),

    list_exercises: ({ muscleGroup }: Args<'list_exercises'>) =>
      safe('list_exercises', 'Could not read the exercises. Try again later.', async () => {
        const [list, profile] = await Promise.all([repo.listExercises(muscleGroup), repo.getProfile()]);
        const language = languageOf(profile);
        const exercises = list.rows
          .map(doc => ({
            id: doc.id,
            ...names(doc.id, doc.data.name, language),
            muscleGroup: str(doc.data.muscleGroup) ?? '',
            targetNotes: str(doc.data.targetNotes),
            progressiveOverload: str(doc.data.progressiveOverload),
            exerciseSetup: str(doc.data.exerciseSetup),
            ...equipmentOf(doc.data),
          }))
          .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
        return jsonResult({ returned: exercises.length, truncated: list.truncated, exercises });
      }),

    get_recent_logs: ({ days }: Args<'get_recent_logs'>) =>
      safe('get_recent_logs', 'Could not read the workout logs. Try again later.', async () => {
        const from = cutoffYmd(now(), days);
        // One doc per session: `days` back plus today.
        const [list, profile] = await Promise.all([repo.getLogsSince(from, (days + 1) * MAX_SESSION_SEQ), repo.getProfile()]);
        const language = languageOf(profile);
        const logs = inSessionOrder(list.rows).reverse().map(doc => ({
          date: logDate(doc),
          sessionId: doc.id,
          kind: sessionKind(doc.data.exercises),
          routineId: str(doc.data.routineId),
          routineName: str(doc.data.routineName),
          isDeload: doc.data.isDeload === true,
          notes: str(doc.data.notes),
          // Written by the workout tools: the coach summary, and the open marker only while the session is open.
          coachNotes: str(doc.data.coachNotes),
          // Whole minutes, stored by finish_workout or log_past_workout.
          duration: num(doc.data.duration) ?? undefined,
          ...openMark(doc),
          exercises: records(doc.data.exercises).map(ex => ({
            exerciseId: str(ex.exerciseId) ?? '',
            ...names(str(ex.exerciseId), ex.name, language),
            muscleGroup: str(ex.muscleGroup) ?? '',
            setStructure: str(ex.setStructureOverride) ?? str(ex.setStructure) ?? 'normal',
            status: statusOf(ex),
            sets: setsOut(ex.sets),
            notes: str(ex.notes),
          })),
        }));
        return jsonResult({ days, from, returned: logs.length, truncated: list.truncated, logs });
      }),

    get_exercise_history: ({ exerciseId, days, limit }: Args<'get_exercise_history'>) =>
      safe('get_exercise_history', 'Could not read the exercise history. Try again later.', async () => {
        const from = cutoffYmd(now(), days);
        const [list, profile] = await Promise.all([repo.getLogsSince(from, (days + 1) * MAX_SESSION_SEQ), repo.getProfile()]);
        const matches = inSessionOrder(list.rows)
          .reverse()
          .flatMap(doc => {
            const ex = records(doc.data.exercises).find(e => e.exerciseId === exerciseId);
            return ex ? [{ date: logDate(doc), sessionId: doc.id, isDeload: doc.data.isDeload === true, ex }] : [];
          });
        const sessions = matches.slice(0, limit).map(({ date, sessionId, isDeload, ex }) => ({
          date,
          sessionId,
          isDeload,
          status: statusOf(ex),
          sets: setsOut(ex.sets),
        }));
        const newest = matches[0]?.ex;
        return jsonResult({
          exerciseId,
          ...(newest ? names(exerciseId, newest.name, languageOf(profile)) : { name: null }),
          days,
          from,
          returned: sessions.length,
          truncated: matches.length > sessions.length || list.truncated,
          sessions,
        });
      }),

    get_profile: (_args: Args<'get_profile'>) =>
      safe('get_profile', 'Could not read the profile. Try again later.', async () => {
        const profile = await repo.getProfile();
        // toCoachProfile picks the coach fields only: no email, no name, no date of birth.
        return jsonResult({ ...toCoachProfile(profile), language: languageOf(profile) });
      }),

    get_current_workout: (_args: Args<'get_current_workout'>) =>
      safe('get_current_workout', 'Could not read the workout session. Try again later.', async () => {
        const today = berlinYmd(now());
        // A session that runs past midnight keeps the day it started on, so yesterday counts too.
        const recent = await repo.getLogsBetween(addDays(today, -1), today, 2 * MAX_SESSION_SEQ);
        const doc = inSessionOrder(recent.rows).filter(row => row.data.sessionOpen === true).at(-1);
        if (!doc) return jsonResult({ today, timeZone: WEEK_TIME_ZONE, session: null });

        const date = logDate(doc);
        // Whole minutes since start_workout; null when the log has no readable start.
        const startedAt = num(doc.data.startedAt);
        const elapsedMs = startedAt === null ? -1 : now().getTime() - startedAt;
        const elapsedMin = elapsedMs >= 0 ? Math.floor(elapsedMs / 60_000) : null;
        const logged = records(doc.data.exercises);
        const ids = [...new Set(logged.map(ex => str(ex.exerciseId)).filter(isSafeDocId))];
        const [history, profile, library, entries] = await Promise.all([
          repo.getLogsSince(addDays(date, -LAST_SESSION_WINDOW_DAYS), (LAST_SESSION_WINDOW_DAYS + 2) * MAX_SESSION_SEQ),
          repo.getProfile(),
          Promise.all(ids.map(async id => [id, await repo.getExercise(id)] as const)).then(rows => new Map(rows)),
          Promise.all(ids.map(async id => [id, await repo.getPerformanceEntry(id)] as const)).then(rows => new Map(rows)),
        ]);
        const language = languageOf(profile);
        // Newest first: every session before the open one, earlier ones of its day included.
        const past = sessionsBefore(history.rows.map(row => ({ ...row.data, id: row.id, date: logDate(row) })), doc.id);

        const structures = logged.map(ex => ({
          id: str(ex.exerciseId) ?? '',
          setStructure: str(ex.setStructureOverride) ?? str(ex.setStructure) ?? 'normal',
        }));
        const marks = groupMarks(structures);

        const exercises = logged.map((ex, i) => {
          const exerciseId = structures[i].id;
          const lib = library.get(exerciseId) ?? null;
          const status = statusOf(ex);
          const progressiveOverload = str(lib ? lib.data.progressiveOverload : ex.progressiveOverload);
          const last = lastSessionOrDeload(past, exerciseId);
          const range = parseRepRange(progressiveOverload);
          // From `past` only, so it stays the same while the sets of this session are logged.
          const { nextTarget } = planProgress({ sessions: exerciseSessions(past, exerciseId), range, ...progressFieldsOf(lib) });
          return {
            exerciseId,
            ...names(str(ex.exerciseId), ex.name, language),
            muscleGroup: str(ex.muscleGroup) ?? '',
            setStructure: structures[i].setStructure,
            ...marks[i],
            status,
            // A planned exercise's sets are a copy of the last session, so they are left out.
            ...(status === 'performed' ? { sets: setsOut(ex.sets) } : {}),
            exerciseSetup: str(lib ? lib.data.exerciseSetup : ex.exerciseSetup),
            // The target: the rep range, and the sets of the last session that was lifted and was not a deload
            // (the newest deload, marked as one, when there is no other).
            progressiveOverload,
            repRange: range,
            ...(lib ? equipmentOf(lib.data) : {}),
            // Only present when false: the exercise is gone from the library.
            ...(lib ? {} : { inLibrary: false }),
            lastSession: last ? { date: last.date, sets: setsOut(last.sets), ...(last.isDeload ? { isDeload: true } : {}) } : null,
            personalRecord: storedPR(entries.get(exerciseId) ?? null),
            nextTarget,
          };
        });

        return jsonResult({
          today,
          timeZone: WEEK_TIME_ZONE,
          session: {
            date,
            sessionId: doc.id,
            routineId: str(doc.data.routineId),
            routineName: str(doc.data.routineName),
            sessionOpen: true,
            elapsedMin,
            notes: str(doc.data.notes),
            // The first exercise that is still planned, or null when every exercise has a logged set.
            next: exercises.find(ex => ex.status === 'planned')?.exerciseId ?? null,
            exercises,
          },
        });
      }),

    get_training_summary: ({ weeks }: Args<'get_training_summary'>) =>
      safe('get_training_summary', 'Could not read the training summary. Try again later.', async () => {
        const today = berlinYmd(now());
        const windowStart = addDays(today, -LAST_SESSION_WINDOW_DAYS);
        // On a Sunday, 26 weeks start one day before the window.
        const firstMonday = weekRange(isoWeekOf(addDays(today, -7 * (weeks - 1))))?.monday ?? windowStart;
        const from = firstMonday < windowStart ? firstMonday : windowStart;
        const [logList, routines, exercises, profile] = await Promise.all([
          repo.getLogsBetween(from, today, (LAST_SESSION_WINDOW_DAYS + 2) * MAX_SESSION_SEQ),
          repo.listRoutines(),
          repo.listExercises(),
          repo.getProfile(),
        ]);
        const language = languageOf(profile);
        const logs = logList.rows.map(row => ({ ...row.data, id: row.id, date: logDate(row) }));
        const library = new Map(exercises.rows.map(row => [row.id, row]));

        // An exercise of several routines appears once, where it comes first.
        const inRoutines = new Map<string, Record<string, unknown>>();
        for (const ex of routines.rows.flatMap(row => records(row.data.exercises))) {
          const id = str(ex.id);
          if (id && !inRoutines.has(id)) inRoutines.set(id, ex);
        }

        const rows = [...inRoutines].flatMap(([exerciseId, copy]) => {
          const lib = library.get(exerciseId) ?? null;
          const source = lib ? lib.data : copy;
          const muscleGroup = str(source.muscleGroup) ?? '';
          if (muscleGroup === 'Cardio' || muscleGroup === 'Other') return [];
          const progressFields = progressFieldsOf(lib);
          const { nextTarget, stalledSessions, stalled, lastValidSession } = planProgress({
            sessions: exerciseSessions(logs, exerciseId),
            range: parseRepRange(str(source.progressiveOverload)),
            ...progressFields,
          });
          return [{
            exerciseId,
            ...names(exerciseId, source.name, language),
            muscleGroup,
            // Only present when false: the exercise is gone from the library.
            ...(lib || exercises.truncated ? {} : { inLibrary: false }),
            progressionSince: progressFields.progressionSince,
            stalledSessions,
            stalled,
            nextTarget,
            lastValidSession,
          }];
        });

        const freshFrom = addDays(today, -STALL_FRESH_DAYS);
        const stalledNow = rows.filter(ex => ex.stalled && ex.lastValidSession !== null && ex.lastValidSession.date >= freshFrom).length;
        return jsonResult({
          today,
          weeks: weekRows(logs, today, weeks),
          exercises: rows,
          deload: deloadSignal(logs, today, stalledNow),
          // Only present when true: more routines or exercises exist than one read returns.
          ...(routines.truncated || exercises.truncated ? { truncated: true } : {}),
        });
      }),

    get_week_status: ({ week }: Args<'get_week_status'>) =>
      safe('get_week_status', 'Could not read the week. Try again later.', async () => {
        const today = berlinYmd(now());
        const currentWeek = isoWeekOf(today);
        const range = weekRange(week ?? currentWeek);
        if (!range) return errorResult(`"${week}" is not an ISO week. Use YYYY-Www, for example ${currentWeek}.`);

        // One log per session and one schedule doc per day.
        const [logList, scheduleList, routineList, profile] = await Promise.all([
          repo.getLogsBetween(range.monday, range.sunday, 7 * MAX_SESSION_SEQ),
          repo.getScheduleBetween(range.monday, range.sunday, 7),
          repo.listRoutines(),
          repo.getProfile(),
        ]);
        const language = languageOf(profile);
        const logsByDate = new Map<string, RawDoc[]>();
        for (const doc of inSessionOrder(logList.rows)) logsByDate.set(logDate(doc), [...(logsByDate.get(logDate(doc)) ?? []), doc]);
        const scheduleByDate = new Map(scheduleList.rows.map(doc => [logDate(doc), readScheduleItems(doc.data.items)]));

        // History and, when the list does not hold it, the document of each routine used this week.
        const routineIds = [
          ...new Set(logList.rows.flatMap(doc => (isSafeDocId(doc.data.routineId) ? [doc.data.routineId] : []))),
        ];
        const routineReads = new Map(
          await Promise.all(
            routineIds.map(async routineId => {
              const listed = routineList.rows.find(r => r.id === routineId) ?? null;
              const [history, current] = await Promise.all([
                repo.listRoutineHistory(routineId),
                listed ? Promise.resolve(listed) : repo.getRoutine(routineId),
              ]);
              return [routineId, { history, current }] as const;
            }),
          ),
        );

        const performedRoutineIds = new Set<string>();
        let daysTrained = 0;
        let strengthSessions = 0;
        let cardioSessions = 0;

        const sessionOut = (date: string, doc: RawDoc) => {
          const routineId = str(doc.data.routineId);
          const reads = routineId ? routineReads.get(routineId) : undefined;
          const plan = reads ? routinePlanOn(date, reads.history, reads.current) : null;
          const planIds = plan?.exercises ? new Set(plan.exercises.map(ex => ex.id)) : null;

          const logged = records(doc.data.exercises);
          const loggedIds = new Set(logged.map(ex => str(ex.exerciseId)));
          const exercises = [
            ...logged.map(ex => {
              const exerciseId = str(ex.exerciseId) ?? '';
              const status = statusOf(ex);
              return {
                exerciseId,
                ...names(str(ex.exerciseId), ex.name, language),
                status,
                // A planned exercise's sets are a copy of the last session, so they are left out.
                ...(status === 'performed' ? { sets: setsOut(ex.sets) } : {}),
                // Only present when false: added to the log by hand, or swapped in.
                ...(planIds && !planIds.has(exerciseId) ? { inRoutine: false } : {}),
              };
            }),
            ...(plan?.exercises ?? [])
              .filter(ex => !loggedIds.has(ex.id))
              .map(ex => ({ exerciseId: ex.id, ...names(ex.id, ex.name, language), status: 'skipped' })),
          ];

          const performed = exercises.some(ex => ex.status === 'performed');
          const kind = sessionKind(doc.data.exercises);
          if (performed) {
            if (routineId) performedRoutineIds.add(routineId);
            if (kind === 'strength') strengthSessions++;
            if (kind === 'cardio') cardioSessions++;
          }
          return {
            sessionId: doc.id,
            kind,
            routineId,
            routineName: str(doc.data.routineName),
            isDeload: doc.data.isDeload === true,
            status: performed ? 'performed' : 'planned',
            ...openMark(doc),
            routineBasis: plan?.basis,
            notes: str(doc.data.notes),
            exercises,
          };
        };

        const days = range.days.map(date => {
          // A day with no schedule document and a day with no items read the same.
          const items = scheduleByDate.get(date) ?? [];
          const scheduled = items.length > 0 ? items : null;
          const sessions = (logsByDate.get(date) ?? []).map(doc => sessionOut(date, doc));
          const done = sessions.filter(s => s.status === 'performed');
          if (done.length > 0) daysTrained++;
          const session = done.find(s => s.kind === 'strength') ?? sessions[0] ?? null;
          return { date, session, sessions, scheduled };
        });

        const daysPerWeekTarget = toCoachProfile(profile).daysPerWeekTarget ?? null;
        return jsonResult({
          week: range.week,
          monday: range.monday,
          sunday: range.sunday,
          today,
          timeZone: WEEK_TIME_ZONE,
          daysPerWeekTarget,
          sessionsDone: daysTrained,
          sessionsRemaining: daysPerWeekTarget === null ? null : Math.max(0, daysPerWeekTarget - daysTrained),
          daysTrained,
          strengthSessions,
          cardioSessions,
          routinesNotDone: routineList.rows
            .filter(doc => !performedRoutineIds.has(doc.id))
            .map(doc => ({ id: doc.id, name: str(doc.data.name) ?? '' })),
          truncated: logList.truncated || scheduleList.truncated || routineList.truncated,
          days,
        });
      }),

    get_health: ({ from, to }: Args<'get_health'>) =>
      safe('get_health', 'Could not read the health data. Try again later.', async () => {
        const today = berlinYmd(now());
        const end = to ?? today;
        const start = from ?? addDays(end, -(DEFAULT_HEALTH_DAYS - 1));
        if (start > end) return errorResult(`from ${start} is after to ${end}.`);
        const span = spanDays(start, end);
        if (span > MAX_HEALTH_DAYS) {
          return errorResult(`${start} to ${end} is ${span} days; the most is ${MAX_HEALTH_DAYS}.`);
        }

        const hrBandsOmitted = span > MAX_HR_BANDS_DAYS;
        // One doc per day, so the span is the bound.
        const list = await repo.getHealthBetween(start, end, span);
        const days = list.rows
          .map(doc => {
            const day: Record<string, unknown> = { date: logDate(doc) };
            for (const field of HEALTH_FIELDS) {
              const value = num(doc.data[field]);
              if (value !== null) day[field] = value;
            }
            for (const field of HEALTH_TIMES) {
              const ms = num(doc.data[field]);
              if (ms !== null) day[field] = berlinIso(ms);
            }
            const workouts = healthWorkouts(doc.data.workouts, logDate(doc), !hrBandsOmitted);
            if (workouts.length > 0) day.workouts = workouts;
            return day;
          })
          .sort((a, b) => String(a.date).localeCompare(String(b.date)));
        return jsonResult({
          from: start,
          to: end,
          today,
          timeZone: WEEK_TIME_ZONE,
          returned: days.length,
          truncated: list.truncated,
          ...(hrBandsOmitted ? { hrBandsOmitted } : {}),
          days,
        });
      }),
  };
}

// ─── Registration ────────────────────────────────────────────────────

const NAMES_NOTE =
  '`name` is the stored name; `displayName` appears only when the app shows a different (Spanish) name.';
const EQUIPMENT_NOTE =
  'When set: warmupTemplate, loadIncrementKg (smallest weight step in kg) and dumbbellLoad ("perHand" = one dumbbell, "total" = both).';
const GROUP_NOTE =
  'Supersets and trisets: exercises with the same `group` number are done together; groupIncomplete true marks a ' +
  'superset or triset that lacks a partner (a superset is exactly 2 exercises in a row, a triset exactly 3).';
const TARGET_NOTE =
  'nextTarget is the target of the next session, computed from the valid sessions (lifted, not a deload, not before ' +
  'progressionSince) of the last 180 days: weight in kg (a list with one weight per set when they differ) and reps per ' +
  'set, basedOn the session it comes from (isDeload true when only deloads exist). reason: add_rep (one more rep on the ' +
  'weakest set), confirm_top (every set at the top of the range, repeat it once), increase (at the top twice: go up from ' +
  'increaseFrom; weight null means no known step, so ask the owner), missing_sets (same weight, with the missing sets ' +
  'filled in), mixed_weights (repeat as it was), no_range or no_session (no target). source "coach" is a target ' +
  'set with set_coach_target, with its own reason: hold true means no weight and no reps. It ends when a newer session is logged. ' +
  'basedOn gives the day only, and of several sessions on one day only the best counts.';
const UTC_NOTE ='The window is cut on the server\'s UTC date, so it can be one day wider than the local view.';
const OPEN_NOTE =
  'sessionOpen true marks a workout session that start_workout opened and finish_workout has not closed yet; it is absent otherwise.';
const SETS_NOTE =
  'Each set is a string "<reps>x<weight in kg>", reps x kg and never weight x reps: "12x50" is 12 reps at 50 kg, ' +
  '"10x52.5" is 10 reps at 52.5 kg; "?" is a missing value.';
const STATUS_NOTE =
  'status "planned" means the exercise was saved as a plan and its sets are a copy of the last session, not a lift.';

export function registerReadTools(server: McpServer, repo: ReadToolsRepo, now?: () => Date) {
  const tools = createReadTools(repo, now);
  const annotations = { readOnlyHint: true };

  server.registerTool(
    'list_routines',
    {
      title: 'List routines',
      description: `The owner's workout routines in app order (at most 50), each with its exercises. ${GROUP_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.list_routines,
      annotations,
    },
    withTimeout(tools.list_routines),
  );

  server.registerTool(
    'get_routine',
    {
      title: 'Get routine',
      description:
        `One routine with its exercises. progressiveOverload is the rep range from the exercise library and ` +
        `repRange its parsed form (null when it has no numeric range); inLibrary false means the exercise is no ` +
        `longer in the library and the range is the routine's stored copy. ${GROUP_NOTE} ${EQUIPMENT_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.get_routine,
      annotations,
    },
    withTimeout(tools.get_routine),
  );

  server.registerTool(
    'list_exercises',
    {
      title: 'List exercises',
      description:
        `The exercise library (at most 300), sorted by stored name. targetNotes is the target area, ` +
        `progressiveOverload the rep range. ${EQUIPMENT_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.list_exercises,
      annotations,
    },
    withTimeout(tools.list_exercises),
  );

  server.registerTool(
    'get_recent_logs',
    {
      title: 'Recent workout logs',
      description:
        `Workout logs of the last \`days\` days (default 14, max 90), one per session, newest first, each with its day, ` +
        `sessionId and kind (strength, cardio or other). ${SETS_NOTE} ` +
        `${STATUS_NOTE} isDeload marks a deload or a comeback session: a deload made in the app holds reduced weights and sets, ` +
        `one marked with set_log_deload holds the sets as lifted. coachNotes is the coach summary and ` +
        `duration the length in whole minutes that finish_workout or log_past_workout stored for that session, when there is one. ${OPEN_NOTE} ${UTC_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.get_recent_logs,
      annotations,
    },
    withTimeout(tools.get_recent_logs),
  );

  server.registerTool(
    'get_exercise_history',
    {
      title: 'Exercise history',
      description:
        `Sessions of one exercise in the last \`days\` days (default 120, max 365), newest first, ` +
        `at most \`limit\` (default 10, max 30), each with its day and sessionId. ${SETS_NOTE} ${STATUS_NOTE} ${UTC_NOTE}`,
      inputSchema: toolSchemas.get_exercise_history,
      annotations,
    },
    withTimeout(tools.get_exercise_history),
  );

  server.registerTool(
    'get_profile',
    {
      title: 'Training profile',
      description:
        'The owner\'s training profile: goal, days per week, session length, training age, constraints, age in years, ' +
        'and the app language (en or es).',
      inputSchema: toolSchemas.get_profile,
      annotations,
    },
    withTimeout(tools.get_profile),
  );

  server.registerTool(
    'get_current_workout',
    {
      title: 'Current workout',
      description:
        `The open workout session, started with start_workout: a log of today in Europe/Berlin, or of yesterday ` +
        `when the session runs past midnight; sessionId names it. session is null when none is open. Each exercise is performed (with ` +
        `its logged sets: the position in the array, counted from 1, is the set number that log_set takes) or planned (no set logged yet). next is the id of the first planned ` +
        `exercise. elapsedMin is the whole minutes since start_workout (null when unknown). The target of an exercise is its rep range (progressiveOverload, repRange) and lastSession: the ` +
        `sets of the last session where it was lifted, not a deload, in the last 180 days; when only deload sessions exist, ` +
        `the newest of them with isDeload true (null when none). Earlier sessions of the same day count too, and ` +
        `lastSession gives the day only. personalRecord is the stored PR of the exercise (the heaviest single set; reps break a tie), null when there is none; ` +
        `it includes sets already logged in this session. Use it, not get_exercise_history, to show the PR. ${TARGET_NOTE} It does not change while the sets of this session are logged. A ` +
        `routine stores no set count; use the count of lastSession. ${SETS_NOTE} Log each set with log_set and ` +
        `close the session with finish_workout. ` +
        `Edit the open session with add_workout_exercise, remove_workout_exercise, replace_workout_exercise, ` +
        `reorder_workout_exercises, remove_last_set and repeat_last. ${GROUP_NOTE} ${EQUIPMENT_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.get_current_workout,
      annotations,
    },
    withTimeout(tools.get_current_workout),
  );

  server.registerTool(
    'get_training_summary',
    {
      title: 'Training summary',
      description:
        `The state of the training. exercises: each exercise of the current routines once (Cardio and ` +
        `Other left out) with nextTarget, stalledSessions (sessions in a row with no more total reps at the same weight), ` +
        `stalled (3 or more) and lastValidSession. ${TARGET_NOTE} weeks: the last \`weeks\` ISO weeks in Europe/Berlin ` +
        `(default 6, max 26), oldest first and the current one included, with sessions, deloadSessions (part of sessions) ` +
        `and daysTrained (all three count days), strengthSessions and cardioSessions (performed sessions, deloads included) ` +
        `and hardSets, the direct sets of 5 to 30 reps per muscle group outside deloads. lastValidSession gives the day only. ` +
        `deload: suggested, its reasons ` +
        `(stalled_exercises = 3 or more stalled exercises trained in the last 42 days, weeks_without_deload = 6 or more ` +
        `weeks) and weeksSinceDeload, the full weeks since the last week with a deload or with no session. An open session ` +
        `counts with the sets logged so far; use get_current_workout during a workout. ${NAMES_NOTE}`,
      inputSchema: toolSchemas.get_training_summary,
      annotations,
    },
    withTimeout(tools.get_training_summary),
  );

  server.registerTool(
    'get_week_status',
    {
      title: 'Week status',
      description:
        `One ISO week, Monday to Sunday in Europe/Berlin (default: the current week): each day with ` +
        `sessions (every session, in order, each with sessionId and kind) and session (the first performed strength ` +
        `one, else the first), and each exercise as performed, planned or skipped. ${SETS_NOTE} planned = saved as a plan, not lifted; ` +
        `on a day before today, planned means the exercise was not lifted. skipped = in the routine version of ` +
        `that day, not in that session's log (a routine edit later the same day counts as that day's version; ` +
        `routineBasis "unknown" means no version was found and nothing is marked skipped). sessionsDone counts ` +
        `days with at least one performed exercise; sessionsRemaining is the profile's days-per-week target ` +
        `minus that (null without a target); routinesNotDone lists routines with no performed session this week. ` +
        `daysTrained counts days; strengthSessions and cardioSessions count performed sessions, deloads included. ` +
        `scheduled is the day's schedule, written with set_schedule_day and separate from session: null when ` +
        `nothing is scheduled, else a list of items of kind "routine" (routineId, and routineName as it was when ` +
        `the day was scheduled), "activity" (a short text) or "rest". ` +
        `${OPEN_NOTE} ${NAMES_NOTE}`,
      inputSchema: toolSchemas.get_week_status,
      annotations,
    },
    withTimeout(tools.get_week_status),
  );

  server.registerTool(
    'get_health',
    {
      title: 'Health data',
      description:
        `Apple Health and scale values per day, from \`from\` to \`to\` (YYYY-MM-DD, both included; default the ` +
        `last 30 days ending today in Europe/Berlin; with only \`from\`, up to today; at most 366 days), oldest ` +
        `first. Only days with data appear, and a missing field means no data for that day. Units: steps (count), ` +
        `activeKcal (kcal), restingHr (bpm), hrvMs (ms), respRate (breaths/min), sleepMin (minutes asleep from 18:00 ` +
        `of the previous day (Berlin) to the last send that day; usually the night that ends on that date), ` +
        `weightKg (kg), bodyFatPct (%). weighInAt is the time of that day's weigh-in in Europe/Berlin with its ` +
        `offset; weightKg and bodyFatPct come from the last weigh-in sent that day. sleepStartAt and sleepEndAt ` +
        `(Europe/Berlin with offset) are the start and end of the night that ends on that date, awake time ` +
        `included, so the window is longer than sleepMin. vo2max (ml/kg/min) is the Apple Watch Cardio Fitness ` +
        `estimate, recorded only on some days; vo2maxAt is the time of that sample. sleepCoreMin, sleepDeepMin and ` +
        `sleepRemMin are the minutes of each sleep stage in the same night as sleepMin (Unspecified sleep is in no ` +
        `stage, so they can add up to less than sleepMin); sleepAwakeMin is the minutes awake between the first and ` +
        `the last asleep segment of that night. exerciseMin is the Apple Watch exercise minutes of the day. These ` +
        `five come from a periodic Apple Health import, not the daily send, so the most recent days may lack them. ` +
        `workouts are the Apple Watch workouts that start on that day, by start: type, indoor (missing = unknown), ` +
        `startAt and endAt (Europe/Berlin with offset), durationSec (pauses excluded), distanceM, activeKcal, totalKcal ` +
        `(active + basal), avgHr, maxHr, zones, hrBands and hrBandsPct. zones are Apple's own five heart rate zones, ` +
        `lowest first: sec is the seconds from min up to but not including max, with the limits in force that day, so ` +
        `compare the limits before comparing workouts over time; missing zones mean no data. hrBands holds the seconds at each whole bpm, for a ` +
        `custom range such as 115 to 120; a custom range is an estimate that is usually low, and zones are the reference; hrBandsPct is the percent ` +
        `of durationSec it covers. A range over ${MAX_HR_BANDS_DAYS} days leaves hrBands out and sets hrBandsOmitted. ` +
        `Workout kcal and minutes are already inside activeKcal: never add them again. exerciseMin is a different ` +
        `measure from workout minutes. workouts come from the same periodic import, from ${WORKOUTS_FROM} on, so recent ` +
        `days can lack them. A workout and a session of the app can be the same one: they are when the session has a ` +
        `performed Cardio exercise and a start time and the two times overlap. With no start time it is only probable, ` +
        `when that day has one cardio session and one indoor workout; else ask the user. The app session is the main ` +
        `one and the workout is extra detail, never a second session.`,
      inputSchema: toolSchemas.get_health,
      annotations,
    },
    withTimeout(tools.get_health),
  );
}
