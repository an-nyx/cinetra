import type { SonarrEpisodeResource, SonarrSeriesResource } from './sonarr-client';

/**
 * Precise episode requests for a series that is already in Sonarr.
 *
 * Everything is computed from Sonarr's own series and episode records (Sonarr IDs and Sonarr/TVDB numbering), never from
 * TMDB numbering. By default the plan only turns monitoring ON for the requested selection, and monitoring outside the
 * selection is left exactly as it is. Nothing is ever deleted or re-downloaded.
 *
 * Monitoring outside the selection matters: Sonarr's RSS sync grabs any release whose series and episodes are all
 * monitored, so episodes left monitored after their files were deleted are downloaded again without any request. Every
 * plan therefore reports them (`otherMissing`, `otherUpcoming`, `futureSeasons`, `newSeasonsMonitored`), and the user can
 * explicitly choose "only my selected episodes" (`others`), which stops monitoring them: released missing episodes and
 * future episodes are two separate choices, and neither is ever made silently.
 *
 * Sonarr semantics this relies on (verified against Sonarr v4.0.20 source):
 * - `PUT /episode/monitor` changes only the listed episode IDs (on or off).
 * - `POST /seasonpass` without `monitoringOptions` changes only the listed series/season flags and does NOT cascade to
 *   episodes (`UpdateSeries(series, updateEpisodesToMatchSeason: false)`).
 * - `PUT /series/editor` with only `seriesIds` + `monitorNewItems` changes only that field (no path change: the root
 *   folder path is not persisted, so it is empty on load; no episode cascade).
 * - Releases are grabbed only when both the series and the episode are monitored; a season's flag decides whether
 *   episodes Sonarr adds to that season later are monitored, and `monitorNewItems` whether new seasons are.
 * - `EpisodeSearch` searches exactly the listed episode IDs, one single-episode search each (season packs are rejected).
 * - Changing monitoring never cancels anything already in Sonarr's download queue.
 */
export type EpisodeState = 'downloaded' | 'missing' | 'unreleased';
export type RequestMode = 'series' | 'seasons' | 'episodes';
export const REQUEST_MODES: readonly RequestMode[] = ['series', 'seasons', 'episodes'];

export type EpisodeView = { id: number; seasonNumber: number; episodeNumber: number; title: string | null; airDateUtc: string | null; monitored: boolean; state: EpisodeState };
/** `flag` is false when Sonarr lists episodes for a season it has no season entry for (its flag cannot be set). */
export type SeasonView = { seasonNumber: number; monitored: boolean; flag: boolean; episodes: EpisodeView[] };

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;
const nonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/** An episode is released once its UTC air time has passed; no air date means not announced yet (TBA). */
export function episodeState(episode: Pick<SonarrEpisodeResource, 'hasFile' | 'airDateUtc'>, now: number): EpisodeState {
  if (episode.hasFile === true) return 'downloaded';
  const aired = typeof episode.airDateUtc === 'string' ? Date.parse(episode.airDateUtc) : NaN;
  return Number.isFinite(aired) && aired <= now ? 'missing' : 'unreleased';
}

/** Valid episode records of this series only (a record for another series or without an ID is ignored). */
export function cleanEpisodes(episodes: SonarrEpisodeResource[] | null | undefined, seriesId: number) {
  return (Array.isArray(episodes) ? episodes : []).filter(episode => episode && positive(episode.id) && nonNegative(episode.seasonNumber) && nonNegative(episode.episodeNumber)
    && (episode.seriesId === undefined || episode.seriesId === seriesId));
}

