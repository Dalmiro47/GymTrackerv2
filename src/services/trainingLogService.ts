
/**
 * @fileOverview Service functions for interacting with Firestore for training logs.
 * - saveWorkoutLog: Saves or updates the workout log for a specific date.
 * - getWorkoutLog: Fetches the log of one session.
 * - getDayLogs: Every session of one day, in session order.
 * - createWorkoutSession: Stores a new second or later session of a day, in a transaction.
 * - deleteWorkoutLog: Deletes the workout log for a specific date and takes what it stamped off the performance entries.
 * - saveExercisePerformanceEntry / saveExercisePerformanceEntries: Save/update the performance snapshot (last session & PR) per exercise.
 * - recheckPersonalRecord: Manual, user-triggered PR audit for one exercise (rescans every log; can lower or clear the PR).
 * - getLastLoggedPerformance: Retrieves the performance snapshot for an exercise.
 * - getLastNonDeloadPerformance: Performance snapshot with last-session sets sourced from the most recent non-deload log.
 * - getMonthLogFlags: Logged/deload day strings for a month (calendar underlines).
 * - revertPerformanceEntries: Takes what one log stamped (PR, last sets) off the performance entries, from the other logs.
 */
import { db } from '@/lib/firebaseConfig';
import type { WorkoutLog, LoggedSet, ExercisePerformanceEntry, PerformanceSet, PerformedSession } from '@/types';
import {
  doc,
  setDoc,
  getDoc,
  Timestamp,
  collection,
  // Not `getDocs`: with no connection that one RESOLVES with an empty snapshot, which
  // reads as "no logs" (and gets cached, or written back). This one rejects.
  getDocsFromServer,
  query,
  where,
  orderBy,
  limit,
  deleteField,
  writeBatch,
  runTransaction,
} from 'firebase/firestore';
import { parseISO, startOfMonth, endOfMonth, format as fmt } from 'date-fns';
import { stripUndefinedDeep } from '@/lib/sanitize';
import { bestPRFromLogs, liftedInLaterSession, needsEntryRevert, needsPRRescan, planEntryRevert, planPerformanceEntry, type PerformanceEntryPlan } from '@/lib/performanceEntryPlan';
import { claimSessionId, compareSessionIds, MAX_SESSION_SEQ, parseSessionId, sessionDay, sessionIdsOfDay, sessionsBefore } from '@/lib/sessionId';
import { monthLogFlags } from '@/lib/deload';
import { buildWorkoutLogDoc } from '@/lib/workoutLogDoc';
import { cachedFetch, invalidateCache } from '@/lib/sessionCache';

const getUserWorkoutLogsCollectionPath = (userId: string) => `users/${userId}/workoutLogs`;
const getUserPerformanceEntriesCollectionPath = (userId: string) => `users/${userId}/performanceEntries`;
/** How many past logs of an exercise the pre-fill reads. */
const PREFILL_LOGS = 10;

// Every cached read derived from workoutLogs (and the perf snapshots built on
// them) shares this prefix, so one prefix invalidation on any log write keeps
// them all consistent.
const logsCachePrefix = (userId: string) => `wl:${userId}`;
export const perfCacheKey = (userId: string, exerciseId: string) => `${logsCachePrefix(userId)}:perf:${exerciseId}`;

export const saveWorkoutLog = async (userId: string, date: string, workoutLogPayload: WorkoutLog): Promise<void> => {
  if (!userId) throw new Error("User ID is required.");
  if (!date) throw new Error("Date is required to save a workout log.");

  // The stored shape comes from the builder the MCP workout tools also use. The doc
  // is written with merge:true, so absent keys must be explicitly deleted or the
  // previous value (e.g. a cleared routine) survives in Firestore.
  const { doc: logDoc, clearFields } = buildWorkoutLogDoc(date, workoutLogPayload);
  const fieldsToClear: Record<string, ReturnType<typeof deleteField>> = {};
  for (const field of clearFields) fieldsToClear[field] = deleteField();

  const logDocRef = doc(db, getUserWorkoutLogsCollectionPath(userId), date);
  try {
    // deleteField() sentinels are added AFTER sanitizing (the builder sanitizes) —
    // stripUndefinedDeep would otherwise clone them into plain objects and break the sentinel.
    const sanitizedPayload = { ...logDoc, ...fieldsToClear };
    await setDoc(logDocRef, sanitizedPayload, { merge: true });
    invalidateCache(logsCachePrefix(userId));
  } catch (error: any) {
    console.error(`[SERVICE] Error saving workout log for ${date}, user ${userId}:`, error);
    throw new Error(`Failed to save workout log. ${error.message}`);
  }
};

