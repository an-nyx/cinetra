/**
 * Upcoming right after a restart, while catalogs and TVMaze release timing are still loading (no database, no network:
 * the library comes from a stubbed `prisma.show.findMany`, TMDB is stubbed on the service prototype and TVMaze is
 * served through axios' adapter). The schedule must never be served or cached as complete while some show's release
 * times are pending, must recover on its own within seconds once they settle (not after the 5-minute fresh window),
 * and the recovery must stay bounded and add no provider requests.
 */
import assert from 'node:assert/strict';
import axios, { type InternalAxiosRequestConfig } from 'axios';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unused:unused@127.0.0.1:1/unused';
const DAY = 86_400_000;
const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Fixture = { tmdbId: number; tvdbId: number; tvmazeId: number; name: string; tmdb: string[]; tvmaze: { airdate: string; airtime?: string; airstamp?: string }[]; zone?: string; tvmazeFails?: boolean };
const fixtures = new Map<number, Fixture>();
const add = (f: Fixture) => { fixtures.set(f.tmdbId, f); return f; };
// Nocturne-like: TVMaze dates episode 2 two days ago, TMDB today, so Cinetra releases it tomorrow (tmdb_date). Its
// TVMaze day is before the cutoff, so it is listed only when its release time is known: missing while pending.
const A = add({ tmdbId: 9100001, tvdbId: 91001, tvmazeId: 9001, name: 'Lagging Dates', tmdb: [day(-30), day(0)], tvmaze: [{ airdate: day(-30) }, { airdate: day(-2) }] });
// A verified exact broadcast time.
const B = add({ tmdbId: 9100002, tvdbId: 91002, tvmazeId: 9002, name: 'Night Desk', zone: 'America/New_York', tmdb: [day(-30), day(2)], tvmaze: [{ airdate: day(-30), airtime: '21:00', airstamp: `${day(-29)}T02:00:00+00:00` }, { airdate: day(2), airtime: '21:00', airstamp: `${day(3)}T02:00:00+00:00` }] });
// TVMaze numbers an episode TMDB does not have: legitimately TMDB-only (final, never pending).
const C = add({ tmdbId: 9100003, tvdbId: 91003, tvmazeId: 9003, name: 'Split Numbering', tmdb: [day(-30), day(3)], tvmaze: [{ airdate: day(-30) }, { airdate: day(3) }, { airdate: day(10) }] });
// TVMaze fails for this show (permanent provider failure).
const D = add({ tmdbId: 9100004, tvdbId: 91004, tvmazeId: 9004, name: 'Broken Provider', tmdb: [day(-30), day(4)], tvmaze: [], tvmazeFails: true });
// Shows whose TMDB catalog loads slowly (still loading at Upcoming's 3 s deadline).
const E = add({ tmdbId: 9100005, tvdbId: 91005, tvmazeId: 9005, name: 'Slow Catalog', tmdb: [day(-30), day(5)], tvmaze: [{ airdate: day(-30) }, { airdate: day(5) }] });
const G = add({ tmdbId: 9100007, tvdbId: 91007, tvmazeId: 9007, name: 'Slow Catalog Two', tmdb: [day(-30), day(6)], tvmaze: [{ airdate: day(-30) }, { airdate: day(6) }] });
// Same shape as A, for the exhaustion, concurrency and library-change scenarios.
const H = add({ tmdbId: 9100008, tvdbId: 91008, tvmazeId: 9008, name: 'Lagging Dates Two', tmdb: [day(-30), day(0)], tvmaze: [{ airdate: day(-30) }, { airdate: day(-2) }] });
const J = add({ tmdbId: 9100009, tvdbId: 91009, tvmazeId: 9009, name: 'Lagging Dates Three', tmdb: [day(-30), day(0)], tvmaze: [{ airdate: day(-30) }, { airdate: day(-2) }] });

// Provider counters and controls.
const calls = { tvmaze: new Map<string, number>(), tmdbShow: new Map<number, number>(), tmdbExternal: new Map<number, number>() };
const bump = <K>(map: Map<K, number>, key: K) => map.set(key, (map.get(key) || 0) + 1);
const slowShow = new Map<number, number>();          // tmdbId -> getShow delay (ms)
const slowFirstExternalIds = new Map<number, number>(); // tmdbId -> delay of the first getExternalIds call only
const totalTvmaze = () => [...calls.tvmaze.values()].reduce((a, b) => a + b, 0);

axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = new URL(config.url!, config.baseURL);
  if (url.hostname !== 'api.tvmaze.com') throw new Error(`Unexpected network request to ${url.hostname}`);
  for (const [k, v] of Object.entries(config.params || {})) url.searchParams.set(k, String(v));
  bump(calls.tvmaze, `${url.pathname}?${url.searchParams.get('thetvdb') ?? ''}`);
  const response = (status: number, data: unknown, headers: Record<string, string> = {}) => {
    const r = { data, status, statusText: String(status), headers, config };
    if (config.validateStatus && !config.validateStatus(status)) throw new axios.AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, {}, r as never);
    return r;
  };
  if (url.pathname === '/updates/shows') return response(200, {});
  if (url.pathname === '/lookup/shows') {
    const f = [...fixtures.values()].find(x => String(x.tvdbId) === url.searchParams.get('thetvdb'));
    if (!f) return response(404, null);
    if (f.tvmazeFails) return response(503, null);
    return response(302, '', { location: `https://api.tvmaze.com/shows/${f.tvmazeId}` });
  }
  const m = /^\/shows\/(\d+)$/.exec(url.pathname);
  const f = m ? [...fixtures.values()].find(x => x.tvmazeId === Number(m[1])) : undefined;
  if (!f) return response(404, null);
  return response(200, {
    id: f.tvmazeId, name: f.name, status: 'Running', updated: 1, externals: { thetvdb: f.tvdbId, imdb: null },
    network: f.zone ? { name: 'NBC', country: { timezone: f.zone } } : null, webChannel: f.zone ? null : { name: 'Apple TV', country: null },
    _embedded: { episodes: f.tvmaze.map((e, i) => ({ id: f.tvmazeId * 100 + i, season: 1, number: i + 1, type: 'regular', name: `E${i + 1}`, airdate: e.airdate, airtime: e.airtime || '', airstamp: e.airstamp || `${e.airdate}T12:00:00+00:00`, runtime: 45 })) },
  });
};

type Row = { id: string; userId: string; name: string; overview: string | null; posterURL: string | null; status: string | null; completed: boolean; tmdbId: number | null; tvmazeId: number | null };
const libraries = new Map<string, Row[]>();
const row = (userId: string, f: Fixture, status = 'watching'): Row => ({ id: `${userId}:${f.tmdbId}`, userId, name: f.name, overview: null, posterURL: null, status, completed: false, tmdbId: f.tmdbId, tvmazeId: null });
const builds = new Map<string, number>();

