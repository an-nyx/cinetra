import { prisma } from '../database/prisma';
import axios from 'axios';
import { TMDBApiService } from './tmdb/tmdb-api.service';
import { type EpisodeMetadata } from './legacy-progress.model';
import { buildTrackingSummary, catalogFromTMDB, mergeShowEpisodes, toBroadcastStatus, withReleaseTimes, type Catalog, type MetadataFailure, type UnwatchRecord } from './tracking-summary.model';
import { isEpisodeReleased, type ReleaseSchedule, type ReleaseSource } from './release-rule.model';
import { loadReleaseOverrides, releaseOverridesFor } from './release-overrides.service';
import { addDays } from './release-override.model';
import { calculateLegacyCoverage, calculateTrackingProgress, episodeKey } from './legacy-progress.model';
import { TMDB_AUTH_CONFIGURATION_ERROR } from './tmdb/tmdb-auth';
import { checkForUpdates, getSchedule, resolveIdentity, tvmazeCacheStats } from './tvmaze/tvmaze.service';
import { selectScheduledEpisodes } from './tvmaze/tvmaze-schedule.model';
import { assembleUpcoming, type ShowOutcome, type UpcomingResponse } from './upcoming-schedule.model';
import { chooseScheduleOnlyTMDBMatch, type ScheduleMatch } from './schedule-identity';
import { mapLimit, SWRCache } from './swr-cache';
import { analyzeRematchProgress, summarizeSeries } from './rematch.model';

const tmdb = new TMDBApiService();
const today = () => new Date().toISOString().slice(0, 10);
/** The exact instant release eligibility is judged at (release-rule.model). */
const now = () => new Date().toISOString();
type Episode = EpisodeMetadata & { name: string; airTimestamp: string | null; runtime: number | null; watchedAt: Date | null; episodeType?: string | null; watched: boolean; watchSource: 'explicit' | 'legacy' | 'both' | null };
/** How long a catalog load waits for TVMaze release timing before using the conservative TMDB date fallback. */
const RELEASE_TIMING_WAIT_MS = 1500;
// Catalogs: fresh for 1 hour, then served stale (up to 24 hours) while one background refresh runs.
const catalogCache = new SWRCache<Catalog>({ freshMs: 60 * 60_000, staleMs: 24 * 60 * 60_000, retryMs: 5 * 60_000 });
// Upcoming per user: fresh for 5 minutes, then served stale (up to 6 hours) while it rebuilds in the background.
const upcomingCache = new SWRCache<UpcomingResponse>({ freshMs: 5 * 60_000, staleMs: 6 * 60 * 60_000, retryMs: 60_000, maxEntries: 200 });

/**
 * Record the user's own activity on a show (library "Updated" sorting). Call only inside the transaction that made a
 * real change, after the row lock: the time is taken once the lock is held, so later saves always record later times.
 */
export const recordPersonalActivity = (tx: Pick<typeof prisma, 'show'>, showId: string) =>
  tx.show.update({ where: { id: showId }, data: { lastActivityAt: new Date() }, select: { id: true } });

/** Preserve a manual completion assertion before the first tracking record can erase its provenance. */
export async function protectUnrecordedCompletion(tx: Pick<typeof prisma, 'show' | 'episodeWatch' | 'episodeUnwatch'>, show: ShowRow) {
  // A Completed chosen by hand already records its own reliable baseline (manualCompletedAt), which protects it more
  // precisely; this durable legacy flag stays reserved for completions saved without one.
  if (show.statusAutomationProtected || show.manualCompletedAt || (show.status || (show.completed ? 'completed' : null)) !== 'completed' || show.seasonsWatched !== 0 || show.episodesWatched !== 0) return;
  const [watches, unwatches] = await Promise.all([tx.episodeWatch.count({ where: { showId: show.id, season: { gt: 0 }, episode: { gt: 0 } } }), tx.episodeUnwatch.count({ where: { showId: show.id, season: { gt: 0 }, episode: { gt: 0 } } })]);
  if (!watches && !unwatches) await tx.show.update({ where: { id: show.id }, data: { statusAutomationProtected: true } });
}

export class EpisodeGuideError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const validNumber = (value: unknown, minimum: number) => typeof value === 'number' && Number.isInteger(value) && value >= minimum;

export async function catalogFor(show: { name: string; tmdbId: number | null; overview?: string | null }, fresh = false): Promise<Catalog> {
  if (!show.tmdbId) throw new EpisodeGuideError(404, 'TMDB match required to load episode metadata');
  const tmdbId = show.tmdbId;
  const provider = fresh ? new TMDBApiService() : tmdb;
  const loadCatalog = async () => {
    const details = await provider.getShow(tmdbId);
    const numbers = (details.seasons || []).filter(s => s.season_number > 0).map(s => s.season_number);
    // A page that fails for a season that has not aired yet must not break released progress (see catalogFromTMDB).
    const settled = await Promise.allSettled(numbers.map(n => provider.getSeason(tmdbId, n)));
    const catalog = catalogFromTMDB(details, settled.map((r, i) => ({ season: numbers[i], data: r.status === 'fulfilled' ? r.value : null })), today());
    const timing = releaseSchedule(tmdbId, show.name, show.overview ?? null);
    // Fresh loads serve background status reconciliation (never a page): they wait for TVMaze, so status decisions use
    // the exact premiere rather than a temporary fallback. Page loads never wait longer than the deadline.
    let timer: NodeJS.Timeout | undefined;
    const ready = fresh ? await timing
      : await Promise.race([timing, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), RELEASE_TIMING_WAIT_MS); })]).finally(() => clearTimeout(timer));
    const overrides = releaseOverridesFor(tmdbId);
    if (ready) return withReleaseTimes(catalog, ...ready, overrides);
    // TVMaze is slow (cold caches after a restart, rate limit): pages never wait on it and nothing is released early.
    const pending = withReleaseTimes(catalog, null, null, RELEASE_TIMING_PENDING, overrides);
    if (!fresh) {
      pendingTimingBase.set(pending, catalog);
      void timing.then(result => setTimeout(() => settleCatalogTiming(tmdbId, catalog, result), 0));
    }
    return pending;
  };
  return fresh ? loadCatalog() : catalogCache.get(`tmdb:${tmdbId}`, loadCatalog);
}

