/**
 * The id of a workout session, which is the id of its log document. The first
 * session of a day is the day ("YYYY-MM-DD"); a later one is the day plus "_2"
 * to "_5". So plain string order is session order. Pure, with no Firestore import.
 */
import { isRealYmd } from '@/lib/mcp/week';

/** The most sessions a writer may create on one day. Set to 1 to stop new ones; stored ones still read. */
export const MAX_SESSIONS_PER_DAY = 5;
/** The highest session number an id may hold, and so the bound of every read. Never lower it. */
export const MAX_SESSION_SEQ = 5;

export type SessionIdParts = { day: string; seq: number };

/** The day and number of a session id, or null when the value is not one. */
export function parseSessionId(id: unknown): SessionIdParts | null {
  if (typeof id !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:_(\d))?$/.exec(id);
  if (!match || !isRealYmd(match[1])) return null;
  const seq = match[2] === undefined ? 1 : Number(match[2]);
  if (match[2] !== undefined && (seq < 2 || seq > MAX_SESSION_SEQ)) return null;
  return { day: match[1], seq };
}

export function buildSessionId(day: string, seq: number): string {
  if (!isRealYmd(day) || !Number.isInteger(seq) || seq < 1 || seq > MAX_SESSION_SEQ) throw new Error('bad_session_id');
  return seq === 1 ? day : `${day}_${seq}`;
}

/** The calendar day of a session id; a value that is not one is returned as it is. */
export const sessionDay = (id: string): string => parseSessionId(id)?.day ?? id;

/** Sort order of sessions: by day, then by number. */
export const compareSessionIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The id of a new session on `day`, or null at the limit. It follows the highest
 * number of the day, so a deleted session does not free a lower one.
 */
export function nextSessionId(day: string, existingIds: string[], limit: number = MAX_SESSIONS_PER_DAY): string | null {
  const taken = existingIds.map(parseSessionId).flatMap(p => (p && p.day === day ? [p.seq] : []));
  const seq = Math.max(0, ...taken) + 1;
  return seq <= Math.min(limit, MAX_SESSION_SEQ) ? buildSessionId(day, seq) : null;
}

const idOf = (log: { id?: string; date?: string }): string => log.id || log.date || '';

/** The logs of the sessions before `beforeId`, newest first. */
export function sessionsBefore<T extends { id?: string; date?: string }>(logs: T[], beforeId: string): T[] {
  return logs
    .filter(log => compareSessionIds(idOf(log), beforeId) < 0)
    .sort((a, b) => compareSessionIds(idOf(b), idOf(a)));
}

/** Every id a day can hold, in session order. */
export const sessionIdsOfDay = (day: string): string[] =>
  Array.from({ length: MAX_SESSION_SEQ }, (_, i) => buildSessionId(day, i + 1));

/** The session to open: `wanted` when the day has it, else the last one; null with no session. */
export function pickSession(ids: string[], wanted: string | null): string | null {
  if (wanted !== null && ids.includes(wanted)) return wanted;
  return [...ids].sort(compareSessionIds).pop() ?? null;
}

/** A second or later session that is not stored: its first save has to take its number on the server. */
export const isUnstoredLaterSession = (id: string, storedIds: string[]): boolean =>
  (parseSessionId(id)?.seq ?? 1) > 1 && !storedIds.includes(id);

/**
 * The session buttons of `day` and whether "+" shows. `openId` is the session on
 * screen: a new unsaved one has its button too. One session alone has no button.
 */
export function sessionRow(
  day: string,
  storedIds: string[],
  openId: string | null,
  limit: number = MAX_SESSIONS_PER_DAY,
): { buttons: string[]; canAdd: boolean } {
  const stored = storedIds.filter(id => sessionDay(id) === day);
  const unsaved = stored.length > 0 && openId !== null && sessionDay(openId) === day && isUnstoredLaterSession(openId, stored);
  const ids = (unsaved ? [...stored, openId as string] : stored).sort(compareSessionIds);
  return {
    buttons: ids.length > 1 ? ids : [],
    canAdd: !unsaved && stored.length > 0 && nextSessionId(day, stored, limit) !== null,
  };
}

export type SessionRoutine = { routineId?: string | null; routineName?: string | null };

/**
 * One label per session, in the order given: the current name of its routine (the
 * stored one when the routine is gone), or `fallback(position)` with no routine.
 * A repeated name gets its count from the second one on ("Cardio", "Cardio 2").
 */
export function sessionLabels(
  sessions: SessionRoutine[],
  routines: Array<{ id: string; name: string }>,
  fallback: (position: number) => string,
): string[] {
  const seen = new Map<string, number>();
  return sessions.map((session, i) => {
    const name = routines.find(r => r.id === session.routineId)?.name ?? session.routineName;
    if (!name) return fallback(i + 1);
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} ${count}`;
  });
}

/**
 * The id a new session of `day` is written under, or null when the day is full.
 * A stored session that shares a row id is this one: an earlier try reached the
 * server and its reply was lost. Any other stored session is never written over.
 */
export function claimSessionId(
  day: string,
  stored: Array<{ id: string; exercises?: Array<{ id?: string }> }>,
  rowIds: string[],
): string | null {
  const rows = new Set(rowIds);
  const own = stored.find(s => (s.exercises ?? []).some(ex => ex.id !== undefined && rows.has(ex.id)));
  return own ? own.id : nextSessionId(day, stored.map(s => s.id));
}
