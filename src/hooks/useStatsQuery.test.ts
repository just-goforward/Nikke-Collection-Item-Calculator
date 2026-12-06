import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDemoStats } from "../lib/demoStats";
import { statsViewFromApiStats } from "../lib/statsView";
import { failedRefreshView, readStats } from "./useStatsQuery";

const origin = "https://nikkecollection.com";

function serve(headers: Record<string, string> = {}) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json(makeDemoStats(), { headers }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("window", { location: new URL("/", origin) });
  return fetch;
}

function sentHeaders(fetch: ReturnType<typeof serve>) {
  return new Headers(fetch.mock.calls[0]?.[1].headers);
}

afterEach(() => vi.unstubAllGlobals());

describe("stats reads", () => {
  it("asks the same-origin gateway for an uncached read on fresh refreshes", async () => {
    const fetch = serve({ "X-Stats-Fresh-Read": "1" });
    const result = await readStats(origin, true);
    expect(fetch.mock.calls[0]?.[0]).toBe(`${origin}/api/stats`);
    expect(fetch.mock.calls[0]?.[1].cache).toBe("no-store");
    expect(sentHeaders(fetch).get("X-Stats-Refresh")).toBe("1");
    expect(result).toMatchObject({ ok: true, freshRead: true });
  });

  it("never sends the refresh header cross-origin or on ordinary reads", async () => {
    const crossOrigin = serve();
    await readStats("https://stats.example.com", true);
    expect(crossOrigin.mock.calls[0]?.[1].cache).toBe("no-store");
    expect(sentHeaders(crossOrigin).has("X-Stats-Refresh")).toBe(false);

    const ordinary = serve();
    await readStats(origin, false);
    expect(ordinary.mock.calls[0]?.[1].cache).toBe("default");
    expect(sentHeaders(ordinary).has("X-Stats-Refresh")).toBe(false);
  });

  it("confirms a fresh read only from the gateway marker or a no-store response", async () => {
    serve({ "Cache-Control": "public, max-age=60" });
    expect(await readStats(origin, true)).toMatchObject({ ok: true, freshRead: false });
    serve({ "Cache-Control": "private, no-store" });
    expect(await readStats(origin, true)).toMatchObject({ ok: true, freshRead: true });
  });

  it("keeps loaded stats after a failed refresh instead of replacing them with an error", () => {
    const loaded = statsViewFromApiStats(makeDemoStats());
    if (loaded.type !== "stats") throw new Error("demo stats must render");
    const failure = { key: "stats.connectionFailed" } as const;
    expect(failedRefreshView(loaded, failure)).toEqual({ ...loaded, refreshFailed: true });
    expect(failedRefreshView({ type: "loading", message: { key: "stats.loading" } }, failure))
      .toEqual({ type: "error", message: failure });
  });
});
