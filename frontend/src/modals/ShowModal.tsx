import { useLocalizedOverview } from "@/hooks/use-localized-overview";
import { progressMessage, completionNotice, newSeasonMessage, nextEpisodeMessage, savedPositionDescription, watchCounts, watchRecordCounts } from "@/i18n/tracking";
import { T, phrase, useLanguage } from "@/i18n";
import { localeFor } from "@/i18n/calendar";
import { dateTimeLabel } from "@/lib/upcoming-calendar";
import { posterSrc } from "@/lib/poster";
import { useEffect, useState, useRef } from "react";
import { ShowService } from "@/services";
import type { EpisodeGuide, EpisodeSaveResult, StatusChange, TrackingSummary, TrackedEpisode } from "@/services/show.service";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ShowType } from "@/types/index.ts";
import { Check, CalendarDays, Pencil, Play, Trash2, Tv } from "lucide-react";
import EditShowMatch from "./EditShowMatch";
import SonarrPanel from "@/components/sonarr-panel";
import SeasonTabs from "@/components/season-tabs";
import ProgressPoster from "@/components/progress-poster";

import { createWatchMutation } from "@/lib/optimistic-watch.mjs";
import { createStatusMutation, effectiveStatus, type PersonalStatusChoice } from "@/lib/status-mutation.mjs";
import { publishShowRow, replaceShowRow } from "@/lib/show-library";
import { optimisticSummary, publishConfirmedSummary, trackingTick } from "@/lib/tracking-sync";
import { isEpisodeReleased } from "@/lib/release";
import { celebrateWatch, celebrationAnchor } from "@/lib/celebration";

interface Props {
  selectedShow: string | null;
  closeModal: () => void;
  shows: ShowType[];
  setShows: React.Dispatch<React.SetStateAction<ShowType[]>>;
  type: "show" | "movie";
  /** Open straight into Edit show (e.g. "Fix match" from Needs review). */
  initialEditMatch?: boolean;
}
const code = (episode: TrackedEpisode) => `S${String(episode.season).padStart(2, '0')}E${String(episode.number).padStart(2, '0')}`;
/** The current instant; release eligibility follows the server's `releaseAt` (lib/release.ts). */
const today = () => new Date().toISOString();
/** Whether the loaded guide already showed that whole season watched (then completing it again is not a milestone). */
const previousSeasonComplete = (guide: EpisodeGuide, season: number) => guide.season === season && guide.episodes.length > 0 && guide.episodes.every(e => e.watched);