async function main() {
  const { prisma } = await import('../src/database/prisma');
  Object.defineProperty(prisma, 'show', {
    configurable: true,
    value: {
      findMany: async (args: { where?: { userId?: string; tmdbId?: unknown }; distinct?: string[] }) => {
        if (args?.where?.userId) { bump(builds, args.where.userId); return libraries.get(args.where.userId) ?? []; }
        const all = [...libraries.values()].flat();
        if (args?.distinct?.includes('userId')) return [...new Set(all.map(r => r.userId))].map(userId => ({ userId }));
        return [...new Map(all.filter(r => r.tmdbId).map(r => [r.tmdbId, r])).values()];
      },
    },
  });
  const { TMDBApiService } = await import('../src/services/tmdb/tmdb-api.service');
  const stub = TMDBApiService.prototype as unknown as Record<string, unknown>;
  stub.getShow = async (id: number) => {
    bump(calls.tmdbShow, id);
    if (slowShow.get(id)) await sleep(slowShow.get(id)!);
    const f = fixtures.get(id)!;
    return { name: f.name, original_name: f.name, overview: '', first_air_date: f.tmdb[0], status: 'Returning Series', in_production: true, next_episode_to_air: null, seasons: [{ season_number: 1, episode_count: f.tmdb.length, air_date: f.tmdb[0] }] };
  };
  stub.getSeason = async (id: number) => ({ episodes: fixtures.get(id)!.tmdb.map((d, i) => ({ episode_number: i + 1, name: `E${i + 1}`, air_date: d, runtime: 45 })) });
  stub.getExternalIds = async (id: number) => {
    bump(calls.tmdbExternal, id);
    const delay = slowFirstExternalIds.get(id);
    if (delay) { slowFirstExternalIds.delete(id); await sleep(delay); }
    return { tvdbId: fixtures.get(id)!.tvdbId, imdbId: null };
  };

  const svc = await import('../src/services/episode-guide.service');
  const { getUpcomingReleases, catalogFor, effectiveRelease, invalidateUpcoming, releaseTimingPending, upcomingRecoveryStateForTests, UPCOMING_RECOVERY } = svc;
  type Ready = Extract<Awaited<ReturnType<typeof getUpcomingReleases>>, { status: 'ready' }>;
  const ready = async (userId: string, timeoutMs = 30_000): Promise<Ready> => {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const r = await getUpcomingReleases(userId);
      if (r.status === 'ready') return r as Ready;
      if (Date.now() > until) throw new Error(`no ready schedule for ${userId}`);
      await sleep(100);
    }
  };
  const releaseOf = (r: Ready, f: Fixture, n: number) => r.releases.find(x => x.showName === f.name && x.number === n);
  /** Poll like the page does (but faster), without forcing rebuilds, until the schedule is complete. */
  const complete = async (userId: string, timeoutMs: number) => {
    const started = Date.now();
    for (;;) {
      const r = await ready(userId);
      if (!r.releaseTimingPending) return { r, ms: Date.now() - started };
      if (Date.now() - started > timeoutMs) throw new Error(`still incomplete after ${timeoutMs} ms`);
      await sleep(250);
    }
  };
  /** Invariant: a schedule served as complete has every verified show's release times (here: A-like shows listed). */
  const assertCompleteMeansTimed = (r: Ready, lagging: Fixture[]) => {
    if (r.releaseTimingPending) return;
    for (const f of lagging) assert.ok(releaseOf(r, f, 2)?.releaseAt, `${f.name} S01E02 must be listed with its release time when the schedule says complete`);
  };

  // 1. Cold start: the warm-up loaded A's catalog while TVMaze was still busy (its timing is pending); Upcoming is
  //    then built. Deterministic: A's catalog timing waits on a slow first TheTVDB-ID lookup (6 s).
  {
    libraries.set('u1', [row('u1', A), row('u1', B), row('u1', C)]);
    slowFirstExternalIds.set(A.tmdbId, 6000);
    const t0 = Date.now();
    void catalogFor({ name: A.name, tmdbId: A.tmdbId, overview: null });
    await sleep(1700);
    assert.equal(releaseTimingPending(await catalogFor({ name: A.name, tmdbId: A.tmdbId, overview: null })), true, 'A cached with pending timing');
    const first = await ready('u1');
    assert.equal(first.releaseTimingPending, true, 'flagged incomplete');
    assert.deepEqual(first.releaseTimingPendingShows?.map(s => s.showId), ['u1:9100001']);
    assert.equal(first.coverage.releaseTimingPendingShows, 1);
    assert.deepEqual([releaseOf(first, A, 2)?.airDate, releaseOf(first, A, 2)?.releaseAt], [day(-2), null], 'A S01E02 listed without a release time while pending (pages drop it unless a saved time completes it)');
    assert.equal(releaseOf(first, B, 2)?.releaseAt, `${day(3)}T02:00:00.000Z`, 'B is complete');
    assert.equal(releaseOf(first, C, 2)?.releaseAt ?? null, null, 'C stays TMDB-only (legitimately)');
    assert.ok(!first.releaseTimingPendingShows?.some(s => s.showId === 'u1:9100003'), 'legitimately TMDB-only is not pending');
    // Not cached as fresh: page requests rebuild it, but at most once every minGapMs (5 s), however many tabs poll.
    await sleep(20);
    const buildsAtFirst = builds.get('u1')!;
    const soon = await getUpcomingReleases('u1');
    assert.ok(soon.status === 'ready' && (soon as Ready).releaseTimingPending === true && (soon as Ready).refreshing !== true, 'within 5 s: the flagged copy, no rebuild');
    assert.equal(builds.get('u1'), buildsAtFirst);
    const { r, ms } = await complete('u1', 20_000);
    const sinceStart = Date.now() - t0;
    assertCompleteMeansTimed(r, [A]);
    assert.deepEqual([releaseOf(r, A, 2)?.releaseAt, releaseOf(r, A, 2)?.releaseSource], [`${day(1)}T12:00:00.000Z`, 'tmdb_date'], 'A S01E02 back with its release time');
    assert.ok(sinceStart < 15_000, `complete ${sinceStart} ms after the start (A's timing settles at about 6 s), not after the 5-minute fresh window`);
    console.log(`  cold start: complete ${sinceStart} ms after start (${ms} ms after the first incomplete answer)`);
    assert.equal((await effectiveRelease({ name: A.name, tmdbId: A.tmdbId }, 1, 2)).releaseAt, releaseOf(r, A, 2)?.releaseAt, 'same instant as Home and Web Push');
    assert.equal(upcomingRecoveryStateForTests('u1'), null, 'recovery finished');
    // Provider requests: exactly what the data needs, nothing from the rebuilds.
    assert.deepEqual([calls.tmdbShow.get(A.tmdbId), calls.tmdbShow.get(B.tmdbId), calls.tmdbShow.get(C.tmdbId)], [1, 1, 1], 'one TMDB load per show (A re-timed in place)');
    for (const f of [A, B, C]) {
      assert.equal(calls.tvmaze.get(`/lookup/shows?${f.tvdbId}`), 1, `${f.name}: one TVMaze lookup`);
      assert.equal(calls.tvmaze.get(`/shows/${f.tvmazeId}?`), 1, `${f.name}: one TVMaze schedule`);
    }
    // Warm start: served from cache, complete, no rebuild.
    const buildsBefore = builds.get('u1');
    const warm = await ready('u1');
    assert.equal(warm.releaseTimingPending, false);
    assert.equal(builds.get('u1'), buildsBefore, 'no rebuild for a complete, fresh schedule');
    console.log(`  provider requests: TMDB show ${[...calls.tmdbShow.values()].reduce((a, b) => a + b, 0)}, TVMaze ${totalTvmaze()}; builds ${builds.get('u1')}`);
  }

  // 2. A catalog still loading at Upcoming's 3 s deadline (slow TMDB): pending, recovered once it has loaded. Also
  //    cache isolation between accounts: u2 never sees u1's shows, and u1's cached schedule is untouched.
  {
    libraries.set('u2', [row('u2', E)]);
    slowShow.set(E.tmdbId, 5000);
    const u1Before = await ready('u1');
    const first = await ready('u2');
    assert.equal(first.releaseTimingPending, true);
    assert.deepEqual(first.releaseTimingPendingShows?.map(s => s.showId), ['u2:9100005']);
    assert.ok(first.releases.every(x => x.showId.startsWith('u2:')), 'only u2 shows');
    // No request for 7 s: the background recovery alone completes the cached schedule once E's catalog has loaded.
    const buildsBefore = builds.get('u2')!;
    await sleep(7000);
    assert.ok(builds.get('u2')! > buildsBefore, 'rebuilt in the background, without a request');
    const r = await ready('u2');
    assert.equal(r.releaseTimingPending, false, 'the first request after recovery gets the complete schedule');
    assert.notEqual(r.refreshing, true, 'already complete in the cache');
    assert.equal(releaseOf(r, E, 2)?.releaseSource, 'tvmaze_date_worldwide');
    assert.ok(r.releases.every(x => x.showId.startsWith('u2:')));
    assert.equal(await ready('u1'), u1Before, "u1's schedule is untouched");
    slowShow.delete(E.tmdbId);
  }

  // 3. Pending together with a permanent provider failure: requests keep retrying as before, but no background
  //    recovery runs (it would only repeat the failing requests).
  {
    libraries.set('u3', [row('u3', D), row('u3', G)]);
    slowShow.set(G.tmdbId, 5000);
    const first = await ready('u3');
    assert.equal(first.coverage.unavailableShows, 1, 'D unavailable');
    assert.equal(first.releaseTimingPending, true, 'G pending');
    await sleep(100);
    assert.equal(upcomingRecoveryStateForTests('u3'), null, 'no background recovery with a provider failure');
    const lookupsBefore = calls.tvmaze.get(`/lookup/shows?${D.tvdbId}`) || 0;
    const buildsBefore3 = builds.get('u3')!;
    // A page polling every second for 6 s: the schedule keeps its normal freshness, so polls neither rebuild it nor
    // repeat the failing TVMaze lookup (which would starve the rate-limited queue the pending timing waits for).
    for (let i = 0; i < 6; i++) { const r = await ready('u3'); assert.equal(r.releaseTimingPending, true, 'still flagged'); await sleep(1000); }
    assert.equal(calls.tvmaze.get(`/lookup/shows?${D.tvdbId}`) || 0, lookupsBefore, 'no repeated TVMaze requests for the failing show');
    assert.equal(builds.get('u3'), buildsBefore3, 'no rebuild per poll');
    // A manual refresh (rate-limited, as before) rebuilds now: G has loaded meanwhile, D is still unavailable.
    await getUpcomingReleases('u3', { refresh: true });
    const refreshed = await (async () => { for (;;) { const r = await ready('u3'); if (r.refreshing !== true) return r; await sleep(100); } })();
    assert.equal(refreshed.releaseTimingPending, false, 'complete for G after the refresh');
    assert.equal(refreshed.coverage.unavailableShows, 1, 'D still unavailable');
    const dCatalog = await catalogFor({ name: D.name, tmdbId: D.tmdbId, overview: null });
    assert.equal(releaseTimingPending(dCatalog), false, 'a permanent failure is final, never pending forever');
    slowShow.delete(G.tmdbId);
  }

  // 4. Retry exhaustion, then provider recovery, plus concurrent requests and a library change during recovery.
  {
    const defaults = { ...UPCOMING_RECOVERY };
    Object.assign(UPCOMING_RECOVERY, { minGapMs: 200, settleDelayMs: 50, fallbackMs: 200, maxAttempts: 3, windowMs: 60_000 });
    libraries.set('u4', [row('u4', H)]);
    slowFirstExternalIds.set(H.tmdbId, 5000);
    void catalogFor({ name: H.name, tmdbId: H.tmdbId, overview: null });
    await sleep(1700);
    const first = await ready('u4');
    assert.equal(first.releaseTimingPending, true);
    const afterFirst = builds.get('u4')!;
    // Concurrent page requests while pending share one rebuild at a time.
    await Promise.all(Array.from({ length: 20 }, () => getUpcomingReleases('u4')));
    await sleep(1500); // recovery attempts run (200 ms apart, at most 3)
    const state = upcomingRecoveryStateForTests('u4');
    assert.ok(state && state.attempts === 3 && !state.scheduled, `recovery exhausted after 3 attempts (${JSON.stringify(state)})`);
    const exhaustedBuilds = builds.get('u4')!;
    assert.ok(exhaustedBuilds - afterFirst <= 1 + 3, `20 concurrent requests and 3 attempts made at most 4 rebuilds (${exhaustedBuilds - afterFirst})`);
    await sleep(4500); // H's timing settles now: an exhausted recovery does not restart on its own
    assert.equal(builds.get('u4'), exhaustedBuilds, 'no background rebuild after exhaustion');
    assert.equal(releaseTimingPending(await catalogFor({ name: H.name, tmdbId: H.tmdbId, overview: null })), false, 'provider recovered: H is timed');
    const { r } = await complete('u4', 10_000); // the next page request rebuilds on demand
    assert.equal(releaseOf(r, H, 2)?.releaseAt, `${day(1)}T12:00:00.000Z`, 'complete after provider recovery');

    // Library change while a recovery runs: the old schedule is never served again, recovery stops.
    libraries.set('u6', [row('u6', J), row('u6', B)]);
    slowFirstExternalIds.set(J.tmdbId, 4000);
    void catalogFor({ name: J.name, tmdbId: J.tmdbId, overview: null });
    await sleep(1700);
    const pending6 = await ready('u6');
    assert.equal(pending6.releaseTimingPending, true);
    await sleep(50);
    assert.ok(upcomingRecoveryStateForTests('u6'), 'a recovery is running');
    libraries.set('u6', [row('u6', B)]); // J removed from the library
    invalidateUpcoming('u6');
    assert.equal(upcomingRecoveryStateForTests('u6'), null, 'recovery stopped with the library change');
    const changed = await ready('u6');
    assert.ok(!changed.releases.some(x => x.showName === J.name), 'the removed show is not resurrected');
    assert.equal(changed.releaseTimingPending, false);
    Object.assign(UPCOMING_RECOVERY, defaults);
  }
  console.log('upcoming startup timing tests passed');
  process.exit(0); // pending timers of slow fixtures are irrelevant once all assertions passed
}
main().catch(error => { console.error(error); process.exit(1); });