/** A stored log with the defaults old documents lack (backward compatibility, and the UI). */
const normalizeLog = (logData: WorkoutLog): WorkoutLog => ({
  ...logData,
  exercises: (logData.exercises || []).map(ex => ({
    ...ex,
    isProvisional: ex.isProvisional ?? false,
    setStructure: ex.setStructure ?? 'normal',
    setStructureOverride: ex.setStructureOverride ?? null,
  })),
});

export const getWorkoutLog = async (userId: string, date: string): Promise<WorkoutLog | null> => {
  if (!userId) {
    throw new Error("User ID is required.");
  }
  if (!date) {
    throw new Error("Date is required to fetch a workout log.");
  }
  const logDocRef = doc(db, getUserWorkoutLogsCollectionPath(userId), date);
  return cachedFetch(`${logsCachePrefix(userId)}:log:${date}`, async () => {
    try {
      const docSnap = await getDoc(logDocRef);
      return docSnap.exists() ? normalizeLog(docSnap.data() as WorkoutLog) : null;
    } catch (error: any) {
      console.error(`[SERVICE] Error fetching workout log for userId: ${userId}, date: ${date}:`, error);
      throw new Error(`Failed to fetch workout log. ${error.message}`);
    }
  });
};


/** Every session of the day ("YYYY-MM-DD"), in session order. Each `id` is the document id. */
export const getDayLogs = async (userId: string, day: string): Promise<WorkoutLog[]> => {
  if (!userId) throw new Error("User ID is required.");
  if (!day) throw new Error("Date is required to fetch a workout log.");
  return cachedFetch(`${logsCachePrefix(userId)}:day:${day}`, async () => {
    try {
      const logsCol = collection(db, getUserWorkoutLogsCollectionPath(userId));
      const snap = await getDocsFromServer(query(logsCol, where('date', '==', day)));
      return snap.docs
        .filter(docSnap => parseSessionId(docSnap.id)?.day === day)
        .map(docSnap => ({ ...normalizeLog(docSnap.data() as WorkoutLog), id: docSnap.id }))
        .sort((a, b) => compareSessionIds(a.id, b.id));
    } catch (error: any) {
      console.error(`[SERVICE] Error fetching the sessions of ${day}, user ${userId}:`, error);
      throw new Error(`Failed to fetch workout log. ${error.message}`);
    }
  });
};

/**
 * Stores a new second or later session of `day` under the next free number and
 * returns its id, or null when the day is full. A transaction: it reads every
 * session of the day, never writes over one, and fails with no connection, so
 * nothing is left pending. Its errors keep their Firestore code.
 */
export const createWorkoutSession = async (userId: string, day: string, payload: WorkoutLog): Promise<string | null> => {
  if (!userId) throw new Error("User ID is required.");
  const logRef = (id: string) => doc(db, getUserWorkoutLogsCollectionPath(userId), id);
  // The cache is dropped also after a failure: a lost reply can hide a stored session.
  return runTransaction(db, async transaction => {
    const snaps = await Promise.all(sessionIdsOfDay(day).map(sessionId => transaction.get(logRef(sessionId))));
    const stored = snaps.flatMap(snap => (snap.exists() ? [{ id: snap.id, exercises: (snap.data() as WorkoutLog).exercises }] : []));
    const claimed = claimSessionId(day, stored, payload.exercises.map(ex => ex.id));
    // A session that is already this one is left to the merge save that follows.
    if (claimed && !stored.some(s => s.id === claimed)) {
      transaction.set(logRef(claimed), buildWorkoutLogDoc(claimed, payload).doc);
    }
    return claimed;
  }).finally(() => invalidateCache(logsCachePrefix(userId)));
};

