/* global process */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarFilters, dateTimeLabel, filterEvents, groupReleaseEvents, pendingTrackingFrom, releaseDay, releaseTimestamp } from '../src/lib/upcoming-calendar.ts';
import { nextCalendarUpdate, releasedSince, watchCalendarClock } from '../src/lib/upcoming-clock.ts';
import { isEpisodeReleased } from '../src/lib/release.ts';
import { createReleaseRefresh, RELEASE_REFRESH_DELAYS_MS, trackingBehind } from '../src/lib/release-refresh.ts';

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

// ---------------------------------------------------------------------------------------------------------------
// Home "Coming soon": a listed past day says when Cinetra releases it ("Available to track from"), in local time.
// Fixture modelled on Nocturne S01E10: TVMaze date-only 2026-12-23, TMDB 2026-12-24 → tmdb_date 2026-12-25T12:00Z.
// The rule is generic (any series, any date-only source); the four zones span UTC-11 to UTC+14.
const PENDING_ZONES = {
  'Europe/Madrid': 'Fri, Dec 25, 1:00 PM',
  'America/Los_Angeles': 'Fri, Dec 25, 4:00 AM',
  'Pacific/Kiritimati': 'Sat, Dec 26, 2:00 AM',
  'Pacific/Pago_Pago': 'Fri, Dec 25, 1:00 AM',
};
const spaces = value => value.replace(/[\u202f\u00a0]/g, ' ');
const lagging = (over = {}) => release({ showId: 'lagging', showName: 'Lagging Dates', season: 1, number: 10, airDate: '2026-12-23', channel: 'Apple TV', releaseAt: '2026-12-25T12:00:00.000Z', releaseSource: 'tmdb_date', ...over });

for (const [zone, label] of Object.entries(PENDING_ZONES)) {
  test(`Home: a passed air date still waiting for Cinetra shows "Available to track from" until releaseAt (${zone})`, () => withTZ(zone, () => {
    const r = lagging();
    const before = new Date('2026-12-24T21:00:00Z');
    const [event] = groupReleaseEvents([r], before);
    assert.equal(event.day, '2026-12-23', 'the original air date stays the card\'s day');
    assert.equal(pendingTrackingFrom(event, before), '2026-12-25T12:00:00.000Z');
    assert.equal(spaces(dateTimeLabel(pendingTrackingFrom(event, before), 'en-US')), label, 'local date and time of the release instant');
    assert.equal(isEpisodeReleased(r, before), false, 'availability is unchanged: still not released');
    // One millisecond before the boundary: still listed with the note.
    const last = new Date('2026-12-25T11:59:59.999Z');
    const [still] = groupReleaseEvents([r], last);
    assert.equal(pendingTrackingFrom(still, last), '2026-12-25T12:00:00.000Z');
    // The calendar clock wakes exactly at releaseAt (no later), so Home updates on time.
    assert.equal(nextCalendarUpdate([r], before), Math.min(Date.parse(r.releaseAt), nextMidnight(before)));
    assert.equal(nextCalendarUpdate([r], last), Date.parse(r.releaseAt));
    // At the boundary: gone from Coming soon, released everywhere, and the note can no longer apply.
    const at = new Date('2026-12-25T12:00:00.000Z');
    assert.deepEqual(groupReleaseEvents([r], at), []);
    assert.equal(isEpisodeReleased(r, at), true);
    assert.equal(pendingTrackingFrom(event, at), null);
  }));
}

test('Home: no note while the air day has not passed on the viewer\'s calendar (date-only release on a later day)', () => {
  // Any series: a TVMaze date-only worldwide release on 2026-12-25, released in Cinetra at 2026-12-26T12:00Z.
  const r = release({ showId: 'streamer', airDate: '2026-12-25', releaseAt: '2026-12-26T12:00:00.000Z', releaseSource: 'tvmaze_date_worldwide' });
  withTZ('Europe/Madrid', () => {
    const now = new Date('2026-12-24T21:00:00Z');
    const [event] = groupReleaseEvents([r], now);
    assert.equal(event.trackingFrom, '2026-12-26T12:00:00.000Z', 'Upcoming keeps its existing note');
    assert.equal(pendingTrackingFrom(event, now), null, 'future day: Home shows the date only, as before');
    const today = new Date('2026-12-25T10:00:00Z');
    assert.equal(pendingTrackingFrom(groupReleaseEvents([r], today)[0], today), null, 'its own day ("Today"): not passed yet');
    const after = new Date('2026-12-25T23:30:00Z'); // 00:30 on Dec 26 in Madrid
    assert.equal(pendingTrackingFrom(groupReleaseEvents([r], after)[0], after), '2026-12-26T12:00:00.000Z', 'day passed, not released: note');
  });
  withTZ('Pacific/Kiritimati', () => {
    const now = new Date('2026-12-24T21:00:00Z'); // Dec 25 11:00 local: the air day is today
    assert.equal(pendingTrackingFrom(groupReleaseEvents([r], now)[0], now), null);
  });
});