/**
 * Release timing of a page-load catalog whose TVMaze answer missed the deadline. Upcoming and Home must not treat it
 * as final: it settles (re-timed, or final TMDB-only) once TVMaze answers. See settleCatalogTiming.
 */
export const RELEASE_TIMING_PENDING = 'TVMaze timing pending';
export const releaseTimingPending = (catalog: Catalog | null | undefined) => catalog?.releaseTiming?.reason === RELEASE_TIMING_PENDING;
/** Each pending catalog -> the TMDB catalog it was built from, so only that exact catalog is ever re-timed. */
const pendingTimingBase = new WeakMap<Catalog, Catalog>();
const timingSettledListeners = new Set<() => void>();
/** Called whenever a catalog's release timing becomes final (Upcoming recovery listens). */
const notifyTimingSettled = () => { for (const listener of timingSettledListeners) listener(); };

/**
 * TVMaze answered after a page load's deadline: re-time the cached catalog in place from the TMDB data already loaded
 * (no second TMDB load), or record the final TMDB-only reason when TVMaze has no verified schedule. Only the catalog
 * that this load cached is changed: a newer catalog, or a reload in flight (which times itself), is never overwritten.
 * Deferred by the caller to a macrotask so the cache has stored the pending catalog first.
 */
function settleCatalogTiming(tmdbId: number, base: Catalog, result: [ReleaseSchedule | null, number | null, string], attempt = 0) {
  const [schedule, tvmazeId, reason] = result;
  const key = `tmdb:${tmdbId}`;
  const ours = (value: Catalog | undefined) => !!value && pendingTimingBase.get(value) === base;
  if (catalogCache.update(key, current => ours(current) ? withReleaseTimes(base, schedule, tvmazeId, reason, releaseOverridesFor(tmdbId)) : current)) {
    if (!ours(catalogCache.peek(key))) notifyTimingSettled();
    return;
  }
  if (!ours(catalogCache.peek(key))) return; // replaced, removed, or a reload will replace it
  // A reload is in flight: it times itself when it succeeds. If it fails, the cache keeps our pending copy (for the
  // catalog's retry window), so check again shortly and re-time it then; only as a last resort mark it stale.
  if (attempt < SETTLE_RECHECKS) setTimeout(() => settleCatalogTiming(tmdbId, base, result, attempt + 1), SETTLE_RECHECK_MS).unref?.();
  else catalogCache.expire(key);
}
const SETTLE_RECHECKS = 3;
const SETTLE_RECHECK_MS = 2_000;

/**
 * The verified TVMaze schedule used to time episode releases, or null with the reason TMDB dates alone decide.
 * Same identity and cached schedules as Upcoming, notifications and automatic statuses, but stricter: only an
 * identity proven by TheTVDB/IMDb IDs and a schedule whose last refresh succeeded. Never throws: TVMaze problems only
 * make releases later (TMDB date fallback), never break or advance tracking.
 */
async function releaseSchedule(tmdbId: number, name: string, overview: string | null): Promise<[ReleaseSchedule | null, number | null, string]> {
  try {
    // Only TheTVDB/IMDb-proven identities time releases, so never start TVMaze's title search from here.
    const ids = await tmdb.getExternalIds(tmdbId);
    if (!ids.tvdbId && !ids.imdbId) return [null, null, 'TMDB lists no TheTVDB or IMDb ID'];
    const identity = await resolveShowIdentity(tmdbId, { name, overview });
    if (identity.status !== 'verified') return [null, null, `TVMaze identity ${identity.reason}`];
    if (identity.method !== 'external_id') return [null, identity.tvmazeId, 'TVMaze identity matched by title only'];
    const schedule = await getSchedule(identity.tvmazeId);
    if (schedule.stale) return [null, identity.tvmazeId, 'TVMaze schedule is stale'];
    return [{ show: schedule.show, episodes: schedule.episodes }, identity.tvmazeId, 'verified'];
  } catch { return [null, null, 'TVMaze unavailable']; }
}

/**
 * Cinetra's effective release instant for one episode, as every tracking page sees it (the cached catalog, timed by
 * release-rule.model). `numberingVerified` says whether TVMaze's season/episode numbers are known to mean the same
 * episodes as TMDB's for this series (only then may a TVMaze record be paired with this TMDB episode by number).
 * Throws when the catalog cannot be loaded; callers decide what "unknown" means for them.
 */
export async function effectiveRelease(show: { name: string; tmdbId: number; overview?: string | null }, season: number, number: number):
  Promise<{ found: boolean; releaseAt: string | null; releaseSource: ReleaseSource | null; numberingVerified: boolean }> {
  const catalog = await catalogFor(show);
  const episode = catalog.episodes.find(e => e.season === season && e.number === number);
  return { found: !!episode, releaseAt: episode?.releaseAt ?? null, releaseSource: episode?.releaseSource ?? null, numberingVerified: catalog.releaseTiming?.source === 'tvmaze' };
}

/**
 * TMDB's label and air date for one episode, from the cached catalog (warmed hourly for every linked show), for
 * notification wording only. Null when TMDB has no such episode or the catalog is unavailable.
 */
export async function tmdbEpisodeInfo(show: { name: string; tmdbId: number }, season: number, number: number): Promise<{ episodeType: string | null; airDate: string | null } | null> {
  const catalog = await catalogFor(show);
  const episode = catalog.episodes.find(e => e.season === season && e.number === number);
  return episode ? { episodeType: episode.episodeType ?? null, airDate: episode.airDate ?? null } : null;
}

const unwatchesOf = (showId: string) => prisma.episodeUnwatch.findMany({ where: { showId }, select: { season: true, episode: true } });

async function load(showId: string, userId: string) {
  const show = await prisma.show.findFirst({ where: { id: showId, userId } });
  if (!show) throw new EpisodeGuideError(404, 'Show not found');
  const [catalog, watches, unwatches] = await Promise.all([catalogFor(show), prisma.episodeWatch.findMany({ where: { showId }, select: { season: true, episode: true, watchedAt: true } }), unwatchesOf(showId)]);
  const { legacy, episodes } = mergeShowEpisodes(show, catalog, watches, now(), unwatches);
  return { show, catalog, episodes, watches, unwatches, legacy };
}