export default function ShowModal({ selectedShow, closeModal, shows, setShows, initialEditMatch = false }: Props) {
  const { language } = useLanguage();
  const show = shows.find(item => item.id === selectedShow);
  const localizedOverview = useLocalizedOverview("show", selectedShow, show?.overview);
  const [summary, setSummary] = useState<TrackingSummary | null>(null);
  const localizedProgress = summary ? progressMessage(language, summary) : null;
  const [guide, setGuide] = useState<EpisodeGuide | null>(null);
  const [season, setSeason] = useState(1);
  const [editing, setEditing] = useState(false);
  const [editSeason, setEditSeason] = useState(1);
  const [editEpisode, setEditEpisode] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingMatch, setEditingMatch] = useState(false);
  const [matchNotice, setMatchNotice] = useState("");
  const [statusNotice, setStatusNotice] = useState<StatusChange | null>(null);
  const [statusError, setStatusError] = useState<{ showId: string; message: string } | null>(null);

  type StatusSave = Awaited<ReturnType<typeof ShowService.updateShowWithStatus>> & { started: number; watchVersion: number };
  type StatusMutation = ReturnType<typeof createStatusMutation<StatusSave>>;
  const statusMutations = useRef(new Map<string, StatusMutation>());
  const statusFollow = useRef(new Map<string, number>());
  /**
   * A server row for this list and every other list on screen, never replacing a newer row. Ignored while a status
   * choice for that show is still being saved: the choice stays on screen until its own answer arrives.
   */
  const showRow = (row: ShowType, force = false) => {
    if (statusMutations.current.get(row.id)?.pending) return;
    setShows(items => replaceShowRow(items, row, force));
    publishShowRow(row);
  };
  const watchMutation = useRef(createWatchMutation());
  const currentShow = useRef(selectedShow);
  currentShow.current = selectedShow;
  const watchVersion = useRef(0);
  const [nextPending, setNextPending] = useState(false);
  const toggleEpisode = async (episodeSeason: number, number: number, watched: boolean, control?: Element | null) => {
    if (!selectedShow || busy || !guide) return;
    const id = selectedShow;
    const anchor = watched ? celebrationAnchor(control) : null;
    // Presentation only: a confirmed "watched" save celebrates the highest milestone it reached (never unwatching).
    const seasonCompleteBefore = previousSeasonComplete(guide, episodeSeason);
    const celebrate = (after: TrackingSummary, guideAfter: EpisodeGuide | null) => {
      if (watched) celebrateWatch({ before: summary, after, season: episodeSeason, episode: number, guideAfter, seasonCompleteBefore, showId: id, showName: after.name || show?.name || "", anchor });
    };
    const previous = guide;
    const previousSummary = summary;
    const statusBefore = show ? `${show.status ?? ''}:${show.completed}` : null;
    const isCurrent = () => currentShow.current === id && watchVersion.current === version;
    let version = 0;
    let started = 0;
    let saved: EpisodeSaveResult | null = null;
    // Automatic Watching <-> Completed runs on the server after the save, off the critical path. Only a real status
    // change reloads anything; otherwise the confirmed save is already shown everywhere.
    const followStatus = async (): Promise<void> => {
      const result = await ShowService.getReconciliation(id);
      if (!isCurrent()) return;
      if (result.pending) { window.setTimeout(() => { void followStatus().catch(() => {}); }, 1500); return; }
      showRow(result.show);
      if (`${result.show.status ?? ''}:${result.show.completed}` === statusBefore) return;
      const read = trackingTick();
      const data = await ShowService.getTrackingSummary(id);
      if (!isCurrent()) return;
      setSummary(data);
      publishConfirmedSummary({ summary: data, started: read, confirmed: read });
      window.dispatchEvent(new Event('tracking-updated'));
    };
    await watchMutation.current({
      optimistic: () => {
        version = ++watchVersion.current;
        started = trackingTick();
        setBusy(true); setError("");
        if (previousSummary) {
          const immediate = optimisticSummary(previousSummary, previous, episodeSeason, number, watched, today());
          setSummary(immediate.summary); setNextPending(immediate.nextPending);
        }
        setGuide({ ...previous, episodes: previous.episodes.map(e => previous.season === episodeSeason && e.number === number ? { ...e, watched } : e) });
      },
      save: async () => { saved = await ShowService.setEpisodeWatched(id, episodeSeason, number, watched); },
      rollback: () => { if (isCurrent()) { setGuide(previous); setSummary(previousSummary); setNextPending(false); } },
      failed: () => { if (isCurrent()) { setBusy(false); setError('Could not save episode. Your change was undone. Reload the guide and try again.'); } },
      settled: () => {
        if (!isCurrent()) return;
        setBusy(false);
        const confirmed = saved as EpisodeSaveResult | null;
        if (confirmed?.summary) {
          // The save answered with the committed progress: no refetch, and Home/cards patch the same summary.
          setSummary(confirmed.summary); setNextPending(false);
          if (confirmed.guide?.season === previous.season) setGuide(confirmed.guide);
          publishConfirmedSummary({ summary: confirmed.summary, started, confirmed: trackingTick() });
          celebrate(confirmed.summary, confirmed.guide);
        } else {
          // Older server or re-linked show: read the committed state once. A failed read never undoes the save.
          const read = trackingTick();
          void Promise.all([ShowService.getTrackingSummary(id), ShowService.getEpisodeGuide(id, previous.season)]).then(([data, loaded]) => {
            if (!isCurrent()) return;
            setSummary(data); setGuide(loaded); setNextPending(false);
            publishConfirmedSummary({ summary: data, started: read, confirmed: read });
            celebrate(data, loaded);
          }).catch(() => { if (isCurrent()) { setNextPending(false); setError('Episode saved. Reopen this show to refresh its progress.'); } });
        }
        void followStatus().catch(() => {});
      },
    });
  };

  const refresh = async (id: string, selectedSeason?: number) => {
    const data = await ShowService.getTrackingSummary(id);
    setSummary(data);
    const nextSeason = selectedSeason || data.nextEpisode?.season || data.lastEpisode?.season || 1;
    const loaded = await ShowService.getEpisodeGuide(id, nextSeason).catch(() => null);
    setGuide(loaded);
    if (loaded) setSeason(loaded.season);
    window.dispatchEvent(new Event('tracking-updated'));
    return { summary: data, guide: loaded };
  };

  useEffect(() => {
    watchVersion.current++;
    if (!selectedShow) { setGuide(null); setSummary(null); return; }
    let active = true;
    setBusy(true); setError(""); setGuide(null); setSummary(null); setNextPending(false); setEditing(false); setStatusNotice(null);
    // The page's list may predate a change made on another device or by the background check: read this row now.
    ShowService.getShowById(selectedShow).then(row => { if (active) showRow(row); }).catch(() => {});
    ShowService.getTrackingSummary(selectedShow).then(async data => {
      if (!active) return;
      setSummary(data);
      const loaded = await ShowService.getEpisodeGuide(selectedShow, data.nextEpisode?.season || data.lastEpisode?.season || 1).catch(() => null);
      if (active) { setGuide(loaded); if (loaded) setSeason(loaded.season); }
    }).catch(() => { if (active) setError('Could not load saved progress. Please retry.'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [selectedShow]);

  useEffect(() => { setEditingMatch(!!selectedShow && initialEditMatch); setMatchNotice(""); }, [selectedShow, initialEditMatch]);

  // Personal status. One controller per show for the page's lifetime: a save still in flight when the dialog closes or
  // switches show keeps the page's list, Home and the cards right (confirmed or rolled back); only the dialog's own
  // state (summary, notices) is skipped for a show that is no longer open.
  const statusMutationFor = (id: string, current: ShowType | undefined) => {
    const existing = statusMutations.current.get(id);
    if (existing) return existing;
    const isOpen = () => currentShow.current === id;
    // The automatic check queued by the save: poll its (database-only) state until it ends. Only a real automatic
    // change updates anything; a newer choice for this show makes the follow-up stale.
    const follow = (baseline: ShowType) => {
      const ticket = (statusFollow.current.get(id) ?? 0) + 1;
      statusFollow.current.set(id, ticket);
      const stale = () => statusFollow.current.get(id) !== ticket || mutation.pending;
      const poll = async (attempt: number): Promise<void> => {
        await new Promise(resolve => window.setTimeout(resolve, attempt === 0 ? 600 : 1000));
        if (stale()) return;
        const result = await ShowService.getReconciliation(id);
        if (stale()) return;
        if (result.pending) { if (attempt < 90) await poll(attempt + 1); return; }
        if (effectiveStatus(result.show) === effectiveStatus(baseline)) return;
        showRow(result.show);
        mutation.observe(result.show);
        // Only the automatic check leaves personal activity untouched; a change made on another device is shown silently.
        const automatic = result.show.lastActivityAt === baseline.lastActivityAt && ['watching', 'completed'].includes(effectiveStatus(result.show) ?? '');
        if (isOpen() && automatic) setStatusNotice({ from: effectiveStatus(baseline) as StatusChange['from'], to: effectiveStatus(result.show) as StatusChange['to'], reason: '' });
        const read = trackingTick();
        const data = await ShowService.getTrackingSummary(id);
        if (isOpen()) setSummary(data);
        publishConfirmedSummary({ summary: data, started: read, confirmed: read });
      };
      void poll(0).catch(() => {});
    };
    const mutation: StatusMutation = createStatusMutation<StatusSave>({
      confirmed: current,
      save: async status => {
        const started = trackingTick(), version = watchVersion.current;
        return { ...(await ShowService.updateShowWithStatus(id, { status, completed: status === 'completed' })), started, watchVersion: version };
      },
      apply: value => setShows(items => items.map(item => item.id === id ? { ...item, status: value.status as ShowType['status'], completed: value.completed } : item)),
      settled: result => {
        // The full committed row (manual completion instant, last activity for "Updated" sorting).
        showRow(result.show);
        // Home, Continue watching and the show cards patch this show from the confirmed summary: no library reload.
        // An episode saved meanwhile owns the dialog's summary, so then it is read once instead.
        if (result.summary && result.watchVersion === watchVersion.current) {
          if (isOpen()) setSummary(result.summary);
          publishConfirmedSummary({ summary: result.summary, started: result.started, confirmed: trackingTick() });
        } else {
          const read = trackingTick();
          void ShowService.getTrackingSummary(id).then(data => {
            if (isOpen()) setSummary(data);
            publishConfirmedSummary({ summary: data, started: read, confirmed: read });
          }).catch(() => {});
        }
        if (result.reconciliation === 'pending') follow(result.show);
      },
      // Shown next to the selector, also when this show's dialog is opened again after closing it during the save.
      failed: (_error, restored, attempted) => {
        setStatusError({ showId: id, message: 'Status not saved. Your previous status was restored. Please try again.' });
        // A save can fail after the server committed it (timeout, lost answer): show what the server really holds.
        // Read again a little later too: a request that timed out on the client may still commit on the server.
        const reread = () => { const choices = mutation.choices; return ShowService.getShowById(id).then(row => {
          // A choice made after this read started is newer than its answer: never force this row over it.
          if (mutation.pending || mutation.choices !== choices) return;
          showRow(row, true);
          mutation.observe(row);
          // Only a commit of the failed choice itself means it was saved after all.
          if (effectiveStatus(row) === effectiveStatus(attempted) && effectiveStatus(row) !== effectiveStatus(restored)) setStatusError(current => current?.showId === id ? null : current);
        }).catch(() => {}); };
        void reread(); window.setTimeout(() => { void reread(); }, 5000);
      },
    });
    statusMutations.current.set(id, mutation);
    return mutation;
  };
  // Status changes confirmed elsewhere (episode saves, automatic changes) become the rollback point while idle.
  useEffect(() => { if (selectedShow && show) statusMutations.current.get(selectedShow)?.observe({ status: show.status ?? null, completed: show.completed }); }, [selectedShow, show?.status, show?.completed]);

  // After Edit show: reload the guide and show; if saved progress no longer fits, open Edit progress for review.
  const matchApplied = async ({ needsReview }: { needsReview: boolean }) => {
    if (!selectedShow) return;
    setEditingMatch(false);
    await act(async () => {
      const updated = await ShowService.getShowById(selectedShow);
      showRow(updated);
    }, 1);
    setMatchNotice(needsReview ? 'Linked to the new series. Your earlier saved progress was kept unchanged; it does not fit this series, so please review it below.' : 'Linked to the new series. Your progress, status and favorite were kept.');
    if (needsReview) { setEditing(true); window.setTimeout(() => document.getElementById('saved-position')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }
  };

  /** `saved` runs only after the action and the refresh it already makes both succeeded (used for celebrations). */
  const act = async (action: () => Promise<unknown>, selectedSeason = season, saved?: (refreshed: { summary: TrackingSummary; guide: EpisodeGuide | null }) => void) => {
    if (!selectedShow || busy) return;
    setBusy(true); setError("");
    try {
      const result = await action();
      // Watch actions report an automatic Watching <-> Completed change; say so next to the status.
      const change = result && typeof result === 'object' && 'to' in result ? result as StatusChange : null;
      setStatusNotice(change);
      // Marking the next episode can advance the saved checkpoint server-side; show the stored position at once.
      const [refreshed, updated] = await Promise.all([refresh(selectedShow, selectedSeason), ShowService.getShowById(selectedShow).catch(() => null)]);
      if (updated) showRow(updated);
      saved?.(refreshed);
    }
    catch { setError('Could not save progress. Please try again.'); }
    finally { setBusy(false); }
  };
  // "Mark released season episodes watched": celebrates from the progress shown before and the refresh it already makes.
  const markSeason = (control: Element) => {
    if (!summary || !guide) return;
    const before = summary, id = summary.showId, target = season, anchor = celebrationAnchor(control);
    const seasonCompleteBefore = previousSeasonComplete(guide, target);
    void act(() => ShowService.markSeasonWatched(id, target), target, refreshed => {
      if (currentShow.current === id) celebrateWatch({ before, after: refreshed.summary, season: target, episode: null, guideAfter: refreshed.guide, seasonCompleteBefore, showId: id, showName: refreshed.summary.name || show?.name || "", anchor });
    });
  };
  const selectSeason = async (value: number) => {
    if (!selectedShow) return;
    setBusy(true); setError("");
    try { setGuide(await ShowService.getEpisodeGuide(selectedShow, value)); setSeason(value); }
    catch { setError('Could not load this season.'); }
    finally { setBusy(false); }
  };
  // Personal status: shown at once, saved in tap order (latest choice wins) and never waiting on providers. The server
  // answers once the choice is committed; the automatic Watching <-> Completed check runs after it, in the background.
  const updateStatus = (status: PersonalStatusChoice) => {
    if (!selectedShow || !show) return;
    statusFollow.current.set(selectedShow, (statusFollow.current.get(selectedShow) ?? 0) + 1);
    setStatusNotice(null); setStatusError(null);
    statusMutationFor(selectedShow, show).select(status);
  };
  const deleteShow = async () => {
    if (!selectedShow) return;
    setBusy(true);
    try { await ShowService.deleteShow(selectedShow); setShows(current => current.filter(item => item.id !== selectedShow)); closeModal(); }
    catch { setError('Could not delete this show.'); setBusy(false); }
  };

  return <Dialog open={!!selectedShow} onOpenChange={open => { if (!open) closeModal(); }}>
    <DialogContent className="fixed inset-0 left-0 top-0 h-[100dvh] max-h-[100dvh] w-screen max-w-none translate-x-0 translate-y-0 flex flex-col overflow-hidden rounded-none p-0 [&>[data-slot=dialog-close]]:top-[max(0.5rem,env(safe-area-inset-top))] sm:[&>[data-slot=dialog-close]]:top-3 sm:inset-auto sm:left-1/2 sm:top-1/2 sm:h-auto sm:max-h-[92vh] sm:w-full sm:max-w-4xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-lg">
      <DialogHeader className="shrink-0 border-b bg-background px-5 pb-4 pt-[max(1.25rem,env(safe-area-inset-top))] sm:px-7 sm:py-5">
        <p className="cinema-eyebrow"><T>The watch room</T></p>
        <DialogTitle className="pr-8 text-2xl sm:text-3xl"><bdi>{show?.name || phrase(language, 'TV show')}</bdi></DialogTitle>
        <DialogDescription><T>Episode tracking ·</T> {summary ? summary.source || phrase(language, 'Guide unavailable') : phrase(language, 'Loading guide')}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain px-5 pb-[max(1.75rem,env(safe-area-inset-bottom))] sm:px-7">
        {editingMatch && show ? <EditShowMatch showId={show.id} showName={show.name} showPosterURL={show.posterURL || null} currentTmdbId={show.tmdbId ?? null} onCancel={() => setEditingMatch(false)} onApplied={matchApplied} /> : <>
          {matchNotice && <p role="status" className="mt-4 rounded-xl border border-primary/30 bg-primary/5 p-3 text-sm">{phrase(language, matchNotice)}</p>}
          {show && <div className="flex gap-4 py-6 sm:gap-6">
            {show.posterURL ? <ProgressPoster src={posterSrc(show.posterURL, "w342")!} percent={summary?.progressPercent ?? null} className="cinema-poster h-36 w-24 shrink-0 rounded-xl sm:h-44 sm:w-30" original={<img src={posterSrc(show.posterURL, "w342")} alt="" className="cinema-poster h-36 w-24 shrink-0 rounded-xl object-cover sm:h-44 sm:w-30" />} /> : <div className="flex h-36 w-24 shrink-0 items-center justify-center rounded-xl bg-muted"><Tv /></div>}
            <div className="min-w-0 flex-1 space-y-3">
              <div className="flex flex-wrap items-center gap-2"><span className="text-xs font-medium uppercase tracking-wider text-muted-foreground"><T>Personal status</T></span>
                <div role="group" aria-label={phrase(language, "Personal status")} className="flex flex-wrap rounded-xl border bg-card p-1">
                  {(['watching', 'completed', 'dropped'] as const).map(value => <button key={value} type="button" aria-pressed={(show.status || (show.completed ? 'completed' : null)) === value} disabled={busy} onClick={() => updateStatus(value)} className={`min-h-10 rounded-lg px-4 text-sm font-medium capitalize ${(show.status || (show.completed ? 'completed' : null)) === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}>{phrase(language, value === "watching" ? "Watching" : value === "completed" ? "Completed" : "Dropped")}</button>)}
                </div>
                {show.status && !['watching', 'completed', 'dropped'].includes(show.status) && <span className="text-xs text-muted-foreground">{phrase(language, "Saved legacy status:")} {phrase(language, show.status === "planned" ? "Planned" : show.status === "paused" ? "Paused" : show.status)}. {phrase(language, "Choose a new status only if you want to change it.")}</span>}
                {!show.status && !show.completed && <span className="text-xs text-muted-foreground"><T>No status selected</T></span>}
              </div>
              {statusError?.showId === show.id && <p role="alert" className="text-xs text-destructive">{phrase(language, statusError.message)}</p>}
              {statusNotice && <p role="status" className="text-xs text-primary">{phrase(language, statusNotice.to === 'completed' ? 'Marked Completed automatically: every released episode is watched.' : 'Back to Watching automatically.')}</p>}
              <p className="line-clamp-4 text-sm leading-6 text-muted-foreground">{localizedOverview.loading ? phrase(language, 'Loading description…') : localizedOverview.overview || phrase(language, language === 'en' ? 'No overview available.' : 'Description unavailable in this language.')}</p>
              {summary && <p className="text-xs text-muted-foreground">{summary.countDataAvailable ? watchCounts(language, summary.watchedCount, summary.releasedCount) : phrase(language, 'Episode counts unavailable; your watched episodes are kept.')}</p>}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" className="gap-2" disabled={busy} onClick={() => { setMatchNotice(""); setEditingMatch(true); }}><Pencil className="size-4" /><T>Edit show</T></Button>
                {/* Sonarr is download management only: it never reads or changes this show's viewing data. */}
                <SonarrPanel key={`${show.id}:${show.tmdbId ?? ''}`} showId={show.id} cinetraPosterURL={show.posterURL || null} />
              </div>
            </div>
          </div>}
          {error && <div role="alert" className="mb-4 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm">{phrase(language, error)}</div>}
          {busy && !summary && <p className="py-8 text-sm text-muted-foreground"><T>Loading real episode data…</T></p>}
          {/* The saved-position editor is only offered when an older saved position does not fit TMDB's episode list
              (or after re-linking the show to another series): otherwise episodes are tracked one by one below. */}
          {show && (editing || summary?.legacyPosition?.needsReview) && <section id="saved-position" className="mb-5 rounded-2xl border border-amber-300/30 bg-amber-300/5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-semibold"><T>Review earlier saved progress</T></p><p className="text-sm text-muted-foreground">{phrase(language, 'Saved position')}: <bdi dir="ltr">S{String(show.seasonsWatched).padStart(2, '0')}E{String(show.episodesWatched).padStart(2, '0')}</bdi> · {savedPositionDescription(language, show.seasonsWatched, show.episodesWatched)}</p><p className="mt-1 text-xs text-muted-foreground"><T>It does not fit the available TMDB episode list, so progress cannot be counted. Correct it once here; afterwards, track episodes one by one.</T></p></div>{!editing && <Button type="button" variant="outline" onClick={() => { setEditSeason(show.seasonsWatched || 1); setEditEpisode(show.episodesWatched); setEditing(true); }}><T>Review</T></Button>}</div>
            {editing && <div className="mt-4 space-y-3"><div className="grid gap-3 sm:grid-cols-2"><label className="text-sm"><T>Season</T><select aria-label={phrase(language, "Progress season")} className="mt-1 block min-h-11 w-full max-w-full rounded-lg border bg-background px-3" value={editSeason} onChange={e => { const value = Number(e.target.value); setEditSeason(value); setEditEpisode(0); if (selectedShow) ShowService.getEpisodeGuide(selectedShow, value).then(setGuide).catch(() => setGuide(null)); }}>{Array.from(new Set([editSeason, ...Array.from({ length: Math.max(guide?.seasons.length || 0, editSeason, 1) + 1 }, (_, i) => i + 1)])).map(n => <option key={n} value={n}><T>Season</T> {n}</option>)}</select></label><label className="text-sm"><T>Episodes watched in season</T>{guide?.season === editSeason && guide.episodes.length ? <select aria-label={phrase(language, "Episodes watched in season")} className="mt-1 block min-h-11 w-full max-w-full rounded-lg border bg-background px-3" value={editEpisode} onChange={e => setEditEpisode(Number(e.target.value))}><option value={0}>0 · {phrase(language, "Season not started")}</option>{guide.episodes.map(e => <option key={e.number} value={e.number}>{e.number} · {e.name}</option>)}{editEpisode > 0 && !guide.episodes.some(e => e.number === editEpisode) && <option value={editEpisode}>{editEpisode} · {phrase(language, "Saved position (metadata missing)")}</option>}</select> : <input aria-label={phrase(language, "Episodes watched in season")} type="number" min="0" max="999" className="mt-1 block min-h-11 w-full rounded-lg border bg-background px-3" value={editEpisode} onChange={e => setEditEpisode(Number(e.target.value))} />}</label></div><p className="text-xs text-muted-foreground"><T>Changing this position changes which episodes are covered by it, including episodes in earlier seasons. Individual watch records are preserved.</T></p><div className="flex gap-2"><Button disabled={busy || !Number.isInteger(editEpisode) || editEpisode < 0 || editEpisode > 999} onClick={() => act(async () => { const updated = await ShowService.updateShow(show.id, { seasonsWatched: editSeason, episodesWatched: editEpisode }); showRow(updated); setEditing(false); })}><T>Save position</T></Button><Button type="button" variant="ghost" onClick={() => setEditing(false)}><T>Cancel</T></Button></div></div>}
          </section>}
          {summary && <div className="space-y-5">
            {summary.newSeasonToWatch && <section className="rounded-xl border border-primary/30 bg-primary/5 p-4" role="status"><h3 className="font-semibold"><T>New season to watch</T></h3><p className="mt-1 text-sm text-muted-foreground">{newSeasonMessage(language, summary.newSeasonToWatch.season, summary.newSeasonToWatch.count)}</p><Button className="mt-3" variant="outline" disabled={busy} onClick={() => updateStatus('watching')}><T>Resume Watching</T></Button></section>}
            <section className="cinema-surface p-5 sm:p-6">
              {summary.statusProgressNote && <p role="status" className="mb-4 rounded-xl border border-primary/30 bg-primary/5 p-3 text-sm">{completionNotice(language, summary)}</p>}
              <div className="mb-2 flex items-end justify-between"><div><p className="cinema-eyebrow"><T>Your progress</T></p><p className={`mt-1 font-semibold ${summary.progressPercent === null ? "text-base sm:text-lg" : "text-3xl"}`}>{summary.progressPercent === null ? localizedProgress?.label || phrase(language, "Unavailable") : <bdi dir="ltr">{summary.progressPercent}%</bdi>} {summary.progressPercent !== null && <span className="text-sm font-normal text-muted-foreground"><T>of released episodes</T></span>}</p></div><span className="text-sm text-muted-foreground">{summary.countDataAvailable ? language === "ar" ? `المشاهَد: ${summary.watchedCount}/${summary.releasedCount}` : language === "fr" ? `${summary.watchedCount}/${summary.releasedCount} vus` : `${summary.watchedCount}/${summary.releasedCount} watched` : phrase(language, 'Episode count unavailable')}</span></div>
              {summary.progressPercent === null && summary.progressUnavailable && <p role="status" className="mb-3 rounded-xl border bg-muted/40 p-3 text-sm text-muted-foreground"><span className="font-medium text-foreground"><T>Why no percentage:</T> </span>{localizedProgress?.detail}</p>}
              <p className="mb-4 text-xs text-muted-foreground">{watchRecordCounts(language, summary.explicitWatchedCount, summary.legacyInferredCount)}</p>
              {summary.progressPercent !== null && <div role="progressbar" aria-valuenow={summary.progressPercent} aria-valuemin={0} aria-valuemax={100} aria-label={phrase(language, "Released episode progress")} className="cinema-progress h-2"><span style={{ width: `${summary.progressPercent}%` }} /></div>}
              {summary.viewingState === 'fully_watched' && <p className="mt-2 font-medium text-primary"><T>Fully watched · series completion verified</T></p>}
              {summary.viewingState === 'caught_up' && <p className="mt-2 text-sm text-muted-foreground"><T>Caught up with currently released episodes. Future episodes may follow.</T></p>}
              {summary.viewingState === 'not_started' && <p className="mt-2 text-sm text-muted-foreground"><T>Not started · no watched episodes yet.</T></p>}
            </section>
            <div className="grid gap-3 sm:grid-cols-2">
              <section className="cinema-surface border-primary/30 bg-primary/5 p-5">
                <p className="cinema-eyebrow mb-2"><T>Watch next</T></p>
                {summary.nextEpisode ? <><h3 className="font-semibold">{code(summary.nextEpisode)} · {summary.nextEpisode.name}</h3><p className="mt-1 text-xs text-muted-foreground">{nextEpisodeMessage(language, summary.nextEpisode.airDate, summary.remainingCount)}</p><Button className="mt-4 w-full gap-2" disabled={busy} onClick={event => toggleEpisode(summary.nextEpisode!.season, summary.nextEpisode!.number, true, event.currentTarget)}><Play className="size-4" /><T>Mark next episode watched</T></Button></> : nextPending ? <p role="status" className="text-sm text-muted-foreground"><T>Updating next episode…</T></p> : <p className="text-sm text-muted-foreground">{summary.viewingState === "fully_watched" ? phrase(language, "Final regular episode watched. The series is confirmed ended.") : summary.viewingState === "caught_up" ? phrase(language, "Caught up with currently released episodes; future episodes may follow.") : summary.guideAvailable ? phrase(language, "No released episode to track.") : phrase(language, "Episode guide unavailable. Your watched episodes are kept.")}</p>}
              </section>
              <section className="cinema-surface p-5"><p className="cinema-eyebrow mb-2"><T>Last watched</T></p>
                <p className="font-semibold">{summary.lastEpisode ? `${code(summary.lastEpisode)} · ${summary.lastEpisode.name}` : summary.legacyPosition ? phrase(language, 'Earlier progress, no watch dates') : phrase(language, 'No episodes logged yet')}</p>
                {!summary.lastEpisode && summary.legacyPosition && <p className="mt-1 text-xs text-muted-foreground"><T>Episodes from your earlier saved progress count as watched; they have no individual watch dates.</T></p>}
                <p className="mt-2 text-xs text-muted-foreground">{summary.upcomingEpisode ? `Upcoming: ${code(summary.upcomingEpisode)} · ${summary.upcomingEpisode.airDate}` : phrase(language, 'No upcoming air date announced')}</p>
              </section>
            </div>
            {guide && <section id="episodes" className="space-y-3">
              <div><p className="cinema-eyebrow"><T>Episode guide</T></p><h3 className="mt-1 text-xl font-semibold"><T>Seasons & episodes</T></h3></div>
              <SeasonTabs seasons={guide.seasons} season={season} busy={busy} onSelect={selectSeason} />
              <Button variant="outline" size="sm" disabled={busy || !guide.episodes.some(e => isEpisodeReleased(e, today()) && !e.watched)} onClick={event => markSeason(event.currentTarget)}><T>Mark released season episodes watched</T></Button>
              <div className="space-y-1">{guide.episodes.map(e => {
                const aired = isEpisodeReleased(e, today());
                const codeLabel = code({ ...e, season });
                // Every watched episode can be unmarked, including ones covered by earlier saved progress; the server
                // records the change without rewriting that progress.
                return <button key={e.number} type="button" aria-label={`${phrase(language, e.watched ? 'Mark not watched' : 'Mark watched')} ${codeLabel} ${e.name}`} aria-pressed={e.watched} disabled={busy || (!aired && !e.watched)} onClick={event => toggleEpisode(season, e.number, !e.watched, event.currentTarget.querySelector("[data-celebration-anchor]"))} className="flex min-h-14 w-full items-center gap-3 rounded-xl border bg-card/50 px-3 py-3 text-left transition-[background-color,border-color] hover:border-primary/50 hover:bg-primary/5 disabled:cursor-default disabled:opacity-65">
                  <span data-celebration-anchor className={`flex size-7 shrink-0 items-center justify-center rounded-full border ${e.watched ? 'border-primary bg-primary text-primary-foreground' : ''}`}>{e.watched && <Check className="size-4" />}</span>
                  <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{codeLabel} · {e.name}</span><span className="text-xs text-muted-foreground">{e.airDate || phrase(language, 'Air date TBA')}{!aired && e.airDate && e.releaseAt ? ` · ${phrase(language, 'Available to track from')} ${dateTimeLabel(e.releaseAt, localeFor(language))}${e.releaseSource === 'manual_override' ? ` (${phrase(language, 'documented release time')})` : ''}` : ''}{e.watchSource === 'legacy' ? ` · ${phrase(language, 'From earlier progress')}` : ''}</span></span>
                  {!aired && <CalendarDays className="size-4 shrink-0 text-muted-foreground" />}
                </button>;
              })}</div>
            </section>}
            {!guide && <p className="text-sm text-muted-foreground"><T>No verified episode guide is available for this show. Your watched episodes are kept.</T></p>}
            {summary.recentHistory.length > 0 && <section><h3 className="mb-2 text-lg font-semibold"><T>Recently watched</T></h3><div className="flex flex-wrap gap-2">{summary.recentHistory.map(item => <span key={`${item.season}-${item.episode}`} className="rounded-lg bg-muted px-3 py-2 text-xs">S{item.season}E{item.episode} · {new Date(item.watchedAt).toLocaleDateString()}</span>)}</div></section>}
          </div>}
          {show && !guide && !busy && !show.tmdbId && <div className="space-y-3 py-3"><p className="text-sm text-muted-foreground"><T>This show is not linked to TMDB, so its episode guide is unavailable.</T></p><Button type="button" className="gap-2" onClick={() => { setMatchNotice(""); setEditingMatch(true); }}><Pencil className="size-4" /><T>Link to TMDB</T></Button></div>}
          {show && <div className="mt-7 border-t pt-5"><Button variant="ghost" size="sm" className="gap-2 text-destructive" disabled={busy} onClick={() => { if (window.confirm(`Delete ${show.name} and its watch history?`)) deleteShow(); }}><Trash2 className="size-4" /><T>Delete show</T></Button></div>}
        </>}
      </div>
    </DialogContent>
  </Dialog>;
}