/**
 * Deletes a session's log and takes what it stamped off the performance entries of
 * `exerciseIds`, in ONE batch: a failure leaves both the log and the entries as they were.
 */
export const deleteWorkoutLog = async (userId: string, date: string, exerciseIds: string[]): Promise<void> => {
  if (!userId) throw new Error("User ID is required.");
  if (!date) throw new Error("Date is required to delete a workout log.");

  const logDocRef = doc(db, getUserWorkoutLogsCollectionPath(userId), date);
  try {
    const reverts = await planReverts(userId, exerciseIds, date);
    const batch = writeBatch(db);
    batch.delete(logDocRef);
    reverts.forEach(({ ref, payload }) => batch.set(ref, payload, { merge: true }));
    await batch.commit();
    invalidateCache(logsCachePrefix(userId));
  } catch (error: any) {
    console.error(`[SERVICE] Error deleting workout log for ${date}, user ${userId}:`, error);
    throw new Error(`Failed to delete workout log. ${error.message}`);
  }
};

export type MonthLogFlags = {
  logged: string[];  // days with no deload session, each once
  deload: string[];  // days with a deload session, each once
  sessions: string[]; // the day of every session
};

export const getMonthLogFlags = async (
  userId: string,
  month: Date
): Promise<MonthLogFlags> => {
  if (!userId) return { logged: [], deload: [], sessions: [] };

  const logsCollectionRef = collection(db, getUserWorkoutLogsCollectionPath(userId));
  const start = fmt(startOfMonth(month), 'yyyy-MM-dd');
  const end = fmt(endOfMonth(month), 'yyyy-MM-dd');

  return cachedFetch(`${logsCachePrefix(userId)}:month:${start}`, async () => {
    try {
      const q = query(
        logsCollectionRef,
        where('date', '>=', start),
        where('date', '<=', end),
        orderBy('date', 'asc')
      );
      const snap = await getDocsFromServer(q);
      return monthLogFlags(snap.docs.map(docSnap => docSnap.data() as WorkoutLog));
    } catch (e) {
      console.error('[SERVICE] getMonthLogFlags error:', e);
      throw e; // never cache a failure as "no logs"
    }
  });
};

/**
 * Counts deload days on/after `startDate` (e.g. the last 3 months).
 * Filters `isDeload` in code rather than in the query so it reuses the
 * date-only index already used by getMonthLogFlags (no new composite index).
 */
export const getDeloadCountSince = async (
  userId: string,
  startDate: Date
): Promise<number> => {
  if (!userId) return 0;

  const logsCollectionRef = collection(db, getUserWorkoutLogsCollectionPath(userId));
  const start = fmt(startDate, 'yyyy-MM-dd');

  return cachedFetch(`${logsCachePrefix(userId)}:deloadCount:${start}`, async () => {
    try {
      const q = query(
        logsCollectionRef,
        where('date', '>=', start),
        orderBy('date', 'asc')
      );
      const snap = await getDocsFromServer(q);

      let count = 0;
      snap.forEach(docSnap => {
        if ((docSnap.data() as WorkoutLog)?.isDeload === true) count++;
      });
      return count;
    } catch (e) {
      console.error('[SERVICE] getDeloadCountSince error:', e);
      throw e;
    }
  });
};

/**
 * Fetches full workout logs on/after `startDate` (e.g. the last ~8 weeks),
 * oldest first, for client-side trend analysis (see lib/progression.ts).
 * Reuses the date-only index already used by getMonthLogFlags /
 * getDeloadCountSince — no new composite index required.
 */
export const getLogsSince = async (
  userId: string,
  startDate: Date
): Promise<WorkoutLog[]> => {
  if (!userId) return [];

  const logsCollectionRef = collection(db, getUserWorkoutLogsCollectionPath(userId));
  const start = fmt(startDate, 'yyyy-MM-dd');

  return cachedFetch(`${logsCachePrefix(userId)}:since:${start}`, async () => {
    try {
      const q = query(
        logsCollectionRef,
        where('date', '>=', start),
        orderBy('date', 'asc')
      );
      const snap = await getDocsFromServer(q);
      return snap.docs.map(docSnap => docSnap.data() as WorkoutLog);
    } catch (e) {
      console.error('[SERVICE] getLogsSince error:', e);
      throw e;
    }
  });
};