test('Home: verified and unverified schedules never get the note', () => withTZ('Europe/Madrid', () => {
  const now = new Date('2026-12-24T21:00:00Z');
  for (const releaseSource of ['tvmaze_exact', 'manual_override']) {
    const r = release({ airDate: '2026-12-24', airTimestamp: '2026-12-25T02:00:00.000Z', releaseAt: '2026-12-25T02:00:00.000Z', releaseSource });
    const [event] = groupReleaseEvents([r], now);
    assert.equal(pendingTrackingFrom(event, now), null, `${releaseSource}: its exact time is already shown`);
  }
  // Unverified numbering (no releaseAt): a past day is dropped exactly as before, so there is nothing to annotate.
  assert.deepEqual(groupReleaseEvents([release({ airDate: '2026-12-23' })], now), []);
  // Malformed input never produces a note.
  assert.equal(pendingTrackingFrom({ day: '2026-12-23', trackingFrom: 'not a date' }, now), null);
  assert.equal(pendingTrackingFrom({ day: '2026-12-23', trackingFrom: null }, now), null);
}));

test('Home: several waiting episodes of one show on one past day show the latest release instant', () => withTZ('Europe/Madrid', () => {
  const now = new Date('2026-12-24T21:00:00Z');
  const events = groupReleaseEvents([
    lagging({ number: 9, releaseAt: '2026-12-25T06:00:00.000Z', releaseSource: 'tvmaze_date_local' }),
    lagging({ number: 10 }),
  ], now);
  assert.equal(events.length, 1);
  assert.equal(pendingTrackingFrom(events[0], now), '2026-12-25T12:00:00.000Z');
}));

test('Home re-reads tracking once a listed release passes, and only then', () => {
  const releases = [lagging(), release({ releaseAt: null }), release({ releaseAt: 'not a date' })];
  const readAt = Date.parse('2026-12-24T21:00:00Z');
  assert.equal(releasedSince(releases, readAt, new Date('2026-12-25T11:59:59.999Z')), false);
  assert.equal(releasedSince(releases, readAt, new Date('2026-12-25T12:00:00.000Z')), true, 'at the boundary');
  assert.equal(releasedSince(releases, readAt, new Date('2026-12-26T08:00:00Z')), true, 'after a suspended tab wakes up');
  assert.equal(releasedSince(releases, Date.parse('2026-12-25T12:00:02Z'), new Date('2026-12-25T12:00:05Z')), false, 'already re-read after it');
  assert.equal(releasedSince([], readAt, new Date('2027-01-01T00:00:00Z')), false);
});

function nextMidnight(now) { const d = new Date(now); d.setHours(24, 0, 0, 0); return d.getTime(); }

// ---------------------------------------------------------------------------------------------------------------
// Release-boundary refresh: bounded attempts at +2/+10/+30/+120 s from the start of a sequence, one at a time.
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
function fakeClock(start = 0) {
  let t = start, seq = 0;
  const timers = [];
  return {
    now: () => t,
    setTimer: (run, ms) => { const id = ++seq; timers.push({ id, at: t + ms, run }); return id; },
    clearTimer: id => { const i = timers.findIndex(x => x.id === id); if (i >= 0) timers.splice(i, 1); },
    pending: () => timers.length,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift(); t = next.at; next.run(); await flush();
      }
      t = end; await flush();
    },
  };
}
/**
 * A Home stand-in. The device passes the release at t = 0 (when the test requests it); the server releases it at
 * `serverAt`. A shown read reflects the release only if it started at or after `serverAt`; `behind()` is derived from
 * the last read actually shown, exactly like trackingBehind() on Home's tracking. Each read answers after `duration`.
 */