/**
 * The merged per-episode watch state and progress verdict for one show, as every page sees it. Used by automatic
 * status management. Throws when TMDB episode data cannot be loaded (the caller then changes nothing).
 */
export async function trackingState(show: ShowRow, fresh = false) {
  const [catalog, watches, unwatches] = await Promise.all([catalogFor(show, fresh), prisma.episodeWatch.findMany({ where: { showId: show.id }, select: { season: true, episode: true, watchedAt: true } }), unwatchesOf(show.id)]);
  const at = now();
  const { legacy, episodes } = mergeShowEpisodes(show, catalog, watches, at, unwatches);
  const progress = calculateTrackingProgress(episodes, catalog, legacy.needsReview, toBroadcastStatus(catalog.broadcastStatus), catalog.inProduction, catalog.nextEpisodeAnnounced, at, true);
  // `today` (a UTC date) is what automatic statuses compare TMDB dates with; their own TVMaze verification is unchanged.
  return { catalog, episodes, watches, unwatches, progress, today: at.slice(0, 10) };
}

/** Distinguish a missing association from authentication, not-found and transient TMDB failures. */
export function classifyMetadataFailure(error: unknown): MetadataFailure {
  if (error instanceof EpisodeGuideError && error.status === 404) return 'no_tmdb_association';
  if (error instanceof Error && error.message === TMDB_AUTH_CONFIGURATION_ERROR) return 'tmdb_auth_failed';
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  if (status === 401 || status === 403) return 'tmdb_auth_failed';
  if (status === 404) return 'tmdb_not_found';
  return 'tmdb_unavailable';
}

export type ShowRow = NonNullable<Awaited<ReturnType<typeof prisma.show.findFirst>>>;
async function summarize(show: ShowRow, watches: { season: number; episode: number; watchedAt: Date }[], unwatches: UnwatchRecord[] = []) {
  let catalog: Catalog | null = null;
  let metadataError: string | null = null;
  let metadataFailure: MetadataFailure | null = null;
  try { catalog = await catalogFor(show); } catch (error) {
    // Saved positions remain available without a provider; the cause is classified so pages can explain it.
    metadataError = error instanceof Error ? error.message : 'TMDB metadata unavailable';
    metadataFailure = classifyMetadataFailure(error);
  }
  return buildTrackingSummary(show, catalog, metadataError, watches, now(), metadataFailure, unwatches);
}

export async function getTrackingSummary(showId: string, userId: string) {
  const show = await prisma.show.findFirst({ where: { id: showId, userId } });
  if (!show) throw new EpisodeGuideError(404, 'Show not found');
  const [watches, unwatches] = await Promise.all([prisma.episodeWatch.findMany({ where: { showId }, select: { season: true, episode: true, watchedAt: true } }), unwatchesOf(showId)]);
  return summarize(show, watches, unwatches);
}

/** Every show's summary: two database queries for the whole library, and at most 12 catalogs loading at once. */
export async function getLibraryTracking(userId: string) {
  const [shows, watches, unwatches] = await Promise.all([
    prisma.show.findMany({ where: { userId } }),
    prisma.episodeWatch.findMany({ where: { show: { userId } }, select: { showId: true, season: true, episode: true, watchedAt: true } }),
    prisma.episodeUnwatch.findMany({ where: { show: { userId } }, select: { showId: true, season: true, episode: true } }),
  ]);
  const byShow = new Map<string, { season: number; episode: number; watchedAt: Date }[]>();
  for (const w of watches) byShow.set(w.showId, [...(byShow.get(w.showId) || []), { season: w.season, episode: w.episode, watchedAt: w.watchedAt }]);
  const unwatchedByShow = new Map<string, UnwatchRecord[]>();
  for (const u of unwatches) unwatchedByShow.set(u.showId, [...(unwatchedByShow.get(u.showId) || []), { season: u.season, episode: u.episode }]);
  return mapLimit(shows, 12, async show => {
    try { return { ...(await summarize(show, byShow.get(show.id) || [], unwatchedByShow.get(show.id) || [])), error: null }; }
    catch (error) { return { showId: show.id, error: error instanceof Error ? error.message : 'Episode guide unavailable' }; }
  });
}

const scheduleMatchCache = new Map<string, { until: number; value: Promise<ScheduleMatch | { tmdbId: null; reason: 'search_failed' }> }>();
/** Schedule-only TMDB identity for a show without a stored association. Cached; never persisted. */
function scheduleOnlyTMDBMatch(show: { id: string; name: string; overview: string | null }, linkedTmdbIds: ReadonlySet<number>) {
  const key = `${show.id}:${show.name}:${show.overview || ''}:${[...linkedTmdbIds].sort().join(',')}`;
  const cached = scheduleMatchCache.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = tmdb.searchTVCandidates(show.name)
    .then(candidates => chooseScheduleOnlyTMDBMatch(show, candidates, linkedTmdbIds))
    .catch(() => { scheduleMatchCache.set(key, { until: Date.now() + 60_000, value }); return { tmdbId: null, reason: 'search_failed' as const }; });
  if (scheduleMatchCache.size > 1000) scheduleMatchCache.delete(scheduleMatchCache.keys().next().value!);
  scheduleMatchCache.set(key, { until: Date.now() + 12 * 60 * 60_000, value });
  return value;
}

/** Where an error came from, so Upcoming can say which provider was unreachable. */
const providerOf = (error: unknown): 'TMDB' | 'TVMaze' => axios.isAxiosError(error) && String(error.config?.baseURL || '').includes('tvmaze') ? 'TVMaze' : 'TMDB';

/**
 * TVMaze identity for a TMDB series (cached): TheTVDB/IMDb IDs TMDB lists first, then the strict title fallback.
 * Shared by Upcoming and new-episode notifications so both trust exactly the same matches.
 */
