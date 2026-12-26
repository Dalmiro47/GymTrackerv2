

"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { WorkoutLog, LoggedExercise, LoggedSet, Routine, Exercise, ExercisePerformanceEntry, PersonalRecord, SetStructure, WarmupConfig } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import {
  getWorkoutLog as fetchLogService,
  getDayLogs,
  createWorkoutSession,
  saveWorkoutLog as saveLogService,
  deleteWorkoutLog as deleteLogService,
  getMonthLogFlags,
  getLastNonDeloadPerformance,
  getLastLoggedPerformance,
  saveExercisePerformanceEntries,
  revertPerformanceEntries,
  recheckPersonalRecord,
} from '@/services/trainingLogService';
import { getExercises as fetchAllUserExercises } from '@/services/exerciseService';
import { getRoutines as fetchUserRoutines } from '@/services/routineService';
import { format, parseISO, startOfMonth } from 'date-fns';
import { useToast } from './use-toast';
import { inferWarmupTemplate, roundToGymHalf } from '@/lib/utils';
import { isBetterPR, formatPR, pickBestSet } from '@/lib/pr';
import { countRepeatStreak } from '@/lib/repGoal';
import { setUnsavedChanges } from '@/lib/unsavedChanges';
import { isUnstoredLaterSession, nextSessionId, pickSession, sessionDay, type SessionRoutine } from '@/lib/sessionId';
import { friendlyErrorMessage } from '@/lib/errorMessages';
// Module-level `t`: these toasts fire from async handlers, and the hook must not
// re-create its callbacks (and refetch) on a language switch.
import { t } from '@/i18n';
import { displayExerciseName } from '@/lib/exerciseDisplay';


const DEFAULT_DELOAD_PARAMS = {
    volumeMultiplier: 0.5,
    intensityMultiplier: 0.9,
};

// Fewer sets (the heaviest ones stay) at a lighter weight.
const deloadSets = (sets: LoggedSet[]): LoggedSet[] => {
  if (!sets || sets.length === 0) return sets;
  const { volumeMultiplier, intensityMultiplier } = DEFAULT_DELOAD_PARAMS;

  const keepCount = Math.max(1, Math.ceil(sets.length * volumeMultiplier));

  const ranked = sets
    .map((s, i) => ({ i, w: Number.isFinite(Number(s.weight)) ? Number(s.weight) : 0 }))
    .sort((a, b) => b.w - a.w)
    .slice(0, keepCount)
    .map(x => x.i);

  const selectedIndexSet = new Set(ranked);
  return sets
    .filter((_, i) => selectedIndexSet.has(i))
    .map(set => ({
      ...set,
      weight: set.weight != null
        ? roundToGymHalf(Number(set.weight) * intensityMultiplier)
        : set.weight,
    }));
};

// With no connection a Firestore write neither resolves nor rejects: it waits in
// memory until the signal returns. `runWrite` stops waiting after a while so the
// page never hangs, and hands the write back as `late`. Writes run one after the
// other (module level: also across a remount), so a second Save can't overtake the
// first one when both go out at reconnection.
let lastWrite: Promise<unknown> = Promise.resolve();
// Writes not confirmed yet: while there is one, a new session is not started.
let unfinishedWrites = 0;

