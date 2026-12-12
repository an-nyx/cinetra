import { Router, Request, Response } from "express";
import { showModule } from '../../modules/show';
import { CreateShowDto, UpdateShowDto } from '../../modules/show/model/show.entity';
import { getEpisodeGuide, getTrackingSummary, getLibraryTracking, getUpcomingReleases, setEpisodeWatched, setSeasonWatched, importLegacyProgress, EpisodeGuideError, invalidateUpcoming, patchUpcomingShowStatus, cachedTrackingSummary, previewRematch, applyRematch, RematchConflictError } from '../../services/episode-guide.service';
import { libraryStatusTarget } from '../../services/show-status-library.model';

import { TMDBApiService } from "../../services/tmdb/tmdb-api.service";
import { automaticStatusWritesEnabled, reconcileAfterAction, statusPreview, queueStatusReconciliation, statusReconciliationPending } from "../../services/show-status.service";

const router = Router();
const tmdb = new TMDBApiService();

// Adding, editing or removing a show can change the schedule: refresh Upcoming (in the background) after success.
router.use((req, res, next) => {
  if ((req.method === 'POST' && req.path === '/') || ((req.method === 'PUT' || req.method === 'DELETE') && /^\/[^/]+(\/tmdb-match)?$/.test(req.path))) {
    // Personal status and favorite edits keep the cached schedule (relabelled in place, see PUT /:id) instead of rebuilding it.
    res.on('finish', () => { if (res.statusCode < 400 && !res.locals.upcomingKept) invalidateUpcoming(req.user.id); });
  }
  next();
});

function guideError(res: Response, error: unknown) {
  if (error instanceof EpisodeGuideError) res.status(error.status).json({ message: error.message });
  else { console.error('Episode provider unavailable'); res.status(502).json({ message: 'Episode provider unavailable.' }); }
}

router.get('/:id/localized-overview', async (req: Request<{id: string}>, res: Response) => {
  const language = req.query.language;
  if (language !== 'ar' && language !== 'fr-FR') { res.status(400).json({ message: 'Unsupported language' }); return; }
  try {
    const item = await showModule.Queries.GetByIdQuery.execute(req.params.id, req.user.id);
    if (!item) { res.sendStatus(404); return; }
    if (!item.tmdbId) { res.json({ overview: null }); return; }
    res.json({ overview: await tmdb.getLocalizedOverview('tv', item.tmdbId, language) });
  } catch { res.status(502).json({ message: 'Localized overview unavailable' }); }
});

router.get("/search", async (req: Request, res: Response) => {
  const query = req.query.q as string;
  
  try {
    const results = await showModule.Queries.SearchQuery.execute(query);
    res.json(results);
  } catch (error) {
    res.status(502).json({ message: "TMDB search unavailable. Check the API credential." });
  }
});

/** Read-only: how automatic Watching/Completed statuses see each of your shows. Changes nothing. */
router.get("/status-preview", async (req: Request, res: Response) => {
  try { res.setHeader('Cache-Control', 'no-store'); res.json({ automaticWritesEnabled: automaticStatusWritesEnabled(), automationMode: 'full-library', generatedAt: new Date().toISOString(), shows: await statusPreview(req.user.id) }); }
  catch (error) { console.error('Status preview failed:', error instanceof Error ? error.name : 'unknown error'); res.status(500).json({ message: 'Status preview unavailable' }); }
});

// The old six-show correction operation is retired; manually corrected statuses are never replayed.
router.all('/status-activation', (_req, res) => { res.status(410).json({ message: 'Six-show activation retired. Use the read-only full-library review.' }); });

/** Optional user-confirmed baselines affect this read-only preview only; nothing is persisted. */
router.post('/status-preview', async (req: Request, res: Response) => {
  const baselines = req.body?.confirmedCompletionBaselines;
  if (!baselines || typeof baselines !== 'object' || Array.isArray(baselines) || Object.keys(baselines).length > 1000 ||
    Object.entries(baselines).some(([id, value]) => !id || typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString() !== value || Date.parse(value) > Date.now())) {
    res.status(400).json({ message: 'Provide valid past completion instants for this preview' }); return;
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ automaticWritesEnabled: automaticStatusWritesEnabled(), automationMode: 'full-library', generatedAt: new Date().toISOString(), shows: await statusPreview(req.user.id, new Date(), baselines) });
  } catch { res.status(500).json({ message: 'Status preview unavailable' }); }
});

router.get("/tracking", async (req: Request, res: Response) => {
  try { res.json(await getLibraryTracking(req.user.id)); }
  catch (error) { guideError(res, error); }
});


router.get("/upcoming", async (req: Request, res: Response) => {
  try { res.json(await getUpcomingReleases(req.user.id, { refresh: req.query.refresh === '1' })); }
  catch (error) { guideError(res, error); }
});

