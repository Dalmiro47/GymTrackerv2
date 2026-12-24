"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { LoggedExercise, LoggedSet, SetStructure } from '@/types';
import { computeWarmup, inferWarmupTemplate, WarmupInput, type WarmupStep } from '@/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { PlusCircle, Trash2, GripVertical, Settings2, ArrowLeftRight, Flame, TrendingUp, Dumbbell, X, ArrowUpCircle, ArrowDownCircle, AlertTriangle, RefreshCw, Loader2, History, Repeat } from 'lucide-react';
import { parseRepRange, isRepGoalReached, isBelowRepRange, findOverRepRange, getNextRepTarget, suggestWeightBump, type NextRepTarget } from '@/lib/repGoal';
import { formatWeightHalf } from '@/lib/rounding';
import { SetInputRow } from './SetInputRow'; 
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { cn } from '@/lib/utils';
import { useRouter } from 'next/navigation';
import { SetStructureBadge } from '../SetStructureBadge';
import { SetStructurePicker } from '../SetStructurePicker';
import { SET_STRUCTURE_COLORS } from '@/types/setStructure';
import { useI18n } from '@/contexts/LanguageContext';
import { formatPR } from '@/lib/pr';
import { displayExerciseFields } from '@/lib/exerciseDisplay';

