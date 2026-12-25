import type { UpcomingSchedule } from "../services/show.service";

/**
 * Incomplete TV schedules (server `releaseTimingPending`): the first minutes after a server restart, while some shows'
 * release times are still loading. Such a schedule is never saved and the page keeps polling (within the hook's usual
 * bound) until the server answers with a complete one. Older servers never send the flag: always complete.
 */
export const releaseTimingPending = (schedule: Pick<UpcomingSchedule, "releaseTimingPending">) => schedule.releaseTimingPending === true;

/**
 * The schedule to show while the server's is incomplete. Only releases of shows the server lists as pending (all in
 * the user's current library) borrow from the last complete schedule saved on this device: a release the server lists
 * without a release time gains the saved one when the saved copy is the same TVMaze episode on the same date. Nothing
 * is ever added from the saved schedule, so shows no longer in the library, complete shows and changed dates always
 * follow the server. The page's usual release-boundary filtering still applies to the result (a saved release time
 * that has passed drops the entry, as for any past-dated release).
 */
export function withSavedReleaseTimes(data: UpcomingSchedule, saved: UpcomingSchedule | null): UpcomingSchedule {
  if (!releaseTimingPending(data) || !saved) return data;
  const pending = new Set((data.releaseTimingPendingShows ?? []).map(show => show.showId));
  if (!pending.size) return data;
  const savedById = new Map(saved.releases.filter(release => pending.has(release.showId)).map(release => [release.id, release]));
  let changed = false;
  const releases = data.releases.map(release => {
    const prior = pending.has(release.showId) && !release.releaseAt ? savedById.get(release.id) : undefined;
    if (!prior?.releaseAt || prior.airDate !== release.airDate) return release;
    changed = true;
    return { ...release, releaseAt: prior.releaseAt, releaseSource: prior.releaseSource ?? null };
  });
  return changed ? { ...data, releases } : data;
}

export type UpcomingDecision = { schedule: UpcomingSchedule; cached: boolean; error: string; persist: boolean; keepPolling: boolean };

/**
 * What the page does with one server answer, given the last complete schedule saved on this device (or null).
 * The hook polls within its usual bound; an incomplete answer when that bound is reached is re-asked when the page
 * becomes visible again (useUpcomingSchedule), never by an open-ended timer.
 * - Provider outage (stale/unavailable) with a saved schedule: show the saved one, as before; poll only while the
 *   server is still refreshing (never hammer failing providers).
 * - Incomplete (release times still loading): show the server's schedule completed from the saved one, never save it,
 *   keep polling.
 * - Complete: show and save it (when final), as before.
 */
export function decideUpcoming(data: UpcomingSchedule, saved: UpcomingSchedule | null): UpcomingDecision {
  if (saved && (data.stale || data.unavailable.length > 0)) {
    return { schedule: saved, cached: true, error: "Some TV sources are unavailable; showing the saved schedule.", persist: false, keepPolling: !!data.refreshing };
  }
  if (releaseTimingPending(data)) {
    return { schedule: withSavedReleaseTimes(data, saved), cached: !!saved, error: "", persist: false, keepPolling: true };
  }
  return { schedule: data, cached: false, error: "", persist: !data.refreshing && !data.stale && data.unavailable.length === 0, keepPolling: !!data.refreshing };
}