export function resolveShowIdentity(seriesId: number, show: { name: string; overview: string | null }, fresh = false) {
  const provider = fresh ? new TMDBApiService() : tmdb;
  return resolveIdentity({
    tmdbId: seriesId,
    externalIds: () => provider.getExternalIds(seriesId),
    evidence: async () => {
      const details = await provider.getShow(seriesId);
      return { names: [details.name, details.original_name, show.name], firstAirDate: details.first_air_date || null, overview: details.overview || show.overview || null };
    },
  }, fresh);
}

type UpcomingShowRow = { id: string; name: string; overview: string | null; posterURL: string | null; status: string | null; completed: boolean; tmdbId: number | null; tvmazeId: number | null };
/**
 * One show's TVMaze-only schedule. Identity: the stored TMDB association (or a strictly corroborated schedule-only
 * TMDB match, never stored) gives TheTVDB/IMDb IDs, which select the TVMaze series. Anything unverifiable is
 * returned for review and contributes no dates. TMDB dates are never used here.
 */
async function upcomingOutcome(show: UpcomingShowRow, linkedTmdbIds: ReadonlySet<number>, cutoff: string): Promise<ShowOutcome> {
  const library = { id: show.id, name: show.name, posterURL: show.posterURL, status: show.status || (show.completed ? 'completed' : null) };
  let tmdbId = show.tmdbId;
  let tmdbBasis: 'linked' | 'schedule_match' = 'linked';
  if (!tmdbId) {
    const match = await scheduleOnlyTMDBMatch(show, linkedTmdbIds);
    if (match.tmdbId === null) return match.reason === 'search_failed' ? { kind: 'unavailable', show: library, provider: 'TMDB' } : { kind: 'review', show: library, reason: 'no_tmdb_identity' };
    tmdbId = match.tmdbId; tmdbBasis = 'schedule_match';
  }
  let identity: Awaited<ReturnType<typeof resolveIdentity>>;
  try { identity = await resolveShowIdentity(tmdbId, show); }
  catch (error) { return { kind: 'unavailable', show: library, provider: providerOf(error) }; }
  if (identity.status !== 'verified') return { kind: 'review', show: library, reason: identity.reason };
  if (show.tvmazeId && show.tvmazeId !== identity.tvmazeId) return { kind: 'review', show: library, reason: 'stored_tvmaze_conflict' };
  try {
    const schedule = await getSchedule(identity.tvmazeId);
    const { episodes, excluded } = selectScheduledEpisodes(schedule.episodes, cutoff);
    if (tmdbBasis !== 'linked') return { kind: 'scheduled', show: library, tvmaze: schedule.show, method: identity.method, tmdbBasis, episodes, excluded, stale: schedule.stale };
    // An episode whose TVMaze date has passed stays listed while Cinetra has not released it yet (conservative
    // fallback), so it is never missing from both Upcoming and Home. Counts keep the usual cutoff.
    const now = new Date().toISOString();
    const recent = selectScheduledEpisodes(schedule.episodes, addDays(cutoff, -2)).episodes;
    const { episodes: timed, timingPending } = await withCatalogReleaseTimes({ name: show.name, tmdbId, overview: show.overview }, recent);
    return {
      kind: 'scheduled', show: library, tvmaze: schedule.show, method: identity.method, tmdbBasis, excluded, stale: schedule.stale,
      // While its timing is pending, a show keeps its recent past-dated episodes (without release times) so clients
      // can complete them from their last complete schedule when the episode and date still match; pages drop
      // past-dated entries without a release time, as before.
      episodes: timingPending ? timed : timed.filter(e => e.airDate >= cutoff || (!!e.releaseAt && e.releaseAt > now)), releaseTimingPending: timingPending,
    };
  } catch { return { kind: 'unavailable', show: library, provider: 'TVMaze' }; }
}

/** How long an Upcoming build waits for one show's TMDB catalog before listing its dates without release times. */
const UPCOMING_CATALOG_WAIT_MS = 3000;
/**
 * Pair TVMaze's scheduled episodes with Cinetra's effective release instants (the cached TMDB catalog), so Upcoming
 * shows the same availability as Home and the Watch Room. Only when TVMaze's numbering is verified against TMDB for
 * this series; otherwise, or when the catalog is unavailable, releases keep their TVMaze date alone (as before).
 *
 * `timingPending` is true only while the answer is not final yet: the catalog was still loading at the deadline, or it
 * carries RELEASE_TIMING_PENDING (TVMaze missed the catalog's own deadline). A legitimately TMDB-only catalog
 * (unverified numbering or identity) and a failed TMDB load are final, as before.
 */
async function withCatalogReleaseTimes<E extends { season: number; number: number }>(show: { name: string; tmdbId: number; overview: string | null }, episodes: E[]) {
  const none = (timingPending: boolean) => ({ episodes: episodes.map(e => ({ ...e, releaseAt: null, releaseSource: null })), timingPending });
  if (!episodes.length) return none(false);
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const loading = catalogFor(show).catch(() => null);
  const catalog = await Promise.race([loading, new Promise<null>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(null); }, UPCOMING_CATALOG_WAIT_MS); })]).finally(() => clearTimeout(timer));
  if (!catalog) {
    // Still loading at the deadline: Upcoming recovers as soon as it has loaded with final timing.
    if (timedOut) void loading.then(loaded => { if (loaded && !releaseTimingPending(loaded)) notifyTimingSettled(); });
    return none(timedOut);
  }
  if (releaseTimingPending(catalog)) return none(true);
  if (catalog.releaseTiming?.source !== 'tvmaze') return none(false);
  return {
    timingPending: false,
    episodes: episodes.map(e => {
      const match = catalog.episodes.find(c => c.season === e.season && c.number === e.number);
      return { ...e, releaseAt: match?.releaseAt ?? null, releaseSource: match?.releaseSource ?? null };
    }),
  };
}

