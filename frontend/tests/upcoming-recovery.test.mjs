/* global process */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideUpcoming, releaseTimingPending, withSavedReleaseTimes } from '../src/lib/upcoming-recovery.ts';
import { groupReleaseEvents, pendingTrackingFrom } from '../src/lib/upcoming-calendar.ts';
import { readUpcomingCache, writeUpcomingCache, clearUpcomingCache } from '../src/lib/upcoming-cache.ts';

// Incomplete schedules right after a server restart (release times still loading): never saved, polled until
// complete, and shown with the pending shows' release times from the last complete schedule on this device.
const values = new Map();
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key), key: index => [...values.keys()][index] ?? null, get length() { return values.size; } };
const withTZ = (tz, fn) => { const previous = process.env.TZ; process.env.TZ = tz; try { return fn(); } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; } };

const release = (over = {}) => ({
  id: '66811:10', tvmazeShowId: 66811, episodeId: 10, showId: 'nocturne', showName: 'Nocturne', posterURL: null, showStatus: 'watching',
  season: 1, number: 10, name: 'No Good Deed', airDate: '2026-12-23', airTime: null, airTimestamp: null, runtime: 42, seasonPremiere: false,
  channel: 'Apple TV', streaming: true, scheduleSource: 'TVMaze', releaseAt: '2026-12-25T12:00:00.000Z', releaseSource: 'tmdb_date', ...over,
});
const night = (over = {}) => release({ id: '9002:2', tvmazeShowId: 9002, episodeId: 2, showId: 'night', showName: 'Night Desk', number: 2, name: 'E2', airDate: '2026-12-26', airTimestamp: '2026-12-27T02:00:00.000Z', releaseAt: '2026-12-27T02:00:00.000Z', releaseSource: 'tvmaze_exact', ...over });
const harbor = (over = {}) => release({ id: '9003:7', tvmazeShowId: 9003, episodeId: 7, showId: 'harbor', showName: 'Harbor Lights', number: 7, name: 'E7', airDate: '2026-12-31', releaseAt: '2027-01-01T12:00:00.000Z', releaseSource: 'tvmaze_date_worldwide', ...over });
const schedule = (releases, over = {}) => ({ status: 'ready', source: 'TVMaze', generatedAt: '2026-12-25T10:19:20Z', stale: false, releases, returningTba: [], needsReview: [], unavailable: [], coverage: {}, ...over });
const pendingShow = (showId, over = {}) => ({ showId, showName: showId === 'nocturne' ? 'Nocturne' : showId === 'harbor' ? 'Harbor Lights' : showId, posterURL: null, showStatus: 'watching', ...over });
const NOW = new Date('2026-12-25T10:20:00Z');

// The saved (complete) schedule from before the restart, and the incomplete one the restarted server sends: the
// pending shows' releases are listed without release times (Nocturne S01E10 included, although its TVMaze day passed).
const saved = schedule([release(), night(), harbor()], { generatedAt: '2026-12-24T22:00:00Z' });
const incomplete = schedule([release({ releaseAt: null, releaseSource: null }), night(), harbor({ releaseAt: null, releaseSource: null })], { releaseTimingPending: true, releaseTimingPendingShows: [pendingShow('nocturne'), pendingShow('harbor')] });

test('older servers (no flag) and complete schedules are used as before', () => {
  assert.equal(releaseTimingPending(schedule([])), false);
  const complete = schedule([night()]);
  assert.deepEqual(decideUpcoming(complete, saved), { schedule: complete, cached: false, error: '', persist: true, keepPolling: false });
  const refreshing = schedule([night()], { refreshing: true });
  assert.deepEqual(decideUpcoming(refreshing, saved), { schedule: refreshing, cached: false, error: '', persist: false, keepPolling: true });
  assert.equal(withSavedReleaseTimes(complete, saved), complete);
});

test('provider outages keep the saved schedule and do not poll unless the server is refreshing (unchanged)', () => {
  const outage = schedule([night()], { stale: true });
  const decision = decideUpcoming(outage, saved);
  assert.equal(decision.schedule, saved);
  assert.deepEqual([decision.cached, decision.persist, decision.keepPolling, decision.error], [true, false, false, 'Some TV sources are unavailable; showing the saved schedule.']);
});