export type PerformanceEntryInput = {
  exerciseId: string;
  sets: LoggedSet[];
};

type PersonalRecordValue = ExercisePerformanceEntry['personalRecord'];

// A session id is turned into its day first: `parseISO` cannot read "_2".
const logDateToMs = (logId: string) => Timestamp.fromDate(parseISO(sessionDay(logId))).toMillis();

/**
 * Scans ALL logs containing `exerciseId` (except `excludeLogId`) and returns the
 * best set across them as a PR, or null when nothing remains. Used when the log
 * that sourced the current PR is deleted or edited, so the PR can be recomputed
 * from the remaining history instead of just the most recent log.
 */
const recomputePRFromLogs = async (
  userId: string,
  exerciseId: string,
  excludeLogId: string,
  opts: { skipDeload?: boolean } = { skipDeload: true }
): Promise<PersonalRecordValue> => {
  const logsCol = collection(db, getUserWorkoutLogsCollectionPath(userId));
  const snap = await getDocsFromServer(query(logsCol, where("exerciseIds", "array-contains", exerciseId)));
  // The scan rule (planned exercises never count; no flag means performed) is shared with the MCP.
  return bestPRFromLogs(
    snap.docs.map(docSnap => ({ id: docSnap.id, data: docSnap.data() })),
    exerciseId,
    excludeLogId,
    opts,
    logDateToMs,
  );
};

/** The merge payload of a planned entry. `deleteField()` is added after sanitizing, so stripUndefinedDeep doesn't clone the sentinel. */
const entryPayload = ({ fields, clearPR }: PerformanceEntryPlan) =>
  clearPR
    ? { ...stripUndefinedDeep(fields), personalRecord: deleteField() }
    : stripUndefinedDeep(fields);

/** The PR an entry holds once `plan` is written. */
const plannedPR = (existing: ExercisePerformanceEntry | null, { fields, clearPR }: PerformanceEntryPlan): PersonalRecordValue =>
  clearPR ? null : (fields.personalRecord ?? existing?.personalRecord ?? null);

/** Plans the revert of every entry the log of `logDate` stamped; the others are left out. */
const planReverts = async (
  userId: string,
  exerciseIds: string[],
  logDate: string,
  opts: { keepIfNoOther?: boolean } = {}
) => {
  const planned = await Promise.all(
    Array.from(new Set(exerciseIds)).map(async (exerciseId) => {
      const ref = doc(db, getUserPerformanceEntriesCollectionPath(userId), exerciseId);
      const snap = await getDoc(ref);
      const existing = snap.exists() ? (snap.data() as ExercisePerformanceEntry) : null;
      if (!needsEntryRevert(existing, logDate, logDateToMs(logDate))) return [];

      const logsCol = collection(db, getUserWorkoutLogsCollectionPath(userId));
      const logsSnap = await getDocsFromServer(query(logsCol, where("exerciseIds", "array-contains", exerciseId)));
      const plan = planEntryRevert({
        existing,
        logs: logsSnap.docs.map(docSnap => ({ id: docSnap.id, data: docSnap.data() })),
        exerciseId,
        logDate,
        logDateToMs,
        ...opts,
      });
      return [{ exerciseId, ref, payload: entryPayload(plan), personalRecord: plannedPR(existing, plan) }];
    })
  );
  return planned.flat();
};

/**
 * Takes what the log of `logDate` stamped off the performance entries, for a saved
 * session that is now a deload: a deload never backs a last performance or a PR.
 * An entry with no other lifted session stays as stored (same rule as the MCP's
 * set_log_deload). Returns the PR of every entry it changed.
 */
export const revertPerformanceEntries = async (
  userId: string,
  exerciseIds: string[],
  logDate: string
): Promise<Map<string, PersonalRecordValue>> => {
  if (!userId) throw new Error("User ID is required.");
  try {
    const reverts = await planReverts(userId, exerciseIds, logDate, { keepIfNoOther: true });
    if (reverts.length > 0) {
      const batch = writeBatch(db);
      reverts.forEach(({ ref, payload }) => batch.set(ref, payload, { merge: true }));
      await batch.commit();
      reverts.forEach(({ exerciseId }) => invalidateCache(perfCacheKey(userId, exerciseId)));
    }
    return new Map(reverts.map(({ exerciseId, personalRecord }) => [exerciseId, personalRecord]));
  } catch (error: any) {
    console.error(`[SERVICE] revertPerformanceEntries failed for ${logDate}:`, error);
    throw new Error(`Failed to update performance entries. ${error.message}`);
  }
};