/** The picker's data: Sonarr seasons (with their own monitored flag) and episodes, ordered by Sonarr numbering. */
export function seasonViews(series: SonarrSeriesResource, episodes: SonarrEpisodeResource[], now: number): SeasonView[] {
  const flags = new Map((series.seasons || []).filter(season => season && nonNegative(season.seasonNumber)).map(season => [season.seasonNumber, season.monitored === true]));
  const bySeason = new Map<number, EpisodeView[]>();
  for (const episode of episodes) {
    const list = bySeason.get(episode.seasonNumber) || [];
    list.push({
      id: episode.id as number, seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber,
      title: typeof episode.title === 'string' && episode.title.trim() ? episode.title.trim().slice(0, 200) : null,
      airDateUtc: typeof episode.airDateUtc === 'string' && Number.isFinite(Date.parse(episode.airDateUtc)) ? new Date(episode.airDateUtc).toISOString() : null,
      monitored: episode.monitored === true, state: episodeState(episode, now),
    });
    bySeason.set(episode.seasonNumber, list);
  }
  const numbers = [...new Set([...flags.keys(), ...bySeason.keys()])].sort((a, b) => a - b);
  return numbers.map(seasonNumber => ({ seasonNumber, monitored: flags.get(seasonNumber) === true, flag: flags.has(seasonNumber), episodes: (bySeason.get(seasonNumber) || []).sort((a, b) => a.episodeNumber - b.episodeNumber || a.id - b.id) }));
}

/**
 * "Only my selected episodes": what to stop monitoring outside the selection. `missing` = other released episodes without
 * a file; `future` = other unreleased episodes plus the automatic monitoring of episodes and seasons Sonarr adds later.
 * `confirmed` must be true whenever either is chosen (the dialog's explicit confirmation).
 */
export type OthersChoice = { missing: boolean; future: boolean; confirmed: boolean };
export const KEEP_OTHERS: OthersChoice = { missing: false, future: false, confirmed: false };

export type EpisodeRequest = {
  tvdbId: number; mode: RequestMode; seasons: number[]; episodeIds: number[]; search: boolean;
  /** Defaults to keeping all other monitoring exactly as it is. */
  others: OthersChoice;
  /** What the confirmation showed. If Sonarr's data changed meanwhile, the request is refused instead of doing something else. */
  expected: { monitor: number; seasons: number; search: number; enableSeries: boolean; unmonitor: number; unflag: number; stopNewSeasons: boolean; exact?: ExactConfirmation };
};

/**
 * The exact episode IDs and season numbers the confirmation showed for every change. Compared as sets, so a selection
 * whose counts stay the same but whose episodes changed is refused. Required whenever anything outside the selection
 * stops being monitored; requests from older clients without it may only turn monitoring on and are checked by counts.
 */
export type ExactConfirmation = { monitorIds: number[]; seasons: number[]; searchIds: number[]; unmonitorIds: number[]; unflagSeasons: number[] };
const EXACT_KEYS = ['monitorIds', 'seasons', 'searchIds', 'unmonitorIds', 'unflagSeasons'] as const;

const MAX_EPISODES = 5000;
const MAX_SEASONS = 300;
const intList = (value: unknown, max: number, valid: (item: unknown) => boolean) => Array.isArray(value) && value.length <= max && value.every(valid) ? [...new Set(value as number[])] : null;

