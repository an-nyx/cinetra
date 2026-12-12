import { openTitle, favoriteTitle } from "@/i18n/labels";
import { progressMessage, unwatchedCount, watchCounts } from "@/i18n/tracking";
import { T, phrase, useLanguage } from "@/i18n";
import { Heart, Tv } from "lucide-react";
import { ShowType } from "@/types";
import { ShowService } from "@/services";
import type { TrackingSummary } from "@/services/show.service";
import { nextEpisodeCode } from "@/lib/tracking";
import { posterSrc } from "@/lib/poster";
import { personalStatus, personalStatusColors, personalStatusLabels } from "@/lib/show-library";
import { createWatchMutation } from "@/lib/optimistic-watch.mjs";
import { useRef } from "react";
import { toast } from "sonner";

interface ShowProps {
  id: string;
  name: string;
  favorite: boolean;
  status?: ShowType["status"];
  completed: boolean;
  posterURL: string;
  setSelectedShow: React.Dispatch<React.SetStateAction<string>>;
  shows: ShowType[];
  setShows: React.Dispatch<React.SetStateAction<ShowType[]>>;
  type: "show" | "movie";
  tracking?: TrackingSummary;
  onMarkNext?: (item: TrackingSummary, control?: Element | null) => void;
}

export default function Show({
  id,
  name,
  favorite,
  status,
  completed,
  posterURL,
  setSelectedShow,
  setShows,
  tracking,
  onMarkNext,
}: ShowProps) {
  const { language } = useLanguage();
  const savedStatus = personalStatus({ status, completed });
  const borderColor = personalStatusColors[savedStatus];
  // Shown at once and saved in the background; a failed save restores the heart. Taps while saving are ignored.
  const favoriteMutation = useRef(createWatchMutation());
  const toggleFavorite = (id: string, favorite: boolean) => {
    const set = (value: boolean) => setShows(items => items.map(show => show.id === id ? { ...show, favorite: value } : show));
    void favoriteMutation.current({
      optimistic: () => set(!favorite),
      save: () => ShowService.toggleFavorite(id, !favorite),
      rollback: () => set(favorite),
      failed: error => { console.error("error occurred while toggling show favorite button", error); toast.error(phrase(language, "Could not update favorite. Please try again.")); },
      settled: () => {},
    });
  };

  return (
    <article className="group relative flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card/60" style={borderColor ? { borderColor } : undefined}>
      <div className="relative flex w-full justify-center">
        <button type="button" onClick={() => setSelectedShow(id)} aria-label={openTitle(language, name)} className="compact-show-poster relative block aspect-[2/3] w-full overflow-hidden bg-muted text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-primary">
          <span className="absolute inset-0 flex items-center justify-center"><Tv className="size-8" /></span>
          {posterURL && <img loading="lazy" className="relative h-full w-full object-cover" src={posterSrc(posterURL, "w342")} decoding="async" alt="" onError={(event) => { event.currentTarget.style.display = "none"; }} />}
        </button>
        {tracking?.newSeasonToWatch && <button type="button" onClick={() => setSelectedShow(id)} className="absolute inset-x-0 bottom-0 min-h-10 bg-black/80 px-1 text-center text-[11px] leading-4 text-white"><span className="block truncate font-semibold"><T>New season to watch</T></span><span className="block truncate">S{tracking.newSeasonToWatch.season} · {unwatchedCount(language, tracking.newSeasonToWatch.count)}</span></button>}
      </div>
      {/* Fixed rows keep every card the same height: title, personal status, effective progress, next episode, and optional action. */}
      <div className="grid min-w-0 grid-rows-[1.25rem_1rem_1rem_1rem_1.25rem] gap-px px-2.5 py-1 sm:grid-rows-[2.5rem_1.25rem_1.25rem_1.25rem_2.5rem] sm:gap-0.5 sm:px-3 sm:py-2">
        <button type="button" onClick={() => setSelectedShow(id)} title={name} className="block min-w-0 truncate text-left text-sm font-semibold leading-5 text-foreground hover:text-primary sm:line-clamp-2 sm:whitespace-normal sm:text-base"><bdi>{name}</bdi></button>
        <p className="flex min-w-0 items-center gap-1.5 overflow-hidden text-xs leading-4 text-muted-foreground" title={`${phrase(language, "Personal status")}: ${phrase(language, personalStatusLabels[savedStatus])}`}><span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: borderColor || 'currentColor' }} /><span className="truncate">{phrase(language, personalStatusLabels[savedStatus])}</span></p>
        <p className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-xs leading-4 text-muted-foreground" title={tracking?.progressPercent == null ? (tracking ? progressMessage(language, tracking)?.detail : undefined) : undefined}>{tracking && !tracking.error && <>
          {tracking.progressPercent !== null
            ? <span className="truncate font-semibold text-foreground" title={watchCounts(language, tracking.watchedCount, tracking.releasedCount)}>{tracking.progressPercent}% · {tracking.watchedCount}/{tracking.releasedCount} {phrase(language, "Watched")}</span>
            : <span className="truncate">{progressMessage(language, tracking)?.label || phrase(language, "Progress unverified")}</span>}
        </>}</p>
        <p className="truncate text-xs leading-4 text-muted-foreground">{tracking && !tracking.error && nextEpisodeCode(tracking) ? `${phrase(language, "Next")} ${nextEpisodeCode(tracking)}` : null}</p>
        <div className="flex min-w-0 items-center">{tracking?.nextEpisode && !tracking.error && onMarkNext && <button type="button" className="min-h-5 max-w-full truncate text-left text-xs font-semibold leading-4 text-primary hover:underline" onClick={event => onMarkNext(tracking, event.currentTarget)}><T>Mark next watched</T> <span aria-hidden="true">→</span></button>}</div>
      </div>
      <button type="button" className="absolute right-1.5 top-1.5 flex size-10 items-center justify-center rounded-full bg-black/65 text-white hover:bg-black/80 focus-visible:outline-2 focus-visible:outline-primary" aria-label={favoriteTitle(language, name, favorite)} aria-pressed={favorite} onClick={() => toggleFavorite(id, favorite)}><Heart className={`size-5 ${favorite ? "fill-rose-400 text-rose-400" : ""}`} /></button>
    </article>
  );
}