const runWrite = async <T,>(write: () => Promise<T>): Promise<{ done: true; result: T } | { done: false; late: Promise<T> }> => {
  const op = lastWrite.then(write);
  unfinishedWrites++;
  lastWrite = op.catch(() => undefined).finally(() => { unfinishedWrites--; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ done: false; late: Promise<T> }>(resolve => {
    timer = setTimeout(() => resolve({ done: false, late: op }), navigator.onLine ? 10_000 : 1_500);
  });
  try {
    return await Promise.race([op.then(result => ({ done: true as const, result })), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const normalizeForPR = (sets: LoggedSet[]) =>
  sets
    .filter(s =>
      s.reps != null && s.weight != null &&
      Number.isFinite(Number(s.reps)) && Number.isFinite(Number(s.weight))
    )
    .map(s => ({ reps: Number(s.reps), weight: Number(s.weight) }));

// The subset of a log that is compared for "unsaved changes" (see isDirty).
// An exercise is "provisional" (planned, not yet done) while its sets are still
// exactly what was pre-filled from the last session. Any reps/weight edit, added
// or removed set flips it — mere focus does not. Mirrors the `persistedShape`
// dirty check, but per exercise.
const setsShape = (sets: Array<{ reps: number | null; weight: number | null }>) =>
  JSON.stringify(sets.map(s => [s.reps ?? null, s.weight ?? null]));

const withDerivedProvisional = (ex: LoggedExercise): LoggedExercise => {
  if (!ex.prefill) return { ...ex, isProvisional: false, sets: ex.sets.map(s => ({ ...s, isProvisional: false })) };
  const untouched = setsShape(ex.sets) === setsShape(ex.prefill.sets);
  return {
    ...ex,
    isProvisional: untouched,
    sets: ex.sets.map((s, i) => {
      const p = ex.prefill!.sets[i];
      const sameSet = untouched || (!!p && (s.reps ?? null) === (p.reps ?? null) && (s.weight ?? null) === (p.weight ?? null));
      return { ...s, isProvisional: sameSet };
    }),
  };
};

const makePrefill = (performanceEntry: { lastPerformedSets?: Array<{ reps: number | null; weight: number | null }>; lastPerformedDate?: number | null } | null | undefined, sets: LoggedSet[]) => ({
  sets: sets.map(s => ({ reps: s.reps ?? null, weight: s.weight ?? null })),
  lastPerformedDate: performanceEntry?.lastPerformedSets?.length ? (performanceEntry.lastPerformedDate ?? null) : null,
});

const persistedShape = (log: WorkoutLog) => ({
  notes: log.notes ?? '',
  routineId: log.routineId ?? null,
  routineName: log.routineName ?? null,
  exercises: log.exercises.map(ex => ({
    id: ex.id,
    exerciseId: ex.exerciseId,
    setStructureOverride: ex.setStructureOverride ?? null,
    warmupConfig: ex.warmupConfig ?? null,
    notes: ex.notes ?? '',
    sets: ex.sets.map(s => ({ reps: s.reps ?? null, weight: s.weight ?? null })),
    // Saved as `performed`, and "same as last time" flips it without touching a set.
    planned: !!ex.prefill && setsShape(ex.sets) === setsShape(ex.prefill.sets),
  })),
});

const makeEmptyLog = (id: string): WorkoutLog => ({
  id, date: sessionDay(id), exercises: [], exerciseIds: [], notes: '',
  routineId: undefined, routineName: undefined,
});


export const useTrainingLog = (initialDate: Date, initialSessionId: string | null = null) => {
  const { user, isLoading: authIsLoading } = useAuth();
  const { toast } = useToast();

  const [selectedDate, setSelectedDate] = useState<Date>(initialDate);
  const [isLoadingLog, setIsLoadingLog] = useState(true);
  // The day could not be read. It must never pass for an empty day: saving that
  // would overwrite (or delete) the stored log.
  const [loadFailed, setLoadFailed] = useState(false);
  const [isSavingLog, setIsSavingLog] = useState(false);
  const [isDeletingLog, setIsDeletingLog] = useState(false);

  const [availableRoutines, setAvailableRoutines] = useState<Routine[]>([]);
  const [isLoadingRoutines, setIsLoadingRoutines] = useState(true);

  const [availableExercises, setAvailableExercises] = useState<Exercise[]>([]);
  const [isLoadingExercises, setIsLoadingExercises] = useState(true);

  const [loggedDayStrings, setLoggedDayStrings] = useState<string[]>([]);
  const [deloadDayStrings, setDeloadDayStrings] = useState<string[]>([]);
  const [isLoadingLoggedDayStrings, setIsLoadingLoggedDayStrings] = useState(true);

  const [isDeload, setIsDeload] = useState(false);
  // True when the loaded baseline already contains deload-transformed sets
  // (saved with `deloadApplied`). Display must not transform it again.
  const [deloadApplied, setDeloadApplied] = useState(false);
  const [originalLogState, setOriginalLogState] = useState<WorkoutLog | null>(null);
  // Last state known to match Firestore. `isDirty` = baseline differs from it.
  const [savedSnapshot, setSavedSnapshot] = useState<WorkoutLog | null>(null);
  const [displayedMonth, setDisplayedMonth] = React.useState<Date>(
    startOfMonth(selectedDate ?? new Date())
  );
  
  const formattedDateId = format(selectedDate, 'yyyy-MM-dd');

  // The stored sessions of the loaded day. The session on screen is the baseline's
  // `id`: load, pre-fill, save, delete and the performance entries all use it.
  const [storedSessionIds, setStoredSessionIds] = useState<string[]>([]);
  // The stored routine of each, by session id: it names the session's button.
  const [storedRoutines, setStoredRoutines] = useState<Record<string, SessionRoutine>>({});
  // The session to open at the next load of its day; any other day opens its last one.
  const sessionRef = useRef<string | null>(initialSessionId);

  // Bumped by every day load. An async handler keeps the number it started with and
  // drops its result when it changed: the page shows another day by then.
  const loadSeqRef = useRef(0);
  // What is on screen now, for a write that finishes after its handler returned.
  const onScreenRef = useRef({ baseline: originalLogState, isDeload });
  onScreenRef.current = { baseline: originalLogState, isDeload };
  
  React.useEffect(() => {
    if (!user?.id) {
      setLoggedDayStrings([]);
      setDeloadDayStrings([]);
      setIsLoadingLoggedDayStrings(false);
      return;
    }
    setIsLoadingLoggedDayStrings(true);
    let alive = true;
  
    (async () => {
      try {
        const { logged, deload } = await getMonthLogFlags(user.id, displayedMonth);
        if (!alive) return;
        setLoggedDayStrings(logged);
        setDeloadDayStrings(deload);
      } catch (e) {
        console.error('[useTrainingLog] Failed to fetch month flags:', e);
        if (alive) {
          setLoggedDayStrings([]);
          setDeloadDayStrings([]);
        }
      } finally {
        if (alive) setIsLoadingLoggedDayStrings(false);
      }
    })();
  
    return () => { alive = false; };
  }, [user?.id, displayedMonth]);

  const fetchExercisePerformanceData = useCallback(async (exerciseId: string, dateId: string): Promise<ExercisePerformanceEntry | null> => {
    if (!user?.id || !exerciseId) return null;
    return await getLastNonDeloadPerformance(user.id, exerciseId, dateId);
  }, [user?.id]);

  // For adding exercises: a failed read costs the pre-fill, never the exercise.
  const fetchPrefillData = async (exerciseIds: string[], dateId: string) => {
    let failure: unknown = null;
    const entries = await Promise.all(exerciseIds.map(async (id) => {
      try {
        return [id, await fetchExercisePerformanceData(id, dateId)] as const;
      } catch (error) {
        failure = error;
        return [id, null] as const;
      }
    }));
    if (failure) {
      console.error('[useTrainingLog] pre-fill read failed:', failure);
      toast({ title: t('common.loadErrorTitle'), description: t('log.toast.prefillError'), variant: "destructive" });
    }
    return new Map(entries);
  };

  const refreshMonthFlags = useCallback(async () => {
    if (!user?.id) return;
    try {
      const { logged, deload } = await getMonthLogFlags(user.id, displayedMonth);
      setLoggedDayStrings(logged);
      setDeloadDayStrings(deload);
    } catch (e) {
      // Calendar underlines are cosmetic; never turn a successful save into an error.
      console.error('[useTrainingLog] refreshMonthFlags failed:', e);
    }
  }, [user?.id, displayedMonth]);

  const getWarmupConfig = (exercise: Exercise): WarmupConfig => {
    if (exercise.warmup) {
      return exercise.warmup;
    }
    const { template, isWeightedBodyweight } = inferWarmupTemplate(exercise.name);
    return { template, isWeightedBodyweight };
  };

  const loadLogForDate = useCallback(async (dateToLoad: Date) => {
    const dateId = format(dateToLoad, 'yyyy-MM-dd');
    const seq = ++loadSeqRef.current;
    if (sessionRef.current && sessionDay(sessionRef.current) !== dateId) sessionRef.current = null;
    if (!user?.id) {
        setLoadFailed(false);
        setStoredSessionIds([]);
        setOriginalLogState(makeEmptyLog(dateId));
        setIsLoadingLog(false);
        return;
    }

    setIsLoadingLog(true);
    try {
        const dayLogs = await getDayLogs(user.id, dateId);
        const dayIds = dayLogs.map(dayLog => dayLog.id);
        const openId = pickSession(dayIds, sessionRef.current);
        const fetchedLog = dayLogs.find(dayLog => dayLog.id === openId);

        if (fetchedLog) {
            const finalExercisesForCurrentLog = await Promise.all(
                fetchedLog.exercises.map(async (exFromStoredLog) => {
                    // `performanceEntry` (PR, and the sessions before this day)
                    // knows nothing of this day's log. The stored
                    // performanceEntries doc is the one only performed exercises
                    // update, so it alone can tell "done today" from "planned".
                    const [performanceEntry, storedEntry] = await Promise.all([
                      fetchExercisePerformanceData(exFromStoredLog.exerciseId, fetchedLog.id),
                      getLastLoggedPerformance(user.id!, exFromStoredLog.exerciseId),
                    ]);
                    const fullDef = availableExercises.find(e => e.id === exFromStoredLog.exerciseId);
                    
                    const setsWithIds = exFromStoredLog.sets.map((s, idx) => ({
                      ...s,
                      id: s.id || `set-${dateId}-${exFromStoredLog.exerciseId}-${idx}-${Date.now()}`,
                    }));
                    
                    const currentPR = performanceEntry?.personalRecord
                      ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
                      : null;

                    // `prefill` is UI-only and not stored, so a planned exercise is
                    // told apart from a performed one by the persisted `performed`
                    // flag. Logs written before the flag existed fall back to the
                    // performanceEntries doc: saving stamps its `lastPerformedDate`
                    // with the log's date for performed exercises only, so an entry
                    // older than this day (or none) means it was saved as a plan.
                    // A planned exercise gets its prefill rebuilt from the stored
                    // sets so it stays provisional: overload cues and the Coach's
                    // PLANNED status survive leaving and re-entering the page.
                    const performedOnOrAfterDay = exFromStoredLog.performed !== undefined
                      ? exFromStoredLog.performed
                      : (storedEntry?.lastPerformedDate ?? -1) >= parseISO(dateId).getTime();
                    const restored: LoggedExercise = {
                        ...exFromStoredLog,
                        name: fullDef?.name ?? exFromStoredLog.name,
                        muscleGroup: fullDef?.muscleGroup ?? exFromStoredLog.muscleGroup,
                        exerciseSetup: fullDef?.exerciseSetup ?? exFromStoredLog.exerciseSetup ?? '',
                        progressiveOverload: fullDef?.progressiveOverload ?? exFromStoredLog.progressiveOverload ?? '',
                        warmupConfig: exFromStoredLog.warmupConfig
                          ?? (fullDef ? getWarmupConfig(fullDef) : undefined),
                        sets: setsWithIds,
                        personalRecordDisplay: formatPR(currentPR),
                        currentPR: currentPR,
                        progressionStepKg: performanceEntry?.lastWeightStepKg ?? null,
                        repeatStreak: countRepeatStreak(performanceEntry?.recentSessions),
                    };
                    return performedOnOrAfterDay
                      ? restored
                      : withDerivedProvisional({ ...restored, prefill: makePrefill(storedEntry, setsWithIds) });
                })
            );

            const log = {
                id: fetchedLog.id,
                date: fetchedLog.date,
                exercises: finalExercisesForCurrentLog,
                exerciseIds: finalExercisesForCurrentLog.map(e => e.exerciseId),
                notes: fetchedLog.notes || '',
                routineId: fetchedLog.routineId,
                routineName: fetchedLog.routineName,
                isDeload: fetchedLog.isDeload ?? false,
                deloadApplied: fetchedLog.deloadApplied ?? false,
                deloadParams: fetchedLog.deloadParams,
            };
            if (seq !== loadSeqRef.current) return;
            sessionRef.current = log.id;
            setStoredSessionIds(dayIds);
            setStoredRoutines(Object.fromEntries(dayLogs.map(({ id, routineId, routineName }) => [id, { routineId, routineName }])));
            setLoadFailed(false);
            setOriginalLogState(log);
            setSavedSnapshot(log);
            setIsDeload(log.isDeload ?? false);
            setDeloadApplied(log.deloadApplied ?? false);

        } else {
            if (seq !== loadSeqRef.current) return;
            const empty = makeEmptyLog(dateId);
            sessionRef.current = dateId;
            setStoredSessionIds([]);
            setLoadFailed(false);
            setOriginalLogState(empty);
            setSavedSnapshot(empty);
            setIsDeload(false);
            setDeloadApplied(false);
        }

    } catch (error: any) {
        console.error('[useTrainingLog] loadLogForDate failed:', error);
        if (seq !== loadSeqRef.current) return;
        toast({ title: t('common.loadErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.loadDay')), variant: "destructive" });
        setLoadFailed(true);
        setStoredSessionIds([]);
        setOriginalLogState(null);
        setSavedSnapshot(null);
        setIsDeload(false);
        setDeloadApplied(false);
    } finally {
        // A newer load is still running: the spinner is its to stop.
        if (seq === loadSeqRef.current) setIsLoadingLog(false);
    }
  }, [user?.id, toast, fetchExercisePerformanceData, availableExercises]);

  useEffect(() => {
    if (user?.id) {
      setIsLoadingRoutines(true);
      fetchUserRoutines(user.id)
        .then(setAvailableRoutines)
        .catch(error => { console.error('[useTrainingLog] routines load failed:', error); toast({ title: t('common.loadErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.loadRoutines')), variant: "destructive" }); })
        .finally(() => setIsLoadingRoutines(false));

      setIsLoadingExercises(true);
      fetchAllUserExercises(user.id)
        .then(setAvailableExercises)
        .catch(error => { console.error('[useTrainingLog] exercises load failed:', error); toast({ title: t('common.loadErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.loadExercises')), variant: "destructive" }); })
        .finally(() => setIsLoadingExercises(false));
      
    } else {
      setAvailableRoutines([]);
      setAvailableExercises([]);
      setLoggedDayStrings([]);
      setIsLoadingRoutines(false);
      setIsLoadingExercises(false);
      setIsLoadingLoggedDayStrings(false);
    }
  }, [user?.id, toast]); 

  React.useEffect(() => {
    if (!selectedDate) return;
    setDisplayedMonth(prev => {
      if (
        prev.getMonth() === selectedDate.getMonth() &&
        prev.getFullYear() === selectedDate.getFullYear()
      ) {
        return prev; // no change
      }
      return startOfMonth(selectedDate);
    });
  }, [selectedDate]);

  useEffect(() => {
    if (authIsLoading || isLoadingExercises) {
      setIsLoadingLog(true);
      return;
    }
    loadLogForDate(selectedDate);
  }, [selectedDate, authIsLoading, isLoadingExercises, loadLogForDate]);

  /** Shows another stored session of the day. The caller has confirmed any discard. */
  const selectSession = (sessionId: string) => {
    if (sessionId === originalLogState?.id) return;
    sessionRef.current = sessionId;
    loadLogForDate(selectedDate);
  };

  /** An empty session after the last one. Nothing is stored until Save. */
  const startNewSession = () => {
    const sessionId = nextSessionId(formattedDateId, storedSessionIds);
    if (!sessionId) return;
    loadSeqRef.current++;
    sessionRef.current = sessionId;
    const empty = makeEmptyLog(sessionId);
    setOriginalLogState(empty);
    setSavedSnapshot(empty);
    setIsDeload(false);
    setDeloadApplied(false);
  };

  // A session was removed: show the last one left, or the empty day.
  const showDayAfterRemoval = async (removedId: string) => {
    const day = sessionDay(removedId);
    const remaining = storedSessionIds.filter(id => id !== removedId);
    setStoredSessionIds(remaining);
    if (remaining.length > 0) {
      sessionRef.current = null;
      await loadLogForDate(parseISO(day));
      return;
    }
    sessionRef.current = day;
    const empty = makeEmptyLog(day);
    setOriginalLogState(empty);
    setSavedSnapshot(empty);
    setIsDeload(false);
    setDeloadApplied(false);
  };

  // Dirty = baseline differs from what Firestore has (deload toggle included).
  // Only data that actually gets persisted is compared: UI-only markers such as
  // `isProvisional` (flipped just by focusing an input) and the derived PR
  // display fields must not make the log look changed.
  const isDirty = useMemo(() => {
    if (!originalLogState || !savedSnapshot) return false;
    if (isDeload !== (savedSnapshot.isDeload ?? false)) return true;
    return JSON.stringify(persistedShape(originalLogState)) !== JSON.stringify(persistedShape(savedSnapshot));
  }, [originalLogState, savedSnapshot, isDeload]);

  useEffect(() => {
    setUnsavedChanges(isDirty);
    return () => setUnsavedChanges(false);
  }, [isDirty]);

  // Composite row ids of exercises saved AS PERFORMED for this day. The card
  // suppresses in-session overload cues for these: once the exercise is saved
  // as done, "go up to Xkg" belongs to the NEXT session, not this one.
  // Two conditions, both needed:
  //  - sets match `savedSnapshot` (an edited-but-unsaved exercise still needs
  //    the cue), and
  //  - sets differ from `prefill` — saving writes the WHOLE day doc, so an
  //    untouched planned exercise is "in Firestore" too, but it hasn't been
  //    performed and must keep its cue (saving one exercise used to blank all).
  //    Read from `prefill` directly: `isProvisional` is stripped on save.
  const savedExerciseIds = useMemo(() => {
    const ids = new Set<string>();
    if (!originalLogState || !savedSnapshot) return ids;
    const savedById = new Map(savedSnapshot.exercises.map(ex => [ex.id, ex]));
    for (const ex of originalLogState.exercises) {
      const saved = savedById.get(ex.id);
      if (!saved || setsShape(ex.sets) !== setsShape(saved.sets)) continue;
      const stillPlanned = !!ex.prefill && setsShape(ex.sets) === setsShape(ex.prefill.sets);
      if (!stillPlanned) ids.add(ex.id);
    }
    return ids;
  }, [originalLogState, savedSnapshot]);

  const applyDeloadTransform = useCallback((log: WorkoutLog | null): WorkoutLog | null => {
    if (!log) return null;
    return { ...log, exercises: log.exercises.map(ex => ({ ...ex, sets: deloadSets(ex.sets) })) };
  }, []);

  // The displayed log is *derived* from the baseline, never stored — so deload
  // (transformed) values can't be fed back into the baseline and compound.
  const currentLog = useMemo(() => {
    if (!originalLogState) return null;
    // An applied deload is already reduced in the baseline — show it as stored.
    return isDeload && !deloadApplied ? applyDeloadTransform(originalLogState) : originalLogState;
  }, [originalLogState, isDeload, deloadApplied, applyDeloadTransform]);

  // Stable callback: mutations go through the functional updater so they never
  // read a stale baseline; the displayed log re-derives in the same render.
  const mutateBaseline = useCallback((
    produceNextFromBaseline: (baseline: WorkoutLog | null) => WorkoutLog | null
  ) => {
    setOriginalLogState(prev => {
      const next = produceNextFromBaseline(prev);
      return next ?? prev;
    });
  }, []);



  // The baseline of an applied deload holds reduced sets, so an exercise that joins
  // it is reduced too: `currentLog` won't, and the cards are read-only in a deload.
  const joinsReduced = isDeload && deloadApplied;

  /** Deload on/off. Off is refused once the app stored the reduced sets: the original ones are gone. */
  const toggleDeload = () => {
    if (isDeload && deloadApplied && originalLogState?.deloadParams) {
      toast({
        title: t('log.toast.deloadLockedTitle'),
        description: storedSessionIds.length > 1 ? t('log.toast.deloadLockedSessionDesc') : t('log.toast.deloadLockedDesc'),
      });
      return;
    }
    setIsDeload(!isDeload);
  };

  const handleSelectRoutine = async (routineId: string) => {
    if (!user?.id || loadFailed) return;
    const seq = loadSeqRef.current;
    const logId = originalLogState?.id ?? formattedDateId;

    if (routineId === "none") {
      const clearedLog = makeEmptyLog(logId);
      setOriginalLogState(clearedLog);
      setIsDeload(false);
      setDeloadApplied(false);
      return;
    }

    const selectedRoutine = availableRoutines.find(r => r.id === routineId);
    if (!selectedRoutine) return;

    const currentNotes = currentLog?.notes || '';

    const perfById = await fetchPrefillData(selectedRoutine.exercises.map(ex => ex.id), logId);
    if (seq !== loadSeqRef.current) return;

    const exercisesFromRoutine: LoggedExercise[] = selectedRoutine.exercises.map((routineEx, index) => {
            const fullExerciseDef = availableExercises.find(ex => ex.id === routineEx.id);
            const performanceEntry = perfById.get(routineEx.id) ?? null;
            let initialSets: LoggedSet[];
            if (performanceEntry?.lastPerformedSets && performanceEntry.lastPerformedSets.length > 0) {
                initialSets = performanceEntry.lastPerformedSets.map((s, i) => ({
                    ...s, 
                    id: `set-${logId}-${routineEx.id}-${i}-${Date.now()}`,
                    isProvisional: true, 
                }));
            } else { 
                initialSets = [{ id: `set-${logId}-${routineEx.id}-0-${Date.now()}`, reps: null, weight: null, isProvisional: true }];
            }

            const currentPR = performanceEntry?.personalRecord
              ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
              : null;

            return {
                id: `${routineEx.id}-${logId}-${index}-${Date.now()}`, 
                exerciseId: routineEx.id,
                name: fullExerciseDef?.name ?? routineEx.name,
                muscleGroup: fullExerciseDef?.muscleGroup ?? routineEx.muscleGroup,
                exerciseSetup: fullExerciseDef?.exerciseSetup ?? '',
                progressiveOverload: fullExerciseDef?.progressiveOverload ?? '',
                sets: initialSets,
                notes: '',
                personalRecordDisplay: formatPR(currentPR),
                currentPR: currentPR,
                isProvisional: true, 
                prefill: makePrefill(performanceEntry, initialSets),
                progressionStepKg: performanceEntry?.lastWeightStepKg ?? null,
                repeatStreak: countRepeatStreak(performanceEntry?.recentSessions),
                warmupConfig: fullExerciseDef ? getWarmupConfig(fullExerciseDef) : undefined,
                setStructure: routineEx.setStructure ?? 'normal',
                setStructureOverride: null,
            };
    });
    const newLog = { 
        id: logId,
        date: sessionDay(logId),
        routineId: selectedRoutine.id, 
        routineName: selectedRoutine.name, 
        exercises: exercisesFromRoutine, 
        exerciseIds: exercisesFromRoutine.map(e => e.exerciseId), 
        notes: currentNotes
    };
    setOriginalLogState(newLog);
    // The fresh log has untransformed sets; a stale `deloadApplied` would make
    // `currentLog` skip the deload transform while the Deload alert still shows.
    setDeloadApplied(false);
  };

  const addExerciseToLog = async (exercise: Exercise, index?: number) => {
    if (!user?.id || loadFailed) return;
    const seq = loadSeqRef.current;

    // One exercise per session, same rule as routines. The picker already marks logged
    // exercises as "Added"; this guards the other entry points.
    if (originalLogState?.exercises.some(ex => ex.exerciseId === exercise.id)) {
      toast({
        title: t('log.toast.alreadyLoggedTitle'),
        description: t('log.toast.alreadyLoggedDesc', { name: displayExerciseName(exercise) }),
      });
      return;
    }

    const logId = originalLogState?.id ?? formattedDateId;

    const performanceEntry = (await fetchPrefillData([exercise.id], logId)).get(exercise.id) ?? null;
    if (seq !== loadSeqRef.current) return;

    let initialSets: LoggedSet[];
    if (performanceEntry?.lastPerformedSets && performanceEntry.lastPerformedSets.length > 0) {
        initialSets = performanceEntry.lastPerformedSets.map((s, i) => ({
            ...s, 
            id: `set-${logId}-${exercise.id}-${i}-${Date.now()}`,
            isProvisional: true, 
        }));
    } else {
        initialSets = [{ id: `set-${logId}-${exercise.id}-0-${Date.now()}`, reps: null, weight: null, isProvisional: true }];
    }
    if (joinsReduced) initialSets = deloadSets(initialSets);

    const currentPR = performanceEntry?.personalRecord
      ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
      : null;

    const newLoggedExercise: LoggedExercise = {
      id: `${exercise.id}-${logId}-${Date.now()}`, 
      exerciseId: exercise.id,
      name: exercise.name,
      muscleGroup: exercise.muscleGroup,
      exerciseSetup: exercise.exerciseSetup || '',
      progressiveOverload: exercise.progressiveOverload || '',
      sets: initialSets,
      notes: '',
      personalRecordDisplay: formatPR(currentPR),
      currentPR: currentPR,
      isProvisional: true,
      prefill: makePrefill(performanceEntry, initialSets),
      progressionStepKg: performanceEntry?.lastWeightStepKg ?? null,
      repeatStreak: countRepeatStreak(performanceEntry?.recentSessions),
      warmupConfig: getWarmupConfig(exercise),
      setStructure: 'normal',
      setStructureOverride: null,
    };

    mutateBaseline((base) => {
        const baseLog = base ?? makeEmptyLog(logId);
        const updatedExercises = [...baseLog.exercises];
        const insertionIndex = (index == null) ? updatedExercises.length : index;
        updatedExercises.splice(insertionIndex, 0, newLoggedExercise);

        return { 
            ...baseLog, 
            exercises: updatedExercises,
            exerciseIds: updatedExercises.map(e => e.exerciseId) 
        };
    });
  };

  const removeExerciseFromLog = (loggedExerciseId: string) => {
    mutateBaseline((base) => {
      if (!base) return base;
      const updatedExercises = base.exercises.filter(ex => ex.id !== loggedExerciseId);
      return { 
          ...base, 
          exercises: updatedExercises,
          exerciseIds: updatedExercises.map(e => e.exerciseId) 
      };
    });
  };

  const replaceExerciseInLog = async (exerciseIdToReplace: string, newExercise: Exercise) => {
    if (!user?.id) return;
    const seq = loadSeqRef.current;
    const logId = originalLogState?.id ?? formattedDateId;
    const performanceEntry = (await fetchPrefillData([newExercise.id], logId)).get(newExercise.id) ?? null;
    if (seq !== loadSeqRef.current) return;

    const lastSets: LoggedSet[] = (performanceEntry?.lastPerformedSets?.length ? performanceEntry.lastPerformedSets : [{ reps: null, weight: null }])
      .map((s, i) => ({ ...s, id: `set-${logId}-${newExercise.id}-${i}-${Date.now()}`, isProvisional: true }));
    const initialSets = joinsReduced ? deloadSets(lastSets) : lastSets;

    const currentPR = performanceEntry?.personalRecord
      ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
      : null;

    mutateBaseline((base) => {
      if (!base) return base;
      const idx = base.exercises.findIndex(ex => ex.id === exerciseIdToReplace);
      if (idx === -1) return base;

      const prev = base.exercises[idx];
      const updatedExercises = [...base.exercises];
      updatedExercises[idx] = {
        id: `${newExercise.id}-${logId}-${Date.now()}`,
        exerciseId: newExercise.id,
        name: newExercise.name,
        muscleGroup: newExercise.muscleGroup,
        exerciseSetup: newExercise.exerciseSetup || '',
        progressiveOverload: newExercise.progressiveOverload || '',
        sets: initialSets,
        notes: '',
        personalRecordDisplay: formatPR(currentPR),
        currentPR: currentPR,
        isProvisional: true,
        prefill: makePrefill(performanceEntry, initialSets),
        progressionStepKg: performanceEntry?.lastWeightStepKg ?? null,
        repeatStreak: countRepeatStreak(performanceEntry?.recentSessions),
        warmupConfig: getWarmupConfig(newExercise),
        setStructure: prev.setStructure ?? 'normal',
        setStructureOverride: prev.setStructureOverride ?? null,
      };

      return {
        ...base,
        exercises: updatedExercises,
        exerciseIds: updatedExercises.map(e => e.exerciseId),
      };
    });
  };

  // Takes the new ORDER only. The caller holds the displayed exercises, whose sets
  // are reduced in Deload mode and must not reach the baseline.
  const reorderExercisesInLog = (orderedRowIds: string[]) => {
     mutateBaseline((base) => {
        if (!base) return null;
        const position = new Map(orderedRowIds.map((id, i) => [id, i]));
        const exercises = [...base.exercises].sort(
          (a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity) || 0
        );
        return { 
            ...base, 
            exercises,
            exerciseIds: exercises.map(e => e.exerciseId) 
        };
    });
  };

  const updateExerciseInLog = (updated: LoggedExercise) => {
    // `isProvisional` is derived from the prefill, never trusted from the card.
    const finalUpdated = withDerivedProvisional(updated);
    mutateBaseline((base) => {
      if (!base) return null;
      return {
        ...base,
        exercises: base.exercises.map(ex => (ex.id === finalUpdated.id ? finalUpdated : ex)),
      };
    });
  };
  
  // "Same as last time" (in Deload mode "Done", the only way to say so there, as the
  // cards are read-only): the pre-filled sets were done exactly as shown. Dropping
  // the prefill is what makes them count as performed — `isProvisional` and the
  // save path's `plannedIds` both derive from it — without inventing an edit.
  // Returns the new baseline so the caller can save it in the same tap — state
  // has not re-rendered yet, so `saveCurrentLog` would still read the old one.
  const markExerciseDone = (rowId: string): WorkoutLog | null => {
    if (!originalLogState) return null;
    const next: WorkoutLog = {
      ...originalLogState,
      exercises: originalLogState.exercises.map(ex =>
        ex.id === rowId ? withDerivedProvisional({ ...ex, prefill: undefined }) : ex
      ),
    };
    setOriginalLogState(next);
    return next;
  };

  const updateExerciseSetStructureOverride = (exerciseId: string, structure: SetStructure | null) => {
    const base = originalLogState ?? currentLog;
    if (!base) return;

    const nextBaseline: WorkoutLog = {
      ...base,
      exercises: base.exercises.map(ex =>
        ex.id === exerciseId
          ? { ...ex, setStructureOverride: structure }
          : ex
      ),
    };
    // State only: `setStructureOverride` is part of `persistedShape`, so the
    // change shows as unsaved and is written by the user's explicit Save.
    setOriginalLogState(nextBaseline);
  };
  
  // `baselineOverride`: a baseline set in this same tick (see markExerciseDone),
  // which `originalLogState` / `currentLog` do not reflect yet.
  const saveCurrentLog = async (baselineOverride?: WorkoutLog) => {
    const baseline = baselineOverride ?? originalLogState;
    const source = baselineOverride
      ? (isDeload && !deloadApplied ? applyDeloadTransform(baselineOverride) : baselineOverride)
      : currentLog;
    if (!user?.id || !source) {
      toast({ title: t('common.error'), description: t('log.toast.noDataSave'), variant: "destructive" });
      return;
    }
    const userId = user.id;
    const seq = loadSeqRef.current;
    const lastSaved = savedSnapshot;
    const isNewSession = isUnstoredLaterSession(source.id, storedSessionIds);
    setIsSavingLog(true);

    try {
      // Save what the user sees. For a (not yet applied) deload that is the
      // transformed view; the reduced sets are persisted with `deloadApplied`
      // so the next load shows them as stored instead of reducing them again.
      const logToSave: WorkoutLog = { ...source };

      if (isDeload) {
        logToSave.isDeload = true;
        logToSave.deloadApplied = true;
        // Params mean "these sets were reduced": a log marked as a deload by the MCP has none.
        logToSave.deloadParams = deloadApplied ? source.deloadParams : DEFAULT_DELOAD_PARAMS;
      } else {
        logToSave.isDeload = false;
        logToSave.deloadApplied = false;
        logToSave.deloadParams = undefined;
      }

      // Planned vs performed is re-derived from the BASELINE's prefill, never
      // read from `isProvisional`: that flag is stripped from the local state a
      // save leaves behind, so trusting it made the second save of the day mark
      // every untouched exercise performed (stamping its performance entry and
      // `performed: true`, which a reload then read back as "done"). The
      // baseline, not `currentLog`, because a deload view's reduced sets would
      // always differ from the prefill.
      const plannedIds = new Set(
        (baseline?.exercises ?? [])
          .filter(ex => withDerivedProvisional(ex).isProvisional)
          .map(ex => ex.id)
      );

      const exercisesToSave = logToSave.exercises.map((loggedEx) => {
        const { isProvisional: _uiFlag, ...restOfEx } = loggedEx;
        const sets = restOfEx.sets.map(s => {
            const { isProvisional: setProvisional, ...restOfSet } = s;
            return restOfSet;
        });

        return {
          ...restOfEx,
          // The one place that still knows whether this exercise was actually
          // done: `isProvisional` is derived here and stripped on save, so it is
          // persisted as `performed` for the PR rescan to read back later.
          performed: !plannedIds.has(loggedEx.id),
          sets,
        };
      });

      const finalLogToSave: WorkoutLog = {
        ...logToSave,
        exercises: exercisesToSave,
        exerciseIds: Array.from(new Set(exercisesToSave.map(ex => ex.exerciseId))),
      };

      const shouldSaveMainLogDocument = finalLogToSave.exercises.length > 0 || (finalLogToSave.notes && finalLogToSave.notes.trim() !== '') || finalLogToSave.routineId;

      type StoredPRs = Awaited<ReturnType<typeof saveExercisePerformanceEntries>>;
      type SaveResult = { kind: 'saved'; logId: string; prs: StoredPRs } | { kind: 'cleared' } | { kind: 'empty' } | { kind: 'full' };

      // A later session's first save takes its number on the server, so it needs a
      // connection. Without one nothing is written and nothing waits to be.
      if (isNewSession) {
        if (!shouldSaveMainLogDocument) {
          toast({ title: t('log.toast.notSavedTitle'), description: t('log.toast.notSavedDesc') });
          return;
        }
        if (!navigator.onLine || unfinishedWrites > 0) {
          toast({ title: t('log.toast.notSavedTitle'), description: t('log.toast.newSessionOfflineDesc'), variant: "destructive" });
          return;
        }
      }

      const write = async (): Promise<SaveResult> => {
        if (!shouldSaveMainLogDocument) {
          const existing = await fetchLogService(userId, finalLogToSave.id);
          if (!existing) return { kind: 'empty' };
          await deleteLogService(userId, finalLogToSave.id, existing.exercises.map(ex => ex.exerciseId));
          return { kind: 'cleared' };
        }

        let logId = finalLogToSave.id;
        if (isNewSession) {
          const createdId = await createWorkoutSession(userId, sessionDay(logId), finalLogToSave);
          if (!createdId) return { kind: 'full' };
          logId = createdId;
          // Taken at once: whatever fails next, a second Save goes to this session.
          if (seq === loadSeqRef.current) {
            sessionRef.current = createdId;
            setStoredSessionIds(ids => (ids.includes(createdId) ? ids : [...ids, createdId]));
            setOriginalLogState(prev => prev && { ...prev, id: createdId });
          }
        }

        await saveLogService(userId, logId, finalLogToSave);
        if (finalLogToSave.isDeload) {
          // A day saved as a normal session is a deload from now on: what it stamped
          // goes back to the other logs.
          const prs: StoredPRs = lastSaved && !lastSaved.isDeload
            ? await revertPerformanceEntries(userId, lastSaved.exerciseIds, logId)
            : new Map();
          return { kind: 'saved', logId, prs };
        }
        const entriesToPersist = logToSave.exercises
          .filter(ex => !plannedIds.has(ex.id))
          .map(ex => ({ exerciseId: ex.exerciseId, sets: ex.sets }));
        return { kind: 'saved', logId, prs: await saveExercisePerformanceEntries(userId, entriesToPersist, logId) };
      };

      // `updatePage` false: the page shows something else by now, so only report.
      const finish = async (result: SaveResult, updatePage: boolean) => {
        if (result.kind === 'full') {
          toast({ title: t('log.toast.notSavedTitle'), description: t('log.toast.sessionLimitDesc'), variant: "destructive" });
          return;
        }
        const date = sessionDay(finalLogToSave.id);
        if (result.kind === 'saved') {
          // Keyed by session id, so it holds also when the page shows another day.
          const { routineId, routineName } = finalLogToSave;
          setStoredRoutines(all => ({ ...all, [result.logId]: { routineId, routineName } }));
          // Update local state from the payload just saved instead of refetching,
          // with `isProvisional` re-derived so the Coach and later saves still
          // see planned exercises as planned. A planned exercise's prefill is
          // re-pointed at the saved sets, exactly as a reload rebuilds it. The PR is
          // the one now stored, which a corrected set can have LOWERED.
          const savedLocal: WorkoutLog = {
            ...finalLogToSave,
            id: result.logId,
            exercises: finalLogToSave.exercises.map(ex => {
              const stored = result.prs.get(ex.exerciseId);
              const currentPR = stored === undefined
                ? (ex.currentPR ?? null)
                : stored && { reps: stored.reps, weight: stored.weight };
              const saved = { ...ex, currentPR, personalRecordDisplay: formatPR(currentPR) };
              return plannedIds.has(ex.id) && ex.prefill
                ? withDerivedProvisional({ ...saved, prefill: { ...ex.prefill, sets: ex.sets.map(s => ({ reps: s.reps ?? null, weight: s.weight ?? null })) } })
                : withDerivedProvisional(saved);
            }),
          };
          // The first save of the day's first session: it now counts as stored.
          if (seq === loadSeqRef.current) {
            setStoredSessionIds(ids => (ids.includes(result.logId) ? ids : [...ids, result.logId]));
          }
          if (updatePage) {
            setOriginalLogState(savedLocal);
            setSavedSnapshot(savedLocal);
            setDeloadApplied(finalLogToSave.deloadApplied ?? false);
          }
          toast({ title: t('log.toast.savedTitle'), description: t('log.toast.savedDesc', { date }) });
        } else {
          if (result.kind === 'cleared' && !updatePage && seq === loadSeqRef.current) {
            setStoredSessionIds(ids => ids.filter(id => id !== finalLogToSave.id));
          }
          if (updatePage) {
            if (result.kind === 'cleared') {
              await showDayAfterRemoval(finalLogToSave.id);
            } else {
              const empty = makeEmptyLog(finalLogToSave.id);
              setOriginalLogState(empty);
              setSavedSnapshot(empty);
              setIsDeload(false);
              setDeloadApplied(false);
            }
          }
          toast(result.kind === 'cleared'
            ? { title: t('log.toast.clearedTitle'), description: t('log.toast.clearedDesc', { date }) }
            : { title: t('log.toast.notSavedTitle'), description: t('log.toast.notSavedDesc') });
        }
        if (result.kind !== 'empty') await refreshMonthFlags();
      };

      const outcome = await runWrite(write);
      if (outcome.done) {
        await finish(outcome.result, seq === loadSeqRef.current);
      } else {
        // The log stays "unsaved" meanwhile, so closing the tab warns first.
        toast({
          title: t('log.toast.pendingTitle'),
          description: isNewSession ? t('log.toast.newSessionSlowDesc') : t('log.toast.pendingSaveDesc'),
          variant: "destructive",
        });
        outcome.late.then(
          result => {
            // A new session's id changed the baseline object; compare what it holds.
            const now = onScreenRef.current.baseline;
            const unchanged = now === baseline
              || (isNewSession && !!now && !!baseline && JSON.stringify(persistedShape(now)) === JSON.stringify(persistedShape(baseline)));
            return finish(result, seq === loadSeqRef.current && unchanged && onScreenRef.current.isDeload === isDeload);
          },
          (error: unknown) => {
            console.error('[useTrainingLog] late save failed:', error);
            toast({ title: t('common.saveErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.saveError')), variant: "destructive" });
          },
        );
      }

    } catch (error: any) {
      console.error('[useTrainingLog] saveCurrentLog failed:', error);
      toast({ title: t('common.saveErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.saveError')), variant: "destructive" });
    } finally {
      setIsSavingLog(false);
    }
  };

  /**
   * Manual PR audit for one exercise, triggered from its card.
   *
   * Only ever runs on a press: it reads every log containing the exercise, which
   * is far too many reads to do on load. The corrected record is folded straight
   * into the baseline so the chip updates without a refetch — `currentPR` is
   * UI-only (stripped on save, and outside `persistedShape`), so this cannot
   * make the log look dirty.
   */
  const recheckExercisePR = useCallback(async (exerciseId: string) => {
    if (!user?.id) return;
    const stored = availableExercises.find(e => e.id === exerciseId);
    const name = displayExerciseName({ id: exerciseId, name: stored?.name ?? exerciseId });
    try {
      const { previous, next, changed } = await recheckPersonalRecord(user.id, exerciseId);
      const nextPR = next ? { reps: next.reps, weight: next.weight } : null;

      mutateBaseline((base) => {
        if (!base) return base;
        return {
          ...base,
          exercises: base.exercises.map(ex =>
            ex.exerciseId === exerciseId
              ? { ...ex, currentPR: nextPR, personalRecordDisplay: formatPR(nextPR) }
              : ex
          ),
        };
      });

      if (!changed) {
        toast({ title: t('log.toast.prCheckedTitle'), description: t('log.toast.prCheckedDesc', { name }) });
      } else if (nextPR) {
        toast({
          title: t('log.toast.prFixedTitle'),
          description: t('log.toast.prFixedDesc', {
            name,
            previous: formatPR(previous),
            next: formatPR(nextPR),
          }),
        });
      } else {
        toast({ title: t('log.toast.prFixedTitle'), description: t('log.toast.prClearedDesc', { name }) });
      }
    } catch (error: any) {
      console.error('[useTrainingLog] recheckExercisePR failed:', error);
      toast({
        title: t('common.error'),
        description: friendlyErrorMessage(error, t('log.toast.prCheckError')),
        variant: 'destructive',
      });
    }
  }, [user?.id, availableExercises, mutateBaseline, toast]);

  const updateOverallLogNotes = (notes: string) => {
    mutateBaseline((base) => {
        const baseLog = base || makeEmptyLog(formattedDateId);
        return { ...baseLog, notes };
    });
  };

  const deleteCurrentLog = async () => {
    if (!user?.id || !currentLog) {
      toast({ title: t('common.error'), description: t('log.toast.noDataDelete'), variant: "destructive" });
      return;
    }
    setIsDeletingLog(true);
    const userId = user.id;
    const seq = loadSeqRef.current;
    const logIdToDelete = currentLog.id;

    // A new session that was never saved: discard it, and touch nothing stored.
    if (isUnstoredLaterSession(logIdToDelete, storedSessionIds)) {
      sessionRef.current = null;
      await loadLogForDate(selectedDate);
      setIsDeletingLog(false);
      return;
    }

    const write = async () => {
      const stored = await fetchLogService(userId, logIdToDelete);
      if (stored) {
        await deleteLogService(userId, logIdToDelete, stored.exercises.map(ex => ex.exerciseId));
      }
    };
    const finish = async () => {
      if (seq === loadSeqRef.current) await showDayAfterRemoval(logIdToDelete);
      toast({ title: t('log.toast.deletedTitle'), description: t('log.toast.deletedDesc', { date: sessionDay(logIdToDelete) }) });
      await refreshMonthFlags();
    };
    // The delete is one batch, so after a failure the page still shows what is stored.
    const fail = (error: unknown) => {
      console.error('[useTrainingLog] deleteCurrentLog failed:', error);
      toast({ title: t('common.deleteErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.deleteError')), variant: "destructive" });
    };

    try {
      const outcome = await runWrite(write);
      if (outcome.done) {
        await finish();
      } else {
        toast({ title: t('log.toast.pendingTitle'), description: t('log.toast.pendingDeleteDesc'), variant: "destructive" });
        outcome.late.then(finish, fail);
      }
    } catch (error) {
      fail(error);
    } finally {
      setIsDeletingLog(false);
    }
  };

  return {
    selectedDate,
    setSelectedDate,
    currentLog,
    isLoadingLog,
    loadFailed,
    reloadLog: () => loadLogForDate(selectedDate),
    storedSessionIds,
    storedRoutines,
    selectSession,
    startNewSession,
    isSavingLog,
    isDeletingLog,
    isDirty,
    savedExerciseIds,
    availableRoutines,
    isLoadingRoutines,
    availableExercises,
    isLoadingExercises,
    loggedDayStrings,
    deloadDayStrings, 
    isLoadingLoggedDayStrings,
    handleSelectRoutine,
    addExerciseToLog,
    removeExerciseFromLog,
    replaceExerciseInLog,
    reorderExercisesInLog,
    updateExerciseInLog,
    markExerciseDone,
    updateExerciseSetStructureOverride,
    recheckExercisePR,
    saveCurrentLog,
    updateOverallLogNotes,
    deleteCurrentLog,
    isDeload,
    toggleDeload,
    displayedMonth,
    setDisplayedMonth,
  };
};


    


    


    