/** Strict shape check. Unknown fields are refused, and the selection must fit the mode exactly. */
export function parseEpisodeRequest(body: unknown): { ok: true; value: EpisodeRequest } | { ok: false; message: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: 'Invalid request.' };
  const value = body as Record<string, unknown>;
  const allowed = new Set(['tvdbId', 'mode', 'seasons', 'episodeIds', 'search', 'others', 'expected']);
  if (Object.keys(value).some(key => !allowed.has(key))) return { ok: false, message: 'Unexpected field in request.' };
  if (!positive(value.tvdbId)) return { ok: false, message: 'Missing confirmed series.' };
  if (typeof value.mode !== 'string' || !(REQUEST_MODES as readonly string[]).includes(value.mode)) return { ok: false, message: 'Choose what to request.' };
  const mode = value.mode as RequestMode;
  const seasons = value.seasons === undefined ? [] : intList(value.seasons, MAX_SEASONS, nonNegative);
  const episodeIds = value.episodeIds === undefined ? [] : intList(value.episodeIds, MAX_EPISODES, positive);
  if (!seasons) return { ok: false, message: 'Invalid seasons.' };
  if (!episodeIds) return { ok: false, message: 'Invalid episodes.' };
  if (mode === 'series' && (seasons.length || episodeIds.length)) return { ok: false, message: 'The entire series takes no season or episode list.' };
  if (mode === 'seasons' && (!seasons.length || episodeIds.length)) return { ok: false, message: 'Choose at least one season.' };
  if (mode === 'episodes' && (!episodeIds.length || seasons.length)) return { ok: false, message: 'Choose at least one episode.' };
  if (typeof value.search !== 'boolean') return { ok: false, message: 'Choose whether to search now.' };
  let others: OthersChoice = KEEP_OTHERS;
  if (value.others !== undefined) {
    const raw = value.others as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !['missing', 'future', 'confirmed'].includes(key))
      || typeof raw.missing !== 'boolean' || typeof raw.future !== 'boolean' || typeof raw.confirmed !== 'boolean') return { ok: false, message: 'Invalid choice for other monitored episodes.' };
    if ((raw.missing || raw.future) && raw.confirmed !== true) return { ok: false, message: 'Confirm that Cinetra may stop monitoring the other episodes.' };
    others = { missing: raw.missing, future: raw.future, confirmed: raw.confirmed };
  }
  const expected = value.expected as Record<string, unknown> | undefined;
  const expectedKeys = ['monitor', 'seasons', 'search', 'enableSeries', 'unmonitor', 'unflag', 'stopNewSeasons', 'exact'];
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).some(key => !expectedKeys.includes(key))
    || !nonNegative(expected.monitor) || !nonNegative(expected.seasons) || !nonNegative(expected.search) || typeof expected.enableSeries !== 'boolean'
    // The stop-monitoring counts are optional (absent = nothing stops), so a summary without them can never unmonitor anything.
    || (expected.unmonitor !== undefined && !nonNegative(expected.unmonitor)) || (expected.unflag !== undefined && !nonNegative(expected.unflag))
    || (expected.stopNewSeasons !== undefined && typeof expected.stopNewSeasons !== 'boolean')) return { ok: false, message: 'Missing confirmation summary.' };
  if (!value.search && expected.search !== 0) return { ok: false, message: 'Missing confirmation summary.' };
  let exact: ExactConfirmation | undefined;
  if (expected.exact !== undefined) {
    const raw = expected.exact as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== EXACT_KEYS.length || Object.keys(raw).some(key => !(EXACT_KEYS as readonly string[]).includes(key))) return { ok: false, message: 'Missing confirmation summary.' };
    const lists = {
      monitorIds: intList(raw.monitorIds, MAX_EPISODES, positive), seasons: intList(raw.seasons, MAX_SEASONS, nonNegative), searchIds: intList(raw.searchIds, MAX_EPISODES, positive),
      unmonitorIds: intList(raw.unmonitorIds, MAX_EPISODES, positive), unflagSeasons: intList(raw.unflagSeasons, MAX_SEASONS, nonNegative),
    };
    if (Object.values(lists).some(list => !list)) return { ok: false, message: 'Missing confirmation summary.' };
    exact = lists as ExactConfirmation;
  }
  // Stopping monitoring outside the selection is only ever done against the exact list the user confirmed.
  if ((others.missing || others.future) && !exact) return { ok: false, message: 'Missing confirmation summary.' };
  return {
    ok: true,
    value: {
      tvdbId: value.tvdbId, mode, seasons: seasons.sort((a, b) => a - b), episodeIds, search: value.search, others,
      expected: {
        monitor: expected.monitor, seasons: expected.seasons, search: expected.search, enableSeries: expected.enableSeries,
        unmonitor: (expected.unmonitor as number | undefined) ?? 0, unflag: (expected.unflag as number | undefined) ?? 0, stopNewSeasons: (expected.stopNewSeasons as boolean | undefined) ?? false,
        ...(exact ? { exact } : {}),
      },
    },
  };
}