// Edit show: compare the current TMDB match with a chosen series (read-only), then re-link after confirmation.
router.get("/:id/tmdb-match", async (req: Request<{id: string}>, res: Response) => {
  try { res.json(await previewRematch(req.params.id, req.user.id, Number(req.query.tmdbId))); }
  catch (error) { guideError(res, error); }
});
router.put("/:id/tmdb-match", async (req: Request<{id: string}, {}, { tmdbId?: unknown; expectedCurrentTmdbId?: unknown; acknowledgeProgress?: unknown }>, res: Response) => {
  const { tmdbId, expectedCurrentTmdbId, acknowledgeProgress } = req.body || {};
  if (!Number.isInteger(tmdbId) || (expectedCurrentTmdbId !== null && !Number.isInteger(expectedCurrentTmdbId)) || (acknowledgeProgress !== undefined && typeof acknowledgeProgress !== 'boolean')) {
    res.status(400).json({ message: 'Invalid change' }); return;
  }
  try { res.json(await applyRematch(req.params.id, req.user.id, tmdbId as number, expectedCurrentTmdbId as number | null, acknowledgeProgress === true)); }
  catch (error) {
    if (error instanceof RematchConflictError) res.status(409).json({ message: error.message, preview: error.preview });
    else guideError(res, error);
  }
});

router.get("/:id/tracking", async (req: Request<{id: string}>, res: Response) => {
  try { res.json(await getTrackingSummary(req.params.id, req.user.id)); }
  catch (error) { guideError(res, error); }
});

router.post("/:id/import-legacy-progress", async (req: Request<{id: string}>, res: Response) => {
  try { res.json(await importLegacyProgress(req.params.id, req.user.id)); }
  catch (error) { guideError(res, error); }
});

router.get("/:id/episodes", async (req: Request<{id: string}>, res: Response) => {
  try { res.json(await getEpisodeGuide(req.params.id, req.user.id, Number(req.query.season ?? 1))); }
  catch (error) { guideError(res, error); }
});