function harness({ outcomes = [], duration = 0, serverAt = 0 } = {}) {
  const clock = fakeClock();
  const reads = [];
  let inFlight = 0, overlap = false, server = serverAt, shownFrom = -Infinity;
  const state = { healthy: true };
  const refresh = createReleaseRefresh({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    behind: () => shownFrom < server,
    healthy: () => state.healthy,
    read: () => {
      const startedAt = clock.now();
      reads.push(startedAt);
      if (++inFlight > 1) overlap = true;
      const outcome = outcomes.length ? outcomes.shift() : 'shown';
      return new Promise((resolve, reject) => clock.setTimer(() => {
        inFlight--;
        if (outcome === 'throw') { state.healthy = false; reject(new Error('network')); return; }
        if (outcome === 'failed') { state.healthy = false; resolve(false); return; }
        if (outcome === 'skipped') { resolve(false); return; } // a save was in flight: nothing read, nothing shown
        state.healthy = true; shownFrom = Math.max(shownFrom, startedAt); resolve(true);
      }, duration));
    },
  });
  return {
    clock, reads, refresh, state, overlap: () => overlap,
    /** Another Home load (e.g. after a save elsewhere) succeeded now. */
    externalLoad: () => { state.healthy = true; shownFrom = clock.now(); },
  };
}

test('release refresh: the normal case is exactly one read, 2 s after the release', async () => {
  const h = harness();
  h.refresh.request('release');
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [2_000]);
  assert.equal(h.refresh.active, false);
  assert.equal(h.clock.pending(), 0, 'nothing left scheduled: no polling');
});

test('release refresh: attempts are measured from the start of the sequence and stop after four', async () => {
  const h = harness({ serverAt: Infinity });
  h.refresh.request('release');
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [...RELEASE_REFRESH_DELAYS_MS], '+2 s, +10 s, +30 s, +120 s');
  assert.equal(h.clock.pending(), 0);
});

test('release refresh: a slow read never overlaps the next attempt; the schedule stays anchored to the start', async () => {
  const h = harness({ serverAt: Infinity, duration: 9_000 });
  h.refresh.request('release');
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [2_000, 11_000, 30_000, 120_000], 'the second attempt waits for the first read (2 s + 9 s); the others keep their offsets');
  assert.equal(h.overlap(), false);
});

for (const [name, options] of [
  ['a network failure', { outcomes: ['throw'] }],
  ['a failed read', { outcomes: ['failed'] }],
  ['a read skipped during an active save', { outcomes: ['skipped'] }],
  ['a pre-release answer (server clock 5 s behind)', { serverAt: 5_000 }],
]) {
  test(`release refresh: recovers from ${name} at the next attempt`, async () => {
    const h = harness(options);
    h.refresh.request('release');
    await h.clock.advance(10 * 60_000);
    assert.deepEqual(h.reads, [2_000, 10_000]);
    assert.equal(h.refresh.active, false);
    assert.equal(h.clock.pending(), 0);
  });
}

test('release refresh: server clock 45 s behind recovers at the last attempt; a skip during a save is never lost', async () => {
  const h = harness({ serverAt: 45_000 });
  h.refresh.request('release');
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [2_000, 10_000, 30_000, 120_000]);
  const saving = harness({ outcomes: ['skipped', 'skipped', 'skipped'] });
  saving.refresh.request('release');
  await saving.clock.advance(10 * 60_000);
  assert.deepEqual(saving.reads, [2_000, 10_000, 30_000, 120_000], 'skipped three times, shown at the fourth attempt');
  assert.equal(saving.refresh.active, false);
});

test('release refresh: simultaneous releases share one sequence; a release during a sequence is confirmed once', async () => {
  const h = harness();
  for (let i = 0; i < 5; i++) h.refresh.request('release');
  await h.clock.advance(60_000);
  assert.deepEqual(h.reads, [2_000], 'five releases at one instant: one read');

  // Requested while a sequence runs, before its successful read starts: covered by that read.
  const g = harness({ outcomes: ['failed'] });
  g.refresh.request('release');
  await g.clock.advance(5_000);
  g.refresh.request('release');
  await g.clock.advance(10 * 60_000);
  assert.deepEqual(g.reads, [2_000, 10_000], 'no extra sequence');

  // Requested while the confirming read is already in flight: exactly one more read, then idle.
  const k = harness({ duration: 3_000 });
  k.refresh.request('release');
  await k.clock.advance(3_000);
  k.refresh.request('release');
  await k.clock.advance(10 * 60_000);
  assert.deepEqual(k.reads, [2_000, 7_000]);
  assert.equal(k.clock.pending(), 0);
});