const WarmupPanel: React.FC<{ loggedExercise: LoggedExercise }> = ({ loggedExercise }) => {
    const router = useRouter();
    const { t, language } = useI18n();
    const workingWeight = useMemo(() => {
        return loggedExercise.sets.reduce((max, set) => Math.max(max, set.weight || 0), 0);
    }, [loggedExercise.sets]);

    const warmupSteps: WarmupStep[] = useMemo(() => {
        if (!loggedExercise.warmupConfig || (workingWeight <= 0 && loggedExercise.warmupConfig.template !== 'BODYWEIGHT')) return [];
        // For Bodyweight, we want to show steps even if workingWeight is 0 (handled in utils)

        const input: WarmupInput = {
            template: loggedExercise.warmupConfig.template,
            workingWeight: workingWeight,
            // Lower-body barbell lifts get an extra "Empty Bar" step
            isLowerBodyBarbell: inferWarmupTemplate(loggedExercise.name).isLowerBodyBarbell,
            overrideSteps: loggedExercise.warmupConfig.overrideSteps,
        };
        return computeWarmup(input);
        // `language` re-runs this so the step labels (module-level `t`) follow a switch.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loggedExercise.warmupConfig, loggedExercise.name, workingWeight, language]);

    if (workingWeight <= 0 && loggedExercise.warmupConfig?.template !== 'BODYWEIGHT') {
         return <div className="p-4 text-[13px] text-muted-foreground">{t('warmup.enterWeight')}</div>;
    }

    if (warmupSteps.length === 0) {
        return <div className="p-4 text-[13px] text-muted-foreground">{t('warmup.none')}</div>
    }

    return (
        <div className="space-y-4">
            <Table>
                <TableHeader>
                    <TableRow>
                        <TableHead>{t('common.set')}</TableHead>
                        <TableHead>{t('common.weight')}</TableHead>
                        <TableHead>{t('common.reps')}</TableHead>
                        <TableHead>{t('common.rest')}</TableHead>
                    </TableRow>
                </TableHeader>
                <TableBody>
                    {warmupSteps.map((step, index) => (
                        <TableRow key={index}>
                            <TableCell>{step.label}</TableCell>
                            <TableCell>
                                {step.weightTotal > 0 ? `${step.weightTotal}kg` : '-'}
                            </TableCell>
                            <TableCell>{step.reps}</TableCell>
                            <TableCell>{step.rest}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
            <div className="px-4 text-[12px] text-muted-foreground space-y-1">
                <p>{t('warmup.restNote')}</p>
                <Button variant="link" className="p-0 h-auto" onClick={() => router.push(`/exercises?edit=${loggedExercise.exerciseId}`)}>
                    {t('warmup.editSettings')}
                </Button>
            </div>
        </div>
    );
};

// Centered modal for warm-up sets — styled to match the AI Coach window so it
// reads as a distinct dialog rather than a full-width sheet glued to the page.
const WarmupModal: React.FC<{ loggedExercise: LoggedExercise; onClose: () => void }> = ({ loggedExercise, onClose }) => {
    const { t } = useI18n();
    // Lock body scroll while open
    useEffect(() => {
        document.body.style.overflow = 'hidden';
        return () => { document.body.style.overflow = ''; };
    }, []);

    // Close on Escape
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [onClose]);

    if (typeof document === 'undefined') return null;

    return createPortal(
        <>
            {/* Backdrop */}
            <div
                className="fixed inset-0 z-[49] bg-black/40 backdrop-blur-sm"
                onClick={onClose}
            />
            {/* Floating panel — centered, constrained width like the AI Coach dialog */}
            <div
                role="dialog"
                aria-modal="true"
                aria-label={t('warmup.dialogAria')}
                className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-50 flex flex-col rounded-lg border bg-popover text-popover-foreground shadow-2xl"
                style={{ width: 'min(420px, calc(100vw - 2rem))', maxHeight: 'calc(85dvh)' }}
            >
                {/* Header */}
                <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
                    <div className="flex min-w-0 items-center gap-2">
                        <Flame className="h-5 w-5 shrink-0 text-chart-5" />
                        <div className="min-w-0">
                            <p className="font-headline text-[20px] font-semibold leading-none">{t('warmup.title')}</p>
                            <p className="mt-1 truncate text-[12px] text-muted-foreground">{displayExerciseFields(loggedExercise).name}</p>
                        </div>
                    </div>
                    <Button variant="ghost" size="icon" onClick={onClose} className="h-9 w-9 shrink-0 rounded-full" aria-label={t('warmup.close')}>
                        <X className="h-4 w-4" />
                    </Button>
                </div>
                {/* Body */}
                <div className="overflow-y-auto py-4">
                    <WarmupPanel loggedExercise={loggedExercise} />
                </div>
            </div>
        </>,
        document.body,
    );
};

function setsShallowEqual(a: LoggedSet[], b: LoggedSet[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.id !== y.id || x.reps !== y.reps || x.weight !== y.weight) return false;
  }
  return true;
}

interface LoggedExerciseCardProps {
  loggedExercise: LoggedExercise;
  onUpdateSets: (sets: LoggedSet[]) => void;
  /** Logs the untouched pre-filled sets as done ("same as last time") and saves the day. */
  onMarkDone: () => void;
  onRemove: () => void;
  onReplace: () => void;
  isSavingParentLog: boolean;
  onUpdateSetStructureOverride: (exerciseId: string, override: SetStructure | null) => void;
  /** Manual, user-triggered PR audit for this exercise. Resolves when the stored
   *  record has been rescanned (and corrected, if it was wrong). */
  onRecheckPR: (exerciseId: string) => Promise<void>;
  /** Deload Mode shows a derived (reduced) view — set values must not be edited
   *  there, or the reduced numbers would be written back into the baseline. */
  isReadOnly?: boolean;
  /** True when this exercise's sets already match the saved log for this day.
   *  Suppresses the overload cues/targets: guidance is for work not yet saved. */
  isSavedForDay?: boolean;
}

export function LoggedExerciseCard({
  loggedExercise,
  onUpdateSets,
  onMarkDone,
  onRemove,
  onReplace,
  isSavingParentLog,
  onUpdateSetStructureOverride,
  onRecheckPR,
  isReadOnly = false,
  isSavedForDay = false,
}: LoggedExerciseCardProps) {
  const { t, language } = useI18n();
  // Seeded defaults render in the UI language; `loggedExercise.name` stays the
  // stored English (the warm-up heuristics and identity depend on it).
  const shown = useMemo(() => displayExerciseFields(loggedExercise, language), [loggedExercise, language]);
  const [isEditing, setIsEditing] = useState(false);
  const [localSets, setLocalSets] = useState<LoggedSet[]>(loggedExercise.sets);
  const [warmupOpen, setWarmupOpen] = useState(false);
  // Kept local so the spinner never travels through the memoised <ExerciseList />.
  const [isRecheckingPR, setIsRecheckingPR] = useState(false);
  const [weightDisplays, setWeightDisplays] = useState<string[]>(
    (loggedExercise.sets ?? []).map(s => s.weight == null ? '' : String(s.weight))
  );
  
  useEffect(() => {
    if (!isEditing) {
      setWeightDisplays((loggedExercise.sets ?? []).map(
        s => s.weight == null ? '' : String(s.weight)
      ));
    }
  }, [loggedExercise.sets, isEditing]);
  
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pushUpTimer = useRef<number | null>(null);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: loggedExercise.id });

  const effectiveSetStructure = useMemo(() => {
    return loggedExercise.setStructureOverride ?? loggedExercise.setStructure ?? 'normal';
  }, [loggedExercise.setStructure, loggedExercise.setStructureOverride]);

  const [localStructure, setLocalStructure] = useState(effectiveSetStructure);

  useEffect(() => {
    setLocalStructure(effectiveSetStructure);
  }, [effectiveSetStructure]);

  const borderColor = SET_STRUCTURE_COLORS[localStructure]?.border ?? 'hsl(var(--border))';

  // "Same as last time" is offered only while the card is still the untouched
  // pre-fill (planned, not done). Disappears as soon as any set is edited.
  const canRepeatLast = useMemo(() => {
    const pf = loggedExercise.prefill;
    if (!loggedExercise.isProvisional || !pf || pf.lastPerformedDate == null) return false;
    return pf.sets.some(s => s.reps != null || s.weight != null);
  }, [loggedExercise.prefill, loggedExercise.isProvisional]);

  // Progressive-overload cue: every set at the top of the exercise's rep range
  // in what was LOADED means it's time to add weight this session, so it reads
  // `prefill` and typing can't trigger it or move its number. A set under the
  // bottom means the load is too heavy; that one and the over-range guard check
  // what is being entered, so they read `localSets` and react as you type.
  // Suppressed in Deload Mode — the shown values are a derived, reduced view —
  // and once the exercise is saved for the day (the increase belongs to the next
  // session by then).
  const repRange = useMemo(
    () => parseRepRange(loggedExercise.progressiveOverload),
    [loggedExercise.progressiveOverload]
  );
  // A set logged ABOVE the top of the range is the entry-error guard: a mistyped
  // rep count (55 for 5) silently becomes a personal record, and the automatic PR
  // path can only ever raise one. No range on the exercise = no validation at all.
  // It outranks the other two cues because "is this number even right?" has to be
  // answered before any coaching based on it, so it carries no weight suggestion.
  const overRange = useMemo(
    () => (isReadOnly || isSavedForDay ? null : findOverRepRange(localSets, repRange)),
    [isReadOnly, isSavedForDay, localSets, repRange]
  );
  const loadedAtTop = useMemo(
    () => isRepGoalReached(loggedExercise.prefill?.sets, repRange),
    [loggedExercise.prefill, repRange]
  );
  // The live warnings outrank "above", which would otherwise stay up over them:
  // load 12/12, go heavier, get 7, and that 7 still has to be flagged.
  const rawCue = useMemo<'over' | 'above' | 'below' | null>(() => {
    if (isReadOnly || isSavedForDay || !repRange) return null;
    if (overRange) return 'over';
    if (isBelowRepRange(localSets, repRange)) return 'below';
    if (loadedAtTop) return 'above';
    return null;
  }, [isReadOnly, isSavedForDay, localSets, repRange, overRange, loadedAtTop]);

  // The under- and over-range cues fire on a single set, which puts them in the
  // path of every keystroke — typing "12" into an 8–12 range passes through "1",
  // and "13" passes through "1" as well. Let them settle before showing, but drop
  // them immediately once they no longer apply. ("above" comes from the loaded
  // sets, so typing can't trigger it and it isn't delayed; it stays up while one
  // of these is settling, or every passing keystroke would blink it off.)
  const isDelayedCue = rawCue === 'below' || rawCue === 'over';
  const [cueSettled, setCueSettled] = useState(false);
  useEffect(() => {
    if (rawCue !== 'below' && rawCue !== 'over') {
      setCueSettled(false);
      return;
    }
    setCueSettled(false);
    const timer = window.setTimeout(() => setCueSettled(true), 600);
    return () => window.clearTimeout(timer);
  }, [rawCue, overRange?.setIndex, overRange?.reps]);

  const repCue = isDelayedCue && !cueSettled ? (loadedAtTop ? 'above' : null) : rawCue;

  // "What do I do next?" for the in-range case the two cues above leave open.
  // Only one of the three ever shows: the target yields to an active cue.
  // Read from `prefill`, what was loaded for this session, not from `localSets`:
  // it is this session's goal, so entering reps must not move it to another set.
  // Gated on the settled `repCue` so a passing keystroke ("1" on the way to "12")
  // can't blink it away.
  const nextTarget = useMemo<NextRepTarget | null>(() => {
    if (isReadOnly || isSavedForDay || repCue) return null;
    return getNextRepTarget(loggedExercise.prefill?.sets, repRange);
  }, [isReadOnly, isSavedForDay, repCue, loggedExercise.prefill, repRange]);

  // Only meaningful for the "above" cue, so it isn't computed for the others.
  // The step is copied from this exercise's own last increase; the warm-up
  // template is only the fallback when there is nothing to copy.
  // It bumps the LOADED weight: read from `localSets`, entering the suggested
  // 52.5kg would raise the suggestion to 55kg.
  const weightBump = useMemo(
    () => (repCue === 'above'
      ? suggestWeightBump(loggedExercise.prefill?.sets, {
          historyStepKg: loggedExercise.progressionStepKg,
          template: loggedExercise.warmupConfig?.template,
          exerciseName: loggedExercise.name,
        })
      : null),
    [repCue, loggedExercise.prefill, loggedExercise.progressionStepKg, loggedExercise.warmupConfig?.template, loggedExercise.name]
  );

  const style = useMemo<React.CSSProperties>(() => ({
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.9 : 1,
    zIndex: isDragging ? 10 : 'auto',
    willChange: transform ? 'transform' : undefined,
  }), [transform, transition, isDragging]);
  
  useEffect(() => {
    // Do NOT overwrite while the user is typing in this card
    if (!isEditing && !setsShallowEqual(localSets, loggedExercise.sets)) {
      setLocalSets(loggedExercise.sets);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loggedExercise.sets, isEditing]);
  
  // Latest debounced value not yet pushed to the parent. Flushed on blur (a
  // tap on Save blurs the input first) and on unmount, so a keystroke within
  // the 250 ms window is never lost.
  const pendingPush = useRef<LoggedSet[] | null>(null);
  const onUpdateSetsRef = useRef(onUpdateSets);
  onUpdateSetsRef.current = onUpdateSets;

  const flushPush = useCallback(() => {
    if (pushUpTimer.current) {
      window.clearTimeout(pushUpTimer.current);
      pushUpTimer.current = null;
    }
    if (pendingPush.current) {
      const next = pendingPush.current;
      pendingPush.current = null;
      onUpdateSetsRef.current(next);
    }
  }, []);

  useEffect(() => {
    return () => { flushPush(); };
  }, [flushPush]);

  function pushUp(next: LoggedSet[]) {
    if (pushUpTimer.current) clearTimeout(pushUpTimer.current);
    pendingPush.current = next;
    pushUpTimer.current = window.setTimeout(() => {
      pushUpTimer.current = null;
      pendingPush.current = null;
      onUpdateSets(next);
    }, 250);
  }

  const handleSetChange = (
    index: number,
    field: 'reps' | 'weight',
    value: string
  ) => {
    if (isReadOnly) return;
  
    // Ignore transient "12." values for weight just in case
    if (field === 'weight' && value.endsWith('.')) {
      return;
    }

    setLocalSets(prev => {
      const next = [...prev];
      if (!next[index]) return prev;
  
      if (field === 'weight') {
        const n = value === '' ? null : Number(value);
        next[index] = { ...next[index], weight: Number.isFinite(n as number) ? (n as number) : null, isProvisional: false };
      } else {
        // Reps: integer 0–99
        let n = value === '' ? null : Number(value);
        if (n != null && Number.isFinite(n)) {
          n = Math.trunc(n);
          if (n < 0) n = 0;
          if (n > 99) n = 99;
        } else {
          n = null;
        }
        next[index] = { ...next[index], reps: n as number | null, isProvisional: false };
      }
  
      pushUp(next);
      return next;
    });
  };

  const addSet = () => {
    if (isReadOnly) return;
    const newSet: LoggedSet = {
        id: `set-${Date.now()}-${localSets.length + 1}`,
        reps: null,
        weight: null,
        isProvisional: false
    };
    const newSets = [...localSets, newSet];
    setLocalSets(newSets);
    setWeightDisplays(prev => [...prev, '']);
    onUpdateSets(newSets);
  };

  const handleRecheckPR = async () => {
    if (isRecheckingPR) return;
    setIsRecheckingPR(true);
    try {
      await onRecheckPR(loggedExercise.exerciseId);
    } finally {
      setIsRecheckingPR(false);
    }
  };

  const removeSet = (setId: string) => {
    if (isReadOnly) return;
    const removedIndex = localSets.findIndex(s => s.id === setId);
    const newSets = localSets.filter(s => s.id !== setId);
    setLocalSets(newSets);
    // Keep the index-aligned weight display strings in sync with the sets
    if (removedIndex !== -1) {
      setWeightDisplays(prev => prev.filter((_, i) => i !== removedIndex));
    }
    onUpdateSets(newSets);
  };

  return (
    <div ref={setNodeRef} style={style} data-dragging={isDragging || undefined}>
      <Card 
        style={{
          '--card-border-color': borderColor,
        } as React.CSSProperties}
        className={cn(
          "rounded-lg border shadow-none transition-colors",
          "border-[var(--card-border-color)]",
          localStructure !== 'normal' && "border-2",
          // No rep-cue ring here on purpose: this border is the set-structure
          // channel. The cue lives in the sets band inside CardContent.
          isDragging && "ring-2 ring-primary"
        )}
      >
        <CardHeader className="py-3 px-4 border-b">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  {...attributes}
                  {...listeners}
                  className="-ml-2 flex h-11 w-9 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                  aria-label={t('card.dragToReorder', { name: shown.name })}
                  aria-roledescription={t('card.draggable')}
              >
                <GripVertical className="h-[18px] w-[18px]" />
              </button>
              <div className="flex min-w-0 flex-col items-start gap-1">
                  <CardTitle className="font-headline text-[20px] font-semibold leading-tight">{shown.name}</CardTitle>
                  <SetStructureBadge value={localStructure} />
              </div>
            </div>
            <div className="flex shrink-0 items-center">
              {loggedExercise.warmupConfig && loggedExercise.warmupConfig.template !== 'NONE' && (
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setWarmupOpen(true)}
                    className="h-10 w-10 rounded-full text-chart-5 hover:text-chart-5"
                    aria-label={t('card.warmupFor', { name: shown.name })}
                  >
                      <Flame className="h-4 w-4" />
                  </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                onClick={onReplace}
                className="h-10 w-10 rounded-full text-muted-foreground hover:text-foreground"
                aria-label={t('card.replace', { name: shown.name })}
              >
                <ArrowLeftRight className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={onRemove}
                className="h-10 w-10 rounded-full text-muted-foreground hover:text-destructive"
                aria-label={t('card.remove', { name: shown.name })}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-7">
            {/* The PR chip doubles as its own audit button. A wrong rep/weight
                entry becomes a record that the automatic path can never take back
                (it only ever raises), so the correction has to live where the
                wrong number is visible. Rescanning every log for this exercise is
                expensive, hence a deliberate press — never an automatic check. */}
            <button
              type="button"
              onClick={handleRecheckPR}
              disabled={isRecheckingPR}
              title={t('card.recheckPR')}
              aria-label={t('card.recheckPRFor', { name: shown.name })}
              className="pressable inline-flex h-6 items-center gap-1 rounded-full bg-primary/10 px-2 text-[11px] font-medium leading-none text-primary transition-colors hover:bg-primary/20 disabled:opacity-60"
            >
              {isRecheckingPR ? (
                <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />
              ) : (
                <Dumbbell aria-hidden="true" className="h-3 w-3" />
              )}
              {/* Rendered from `currentPR` (not the cached display string) so the
                  "N/A" fallback follows the active language. */}
              <span className="tabular-nums">{formatPR(loggedExercise.currentPR)}</span>
              <RefreshCw aria-hidden="true" className="h-3 w-3 opacity-70" />
            </button>
            {shown.exerciseSetup && (
                <span className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2 text-[11px] leading-none text-muted-foreground">
                    <Settings2 aria-hidden="true" className="h-3 w-3" />
                    {shown.exerciseSetup}
                </span>
            )}
            {shown.progressiveOverload && (
              <span
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] leading-none",
                  repCue === 'above' && "border border-success/30 bg-success/10 font-medium text-success",
                  (repCue === 'below' || repCue === 'over') && "border border-warning/30 bg-warning/10 font-medium text-warning",
                  !repCue && "bg-muted text-muted-foreground"
                )}
              >
                <TrendingUp aria-hidden="true" className="h-3 w-3" />
                {shown.progressiveOverload}
              </span>
            )}
            {/* Plateau signal, read from past sessions only, so typing can't flip it.
                Hidden in Deload Mode and for an exercise saved as done today, even
                while that saved entry is being edited (`isSavedForDay` turns false
                on an edit, `performed` doesn't). A log older than the flag has no
                `performed`; there, only a done exercise has no prefill. */}
            {!isReadOnly
              && loggedExercise.performed !== true
              && !(loggedExercise.performed === undefined && !loggedExercise.prefill)
              && (loggedExercise.repeatStreak ?? 0) >= 2 && (
              <span className="inline-flex h-6 items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 text-[11px] font-medium leading-none text-warning">
                <Repeat aria-hidden="true" className="h-3 w-3 shrink-0" />
                {t('card.repeatStreak', { count: loggedExercise.repeatStreak ?? 0 })}
              </span>
            )}
          </div>
        </CardHeader>
        <CardContent 
          ref={contentRef}
          className="p-4 space-y-3"
          data-dndkit-no-drag
          style={{ WebkitUserSelect: 'text' }}
          onFocusCapture={(e) => {
            const t = e.target as HTMLElement | null;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) {
              setIsEditing(true);
            }
          }}
          onBlurCapture={(e) => {
            // iOS often gives null relatedTarget — compute from activeElement
            const active = document.activeElement as HTMLElement | null;
            const stillInside = !!(active && contentRef.current?.contains(active));
            setIsEditing(stillInside);
            if (!stillInside) flushPush();
          }}
        >
          {/* Rep-cue band. The card's outer border belongs to the set-structure
              palette, so the cue can't use it — a second ring there reads as two
              competing outlines. Instead the sets section itself becomes the
              highlight: a full-bleed tinted band with only top/bottom edges, so
              nothing ever runs parallel to the structure border.
              Always rendered (only its colors toggle) so the set inputs are never
              remounted mid-typing, and its padding never shifts the layout. */}
          <div
            className={cn(
              "-mx-4 px-4 py-3 space-y-3 border-y border-transparent transition-colors duration-300",
              repCue === 'above' && "border-success/25 bg-success/10",
              (repCue === 'below' || repCue === 'over') && "border-warning/25 bg-warning/10"
            )}
          >
            {repCue && repRange && (
              <p
                role="status"
                className={cn(
                  "flex items-start gap-2 text-[13px] leading-snug",
                  repCue === 'above' ? "text-success" : "text-warning"
                )}
              >
                {repCue === 'above' ? (
                  <ArrowUpCircle aria-hidden="true" className="h-4 w-4 shrink-0 mt-px" />
                ) : repCue === 'over' ? (
                  <AlertTriangle aria-hidden="true" className="h-4 w-4 shrink-0 mt-px" />
                ) : (
                  <ArrowDownCircle aria-hidden="true" className="h-4 w-4 shrink-0 mt-px" />
                )}
                <span>
                  {repCue === 'above' ? (
                    <>
                      <span className="font-semibold">{t('card.repGoalReached')}</span>{' '}
                      {weightBump ? (
                        <>
                          {t('card.thisSession')}{' '}
                          <span className="font-semibold tabular-nums">
                            {formatWeightHalf(weightBump.next)}kg
                          </span>{' '}
                          <span className="tabular-nums">(+{formatWeightHalf(weightBump.step)}kg)</span>.
                        </>
                      ) : (
                        <>{t('card.addWeightThis')}</>
                      )}
                    </>
                  ) : repCue === 'over' && overRange ? (
                    <>
                      <span className="font-semibold">{t('card.overRange')}</span>{' '}
                      {t('card.overRangeHint', {
                        n: overRange.setIndex + 1,
                        reps: overRange.reps,
                        min: repRange.min,
                        max: repRange.max,
                      })}
                    </>
                  ) : (
                    <>
                      <span className="font-semibold">{t('card.belowRange')}</span>{' '}
                      {t('card.belowRangeHint', { min: repRange.min })}
                    </>
                  )}
                </span>
              </p>
            )}

            {/* column headers */}
            <div className="eyebrow grid grid-cols-[2.25rem_1fr_auto_1fr_auto_2.75rem] items-center gap-2">
              <span className="w-full text-center">{t('common.set')}</span>
              <span className="w-full text-center">{t('common.reps')}</span>
              <span className="invisible select-none w-full text-center" aria-hidden>x</span>
              <span className="w-full text-center">{t('common.weight')}</span>
              <span className="invisible select-none w-full text-center" aria-hidden>kg</span>
              <span className="invisible" aria-hidden />
            </div>

            {localSets.map((set, index) => (
              <SetInputRow
                key={set.id}
                set={set}
                index={index}
                onSetChange={handleSetChange}
                onRemoveSet={() => removeSet(set.id)}
                // Local sets only re-sync on a reps/weight change, so a card
                // marked "same as last time" (values unchanged) would stay grey.
                // The parent's derived flag clears that; local covers typing.
                isProvisional={set.isProvisional && (loggedExercise.sets[index]?.isProvisional ?? true)}
                disabled={isReadOnly}
                weightDisplay={weightDisplays[index] ?? ''}
                setWeightDisplay={(val) =>
                  setWeightDisplays(prev => {
                    const next = [...prev];
                    next[index] = val;
                    return next;
                  })
                }
                /* Advisory only: the note renders under this row's reps box and
                   never writes into it, so the logged entry stays as it is. */
                repTarget={nextTarget?.setIndex === index ? nextTarget.target : null}
              />
            ))}
          </div>

          <div className="pt-1">
            <div className="flex flex-wrap justify-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={addSet}
                className="h-9 rounded-full border-dashed px-3.5 text-[13px] font-medium text-muted-foreground hover:border-solid hover:text-foreground"
                disabled={isSavingParentLog || isReadOnly}
              >
                <PlusCircle className="h-4 w-4" />
                {t('card.addSet')}
              </Button>
            </div>
          </div>
          <div className="-mx-4 border-t px-4 pt-3">
            <div
              className="flex flex-1 items-center justify-between gap-2"
              onPointerDownCapture={(e) => e.stopPropagation()}
            >
              {/* No label: the picker's value (Normal, Superset…) names itself, and
                  the space goes to a button text that says what it repeats. */}
              <div className="flex min-w-0 items-center">
                <SetStructurePicker
                  className="min-w-0 max-w-[13rem]"
                  value={localStructure}
                  onChange={(val) => {
                    setLocalStructure(val);
                    const base = loggedExercise.setStructure ?? 'normal';
                    const nextOverride = (val === base) ? null : val;
                    onUpdateSetStructureOverride(loggedExercise.id, nextOverride);
                  }}
                  disabled={isSavingParentLog}
                />
              </div>
              {canRepeatLast && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={onMarkDone}
                  disabled={isSavingParentLog}
                  aria-label={t(isReadOnly ? 'card.deloadDoneFor' : 'card.sameAsLastFor', { name: shown.name })}
                  className="h-9 shrink-0 rounded-full border-primary/30 bg-primary/10 px-3.5 text-[13px] font-medium text-primary hover:bg-primary/20 hover:text-primary"
                >
                  <History className="h-4 w-4" />
                  {t(isReadOnly ? 'card.deloadDone' : 'card.sameAsLast')}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {warmupOpen && (
        <WarmupModal loggedExercise={loggedExercise} onClose={() => setWarmupOpen(false)} />
      )}
    </div>
  );
}