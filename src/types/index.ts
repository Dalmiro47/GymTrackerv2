
import type { LucideIcon } from 'lucide-react';
import type { SetStructure } from './setStructure';
import type { MuscleGroup } from '@/lib/constants';
import type { TranslationKey } from '@/i18n';

// Re-export commonly used domain types so '@/types' is a single import point.
export type { SetStructure } from './setStructure';
export type { MuscleGroup } from '@/lib/constants';

export type NavItem = {
  /** Translation key (see src/i18n) — render with `t(item.title)`. */
  title: TranslationKey;
  href: string;
  icon: LucideIcon;
  label?: string;
  disabled?: boolean;
  external?: boolean;
};

// --- Warm-up Types ---
export type WarmupTemplate = 'HEAVY_BARBELL' | 'HEAVY_DB' | 'MACHINE_COMPOUND' | 'BODYWEIGHT' | 'ISOLATION' | 'NONE';

export type WarmupStepSpec = {
  type: 'PERCENT' | 'LABEL';
  percent?: number; // 0.4 = 40% (required if type='PERCENT')
  reps: string; // "12", "6-8", "5", etc.
  rest: string; // "45s", "60-75s"
  appliesTo?: 'TOTAL' | 'ADDED'; // for BODYWEIGHT; default TOTAL for others
  note?: string; // optional UI note
  label?: string; // required if type='LABEL'
};

export interface WarmupConfig {
  template: WarmupTemplate;
  isWeightedBodyweight?: boolean;
  roundingIncrementKg?: number; // optional, e.g., 2.5; defaults by template/unit
  overrideSteps?: WarmupStepSpec[]; // optional per-exercise override of steps
}
// --- End Warm-up Types ---

/** How a logged dumbbell weight reads: the weight of one dumbbell, or of both together. */
export type DumbbellLoad = 'perHand' | 'total';

/** A target the coach set by hand; it replaces the engine's one until a newer session is logged. */
export type CoachTarget = ({ sets: { weight: number; reps: number }[] } | { hold: true }) & {
  reason: string;
  basedOnDate: string | null; // Day of the newest performed log when it was set
  basedOnLogId?: string; // Session id of that log; absent means the first session of basedOnDate
  setAtMs: number;
};

export interface Exercise {
  id: string; // Firestore document ID
  name: string;
  muscleGroup: MuscleGroup;
  targetNotes?: string;
  exerciseSetup?: string; 
  progressiveOverload?: string;
  instructions?: string; 
  dataAiHint?: string;
  warmup?: WarmupConfig;
  userEdited?: boolean; // NEW: flag to indicate user has modified this exercise
  trackProgression?: boolean; // Optional override: force key (true) / accessory (false) in the progression detector
  // Written by the MCP tools `update_exercise` and `set_coach_target` only; the app has no input and no reader for these four yet.
  loadIncrementKg?: number; // Smallest weight step of this machine or bar, e.g. 2.5 or 5
  dumbbellLoad?: DumbbellLoad;
  progressionSince?: string; // YYYY-MM-DD: the progression engine skips older sessions
  coachTarget?: CoachTarget;
}

export type ExerciseData = Omit<Exercise, 'id'>;


export interface RoutineExercise extends Exercise {
  setStructure?: SetStructure;
  isMissing?: boolean; // Flag for UI if exercise was deleted from main library
}

export interface Routine {
  id: string; // Firestore document ID (slugified name)
  name: string;
  description?: string;
  exercises: RoutineExercise[];
  order: number;
}

export type RoutineData = Omit<Routine, 'id'>;

export interface LoggedSet {
  id: string; // Unique ID for the set (e.g., UUID or timestamp-based)
  reps: number | null; // Allow null for empty input
  weight: number | null; // Allow null for empty input
  isProvisional?: boolean; // Added for UI indication, not for Firestore storage within Set
}

