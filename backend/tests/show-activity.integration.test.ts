/**
 * Personal activity time (Show.lastActivityAt, library "Updated" sorting), end to end through the HTTP API against
 * a disposable PostgreSQL database. Only the user's own actions move it: adding a show, marking or unmarking
 * episodes, marking a season, a manual status change and a saved-position change. Repeated or failed actions,
 * favorites, renames, rematches, automatic statuses and provider refreshes never do.
 *
 * TMDB is stubbed at the service boundary and TVMaze at the HTTP adapter. Nothing leaves this machine.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';

if (!/^postgresql:\/\/postgres:status-test@127\.0\.0\.1:55439\/cinetra_status_test$/.test(process.env.DATABASE_URL ?? '')) throw new Error('Use the isolated episode toggle test database only.');
process.env.TV_STATUS_RECONCILIATION_MODE = 'full-library';
process.env.TV_STATUS_RECONCILIATION_ENABLED = 'true';
process.env.JWT_SECRET ||= crypto.randomBytes(32).toString('hex');

const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY).toISOString().slice(0, 10);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type TmdbEpisode = { episode_number: number; name: string; air_date: string | null; runtime: null };
type TmdbSeries = { name: string; status: string; seasons: { season_number: number; episode_count: number; air_date: string | null }[]; pages: Record<number, TmdbEpisode[]>; tvdb: number | null };
const tmdb = new Map<number, TmdbSeries>();
const episodes = (count: number, firstOffset: number, step = 7): TmdbEpisode[] => Array.from({ length: count }, (_, i) => ({ episode_number: i + 1, name: `Episode ${i + 1}`, air_date: day(firstOffset + i * step), runtime: null }));
const series = (name: string, tvdb: number | null, seasons: Record<number, TmdbEpisode[]>, status = 'Ended'): TmdbSeries => ({
  name, status, tvdb, pages: seasons,
  seasons: Object.entries(seasons).map(([n, list]) => ({ season_number: Number(n), episode_count: list.length, air_date: list[0]?.air_date ?? null })),
});

type TvEpisode = { id: number; season: number; number: number; type: string; airdate: string | null; airtime: string; airstamp: string | null };
const tvmaze = new Map<number, { tvdb: number; episodes: TvEpisode[] }>();
let nextTvId = 1;
const tvFromTmdb = (s: TmdbSeries): TvEpisode[] => Object.entries(s.pages).flatMap(([n, list]) => list.map(e => {
  const at = e.air_date ? new Date(`${e.air_date}T02:00:00Z`) : null;
  return { id: nextTvId++, season: Number(n), number: e.episode_number, type: 'regular', airdate: at ? at.toISOString().slice(0, 10) : null, airtime: at ? '21:00' : '', airstamp: at ? at.toISOString() : null };
}));
axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
  const url = new URL(config.url!, config.baseURL);
  const reply = (status: number, data: unknown, headers: Record<string, string> = {}) => {
    const response = { data, status, statusText: String(status), headers, config };
    if ((config.validateStatus ?? (s => s >= 200 && s < 300))(status)) return response;
    throw new AxiosError(`HTTP ${status}`, 'ERR_BAD_REQUEST', config, null, response as never);
  };
  if (url.hostname !== 'api.tvmaze.com') throw new Error(`Unexpected network request to ${url.hostname}`);
  if (url.pathname === '/lookup/shows') {
    const id = [...tvmaze.entries()].find(([, v]) => v.tvdb === Number(config.params?.thetvdb))?.[0];
    return id ? reply(302, '', { location: `https://api.tvmaze.com/shows/${id}` }) : reply(404, null);
  }
  if (url.pathname === '/search/shows') return reply(200, []);
  if (url.pathname === '/updates/shows') return reply(200, {});
  const m = /^\/shows\/(\d+)$/.exec(url.pathname);
  if (m && tvmaze.has(Number(m[1]))) {
    const id = Number(m[1]); const show = tvmaze.get(id)!;
    return reply(200, { id, name: `TVMaze ${id}`, status: 'Ended', updated: 1, externals: { thetvdb: show.tvdb }, network: { name: 'Net', country: { timezone: 'America/New_York' } }, webChannel: null, _embedded: { episodes: structuredClone(show.episodes) } });
  }
  return reply(404, null);
};

async function main() {
  const { TMDBApiService } = await import('../src/services/tmdb/tmdb-api.service');
  const stubbed = TMDBApiService.prototype as unknown as Record<string, unknown>;
  const find = (id: number) => { const s = tmdb.get(id); if (!s) throw Object.assign(new Error('not found'), { isAxiosError: true, response: { status: 404 } }); return s; };
  stubbed.getShow = async (id: number) => { const s = find(id); return { name: s.name, original_name: s.name, overview: `${s.name} overview`, first_air_date: s.seasons[0]?.air_date, status: s.status, in_production: s.status !== 'Ended', seasons: s.seasons, next_episode_to_air: null, poster_path: null }; };
  stubbed.getSeason = async (id: number, n: number) => ({ episodes: find(id).pages[n] || [] });
  stubbed.getExternalIds = async (id: number) => ({ tvdbId: find(id).tvdb, imdbId: null });

  const { prisma } = await import('../src/database/prisma');
  const { invalidateCatalog } = await import('../src/services/episode-guide.service');
  const { resetTvmazeCachesForTests } = await import('../src/services/tvmaze/tvmaze.service');
  const { runShowStatusMonitor, queueStatusReconciliation } = await import('../src/services/show-status.service');
  const { securityModule } = await import('../src/modules/security');
  const express = (await import('express')).default;
  const apiRoutes = (await import('../src/api/v1')).default;
  await prisma.$executeRawUnsafe('TRUNCATE "NotificationDelivery", "PushSubscription", "NotificationPreference", "EpisodeUnwatch", "EpisodeWatch", "MovieWatch", "Movie", "Show", "User" CASCADE');

  const app = express(); app.use(express.json()); app.use('/api/v1', apiRoutes);
  const server = await new Promise<http.Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const user = await prisma.user.create({ data: { email: `activity-${crypto.randomUUID()}@example.invalid`, username: 'activity', password: 'not-a-password' } });
  const other = await prisma.user.create({ data: { email: `other-${crypto.randomUUID()}@example.invalid`, username: 'other', password: 'not-a-password' } });
  const auth = (id: string) => `Bearer ${securityModule.Commands.GenerateTokenCommand.execute(id)}`;
  const call = async (method: string, route: string, body?: unknown, who = user.id) => {
    const res = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json', Authorization: auth(who) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    if (text) { try { json = JSON.parse(text); } catch { json = { message: text }; } }
    return { status: res.status, json };
  };
  const row = (id: string) => prisma.show.findUniqueOrThrow({ where: { id } });
  const activity = async (id: string) => (await row(id)).lastActivityAt.getTime();
  const add = async (name: string, tmdbId: number, s: TmdbSeries, data: Record<string, unknown> = {}) => {
    tmdb.set(tmdbId, s);
    if (s.tvdb) tvmaze.set(10_000 + tmdbId, { tvdb: s.tvdb, episodes: tvFromTmdb(s) });
    // Created a day ago so that "unchanged" is never confused with "set to now".
    const at = new Date(Date.now() - DAY);
    const show = await prisma.show.create({ data: { userId: user.id, name, tmdbId, status: 'watching', createdAt: at, lastActivityAt: at, ...data } });
    await call('GET', `/show/${show.id}/episodes?season=1`);   // warm the catalog, as opening the show does
    return show;
  };
  /** Runs `action` and reports whether lastActivityAt moved forward (it may never move backward). */
  const moves = async (id: string, action: () => Promise<unknown>) => {
    const before = await activity(id);
    await pause(5);
    const started = Date.now();
    await action();
    const after = await activity(id);
    assert.ok(after >= before, 'activity never moves backward');
    if (after !== before) assert.ok(after >= started - 1 && after <= Date.now() + 1, 'activity is the time of the action');
    return after !== before;
  };
  const put = (id: string, s: number, e: number, watched: unknown) => call('PUT', `/show/${id}/episodes/${s}/${e}`, { watched });

  // ===== Adding a show =====
  tmdb.set(6001, series('Added', 8001, { 1: episodes(3, -60) }));
  const t0 = Date.now();
  const created = await call('POST', '/show', { name: 'Added', tmdbId: 6001 });
  assert.equal(created.status, 201);
  assert.ok(Date.parse(created.json.lastActivityAt) >= t0 - 1, 'a new show starts with its own activity');
  assert.equal(created.json.lastActivityAt, created.json.createdAt, 'added = created');
  assert.equal((await call('POST', '/show', { name: 'Added', tmdbId: 6001 })).status, 409);
  console.log('✓ adding a show records activity; a duplicate add fails without a new row');

  // ===== Episodes =====
  const ep = await add('Episodes', 6002, series('Episodes', 8002, { 1: episodes(6, -90), 2: [...episodes(2, -20), { episode_number: 3, name: 'Future', air_date: day(30), runtime: null }] }));
  assert.ok(await moves(ep.id, () => put(ep.id, 1, 1, true)), 'marking an episode');
  const saved = await put(ep.id, 1, 2, true);
  assert.equal(saved.json.summary.lastActivityAt, (await row(ep.id)).lastActivityAt.toISOString(), 'the save answers with the committed activity time');
  assert.equal(await moves(ep.id, () => put(ep.id, 1, 2, true)), false, 'repeating a mark');
  assert.ok(await moves(ep.id, () => put(ep.id, 1, 2, false)), 'unmarking an episode');
  assert.equal(await moves(ep.id, () => put(ep.id, 1, 2, false)), false, 'repeating an unmark');
  assert.equal(await moves(ep.id, () => put(ep.id, 1, 4, false)), false, 'unmarking an episode that was never watched');
  let failed = await put(ep.id, 2, 3, true);
  assert.equal(failed.status, 400, 'unaired episode refused');
  assert.equal(await moves(ep.id, () => put(ep.id, 2, 3, true)), false, 'a refused save records nothing');
  assert.equal(await moves(ep.id, () => put(ep.id, 1, 99, true)), false, 'missing episode (404)');
  assert.equal(await moves(ep.id, () => put(ep.id, 1, 3, 'yes')), false, 'invalid body (400)');
  assert.ok(await moves(ep.id, () => put(ep.id, 1, 3, true)), 'marking another episode');
  const otherBefore = await activity(ep.id);
  assert.equal((await call('PUT', `/show/${ep.id}/episodes/1/6`, { watched: true }, other.id)).status, 404);
  assert.equal(await activity(ep.id), otherBefore, "another user's request never touches the show");
  invalidateCatalog(6002);
  failed = await put(ep.id, 1, 6, true);
  assert.equal(failed.status, 409, 'expired metadata is refused');
  assert.equal(await activity(ep.id), otherBefore, 'a 409 records nothing');
  console.log('✓ mark/unmark record activity; repeated, unaired, missing, invalid, foreign and expired-metadata saves do not');

  // Saved position (legacy coverage): unmarking a covered episode and restoring it are real changes.
  const legacy = await add('Legacy', 6003, series('Legacy', 8003, { 1: episodes(5, -90) }), { seasonsWatched: 2, episodesWatched: 0 });
  assert.equal(await moves(legacy.id, () => put(legacy.id, 1, 3, true)), false, 'already watched through the saved position');
  assert.ok(await moves(legacy.id, () => put(legacy.id, 1, 3, false)), 'unmarking a covered episode');
  assert.ok(await moves(legacy.id, () => put(legacy.id, 1, 3, true)), 'restoring a covered episode');
  console.log('✓ saved-position coverage: unmark and restore record activity; already-covered marks do not');

  // ===== Season =====
  const season = await add('Season', 6004, series('Season', 8004, { 1: episodes(4, -90), 2: episodes(3, -40) }, 'Returning Series'));
  assert.ok(await moves(season.id, () => call('POST', `/show/${season.id}/seasons/1/watched`)), 'marking a season');
  assert.equal(await moves(season.id, () => call('POST', `/show/${season.id}/seasons/1/watched`)), false, 'marking a fully watched season again');
  assert.equal(await moves(season.id, () => call('POST', `/show/${season.id}/seasons/9/watched`)), false, 'missing season (404)');
  const seasonSummary = await call('POST', `/show/${season.id}/seasons/2/watched`);
  assert.equal(seasonSummary.json.lastActivityAt, (await row(season.id)).lastActivityAt.toISOString(), 'season answer carries the committed activity time');
  console.log('✓ marking a season records activity once; repeats and missing seasons do not');

  // ===== Manual edits =====
  const manual = await add('Manual', 6005, series('Manual', 8005, { 1: episodes(4, -90) }, 'Returning Series'), { favorite: false });
  const edit = (body: unknown) => call('PUT', `/show/${manual.id}`, body);
  assert.ok(await moves(manual.id, () => edit({ status: 'dropped' })), 'manual status change');
  assert.equal(await moves(manual.id, () => edit({ status: 'dropped' })), false, 'same status again');
  assert.ok(await moves(manual.id, () => edit({ status: 'completed', completed: true })), 'manual Completed');
  assert.ok((await row(manual.id)).manualCompletedAt instanceof Date, 'manual Completed protection unchanged');
  assert.equal(await moves(manual.id, () => edit({ completed: true })), false, 'legacy flag that keeps the same effective status');
  assert.ok(await moves(manual.id, () => edit({ seasonsWatched: 1, episodesWatched: 2 })), 'saved position change');
  assert.equal(await moves(manual.id, () => edit({ seasonsWatched: 1, episodesWatched: 2 })), false, 'same saved position again');
  const favoriteBefore = await row(manual.id);
  assert.equal(await moves(manual.id, () => edit({ favorite: true })), false, 'favorite');
  assert.equal(await moves(manual.id, () => edit({ favorite: false })), false, 'unfavorite');
  assert.equal(await moves(manual.id, () => edit({ name: 'Renamed', posterURL: 'https://example.invalid/p.jpg', overview: 'x' })), false, 'metadata edits');
  assert.ok((await row(manual.id)).updatedAt > favoriteBefore.updatedAt, 'updatedAt keeps its row-change meaning');
  assert.equal(await moves(manual.id, () => edit({ status: 'paused' })), false, 'invalid status refused (400)');
  assert.equal(await moves(manual.id, () => edit({ seasonsWatched: -1 })), false, 'invalid position refused (400)');
  assert.equal(await moves(manual.id, () => call('PUT', `/show/${manual.id}`, { status: 'watching' }, other.id)), false, "another user's edit (404)");
  console.log('✓ manual status and position changes record activity; repeats, favorites, metadata edits and refused edits do not');

  // ===== Rematch =====
  tmdb.set(6006, series('Replacement', 8006, { 1: episodes(5, -90) }));
  assert.equal(await moves(manual.id, async () => assert.equal((await call('PUT', `/show/${manual.id}/tmdb-match`, { tmdbId: 6006, expectedCurrentTmdbId: 6005, acknowledgeProgress: true })).status, 200)), false, 'manual TMDB rematch');
  assert.equal((await row(manual.id)).tmdbId, 6006);
  assert.equal(await moves(manual.id, () => call('PUT', `/show/${manual.id}/tmdb-match`, { tmdbId: 6005, expectedCurrentTmdbId: 6006, acknowledgeProgress: true })), false, 'manual TMDB rematch');
  console.log('✓ TMDB rematch does not record activity');

  // ===== Automatic statuses, provider refreshes, background monitor =====
  const auto = await add('Automatic', 6007, series('Automatic', 8007, { 1: episodes(3, -90) }));
  // The user's own action; the season route then completes the show automatically in the same request.
  const seasonDone = await call('POST', `/show/${auto.id}/seasons/1/watched`);
  assert.equal(seasonDone.json.statusChange?.to, 'completed', 'automatic completion still applies');
  let s = await row(auto.id);
  const userTime = s.lastActivityAt.getTime();
  assert.equal(s.status, 'completed');
  assert.ok(s.updatedAt.getTime() > userTime, 'the automatic completion wrote the row after the season save without moving activity');
  await queueStatusReconciliation(auto.id, user.id);
  assert.equal(await activity(auto.id), userTime, 'post-save reconciliation is not personal activity');
  // An automatic reopen from the background monitor: a new verified season premiered.
  const autoSeries = tmdb.get(6007)!;
  autoSeries.pages[2] = episodes(1, -1); autoSeries.seasons.push({ season_number: 2, episode_count: 1, air_date: day(-1) }); autoSeries.status = 'Returning Series';
  tvmaze.get(16007)!.episodes = tvFromTmdb(autoSeries);
  await prisma.show.update({ where: { id: auto.id }, data: { completedMonitorFrom: new Date(Date.now() - 5 * DAY) } });
  invalidateCatalog(6007); resetTvmazeCachesForTests();
  const report = await runShowStatusMonitor(new Date());
  s = await row(auto.id);
  assert.equal(report.reopened, 1, 'background reopen still applies');
  assert.equal(s.status, 'watching');
  assert.equal(s.lastActivityAt.getTime(), userTime, 'background monitor is not personal activity');
  // Reads and fresh provider loads write nothing.
  for (const route of [`/show/${auto.id}/tracking`, `/show/${auto.id}/episodes?season=2`, '/show/tracking', '/show', `/show/${auto.id}`, '/show/upcoming', `/show/${auto.id}/status-reconciliation`]) await call('GET', route);
  invalidateCatalog(6007); resetTvmazeCachesForTests();
  await call('GET', `/show/${auto.id}/tracking`);
  assert.equal(await activity(auto.id), userTime, 'reads and provider refreshes are not activity');
  console.log('✓ automatic completion, background reopen, provider refreshes and reads leave activity unchanged');

  // A manual status edit that the rules then change automatically: only the manual part counts.
  const mixed = await add('Mixed', 6008, series('Mixed', 8008, { 1: episodes(3, -90) }), { status: 'dropped' });
  await call('POST', `/show/${mixed.id}/seasons/1/watched`);
  const beforeEdit = await activity(mixed.id);
  await pause(5);
  const editStarted = Date.now();
  const mixedEdit = await call('PUT', `/show/${mixed.id}`, { status: 'watching', completed: false });
  // The status save answers once committed; the automatic check follows in the background (2026-12-12).
  assert.deepEqual([mixedEdit.json.status, mixedEdit.json.reconciliation], ['watching', 'pending']);
  await queueStatusReconciliation(mixed.id, user.id);
  const mixedRow = await row(mixed.id);
  assert.equal(mixedRow.status, 'completed', 'automatic completion follows the manual edit');
  assert.ok(mixedRow.lastActivityAt.getTime() > beforeEdit && mixedRow.lastActivityAt.getTime() >= editStarted);
  assert.ok(mixedRow.updatedAt > mixedRow.lastActivityAt, 'the automatic write after it moves updatedAt only');
  assert.equal(mixedEdit.json.lastActivityAt, mixedRow.lastActivityAt.toISOString());
  console.log('✓ manual edit followed by an automatic change: activity is the manual edit time');

  // ===== Rapid and concurrent actions =====
  const rapid = await add('Rapid', 6009, series('Rapid', 8009, { 1: episodes(10, -200) }));
  const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => put(rapid.id, 1, i + 1, true)));
  assert.ok(answers.every(a => a.status === 200));
  // Each answer is read after its own commit, so it carries that save's time or a later one; never an earlier one.
  const times = answers.map(a => Date.parse(a.json.summary.lastActivityAt));
  const final = await activity(rapid.id);
  assert.equal(final, Math.max(...times), 'the stored time is the latest committed save');
  assert.equal(await prisma.episodeWatch.count({ where: { showId: rapid.id } }), 10);
  // Sequential saves: strictly increasing, in commit order (the time is taken under the row lock).
  const sequence: number[] = [];
  const steps: [number, boolean][] = [[1, false], [1, false], [1, true], [1, true], [2, false]];   // unmark, repeat, mark, repeat, unmark
  for (const [episode, watched] of steps) sequence.push(Date.parse((await put(rapid.id, 1, episode, watched)).json.summary.lastActivityAt));
  assert.deepEqual(sequence.slice(1).map((t, i) => t > sequence[i]), [false, true, false, true], 'repeats leave it, real changes move it strictly forward');
  // Saves racing the background monitor and post-save reconciliation.
  const racing = await add('Racing', 6010, series('Racing', 8010, { 1: episodes(6, -200) }));
  const raceResults = await Promise.all([
    ...Array.from({ length: 6 }, (_, i) => put(racing.id, 1, i + 1, true)),
    runShowStatusMonitor(new Date()), queueStatusReconciliation(racing.id, user.id),
    put(racing.id, 1, 3, false), put(racing.id, 1, 3, true),
  ]);
  await queueStatusReconciliation(racing.id, user.id);
  const savesTimes = raceResults.filter((r): r is { status: number; json: any } => !!r && typeof r === 'object' && 'json' in r && r.json?.summary).map(r => Date.parse(r.json.summary.lastActivityAt));
  assert.equal(await activity(racing.id), Math.max(...savesTimes), 'background work never moves or rewinds activity');
  assert.ok(await prisma.episodeWatch.count({ where: { showId: racing.id } }) >= 5);
  console.log('✓ rapid concurrent saves: strictly ordered times, latest wins; racing background work changes nothing');

  // ===== Persistence: a fresh library read returns the stored activity =====
  const list = await call('GET', '/show');
  for (const show of list.json) assert.equal(show.lastActivityAt, (await row(show.id)).lastActivityAt.toISOString());
  const tracking = await call('GET', '/show/tracking');
  for (const item of tracking.json.filter((t: any) => !t.error)) assert.equal(item.lastActivityAt, (await row(item.showId)).lastActivityAt.toISOString());
  console.log('✓ library and tracking reads return the persisted activity time');

  // ===== Guard: only the approved personal-action paths write the field =====
  const src = path.join(__dirname, '../src');
  const writers: string[] = [];
  const walk = (dir: string) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else if (/\.ts$/.test(f.name) && /lastActivityAt\s*:\s*new Date/.test(fs.readFileSync(p, 'utf8'))) writers.push(path.relative(src, p)); } };
  walk(src);
  assert.deepEqual(writers.sort(), ['modules/show/infra/show-prisma.repository.ts', 'services/episode-guide.service.ts'], 'no other module (Sonarr, Radarr, notifications, monitor, rematch) writes activity');
  console.log('✓ only manual edits and episode/season saves write activity');

  server.close();
  await prisma.$executeRawUnsafe('TRUNCATE "EpisodeUnwatch", "EpisodeWatch", "Show", "User" CASCADE');
  console.log('Show activity integration tests passed');
  await prisma.$disconnect();
}
main().catch(error => { console.error(error); process.exit(1); });
