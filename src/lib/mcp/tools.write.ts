// server-only: src/lib/mcp/tools.write.ts
// The write tools of the MCP endpoint: they add exercises and routines, edit the
// exercise list of a routine, edit a few fields of an exercise, set the
// schedule of a day, run and edit a live workout session, store a workout
// that is already done, mark a stored log as a deload, and set the coach's target of an exercise. No tool takes a uid, and none
// removes a document. Every check runs before the batch is opened, so a refused call
// writes nothing. Documents come only from the builders the app uses (routineDoc,
// exerciseDoc, routineHistoryPlan), so the app and the MCP store the same shape.
import { z } from 'zod4';
import type { McpServer } from '@modelcontextprotocol/server';
import type { CoachTarget, Exercise, ExerciseData, ExercisePerformanceEntry, LoggedExercise, LoggedSet, MuscleGroup, PersonalRecord, RoutineExercise, WarmupConfig, WorkoutLog } from '@/types';
import type { RoutineVersion } from '@/types/routineHistory';
import { MUSCLE_GROUPS_LIST, WARMUP_TEMPLATES } from '@/lib/constants';
import { buildExerciseDoc } from '@/lib/exerciseDoc';
import { displayExerciseName } from '@/lib/exerciseDisplay';
import { buildExerciseDocId, toSlug } from '@/lib/ids';
import { buildRoutineCreateFields, buildRoutineUpdateFields, type RoutineExerciseEntry } from '@/lib/routineDoc';
import { addRoutineExerciseAt, removeRoutineExerciseAt, replaceRoutineExerciseAt } from '@/lib/routineEditing';
import { planRoutineVersions } from '@/lib/routineHistoryPlan';
import { bestPRFromLogs, liftedInLaterSession, needsEntryRevert, needsPRRescan, planEntryReplan, planEntryRevert, planPerformanceEntry } from '@/lib/performanceEntryPlan';
import { exerciseSessions, readCoachTarget } from '@/lib/nextTarget';
import { isBetterPR } from '@/lib/pr';
import { parseRepRange } from '@/lib/repGoal';
import { groupMarks, groupSizeOf, newIncompleteRuns, sameGroups } from '@/lib/setStructureGroups';
import { MAX_SESSION_SEQ, compareSessionIds, nextSessionId, parseSessionId, sessionDay, sessionsBefore } from '@/lib/sessionId';
import { slugify } from '@/lib/utils';
import {
  buildWorkoutLogDoc,
  lastSessionOrDeload,
  plannedLogExercise,
  prefillSetsFrom,
  type PlannedLogExerciseInput,
} from '@/lib/workoutLogDoc';
import { SET_STRUCTURE_OPTIONS } from '@/types/setStructure';
import { withTimeout } from './limits';
import { isSafeDocId, type McpRepoWithWriteReads, type RawDoc } from './repo.server';
import {
  EXERCISE_REMOVABLE_FIELDS,
  MAX_COACH_NOTES_LENGTH,
  MAX_DURATION_MIN,
  type ExerciseFieldChange,
  type McpWriteRepo,
  type PerformanceEntryWrite,
  type RoutineCascade,
} from './repo.write.server';
import { errorResult, jsonResult, type ToolResult } from './results';
import {
  MAX_ACTIVITY_LENGTH,
  MAX_SCHEDULE_ITEMS,
  SCHEDULE_DAYS_AHEAD,
  readScheduleItems,
  scheduleWindow,
  type ScheduleItem,
} from './schedule';
import { WEEK_TIME_ZONE, addDays, berlinMidnightMs, berlinTimeMs, berlinYmd, isRealYmd } from './week';

// ─── Limits (MCP only; the app has no upper bounds) ──────────────────

export const MAX_NAME_LENGTH = 80;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_TEXT_LENGTH = 2000;
export const MAX_ROUTINE_EXERCISES = 30;
/** A stored routine may be longer than the MCP limit; a reorder must still be able to name every id. */
const MAX_REORDER_IDS = 100;
export const MAX_LOAD_INCREMENT_KG = 25;
const LOAD_INCREMENT_STEP_KG = 0.25;
const DUMBBELL_LOADS = ['perHand', 'total'] as const;
/** The most sets log_set stores for one exercise of a session. */
export const MAX_SETS_PER_EXERCISE = 20;
/** The most exercises add_workout_exercise lets the open log hold: the routine limit. */
export const MAX_LOG_EXERCISES = MAX_ROUTINE_EXERCISES;
/** Same bounds as the app's save: reps 1 to 99, weight 0 to 999 in 0.5 steps. */
const MAX_REPS = 99;
const MAX_WEIGHT_KG = 999;
const MAX_TARGET_REASON_LENGTH = 200;
const WEIGHT_STEP_KG = 0.5;
/** How far back start_workout looks for the last session of an exercise before it reads the performance entry. */
export const PREFILL_WINDOW_DAYS = 180;
/** A computed session duration above this is not trusted: the session was probably left open. */
export const SUSPECT_DURATION_MIN = 180;
const MINUTE_MS = 60_000;
/** How far back log_past_workout takes a workout. */
export const PAST_WORKOUT_DAYS = 90;

// ─── Input schemas ───────────────────────────────────────────────────

const docId = z
  .string()
  .min(1)
  .max(200)
  .refine(isSafeDocId, { message: 'must be a plain id with no "/"' });

const text = z.string().trim().max(MAX_TEXT_LENGTH).optional();

// Strict: an item takes the keys of its kind only. The routine name is read from the routine, never from the input.
const scheduleItem = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('routine'), routineId: docId.describe('Routine id from list_routines') }),
  z.strictObject({
    kind: z.literal('activity'),
    activity: z.string().trim().min(1).max(MAX_ACTIVITY_LENGTH).describe('Short free text, e.g. "boxing", at most 40 characters'),
  }),
  z.strictObject({ kind: z.literal('rest') }),
]);

export const writeToolSchemas = {
  create_exercise: z.object({
    name: z.string().trim().min(2).max(MAX_NAME_LENGTH).describe('Exercise name, 2 to 80 characters'),
    muscleGroup: z.enum(MUSCLE_GROUPS_LIST).describe('Muscle group (stored English key)'),
    targetNotes: text.describe('Target area, e.g. "Upper chest"'),
    exerciseSetup: text.describe('Setup notes, e.g. seat position'),
    progressiveOverload: text.describe('Rep range or progression rule, e.g. "8-12 reps"'),
    instructions: text.describe('How to do the exercise'),
  }),
  create_routine: z.object({
    name: z.string().trim().min(3).max(MAX_NAME_LENGTH).describe('Routine name, 3 to 80 characters'),
    description: z.string().trim().max(MAX_DESCRIPTION_LENGTH).optional().describe('Short description, at most 500 characters'),
    exerciseIds: z
      .array(docId)
      .min(1)
      .max(MAX_ROUTINE_EXERCISES)
      .describe('Exercise ids from list_exercises, in routine order, 1 to 30, each at most once'),
  }),
  add_exercise_to_routine: z.object({
    routineId: docId.describe('Routine id from list_routines'),
    exerciseId: docId.describe('Exercise id from list_exercises'),
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_ROUTINE_EXERCISES)
      .optional()
      .describe('0-based position to insert at; omit to add at the end'),
  }),
  replace_exercise_in_routine: z.object({
    routineId: docId.describe('Routine id from list_routines'),
    index: z.number().int().min(0).max(MAX_REORDER_IDS - 1).describe('0-based position of the exercise to replace'),
    expectedExerciseId: docId.describe('Id of the exercise that is at that position now'),
    newExerciseId: docId.describe('Id of the exercise to put there, from list_exercises'),
  }),
  remove_exercise_from_routine: z.object({
    routineId: docId.describe('Routine id from list_routines'),
    exerciseId: docId.describe('Id of the exercise to take out of the routine'),
  }),
  reorder_routine_exercises: z.object({
    routineId: docId.describe('Routine id from list_routines'),
    exerciseIds: z
      .array(docId)
      .min(1)
      .max(MAX_REORDER_IDS)
      .describe('Every exercise id of the routine, once each, in the new order'),
  }),
  set_routine_set_structure: z.object({
    routineId: docId.describe('Routine id from list_routines'),
    setStructure: z.enum(SET_STRUCTURE_OPTIONS).describe('The set structure to give to every exercise in exerciseIds'),
    exerciseIds: z
      .array(docId)
      .min(1)
      .max(MAX_REORDER_IDS)
      .describe(
        'Ids of exercises of the routine, each once, in any order: exactly 2 for superset, exactly 3 for triset, 1 or more for the others',
      ),
  }),
  set_schedule_day: z.object({
    date: z
      .string()
      .refine(isRealYmd, { message: 'must be a calendar day like 2026-11-16' })
      .describe('The day to schedule, "YYYY-MM-DD": Monday of the current week to 28 days from today (Europe/Berlin)'),
    items: z
      .array(scheduleItem)
      .max(MAX_SCHEDULE_ITEMS)
      .describe(
        'Everything scheduled for that day, 0 to 3 items; [] clears the day. kind "routine" (a gym session), ' +
          '"activity" (anything else) or "rest"; "rest" must be the only item, and a routine can be listed once',
      ),
  }),
  // Strict: the day is always today in Europe/Berlin, so a date key is refused, not dropped.
  start_workout: z.strictObject({
    routineId: docId.optional().describe('Routine id from list_routines; omit to use the one routine scheduled today'),
    repeat: z.boolean().optional().describe('true starts a routine that already has a session today; only after the user said they do it again'),
  }),
  log_set: z.strictObject({
    exerciseId: docId.describe('Id of an exercise of the open session, from get_current_workout'),
    setNumber: z
      .number()
      .int()
      .min(1)
      .max(MAX_SETS_PER_EXERCISE)
      .describe('1-based number of the set within this exercise: the next one, or a logged one together with overwrite'),
    weight: z
      .number()
      .min(0)
      .max(MAX_WEIGHT_KG)
      .multipleOf(WEIGHT_STEP_KG)
      .describe('Weight in kg, 0 to 999 in steps of 0.5; 0 for a bodyweight set'),
    reps: z.number().int().min(1).max(MAX_REPS).describe('Repetitions done, 1 to 99'),
    overwrite: z.boolean().optional().describe('true replaces the values of a set that is already logged at setNumber'),
  }),
  finish_workout: z.strictObject({
    coachNotes: z
      .string()
      .trim()
      .min(1)
      .max(MAX_COACH_NOTES_LENGTH)
      .describe('The coach summary of the session for next time, 1 to 2000 characters'),
    durationMin: z
      .number()
      .int()
      .min(1)
      .max(MAX_DURATION_MIN)
      .optional()
      .describe('How long the session took, in whole minutes, 1 to 300; omit to use the time since start_workout'),
  }),
  log_past_workout: z.strictObject({
    date: z
      .string()
      .refine(isRealYmd, { message: 'must be a calendar day like 2026-11-16' })
      .describe(`The day of the workout, "YYYY-MM-DD", from ${PAST_WORKOUT_DAYS} days ago to today (Europe/Berlin)`),
    exercises: z
      .array(
        z.strictObject({
          exerciseId: docId.describe('Exercise id from list_exercises'),
          sets: z
            .array(
              z.strictObject({
                weight: z
                  .number()
                  .min(0)
                  .max(MAX_WEIGHT_KG)
                  .multipleOf(WEIGHT_STEP_KG)
                  .describe('Weight in kg, 0 to 999 in steps of 0.5; 0 for a bodyweight or cardio set'),
                reps: z.number().int().min(1).max(MAX_REPS).describe('Repetitions done, 1 to 99'),
              }),
            )
            .min(1)
            .max(MAX_SETS_PER_EXERCISE)
            .describe('The sets done, in order'),
        }),
      )
      .min(1)
      .max(MAX_LOG_EXERCISES)
      .describe('Only the exercises that were done, in order, each once'),
    durationMin: z.number().int().min(1).max(MAX_DURATION_MIN).describe('How long the workout took, in whole minutes, 1 to 300'),
    coachNotes: z
      .string()
      .trim()
      .min(1)
      .max(MAX_COACH_NOTES_LENGTH)
      .describe('The coach summary of the session for next time, 1 to 2000 characters'),
    routineId: docId.optional().describe('Routine id from list_routines, when the workout followed one; omit otherwise'),
    startTime: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'must be a time like 18:05' })
      .optional()
      .describe('The real start on that day, "HH:MM" (Europe/Berlin); omit when the user did not say it, never guess it'),
    repeat: z
      .boolean()
      .optional()
      .describe('true stores it although that day has a session with the same exercise or routine; only after the user said it is a different session'),
  }),
  // The session edit tools are strict too: a key they do not take is refused, not dropped.
  add_workout_exercise: z.strictObject({
    exerciseId: docId.describe('Exercise id from list_exercises'),
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_LOG_EXERCISES)
      .optional()
      .describe('0-based position in the open log to insert at; omit to add at the end'),
  }),
  remove_workout_exercise: z.strictObject({
    exerciseId: docId.describe('Id of an exercise of the open session, from get_current_workout'),
    confirm: z
      .boolean()
      .optional()
      .describe('true also removes an exercise that has logged sets; send it only after the user said yes to losing them'),
  }),
  replace_workout_exercise: z.strictObject({
    exerciseId: docId.describe('Id of a planned exercise of the open session, from get_current_workout'),
    newExerciseId: docId.describe('Id of the exercise to put in its place, from list_exercises'),
  }),
  reorder_workout_exercises: z.strictObject({
    exerciseIds: z
      .array(docId)
      .min(1)
      .max(MAX_REORDER_IDS)
      .describe('Every exercise id of the open session, once each, in the new order'),
  }),
  remove_last_set: z.strictObject({
    exerciseId: docId.describe('Id of an exercise of the open session, from get_current_workout'),
    setNumber: z
      .number()
      .int()
      .min(1)
      .max(MAX_SETS_PER_EXERCISE)
      .describe('1-based number of the last logged set of this exercise: the set to remove'),
  }),
  repeat_last: z.strictObject({
    exerciseId: docId.describe('Id of an exercise of the open session with no logged set, from get_current_workout'),
  }),
  set_log_deload: z.strictObject({
    date: z
      .string()
      .refine(isRealYmd, { message: 'must be a calendar day like 2026-11-16' })
      .describe('The day of the stored workout log, "YYYY-MM-DD", today (Europe/Berlin) or before'),
    sessionId: docId.optional().describe('Which session of that day; needed only when the day has more than one'),
    isDeload: z.boolean().describe('true marks the log as a deload, false takes the mark off'),
  }),
  // Strict: a key this tool does not edit (name, muscleGroup...) is refused, not dropped.
  update_exercise: z.strictObject({
    exerciseId: docId.describe('Exercise id from list_exercises'),
    targetNotes: text.describe('Target area, e.g. "Upper chest"; "" clears it'),
    exerciseSetup: text.describe('Setup notes, e.g. seat position; "" clears it'),
    progressiveOverload: text.describe('Rep range, written like "8-12 reps"; "" clears it'),
    warmupTemplate: z.enum(WARMUP_TEMPLATES).optional().describe('Warm-up template'),
    loadIncrementKg: z
      .number()
      .gt(0)
      .max(MAX_LOAD_INCREMENT_KG)
      .multipleOf(LOAD_INCREMENT_STEP_KG)
      .nullable()
      .optional()
      .describe(
        'Smallest weight step in kg, in the same unit as the logged weight, e.g. 2.5 or 5: above 0, at most 25, a multiple of 0.25; ' +
          'with dumbbellLoad "total", a step of 2 kg per dumbbell is 4; null removes it',
      ),
    dumbbellLoad: z
      .enum(DUMBBELL_LOADS)
      .nullable()
      .optional()
      .describe(
        '"perHand": the logged weight is the weight of one dumbbell. "total": the logged weight is both dumbbells added together. null removes it',
      ),
    progressionSince: z
      .string()
      .refine(isRealYmd, { message: 'must be a calendar day like 2026-11-16' })
      .nullable()
      .optional()
      .describe('"YYYY-MM-DD", today (Europe/Berlin) or before: nextTarget and the stall count skip older sessions; null removes it'),
  }),
  set_coach_target: z.strictObject({
    exerciseId: docId.describe('Exercise id from list_exercises'),
    sets: z
      .array(
        z.strictObject({
          weight: z.number().min(0).max(MAX_WEIGHT_KG).multipleOf(WEIGHT_STEP_KG).describe('Weight in kg, in steps of 0.5; 0 for bodyweight'),
          reps: z.number().int().min(1).max(MAX_REPS).describe('Repetitions, 1 to 99'),
        }),
      )
      .min(1)
      .max(MAX_SETS_PER_EXERCISE)
      .optional()
      .describe('The target of each set, in order'),
    hold: z.literal(true).optional().describe('true: do not progress this exercise now; no weight and no reps'),
    clear: z.literal(true).optional().describe('true takes the stored target off'),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(MAX_TARGET_REASON_LENGTH)
      .optional()
      .describe('Why, at most 200 characters; required with sets or hold'),
  }),
};