export interface LoggedExercise {
  id: string; // Unique ID for this instance in the log (e.g., UUID, useful for dnd-kit)
  exerciseId: string; // Reference to the Exercise document ID
  name: string;
  muscleGroup: MuscleGroup; // Copied for convenience if needed
  exerciseSetup?: string; // Copied from the base exercise definition
  progressiveOverload?: string;   // NEW (copied from Exercise at insert time)
  sets: LoggedSet[];
  notes?: string;
  personalRecordDisplay?: string; // e.g., "PR: 1x5 @ 100kg" or "PR: N/A"
  currentPR: { reps: number, weight: number } | null; // Numeric PR for reliable logic
  isProvisional?: boolean; // UI-only, DERIVED: true while `sets` still equal `prefill.sets` (nothing changed)
  /**
   * STORED (unlike `isProvisional`, which is stripped on save): false when this
   * exercise was saved as a plan, never done. A planned exercise still persists
   * sets — they are a copy of the last session's — so without this flag a later
   * PR rescan cannot tell a set that was actually lifted from one that was only
   * pre-filled. Absent on logs written before the flag existed; readers must
   * treat `undefined` as performed.
   */
  performed?: boolean;
  prefill?: { sets: Array<{ reps: number | null; weight: number | null }>; lastPerformedDate: number | null }; // UI-only: what was auto-filled from the last session
  progressionStepKg?: number | null; // UI-only: kg added the last time this exercise went up (drives the overload cue)
  repeatStreak?: number; // UI-only: consecutive past days with identical sets (see countRepeatStreak)
  warmupConfig?: WarmupConfig; // Pass along for warmup calculation
  setStructure?: SetStructure; // Default from the routine
  setStructureOverride?: SetStructure | null; // User override for this specific log
  trackProgression?: boolean; // Optional: copied from the Exercise for the progression detector
}

// Represents the entire workout log for a specific day
export interface WorkoutLog {
  id: string; // Typically the date string "YYYY-MM-DD"
  date: string; // "YYYY-MM-DD"
  routineId?: string; 
  routineName?: string;
  exercises: LoggedExercise[]; // The actual exercises logged for this day
  exerciseIds: string[]; // NEW: Denormalized array of exercise IDs in this log
  duration?: number; // Whole minutes. Only the MCP tools finish_workout and log_past_workout write it; the app has no input and no reader yet.
  notes?: string; // Overall notes for the workout session
  isDeload?: boolean; // True if this log was a deload session
  // True once the deload transform (fewer sets, lighter weight) has been
  // persisted into `exercises[].sets`. Such a log is displayed as stored —
  // never re-transformed — so reductions cannot compound across reloads.
  deloadApplied?: boolean;
  deloadParams?: {
    volumeMultiplier: number;
    intensityMultiplier: number;
  };
  // Written by the MCP workout tools only; the app has no input and no reader for these four yet.
  startedAt?: number; // Epoch milliseconds of start_workout, or the real start given to log_past_workout (absent when not given)
  sessionOpen?: boolean; // true from start_workout until finish_workout; false from log_past_workout; absent on a log the app created
  coachNotes?: string; // The coach's summary of the session, written by finish_workout or log_past_workout
  recordedAt?: unknown; // Firestore server timestamp: when log_past_workout entered the workout; absent on every other log
}

// For storing the single, latest performance entry per exercise.
// The document ID in Firestore (users/{userId}/performanceEntries/{exerciseId}) *is* the exerciseId.

export interface PersonalRecord {
  reps: number;
  weight: number;
  date: number; // Timestamp (milliseconds) of when PR was achieved
  logId: string; // ID of the WorkoutLog (YYYY-MM-DD) from which this PR was achieved
}

// A set as stored in a performance entry — id is optional because entries are
// built from validWorkingSets(), which strips ids.
export interface PerformanceSet {
  id?: string;
  reps: number | null;
  weight: number | null;
}

export interface ExercisePerformanceEntry {
  lastPerformedDate: number | null; // Timestamp (milliseconds) of when sets were last performed, or null
  lastPerformedSets: PerformanceSet[]; // The sets recorded for the last performance for pre-filling
  personalRecord: PersonalRecord | null; // The best single set ever
  // kg added the last time this exercise's working weight actually went up.
  // Derived from recent logs (never stored) — null when there is no increase to learn from.
  lastWeightStepKg?: number | null;
  // Recent performed, non-deload sessions, newest first. Derived from recent logs
  // (never stored); feeds the repeat streak (see countRepeatStreak).
  recentSessions?: PerformedSession[];
}

export interface PerformedSession {
  date: string; // "YYYY-MM-DD"
  sets: PerformanceSet[];
}


export interface UserProfile {
  id: string;
  email?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
  seedVersion?: number; // NEW: track exercise seed version
}
