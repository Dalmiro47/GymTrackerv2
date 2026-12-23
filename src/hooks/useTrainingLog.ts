

"use client";

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import type { WorkoutLog, LoggedExercise, LoggedSet, Routine, Exercise, ExercisePerformanceEntry, PersonalRecord, SetStructure, WarmupConfig } from '@/types';
import { useAuth } from '@/contexts/AuthContext';
import {
  getWorkoutLog as fetchLogService,
  saveWorkoutLog as saveLogService,
  deleteWorkoutLog as deleteLogService,
  getMonthLogFlags,
  updatePerformanceEntryOnLogDelete,
  getLastNonDeloadPerformance,
  getLastLoggedPerformance,
  saveExercisePerformanceEntries,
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
import { friendlyErrorMessage } from '@/lib/errorMessages';
// Module-level `t`: these toasts fire from async handlers, and the hook must not
// re-create its callbacks (and refetch) on a language switch.
import { t } from '@/i18n';
import { displayExerciseName } from '@/lib/exerciseDisplay';


const DEFAULT_DELOAD_PARAMS = {
    volumeMultiplier: 0.5,
    intensityMultiplier: 0.9,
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
  id, date: id, exercises: [], exerciseIds: [], notes: '',
  routineId: undefined, routineName: undefined,
});