async function buildUpcomingReleases(userId: string, progress: { done: number; total: number }, force: boolean) {
  const shows = await prisma.show.findMany({ where: { userId }, select: { id: true, name: true, overview: true, posterURL: true, status: true, completed: true, tmdbId: true, tvmazeId: true } });
  progress.total = shows.length;
  const linkedTmdbIds = new Set(shows.flatMap(show => (show.tmdbId ? [show.tmdbId] : [])));
  // The earliest calendar day that is still "today" somewhere; pages drop what is before the viewer's own today.
  const cutoff = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  // Refresh changed provider records independently; never block the schedule on the entire updates feed.
  void checkForUpdates(force ? 2 * 60_000 : 30 * 60_000);
  const outcomes = await mapLimit(shows, 8, async show => { try { return await upcomingOutcome(show, linkedTmdbIds, cutoff); } finally { progress.done++; } });
  return assembleUpcoming(outcomes, new Date().toISOString());
}

const buildProgress = new Map<string, { done: number; total: number }>();
const lastForcedRefresh = new Map<string, number>();
function upcomingLoader(userId: string, force: boolean) {
  return () => {
    const progress = { done: 0, total: 0 };
    buildProgress.set(userId, progress);
    return buildUpcomingReleases(userId, progress, force).then(result => {
      const previous = upcomingCache.peek(userId);
      // Provider outages must not replace a usable last-good schedule with a partial one. An incomplete previous
      // schedule (release timing still pending) is not last-good: the new build replaces it.
      const value = previous && !previous.releaseTimingPending && result.coverage.unavailableShows > 0 ? { ...previous, stale: true } : result;
      setTimeout(() => afterUpcomingBuild(userId, value), 0); // once the cache holds this value
      return value;
    });
  };
}
function upcomingFor(userId: string, force = false) {
  const load = upcomingLoader(userId, force);
  return force ? upcomingCache.refresh(userId, load) : upcomingCache.get(userId, load);
}

/**
 * Recovery of a schedule built while some release timing was still pending (the first minutes after a restart, while
 * TVMaze's rate limit works through the library). Such a schedule is never cached as fresh, so the next request
 * rebuilds it, and a bounded background recovery rebuilds it without waiting for a request: shortly after a catalog's
 * timing settles, at most once every `minGapMs`, at most `maxAttempts` times and within `windowMs` of the first
 * pending build. Rebuilds read only cached TVMaze schedules and catalogs (and join loads already in flight), so they add
 * no provider requests. Page requests rebuild it at most once every `minGapMs` (it stays fresh that long).
 * A build that also has provider failures (`unavailable`/`stale`) keeps the normal freshness and gets no background
 * recovery: rebuilding it on every poll would repeat the failing provider requests (uncached failures) and starve the
 * rate-limited TVMaze queue the pending timing waits for. It stays flagged and refreshes as before.
 * Background attempts: `settleDelayMs` after a catalog's timing settles, otherwise every `fallbackMs`; never more often
 * than `minGapMs`, at most `maxAttempts` times and within `windowMs` of the first pending build. A recovery episode ends
 * with a complete build or a library change; after it is exhausted, requests still rebuild on demand and a new episode
 * can start after `cooldownMs`.
 */
export const UPCOMING_RECOVERY = { minGapMs: 5_000, settleDelayMs: 1_000, fallbackMs: 30_000, maxAttempts: 20, windowMs: 10 * 60_000, cooldownMs: 30 * 60_000 };
type Recovery = { timer?: NodeJS.Timeout; dueAt: number; attempts: number; startedAt: number; lastAttemptAt: number };
const recoveries = new Map<string, Recovery>();

function afterUpcomingBuild(userId: string, value: UpcomingResponse) {
  if (upcomingCache.peek(userId) !== value) return; // replaced or invalidated meanwhile
  if (!value.releaseTimingPending) { stopUpcomingRecovery(userId); return; }
  if (value.stale || value.coverage.unavailableShows > 0) return;
  upcomingCache.expire(userId, UPCOMING_RECOVERY.minGapMs);
  scheduleUpcomingRecovery(userId, UPCOMING_RECOVERY.fallbackMs);
}

function scheduleUpcomingRecovery(userId: string, delayMs: number) {
  const now = Date.now();
  let recovery = recoveries.get(userId);
  if (recovery && recovery.attempts >= UPCOMING_RECOVERY.maxAttempts && now - recovery.lastAttemptAt >= UPCOMING_RECOVERY.cooldownMs) recovery = undefined;
  if (!recovery) { recovery = { attempts: 0, startedAt: now, lastAttemptAt: 0, dueAt: Infinity }; recoveries.set(userId, recovery); }
  if (recovery.attempts >= UPCOMING_RECOVERY.maxAttempts || now - recovery.startedAt >= UPCOMING_RECOVERY.windowMs) {
    clearTimeout(recovery.timer); recovery.timer = undefined; recovery.attempts = UPCOMING_RECOVERY.maxAttempts; return;
  }
  const dueAt = Math.max(now + delayMs, recovery.lastAttemptAt + UPCOMING_RECOVERY.minGapMs);
  if (recovery.timer && recovery.dueAt <= dueAt) return; // an earlier attempt is already scheduled
  clearTimeout(recovery.timer);
  const current = recovery;
  current.dueAt = dueAt;
  current.timer = setTimeout(() => {
    current.timer = undefined; current.dueAt = Infinity;
    if (recoveries.get(userId) !== current) return;
    current.attempts++; current.lastAttemptAt = Date.now();
    void upcomingCache.refresh(userId, upcomingLoader(userId, false)).catch(() => { /* the next attempt or request retries */ });
  }, Math.max(0, dueAt - now));
  current.timer.unref?.();
}

function stopUpcomingRecovery(userId: string) {
  clearTimeout(recoveries.get(userId)?.timer);
  recoveries.delete(userId);
}

// A catalog's timing became final: bring the next attempt of every running recovery forward (still rate-limited).
timingSettledListeners.add(() => { for (const userId of recoveries.keys()) scheduleUpcomingRecovery(userId, UPCOMING_RECOVERY.settleDelayMs); });

/** Tests only: recovery state per user. */
export const upcomingRecoveryStateForTests = (userId: string) => { const r = recoveries.get(userId); return r ? { attempts: r.attempts, scheduled: !!r.timer } : null; };