type Args<K extends keyof typeof writeToolSchemas> = z.infer<(typeof writeToolSchemas)[K]>;

// ─── Errors ──────────────────────────────────────────────────────────

export type WriteErrorCode =
  | 'not_found'
  | 'duplicate_exercise'
  | 'already_in_routine'
  | 'slot_mismatch'
  | 'not_in_routine'
  | 'last_exercise'
  | 'order_mismatch'
  | 'routine_full'
  | 'group_size'
  | 'not_consecutive'
  | 'incomplete_group'
  | 'id_unavailable'
  | 'no_fields'
  | 'out_of_window'
  | 'too_many_items'
  | 'rest_not_alone'
  | 'duplicate_routine'
  | 'session_open'
  | 'log_exists'
  | 'routine_done_today'
  | 'possible_duplicate'
  | 'bad_start_time'
  | 'ambiguous_session'
  | 'no_scheduled_routine'
  | 'ambiguous_schedule'
  | 'no_session'
  | 'not_in_log'
  | 'ambiguous_exercise'
  | 'set_number'
  | 'set_exists'
  | 'duration_suspect'
  | 'already_in_log'
  | 'log_full'
  | 'has_logged_sets'
  | 'no_logged_set'
  | 'no_last_session'
  | 'deload_reduced'
  | 'bad_target'
  | 'conflict'
  | 'write_failed';

class ToolError extends Error {
  constructor(readonly code: WriteErrorCode, message: string) {
    super(message);
  }
}

const refuse = (code: WriteErrorCode, message: string): never => {
  throw new ToolError(code, message);
};

const NOTHING_WRITTEN = 'Nothing was written.';

/**
 * Runs a tool body. A refusal answers `code: message`. Anything else that throws
 * here happened before the batch was opened (a read failed), so nothing was written.
 */
async function run(name: string, fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return jsonResult(await fn());
  } catch (error) {
    if (error instanceof ToolError) return errorResult(`${error.code}: ${error.message}`);
    // The error itself is not logged: Firestore messages can carry the document path.
    console.error(`[mcp] ${name}_failed`);
    return errorResult(`write_failed: Could not read the data this change needs. ${NOTHING_WRITTEN} Try again later.`);
  }
}

/** gRPC ALREADY_EXISTS (6): a batch `create` met a document that is already there. */
const isAlreadyExists = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS';
};

/** gRPC NOT_FOUND (5): a batch `update` met a document that is no longer there. */
const isNotFound = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 5 || code === 'not-found' || code === 'NOT_FOUND';
};

const REREAD_ROUTINE = 'Read the routine or the exercise again before any retry.';
const REREAD_SESSION = 'Call get_current_workout before any retry.';
const REREAD_LOGS = 'Call get_recent_logs before any retry.';

/**
 * Runs the one batch of a tool. A batch is atomic: a failed commit writes nothing.
 * `reread` tells the caller what to read before a retry, `taken` what to do when a new document's id is taken.
 */
async function commit(
  name: string,
  write: () => Promise<void>,
  reread = REREAD_ROUTINE,
  taken = 'Read the data again, then retry.',
): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (isAlreadyExists(error)) {
      refuse('conflict', `A document with the same id was created at the same time. ${NOTHING_WRITTEN} ${taken}`);
    }
    if (isNotFound(error)) {
      refuse('conflict', `The document to change was removed at the same time. ${NOTHING_WRITTEN} Read the data again.`);
    }
    console.error(`[mcp] ${name}_commit_failed`);
    refuse('write_failed', `The write did not complete. ${reread}`);
  }
}

// ─── Stored documents (read as unknown) ──────────────────────────────

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

const identityKey = (name: string, muscleGroup: string) =>
  `${name.trim().toLowerCase()}::${muscleGroup.trim().toLowerCase()}`;

const EXERCISE_TEXT_FIELDS = ['targetNotes', 'exerciseSetup', 'progressiveOverload'] as const;

const textOf = (data: Record<string, unknown>, key: (typeof EXERCISE_TEXT_FIELDS)[number]): string =>
  typeof data[key] === 'string' ? (data[key] as string) : '';

const warmupTemplateOf = (data: Record<string, unknown>): string | undefined =>
  typeof data.warmup === 'object' && data.warmup !== null ? str((data.warmup as { template?: unknown }).template) : undefined;

/** An exercise as `update_exercise` answers it: the fields the tool can change, plus the parsed rep range. */
const exerciseOut = (id: string, data: Record<string, unknown>) => {
  const progressiveOverload = str(data.progressiveOverload);
  return {
    id,
    name: str(data.name) ?? '',
    muscleGroup: str(data.muscleGroup) ?? '',
    targetNotes: str(data.targetNotes),
    exerciseSetup: str(data.exerciseSetup),
    progressiveOverload,
    repRange: parseRepRange(progressiveOverload),
    warmupTemplate: warmupTemplateOf(data),
    loadIncrementKg: typeof data.loadIncrementKg === 'number' ? data.loadIncrementKg : undefined,
    dumbbellLoad: str(data.dumbbellLoad),
    progressionSince: str(data.progressionSince),
  };
};

type StoredRoutine = { id: string; name: string; description?: string; exercises: RoutineExercise[] };

const routineOut = (id: string, name: string, description: string | undefined, exercises: RoutineExerciseEntry[]) => ({
  id,
  name,
  description: description || undefined,
  exercises: exercises.map(ex => ({ id: ex.id, name: ex.name, muscleGroup: ex.muscleGroup, setStructure: ex.setStructure })),
});

// ─── Workout session (stored logs are read as unknown) ───────────────

type StoredLogExercise = Record<string, unknown> & { exerciseId: string };
type StoredSet = { id?: unknown; reps?: unknown; weight?: unknown };
/**
 * The open session: its id (that of its log) and its day, the one it started on. `recent`
 * holds every session of yesterday and today, so also each later one of its day.
 */
type OpenSession = { id: string; date: string; data: Record<string, unknown>; exercises: StoredLogExercise[]; recent: RawDoc[] };

const isOpenLog = (doc: RawDoc) => doc.data.sessionOpen === true;

/** A stored session as a refusal names it: its id and its routine. */
const sessionLabel = (doc: RawDoc) => {
  const routine = str(doc.data.routineName) ?? str(doc.data.routineId);
  return `"${doc.id}" (${routine ? `routine "${routine}"` : 'no routine'})`;
};

/** The first exercise that is still planned: what comes next in the session. */
const nextPlanned = (exercises: Record<string, unknown>[]) => {
  const next = exercises.find(ex => ex.performed === false);
  return next ? { exerciseId: str(next.exerciseId) ?? '', name: str(next.name) ?? '' } : null;
};

const prOut = (pr: { reps: number; weight: number } | null) => (pr ? { weight: pr.weight, reps: pr.reps } : null);

const storedSetsOf = (ex: Record<string, unknown>): StoredSet[] =>
  Array.isArray(ex.sets) ? (ex.sets as unknown[]).filter((s): s is StoredSet => typeof s === 'object' && s !== null) : [];

/** The sets the owner lifted: none while the exercise is planned, whose sets are a copy of the last session. */
const loggedSetsOf = (ex: Record<string, unknown>): StoredSet[] => (ex.performed === false ? [] : storedSetsOf(ex));

const numberedSets = (sets: StoredSet[]) => sets.map((s, i) => ({ setNumber: i + 1, weight: s.weight, reps: s.reps }));

/** The structure the log shows: the log's override, else the routine's, else normal. */
const effectiveStructure = (ex: Record<string, unknown>) => str(ex.setStructureOverride) ?? str(ex.setStructure) ?? 'normal';

const groupEntries = (exercises: StoredLogExercise[]) => exercises.map(ex => ({ id: ex.exerciseId, setStructure: effectiveStructure(ex) }));

/** The exercises of the open log as the session edit tools answer them. */
const sessionExercisesOut = (exercises: Record<string, unknown>[]) =>
  exercises.map(ex => ({
    exerciseId: str(ex.exerciseId) ?? '',
    name: str(ex.name) ?? '',
    status: ex.performed === false ? 'planned' : 'performed',
    setStructure: effectiveStructure(ex),
  }));

/** A row of a log as it is stored: the builder the app's save uses. */
const storedRow = (date: string, row: LoggedExercise): StoredLogExercise =>
  (buildWorkoutLogDoc(date, { id: date, date, exercises: [row], exerciseIds: [], notes: '' }).doc.exercises as StoredLogExercise[])[0];

// ─── Handlers ────────────────────────────────────────────────────────

export type WriteToolDeps = {
  repo: McpRepoWithWriteReads;
  writes: McpWriteRepo;
  now?: () => Date;
  /** The most sessions start_workout may create on a day; default MAX_SESSIONS_PER_DAY. */
  maxSessionsPerDay?: number;
};