export type RequestPlan = {
  /** Every episode in the request (whether or not it is already monitored). */
  selectedIds: number[];
  /** Selected episodes that are not monitored yet: the only episode flags that change. */
  monitorIds: number[];
  /** Seasons whose own flag turns on (whole-season requests only), so episodes Sonarr adds to them later are monitored too. */
  seasonNumbers: number[];
  /** Series monitoring is off and must be turned on for anything to download. */
  enableSeries: boolean;
  /** Episodes outside the selection that are already marked monitored and become active when series monitoring turns on. */
  alsoActivated: number;
  /** Selected episodes that are released and have no file: the only ones searched, and only when asked. */
  searchIds: number[];
  /** Other episodes (outside the selection, any season) that are monitored, released and have no file: RSS can grab them. */
  otherMissing: number[];
  /** Other episodes that are monitored but not released yet (or TBA): RSS grabs them once they air. */
  otherUpcoming: number[];
  /** Seasons whose flag is on and that this request does not turn on itself: episodes Sonarr adds to them are monitored. */
  futureSeasons: number[];
  /** Sonarr monitors seasons it adds to this series later (`monitorNewItems: all`). */
  newSeasonsMonitored: boolean;
  /** Only with an explicit "only my selected episodes" choice: episode IDs whose monitoring turns off. Never selected IDs. */
  unmonitorIds: number[];
  /** Only with the explicit "future episodes" choice: season flags that turn off. */
  unflagSeasons: number[];
  /** Only with the explicit "future episodes" choice: stop monitoring new seasons. */
  stopNewSeasons: boolean;
  counts: { selected: number; alreadyMonitored: number; downloaded: number; missing: number; unreleased: number };
};

export type PlanError = { ok: false; code: 'unknown_season' | 'unknown_episode' | 'empty_selection' };

