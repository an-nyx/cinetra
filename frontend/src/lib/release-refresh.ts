import type { TrackingSummary } from "../services/show.service";

/**
 * Home's release-boundary refresh (display only: whether an episode is released is always the server's answer).
 *
 * When a listed release instant passes, Home re-reads its tracking. That read can come back without the release
 * (the server's clock is slightly behind the device's, a pre-release answer, a network failure, or a read skipped
 * while a save is in flight), so a bounded sequence of attempts runs instead of a single read. It stops at the first
 * read that shows the release; it never polls.
 */

/** Attempts, measured from the start of a sequence. */
export const RELEASE_REFRESH_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000, 120_000];

/**
 * Whether tracking was computed before a release instant that has already passed on this device. The server lists an
 * episode as `upcomingEpisode` only while it is not yet released (its `releaseAt` is still ahead of the server's
 * clock), so a listed `releaseAt` at or before `now` can only mean the answer predates that instant. Released
 * episodes (`nextEpisode`, `lastEpisode`), future releases and rows without a valid `releaseAt` never count.
 */
export function trackingBehind(tracking: readonly Pick<TrackingSummary, "upcomingEpisode">[], now: number): boolean {
  return tracking.some(row => {
    const at = row?.upcomingEpisode?.releaseAt ? Date.parse(row.upcomingEpisode.releaseAt) : NaN;
    return Number.isFinite(at) && at <= now;
  });
}

export type ReleaseRefreshOptions = {
  /** One tracking read; true only when it was read and shown (false when it failed or was skipped). */
  read: () => Promise<boolean>;
  /** The tracking shown now predates a passed release (`trackingBehind`). */
  behind: () => boolean;
  /** The latest tracking read succeeded. */
  healthy: () => boolean;
  delays?: readonly number[];
  /** A re-check (not a new release) never starts a sequence sooner than this after the previous one ended. */
  cooldownMs?: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

/**
 * One sequence at a time, one read at a time.
 * - `request("release")`: a release instant passed. Starts a sequence, or, while one runs, makes sure a read that
 *   starts after this request confirms it (a single extra sequence at most, however many releases share the instant).
 * - `request("recheck")`: something woke the page (visibility, a new day, new data). Starts a sequence only when the
 *   shown tracking is behind, or the previous sequence ended without recovering and nothing has succeeded since, and
 *   never within `cooldownMs` of the previous sequence: repeated wake-ups cannot loop.
 * - `stop()`: cancels the pending attempt; an in-flight read finishes but schedules nothing.
 */
export function createReleaseRefresh({
  read, behind, healthy, delays = RELEASE_REFRESH_DELAYS_MS, cooldownMs = delays[delays.length - 1] ?? 0,
  now = Date.now, setTimer = (run, ms) => setTimeout(run, ms), clearTimer = timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: ReleaseRefreshOptions) {
  let active = false;
  let stopped = false;
  let unrecovered = false;
  let endedAt = -Infinity;
  let pendingSince: number | null = null;
  let timer: unknown;

  const finish = (recovered: boolean) => {
    active = false;
    endedAt = now();
    unrecovered = !recovered;
    if (pendingSince !== null && !stopped) { pendingSince = null; start(); }
  };
  const start = () => {
    active = true;
    const startedAt = now();
    let attempt = 0;
    const schedule = () => {
      if (stopped) return;
      if (attempt >= delays.length) { finish(false); return; }
      const wait = Math.max(0, startedAt + delays[attempt++] - now());
      timer = setTimer(async () => {
        timer = undefined;
        if (stopped) return;
        const readFrom = now();
        let shown = false;
        try { shown = await read(); } catch { shown = false; }
        if (stopped) return;
        if (shown && !behind()) {
          // This read started after a release requested meanwhile, so it already confirms it.
          if (pendingSince !== null && readFrom >= pendingSince) pendingSince = null;
          finish(true);
          return;
        }
        schedule();
      }, wait);
    };
    schedule();
  };

  return {
    request(reason: "release" | "recheck") {
      if (stopped) return;
      // The latest request: only a read that starts after every release requested meanwhile confirms them all.
      if (active) { if (reason === "release") pendingSince = now(); return; }
      if (reason === "recheck") {
        const isBehind = behind();
        if (!isBehind && (!unrecovered || healthy())) { unrecovered = false; return; }
        if (now() - endedAt < cooldownMs) return;
      }
      start();
    },
    stop() {
      stopped = true;
      active = false;
      pendingSince = null;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
    get active() { return active; },
  };
}
