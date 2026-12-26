/** What a logged session is, from the muscle groups of its performed exercises. Pure. */
export type SessionKind = 'strength' | 'cardio' | 'other';

/** Cardio and Other (the sauna is one) never give hard sets. An exercise with no group counts as strength. */
export const givesHardSets = (muscleGroup: unknown): boolean => muscleGroup !== 'Cardio' && muscleGroup !== 'Other';

/** `exercises` is the stored list of a log; a planned exercise (`performed === false`) does not count. */
export function sessionKind(exercises: unknown): SessionKind {
  const groups = (Array.isArray(exercises) ? exercises : [])
    .filter((ex): ex is Record<string, unknown> => typeof ex === 'object' && ex !== null && ex.performed !== false)
    .map(ex => ex.muscleGroup);
  if (groups.some(givesHardSets)) return 'strength';
  return groups.includes('Cardio') ? 'cardio' : 'other';
}
