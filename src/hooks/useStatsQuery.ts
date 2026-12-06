import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { readBoundedJson } from "../../shared/boundedHttp";
import { message } from "../i18n/locale";
import type { LocalizedMessage } from "../i18n/messages.ko";
import { previewBStats, statsApiBase, statsRuntimeMode } from "../lib/statsRuntime";
import type { StatsView } from "../ui-types";

type MutableRef<T> = { current: T };

type StatsRead =
  | { ok: true; view: StatsView; freshRead: boolean }
  | { ok: false; message: LocalizedMessage };

// The aggregate has a fixed shape (30 level rows, three kits, bounded segments); this leaves wide headroom.
const STATS_RESPONSE_MAX_BYTES = 256 * 1024;

function warnStatsRefreshFailure(reason: string, detail?: unknown) {
  if (!import.meta.env.DEV) return;
  console.warn(`[stats] ${reason}`, detail);
}

function unconfiguredStatsView(): StatsView {
  return { type: "unconfigured", message: message("stats.unconfigured") };
}

export function statsRequestInit(base: string, fresh: boolean, signal?: AbortSignal): RequestInit {
  const headers: Record<string, string> = { Accept: "application/json" };
  // A custom header on a cross-origin read would force a CORS preflight the Stats API does not grant.
  if (fresh && new URL(base, window.location.href).origin === window.location.origin)
    headers["X-Stats-Refresh"] = "1";
  return {
    cache: previewBStats || fresh ? "no-store" : "default",
    redirect: previewBStats ? "error" : "follow",
    credentials: "omit",
    headers,
    ...(signal ? { signal } : {}),
  };
}

export function confirmsFreshRead(response: Response): boolean {
  return (
    previewBStats ||
    response.headers.get("X-Stats-Fresh-Read") === "1" ||
    (response.headers.get("Cache-Control") ?? "").toLowerCase().includes("no-store")
  );
}

export async function readStats(base: string, fresh: boolean, signal?: AbortSignal): Promise<StatsRead> {
  const response = await fetch(`${base}/api/stats`, statsRequestInit(base, fresh, signal));
  if (!response.ok) {
    warnStatsRefreshFailure(`stats endpoint returned ${response.status}`);
    return { ok: false, message: message("stats.loadFailed") };
  }
  const { StatsApiResponseSchema } = await import("../schemas");
  const parsed = StatsApiResponseSchema.safeParse(
    await readBoundedJson(response, STATS_RESPONSE_MAX_BYTES, "stats_response_too_large"),
  );
  if (!parsed.success) {
    warnStatsRefreshFailure("stats response schema validation failed", parsed.error);
    return { ok: false, message: message("stats.invalidResponse") };
  }
  const { statsViewFromApiStats } = await import("../lib/statsView");
  return { ok: true, view: statsViewFromApiStats(parsed.data), freshRead: confirmsFreshRead(response) };
}

type LoadedStatsView = Extract<StatsView, { type: "stats" }>;

function loadedStatsView(current: LoadedStatsView): LoadedStatsView {
  return { type: "stats", stats: current.stats, ...(current.sample ? { sample: true as const } : {}) };
}

/** A failed refresh never replaces stats that already loaded; it only flags them for an inline retry. */
export function failedRefreshView(current: StatsView, failure: LocalizedMessage): StatsView {
  return current.type === "stats"
    ? { ...loadedStatsView(current), refreshFailed: true }
    : { type: "error", message: failure };
}

function cancelStatsRefresh(
  timerRef: MutableRef<number | null>,
  sequenceRef: MutableRef<number>,
  requestRef: MutableRef<AbortController | null>,
) {
  if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  timerRef.current = null;
  sequenceRef.current += 1;
  requestRef.current?.abort();
  requestRef.current = null;
}

async function refreshDemoStats(
  sequence: number,
  sequenceRef: MutableRef<number>,
  loadedRef: MutableRef<boolean>,
  dirtyRef: MutableRef<boolean>,
  publish: (view: StatsView) => void,
) {
  try {
    const [{ makeDemoStats }, { statsViewFromApiStats }] = await Promise.all([
      import("../lib/demoStats"),
      import("../lib/statsView"),
    ]);
    if (sequence === sequenceRef.current) {
      const view = statsViewFromApiStats(makeDemoStats());
      publish(view.type === "stats" ? { ...view, sample: true } : view);
      loadedRef.current = true;
      dirtyRef.current = false;
    }
  } catch (error) {
    warnStatsRefreshFailure("demo stats could not be loaded", error);
    if (sequence === sequenceRef.current) {
      publish({ type: "error", message: message("stats.loadFailed") });
    }
  }
}