/**
 * Saves/updates performance snapshots for several exercises at once:
 * existing entries are read in parallel, then all writes go out in a single batch.
 * Returns the PR each entry holds afterwards, which can be LOWER than before.
 */
export const saveExercisePerformanceEntries = async (
  userId: string,
  entries: PerformanceEntryInput[],
  logDate: string
): Promise<Map<string, PersonalRecordValue>> => {
  if (!userId) throw new Error("User ID is required.");
  if (!logDate) throw new Error("Log date is required for PR tracking.");
  if (entries.length === 0) return new Map();

  const achievedAtMs = logDateToMs(logDate);
  // All sessions of the day, read once and only when an entry already holds this day.
  let dayLogs: Promise<Parameters<typeof liftedInLaterSession>[0]> | undefined;
  const readDayLogs = () =>
    (dayLogs ??= getDocsFromServer(
      query(collection(db, getUserWorkoutLogsCollectionPath(userId)), where('date', '==', sessionDay(logDate))),
    ).then(snap => snap.docs.map(docSnap => ({ id: docSnap.id, data: docSnap.data() }))));

  try {
    const prepared = await Promise.all(
      entries.map(async ({ exerciseId, sets }) => {
        if (!exerciseId) throw new Error("Exercise ID is required.");
        const ref = doc(db, getUserPerformanceEntriesCollectionPath(userId), exerciseId);
        const snap = await getDoc(ref);
        const existing = snap.exists() ? (snap.data() as ExercisePerformanceEntry) : null;

        // The decision is shared with the MCP workout tools. The other logs are
        // scanned only when the PR's source log is being edited and no longer backs it.
        const prFromOtherLogs = needsPRRescan(existing, sets, logDate)
          ? await recomputePRFromLogs(userId, exerciseId, logDate)
          : null;
        // A later session of the day keeps the last performance.
        const laterSessionLifted =
          existing?.lastPerformedDate === achievedAtMs &&
          liftedInLaterSession(await readDayLogs(), exerciseId, logDate);
        const plan = planPerformanceEntry({
          existing,
          sets,
          logDate,
          achievedAtMs,
          prFromOtherLogs,
          laterSessionLifted,
        });
        return { exerciseId, ref, payload: entryPayload(plan), personalRecord: plannedPR(existing, plan) };
      })
    );

    const batch = writeBatch(db);
    prepared.forEach(({ ref, payload }) => batch.set(ref, payload, { merge: true }));
    await batch.commit();
    entries.forEach(({ exerciseId }) => invalidateCache(perfCacheKey(userId, exerciseId)));
    return new Map(prepared.map(({ exerciseId, personalRecord }) => [exerciseId, personalRecord]));
  } catch (error: any) {
    console.error(`[SERVICE] saveExercisePerformanceEntries: Error saving performance entries:`, error);
    throw new Error(`Failed to save performance entries. ${error.message}`);
  }
};

export const saveExercisePerformanceEntry = async (
  userId: string,
  exerciseId: string,
  currentSessionSets: LoggedSet[],
  logDate: string
): Promise<void> => {
  await saveExercisePerformanceEntries(userId, [{ exerciseId, sets: currentSessionSets }], logDate);
};

export type PRRecheckResult = {
  /** The PR as it was stored before the audit. */
  previous: { reps: number; weight: number } | null;
  /** The PR after the audit — null when no log backs one any more. */
  next: { reps: number; weight: number } | null;
  /** True when the audit actually moved (or cleared) the stored PR. */
  changed: boolean;
};

