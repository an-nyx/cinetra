import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiService, ShowService } from "@/services";
import { readUpcomingCache, writeUpcomingCache } from "@/lib/upcoming-cache";
import { watchCalendarClock } from "@/lib/upcoming-clock";
import { decideUpcoming, releaseTimingPending } from "@/lib/upcoming-recovery";
import type { UpcomingRelease, UpcomingSchedule } from "@/services/show.service";

const BUILD_RETRY_MS = 5_000;
const BUILD_MAX_ATTEMPTS = 60;
export function useUpcomingSchedule() {
  const [schedule, setSchedule] = useState<UpcomingSchedule | null>(null);
  const [cached, setCached] = useState(false);
  const [building, setBuilding] = useState<{ done: number; total: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const run = useRef(0);
  // The latest server answer was incomplete (release times still loading after a server restart).
  const incomplete = useRef(false);
  const polling = useRef(false);
  const load = useCallback(async (refresh = false) => {
    const current = ++run.current;
    polling.current = true;
    if (refresh) { setRefreshing(true); setError(""); ApiService.clearCache(); }
    try {
      const snapshot = await readUpcomingCache<UpcomingSchedule>("tv");
      if (current !== run.current) return;
      if (snapshot) { setSchedule(snapshot); setCached(true); setLoading(false); }
      for (let attempt = 0; attempt < BUILD_MAX_ATTEMPTS; attempt++) {
        const data = await ShowService.getUpcomingReleases({ refresh: refresh && attempt === 0, bypassCache: true });
        if (current !== run.current) return;
        if (data.status === "ready") {
          // Never replace a successful snapshot with a provider failure, a transient refresh response or an incomplete
          // schedule (release times still loading after a server restart); see upcoming-recovery.
          const decision = decideUpcoming(data, snapshot);
          setSchedule(decision.schedule); setCached(decision.cached); setError(decision.error);
          setLoading(false);
          if (decision.persist) void writeUpcomingCache("tv", data);
          incomplete.current = releaseTimingPending(data);
          if (!decision.keepPolling) { setBuilding(null); return; }
          setBuilding(data.refreshing ? data.progress || { done: 0, total: 0 } : null);
        } else { setBuilding(data.progress); setLoading(false); }
        await new Promise(resolve => setTimeout(resolve, BUILD_RETRY_MS));
        if (current !== run.current) return;
      }
      setBuilding(null);
      // Still incomplete after the polling bound: the page already shows the best schedule available and asks again
      // when it becomes visible (below), on the next visit or on refresh.
      if (!incomplete.current) setError("The TV schedule is taking longer than expected. Try again.");
    } catch { if (current === run.current) { setBuilding(null); setError("TV releases could not be refreshed. Try again."); } }
    finally { if (current === run.current) { polling.current = false; setLoading(false); setRefreshing(false); } }
  }, []);
  useEffect(() => {
    load();
    const onChange = () => load();
    // An open page whose polling ended on an incomplete schedule recovers when the user returns to it (no timer).
    const onReturn = () => { if (incomplete.current && !polling.current && document.visibilityState === "visible") void load(); };
    window.addEventListener("tracking-updated", onChange); window.addEventListener("online", onChange);
    document.addEventListener("visibilitychange", onReturn); window.addEventListener("pageshow", onReturn);
    return () => {
      run.current++;
      window.removeEventListener("tracking-updated", onChange); window.removeEventListener("online", onChange);
      document.removeEventListener("visibilitychange", onReturn); window.removeEventListener("pageshow", onReturn);
    };
  }, [load]);
  return { schedule, cached, building, loading, refreshing, error, refresh: () => load(true) };
}
const emptyReleases: readonly UpcomingRelease[] = [];

export function useNow(releases: readonly UpcomingRelease[] = emptyReleases) {
  const [now, setNow] = useState(() => new Date());
  useLayoutEffect(() => watchCalendarClock(releases, setNow), [releases]);
  return now;
}