/** How long a request waits for a first (cold) build before answering "building" with progress. */
const BUILD_WAIT_MS = 250;
/**
 * The user's TVMaze schedule. Cached per user (stale-while-revalidate). `refresh` rebuilds now (at most every 30
 * seconds) and re-checks TVMaze's updates feed; a cold build that takes longer than a few seconds answers
 * `{ status: 'building' }` so pages never hang, and finishes in the background.
 */
export async function getUpcomingReleases(userId: string, options: { refresh?: boolean } = {}): Promise<(UpcomingResponse & { refreshing?: boolean; progress?: { done: number; total: number } }) | { status: 'building'; progress: { done: number; total: number } }> {
  const force = !!options.refresh && Date.now() - (lastForcedRefresh.get(userId) || 0) > 30_000;
  if (force) lastForcedRefresh.set(userId, Date.now());
  const pending = upcomingFor(userId, force);
  pending.catch(() => { /* reported to the waiting request, or retried on the next one */ });
  let timer: NodeJS.Timeout | undefined;
  const waited = await Promise.race([pending, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), BUILD_WAIT_MS); })]).finally(() => clearTimeout(timer));
  if (waited) return upcomingCache.isRefreshing(userId) ? { ...waited, refreshing: true, progress: { ...(buildProgress.get(userId) || { done: 0, total: 0 }) } } : waited;
  const previous = upcomingCache.peek(userId);
  if (previous) return { ...previous, refreshing: true, progress: { ...(buildProgress.get(userId) || { done: 0, total: 0 }) } };
  return { status: 'building', progress: { ...(buildProgress.get(userId) || { done: 0, total: 0 }) } };
}

/** Drop one series' cached TMDB catalog so the next read reloads it (provider data changed; also used by tests). */
export function invalidateCatalog(tmdbId: number) { catalogCache.delete(`tmdb:${tmdbId}`); }

/** The library changed (show added, removed or re-linked): the next request gets the current list and rebuilds it. */
export function invalidateUpcoming(userId: string) {
  stopUpcomingRecovery(userId);
  upcomingCache.delete(userId);
}

/**
 * A personal status change does not change any schedule, only the status label Upcoming carries for that show:
 * relabel the cached schedule in place instead of rebuilding the whole library. When a rebuild is already running
 * (it may have read the old status), the cache is invalidated as before.
 */
export function patchUpcomingShowStatus(userId: string, showId: string, status: string | null) {
  const relabel = <T extends { showId: string; showStatus: string | null }>(rows: T[]) => rows.map(row => row.showId === showId ? { ...row, showStatus: status } : row);
  if (!upcomingCache.update(userId, value => ({ ...value, releases: relabel(value.releases), returningTba: relabel(value.returningTba) }))) invalidateUpcoming(userId);
}

/**
 * The tracking summary right after a personal status change, from the committed row and the cached catalog: database
 * reads only, never a provider call. Null when the catalog is not cached (the client then reads it normally).
 */
export async function cachedTrackingSummary(showId: string, userId: string) {
  const show = await prisma.show.findFirst({ where: { id: showId, userId } });
  const catalog = show?.tmdbId ? catalogCache.peek(`tmdb:${show.tmdbId}`) : undefined;
  if (!show || !catalog) return null;
  const [watches, unwatches] = await Promise.all([prisma.episodeWatch.findMany({ where: { showId }, select: { season: true, episode: true, watchedAt: true } }), unwatchesOf(showId)]);
  return buildTrackingSummary(show, catalog, null, watches, now(), null, unwatches);
}

let warmup: { state: 'idle' | 'running' | 'done' | 'failed'; startedAt?: string; finishedAt?: string; catalogs?: number; users?: number } = { state: 'idle' };
/**
 * Fill the caches in the background after the server starts, so the first visitor after a deploy does not wait for
 * hundreds of TMDB requests and rate-limited TVMaze lookups. Read-only; failures are logged and ignored.
 */
export async function warmCaches() {
  if (warmup.state === 'running') return;
  warmup = { state: 'running', startedAt: new Date().toISOString() };
  try {
    const linked = await prisma.show.findMany({ where: { tmdbId: { not: null } }, select: { name: true, tmdbId: true, overview: true }, distinct: ['tmdbId'] });
    // Upcoming reads these catalogs for release times (withCatalogReleaseTimes). Both warm in parallel anyway, so the
    // schedule is not held back by TMDB: shows whose catalog timing is still pending are flagged, and the schedule
    // completes through the bounded recovery in upcomingLoader as their timing settles (TVMaze is rate-limited).
    const catalogs = mapLimit(linked, 6, show => catalogFor(show).catch(() => null));
    const users = await prisma.show.findMany({ select: { userId: true }, distinct: ['userId'] });
    for (const { userId } of users) await upcomingFor(userId).catch(() => null);
    await catalogs;
    warmup = { ...warmup, state: 'done', finishedAt: new Date().toISOString(), catalogs: catalogCache.size, users: users.length };
  } catch {
    warmup = { ...warmup, state: 'failed', finishedAt: new Date().toISOString() };
  }
  console.log(`Cache warm-up ${warmup.state}: ${warmup.catalogs ?? 0} catalogs, ${warmup.users ?? 0} users`);
}