test('release refresh: stop() (Home unmounts) cancels pending attempts and an in-flight read schedules nothing', async () => {
  const h = harness({ serverAt: Infinity });
  h.refresh.request('release');
  await h.clock.advance(5_000);
  h.refresh.stop();
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [2_000]);
  assert.equal(h.clock.pending(), 0);
  h.refresh.request('release');
  h.refresh.request('recheck');
  await h.clock.advance(60_000);
  assert.deepEqual(h.reads, [2_000], 'a stopped refresh never starts again');

  const slow = harness({ serverAt: Infinity, duration: 4_000 });
  slow.refresh.request('release');
  await slow.clock.advance(3_000);
  slow.refresh.stop();
  await slow.clock.advance(10 * 60_000);
  assert.deepEqual(slow.reads, [2_000]);
  assert.equal(slow.clock.pending(), 0);
});

test('release refresh: repeated wake-ups cannot loop (at most one sequence per cooldown, only while behind)', async () => {
  const h = harness({ serverAt: 650_000 }); // the server's clock is almost 11 minutes behind
  h.refresh.request('release');
  for (let s = 0; s < 1_200; s++) { h.refresh.request('recheck'); await h.clock.advance(1_000); } // a wake-up every second for 20 min
  assert.deepEqual(h.reads, [2_000, 10_000, 30_000, 120_000, 242_000, 250_000, 270_000, 360_000, 482_000, 490_000, 510_000, 600_000, 722_000],
    'sequences start 120 s after the previous one ended; the first read after the server releases (722 s) ends it');
  assert.equal(h.clock.pending(), 0);
});

test('release refresh: wake-ups read nothing while tracking is current, or once an earlier failure has healed', async () => {
  const h = harness({ serverAt: -Infinity });
  h.externalLoad();
  for (let s = 0; s < 300; s++) { h.refresh.request('recheck'); await h.clock.advance(1_000); }
  assert.deepEqual(h.reads, [], 'current tracking: no reads');

  const f = harness({ outcomes: ['throw', 'throw', 'throw', 'throw'] }); // network down for every attempt
  f.refresh.request('release');
  await f.clock.advance(5 * 60_000);
  assert.equal(f.reads.length, 4);
  f.refresh.request('recheck');
  await f.clock.advance(60_000);
  assert.deepEqual(f.reads.slice(4), [302_000], 'still failing after the cooldown: one recovery read, which succeeds');

  const g = harness({ outcomes: ['throw', 'throw', 'throw', 'throw'] });
  g.refresh.request('release');
  await g.clock.advance(5 * 60_000);
  g.externalLoad(); // e.g. the dashboard refresh button succeeded meanwhile
  for (let s = 0; s < 300; s++) { g.refresh.request('recheck'); await g.clock.advance(1_000); }
  assert.equal(g.reads.length, 4, 'healed: no extra reads');
});

test('release refresh: tracking already behind when it loads starts one sequence (device clock ahead at page load)', async () => {
  const h = harness({ serverAt: 12_000 });
  h.refresh.request('recheck');
  await h.clock.advance(10 * 60_000);
  assert.deepEqual(h.reads, [2_000, 10_000, 30_000], 'stops at the first answer that shows the release');
});
test('trackingBehind: only an unreleased episode whose release instant has passed counts', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z');
  const row = (upcomingEpisode, extra = {}) => ({ upcomingEpisode, nextEpisode: null, lastEpisode: null, ...extra });
  const ep = releaseAt => ({ season: 1, number: 10, name: 'E10', airDate: '2026-12-24', releaseAt, runtime: 42, watchedAt: null });
  assert.equal(trackingBehind([row(ep('2026-12-25T12:00:00.000Z'))], now), true, 'listed as upcoming at its own release instant: the answer predates it');
  assert.equal(trackingBehind([row(ep('2026-12-25T11:00:00.000Z'))], now), true);
  assert.equal(trackingBehind([row(ep('2026-12-25T12:00:00.001Z'))], now), false, 'still in the future');
  assert.equal(trackingBehind([row(ep('2027-01-09T12:00:00.000Z'))], now), false);
  assert.equal(trackingBehind([row(ep(null)), row(ep(undefined)), row(ep('not a date')), row(null), {}], now), false, 'no usable instant');
  // Released episodes are valid answers, whatever their instants: only upcomingEpisode is read.
  assert.equal(trackingBehind([row(null, { nextEpisode: ep('2026-12-25T11:00:00.000Z'), lastEpisode: ep('2026-12-18T12:00:00.000Z') })], now), false);
  // An unrelated show with a future release next to a current one.
  assert.equal(trackingBehind([row(ep('2026-12-31T12:00:00.000Z')), row(null, { nextEpisode: ep('2026-12-25T12:00:00.000Z') })], now), false);
  assert.equal(trackingBehind([], now), false);
  // Error rows (no summary) never count.
  assert.equal(trackingBehind([{ showId: 'x', error: 'Episode guide unavailable' }], now), false);
});