export function useStatsQuery(queryEnabled: boolean) {
  const [statsView, setStatsView] = useState<StatsView>({ type: "hidden" });
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const submissionGenerationRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const refreshSequenceRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);
  const activeRequestRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async (fresh = false) => {
    const sequence = refreshSequenceRef.current + 1;
    const generation = submissionGenerationRef.current;
    refreshSequenceRef.current = sequence;
    activeRequestRef.current?.abort();
    activeRequestRef.current = null;
    if (statsRuntimeMode() === "demo") {
      await refreshDemoStats(sequence, refreshSequenceRef, hasLoadedRef, dirtyRef, setStatsView);
      return;
    }
    const base = statsApiBase();
    if (!base) {
      setStatsView(unconfiguredStatsView());
      dirtyRef.current = false;
      return;
    }
    const controller = new AbortController();
    activeRequestRef.current = controller;
    try {
      const result = await readStats(base, fresh, controller.signal);
      if (sequence !== refreshSequenceRef.current) return;
      if (!result.ok) {
        setStatsView((current) => failedRefreshView(current, result.message));
        return;
      }
      setStatsView(result.view);
      hasLoadedRef.current = true;
      // Only an uncached read taken after the latest submission can include it.
      if (result.freshRead && generation === submissionGenerationRef.current) dirtyRef.current = false;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      warnStatsRefreshFailure("stats refresh failed", error);
      if (sequence === refreshSequenceRef.current) {
        setStatsView((current) => failedRefreshView(current, message("stats.connectionFailed")));
      }
    } finally {
      if (activeRequestRef.current === controller) activeRequestRef.current = null;
    }
  }, []);

  const refreshDelayed = useCallback(
    (delay = 500, fresh = false) => {
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void refresh(fresh);
      }, delay);
    },
    [refresh],
  );

  const markSubmitted = useCallback((eventId?: string) => {
    // A pre-commit GET (or a tab switch before the debounce fires) may not clear
    // this invalidation. Only a later, uncached aggregate response is authoritative.
    cancelStatsRefresh(refreshTimerRef, refreshSequenceRef, activeRequestRef);
    submissionGenerationRef.current += 1;
    dirtyRef.current = true;
    if (eventId) setReceiptId(eventId);
    if (queryEnabled) refreshDelayed(500, true);
  }, [queryEnabled, refreshDelayed]);

  const retryStats = useCallback(() => {
    if (!queryEnabled) return;
    cancelStatsRefresh(refreshTimerRef, refreshSequenceRef, activeRequestRef);
    if (statsRuntimeMode() !== "demo" && !statsApiBase()) {
      setStatsView(unconfiguredStatsView());
      return;
    }
    setStatsView((current) =>
      current.type === "stats"
        ? loadedStatsView(current)
        : { type: "loading", message: message("stats.loading") },
    );
    void refresh(true);
  }, [queryEnabled, refresh]);

  useEffect(() => {
    if (!queryEnabled) {
      cancelStatsRefresh(refreshTimerRef, refreshSequenceRef, activeRequestRef);
      return;
    }
    if (!previewBStats && hasLoadedRef.current && !dirtyRef.current) return;
    if (statsRuntimeMode() !== "demo" && !statsApiBase()) {
      setStatsView(unconfiguredStatsView());
      dirtyRef.current = false;
      return;
    }
    setStatsView((current) =>
      current.type === "stats" ? current : { type: "loading", message: message("stats.loading") },
    );
    void refresh(dirtyRef.current);
  }, [queryEnabled, refresh]);

  useEffect(() => {
    return () => {
      cancelStatsRefresh(refreshTimerRef, refreshSequenceRef, activeRequestRef);
    };
  }, []);

  const view = useMemo<StatsView>(
    () => (receiptId ? { ...statsView, receiptId } : statsView),
    [receiptId, statsView],
  );

  return { markSubmitted, retryStats, statsView: view };
}