export const useTrainingLog = (initialDate: Date) => {
  const { user, isLoading: authIsLoading } = useAuth();
  const { toast } = useToast();

  const [selectedDate, setSelectedDate] = useState<Date>(initialDate);
  const [isLoadingLog, setIsLoadingLog] = useState(true);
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

  const fetchExercisePerformanceData = useCallback(async (exerciseId: string): Promise<ExercisePerformanceEntry | null> => {
    if (!user?.id || !exerciseId) return null;
    return await getLastNonDeloadPerformance(user.id, exerciseId);
  }, [user?.id]);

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

  // One parallel read per unique exercise — replaces N sequential round-trips.
  const fetchPerformanceDataByExerciseId = useCallback(async (exerciseIds: string[]) => {
    const uniqueIds = Array.from(new Set(exerciseIds));
    const entries = await Promise.all(
      uniqueIds.map(async (id) => [id, await fetchExercisePerformanceData(id)] as const)
    );
    return new Map(entries);
  }, [fetchExercisePerformanceData]);

  const getWarmupConfig = (exercise: Exercise): WarmupConfig => {
    if (exercise.warmup) {
      return exercise.warmup;
    }
    const { template, isWeightedBodyweight } = inferWarmupTemplate(exercise.name);
    return { template, isWeightedBodyweight };
  };

  const loadLogForDate = useCallback(async (dateToLoad: Date) => {
    const dateId = format(dateToLoad, 'yyyy-MM-dd');
    if (!user?.id) {
        setOriginalLogState(makeEmptyLog(dateId));
        setIsLoadingLog(false);
        return;
    }

    setIsLoadingLog(true);
    try {
        const fetchedLog = await fetchLogService(user.id, dateId);
        
        if (fetchedLog) {
            const finalExercisesForCurrentLog = await Promise.all(
                fetchedLog.exercises.map(async (exFromStoredLog) => {
                    // `performanceEntry` (last non-deload sets for pre-filling)
                    // dates itself by the newest LOG containing the exercise —
                    // today's log once it's saved, performed or not. The stored
                    // performanceEntries doc is the one only performed exercises
                    // update, so it alone can tell "done today" from "planned".
                    const [performanceEntry, storedEntry] = await Promise.all([
                      fetchExercisePerformanceData(exFromStoredLog.exerciseId),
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
                        repeatStreak: countRepeatStreak(performanceEntry?.recentSessions, dateId),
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
            setOriginalLogState(log);
            setSavedSnapshot(log);
            setIsDeload(log.isDeload ?? false);
            setDeloadApplied(log.deloadApplied ?? false);

        } else {
            const empty = makeEmptyLog(dateId);
            setOriginalLogState(empty);
            setSavedSnapshot(empty);
            setIsDeload(false);
            setDeloadApplied(false);
        }

    } catch (error: any) {
        console.error('[useTrainingLog] loadLogForDate failed:', error);
        toast({ title: t('common.loadErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.loadDay')), variant: "destructive" });
        const empty = makeEmptyLog(dateId);
        setOriginalLogState(empty);
        setSavedSnapshot(empty);
    } finally {
        setIsLoadingLog(false);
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
    const { volumeMultiplier, intensityMultiplier } = DEFAULT_DELOAD_PARAMS;
  
    const transformSets = (sets: LoggedSet[]): LoggedSet[] => {
      if (!sets || sets.length === 0) return sets;
  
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
  
    return { ...log, exercises: log.exercises.map(ex => ({ ...ex, sets: transformSets(ex.sets) })) };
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



  const handleSelectRoutine = async (routineId: string) => {
    if (!user?.id) return;
    const dateOfLog = format(selectedDate, 'yyyy-MM-dd'); 

    if (routineId === "none") {
      const clearedLog = makeEmptyLog(dateOfLog);
      setOriginalLogState(clearedLog);
      setIsDeload(false);
      setDeloadApplied(false);
      return;
    }

    const selectedRoutine = availableRoutines.find(r => r.id === routineId);
    if (!selectedRoutine) return;

    const currentNotes = currentLog?.notes || '';

    const exercisesFromRoutine: LoggedExercise[] = await Promise.all(
        selectedRoutine.exercises.map(async (routineEx, index) => {
            const fullExerciseDef = availableExercises.find(ex => ex.id === routineEx.id);
            const performanceEntry = await fetchExercisePerformanceData(routineEx.id);
            let initialSets: LoggedSet[];
            if (performanceEntry?.lastPerformedSets && performanceEntry.lastPerformedSets.length > 0) {
                initialSets = performanceEntry.lastPerformedSets.map((s, i) => ({
                    ...s, 
                    id: `set-${dateOfLog}-${routineEx.id}-${i}-${Date.now()}`,
                    isProvisional: true, 
                }));
            } else { 
                initialSets = [{ id: `set-${dateOfLog}-${routineEx.id}-0-${Date.now()}`, reps: null, weight: null, isProvisional: true }];
            }

            const currentPR = performanceEntry?.personalRecord
              ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
              : null;

            return {
                id: `${routineEx.id}-${dateOfLog}-${index}-${Date.now()}`, 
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
                repeatStreak: countRepeatStreak(performanceEntry?.recentSessions, dateOfLog),
                warmupConfig: fullExerciseDef ? getWarmupConfig(fullExerciseDef) : undefined,
                setStructure: routineEx.setStructure ?? 'normal',
                setStructureOverride: null,
            };
        })
    );
    const newLog = { 
        id: dateOfLog, 
        date: dateOfLog, 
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
    if (!user?.id) return;

    // One exercise per day, same rule as routines. The picker already marks logged
    // exercises as "Added"; this guards the other entry points.
    if (originalLogState?.exercises.some(ex => ex.exerciseId === exercise.id)) {
      toast({
        title: t('log.toast.alreadyLoggedTitle'),
        description: t('log.toast.alreadyLoggedDesc', { name: displayExerciseName(exercise) }),
      });
      return;
    }

    const dateOfLog = format(selectedDate, 'yyyy-MM-dd');

    const performanceEntry = await fetchExercisePerformanceData(exercise.id);

    let initialSets: LoggedSet[];
    if (performanceEntry?.lastPerformedSets && performanceEntry.lastPerformedSets.length > 0) {
        initialSets = performanceEntry.lastPerformedSets.map((s, i) => ({
            ...s, 
            id: `set-${dateOfLog}-${exercise.id}-${i}-${Date.now()}`,
            isProvisional: true, 
        }));
    } else {
        initialSets = [{ id: `set-${dateOfLog}-${exercise.id}-0-${Date.now()}`, reps: null, weight: null, isProvisional: true }];
    }

    const currentPR = performanceEntry?.personalRecord
      ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
      : null;

    const newLoggedExercise: LoggedExercise = {
      id: `${exercise.id}-${dateOfLog}-${Date.now()}`, 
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
      repeatStreak: countRepeatStreak(performanceEntry?.recentSessions, dateOfLog),
      warmupConfig: getWarmupConfig(exercise),
      setStructure: 'normal',
      setStructureOverride: null,
    };

    mutateBaseline((base) => {
        const baseLog = base ?? makeEmptyLog(dateOfLog);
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
    const dateOfLog = format(selectedDate, 'yyyy-MM-dd');
    const performanceEntry = await fetchExercisePerformanceData(newExercise.id);

    const initialSets: LoggedSet[] = (performanceEntry?.lastPerformedSets?.length ? performanceEntry.lastPerformedSets : [{ reps: null, weight: null }])
      .map((s, i) => ({ ...s, id: `set-${dateOfLog}-${newExercise.id}-${i}-${Date.now()}`, isProvisional: true }));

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
        id: `${newExercise.id}-${dateOfLog}-${Date.now()}`,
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
        repeatStreak: countRepeatStreak(performanceEntry?.recentSessions, dateOfLog),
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

  const reorderExercisesInLog = (reorderedExercises: LoggedExercise[]) => {
     mutateBaseline((base) => {
        if (!base) return null;
        return { 
            ...base, 
            exercises: reorderedExercises,
            exerciseIds: reorderedExercises.map(e => e.exerciseId) 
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
  
  // "Same as last time": the pre-filled sets were done exactly as shown. Dropping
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

      const perfById = await fetchPerformanceDataByExerciseId(
        logToSave.exercises.map(ex => ex.exerciseId)
      );

      const exercisesWithUpdatedPrs = logToSave.exercises.map((loggedEx) => {
        const { isProvisional: _uiFlag, ...restOfEx } = loggedEx;
        const isProvisional = plannedIds.has(loggedEx.id);
        const performanceEntry = perfById.get(restOfEx.exerciseId) ?? null;
        const storedPR = performanceEntry?.personalRecord
            ? { reps: performanceEntry.personalRecord.reps, weight: performanceEntry.personalRecord.weight }
            : null;
        const sets = restOfEx.sets.map(s => {
            const { isProvisional: setProvisional, ...restOfSet } = s;
            return restOfSet;
        });

        // Fold today's best set into the local PR display (the backend entry is
        // updated below) so no refetch is needed after saving.
        const bestToday = (!isDeload && !isProvisional) ? pickBestSet(sets) : null;
        const currentPR = bestToday && isBetterPR(bestToday, storedPR) ? bestToday : storedPR;

        return {
          ...restOfEx,
          personalRecordDisplay: formatPR(currentPR),
          currentPR: currentPR,
          // The one place that still knows whether this exercise was actually
          // done: `isProvisional` is derived here and stripped on save, so it is
          // persisted as `performed` for the PR rescan to read back later.
          performed: !isProvisional,
          sets,
        };
      });

      const finalLogToSave: WorkoutLog = {
        ...logToSave,
        exercises: exercisesWithUpdatedPrs,
        exerciseIds: Array.from(new Set(exercisesWithUpdatedPrs.map(ex => ex.exerciseId))),
      };

      const shouldSaveMainLogDocument = finalLogToSave.exercises.length > 0 || (finalLogToSave.notes && finalLogToSave.notes.trim() !== '') || finalLogToSave.routineId;

      if (shouldSaveMainLogDocument) {
          await saveLogService(user.id, finalLogToSave.id, finalLogToSave);
          if (!finalLogToSave.isDeload) {
            const entriesToPersist = logToSave.exercises
              .filter(ex => !plannedIds.has(ex.id))
              .map(ex => ({ exerciseId: ex.exerciseId, sets: ex.sets }));
            if (entriesToPersist.length > 0) {
              await saveExercisePerformanceEntries(user.id, entriesToPersist, finalLogToSave.id);
            }
          }
          // Update local state from the payload just saved instead of refetching,
          // with `isProvisional` re-derived so the Coach and later saves still
          // see planned exercises as planned. A planned exercise's prefill is
          // re-pointed at the saved sets, exactly as a reload rebuilds it.
          const savedLocal: WorkoutLog = {
            ...finalLogToSave,
            exercises: finalLogToSave.exercises.map(ex =>
              plannedIds.has(ex.id) && ex.prefill
                ? withDerivedProvisional({ ...ex, prefill: { ...ex.prefill, sets: ex.sets.map(s => ({ reps: s.reps ?? null, weight: s.weight ?? null })) } })
                : withDerivedProvisional(ex)
            ),
          };
          setOriginalLogState(savedLocal);
          setSavedSnapshot(savedLocal);
          setDeloadApplied(finalLogToSave.deloadApplied ?? false);
          await refreshMonthFlags();
          toast({ title: t('log.toast.savedTitle'), description: t('log.toast.savedDesc', { date: formattedDateId }) });
      } else {
          const existingLogDocument = await fetchLogService(user.id, finalLogToSave.id);
          if (existingLogDocument) {
              await deleteLogService(user.id, finalLogToSave.id);
              await Promise.all(existingLogDocument.exercises.map(exInDeletedLog =>
                  updatePerformanceEntryOnLogDelete(user.id!, exInDeletedLog.exerciseId, finalLogToSave.id)
              ));
              await refreshMonthFlags();
              setSavedSnapshot(finalLogToSave);
              toast({ title: t('log.toast.clearedTitle'), description: t('log.toast.clearedDesc', { date: formattedDateId }) });
          } else {
              setSavedSnapshot(finalLogToSave);
              toast({ title: t('log.toast.notSavedTitle'), description: t('log.toast.notSavedDesc') });
          }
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
    const logIdToDelete = currentLog.id;

    try {
      const logSnapshotForPrUpdate = await fetchLogService(user.id, logIdToDelete);
      const exercisesInDeletedLog = logSnapshotForPrUpdate ? [...logSnapshotForPrUpdate.exercises] : [];

      await deleteLogService(user.id, logIdToDelete);

      await Promise.all(exercisesInDeletedLog.map(deletedEx =>
        updatePerformanceEntryOnLogDelete(user.id!, deletedEx.exerciseId, logIdToDelete)
          .catch((prClearError: any) => {
            console.error(`[HOOK] deleteCurrentLog: Failed to clear/update PR for ${deletedEx.name}: ${prClearError.message}`);
          })
      ));

      const empty = makeEmptyLog(logIdToDelete);
      setOriginalLogState(empty);
      setSavedSnapshot(empty);
      setIsDeload(false);
      setDeloadApplied(false);

      toast({ title: t('log.toast.deletedTitle'), description: t('log.toast.deletedDesc', { date: logIdToDelete }) });
      await refreshMonthFlags();
    } catch (error: any) {
      console.error('[useTrainingLog] deleteCurrentLog failed:', error);
      toast({ title: t('common.deleteErrorTitle'), description: friendlyErrorMessage(error, t('log.toast.deleteError')), variant: "destructive" });
      if (user?.id) { 
        await loadLogForDate(selectedDate);
      }
    } finally {
      setIsDeletingLog(false);
    }
  };

  return {
    selectedDate,
    setSelectedDate,
    currentLog,
    isLoadingLog,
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
    setIsDeload,
    displayedMonth,
    setDisplayedMonth,
  };
};


    


    


    




