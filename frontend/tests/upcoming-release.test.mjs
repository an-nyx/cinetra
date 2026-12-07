/* global process */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarFilters, filterEvents, groupReleaseEvents, releaseDay, releaseTimestamp } from '../src/lib/upcoming-calendar.ts';
import { nextCalendarUpdate, watchCalendarClock } from '../src/lib/upcoming-clock.ts';
import { isEpisodeReleased } from '../src/lib/release.ts';

// Upcoming shows the same release instant Home and the Watch Room use (the server's releaseAt).
let nextId = 1;
const release = (over = {}) => ({
  id: `300:${nextId++}`, tvmazeShowId: 300, episodeId: nextId, showId: 'rings', showName: 'The Rings of Power', posterURL: null, showStatus: 'watching',
  season: 3, number: 7, name: 'Episode 7', airDate: '2026-11-25', airTime: null, airTimestamp: null, runtime: 60, seasonPremiere: false,
  channel: 'Prime Video', streaming: true, scheduleSource: 'TVMaze', releaseAt: null, releaseSource: null, ...over,
});
const withTZ = (tz, fn) => {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
};

test('a documented manual time decides the day and time shown (fixture: Tue 18:00 Los Angeles = Wed 02:00Z)', () => withTZ('Europe/Paris', () => {
  const r = release({ releaseAt: '2026-11-25T02:00:00.000Z', releaseSource: 'manual_override' });
  assert.equal(releaseTimestamp(r), '2026-11-25T02:00:00.000Z');
  assert.equal(releaseDay(r), '2026-11-25', 'Paris: Wednesday 03:00');
  const [event] = groupReleaseEvents([r], new Date('2026-11-24T12:00:00Z'));
  assert.deepEqual([event.day, event.timestamp, event.manual, event.trackingFrom], ['2026-11-25', '2026-11-25T02:00:00.000Z', true, null]);
  withTZ('America/Los_Angeles', () => assert.equal(releaseDay(r), '2026-11-24', 'Los Angeles: Tuesday 18:00'));
}));

test('a verified TVMaze exact premiere: same instant as before', () => withTZ('Europe/Paris', () => {
  const r = release({ showId: 'gilded', season: 4, number: 4, airDate: '2026-11-22', airTime: '21:00', airTimestamp: '2026-11-23T02:00:00.000Z', releaseAt: '2026-11-23T02:00:00.000Z', releaseSource: 'tvmaze_exact' });
  const [event] = groupReleaseEvents([r], new Date('2026-11-22T12:00:00Z'));
  assert.deepEqual([event.day, event.timestamp, event.manual, event.trackingFrom], ['2026-11-23', '2026-11-23T02:00:00.000Z', false, null]);
}));

test('date-only schedule keeps its date, never gains a time, and says when Cinetra releases it', () => withTZ('Europe/Paris', () => {
  const r = release({ releaseAt: '2026-11-26T12:00:00.000Z', releaseSource: 'tvmaze_date_worldwide' });
  const [event] = groupReleaseEvents([r], new Date('2026-11-24T12:00:00Z'));
  assert.deepEqual([event.day, event.timestamp, event.trackingFrom], ['2026-11-25', null, '2026-11-26T12:00:00.000Z']);
}));

test('a past-dated release stays listed until Cinetra releases it, then disappears (Nocturne S01E06)', () => withTZ('Europe/Paris', () => {
  const r = release({ showId: 'nocturne', season: 1, number: 6, airDate: '2026-11-25', releaseAt: '2026-11-27T12:00:00.000Z', releaseSource: 'tmdb_date' });
  const kept = groupReleaseEvents([r], new Date('2026-11-27T11:59:00Z'));
  assert.equal(kept.length, 1, 'TVMaze day has passed, but Home has not released it yet');
  assert.equal(isEpisodeReleased(r, '2026-11-27T11:59:00Z'), false, 'Home agrees: not released');
  assert.equal(groupReleaseEvents([r], new Date('2026-11-27T12:00:00Z')).length, 0, 'released: no longer upcoming');
  assert.equal(isEpisodeReleased(r, '2026-11-27T12:00:00Z'), true);
  // Without a release instant (unverified numbering), past days drop exactly as before.
  assert.equal(groupReleaseEvents([release({ airDate: '2026-11-25' })], new Date('2026-11-27T11:59:00Z')).length, 0);
}));

