/**
 * Catalog loads never wait long on TVMaze release timing: a slow TVMaze (cold caches after a restart, rate limit)
 * yields the conservative TMDB date fallback within the deadline, and the catalog is re-timed in the background
 * once TVMaze answers. No network: TMDB is stubbed and TVMaze is served through axios' adapter.
 */
import assert from 'node:assert/strict';
import axios, { type InternalAxiosRequestConfig } from 'axios';

// Deterministic clock: the fixture premieres on AIR, two days after this test's "now". Without pinning, the premiere
// eventually falls outside TVMaze's 3-day past-episode window (which keeps only number and date) and the exact time is
// legitimately dropped. Time still advances in real time from this instant, so waits and cache freshness behave
// normally. Installed before any service module is imported.
const RealDate = Date;
const CLOCK_OFFSET = RealDate.parse('2026-11-20T12:00:00.000Z') - RealDate.now();
let clockShift = 0; // moved forward by tests that need a cached catalog to become stale
class PinnedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + CLOCK_OFFSET + clockShift);
    else super(...(args as [string | number]));
  }
  static now() { return RealDate.now() + CLOCK_OFFSET + clockShift; }
}
globalThis.Date = PinnedDate as DateConstructor;

const AIR = '2026-11-22';
let tvmazeDelay = 2500;
let tvmazeCalls = 0;
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = new URL(config.url!, config.baseURL);
  if (url.hostname !== 'api.tvmaze.com') throw new Error(`Unexpected network request to ${url.hostname}`);
  tvmazeCalls++;
  await new Promise(r => setTimeout(r, tvmazeDelay));
  const response = (status: number, data: unknown, headers: Record<string, string> = {}) => ({ data, status, statusText: String(status), headers, config });
  if (url.pathname === '/lookup/shows') return response(302, '', { location: 'https://api.tvmaze.com/shows/77' });
  if (url.pathname === '/shows/77') return response(200, {
    id: 77, name: 'Slow Series', status: 'Running', updated: 1, externals: { thetvdb: 7007, imdb: null },
    network: { name: 'HBO', country: { timezone: 'America/New_York' } }, webChannel: null,
    _embedded: { episodes: [{ id: 1, season: 1, number: 1, type: 'regular', name: 'Pilot', airdate: AIR, airtime: '21:00', airstamp: '2026-11-23T02:00:00+00:00', runtime: 60 }] },
  });
  return response(404, null);
};