/**
 * Manual PR audit for ONE exercise: rescans every log that contains it and
 * rewrites the stored PR to the best working set found, LOWERING or clearing it
 * when no log backs the current one any more.
 *
 * The automatic path can only ever raise a PR (`isBetterPR`), and it recomputes
 * on edit only for the log that sourced the PR — an exercise corrected back to
 * its pre-fill is provisional again and skipped on save entirely. So a mistyped
 * set can leave behind a PR nothing supports, with no way to undo it. This is
 * the way out, and it is deliberately user-triggered: it reads every log
 * containing the exercise, which is far too expensive to run on its own.
 *
 * Deload logs are skipped, matching the write path — a PR is never recorded from
 * a deload session, so the audit must not introduce one either. Exercises saved
 * as a plan (`performed === false`) are skipped too: their sets are a copy of the
 * last session, not something that was lifted that day. Logs written before that
 * flag existed have no `performed` key and still count, so the audit can never
 * erase a legitimate historical PR.
 */
export const recheckPersonalRecord = async (
  userId: string,
  exerciseId: string
): Promise<PRRecheckResult> => {
  if (!userId) throw new Error("User ID is required.");
  if (!exerciseId) throw new Error("Exercise ID is required.");

  const ref = doc(db, getUserPerformanceEntriesCollectionPath(userId), exerciseId);
  try {
    const [snap, recomputed] = await Promise.all([
      getDoc(ref),
      recomputePRFromLogs(userId, exerciseId, '', { skipDeload: true }),
    ]);
    const existing = snap.exists() ? (snap.data() as ExercisePerformanceEntry) : null;
    const previous = existing?.personalRecord ?? null;

    // What the user sees as a change is the PR itself; `logId` is rewritten
    // alongside it so the entry stays traceable to the log that backs it.
    const changed =
      (previous?.reps ?? null) !== (recomputed?.reps ?? null) ||
      (previous?.weight ?? null) !== (recomputed?.weight ?? null);
    const needsWrite = changed || (previous?.logId ?? null) !== (recomputed?.logId ?? null);

    if (needsWrite) {
      if (recomputed) {
        await setDoc(ref, { personalRecord: recomputed }, { merge: true });
      } else if (snap.exists()) {
        // deleteField() is written directly (no sanitizing) so the sentinel survives.
        await setDoc(ref, { personalRecord: deleteField() }, { merge: true });
      }
      invalidateCache(perfCacheKey(userId, exerciseId));
    }

    return {
      previous: previous ? { reps: previous.reps, weight: previous.weight } : null,
      next: recomputed ? { reps: recomputed.reps, weight: recomputed.weight } : null,
      changed,
    };
  } catch (error: any) {
    console.error(`[SERVICE] recheckPersonalRecord failed for exercise ${exerciseId}:`, error);
    throw new Error(`Failed to recheck the personal record. ${error.message}`);
  }
};


export const getLastLoggedPerformance = async (userId: string, exerciseId: string): Promise<ExercisePerformanceEntry | null> => {
  if (!userId) {
    throw new Error("User ID is required.");
  }
  if (!exerciseId) {
    throw new Error("Exercise ID is required.");
  }
  const performanceEntryDocRef = doc(db, getUserPerformanceEntriesCollectionPath(userId), exerciseId);
  try {
    const docSnap = await getDoc(performanceEntryDocRef);
    if (docSnap.exists()) {
      return docSnap.data() as ExercisePerformanceEntry;
    }
    return null;
  } catch (error: any) {
    console.error(`[SERVICE] Error getLastLoggedPerformance for exerciseId=${exerciseId}:`, error);
    throw error; // a failure must never read as "no PR, never performed"
  }
};

/**
 * "How much did I add last time?" — the newest positive jump in this exercise's
 * working weight (heaviest set, the same definition the warm-up panel uses)
 * across the recent logs already fetched for the pre-fill, so it costs no extra
 * reads. Deload logs are skipped: their loads are artificially reduced, so the
 * step back up afterwards is not a real progression. Null when the recent
 * sessions contain no increase — the caller then falls back to a default step.
 */
const workingWeightForExercise = (log: WorkoutLog | undefined, exerciseId: string): number => {
  const ex = log?.exercises?.find(e => e.exerciseId === exerciseId);
  if (!ex?.sets?.length) return 0;
  return ex.sets.reduce((max, s) => Math.max(max, s.weight ?? 0), 0);
};