for (const releaseSource of ['tvmaze_exact', 'manual_override']) {
  test(`${releaseSource} season premieres disappear from all filters at release`, () => withTZ('Europe/Paris', () => {
    const r = release({ number: 1, seasonPremiere: true, airDate: '2026-12-06', releaseAt: '2026-12-07T02:00:00.000Z', releaseSource });
    const at = Date.parse(r.releaseAt);
    for (const offset of [-1000, 0, 1000, 15 * 3_600_000 + 4 * 60_000]) {
      const now = new Date(at + offset);
      const events = groupReleaseEvents([r], now);
      assert.equal(isEpisodeReleased(r, now), offset >= 0);
      for (const filter of calendarFilters) {
        assert.equal(filterEvents(events, filter.id, now).length, offset < 0 ? 1 : 0, `${filter.label} at ${now.toISOString()}`);
      }
    }
  }));
}

test('a grouped card retains only the episodes that are still upcoming', () => withTZ('Europe/Paris', () => {
  const premiere = release({ number: 1, seasonPremiere: true, releaseAt: '2026-11-25T02:00:00.000Z', releaseSource: 'manual_override' });
  const followup = release({ number: 2, releaseAt: '2026-11-25T03:00:00.000Z', releaseSource: 'tvmaze_exact' });
  const releases = [premiere, followup];
  assert.deepEqual(groupReleaseEvents(releases, new Date('2026-11-25T01:59:59Z'))[0].episodes, releases);
  const now = new Date(premiere.releaseAt);
  const events = groupReleaseEvents(releases, now);
  assert.deepEqual(events[0].episodes, [followup]);
  assert.equal(events[0].timestamp, followup.releaseAt);
  assert.equal(events[0].manual, false);
  assert.deepEqual(filterEvents(events, 'premieres', now), []);
  assert.deepEqual(groupReleaseEvents(releases, new Date(followup.releaseAt)), []);
}));

test('an unverified provider air time keeps the existing local day cutoff', () => withTZ('Europe/Paris', () => {
  const r = release({ airTimestamp: '2026-11-25T02:00:00.000Z' });
  assert.equal(groupReleaseEvents([r], new Date('2026-11-25T17:00:00Z')).length, 1);
  assert.deepEqual(groupReleaseEvents([r], new Date('2026-11-25T23:00:00Z')), []);
}));

for (const [tz, airDate, at, dayStart, nextMidnight, hoursInDay] of [
  ['Europe/Paris', '2026-03-29', '2026-03-29T01:00:00Z', '2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z', 23],
  ['America/New_York', '2026-11-01', '2026-11-01T06:00:00Z', '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z', 25],
]) {
  test(`verified release and local midnight across the DST transition in ${tz}`, () => withTZ(tz, () => {
    const r = release({ airDate, releaseAt: at, releaseSource: 'tvmaze_exact' });
    const before = new Date(Date.parse(at) - 1000);
    assert.equal(releaseDay(r), airDate);
    assert.equal(groupReleaseEvents([r], before).length, 1);
    assert.equal(nextCalendarUpdate([r], before), Date.parse(at));
    assert.deepEqual(groupReleaseEvents([r], new Date(at)), []);
    assert.equal(nextCalendarUpdate([r], new Date(at)), Date.parse(nextMidnight));
    assert.equal(nextCalendarUpdate([], new Date(dayStart)) - Date.parse(dayStart), hoursInDay * 3_600_000);
  }));
}

test('the calendar clock updates at releases and catches up on PWA resume', t => {
  const at = Date.parse('2026-12-07T02:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: at - 1000 });
  const browser = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const releases = [0, 2000, 4000, 5000].map(offset => release({
    airDate: '2026-12-07', releaseAt: new Date(at + offset).toISOString(), releaseSource: 'tvmaze_exact',
  }));
  const updates = [];
  const stop = watchCalendarClock(releases, now => {
    updates.push([now.getTime(), groupReleaseEvents(releases, now).flatMap(event => event.episodes).length]);
  }, browser, page);
  try {
    assert.deepEqual(updates, [[at - 1000, 4]]);
    t.mock.timers.tick(1000);
    assert.deepEqual(updates.at(-1), [at, 3]);
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    t.mock.timers.tick(3000);
    assert.equal(updates.length, 2, 'no calendar work while hidden');
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    assert.deepEqual(updates.at(-1), [at + 3000, 2]);
    t.mock.timers.tick(1000);
    assert.deepEqual(updates.at(-1), [at + 4000, 1]);
    t.mock.timers.setTime(at + 6000);
    browser.dispatchEvent(new Event('pageshow'));
    assert.deepEqual(updates.at(-1), [at + 6000, 0]);
  } finally {
    stop();
  }
  page.dispatchEvent(new Event('visibilitychange'));
  browser.dispatchEvent(new Event('pageshow'));
  assert.equal(updates.length, 5, 'cleanup detaches resume listeners');
});