let tmdbShowCalls = 0;
let tmdbSeasonDelay = 0;
async function main() {
  const { TMDBApiService } = await import('../src/services/tmdb/tmdb-api.service');
  const stub = TMDBApiService.prototype as unknown as Record<string, unknown>;
  stub.getShow = async () => { tmdbShowCalls++; return { name: 'Slow Series', original_name: 'Slow Series', overview: '', first_air_date: AIR, status: 'Returning Series', in_production: true, next_episode_to_air: null, seasons: [{ season_number: 1, episode_count: 1, air_date: AIR }] }; };
  stub.getSeason = async () => { if (tmdbSeasonDelay) await new Promise(r => setTimeout(r, tmdbSeasonDelay)); return { episodes: [{ episode_number: 1, name: 'Pilot', air_date: AIR, runtime: 60 }] }; };
  stub.getExternalIds = async () => ({ tvdbId: 7007, imdbId: null });
  const { catalogFor } = await import('../src/services/episode-guide.service');
  const show = { name: 'Slow Series', tmdbId: 9_999_001, overview: null };

  const started = Date.now();
  const cold = await catalogFor(show);
  const waited = Date.now() - started;
  assert.ok(waited < 2200, `cold catalog answered in ${waited} ms (deadline 1500 ms)`);
  assert.deepEqual([cold.releaseTiming?.source, cold.releaseTiming?.reason], ['tmdb_only', 'TVMaze timing pending']);
  assert.deepEqual([cold.episodes[0].releaseAt, cold.episodes[0].releaseSource], ['2026-11-23T12:00:00.000Z', 'tmdb_date'], 'fallback is later than the real premiere, never earlier');

  // TVMaze answers later (lookup, then the schedule): the cached catalog is re-timed in place from the TMDB data it
  // already has, so the very next read is exact, without a second TMDB load and without another TVMaze request.
  await new Promise(r => setTimeout(r, 2 * tvmazeDelay + 500));
  tvmazeDelay = 0;
  const warm = await catalogFor(show);
  assert.deepEqual([warm.releaseTiming?.source, warm.episodes[0].releaseAt, warm.episodes[0].releaseSource], ['tvmaze', '2026-11-23T02:00:00.000Z', 'tvmaze_exact'], 're-timed in place: the next read is exact');
  assert.equal(tvmazeCalls, 2, 'one TheTVDB lookup and one schedule request in total');
  assert.equal(tmdbShowCalls, 1, 'no second TMDB load for the re-timing');
  const { invalidateCatalog, releaseTimingPending } = await import('../src/services/episode-guide.service');
  assert.equal(releaseTimingPending(warm), false);
  assert.equal(releaseTimingPending(cold), true, 'the cold copy was pending');

  const { resetTvmazeCachesForTests } = await import('../src/services/tvmaze/tvmaze.service');
  // Out-of-order provider answers: a pending load's late TVMaze answer must never overwrite a newer catalog.
  {
    const other = { name: 'Slow Series', tmdbId: 9_999_003, overview: null };
    resetTvmazeCachesForTests();
    tvmazeDelay = 2500;
    const first = await catalogFor(other);
    assert.equal(releaseTimingPending(first), true);
    invalidateCatalog(other.tmdbId); // provider data changed: a newer load replaces the entry
    tvmazeDelay = 0;
    resetTvmazeCachesForTests();
    const newer = await catalogFor(other);
    assert.deepEqual([newer.releaseTiming?.source, newer.episodes[0].releaseSource], ['tvmaze', 'tvmaze_exact']);
    await new Promise(r => setTimeout(r, 2 * 2500 + 500)); // the first load's TVMaze answers arrive now
    const after = await catalogFor(other);
    assert.equal(after, newer, 'the newer catalog is kept as is');
  }

  // A reload in flight while the late answer arrives: the in-flight load is never overwritten; it times itself.
  {
    const racing = { name: 'Slow Series', tmdbId: 9_999_004, overview: null };
    resetTvmazeCachesForTests();
    tvmazeDelay = 2000;
    const pendingCopy = await catalogFor(racing);
    assert.equal(releaseTimingPending(pendingCopy), true);
    tmdbSeasonDelay = 6000; // the reload stays in flight while TVMaze answers the first load (about 4 s)
    invalidateCatalog(racing.tmdbId);
    const reload = catalogFor(racing);
    await new Promise(r => setTimeout(r, 4500));
    tmdbSeasonDelay = 0;
    const reloaded = await reload;
    assert.equal(releaseTimingPending(reloaded), false, 'the reload timed itself from the now cached TVMaze schedule');
    assert.equal(await catalogFor(racing), reloaded, 'and its result is what stays cached');
  }

  // A reload in flight when the late answer arrives, and that reload fails: the cache keeps the pending copy, which is
  // re-timed shortly after (bounded re-check) instead of staying untimed for the catalog's retry window.
  {
    const flaky = { name: 'Slow Series', tmdbId: 9_999_005, overview: null };
    resetTvmazeCachesForTests();
    tvmazeDelay = 2500;
    const pendingCopy = await catalogFor(flaky); // TVMaze answers about 5 s after this load started
    assert.equal(releaseTimingPending(pendingCopy), true);
    const okShow = stub.getShow;
    let reloads = 0;
    stub.getShow = async (id: number) => { if (id !== flaky.tmdbId) return (okShow as (id: number) => unknown)(id); reloads++; await new Promise(r => setTimeout(r, 5000)); throw new Error('TMDB unavailable'); };
    clockShift += 2 * 60 * 60_000; // the catalog is now stale: the next read reloads it in the background
    assert.equal(await catalogFor(flaky), pendingCopy, 'stale copy served while the reload runs');
    await new Promise(r => setTimeout(r, 7500)); // TVMaze answers (reload in flight), the reload fails, re-check
    const after = await catalogFor(flaky);
    assert.deepEqual([after.releaseTiming?.source, after.episodes[0].releaseSource], ['tvmaze', 'tvmaze_exact'], 're-timed although the reload failed');
    assert.equal(reloads, 1, 'no further TMDB reload');
    stub.getShow = okShow;
    tvmazeDelay = 0;
  }

  // Fresh loads (background status reconciliation only) wait for TVMaze instead of falling back: status decisions use
  // the exact premiere. A different series with a cold TVMaze cache and the same slow TVMaze.
  tvmazeDelay = 2000;
  stub.getExternalIds = async () => ({ tvdbId: 7007, imdbId: null });
  resetTvmazeCachesForTests();
  const freshStarted = Date.now();
  const fresh = await catalogFor({ name: 'Slow Series', tmdbId: 9_999_002, overview: null }, true);
  assert.ok(Date.now() - freshStarted >= 3500, 'fresh load waited for TVMaze');
  assert.deepEqual([fresh.releaseTiming?.source, fresh.episodes[0].releaseSource], ['tvmaze', 'tvmaze_exact']);
  console.log('release timing cache tests passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