const computeLastWeightStep = (
  logs: WorkoutLog[], // newest first
  exerciseId: string
): number | null => {
  const weights = logs
    .filter(log => log?.isDeload !== true)
    .map(log => workingWeightForExercise(log, exerciseId))
    .filter(w => w > 0);

  for (let i = 0; i + 1 < weights.length; i++) {
    const diff = weights[i] - weights[i + 1];
    if (diff > 0) return Number(diff.toFixed(1));
  }
  return null;
};

/**
 * The sessions a repeat streak may count, newest first. Deload logs are skipped
 * (their loads are artificially reduced) and so are planned exercises: they
 * persist a copy of the last session's sets, which would read as a repetition.
 * `undefined` means the log predates the flag and counts as performed.
 */
const performedSessionsForExercise = (
  logs: WorkoutLog[], // newest first
  exerciseId: string
): PerformedSession[] =>
  logs.flatMap(log => {
    if (log?.isDeload === true) return [];
    const ex = log?.exercises?.find(e => e.exerciseId === exerciseId);
    if (!ex || ex.performed === false) return [];
    return [{ date: log.date, sets: ex.sets ?? [] }];
  });

/**
 * The PR of an exercise plus the sets to pre-fill it with in the session
 * `beforeLogId`: those of the newest non-deload log of an EARLIER session that
 * holds at least one set of it, so back-filling never copies a later session.
 */
export const getLastNonDeloadPerformance = async (
  userId: string,
  exerciseId: string,
  beforeLogId: string
): Promise<ExercisePerformanceEntry | null> => {
    if (!userId || !exerciseId) return null;

    return cachedFetch(`${perfCacheKey(userId, exerciseId)}:${beforeLogId}`, async () => {
        const logsColRef = collection(db, getUserWorkoutLogsCollectionPath(userId));
        const q = query(
            logsColRef,
            where("exerciseIds", "array-contains", exerciseId),
            where("date", "<=", sessionDay(beforeLogId)),
            orderBy("date", "desc"),
            // Fetch a few recent logs to find a non-deload one. The query also returns
            // the open and later sessions of the day: the extra room is for them.
            limit(PREFILL_LOGS + MAX_SESSION_SEQ)
        );

        // The overall performance entry (definitive PR) and the recent-logs
        // query (last non-deload sets for pre-filling) are independent reads —
        // issue them together instead of back to back.
        const [overallPerformanceEntry, logsSnap] = await Promise.all([
            getLastLoggedPerformance(userId, exerciseId),
            getDocsFromServer(q),
        ]);
        const recentLogs = sessionsBefore(
            logsSnap.docs.map(doc => ({ ...(doc.data() as WorkoutLog), id: doc.id })),
            beforeLogId,
        ).slice(0, PREFILL_LOGS);

        let lastSets: PerformanceSet[] = [];
        let lastDate: number | null = null;

        // A log saved with only blank sets holds `sets: []`: skip it, or it hides the session before it.
        for (const log of recentLogs) {
            if (log.isDeload === true) continue;
            const sets = log.exercises?.find(e => e.exerciseId === exerciseId)?.sets ?? [];
            if (sets.length === 0) continue;
            lastSets = sets;
            lastDate = logDateToMs(log.date);
            break;
        }

        const entryDate = overallPerformanceEntry?.lastPerformedDate ?? null;
        if (lastSets.length === 0 && entryDate !== null && entryDate < logDateToMs(beforeLogId)) {
            // Fallback to the overall last performance if no specific non-deload log is found
            lastSets = overallPerformanceEntry?.lastPerformedSets ?? [];
            lastDate = entryDate;
        }

        // If neither source gives us anything, return null
        if (!overallPerformanceEntry && lastSets.length === 0) {
            return null;
        }

        // Combine the definitive PR with the last non-deload sets
        return {
            personalRecord: overallPerformanceEntry?.personalRecord || null,
            lastPerformedSets: lastSets,
            lastPerformedDate: lastDate,
            lastWeightStepKg: computeLastWeightStep(recentLogs, exerciseId),
            recentSessions: performedSessionsForExercise(recentLogs, exerciseId),
        };
    });
};
