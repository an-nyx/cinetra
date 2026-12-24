import { COUNTDOWN_HORIZON_MS } from "./release-countdown.ts";
import { dayKey, releaseDay, verifiedReleaseAt } from "./upcoming-calendar.ts";
import type { UpcomingRelease } from "../services/show.service";

/**
 * Whether some listed release reached its Cinetra release instant in (since, now]: pages built from tracking data
 * loaded at `since` then re-read it, so the episode moves from Coming soon to New episodes. Display only.
 */
export function releasedSince(releases: readonly Pick<UpcomingRelease, "releaseAt">[], since: number, now: Date) {
  const until = now.getTime();
  return releases.some(release => {
    const at = release.releaseAt ? Date.parse(release.releaseAt) : NaN;
    return at > since && at <= until;
  });
}

/** Wake only when a release, countdown or local calendar day can change. */
export function nextCalendarUpdate(releases: readonly UpcomingRelease[], now: Date) {
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const today = dayKey(now);
  const instant = now.getTime();
  let next = midnight.getTime();
  let nextVerified = Infinity;
  for (const release of releases) {
    if (!release.releaseAt) continue;
    const at = Date.parse(release.releaseAt);
    if (!(at > instant)) continue;
    if (verifiedReleaseAt(release)) {
      nextVerified = Math.min(nextVerified, at);
    } else if (releaseDay(release) < today) {
      next = Math.min(next, at);
    }
  }
  const countdownStart = nextVerified - COUNTDOWN_HORIZON_MS;
  return Math.min(next, countdownStart > instant ? countdownStart : nextVerified);
}

/** The calendar runs on local time and catches up after browser or PWA suspension. */
export function watchCalendarClock(
  releases: readonly UpcomingRelease[],
  update: (now: Date) => void,
  browser = window,
  page = document,
) {
  let timer: number | undefined;
  const synchronize = () => {
    browser.clearTimeout(timer);
    if (page.visibilityState === "hidden") return;
    const now = new Date();
    update(now);
    timer = browser.setTimeout(synchronize, Math.max(0, nextCalendarUpdate(releases, now) - Date.now()));
  };
  page.addEventListener("visibilitychange", synchronize);
  browser.addEventListener("pageshow", synchronize);
  synchronize();
  return () => {
    browser.clearTimeout(timer);
    page.removeEventListener("visibilitychange", synchronize);
    browser.removeEventListener("pageshow", synchronize);
  };
}