/** Public, non-sensitive health: whether TMDB authentication works and whether caches are warm. No user data. */
const tmdbHealthCache = new SWRCache<{ status: 'ok' | 'auth_failed' | 'not_configured' | 'unavailable'; httpStatus: number | null; checkedAt: string }>({ freshMs: 5 * 60_000, staleMs: 5 * 60_000 });
export async function getHealth() {
  const tmdbHealth = await tmdbHealthCache.get('tmdb', async () => {
    try { await tmdb.ping(); return { status: 'ok' as const, httpStatus: 200, checkedAt: new Date().toISOString() }; }
    catch (error) {
      const failure = classifyMetadataFailure(error);
      const httpStatus = axios.isAxiosError(error) ? error.response?.status ?? null : null;
      const notConfigured = error instanceof Error && error.message === TMDB_AUTH_CONFIGURATION_ERROR;
      return { status: notConfigured ? 'not_configured' as const : failure === 'tmdb_auth_failed' ? 'auth_failed' as const : 'unavailable' as const, httpStatus, checkedAt: new Date().toISOString() };
    }
  });
  // Schedule match totals across libraries (counts only; no titles or user data).
  const built = upcomingCache.keys().flatMap(key => { const value = upcomingCache.peek(key); return value ? [value] : []; });
  const sum = (pick: (c: UpcomingResponse['coverage']) => number) => built.reduce((n, v) => n + pick(v.coverage), 0);
  const schedule = { source: 'TVMaze', evaluatedShows: sum(c => c.evaluatedShows), verifiedShows: sum(c => c.verifiedShows), verifiedByExternalId: sum(c => c.verifiedByExternalId), verifiedByTitle: sum(c => c.verifiedByTitle), needsReview: sum(c => c.unresolvedShows), unavailable: sum(c => c.unavailableShows), stale: built.some(v => v.stale) };
  // Manual release times: configuration state and how the cached catalogs applied each entry (no user data).
  const config = loadReleaseOverrides();
  const applied: Record<string, number> = {};
  for (const key of catalogCache.keys()) for (const outcome of catalogCache.peek(key)?.releaseTiming?.overrides ?? []) applied[outcome.status] = (applied[outcome.status] || 0) + 1;
  const releaseOverrides = { file: config.file ? 'present' : 'missing', valid: config.overrides.length, rejected: config.rejected.map(r => ({ id: r.id, reasons: r.reasons })), error: config.error, episodes: applied };
  return { tmdb: tmdbHealth, schedule, releaseOverrides, caches: { catalogs: catalogCache.size, upcomingUsers: upcomingCache.size, tvmaze: tvmazeCacheStats(), warmup } };
}

export async function getEpisodeGuide(showId: string, userId: string, season: number) {
  if (!validNumber(season, 1)) throw new EpisodeGuideError(400, 'Invalid season');
  const { catalog, episodes, watches } = await load(showId, userId);
  if (!catalog.seasons.some(s => s.number === season)) throw new EpisodeGuideError(404, 'Season not found');
  return { seasons: catalog.seasons, season, episodes: episodes.filter(e => e.season === season), watched: watches };
}

/** Whether the show's legacy saved position covers an episode (ignoring unwatch records). */
const positionCovers = (show: { seasonsWatched: number; episodesWatched: number }, catalog: Catalog, season: number, episode: number) =>
  (show.seasonsWatched > 0 || show.episodesWatched > 0) && calculateLegacyCoverage(show.seasonsWatched, show.episodesWatched, catalog, now()).covered.has(episodeKey(season, episode));

/**
 * Mark one episode watched or not watched.
 *
 * The legacy saved position (seasonsWatched/episodesWatched) is never rewritten here. Episodes it covers are unwatched
 * with an EpisodeUnwatch record, and watching such an episode again removes that record, which restores exactly the
 * previous state. Other episodes use individual EpisodeWatch records, as before. Each change runs in a transaction
 * that locks the show row, so concurrent taps cannot interleave.
 */
export async function setEpisodeWatched(showId: string, userId: string, season: number, episode: number, watched: boolean, fast = false) {
  if (!validNumber(season, 1) || !validNumber(episode, 1) || typeof watched !== 'boolean') throw new EpisodeGuideError(400, 'Invalid episode update');
  const owner = await prisma.show.findFirst({ where: { id: showId, userId } });
  if (!owner) throw new EpisodeGuideError(404, 'Show not found');
  const cached = owner.tmdbId ? catalogCache.peek(`tmdb:${owner.tmdbId}`) : undefined;
  if (fast && !cached) throw new EpisodeGuideError(409, 'Episode metadata expired. Reload the episode guide and retry.');
  const catalog = cached ?? await catalogFor(owner);
  const found = catalog.episodes.find(e => e.season === season && e.number === episode);
  if (!found) throw new EpisodeGuideError(404, 'Episode not found');
  if (watched && !isEpisodeReleased(found, now())) throw new EpisodeGuideError(400, 'Episode has not aired');
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Show" WHERE id = ${showId} AND "userId" = ${userId} FOR UPDATE`;
    const show = await tx.show.findFirst({ where: { id: showId, userId } });
    if (!show) throw new EpisodeGuideError(404, 'Show not found');
    if (show.tmdbId !== owner.tmdbId) throw new EpisodeGuideError(409, 'Series match changed. Reload the episode guide.');
    await protectUnrecordedCompletion(tx, show);
    const [explicit, unwatch] = await Promise.all([
      tx.episodeWatch.findUnique({ where: { showId_season_episode: { showId, season, episode } } }),
      tx.episodeUnwatch.findUnique({ where: { showId_season_episode: { showId, season, episode } } }),
    ]);
    const covered = positionCovers(show, catalog, season, episode);
    let changed = false;
    if (watched) {
      if (explicit || (covered && !unwatch)) return;                       // already watched
      if (unwatch) { await tx.episodeUnwatch.delete({ where: { id: unwatch.id } }); changed = true; }
      if (!covered) { await tx.episodeWatch.create({ data: { showId, season, episode } }); changed = true; }
    } else {
      if (explicit) { await tx.episodeWatch.delete({ where: { id: explicit.id } }); changed = true; }
      if (covered && !unwatch) { await tx.episodeUnwatch.create({ data: { showId, season, episode } }); changed = true; }
    }
    // Repeating an action that is already in effect records nothing.
    if (changed) await recordPersonalActivity(tx, showId);
  });
  if (!fast) return getTrackingSummary(showId, userId);
  // The write is committed: a failed read here must never turn the acknowledgement into an error.
  return savedEpisodeState(showId, userId, owner.tmdbId, season, catalog).catch(() => null);
}

/**
 * The confirmed progress after an episode change, read after the commit and built from the catalog the change was
 * validated against: database reads only, never a provider call. Null when the show was re-linked meanwhile (the
 * client then reloads normally).
 */
async function savedEpisodeState(showId: string, userId: string, tmdbId: number | null, season: number, catalog: Catalog) {
  const show = await prisma.show.findFirst({ where: { id: showId, userId } });
  if (!show || show.tmdbId !== tmdbId) return null;
  const [watches, unwatches] = await Promise.all([prisma.episodeWatch.findMany({ where: { showId }, select: { season: true, episode: true, watchedAt: true } }), unwatchesOf(showId)]);
  const at = now();
  const summary = buildTrackingSummary(show, catalog, null, watches, at, null, unwatches);
  const { episodes } = mergeShowEpisodes(show, catalog, watches, at, unwatches);
  return { summary, guide: { seasons: catalog.seasons, season, episodes: episodes.filter(e => e.season === season), watched: watches } };
}