/** Exactly what a request changes. Pure; the same function decides the confirmation check and the writes. */
export function planRequest(series: SonarrSeriesResource, episodes: SonarrEpisodeResource[], request: Pick<EpisodeRequest, 'mode' | 'seasons' | 'episodeIds' | 'search'> & { others?: OthersChoice }, now: number): ({ ok: true } & RequestPlan) | PlanError {
  const seasonFlags = new Map((series.seasons || []).filter(season => season && nonNegative(season.seasonNumber)).map(season => [season.seasonNumber, season.monitored === true]));
  const known = new Set([...seasonFlags.keys(), ...episodes.map(episode => episode.seasonNumber)]);
  let selected: SonarrEpisodeResource[];
  let wholeSeasons: number[] = [];
  if (request.mode === 'series') {
    // Regular seasons only: specials (season 0) are never part of "entire series".
    wholeSeasons = [...known].filter(number => number > 0).sort((a, b) => a - b);
    selected = episodes.filter(episode => episode.seasonNumber > 0);
  } else if (request.mode === 'seasons') {
    if (request.seasons.some(number => !known.has(number))) return { ok: false, code: 'unknown_season' };
    wholeSeasons = [...request.seasons];
    const wanted = new Set(request.seasons);
    selected = episodes.filter(episode => wanted.has(episode.seasonNumber));
  } else {
    const byId = new Map(episodes.map(episode => [episode.id as number, episode]));
    if (request.episodeIds.some(id => !byId.has(id))) return { ok: false, code: 'unknown_episode' };
    selected = request.episodeIds.map(id => byId.get(id) as SonarrEpisodeResource);
  }
  if (!selected.length) return { ok: false, code: 'empty_selection' };
  const selectedIds = new Set(selected.map(episode => episode.id as number));
  const states = selected.map(episode => episodeState(episode, now));
  const enableSeries = series.monitored !== true;
  const others = request.others || KEEP_OTHERS;
  const outside = episodes.filter(episode => episode.monitored === true && !selectedIds.has(episode.id as number));
  const otherMissing = outside.filter(episode => episodeState(episode, now) === 'missing').map(episode => episode.id as number);
  const otherUpcoming = outside.filter(episode => episodeState(episode, now) === 'unreleased').map(episode => episode.id as number);
  const requestedSeasons = new Set(wholeSeasons);
  const futureSeasons = [...seasonFlags].filter(([number, on]) => on && !requestedSeasons.has(number)).map(([number]) => number).sort((a, b) => a - b);
  const newSeasonsMonitored = series.monitorNewItems === 'all';
  return {
    ok: true,
    selectedIds: [...selectedIds],
    monitorIds: selected.filter(episode => episode.monitored !== true).map(episode => episode.id as number),
    seasonNumbers: wholeSeasons.filter(number => seasonFlags.has(number) && seasonFlags.get(number) !== true),
    enableSeries,
    alsoActivated: enableSeries ? outside.length : 0,
    searchIds: request.search ? selected.filter((_, index) => states[index] === 'missing').map(episode => episode.id as number) : [],
    otherMissing,
    otherUpcoming,
    futureSeasons,
    newSeasonsMonitored,
    unmonitorIds: [...(others.missing ? otherMissing : []), ...(others.future ? otherUpcoming : [])],
    unflagSeasons: others.future ? futureSeasons : [],
    stopNewSeasons: others.future && newSeasonsMonitored,
    counts: {
      selected: selected.length,
      alreadyMonitored: selected.filter(episode => episode.monitored === true).length,
      downloaded: states.filter(state => state === 'downloaded').length,
      missing: states.filter(state => state === 'missing').length,
      unreleased: states.filter(state => state === 'unreleased').length,
    },
  };
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && new Set(a).size === a.length && b.every(item => a.includes(item));

/**
 * True when the plan is exactly what the user confirmed: the same flags and counts and, whenever the client sent them
 * (current clients always do, and they are required to stop monitoring anything), the same episode IDs and seasons.
 */
export function matchesConfirmation(plan: RequestPlan, expected: EpisodeRequest['expected']) {
  const counts = plan.monitorIds.length === expected.monitor && plan.seasonNumbers.length === expected.seasons && plan.searchIds.length === expected.search && plan.enableSeries === expected.enableSeries
    && plan.unmonitorIds.length === expected.unmonitor && plan.unflagSeasons.length === expected.unflag && plan.stopNewSeasons === expected.stopNewSeasons;
  if (!counts) return false;
  const exact = expected.exact;
  if (!exact) return plan.unmonitorIds.length === 0 && plan.unflagSeasons.length === 0 && !plan.stopNewSeasons;
  return sameSet(plan.monitorIds, exact.monitorIds) && sameSet(plan.seasonNumbers, exact.seasons) && sameSet(plan.searchIds, exact.searchIds)
    && sameSet(plan.unmonitorIds, exact.unmonitorIds) && sameSet(plan.unflagSeasons, exact.unflagSeasons);
}

/**
 * Season pass body: only the changing flags (requested seasons on; with the explicit "future episodes" choice, other
 * season flags off). No monitoringOptions, so Sonarr does not touch any episode. The series flag is only ever turned on.
 */
export function seasonPassBody(seriesId: number, plan: Pick<RequestPlan, 'enableSeries' | 'seasonNumbers'> & { unflagSeasons?: number[] }) {
  return {
    series: [{
      id: seriesId,
      ...(plan.enableSeries ? { monitored: true as const } : {}),
      seasons: [
        ...plan.seasonNumbers.map(seasonNumber => ({ seasonNumber, monitored: true })),
        ...(plan.unflagSeasons || []).map(seasonNumber => ({ seasonNumber, monitored: false })),
      ],
    }],
  };
}