export function createWriteTools({ repo, writes, now = () => new Date(), maxSessionsPerDay }: WriteToolDeps) {
  /** A library exercise as the routine editor holds it. */
  async function loadExercise(id: string): Promise<Exercise> {
    const doc = await repo.getExercise(id);
    if (!doc) return refuse('not_found', `No exercise with id "${id}" in the library. ${NOTHING_WRITTEN}`);
    const name = str(doc.data.name);
    const muscleGroup = str(doc.data.muscleGroup);
    if (!name || !muscleGroup) {
      return refuse('conflict', `The stored exercise "${id}" has no name or muscle group. ${NOTHING_WRITTEN} Fix it in the app.`);
    }
    return {
      id: doc.id,
      name,
      muscleGroup: muscleGroup as MuscleGroup,
      targetNotes: str(doc.data.targetNotes),
      exerciseSetup: str(doc.data.exerciseSetup),
      progressiveOverload: str(doc.data.progressiveOverload),
      dataAiHint: str(doc.data.dataAiHint),
    };
  }

  async function loadRoutine(id: string): Promise<StoredRoutine> {
    const doc = await repo.getRoutine(id);
    if (!doc) return refuse('not_found', `No routine with id "${id}". ${NOTHING_WRITTEN}`);
    return toStoredRoutine(doc);
  }

  function toStoredRoutine(doc: RawDoc): StoredRoutine {
    const id = doc.id;
    const raw = Array.isArray(doc.data.exercises) ? doc.data.exercises : [];
    // The whole list is rewritten, so an entry this code cannot read must stop the
    // tool: rewriting it would lose or corrupt that entry.
    const readable = raw.every(
      (ex): ex is Record<string, unknown> =>
        typeof ex === 'object' && ex !== null && !!str(ex.id) && !!str(ex.name) && !!str(ex.muscleGroup),
    );
    if (!readable) {
      return refuse('conflict', `Routine "${id}" has a stored exercise this tool cannot read. ${NOTHING_WRITTEN} Edit it in the app.`);
    }
    return {
      id: doc.id,
      name: str(doc.data.name) ?? '',
      description: typeof doc.data.description === 'string' ? doc.data.description : undefined,
      exercises: raw as unknown as RoutineExercise[],
    };
  }

  /** Every stored version of the routine. Refuses rather than guess which one is the latest. */
  async function loadHistory(routineId: string): Promise<RoutineVersion[]> {
    const list = await repo.listRoutineHistory(routineId);
    const readable = list.rows.every(
      row => typeof row.data.createdAtMs === 'number' && Number.isFinite(row.data.createdAtMs) && typeof row.data.snapshotHash === 'string',
    );
    if (list.truncated || !readable) {
      return refuse('conflict', `The change history of routine "${routineId}" cannot be read in full. ${NOTHING_WRITTEN}`);
    }
    return list.rows.map(row => ({ ...(row.data as unknown as RoutineVersion), id: row.id }));
  }

  /**
   * Stores a new exercise list for an existing routine: one batch with its history versions.
   * It refuses a list that creates or changes an incomplete superset or triset; an
   * incomplete group that was already stored and is untouched is tolerated. `groupHint`
   * tells the caller what to do instead. `groupsBefore` is the list the groups are
   * compared with, when it is not the stored one.
   */
  async function saveExercises(
    tool: string,
    routine: StoredRoutine,
    next: RoutineExercise[],
    groupHint: string,
    groupsBefore: RoutineExercise[] = routine.exercises,
  ) {
    const fields = buildRoutineUpdateFields({ exercises: next }) as { exercises: RoutineExerciseEntry[] };
    const [broken] = newIncompleteRuns(groupsBefore, fields.exercises);
    if (broken) {
      refuse(
        'incomplete_group',
        `This change would leave an incomplete ${broken.structure} in routine "${routine.id}": ` +
          `${broken.ids.map(id => `"${id}"`).join(', ')}. A superset is exactly 2 exercises next to each other and a triset ` +
          `exactly 3. ${NOTHING_WRITTEN} ${groupHint}`,
      );
    }
    const before = { name: routine.name, description: routine.description, exercises: routine.exercises };
    const versions = planRoutineVersions({
      routineId: routine.id,
      existing: await loadHistory(routine.id),
      before,
      after: { ...before, exercises: fields.exercises },
      changeType: 'updated',
      source: 'mcp',
      now: now().getTime(),
    });
    await commit(tool, () => writes.setRoutineExercises(routine.id, fields, versions));
    return {
      ok: true,
      routine: routineOut(routine.id, routine.name, routine.description, fields.exercises),
      historyRecorded: versions.some(v => v.changeType === 'updated'),
    };
  }

  /** The sessions of yesterday and today in Berlin, newest first: where an open session can be. */
  async function recentLogs(): Promise<{ today: string; rows: RawDoc[] }> {
    const today = berlinYmd(now());
    const list = await repo.getLogsBetween(addDays(today, -1), today, 2 * MAX_SESSION_SEQ);
    return { today, rows: [...list.rows].sort((a, b) => compareSessionIds(b.id, a.id)) };
  }

  /**
   * The open session: the newest open one of today, else of yesterday (a session that runs
   * past midnight keeps the day it started on). An open log older than that is not a session.
   */
  async function loadOpenSession(): Promise<OpenSession> {
    const { rows } = await recentLogs();
    const doc = rows.find(isOpenLog);
    if (!doc) return refuse('no_session', `No workout session is open. ${NOTHING_WRITTEN} Call start_workout first.`);
    const raw: unknown[] = Array.isArray(doc.data.exercises) ? doc.data.exercises : [];
    // The whole list is rewritten, so an entry this code cannot read must stop the tool.
    const readable = raw.every(
      (ex): ex is StoredLogExercise => typeof ex === 'object' && ex !== null && !!str((ex as { exerciseId?: unknown }).exerciseId),
    );
    if (!parseSessionId(doc.id) || !readable || raw.length === 0) {
      return refuse('conflict', `The open workout log has an entry this tool cannot read. ${NOTHING_WRITTEN} Edit it in the app.`);
    }
    return { id: doc.id, date: sessionDay(doc.id), data: doc.data, exercises: raw, recent: rows };
  }

  /** The one row of `exerciseId` in the open log. */
  function sessionRow(session: OpenSession, exerciseId: string): { row: StoredLogExercise; index: number } {
    const matches = session.exercises.filter(ex => ex.exerciseId === exerciseId);
    if (matches.length === 0) {
      refuse('not_in_log', `Exercise "${exerciseId}" is not in the open workout log of ${session.date}. ${NOTHING_WRITTEN} Call get_current_workout.`);
    }
    if (matches.length > 1) {
      refuse(
        'ambiguous_exercise',
        `Exercise "${exerciseId}" is in the open workout log of ${session.date} ${matches.length} times, so the change has no single place. ` +
          `${NOTHING_WRITTEN} Edit this exercise in the app.`,
      );
    }
    return { row: matches[0], index: session.exercises.indexOf(matches[0]) };
  }

  /** Refuses a change that splits a superset or triset of the open log, or pairs its exercises differently. */
  function checkLogGroups(before: StoredLogExercise[], after: StoredLogExercise[], hint: string) {
    if (!sameGroups(groupEntries(before), groupEntries(after))) {
      refuse(
        'incomplete_group',
        `This change would split a superset or triset of the open workout log, or pair its exercises differently. ` +
          `A superset is exactly 2 exercises next to each other and a triset exactly 3. ${NOTHING_WRITTEN} ${hint}`,
      );
    }
  }

  const readEntry = async (exerciseId: string) =>
    (await repo.getPerformanceEntry(exerciseId)) as Partial<ExercisePerformanceEntry> | null;

  /** The library fields a planned row copies, or null when the exercise is gone from the library. */
  function libraryOf(lib: RawDoc | null): PlannedLogExerciseInput['library'] {
    const name = lib ? str(lib.data.name) : undefined;
    const muscleGroup = lib ? str(lib.data.muscleGroup) : undefined;
    return lib && name && muscleGroup
      ? {
          name,
          muscleGroup: muscleGroup as MuscleGroup,
          exerciseSetup: typeof lib.data.exerciseSetup === 'string' ? lib.data.exerciseSetup : undefined,
          progressiveOverload: typeof lib.data.progressiveOverload === 'string' ? lib.data.progressiveOverload : undefined,
          warmup: typeof lib.data.warmup === 'object' && lib.data.warmup !== null ? (lib.data.warmup as WarmupConfig) : undefined,
        }
      : null;
  }

  /** The sessions before `logId` in the prefill window, newest first; earlier ones of its day included. */
  async function pastLogs(logId: string): Promise<Record<string, unknown>[]> {
    // Two days beside the window: its first day, and today when the session started yesterday.
    const max = (PREFILL_WINDOW_DAYS + 2) * MAX_SESSION_SEQ;
    const history = await repo.getLogsSince(addDays(sessionDay(logId), -PREFILL_WINDOW_DAYS), max);
    return sessionsBefore(history.rows.map(doc => ({ ...doc.data, id: doc.id })), logId);
  }

  /**
   * The sets a planned exercise starts with, as the app copies them: those of the
   * newest log that holds it and is not a deload, else the last sets of the
   * performance entry (`entry`, read when not given), else null.
   */
  async function prefillFor(
    exerciseId: string,
    past: Record<string, unknown>[],
    entry?: Record<string, unknown> | null,
  ): Promise<PlannedLogExerciseInput['lastSets']> {
    const fromLogs = prefillSetsFrom(past, exerciseId);
    if (fromLogs !== null) return fromLogs;
    const stored = (entry === undefined ? await repo.getPerformanceEntry(exerciseId) : entry)?.lastPerformedSets;
    return Array.isArray(stored) && stored.length > 0 ? (stored as LoggedSet[]) : null;
  }

  /** A planned row for the open log at `index`, prefilled as start_workout does; `structure` gives its set structure. */
  async function plannedRow(
    session: OpenSession,
    exerciseId: string,
    index: number,
    structure: Record<string, unknown>,
  ): Promise<StoredLogExercise> {
    const lib = await repo.getExercise(exerciseId);
    if (!lib) return refuse('not_found', `No exercise with id "${exerciseId}" in the library. ${NOTHING_WRITTEN}`);
    const library = libraryOf(lib);
    if (!library) {
      return refuse('conflict', `The stored exercise "${exerciseId}" has no name or muscle group. ${NOTHING_WRITTEN} Fix it in the app.`);
    }
    const lastSets = await prefillFor(exerciseId, await pastLogs(session.id));
    const row = plannedLogExercise({
      date: session.date,
      index,
      nowMs: now().getTime(),
      routineExercise: {
        id: exerciseId,
        name: library.name,
        muscleGroup: library.muscleGroup,
        setStructure: (str(structure.setStructure) ?? 'normal') as LoggedExercise['setStructure'],
      },
      library,
      lastSets,
    });
    const override = str(structure.setStructureOverride);
    return storedRow(session.date, override ? { ...row, setStructureOverride: override as LoggedExercise['setStructure'] } : row);
  }

  /**
   * The performance entry merge for the sets of one exercise of the open log, as an
   * app save plans it. A deload log writes none.
   */
  async function entryForSets(
    session: OpenSession,
    exerciseId: string,
    existing: Partial<ExercisePerformanceEntry> | null,
    sets: LoggedSet[],
  ): Promise<{ entries: PerformanceEntryWrite[]; personalRecord: PersonalRecord | null }> {
    const existingPR = existing?.personalRecord ?? null;
    if (session.data.isDeload === true) return { entries: [], personalRecord: existingPR };
    const { id, date } = session;
    let prFromOtherLogs: PersonalRecord | null = null;
    if (needsPRRescan(existing, sets, id)) {
      // The set behind the PR was lowered: another log may now hold the best set.
      const logs = await repo.listLogsWithExercise(exerciseId);
      if (logs.truncated) {
        refuse(
          'conflict',
          `There are too many logs of "${exerciseId}" to check its personal record again. ${NOTHING_WRITTEN} Correct this set in the app.`,
        );
      }
      prFromOtherLogs = bestPRFromLogs(logs.rows, exerciseId, id, { skipDeload: true }, berlinMidnightMs);
    }
    const plan = planPerformanceEntry({
      existing,
      sets,
      logDate: id,
      // The app stamps the local midnight of the log's day; on the server that is Berlin's.
      achievedAtMs: berlinMidnightMs(date),
      prFromOtherLogs,
      laterSessionLifted: liftedInLaterSession(session.recent, exerciseId, id),
    });
    return {
      entries: [{ exerciseId, fields: plan.fields, clearPR: plan.clearPR }],
      personalRecord: plan.clearPR ? null : (plan.fields.personalRecord ?? existingPR),
    };
  }

  /**
   * The performance entry merge when the open log no longer holds a lifted session of
   * the exercise: what this log day stamped goes back to the other logs (planEntryRevert).
   * A deload log, or an entry this day did not stamp, writes none. `after` is the
   * entry as it reads after the write.
   */
  async function revertEntry(
    session: OpenSession,
    exerciseId: string,
    existing: Partial<ExercisePerformanceEntry> | null,
  ): Promise<{ entries: PerformanceEntryWrite[]; personalRecord: PersonalRecord | null; after: Record<string, unknown> | null }> {
    const existingPR = existing?.personalRecord ?? null;
    const { id, date } = session;
    if (session.data.isDeload === true || !needsEntryRevert(existing, id, berlinMidnightMs(date))) {
      return { entries: [], personalRecord: existingPR, after: existing };
    }
    const logs = await repo.listLogsWithExercise(exerciseId);
    if (logs.truncated) {
      refuse(
        'conflict',
        `There are too many logs of "${exerciseId}" to restore its performance entry. ${NOTHING_WRITTEN} Edit this session in the app.`,
      );
    }
    const plan = planEntryRevert({ existing, logs: logs.rows, exerciseId, logDate: id, logDateToMs: berlinMidnightMs });
    const personalRecord = plan.clearPR ? null : (plan.fields.personalRecord ?? existingPR);
    return {
      entries: [{ exerciseId, fields: plan.fields, clearPR: plan.clearPR }],
      personalRecord,
      after: { ...existing, ...plan.fields, personalRecord },
    };
  }

  /** The one batch of a session edit: the exercises of the open log, plus the performance entry merges. */
  async function saveSession(tool: string, session: OpenSession, exercises: StoredLogExercise[], entries: PerformanceEntryWrite[]) {
    const exerciseIds = exercises.map(ex => ex.exerciseId);
    await commit(tool, () => writes.setWorkoutLogExercises(session.id, { exercises, exerciseIds }, entries), REREAD_SESSION);
  }

  return {
    start_workout: ({ routineId: wanted, repeat }: Args<'start_workout'>) =>
      run('start_workout', async () => {
        const { today, rows } = await recentLogs();
        const open = rows.find(isOpenLog);
        if (open) {
          refuse(
            'session_open',
            `A workout session is already open: ${sessionLabel(open)}. ${NOTHING_WRITTEN} ` +
              `Continue it with log_set, or close it with finish_workout.`,
          );
        }
        const todays = rows.filter(doc => parseSessionId(doc.id)?.day === today);
        const sessionId =
          nextSessionId(today, todays.map(doc => doc.id), maxSessionsPerDay) ??
          refuse(
            'log_exists',
            `${today} already has ${todays.length} workout log(s) and takes no further one. ${NOTHING_WRITTEN} ` +
              `This tool never changes an existing log; use the app for that day.`,
          );

        let routineId = wanted;
        if (!routineId) {
          const schedule = await repo.getScheduleBetween(today, today, 1);
          const scheduled = schedule.rows
            .flatMap(doc => readScheduleItems(doc.data.items))
            .flatMap(item => (item.kind === 'routine' ? [item.routineId] : []));
          if (scheduled.length === 0) {
            return refuse('no_scheduled_routine', `No routine is scheduled for ${today}. ${NOTHING_WRITTEN} Give a routineId from list_routines.`);
          }
          if (scheduled.length > 1) {
            return refuse(
              'ambiguous_schedule',
              `${scheduled.length} routines are scheduled for ${today}: ${scheduled.map(id => `"${id}"`).join(', ')}. ` +
                `${NOTHING_WRITTEN} Give the routineId of the one to start.`,
            );
          }
          routineId = scheduled[0];
        }

        const routine = await loadRoutine(routineId);
        const done = todays.find(doc => doc.data.routineId === routine.id);
        if (done && repeat !== true) {
          refuse(
            'routine_done_today',
            `Routine "${routine.name}" ("${routine.id}") already has a session today: "${done.id}". ${NOTHING_WRITTEN} ` +
              `To do it again, ask the user and then call again with repeat true.`,
          );
        }
        if (routine.exercises.length === 0) {
          refuse('conflict', `Routine "${routine.id}" has no exercise. ${NOTHING_WRITTEN}`);
        }
        const ids = routine.exercises.map(ex => ex.id);
        const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
        if (repeated || !ids.every(isSafeDocId)) {
          refuse(
            'conflict',
            `Routine "${routine.id}" holds an exercise more than once or with an id this tool cannot use. ${NOTHING_WRITTEN} Edit it in the app.`,
          );
        }

        const past = await pastLogs(sessionId);
        const nowMs = now().getTime();

        // Same rules as the app when a routine is selected: every exercise is planned,
        // with a copy of the sets of its last session that was not a deload.
        const planned = await Promise.all(
          routine.exercises.map(async (routineExercise, index) => {
            const library = libraryOf(await repo.getExercise(routineExercise.id));
            const lastSets = await prefillFor(routineExercise.id, past);
            return plannedLogExercise({ date: today, index, nowMs, routineExercise, library, lastSets });
          }),
        );

        const payload: WorkoutLog = {
          id: sessionId,
          date: today,
          routineId: routine.id,
          routineName: routine.name,
          exercises: planned,
          exerciseIds: planned.map(ex => ex.exerciseId),
          notes: '',
          isDeload: false,
          deloadApplied: false,
        };
        // The stored shape comes from the builder the app's save uses.
        const { doc } = buildWorkoutLogDoc(sessionId, payload);
        const exercises = doc.exercises as Record<string, unknown>[];
        await commit(
          'start_workout',
          () =>
            writes.createWorkoutLog(sessionId, {
              routineId: routine.id,
              routineName: routine.name,
              exercises,
              exerciseIds: doc.exerciseIds as string[],
              // Epoch milliseconds, like the dates of a performance entry; finish_workout reads it back.
              startedAt: nowMs,
            }),
          REREAD_SESSION,
          'Call get_current_workout: another call may have started the session.',
        );
        return {
          ok: true,
          date: today,
          sessionId,
          routineId: routine.id,
          routineName: routine.name,
          exercises: exercises.map(ex => ({
            exerciseId: str(ex.exerciseId) ?? '',
            name: str(ex.name) ?? '',
            status: 'planned',
            setStructure: str(ex.setStructure) ?? 'normal',
          })),
          next: nextPlanned(exercises),
        };
      }),

    log_set: ({ exerciseId, setNumber, weight, reps, overwrite }: Args<'log_set'>) =>
      run('log_set', async () => {
        const session = await loadOpenSession();
        const { date } = session;
        const matches = session.exercises.filter(ex => ex.exerciseId === exerciseId);
        if (matches.length === 0) {
          refuse('not_in_log', `Exercise "${exerciseId}" is not in the open workout log of ${date}. ${NOTHING_WRITTEN} Call get_current_workout.`);
        }
        if (matches.length > 1) {
          refuse(
            'ambiguous_exercise',
            `Exercise "${exerciseId}" is in the open workout log of ${date} ${matches.length} times, so the set has no single place. ` +
              `${NOTHING_WRITTEN} Log this exercise in the app.`,
          );
        }
        const exercise = matches[0];
        const storedSets: StoredSet[] = Array.isArray(exercise.sets)
          ? (exercise.sets as unknown[]).filter((s): s is StoredSet => typeof s === 'object' && s !== null)
          : [];
        // The sets of a planned exercise are a copy of the last session, not done sets: the first logged set replaces them.
        const done = exercise.performed === false ? [] : storedSets;
        const setsOut = (sets: StoredSet[]) => sets.map((s, i) => ({ setNumber: i + 1, weight: s.weight, reps: s.reps }));
        const name = str(exercise.name) ?? '';

        if (setNumber > done.length + 1) {
          refuse(
            'set_number',
            `Set ${setNumber} of "${exerciseId}" cannot be logged: ${done.length} set(s) are logged, so the next one is set ${done.length + 1}. ${NOTHING_WRITTEN}`,
          );
        }

        const existing = (await repo.getPerformanceEntry(exerciseId)) as Partial<ExercisePerformanceEntry> | null;
        const existingPR = existing?.personalRecord ?? null;

        let nextSets: StoredSet[];
        if (setNumber <= done.length) {
          const current = done[setNumber - 1];
          if (current.reps === reps && current.weight === weight) {
            // A retry of a call that already went through: nothing to write.
            return {
              ok: true,
              changed: false,
              date,
              sessionId: session.id,
              exercise: { exerciseId, name, sets: setsOut(done) },
              personalRecord: prOut(existingPR),
              newPersonalRecord: false,
              next: nextPlanned(session.exercises),
            };
          }
          if (!overwrite) {
            refuse(
              'set_exists',
              `Set ${setNumber} of "${exerciseId}" is already logged as ${String(current.weight)} kg x ${String(current.reps)}. ` +
                `${NOTHING_WRITTEN} To correct it, call again with overwrite true.`,
            );
          }
          nextSets = done.map((s, i) => (i === setNumber - 1 ? { id: s.id, reps, weight } : s));
        } else {
          nextSets = [...done, { id: `set-${date}-${exerciseId}-${done.length}-${now().getTime()}`, reps, weight }];
        }

        const exercises = session.exercises.map(ex => (ex === exercise ? { ...ex, sets: nextSets, performed: true } : ex));
        const exerciseIds = exercises.map(ex => ex.exerciseId);

        // Same side effect as an app save: the performance entry of a performed
        // exercise, and never from a deload log.
        const { entries, personalRecord } = await entryForSets(session, exerciseId, existing, nextSets as LoggedSet[]);

        await commit('log_set', () => writes.setWorkoutLogExercises(session.id, { exercises, exerciseIds }, entries), REREAD_SESSION);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          exercise: { exerciseId, name, sets: setsOut(nextSets) },
          personalRecord: prOut(personalRecord),
          newPersonalRecord: isBetterPR(personalRecord, existingPR),
          next: nextPlanned(exercises),
        };
      }),

    finish_workout: ({ coachNotes, durationMin }: Args<'finish_workout'>) =>
      run('finish_workout', async () => {
        const session = await loadOpenSession();
        const notes = coachNotes.trim();

        // The duration in whole minutes: the given one, else the time since start_workout.
        let duration = durationMin;
        if (duration === undefined) {
          const startedAt = session.data.startedAt;
          const elapsedMs = typeof startedAt === 'number' && Number.isFinite(startedAt) ? now().getTime() - startedAt : NaN;
          const computed = Math.round(elapsedMs / MINUTE_MS);
          if (!(elapsedMs >= 0)) {
            return refuse(
              'duration_suspect',
              `The start time of the session of ${session.date} cannot be read, so its duration is unknown. ${NOTHING_WRITTEN} ` +
                `Ask the user how long the session took, then call again with durationMin.`,
            );
          }
          if (computed > SUSPECT_DURATION_MIN) {
            return refuse(
              'duration_suspect',
              `The session of ${session.date} started ${computed} minutes ago, more than ${SUSPECT_DURATION_MIN}: it was probably ` +
                `left open. ${NOTHING_WRITTEN} Ask the user how long the session took, then call again with durationMin.`,
            );
          }
          duration = Math.max(1, computed);
        }
        const minutes = duration;

        await commit('finish_workout', () => writes.finishWorkoutLog(session.id, notes, minutes), REREAD_SESSION);
        const performed = session.exercises.filter(ex => ex.performed !== false).length;
        return { ok: true, date: session.date, sessionId: session.id, performed, planned: session.exercises.length - performed, duration: minutes, coachNotes: notes };
      }),

    log_past_workout: ({ date, exercises: done, durationMin, coachNotes, routineId, startTime, repeat }: Args<'log_past_workout'>) =>
      run('log_past_workout', async () => {
        const nowMs = now().getTime();
        const today = berlinYmd(new Date(nowMs));
        const from = addDays(today, -PAST_WORKOUT_DAYS);
        if (!isRealYmd(date) || date < from || date > today) {
          refuse('out_of_window', `"${date}" is not a day from ${from} to ${today} (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`);
        }
        const ids = done.map(ex => ex.exerciseId);
        const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
        if (repeated) {
          refuse('duplicate_exercise', `Exercise "${repeated}" is listed more than once. ${NOTHING_WRITTEN} Give it once, with all of its sets.`);
        }
        const startedAt = startTime === undefined ? undefined : berlinTimeMs(date, startTime);
        if (startedAt === null) {
          return refuse('bad_start_time', `${startTime} does not exist on ${date}: the clocks skip it (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`);
        }
        if (startedAt !== undefined && startedAt > nowMs) {
          refuse('bad_start_time', `${date} ${startTime} is in the future (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`);
        }

        const sessions = (await repo.getLogsBetween(date, date, MAX_SESSION_SEQ)).rows
          .filter(row => parseSessionId(row.id)?.day === date)
          .sort((a, b) => compareSessionIds(a.id, b.id));
        const open = sessions.find(isOpenLog);
        if (open) {
          refuse(
            'session_open',
            `${date} has an open workout session: ${sessionLabel(open)}. ${NOTHING_WRITTEN} ` +
              `finish_workout closes one of today or yesterday; no tool closes an older one, so tell the user.`,
          );
        }
        const holdsOne = (row: RawDoc) =>
          Array.isArray(row.data.exercises) &&
          (row.data.exercises as unknown[]).some(ex => ids.includes((ex as { exerciseId?: unknown } | null)?.exerciseId as string));
        const similar = sessions.filter(row => holdsOne(row) || (routineId !== undefined && row.data.routineId === routineId));
        if (similar.length > 0 && repeat !== true) {
          refuse(
            'possible_duplicate',
            `${date} already has a session with the same exercise or routine: ${similar.map(sessionLabel).join(', ')}. ${NOTHING_WRITTEN} ` +
              `It may be this workout, already stored. Only when the user says it is a different session, call again with repeat true.`,
          );
        }
        const sessionId =
          nextSessionId(date, sessions.map(row => row.id), maxSessionsPerDay) ??
          refuse(
            'log_exists',
            `${date} already has ${sessions.length} workout log(s) and takes no further one. ${NOTHING_WRITTEN} ` +
              `This tool never changes an existing log; use the app for that day.`,
          );

        // Only the id and the name are stored: the exercises are the ones that were done.
        const routineDoc = routineId === undefined ? null : await repo.getRoutine(routineId);
        if (routineId !== undefined && !routineDoc) refuse('not_found', `No routine with id "${routineId}". ${NOTHING_WRITTEN}`);
        const routine = routineDoc ? { id: routineDoc.id, name: str(routineDoc.data.name) ?? '' } : null;

        const rows = await Promise.all(
          done.map(async ({ exerciseId, sets }, index): Promise<LoggedExercise> => {
            const lib = await repo.getExercise(exerciseId);
            if (!lib) return refuse('not_found', `No exercise with id "${exerciseId}" in the library. ${NOTHING_WRITTEN}`);
            const library = libraryOf(lib);
            if (!library) {
              return refuse('conflict', `The stored exercise "${exerciseId}" has no name or muscle group. ${NOTHING_WRITTEN} Fix it in the app.`);
            }
            const routineExercise = { id: exerciseId, name: library.name, muscleGroup: library.muscleGroup };
            // The row of a live session, with the sets that were done in place of the copied ones.
            return { ...plannedLogExercise({ date, index, nowMs, routineExercise, library, lastSets: sets }), performed: true };
          }),
        );
        const { doc } = buildWorkoutLogDoc(sessionId, { id: sessionId, date, exercises: rows, exerciseIds: ids, notes: '' });
        const exercises = doc.exercises as StoredLogExercise[];

        // The performance entries as a live save plans them, for a session that is not stored yet.
        const session: OpenSession = { id: sessionId, date, data: {}, exercises, recent: sessions };
        const planned = await Promise.all(
          exercises.map(async ex => {
            const existing = await readEntry(ex.exerciseId);
            const { entries, personalRecord } = await entryForSets(session, ex.exerciseId, existing, storedSetsOf(ex) as LoggedSet[]);
            return {
              entries,
              out: {
                exerciseId: ex.exerciseId,
                name: str(ex.name) ?? '',
                sets: numberedSets(storedSetsOf(ex)),
                personalRecord: prOut(personalRecord),
                newPersonalRecord: isBetterPR(personalRecord, existing?.personalRecord ?? null),
              },
            };
          }),
        );

        await commit(
          'log_past_workout',
          () =>
            writes.createPastWorkoutLog(
              sessionId,
              {
                ...(routine ? { routine } : {}),
                exercises,
                exerciseIds: doc.exerciseIds as string[],
                coachNotes: coachNotes.trim(),
                duration: durationMin,
                ...(startedAt !== undefined ? { startedAt } : {}),
              },
              planned.flatMap(p => p.entries),
            ),
          `The workout may be stored. ${REREAD_LOGS}`,
          'Call get_recent_logs: another call may have stored this workout.',
        );
        return { ok: true, date, sessionId, routine, duration: durationMin, exercises: planned.map(p => p.out) };
      }),

    add_workout_exercise: ({ exerciseId, index }: Args<'add_workout_exercise'>) =>
      run('add_workout_exercise', async () => {
        const session = await loadOpenSession();
        const { date, exercises } = session;
        const at = exercises.findIndex(ex => ex.exerciseId === exerciseId);
        if (at >= 0) {
          refuse('already_in_log', `Exercise "${exerciseId}" is already in the open workout log of ${date}, at index ${at}. ${NOTHING_WRITTEN}`);
        }
        if (exercises.length >= MAX_LOG_EXERCISES) {
          refuse('log_full', `The open workout log of ${date} already holds ${exercises.length} exercises. ${NOTHING_WRITTEN}`);
        }
        if (index !== undefined && index > exercises.length) {
          refuse(
            'slot_mismatch',
            `Index ${index} is past the end: the open workout log of ${date} has ${exercises.length} exercises. ${NOTHING_WRITTEN} Call get_current_workout.`,
          );
        }
        const position = index ?? exercises.length;
        const insert = (row: StoredLogExercise) => [...exercises.slice(0, position), row, ...exercises.slice(position)];
        // A new exercise is normal, as in the app: inside a group it would split it.
        checkLogGroups(exercises, insert({ exerciseId, setStructure: 'normal' }), 'Use an index before or after the group.');

        const row = await plannedRow(session, exerciseId, position, {});
        const next = insert(row);
        await saveSession('add_workout_exercise', session, next, []);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          added: { exerciseId, name: str(row.name) ?? '', index: position },
          exercises: sessionExercisesOut(next),
          next: nextPlanned(next),
        };
      }),

    remove_workout_exercise: ({ exerciseId, confirm }: Args<'remove_workout_exercise'>) =>
      run('remove_workout_exercise', async () => {
        const session = await loadOpenSession();
        const { date, exercises } = session;
        const { row, index } = sessionRow(session, exerciseId);
        if (exercises.length === 1) {
          refuse('last_exercise', `"${exerciseId}" is the only exercise of the open workout log of ${date}. ${NOTHING_WRITTEN} A whole log is deleted in the app.`);
        }
        const logged = loggedSetsOf(row);
        if (logged.length > 0 && confirm !== true) {
          refuse(
            'has_logged_sets',
            `"${exerciseId}" has ${logged.length} logged set(s) in the open workout log of ${date}. ${NOTHING_WRITTEN} ` +
              `Ask the user first; after their yes, call again with confirm true to remove the exercise and its sets.`,
          );
        }

        // The rest of its superset or triset is set to normal in this log; the routine does not change.
        const marks = groupMarks(groupEntries(exercises));
        const group = marks[index].group;
        const ungrouped: string[] = [];
        const next = exercises.flatMap((ex, i): StoredLogExercise[] => {
          if (i === index) return [];
          if (group === undefined || marks[i].group !== group) return [ex];
          ungrouped.push(ex.exerciseId);
          return [{ ...ex, setStructureOverride: 'normal' }];
        });
        checkLogGroups(exercises, next, 'Edit this session in the app.');

        // A performed row may have stamped the performance entry, also with no set left (an app save).
        const performed = row.performed !== false;
        const revert = performed ? await revertEntry(session, exerciseId, await readEntry(exerciseId)) : null;
        await saveSession('remove_workout_exercise', session, next, revert?.entries ?? []);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          removed: { exerciseId, name: str(row.name) ?? '', setsRemoved: logged.length },
          ungrouped,
          ...(revert ? { personalRecord: prOut(revert.personalRecord) } : {}),
          exercises: sessionExercisesOut(next),
          next: nextPlanned(next),
        };
      }),

    replace_workout_exercise: ({ exerciseId, newExerciseId }: Args<'replace_workout_exercise'>) =>
      run('replace_workout_exercise', async () => {
        const session = await loadOpenSession();
        const { date, exercises } = session;
        const newAt = exercises.findIndex(ex => ex.exerciseId === newExerciseId);
        if (newAt >= 0 && !exercises.some(ex => ex.exerciseId === exerciseId)) {
          // A retry of a call that already went through: nothing to write.
          return {
            ok: true,
            changed: false,
            date,
            sessionId: session.id,
            replaced: { exerciseId, newExerciseId, index: newAt },
            exercises: sessionExercisesOut(exercises),
            next: nextPlanned(exercises),
          };
        }
        const { row, index } = sessionRow(session, exerciseId);
        if (newAt >= 0) {
          refuse('already_in_log', `Exercise "${newExerciseId}" is already in the open workout log of ${date}, at index ${newAt}. ${NOTHING_WRITTEN}`);
        }
        const logged = loggedSetsOf(row);
        if (logged.length > 0) {
          refuse(
            'has_logged_sets',
            `"${exerciseId}" has ${logged.length} logged set(s) in the open workout log of ${date}, so it cannot be replaced. ` +
              `${NOTHING_WRITTEN} Remove it with remove_workout_exercise, then add the new one with add_workout_exercise.`,
          );
        }
        // The slot keeps its position, set structure and override, as in the app.
        const newRow = await plannedRow(session, newExerciseId, index, row);
        const next = exercises.map((ex, i) => (i === index ? newRow : ex));
        // The groups are compared with the new id already in the slot: a swap changes no group.
        const groupsBefore = exercises.map((ex, i) => (i === index ? { ...ex, exerciseId: newExerciseId } : ex));
        checkLogGroups(groupsBefore, next, 'Edit this session in the app.');
        // A performed row with no set left (an app save) may have stamped the entry: it leaves the log, as with remove.
        const revert = row.performed !== false ? await revertEntry(session, exerciseId, await readEntry(exerciseId)) : null;
        await saveSession('replace_workout_exercise', session, next, revert?.entries ?? []);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          replaced: { exerciseId, newExerciseId, index },
          ...(revert ? { personalRecord: prOut(revert.personalRecord) } : {}),
          exercises: sessionExercisesOut(next),
          next: nextPlanned(next),
        };
      }),

    reorder_workout_exercises: ({ exerciseIds }: Args<'reorder_workout_exercises'>) =>
      run('reorder_workout_exercises', async () => {
        const session = await loadOpenSession();
        const { date, exercises } = session;
        const storedIds = exercises.map(ex => ex.exerciseId);
        const repeated = storedIds.find((id, i) => storedIds.indexOf(id) !== i);
        if (repeated) {
          refuse(
            'ambiguous_exercise',
            `Exercise "${repeated}" is in the open workout log of ${date} more than once, so a list of ids cannot order it. ` +
              `${NOTHING_WRITTEN} Reorder this session in the app.`,
          );
        }
        // The full id list doubles as a stale check: it must name exactly the exercises of the log.
        const sameSet =
          new Set(exerciseIds).size === exerciseIds.length &&
          exerciseIds.length === storedIds.length &&
          exerciseIds.every(id => storedIds.includes(id));
        if (!sameSet) {
          refuse(
            'order_mismatch',
            `exerciseIds must hold every exercise id of the open workout log of ${date} exactly once. ${NOTHING_WRITTEN} Call get_current_workout.`,
          );
        }
        if (exerciseIds.every((id, i) => id === storedIds[i])) {
          return { ok: true, changed: false, date, sessionId: session.id, exercises: sessionExercisesOut(exercises), next: nextPlanned(exercises) };
        }
        const byId = new Map(exercises.map(ex => [ex.exerciseId, ex]));
        const next = exerciseIds.map(id => byId.get(id)!);
        checkLogGroups(exercises, next, 'Keep the exercises of each group next to each other, in the same groups.');
        await saveSession('reorder_workout_exercises', session, next, []);
        return { ok: true, changed: true, date, sessionId: session.id, exercises: sessionExercisesOut(next), next: nextPlanned(next) };
      }),

    remove_last_set: ({ exerciseId, setNumber }: Args<'remove_last_set'>) =>
      run('remove_last_set', async () => {
        const session = await loadOpenSession();
        const { date } = session;
        const { row } = sessionRow(session, exerciseId);
        const logged = loggedSetsOf(row);
        if (logged.length === 0) {
          refuse('no_logged_set', `"${exerciseId}" has no logged set in the open workout log of ${date}. ${NOTHING_WRITTEN}`);
        }
        if (setNumber !== logged.length) {
          // Also a retry of a call that already went through: the last set is now another one.
          refuse(
            'set_number',
            `Set ${setNumber} is not the last logged set of "${exerciseId}": ${logged.length} set(s) are logged, so the last one is set ` +
              `${logged.length}. ${NOTHING_WRITTEN} Call get_current_workout.`,
          );
        }
        const removed = logged[logged.length - 1];
        const remaining = logged.slice(0, -1);
        const existing = await readEntry(exerciseId);

        let nextRow: StoredLogExercise;
        let change: { entries: PerformanceEntryWrite[]; personalRecord: PersonalRecord | null };
        if (remaining.length > 0) {
          change = await entryForSets(session, exerciseId, existing, remaining as LoggedSet[]);
          nextRow = { ...row, sets: remaining };
        } else {
          // Back to planned: the copied sets of the last session again, and the entry as the other logs hold it.
          const revert = await revertEntry(session, exerciseId, existing);
          change = revert;
          const lastSets = await prefillFor(exerciseId, await pastLogs(session.id), revert.after);
          const prefill = plannedLogExercise({
            date,
            index: 0,
            nowMs: now().getTime(),
            routineExercise: { id: exerciseId, name: str(row.name) ?? '', muscleGroup: row.muscleGroup as MuscleGroup },
            library: null,
            lastSets,
          });
          nextRow = { ...row, sets: storedRow(date, prefill).sets, performed: false };
        }

        const exercises = session.exercises.map(ex => (ex === row ? nextRow : ex));
        await saveSession('remove_last_set', session, exercises, change.entries);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          removedSet: { setNumber, weight: removed.weight, reps: removed.reps },
          exercise: { exerciseId, name: str(row.name) ?? '', status: remaining.length > 0 ? 'performed' : 'planned', sets: numberedSets(remaining) },
          personalRecord: prOut(change.personalRecord),
          next: nextPlanned(exercises),
        };
      }),

    repeat_last: ({ exerciseId }: Args<'repeat_last'>) =>
      run('repeat_last', async () => {
        const session = await loadOpenSession();
        const { date } = session;
        const { row } = sessionRow(session, exerciseId);
        const name = str(row.name) ?? '';
        // The session get_current_workout shows: the last one lifted outside a deload, else the newest deload.
        const last = lastSessionOrDeload(await pastLogs(session.id), exerciseId);
        // Only sets log_set would take: reps 1 to 99 and a weight of 0 to 999, at most 20 per exercise.
        const copied = (last?.sets ?? [])
          .filter(
            (s): s is { reps: number; weight: number } =>
              Number.isInteger(s.reps) && (s.reps as number) >= 1 && (s.reps as number) <= MAX_REPS &&
              typeof s.weight === 'number' && s.weight >= 0 && s.weight <= MAX_WEIGHT_KG,
          )
          .slice(0, MAX_SETS_PER_EXERCISE);
        const existing = await readEntry(exerciseId);
        const existingPR = existing?.personalRecord ?? null;

        const logged = loggedSetsOf(row);
        if (logged.length > 0) {
          const same = logged.length === copied.length && logged.every((s, i) => s.reps === copied[i].reps && s.weight === copied[i].weight);
          if (!same || !last) {
            refuse(
              'has_logged_sets',
              `"${exerciseId}" already has ${logged.length} logged set(s) in the open workout log of ${date}. ${NOTHING_WRITTEN} Log further sets with log_set.`,
            );
          }
          // A retry of a call that already went through: nothing to write.
          return {
            ok: true,
            changed: false,
            date,
            sessionId: session.id,
            from: last!.date,
            exercise: { exerciseId, name, sets: numberedSets(logged) },
            personalRecord: prOut(existingPR),
            newPersonalRecord: false,
            next: nextPlanned(session.exercises),
          };
        }
        if (!last || copied.length === 0) {
          return refuse(
            'no_last_session',
            `No session of "${exerciseId}" in the last ${PREFILL_WINDOW_DAYS} days was lifted. ${NOTHING_WRITTEN} Log the sets with log_set.`,
          );
        }

        const nowMs = now().getTime();
        const sets = copied.map((s, i) => ({ id: `set-${date}-${exerciseId}-${i}-${nowMs}`, reps: s.reps, weight: s.weight }));
        const { entries, personalRecord } = await entryForSets(session, exerciseId, existing, sets);
        const exercises = session.exercises.map(ex => (ex === row ? { ...row, sets, performed: true } : ex));
        await saveSession('repeat_last', session, exercises, entries);
        return {
          ok: true,
          changed: true,
          date,
          sessionId: session.id,
          from: last.date,
          exercise: { exerciseId, name, sets: numberedSets(sets) },
          personalRecord: prOut(personalRecord),
          newPersonalRecord: isBetterPR(personalRecord, existingPR),
          next: nextPlanned(exercises),
        };
      }),

    create_exercise: (args: Args<'create_exercise'>) =>
      run('create_exercise', async () => {
        const name = args.name.trim();
        const { muscleGroup } = args;

        const library = await repo.listExercises();
        if (library.truncated) {
          refuse('conflict', `The library is too large to check for a duplicate. ${NOTHING_WRITTEN}`);
        }
        // Identity is name + muscle group. Both the stored name and the Spanish
        // display name of a seeded exercise count, as in the app.
        const wanted = identityKey(name, muscleGroup);
        const duplicate = library.rows.find(doc => {
          const storedName = str(doc.data.name) ?? '';
          const storedGroup = str(doc.data.muscleGroup) ?? '';
          return (
            identityKey(storedName, storedGroup) === wanted ||
            identityKey(displayExerciseName({ id: doc.id, name: storedName }, 'es'), storedGroup) === wanted
          );
        });
        if (duplicate) {
          refuse('duplicate_exercise', `"${name}" (${muscleGroup}) already exists with id "${duplicate.id}". ${NOTHING_WRITTEN}`);
        }

        const id = toSlug(name) ? await repo.findFreeDocId('exercises', buildExerciseDocId(name, muscleGroup)) : null;
        if (!id) return refuse('id_unavailable', `No id can be built from the name "${name}". ${NOTHING_WRITTEN} Use another name.`);

        const data: ExerciseData = {
          name,
          muscleGroup,
          targetNotes: args.targetNotes?.trim() ?? '',
          exerciseSetup: args.exerciseSetup?.trim() ?? '',
          progressiveOverload: args.progressiveOverload?.trim() ?? '',
          instructions: args.instructions?.trim() ?? '',
          // Same rule as the Exercises page.
          dataAiHint: name.toLowerCase().split(' ').slice(0, 2).join(' ') || 'exercise',
        };
        const doc = buildExerciseDoc(data);
        await commit('create_exercise', () => writes.createExercise(id, doc));
        return {
          ok: true,
          exercise: {
            id,
            name: doc.name,
            muscleGroup: doc.muscleGroup,
            targetNotes: doc.targetNotes || undefined,
            exerciseSetup: doc.exerciseSetup || undefined,
            progressiveOverload: doc.progressiveOverload || undefined,
          },
        };
      }),

    create_routine: (args: Args<'create_routine'>) =>
      run('create_routine', async () => {
        const name = args.name.trim();
        const { exerciseIds } = args;
        if (exerciseIds.length < 1) refuse('last_exercise', `A routine needs at least 1 exercise. ${NOTHING_WRITTEN}`);
        if (exerciseIds.length > MAX_ROUTINE_EXERCISES) {
          refuse('routine_full', `A routine holds at most ${MAX_ROUTINE_EXERCISES} exercises. ${NOTHING_WRITTEN}`);
        }
        const repeated = exerciseIds.find((id, i) => exerciseIds.indexOf(id) !== i);
        if (repeated) refuse('already_in_routine', `Exercise "${repeated}" is listed more than once. ${NOTHING_WRITTEN}`);

        const exercises: RoutineExercise[] = [];
        for (const exerciseId of exerciseIds) {
          exercises.push({ ...(await loadExercise(exerciseId)), setStructure: 'normal' });
        }

        const baseId = slugify(name);
        const id = baseId ? await repo.findFreeDocId('routines', baseId) : null;
        if (!id) return refuse('id_unavailable', `No id can be built from the name "${name}". ${NOTHING_WRITTEN} Use another name.`);

        // Same rule as the app: after the last routine, or 0 for the first one.
        const lastOrder = await repo.getLastRoutineOrder();
        const routine = buildRoutineCreateFields(
          { name, description: args.description?.trim() ?? '', exercises },
          lastOrder === null ? 0 : lastOrder + 1,
        );

        // The id can carry history: a deleted routine's versions outlive it.
        const versions = planRoutineVersions({
          routineId: id,
          existing: await loadHistory(id),
          before: null,
          after: routine,
          changeType: 'created',
          source: 'mcp',
          now: now().getTime(),
        });
        await commit('create_routine', () => writes.createRoutine(id, routine, versions));
        return {
          ok: true,
          routine: routineOut(id, routine.name, routine.description, routine.exercises as RoutineExerciseEntry[]),
          historyRecorded: versions.length > 0,
        };
      }),

    add_exercise_to_routine: ({ routineId, exerciseId, index }: Args<'add_exercise_to_routine'>) =>
      run('add_exercise_to_routine', async () => {
        const routine = await loadRoutine(routineId);
        if (routine.exercises.some(ex => ex.id === exerciseId)) {
          refuse('already_in_routine', `Exercise "${exerciseId}" is already in routine "${routineId}". ${NOTHING_WRITTEN}`);
        }
        if (routine.exercises.length >= MAX_ROUTINE_EXERCISES) {
          refuse('routine_full', `Routine "${routineId}" already holds ${routine.exercises.length} exercises. ${NOTHING_WRITTEN}`);
        }
        if (index !== undefined && index > routine.exercises.length) {
          refuse(
            'slot_mismatch',
            `Position ${index} is past the end: routine "${routineId}" has ${routine.exercises.length} exercises. ${NOTHING_WRITTEN} Read the routine again.`,
          );
        }
        const exercise = await loadExercise(exerciseId);
        const next = addRoutineExerciseAt(routine.exercises, index ?? null, { ...exercise, setStructure: 'normal' });
        return saveExercises('add_exercise_to_routine', routine, next, 'Use a position before or after the group.');
      }),

    replace_exercise_in_routine: ({ routineId, index, expectedExerciseId, newExerciseId }: Args<'replace_exercise_in_routine'>) =>
      run('replace_exercise_in_routine', async () => {
        const routine = await loadRoutine(routineId);
        const current = routine.exercises[index];
        if (!current || current.id !== expectedExerciseId) {
          refuse(
            'slot_mismatch',
            `Position ${index} of routine "${routineId}" does not hold "${expectedExerciseId}". ${NOTHING_WRITTEN} Read the routine again.`,
          );
        }
        if (routine.exercises.some(ex => ex.id === newExerciseId)) {
          refuse('already_in_routine', `Exercise "${newExerciseId}" is already in routine "${routineId}". ${NOTHING_WRITTEN}`);
        }
        const exercise = await loadExercise(newExerciseId);
        // Same helper as the routine editor: the slot keeps its position and set structure.
        const next = replaceRoutineExerciseAt(routine.exercises, index, exercise);
        // The groups are compared with the new id already in the slot: a swap changes no group.
        const groupsBefore = routine.exercises.map((ex, i) => (i === index ? { ...ex, id: newExerciseId } : ex));
        return saveExercises('replace_exercise_in_routine', routine, next, 'Read the routine again.', groupsBefore);
      }),

    remove_exercise_from_routine: ({ routineId, exerciseId }: Args<'remove_exercise_from_routine'>) =>
      run('remove_exercise_from_routine', async () => {
        const routine = await loadRoutine(routineId);
        const matches = routine.exercises.filter(ex => ex.id === exerciseId).length;
        if (matches === 0) {
          refuse('not_in_routine', `Exercise "${exerciseId}" is not in routine "${routineId}". ${NOTHING_WRITTEN}`);
        }
        if (matches > 1) {
          refuse('conflict', `Exercise "${exerciseId}" is in routine "${routineId}" more than once. ${NOTHING_WRITTEN} Edit it in the app.`);
        }
        if (routine.exercises.length === 1) {
          refuse('last_exercise', `"${exerciseId}" is the only exercise of routine "${routineId}", and a routine needs at least 1. ${NOTHING_WRITTEN}`);
        }
        const next = removeRoutineExerciseAt(routine.exercises, routine.exercises.findIndex(ex => ex.id === exerciseId));
        return saveExercises(
          'remove_exercise_from_routine',
          routine,
          next,
          'Set every exercise of the group to normal with set_routine_set_structure first.',
        );
      }),

    reorder_routine_exercises: ({ routineId, exerciseIds }: Args<'reorder_routine_exercises'>) =>
      run('reorder_routine_exercises', async () => {
        const routine = await loadRoutine(routineId);
        // The full id list doubles as a stale check: it must name exactly the stored exercises.
        const storedIds = routine.exercises.map(ex => ex.id);
        const sameSet =
          new Set(storedIds).size === storedIds.length &&
          new Set(exerciseIds).size === exerciseIds.length &&
          exerciseIds.length === storedIds.length &&
          exerciseIds.every(id => storedIds.includes(id));
        if (!sameSet) {
          refuse(
            'order_mismatch',
            `exerciseIds must hold every exercise id of routine "${routineId}" exactly once. ${NOTHING_WRITTEN} Read the routine again.`,
          );
        }
        const byId = new Map(routine.exercises.map(ex => [ex.id, ex]));
        const next = exerciseIds.map(id => byId.get(id)!);
        const hint = 'Keep the exercises of a group next to each other, or set the group to normal with set_routine_set_structure first.';
        // saveExercises only sees incomplete runs; an order that keeps every run full can still re-pair it.
        if (!sameGroups(routine.exercises, next)) {
          refuse(
            'incomplete_group',
            `The new order would split a superset or triset of routine "${routineId}", or pair its exercises differently. ` +
              `A superset is exactly 2 exercises next to each other and a triset exactly 3. ${NOTHING_WRITTEN} ${hint}`,
          );
        }
        return saveExercises('reorder_routine_exercises', routine, next, hint);
      }),

    set_routine_set_structure: ({ routineId, setStructure, exerciseIds }: Args<'set_routine_set_structure'>) =>
      run('set_routine_set_structure', async () => {
        const ids = [...new Set(exerciseIds)];
        const size = groupSizeOf(setStructure);
        if (size > 1 && ids.length !== size) {
          refuse(
            'group_size',
            `A ${setStructure} is exactly ${size} different exercises; exerciseIds holds ${ids.length}. ${NOTHING_WRITTEN}`,
          );
        }
        const routine = await loadRoutine(routineId);
        for (const id of ids) {
          const matches = routine.exercises.filter(ex => ex.id === id).length;
          if (matches === 0) {
            refuse('not_in_routine', `Exercise "${id}" is not in routine "${routineId}". ${NOTHING_WRITTEN} Read the routine again.`);
          }
          if (matches > 1) {
            refuse('conflict', `Exercise "${id}" is in routine "${routineId}" more than once. ${NOTHING_WRITTEN} Edit it in the app.`);
          }
        }
        if (size > 1) {
          // The order of exerciseIds does not matter; their positions in the routine do.
          const positions = ids.map(id => routine.exercises.findIndex(ex => ex.id === id));
          if (Math.max(...positions) - Math.min(...positions) !== size - 1) {
            refuse(
              'not_consecutive',
              `The exercises of a ${setStructure} must be next to each other in routine "${routineId}". ${NOTHING_WRITTEN} ` +
                `Call reorder_routine_exercises first.`,
            );
          }
        }

        const named = new Set(ids);
        if (routine.exercises.every(ex => !named.has(ex.id) || (ex.setStructure || 'normal') === setStructure)) {
          // Nothing differs from the stored routine: no write, no history version.
          const { exercises } = buildRoutineUpdateFields({ exercises: routine.exercises }) as { exercises: RoutineExerciseEntry[] };
          return {
            ok: true,
            changed: false,
            routine: routineOut(routine.id, routine.name, routine.description, exercises),
            historyRecorded: false,
          };
        }
        const next = routine.exercises.map(ex => (named.has(ex.id) ? { ...ex, setStructure } : ex));
        return saveExercises(
          'set_routine_set_structure',
          routine,
          next,
          'Name every exercise of a group in one call: 2 for a superset, 3 for a triset; to undo a group, set all of its exercises to normal.',
        );
      }),

    update_exercise: ({ exerciseId, ...input }: Args<'update_exercise'>) =>
      run('update_exercise', async () => {
        if (Object.values(input).every(value => value === undefined)) {
          refuse('no_fields', `Give at least one field to change. ${NOTHING_WRITTEN}`);
        }
        const today = berlinYmd(now());
        if (input.progressionSince && input.progressionSince > today) {
          refuse('out_of_window', `"${input.progressionSince}" is after today, ${today} (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`);
        }
        const doc = await repo.getExercise(exerciseId);
        if (!doc) return refuse('not_found', `No exercise with id "${exerciseId}" in the library. ${NOTHING_WRITTEN}`);
        const stored = doc.data;
        if (!str(stored.name) || !str(stored.muscleGroup)) {
          return refuse('conflict', `The stored exercise "${exerciseId}" has no name or muscle group. ${NOTHING_WRITTEN} Fix it in the app.`);
        }

        // Only what differs from the stored document is written.
        const change: ExerciseFieldChange = {};
        for (const key of EXERCISE_TEXT_FIELDS) {
          const next = input[key]?.trim();
          if (next !== undefined && next !== textOf(stored, key)) change[key] = next;
        }
        if (input.warmupTemplate !== undefined && input.warmupTemplate !== warmupTemplateOf(stored)) {
          change.warmupTemplate = input.warmupTemplate;
        }
        const differs = (next: unknown, current: unknown) => (next === null ? current !== undefined : next !== current);
        if (input.loadIncrementKg !== undefined && differs(input.loadIncrementKg, stored.loadIncrementKg)) {
          change.loadIncrementKg = input.loadIncrementKg;
        }
        if (input.dumbbellLoad !== undefined && differs(input.dumbbellLoad, stored.dumbbellLoad)) {
          change.dumbbellLoad = input.dumbbellLoad;
        }
        if (input.progressionSince !== undefined && differs(input.progressionSince, stored.progressionSince)) {
          change.progressionSince = input.progressionSince;
        }

        const changed = Object.keys(change);
        if (changed.length === 0) {
          return { ok: true, changed, exercise: exerciseOut(doc.id, stored), routinesUpdated: [] };
        }

        // The document as it reads after the write, for the routine copies and the answer.
        const after: Record<string, unknown> = { ...stored };
        for (const key of EXERCISE_TEXT_FIELDS) {
          if (change[key] !== undefined) after[key] = change[key];
        }
        if (change.warmupTemplate !== undefined) {
          const warmup = typeof stored.warmup === 'object' && stored.warmup !== null ? stored.warmup : {};
          after.warmup = { ...warmup, template: change.warmupTemplate };
        }
        for (const key of EXERCISE_REMOVABLE_FIELDS) {
          if (change[key] === null) delete after[key];
          else if (change[key] !== undefined) after[key] = change[key];
        }

        // Same cascade as the Exercises page: a routine keeps a copy of the three
        // text fields, so every routine that holds the exercise gets the new text.
        const cascades: RoutineCascade[] = [];
        const routinesUpdated: Array<{ id: string; name: string; historyRecorded: boolean }> = [];
        if (EXERCISE_TEXT_FIELDS.some(key => change[key] !== undefined)) {
          const texts = {
            targetNotes: textOf(after, 'targetNotes'),
            exerciseSetup: textOf(after, 'exerciseSetup'),
            progressiveOverload: textOf(after, 'progressiveOverload'),
          };
          const list = await repo.listRoutines();
          if (list.truncated) {
            refuse('conflict', `There are too many routines to update every copy of this exercise. ${NOTHING_WRITTEN}`);
          }
          const nowMs = now().getTime();
          for (const row of list.rows) {
            const raw: unknown[] = Array.isArray(row.data.exercises) ? row.data.exercises : [];
            const holds = raw.some(ex => typeof ex === 'object' && ex !== null && (ex as { id?: unknown }).id === exerciseId);
            if (!holds) continue;
            const routine = toStoredRoutine(row);
            const next = routine.exercises.map(ex => (ex.id === exerciseId ? { ...ex, ...texts } : ex));
            const fields = buildRoutineUpdateFields({ exercises: next }) as { exercises: RoutineExerciseEntry[] };
            const before = { name: routine.name, description: routine.description, exercises: routine.exercises };
            const versions = planRoutineVersions({
              routineId: routine.id,
              existing: await loadHistory(routine.id),
              before,
              after: { ...before, exercises: fields.exercises },
              changeType: 'updated',
              source: 'mcp',
              now: nowMs,
            });
            cascades.push({ id: routine.id, exercises: fields.exercises, versions });
            routinesUpdated.push({
              id: routine.id,
              name: routine.name,
              historyRecorded: versions.some(v => v.changeType === 'updated'),
            });
          }
        }

        await commit('update_exercise', () => writes.updateExerciseFields(exerciseId, change, cascades));
        return { ok: true, changed, exercise: exerciseOut(doc.id, after), routinesUpdated };
      }),

    set_coach_target: ({ exerciseId, sets, hold, clear, reason }: Args<'set_coach_target'>) =>
      run('set_coach_target', async () => {
        if ([sets, hold, clear].filter(Boolean).length !== 1) {
          refuse('bad_target', `Give exactly one of sets, hold or clear. ${NOTHING_WRITTEN}`);
        }
        if (!clear && !reason) refuse('bad_target', `Give a reason with sets or hold. ${NOTHING_WRITTEN}`);
        const doc = await repo.getExercise(exerciseId);
        if (!doc) return refuse('not_found', `No exercise with id "${exerciseId}" in the library. ${NOTHING_WRITTEN}`);

        const stored = readCoachTarget(doc.data.coachTarget);
        let target: CoachTarget | null = null;
        if (!clear) {
          const logs = await repo.listLogsWithExercise(exerciseId);
          if (logs.truncated) {
            refuse('conflict', `There are too many logs of this exercise to find its last session. ${NOTHING_WRITTEN}`);
          }
          // The target ends when a performed session newer than this one exists.
          const today = berlinYmd(now());
          const sessions = exerciseSessions(logs.rows.map(row => ({ ...row.data, id: row.id, date: sessionDay(row.id) })), exerciseId);
          const base = sessions.filter(s => s.date <= today).at(-1);
          const common = {
            reason: reason ?? '',
            basedOnDate: base?.date ?? null,
            ...(base ? { basedOnLogId: base.id ?? base.date } : {}),
            setAtMs: now().getTime(),
          };
          target = sets ? { sets: sets.map(({ weight, reps }) => ({ weight, reps })), ...common } : { hold: true, ...common };
          const same = stored && JSON.stringify({ ...stored, setAtMs: 0 }) === JSON.stringify({ ...target, setAtMs: 0 });
          if (same) return { ok: true, changed: false, exerciseId, coachTarget: stored };
        } else if (doc.data.coachTarget === undefined) {
          return { ok: true, changed: false, exerciseId, coachTarget: null };
        }
        await commit('set_coach_target', () => writes.setCoachTarget(exerciseId, target));
        return { ok: true, changed: true, exerciseId, coachTarget: target };
      }),

    set_schedule_day: ({ date, items }: Args<'set_schedule_day'>) =>
      run('set_schedule_day', async () => {
        const window = scheduleWindow(berlinYmd(now()));
        if (!isRealYmd(date) || date < window.from || date > window.to) {
          refuse(
            'out_of_window',
            `"${date}" is not a day from ${window.from} to ${window.to}: the schedule takes Monday of the current week ` +
              `to ${SCHEDULE_DAYS_AHEAD} days from today (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`,
          );
        }
        if (items.length > MAX_SCHEDULE_ITEMS) {
          refuse('too_many_items', `A day holds at most ${MAX_SCHEDULE_ITEMS} items. ${NOTHING_WRITTEN}`);
        }
        if (items.length > 1 && items.some(item => item.kind === 'rest')) {
          refuse('rest_not_alone', `A rest day has "rest" as its only item. ${NOTHING_WRITTEN}`);
        }
        const routineIds = items.flatMap(item => (item.kind === 'routine' ? [item.routineId] : []));
        const repeated = routineIds.find((id, i) => routineIds.indexOf(id) !== i);
        if (repeated) refuse('duplicate_routine', `Routine "${repeated}" is listed more than once. ${NOTHING_WRITTEN}`);

        const stored: ScheduleItem[] = [];
        for (const item of items) {
          if (item.kind === 'routine') {
            const doc = await repo.getRoutine(item.routineId);
            if (!doc) return refuse('not_found', `No routine with id "${item.routineId}". ${NOTHING_WRITTEN}`);
            // The name as it is now: the schedule keeps it even when the routine is renamed later.
            stored.push({ kind: 'routine', routineId: doc.id, routineName: str(doc.data.name) ?? '' });
          } else if (item.kind === 'activity') {
            stored.push({ kind: 'activity', activity: item.activity.trim() });
          } else {
            stored.push({ kind: 'rest' });
          }
        }

        await commit('set_schedule_day', () => writes.setScheduleDay(date, stored));
        return { ok: true, date, scheduled: stored.length > 0 ? stored : null };
      }),

    set_log_deload: ({ date, sessionId, isDeload }: Args<'set_log_deload'>) =>
      run('set_log_deload', async () => {
        const today = berlinYmd(now());
        if (!isRealYmd(date) || date > today) {
          refuse('out_of_window', `"${date}" is after today, ${today} (${WEEK_TIME_ZONE}). ${NOTHING_WRITTEN}`);
        }
        const sessions = (await repo.getLogsBetween(date, date, MAX_SESSION_SEQ)).rows
          .filter(row => parseSessionId(row.id)?.day === date)
          .sort((a, b) => compareSessionIds(a.id, b.id));
        if (sessionId === undefined && sessions.length > 1) {
          refuse(
            'ambiguous_session',
            `${date} has ${sessions.length} sessions: ${sessions.map(sessionLabel).join(', ')}. ${NOTHING_WRITTEN} ` +
              `Give the sessionId of the one to change.`,
          );
        }
        const doc = sessionId === undefined ? sessions[0] : sessions.find(row => row.id === sessionId);
        if (!doc) {
          const missing = sessionId === undefined ? `for ${date}` : `"${sessionId}" on ${date}`;
          return refuse('not_found', `There is no workout log ${missing}. ${NOTHING_WRITTEN}`);
        }
        const logId = doc.id;
        if ((doc.data.isDeload === true) === isDeload) return { ok: true, changed: false, date, sessionId: logId, isDeload, entries: [] };
        if (!isDeload && typeof doc.data.deloadParams === 'object' && doc.data.deloadParams !== null) {
          refuse(
            'deload_reduced',
            `The log of ${date} is a deload made in the app, so it holds reduced sets and cannot become a normal session. ${NOTHING_WRITTEN}`,
          );
        }

        // One row per exercise, the first one, as every reader of a log takes it. A planned row was never lifted.
        const rows = new Map<string, Record<string, unknown>>();
        for (const ex of Array.isArray(doc.data.exercises) ? (doc.data.exercises as unknown[]) : []) {
          if (typeof ex !== 'object' || ex === null) continue;
          const row = ex as Record<string, unknown>;
          if (isSafeDocId(row.exerciseId) && !rows.has(row.exerciseId)) rows.set(row.exerciseId, row);
        }
        const performed = [...rows].filter(([, row]) => row.performed !== false);
        const stored = await Promise.all(performed.map(async ([exerciseId, row]) => ({ exerciseId, row, existing: await readEntry(exerciseId) })));
        // A mark changes only the entries this log stamped; an unmark plans every one again.
        const affected = isDeload ? stored.filter(({ existing }) => needsEntryRevert(existing, logId, berlinMidnightMs(date))) : stored;

        const logs = await repo.listLogsWithAnyExercise(affected.map(({ exerciseId }) => exerciseId));
        if (logs.truncated) {
          refuse('conflict', `There are too many logs to plan the performance entries of ${date} again. ${NOTHING_WRITTEN}`);
        }
        // A later session of the day holds the last performance, so a mark of an earlier one reaches only its PR.
        const backed = isDeload
          ? affected.filter(({ exerciseId, existing }) => existing?.personalRecord?.logId === logId || !liftedInLaterSession(logs.rows, exerciseId, logId))
          : affected;
        const plans = backed.map(({ exerciseId, row, existing }) => {
          const input = { existing, logs: logs.rows, exerciseId, logDate: logId, logDateToMs: berlinMidnightMs };
          const plan = isDeload
            ? planEntryRevert({ ...input, keepIfNoOther: true })
            : planEntryReplan({ ...input, sets: storedSetsOf(row) as LoggedSet[] });
          const writesEntry = plan.clearPR || Object.keys(plan.fields).length > 0;
          return {
            write: { exerciseId, ...plan },
            writesEntry,
            out: {
              exerciseId,
              name: str(row.name) ?? '',
              result: !isDeload ? 'replanned' : writesEntry ? 'restored' : 'kept',
              personalRecord: prOut(plan.clearPR ? null : (plan.fields.personalRecord ?? existing?.personalRecord ?? null)),
            },
          };
        });

        await commit(
          'set_log_deload',
          () => writes.setLogDeload(logId, isDeload, plans.filter(p => p.writesEntry).map(p => p.write)),
          REREAD_LOGS,
        );
        // An unmark that changes nothing in an entry does not list it.
        return { ok: true, changed: true, date, sessionId: logId, isDeload, entries: plans.filter(p => isDeload || p.writesEntry).map(p => p.out) };
      }),
  };
}