// Acknowledge the committed watch only; providers and reconciliation run separately.
router.get('/:id/status-reconciliation', async (req: Request<{id: string}>, res: Response) => {
  const show = await showModule.Queries.GetByIdQuery.execute(req.params.id, req.user.id);
  if (!show) { res.sendStatus(404); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ pending: statusReconciliationPending(req.params.id, req.user.id), show });
});
router.put("/:id/episodes/:season/:episode", async (req: Request<{id: string; season: string; episode: string}>, res: Response) => {
  const started = performance.now();
  try {
    // The confirmed summary and season guide come from the committed rows and the cached catalog (no provider call),
    // so the client shows saved progress without waiting for status reconciliation or a library reload.
    const saved = await setEpisodeWatched(req.params.id, req.user.id, Number(req.params.season), Number(req.params.episode), req.body.watched, true);
    const state = saved && 'summary' in saved ? saved : null;
    res.setHeader('Server-Timing', `episode-save;dur=${(performance.now() - started).toFixed(1)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ saved: true, watched: req.body.watched, statusChange: null, summary: state?.summary ?? null, guide: state?.guide ?? null });
    void queueStatusReconciliation(req.params.id, req.user.id);
  } catch (error) { guideError(res, error); }
});

router.post("/:id/seasons/:season/watched", async (req: Request<{id: string; season: string}>, res: Response) => {
  try {
    await setSeasonWatched(req.params.id, req.user.id, Number(req.params.season));
    const statusChange = await reconcileAfterAction(req.params.id, req.user.id);
    res.json({ ...(await getTrackingSummary(req.params.id, req.user.id)), statusChange });
  }
  catch (error) { guideError(res, error); }
});

router.get("/", async (req: Request, res: Response) => {
  const shows = await showModule.Queries.GetAllQuery.execute(req.user.id);
  res.json(shows);
});

router.get("/:id", async (req: Request<{id: string}>, res: Response) => {
  const showId = req.params.id;

  if (showId) {
    const show = await showModule.Queries.GetByIdQuery.execute(showId, req.user.id);
    if (!show) res.status(404).json({ message: 'Show not found' });
    else res.json(show);
    return;
  }

});

router.post("/", async (req: Request<{}, {}, CreateShowDto>, res: Response) => {
  const showData = req.body;
  if (!showData?.name?.trim() || (showData.tmdbId !== undefined && (!Number.isInteger(showData.tmdbId) || showData.tmdbId <= 0))) {
    res.status(400).json({ message: 'Invalid show' });
    return;
  }
  try {
    res.status(201).json(await showModule.Commands.CreateCommand.execute({
      name: showData.name.trim(), overview: showData.overview, posterURL: showData.posterURL,
      tmdbId: showData.tmdbId,
    }, req.user.id));
  } catch (error) {
    if (error instanceof Error && (error.message === 'Show already exists' || 'code' in error && error.code === 'P2002')) {
      res.status(409).json({ message: 'Show already exists' });
    } else { console.error(error); res.status(500).json({ message: 'Internal server error' }); }
  }
});

router.put("/:id", async (req: Request<{id: string}, {}, UpdateShowDto>, res: Response) => {
  const showId = req.params.id;
  const showData = req.body;
  if (!showData || ['seasonsWatched', 'episodesWatched'].some(key => {
    const value = showData[key as 'seasonsWatched' | 'episodesWatched'];
    return value !== undefined && (!Number.isInteger(value) || value < 0);
  }) || showData.tmdbId !== undefined && (!Number.isInteger(showData.tmdbId) || showData.tmdbId <= 0) ||
    showData.status !== undefined && showData.status !== null && !['watching', 'completed', 'dropped'].includes(showData.status)) {
    res.status(400).json({ message: 'Invalid show update' }); return;
  }
  const allowed: UpdateShowDto = {
    ...(typeof showData.name === 'string' ? { name: showData.name.trim() } : {}),
    ...(typeof showData.overview === 'string' ? { overview: showData.overview } : {}),
    ...(typeof showData.posterURL === 'string' ? { posterURL: showData.posterURL } : {}),
    ...(showData.seasonsWatched !== undefined ? { seasonsWatched: showData.seasonsWatched } : {}),
    ...(showData.episodesWatched !== undefined ? { episodesWatched: showData.episodesWatched } : {}),
    ...(typeof showData.completed === 'boolean' ? { completed: showData.completed } : {}),
    ...(typeof showData.favorite === 'boolean' ? { favorite: showData.favorite } : {}),
    ...(showData.tmdbId !== undefined ? { tmdbId: showData.tmdbId } : {}),
    ...(showData.status !== undefined ? { status: showData.status } : {}),
  };
  if (allowed.name === '' || !Object.keys(allowed).length) { res.status(400).json({ message: 'Invalid show update' }); return; }
  const started = performance.now();
  try {
  const result = await showModule.Commands.UpdateCommand.execute(showId, allowed, req.user.id);
  
  if (result && Object.keys(allowed).every(key => key === 'status' || key === 'completed' || key === 'favorite')) {
    // Personal status (Watching / Completed / Dropped) and favorite: answer as soon as the edit is committed. The
    // automatic Watching <-> Completed check reads TMDB and the rate-limited TVMaze API, so it runs in the background
    // through the same per-show queue as episode saves (compare-and-set: a newer manual edit always wins), and the client
    // follows it through GET /:id/status-reconciliation. The summary comes from the cached catalog, so nothing here waits
    // on a provider. A favorite changes neither progress nor the schedule.
    const show = await showModule.Queries.GetByIdQuery.execute(showId, req.user.id);
    if (!show) { res.status(404).json({ message: "Show not found or you don't have permission to update it" }); return; }
    const statusEdit = 'status' in allowed || 'completed' in allowed;
    const summary = statusEdit ? await cachedTrackingSummary(showId, req.user.id).catch(() => null) : null;
    const reconciling = automaticStatusWritesEnabled() && !!libraryStatusTarget(show);
    if (reconciling) void queueStatusReconciliation(showId, req.user.id);
    if (statusEdit) patchUpcomingShowStatus(req.user.id, showId, show.status || (show.completed ? 'completed' : null));
    res.locals.upcomingKept = true;
    res.setHeader('Server-Timing', `status-save;dur=${(performance.now() - started).toFixed(1)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ...show, statusChange: null, reconciliation: reconciling ? 'pending' : 'none', summary });
  } else if (!result) {
    res.status(404).json({ message: "Show not found or you don't have permission to update it" });
  } else {
    // Report any automatic change the rules made right after this edit, so the dialog can say why the status moved.
    const statusChange = await reconcileAfterAction(showId, req.user.id);
    res.status(200).json({ ...await showModule.Queries.GetByIdQuery.execute(showId, req.user.id), statusChange });
  }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'P2002') res.status(409).json({ message: 'Show already exists' });
    else { console.error(error); res.status(500).json({ message: 'Internal server error' }); }
  }
});

router.delete("/:id", async (req: Request<{id: string}>, res: Response) => {
  const showId = req.params.id;
  const result = await showModule.Commands.DeleteCommand.execute(showId, req.user.id);
  
  if (result.count === 0) {
    res.status(404).json({ message: "Show not found or you don't have permission to delete it" });
  } else {
    res.status(200).json({ message: "Show deleted successfully", result });
  }
});

export default router;
