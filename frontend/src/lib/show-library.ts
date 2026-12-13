import type { ShowType } from '../types/index';

export type PersonalStatus = NonNullable<ShowType['status']> | 'none';
export type LibraryFilters = {
  favoriteFilter?: 'favorite' | 'notFavorite';
  completeFilter?: 'completed' | 'notCompleted';
  statusFilter?: PersonalStatus;
  sortBy?: 'nameAsc' | 'nameDesc' | 'dateNewest' | 'dateOldest' | 'updatedNewest' | 'updatedOldest';
};

/** Explicit status wins over the historical completed flag. */
export const personalStatus = (show: Pick<ShowType, 'status' | 'completed'>): PersonalStatus => show.status || (show.completed ? 'completed' : 'none');
export const personalStatusLabels: Record<PersonalStatus, string> = { watching: 'Watching', completed: 'Completed', dropped: 'Dropped', planned: 'Planned', paused: 'Paused', none: 'No status selected' };
export const personalStatusColors: Partial<Record<PersonalStatus, string>> = { watching: '#557da8', completed: '#5c9775', dropped: '#a75d60' };

const time = (value: string | null | undefined) => { const t = value ? Date.parse(value) : NaN; return Number.isNaN(t) ? 0 : t; };
/** The user's latest own activity on a show; older servers without it fall back to when the show was added. */
export const activityTime = (show: Pick<ShowType, 'lastActivityAt' | 'createdAt'>) => time(show.lastActivityAt) || time(show.createdAt);

/**
 * The latest activity time seen per show, from any source (the library list, tracking reads, confirmed saves, edits).
 * It only ever moves forward, so a response that started before a newer save can never move a card back.
 */
export function createActivityLog() {
  const latest = new Map<string, number>();
  const note = (id: string, value: string | null | undefined) => { const t = time(value); if (t > (latest.get(id) ?? 0)) latest.set(id, t); };
  return {
    note,
    observe(shows: readonly Pick<ShowType, 'id' | 'lastActivityAt'>[], tracking: readonly { showId: string; lastActivityAt?: string | null }[] = []) {
      for (const show of shows) note(show.id, show.lastActivityAt);
      for (const row of tracking) note(row.showId, row.lastActivityAt);
    },
    time: (show: Pick<ShowType, 'id' | 'lastActivityAt' | 'createdAt'>) => Math.max(latest.get(show.id) ?? 0, activityTime(show)),
  };
}

/**
 * Newest activity first; equal times by newest added, then by id, so the order never depends on input order. Keys
 * are computed once per sort (not per comparison), so re-sorting after every confirmed save stays cheap.
 */
const byActivity = (shows: ShowType[], activity: (show: ShowType) => number) => {
  const keys = new Map(shows.map(show => [show.id, [activity(show), time(show.createdAt)] as const]));
  return (a: ShowType, b: ShowType) => {
    const [aActive, aAdded] = keys.get(a.id)!, [bActive, bAdded] = keys.get(b.id)!;
    return (bActive - aActive) || (bAdded - aAdded) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
};

export function filterAndSortShows(shows: ShowType[], search: string, filters: LibraryFilters, activity: (show: ShowType) => number = activityTime): ShowType[] {
  const filtered = shows.filter(show => {
    if (!show.name.toLowerCase().includes(search.toLowerCase())) return false;
    if (filters.favoriteFilter === 'favorite' && !show.favorite) return false;
    if (filters.favoriteFilter === 'notFavorite' && show.favorite) return false;
    const status = personalStatus(show);
    if (filters.completeFilter === 'completed' && status !== 'completed') return false;
    if (filters.completeFilter === 'notCompleted' && status === 'completed') return false;
    if (filters.statusFilter && status !== filters.statusFilter) return false;
    return true;
  });
  const newest = filters.sortBy === 'updatedNewest' || filters.sortBy === 'updatedOldest' ? byActivity(filtered, activity) : null;
  return filtered.sort((a, b) => {
    switch (filters.sortBy) {
    case 'nameAsc': return a.name.localeCompare(b.name);
    case 'nameDesc': return b.name.localeCompare(a.name);
    case 'dateNewest': return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    case 'dateOldest': return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    // "Updated" is the user's own latest activity, never a background row change (updatedAt). Oldest is the exact reverse.
    case 'updatedNewest': return newest!(a, b);
    case 'updatedOldest': return newest!(b, a);
    default: return 0;
    }
  });
}

// ---- Server rows merged into page state ---------------------------------------------------------------------------
// Every write bumps the row's updatedAt on the server, so it orders rows from any read or save. A row on screen is only
// replaced by a strictly newer one: a read that started before a save (or another device's older answer) can never
// bring an older status back, and an optimistic edit (same updatedAt) stays until its save answers.
const rowVersion = (row: { updatedAt?: string | null } | undefined) => Date.parse(row?.updatedAt ?? '') || 0;
export const mergeShowRow = <T extends { updatedAt?: string | null }>(current: T | undefined, incoming: T): T => current && rowVersion(incoming) <= rowVersion(current) ? current : incoming;
/** A full library read: the server's rows (so additions and deletions apply), never older than the rows shown. */
export function mergeShowRows<T extends { id: string; updatedAt?: string | null }>(current: T[], incoming: T[]): T[] {
  const shown = new Map(current.map(row => [row.id, row]));
  return incoming.map(row => mergeShowRow(shown.get(row.id), row));
}
/**
 * One server row (save answer, reconciliation poll, reread) merged into a list; the same list when nothing changed.
 * `force`: a read made after a failed save is the truth even at the same version (it replaces the local rollback).
 */
export function replaceShowRow<T extends { id: string; updatedAt?: string | null }>(rows: T[], incoming: T, force = false): T[] {
  const index = rows.findIndex(row => row.id === incoming.id);
  const next = index < 0 ? undefined : force ? incoming : mergeShowRow(rows[index], incoming);
  return !next || next === rows[index] ? rows : rows.map((row, i) => i === index ? next : row);
}

/** A confirmed server row from the Watch Room, so every list on screen (page, floating search) shows it too. */
const SHOW_ROW_EVENT = 'cinetra:show-row';
export const publishShowRow = (row: ShowType) => window.dispatchEvent(new CustomEvent<ShowType>(SHOW_ROW_EVENT, { detail: row }));
export function onShowRow(listener: (row: ShowType) => void) {
  const handler = (event: Event) => { const row = (event as CustomEvent<ShowType>).detail; if (row?.id) listener(row); };
  window.addEventListener(SHOW_ROW_EVENT, handler);
  return () => window.removeEventListener(SHOW_ROW_EVENT, handler);
}