/** Mark every released, not yet watched regular episode of one season watched (same rules as single episodes). */
export async function setSeasonWatched(showId: string, userId: string, season: number) {
  if (!validNumber(season, 1)) throw new EpisodeGuideError(400, 'Invalid season');
  const { catalog } = await load(showId, userId);
  if (!catalog.seasons.some(s => s.number === season)) throw new EpisodeGuideError(404, 'Season not found');
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Show" WHERE id = ${showId} AND "userId" = ${userId} FOR UPDATE`;
    const show = await tx.show.findFirst({ where: { id: showId, userId } });
    if (!show) throw new EpisodeGuideError(404, 'Show not found');
    await protectUnrecordedCompletion(tx, show);
    const [watches, unwatches] = await Promise.all([tx.episodeWatch.findMany({ where: { showId } }), tx.episodeUnwatch.findMany({ where: { showId, season } })]);
    const at = now();
    const merged = mergeShowEpisodes(show, catalog, watches, at, unwatches).episodes;
    const aired = merged.filter(e => e.season === season && e.number > 0 && isEpisodeReleased(e, at) && !e.watched);
    const restore = aired.filter(e => positionCovers(show, catalog, season, e.number)).map(e => e.number);
    const create = aired.filter(e => !restore.includes(e.number)).map(e => ({ showId, season, episode: e.number }));
    const restored = restore.length ? (await tx.episodeUnwatch.deleteMany({ where: { showId, season, episode: { in: restore } } })).count : 0;
    const created = create.length ? (await tx.episodeWatch.createMany({ data: create, skipDuplicates: true })).count : 0;
    if (restored || created) await recordPersonalActivity(tx, showId);
  });
  return getTrackingSummary(showId, userId);
}

/** A rematch that needs the user's explicit acknowledgement or a fresh review; carries the preview to show again. */
export class RematchConflictError extends EpisodeGuideError {
  constructor(message: string, public preview: Awaited<ReturnType<typeof previewRematch>>) { super(409, message); }
}

/**
 * Read-only: compare a show's current TMDB match with a chosen replacement, and explain how its existing progress
 * would read against the replacement. Never changes anything.
 */
export async function previewRematch(showId: string, userId: string, tmdbId: number) {
  if (!validNumber(tmdbId, 1)) throw new EpisodeGuideError(400, 'Choose a TMDB series');
  const show = await prisma.show.findFirst({ where: { id: showId, userId } });
  if (!show) throw new EpisodeGuideError(404, 'Show not found');
  let replacement: Catalog;
  try { replacement = await catalogFor({ name: show.name, tmdbId }); }
  catch (error) {
    if (classifyMetadataFailure(error) === 'tmdb_not_found') throw new EpisodeGuideError(404, 'That TMDB series could not be found');
    throw new EpisodeGuideError(502, 'TMDB is unavailable right now; nothing was changed');
  }
  const current = show.tmdbId && show.tmdbId !== tmdbId ? await catalogFor(show).catch(() => null) : show.tmdbId === tmdbId ? replacement : null;
  const [watches, duplicate] = await Promise.all([
    prisma.episodeWatch.findMany({ where: { showId }, select: { season: true, episode: true } }),
    prisma.show.findFirst({ where: { userId, tmdbId, NOT: { id: showId } }, select: { id: true, name: true } }),
  ]);
  const unchanged = show.tmdbId === tmdbId;
  return {
    showId, unchanged, currentTmdbId: show.tmdbId,
    current: show.tmdbId ? summarizeSeries(show.tmdbId, current, 'current', show, now()) : null,
    replacement: summarizeSeries(tmdbId, replacement, 'replacement', show, now()),
    duplicate, progress: analyzeRematchProgress(show, watches, replacement, now()),
    canApply: !unchanged && !duplicate,
  };
}

/**
 * Re-link one show to a different TMDB series. Only the TMDB link and TMDB-derived title, poster and overview change
 * (plus the TVMaze link, which belonged to the old series). Saved position, individual records, personal status and
 * favorite are untouched; progress that does not map is kept and needs review, never converted.
 */
export async function applyRematch(showId: string, userId: string, tmdbId: number, expectedCurrentTmdbId: number | null, acknowledgeProgress: boolean) {
  const preview = await previewRematch(showId, userId, tmdbId);
  if (preview.unchanged) return { preview, summary: await getTrackingSummary(showId, userId) };
  if (preview.duplicate) throw new RematchConflictError(`"${preview.duplicate.name}" in your library is already linked to this TMDB series.`, preview);
  if (preview.currentTmdbId !== expectedCurrentTmdbId) throw new RematchConflictError('This show changed since you reviewed it. Review the change again.', preview);
  if (preview.progress.needsAcknowledgement && !acknowledgeProgress) throw new RematchConflictError('Some saved progress does not map onto the selected series. Confirm that you want to keep it for review.', preview);
  const r = preview.replacement;
  try {
    const result = await prisma.show.updateMany({
      where: { id: showId, userId, tmdbId: expectedCurrentTmdbId },
      data: { tmdbId, tvmazeId: null, name: r.name, posterURL: r.posterURL, overview: r.overview },
    });
    if (result.count !== 1) throw new RematchConflictError('This show changed since you reviewed it. Review the change again.', preview);
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'P2002') throw new RematchConflictError('Another show in your library is already linked to this TMDB series.', preview);
    throw error;
  }
  return { preview, summary: await getTrackingSummary(showId, userId) };
}

export async function importLegacyProgress(showId: string, userId: string) {
  if (!await prisma.show.findFirst({ where: { id: showId, userId }, select: { id: true } })) throw new EpisodeGuideError(404, 'Show not found');
  throw new EpisodeGuideError(409, 'Saved counters do not prove individual episodes were watched. Edit the saved position instead.');
}