test('incomplete with a saved schedule: pending shows gain their saved release times, nothing is saved, polling continues', () => {
  const decision = decideUpcoming(incomplete, saved);
  assert.deepEqual([decision.cached, decision.persist, decision.keepPolling, decision.error], [true, false, true, '']);
  const byId = new Map(decision.schedule.releases.map(r => [r.id, r]));
  assert.equal(byId.get('66811:10')?.releaseAt, '2026-12-25T12:00:00.000Z', 'Nocturne S01E10 completed from the saved schedule');
  assert.equal(byId.get('9003:7')?.releaseAt, '2027-01-01T12:00:00.000Z', 'Harbor Lights E7 too');
  assert.equal(byId.get('9002:2'), incomplete.releases[1], 'complete shows keep the server data');
  assert.deepEqual(decision.schedule.releases.map(r => r.id), incomplete.releases.map(r => r.id), 'same entries and order as the server');
  assert.equal(decision.schedule.releaseTimingPending, true, 'still marked incomplete');
});

test('first-time visitor (no saved schedule): the incomplete server schedule is shown as is, polled, not saved', () => {
  const decision = decideUpcoming(incomplete, null);
  assert.deepEqual([decision.schedule, decision.cached, decision.persist, decision.keepPolling], [incomplete, false, false, true]);
  withTZ('Europe/Madrid', () => assert.equal(groupReleaseEvents(incomplete.releases, NOW).find(e => e.showId === 'nocturne'), undefined, 'a past-dated entry without a release time is dropped, as before'));
});

test('nothing is ever added from the saved schedule: removed and complete shows follow the server', () => {
  const removed = release({ id: '7777:1', showId: 'removed', showName: 'Removed Show', airDate: '2026-12-26', releaseAt: '2026-12-27T12:00:00.000Z' });
  const stalerNight = night({ releaseAt: '2026-12-28T12:00:00.000Z' });
  const nightUntimed = schedule([night({ releaseAt: null, releaseSource: null })], { releaseTimingPending: true, releaseTimingPendingShows: [pendingShow('nocturne')] });
  const merged = withSavedReleaseTimes(nightUntimed, schedule([removed, stalerNight, release()]));
  assert.deepEqual(merged.releases.map(r => [r.id, r.releaseAt]), [['9002:2', null]], 'a non-pending show is never patched; removed shows and entries the server no longer lists never come back');
});

test('the release boundary still applies to completed entries', () => {
  const later = new Date('2026-12-25T12:00:00.000Z');
  withTZ('Europe/Madrid', () => {
    const shown = withSavedReleaseTimes(incomplete, saved);
    const event = groupReleaseEvents(shown.releases, NOW).find(e => e.showId === 'nocturne');
    assert.equal(pendingTrackingFrom(event, NOW), '2026-12-25T12:00:00.000Z', 'Home shows the same note as before the restart');
    assert.equal(groupReleaseEvents(shown.releases, later).find(e => e.showId === 'nocturne'), undefined, 'and drops it at the boundary');
  });
});

test('a changed TVMaze date is never patched with the old release time; show details come from the server', () => {
  const moved = schedule([release({ releaseAt: null, releaseSource: null, airDate: '2026-12-22', showStatus: 'dropped', showName: 'Nocturne (renamed)' })], { releaseTimingPending: true, releaseTimingPendingShows: [pendingShow('nocturne')] });
  const merged = withSavedReleaseTimes(moved, saved);
  assert.deepEqual([merged.releases[0].releaseAt, merged.releases[0].showStatus, merged.releases[0].showName], [null, 'dropped', 'Nocturne (renamed)']);
  const sameDate = schedule([release({ releaseAt: null, releaseSource: null, showStatus: 'dropped' })], { releaseTimingPending: true, releaseTimingPendingShows: [pendingShow('nocturne')] });
  const completed = withSavedReleaseTimes(sameDate, saved).releases[0];
  assert.deepEqual([completed.releaseAt, completed.showStatus], ['2026-12-25T12:00:00.000Z', 'dropped'], 'completed entries keep the current status');
});

test('incomplete schedules are never saved; saved schedules stay separated by account and clear on logout', async () => {
  localStorage.setItem('Authorization', 'token-a');
  await writeUpcomingCache('tv', saved);
  const decision = decideUpcoming(incomplete, await readUpcomingCache('tv'));
  if (decision.persist) await writeUpcomingCache('tv', incomplete);
  assert.deepEqual(await readUpcomingCache('tv'), saved, 'a reload during an incomplete startup still finds the complete schedule');
  localStorage.setItem('Authorization', 'token-b'); // another account on this device
  const other = await readUpcomingCache('tv');
  assert.equal(other, null);
  assert.equal(decideUpcoming(incomplete, other).schedule, incomplete, "never another account's saved schedule");
  clearUpcomingCache();
  localStorage.setItem('Authorization', 'token-a');
  assert.equal(await readUpcomingCache('tv'), null, 'logout cleared it');
});