// ─── Registration ────────────────────────────────────────────────────

const CONFIRM_NOTE =
  'Call it only after the user confirmed this exact change in the conversation; describe the change first and wait for a yes.';
const RESULT_NOTE =
  'On an error the text starts with a code (for example slot_mismatch or conflict) and nothing was written unless it says otherwise.';
const SESSION_EDIT_NOTE =
  'It works on the open session only (no_session otherwise; get_current_workout shows it) and needs no extra question, ' +
  'like log_set. An exercise that is in the log twice is refused (ambiguous_exercise).';

export function registerWriteTools(server: McpServer, deps: WriteToolDeps) {
  const tools = createWriteTools(deps);
  const additive = { readOnlyHint: false, destructiveHint: false };
  const destructive = { readOnlyHint: false, destructiveHint: true };
  const guard = <A>(fn: (args: A) => Promise<ToolResult>) => withTimeout(fn, undefined, 'write');

  server.registerTool(
    'start_workout',
    {
      title: 'Start workout',
      description:
        `Starts a live workout session: it creates a workout log of today (${WEEK_TIME_ZONE}) from a routine, ` +
        `the given one or the one routine scheduled today. Every exercise starts as planned, with a copy of the sets ` +
        `of its last session. A day can hold several sessions, each with its own sessionId. It is refused while a ` +
        `session of today or yesterday is open (session_open), at the day's limit (log_exists) and when the routine ` +
        `already has a session today (routine_done_today): ask whether they do it again, and only then pass repeat ` +
        `true. It never changes an existing log. After it, call ` +
        `get_current_workout for the targets, log_set for each set and finish_workout at the end. ` +
        `For a workout that is already done, use log_past_workout instead. ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.start_workout,
      annotations: additive,
    },
    guard(tools.start_workout),
  );

  server.registerTool(
    'log_past_workout',
    {
      title: 'Log past workout',
      description:
        `Stores one finished workout that was already done and not logged live, of a day from ${PAST_WORKOUT_DAYS} days ago ` +
        `to today (${WEEK_TIME_ZONE}), in one call. Use start_workout for a live one. First the user confirms the date, ` +
        `the exercises, the sets and the duration. Send only the exercises that were done, also with a routineId. It ` +
        `always creates a new session and never changes an existing log, and it cannot be undone through the MCP: ` +
        `sets and exercises are corrected in the app; for a wrong date, duration, start or coach notes, the user deletes ` +
        `the log there and it is stored again. Store several workouts one call after the other, never in parallel: ` +
        `parallel calls can leave a wrong personal record or last performance. After a lost reply, call get_recent_logs ` +
        `before a retry with repeat true. It is refused when that day has an open session (session_open), has ` +
        `a session with the same exercise or routine (possible_duplicate: it may be this workout, already stored; pass ` +
        `repeat true only after the user said it is a different session) or takes no further one (log_exists). A better ` +
        `set raises the personal record, dated on that day; a newer last performance stays. When the /log page is open in ` +
        `the app, reload it after this call. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.log_past_workout,
      annotations: additive,
    },
    guard(tools.log_past_workout),
  );

  server.registerTool(
    'log_set',
    {
      title: 'Log set',
      description:
        `Logs one set the owner just did, on the open workout session only. Weight in kg (0 for bodyweight), in ` +
        `steps of 0.5. setNumber is the 1-based number of the set within the exercise and must be the next one. ` +
        `The first set of an exercise replaces the copied sets and marks the exercise performed. A repeat of a ` +
        `call with the same values writes nothing (changed false), so a retry is safe. A different value at a ` +
        `logged set number is refused (set_exists) unless overwrite is true; use that to correct a set. The ` +
        `personal record follows the sets, also down after a correction. Call it as soon as the owner reports a ` +
        `set; no extra question is needed. The answer holds the sets of the exercise so far, the personal record ` +
        `and the next planned exercise. ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.log_set,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(tools.log_set),
  );

  server.registerTool(
    'finish_workout',
    {
      title: 'Finish workout',
      description:
        `Closes the open workout session and stores the coach summary for next time in coachNotes (at most ` +
        `${MAX_COACH_NOTES_LENGTH} characters); get_recent_logs returns it. It also stores duration in whole ` +
        `minutes: durationMin when given, else the time since start_workout. Without durationMin, a computed ` +
        `duration above ${SUSPECT_DURATION_MIN} minutes or a start time that cannot be read is refused with ` +
        `duration_suspect and nothing is written: ask the user how long the session took and call again with ` +
        `durationMin. Exercises with no logged set stay planned. After it, log_set is refused. ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.finish_workout,
      annotations: additive,
    },
    guard(tools.finish_workout),
  );

  // The session edit tools run while the owner lifts, like log_set: no extra question,
  // and each guards its own retry, so a repeat writes nothing more.
  const sessionEdit = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };

  server.registerTool(
    'add_workout_exercise',
    {
      title: 'Add workout exercise',
      description:
        `Adds one library exercise to the open workout session, at index (0-based) or at the end, as planned with ` +
        `a copy of the sets of its last session, like start_workout. Its set structure is normal. An exercise can be ` +
        `in the log only once (already_in_log); an index inside a superset or triset is refused (incomplete_group). ` +
        `The routine does not change. The answer lists the exercises of the session. ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.add_workout_exercise,
      annotations: sessionEdit,
    },
    guard(tools.add_workout_exercise),
  );

  server.registerTool(
    'remove_workout_exercise',
    {
      title: 'Remove workout exercise',
      description:
        `Takes one exercise out of the open workout session. A planned exercise just goes. An exercise with logged sets ` +
        `is refused (has_logged_sets) unless confirm is true, and then its logged sets are lost: ask the user first and ` +
        `send confirm true only after their yes. Its personal record and last performance go back to what the other logs ` +
        `hold. The other members of its superset or triset become normal in this log only (listed in ungrouped); the ` +
        `routine does not change. The last exercise of the log cannot be removed (last_exercise). ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.remove_workout_exercise,
      annotations: sessionEdit,
    },
    guard(tools.remove_workout_exercise),
  );

  server.registerTool(
    'replace_workout_exercise',
    {
      title: 'Replace workout exercise',
      description:
        `Swaps a planned exercise of the open workout session for another library exercise: the new one takes its ` +
        `position, set structure and group, as planned with a copy of the sets of its last session. An exercise with ` +
        `logged sets is refused (has_logged_sets). For a replaced exercise that was performed with no set left, its ` +
        `personal record and last performance go back to what the other logs hold. When exerciseId is no longer in the log and newExerciseId is, the ` +
        `call answers changed false and writes nothing (a retry). The routine does not change. ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.replace_workout_exercise,
      annotations: sessionEdit,
    },
    guard(tools.replace_workout_exercise),
  );

  server.registerTool(
    'reorder_workout_exercises',
    {
      title: 'Reorder workout exercises',
      description:
        `Sets a new order for the exercises of the open workout session. exerciseIds must hold every exercise id of the ` +
        `log exactly once (order_mismatch). A superset or triset moves as a whole and keeps its members; an order that ` +
        `splits a group or pairs its exercises differently is refused (incomplete_group). The same order writes nothing ` +
        `(changed false). The routine does not change. ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.reorder_workout_exercises,
      annotations: sessionEdit,
    },
    guard(tools.reorder_workout_exercises),
  );

  server.registerTool(
    'remove_last_set',
    {
      title: 'Remove last set',
      description:
        `Deletes the last logged set of one exercise of the open workout session; that logged set is lost. setNumber ` +
        `must be the number of that last set, so a retry is refused (set_number) and writes nothing. To correct a set ` +
        `instead, use log_set with overwrite. The personal record follows the sets, also down. When no set is left, the ` +
        `exercise is planned again with the copied sets of its last session, and its personal record and last performance ` +
        `go back to what the other logs hold. ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.remove_last_set,
      annotations: sessionEdit,
    },
    guard(tools.remove_last_set),
  );

  server.registerTool(
    'repeat_last',
    {
      title: 'Repeat last session',
      description:
        `Logs in one call the sets of the last session of one exercise: the last one lifted outside a deload in the last ` +
        `${PREFILL_WINDOW_DAYS} days (the newest deload when there is no other), the lastSession of get_current_workout, at most its first ${MAX_SETS_PER_EXERCISE} sets. ` +
        `Use it when the owner did exactly that again. ` +
        `Only for an exercise with no logged set (has_logged_sets); with none to copy it is refused (no_last_session). ` +
        `A retry writes nothing (changed false). The personal record follows as with log_set; the answer has ` +
        `newPersonalRecord. ${SESSION_EDIT_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.repeat_last,
      annotations: sessionEdit,
    },
    guard(tools.repeat_last),
  );

  server.registerTool(
    'create_exercise',
    {
      title: 'Create exercise',
      description:
        `Adds a new exercise to the owner's library. It refuses a name that already exists in the same muscle group. ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.create_exercise,
      annotations: additive,
    },
    guard(tools.create_exercise),
  );

  server.registerTool(
    'create_routine',
    {
      title: 'Create routine',
      description:
        `Adds a new routine built from library exercises (ids from list_exercises), placed after the last routine. ` +
        `Every exercise gets the normal set structure. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.create_routine,
      annotations: additive,
    },
    guard(tools.create_routine),
  );

  server.registerTool(
    'add_exercise_to_routine',
    {
      title: 'Add exercise to routine',
      description:
        `Adds one library exercise to a routine, at \`index\` or at the end, with the normal set structure. ` +
        `An exercise can be in a routine only once. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.add_exercise_to_routine,
      annotations: additive,
    },
    guard(tools.add_exercise_to_routine),
  );

  server.registerTool(
    'replace_exercise_in_routine',
    {
      title: 'Replace exercise in routine',
      description:
        `Swaps the exercise at one position of a routine for another library exercise; the position and its set structure stay. ` +
        `It fails with slot_mismatch when that position does not hold expectedExerciseId. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.replace_exercise_in_routine,
      annotations: destructive,
    },
    guard(tools.replace_exercise_in_routine),
  );

  server.registerTool(
    'remove_exercise_from_routine',
    {
      title: 'Remove exercise from routine',
      description:
        `Takes one exercise out of a routine. The exercise stays in the library and past workout logs do not change. ` +
        `It refuses to remove the last exercise of a routine. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.remove_exercise_from_routine,
      annotations: destructive,
    },
    guard(tools.remove_exercise_from_routine),
  );

  server.registerTool(
    'reorder_routine_exercises',
    {
      title: 'Reorder routine exercises',
      description:
        `Sets a new order for the exercises of one routine. exerciseIds must hold every exercise id of that routine exactly once. ` +
        `The call is refused when the new order would split a superset or triset or pair its exercises differently. ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.reorder_routine_exercises,
      annotations: additive,
    },
    guard(tools.reorder_routine_exercises),
  );

  server.registerTool(
    'set_routine_set_structure',
    {
      title: 'Set routine set structure',
      description:
        `Sets the set structure (normal, superset, triset, dropSet, restPause) of exercises in one routine. ` +
        `A superset is exactly 2 exercises and a triset exactly 3. They must be next to each other in the routine order; ` +
        `call reorder_routine_exercises first when they are not. The app groups consecutive exercises of the same type ` +
        `from the top: 4 supersets in a row are two pairs. normal, dropSet and restPause apply to each exercise alone ` +
        `and take 1 or more ids. To undo a superset or triset, set all of its exercises to normal in one call. ` +
        `The call is refused when it would leave an incomplete group. The change applies to new log days; a saved log ` +
        `keeps its structure. Before calling, describe the resulting groups to the user and wait for their yes. ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.set_routine_set_structure,
      annotations: destructive,
    },
    guard(tools.set_routine_set_structure),
  );

  server.registerTool(
    'update_exercise',
    {
      title: 'Update exercise',
      description:
        `Changes fields of one library exercise: target notes, setup notes, rep range text, warm-up template, load increment, ` +
        `dumbbell mode and progressionSince (the first day whose sessions count for nextTarget). Only the fields given are written; the name and the muscle group cannot be changed here. ` +
        `A text change is also copied into every routine that holds the exercise. A warm-up template change applies to new ` +
        `log days only. An edited text of a default exercise is no longer translated in the app. ` +
        `dumbbellLoad "perHand": the logged weight is the weight of one dumbbell. ` +
        `dumbbellLoad "total": the logged weight is both dumbbells added together. ` +
        `loadIncrementKg is in the same unit as the logged weight: with "total", a step of 2 kg per dumbbell is 4. ` +
        `The answer lists the ` +
        `fields that changed and repRange as the app reads it (null when the text has no numeric range). ` +
        `${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.update_exercise,
      annotations: destructive,
    },
    guard(tools.update_exercise),
  );

  server.registerTool(
    'set_coach_target',
    {
      title: 'Set coach target',
      description:
        `Sets the target of the next session of one exercise by hand: sets (weight and reps per set) or hold true (do not ` +
        `progress it now), always with a reason; or clear true to go back to the computed target. Give exactly one of ` +
        `the three (bad_target). It replaces the computed nextTarget in get_current_workout and get_training_summary, ` +
        `with source "coach". basedOnDate is the day and basedOnLogId the sessionId of the newest performed session of the exercise: ` +
        `the target ends by itself when a newer session exists, also one of the same day, so a target set after the first set ` +
        `of a session is logged counts for the next session. ` +
        `The same values again write nothing (changed false). ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.set_coach_target,
      annotations: destructive,
    },
    guard(tools.set_coach_target),
  );

  server.registerTool(
    'set_schedule_day',
    {
      title: 'Set schedule day',
      description:
        `Sets what the owner intends to do on one day: up to 3 items of kind "routine" (a gym session with one of ` +
        `the routines), "activity" (a short free text, e.g. "boxing") or "rest". It replaces everything scheduled ` +
        `for that day; items [] clears the day. "rest" must be the only item of its day and a routine can be listed ` +
        `once. The day must be from Monday of the current week to ${SCHEDULE_DAYS_AHEAD} days from today ` +
        `(${WEEK_TIME_ZONE}). The schedule is separate from the workout logs: it writes no log and no routine, and ` +
        `get_week_status returns it as \`scheduled\` on each day. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.set_schedule_day,
      annotations: destructive,
    },
    guard(tools.set_schedule_day),
  );

  server.registerTool(
    'set_log_deload',
    {
      title: 'Set log deload',
      description:
        `Marks one stored workout session, open or closed, as a deload (isDeload true) or takes the mark off (false). Give ` +
        `the date; give sessionId too only when that day has several sessions (ambiguous_session lists them). ` +
        `Use it also for a comeback session after a break. A deload is no valid last session: targets, the personal record ` +
        `and the last performance come from the other sessions. The sets, weights and notes of the log never change. ` +
        `entries lists each exercise whose performance entry this log had stamped: restored (from the other logs), kept (no ` +
        `other session outside a deload, so it stays) or replanned (after an unmark), with its personal record now. The ` +
        `stored value again writes nothing (changed false). A day with no log is refused (not_found), also a day after ` +
        `today (out_of_window) and taking the mark off a deload made in the app, which holds reduced sets (deload_reduced). ` +
        `When the /log page is open in the app, reload it after this call. ${CONFIRM_NOTE} ${RESULT_NOTE}`,
      inputSchema: writeToolSchemas.set_log_deload,
      annotations: destructive,
    },
    guard(tools.set_log_deload),
  );
}
