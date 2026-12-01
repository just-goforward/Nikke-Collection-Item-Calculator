import { applyD1Migrations, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import previewConfig from "../../preview-gateway/stats.wrangler.json";
import { previewStatsGateway } from "../../preview-gateway/stats.mjs";
import { DECISION_ANALYTICS_ENDPOINT } from "../../shared/decisionAnalyticsV3";
import { B_OUTCOME_ENDPOINT, OUTCOME_ANALYTICS_ENDPOINT } from "../../shared/decisionOutcomeV4";
import { executeTestSql } from "../../shared/testD1Sql";
import gateway from "../../site-worker/src/worker";
import schemaSql from "../schema.sql?raw";
import config from "../wrangler.toml?raw";
import type { WorkerEnv } from "./env";
import statsWorker from "./worker";
import { kitResultEvent } from "./worker.test-events";
import { WorkerTestHarness } from "./worker.test-harness";

const productionOrigin = "https://nikkecollection.com";
const stagingOrigin = "https://staging.nikkecollection.com";
const productionOrigins = JSON.parse(
  config.match(/^\[vars\]\s*\r?\nALLOWED_ORIGINS = ("[^"]*")/m)?.[1] ?? '""',
) as string;
const stagingOrigins = JSON.parse(
  config.match(/^\[env\.staging\.vars\]\s*\r?\nALLOWED_ORIGINS = ("[^"]*")/m)?.[1] ?? '""',
) as string;
const harness = new WorkerTestHarness();

beforeEach(async () => {
  await harness.setup();
  // Only the external Turnstile verifier is mocked; stats dispatch, validation,
  // quota guard, rate limiter, and D1 event/aggregate commits are real and local.
  harness.mockSiteverify({ body: { success: true, action: "kit_result" } });
});

afterEach(async () => {
  await harness.teardown();
});

async function submitThroughGateway(allowedOrigins: string, origin: string) {
  const STATS = realStatsBinding({ ...env, ALLOWED_ORIGINS: allowedOrigins });
  const ASSETS = { fetch: vi.fn(async () => new Response("unexpected asset")) };
  const payload = {
    ...kitResultEvent("gateway-staging-origin-0001"),
    sourceHost: new URL(origin).hostname,
  };
  const request = new Request(`${stagingOrigin}/api/events`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "CF-Connecting-IP": "203.0.113.17",
      Cookie: "private-session=fixture",
      Authorization: "Bearer private-fixture",
    },
    body: JSON.stringify(payload),
  });
  const response = await gateway.fetch(request, { STATS, ASSETS });
  expect(STATS.fetch).toHaveBeenCalledTimes(1);
  const forwarded = STATS.fetch.mock.calls[0]?.[0];
  expect(forwarded?.url).toBe(request.url);
  expect(forwarded?.headers.get("Origin")).toBe(origin);
  expect(forwarded?.headers.has("Cookie")).toBe(false);
  expect(forwarded?.headers.has("Authorization")).toBe(false);
  expect(ASSETS.fetch).not.toHaveBeenCalled();
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response;
}

describe("gateway with the real local stats handler and committed origin config", () => {
  it("adds the staging host only to staging, preserving the production allowlist", () => {
    expect(productionOrigins).toBe(productionOrigin);
    expect(stagingOrigins.split(",")).toEqual([productionOrigin, stagingOrigin]);
  });

  it.each([stagingOrigin, productionOrigin])(
    "accepts and commits a staging-environment submission from %s without changing Origin",
    async (origin) => {
      const response = await submitThroughGateway(stagingOrigins, origin);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(harness.siteverifyForms).toHaveLength(1);
      expect(await harness.countRows("event_ids")).toBe(1);
      expect(await harness.countRows("event_aggregates_game_day")).toBe(1);
    },
  );

  it.each([
    [productionOrigins, stagingOrigin],
    [stagingOrigins, "https://untrusted.example"],
  ])("rejects an origin outside its environment allowlist", async (allowed, origin) => {
    const response = await submitThroughGateway(allowed, origin);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "origin_not_allowed" });
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(harness.siteverifyForms).toHaveLength(0);
    expect(await harness.countRows("event_ids")).toBe(0);
    expect(await harness.countRows("event_aggregates_game_day")).toBe(0);
  });
});

const previewStatsPath = "/preview/api/stats";
const previewEventsPath = "/preview/api/events";
const previewCalendarPath = "/preview/api/collected-calendar";
const stagingHostnames = JSON.parse(
  config.match(/^\[env\.staging\.vars\][^\[]*?^TURNSTILE_ALLOWED_HOSTNAMES = ("[^"]*")/m)?.[1] ?? '""',
) as string;
const productionHostnames = JSON.parse(
  config.match(/^\[vars\][^\[]*?^TURNSTILE_ALLOWED_HOSTNAMES = ("[^"]*")/m)?.[1] ?? '""',
) as string;

function realStatsBinding(statsEnv: WorkerEnv) {
  return {
    fetch: vi.fn(async (request: Request) => {
      const ctx = createExecutionContext();
      const response = await statsWorker.fetch!(
        request as Parameters<NonNullable<typeof statsWorker.fetch>>[0],
        statsEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return response;
    }),
  };
}

function statsRequest(path: string, payload?: unknown) {
  return new Request(`${productionOrigin}${path}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: {
      Accept: "application/json",
      "CF-Connecting-IP": "203.0.113.17",
      Cookie: "private-session=fixture",
      Authorization: "Bearer private-fixture",
      "Proxy-Authorization": "Basic private-fixture",
      ...(payload === undefined ? {} : { Origin: productionOrigin, "Content-Type": "application/json" }),
    },
    body: payload === undefined ? null : JSON.stringify(payload),
  });
}

describe("enrolled preview Stats gateway", () => {
  it("binds only staging Stats and the existing preview publisher and sends API requests through the Worker", () => {
    const config = previewConfig;
    expect(config).toMatchObject({
      name: "collection-kit-site-preview-k1r2",
      workers_dev: false,
      preview_urls: false,
      assets: { binding: "ASSETS", run_worker_first: true },
    });
    expect(config.services).toEqual([
      { binding: "PREVIEW_PUBLICATION", service: "nikke-preview-auto-publisher" },
      { binding: "STATS_STAGING", service: "collection-kit-stats-staging" },
    ]);
    expect(config).not.toHaveProperty("d1_databases");
  });

  it("reads staging totals and commits O and X only to staging, with independent root totals", async () => {
    const stagingDb = (env as typeof env & { STAGING_TEST_DB: D1Database }).STAGING_TEST_DB;
    await executeTestSql(stagingDb, schemaSql, applyD1Migrations);
    const STATS = realStatsBinding({
      ...env,
      ALLOWED_ORIGINS: productionOrigins,
      TURNSTILE_ALLOWED_HOSTNAMES: productionHostnames,
    });
    const STATS_STAGING = realStatsBinding({
      ...env,
      DB: stagingDb,
      ALLOWED_ORIGINS: stagingOrigins,
      TURNSTILE_ALLOWED_HOSTNAMES: stagingHostnames,
    });
    const ASSETS = { fetch: vi.fn(async () => new Response("unexpected asset")) };
    const PREVIEW_PUBLICATION = { fetch: vi.fn(async () => new Response("unexpected preview publication")) };
    const prior = { fetch: vi.fn(async () => new Response("unexpected preview fallback")) };
    const preview = previewStatsGateway(prior);
    const route = (request: Request) => new URL(request.url).pathname.startsWith("/preview/")
      ? preview.fetch(request, { ASSETS, PREVIEW_PUBLICATION, STATS_STAGING })
      : gateway.fetch(request, { ASSETS, STATS, SITE_ENV: "production" });
    const getStats = async (path: string) => {
      const response = await route(statsRequest(path));
      expect(response.status).toBe(200);
      if (path === previewStatsPath) expect(response.headers.get("Cache-Control")).toBe("no-store");
      return response.json<{
        summary: { events: number; attempts: number; greatSuccesses: number };
      }>();
    };
    harness.mockSiteverify({
      body: { success: true, action: "kit_result", hostname: new URL(productionOrigin).hostname },
    });
    const productionX = kitResultEvent("public-route-x-0001");
    const failed = kitResultEvent("preview-route-x-0001");
    const stagingX = {
      ...failed,
      event: {
        ...failed.event,
        recommendedUses: 4,
        stockBefore: { blue: 50, purple: 20, yellow: 10 },
        stockAfter: { blue: 10, purple: 20, yellow: 10 },
        resultState: { grade: "R", level: 0, exp: 800 },
      },
    };
    const stagingO = {
      ...kitResultEvent("preview-route-o-0001"),
      event: {
        ...stagingX.event,
        outcome: "great_success",
        successAttempt: 2,
        stockAfter: { blue: 30, purple: 20, yellow: 10 },
        resultState: { grade: "R", level: 5, exp: 0 },
      },
    };

    expect(await (await route(statsRequest("/api/events", productionX))).json()).toEqual({ ok: true });
    const productionBefore = await getStats("/api/stats");
    expect(productionBefore.summary).toMatchObject({ events: 1, attempts: 1, greatSuccesses: 0 });
    expect((await getStats(previewStatsPath)).summary).toMatchObject({ events: 0, attempts: 0, greatSuccesses: 0 });
    for (const payload of [stagingX, stagingO]) {
      const response = await route(statsRequest(previewEventsPath, payload));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(productionOrigin);
      expect(response.headers.has("Access-Control-Allow-Credentials")).toBe(false);
      expect(await response.json()).toEqual({ ok: true });
    }
    const replay = await route(statsRequest(previewEventsPath, stagingO));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, duplicate: true });
    const stagingAfter = await getStats(previewStatsPath);
    expect(stagingAfter.summary).toMatchObject({ events: 2, attempts: 6, greatSuccesses: 1 });
    expect(Object.keys(stagingAfter).sort()).toEqual(Object.keys(productionBefore).sort());
    expect(await getStats("/api/stats")).toEqual(productionBefore);

    expect((await harness.database.prepare("SELECT id FROM event_ids").all()).results).toEqual([{ id: productionX.eventId }]);
    expect((await stagingDb.prepare("SELECT id FROM event_ids ORDER BY id").all()).results)
      .toEqual([{ id: stagingO.eventId }, { id: stagingX.eventId }]);
    expect(harness.siteverifyForms).toHaveLength(4);
    expect(ASSETS.fetch).not.toHaveBeenCalled();
    expect(prior.fetch).not.toHaveBeenCalled();
    expect(PREVIEW_PUBLICATION.fetch).not.toHaveBeenCalled();
    expect(STATS.fetch.mock.calls.map(([request]) => new URL(request.url).pathname))
      .toEqual(["/api/events", "/api/stats", "/api/stats"]);
    expect(STATS_STAGING.fetch.mock.calls.map(([request]) => new URL(request.url).pathname))
      .toEqual(["/api/stats", "/api/events", "/api/events", "/api/events", "/api/stats"]);
    for (const [request] of STATS_STAGING.fetch.mock.calls) {
      for (const header of ["Cookie", "Authorization", "Proxy-Authorization"]) {
        expect(request.headers.has(header)).toBe(false);
      }
      expect(new URL(request.url).search).toBe("");
      if (request.method === "POST") expect(request.headers.get("Origin")).toBe(productionOrigin);
      expect(new URL(request.url).origin).toBe("https://stats-staging.internal");
      expect(request.redirect).toBe("manual");
    }
  });

  it("rejects invalid or unbound stats requests before dispatch and keeps the prior preview isolated", async () => {
    const STATS_STAGING = { fetch: vi.fn(async () => new Response("unexpected staging Stats")) };
    const ASSETS = { fetch: vi.fn(async () => new Response("unexpected asset")) };
    const PREVIEW_PUBLICATION = { fetch: vi.fn(async (_request: Request) => Response.json({ preview: "calendar" })) };
    // The historical signed-forecast worker is pinned outside this repository.
    // Its boundary must receive exactly its original bindings and pathname.
    const prior = { fetch: vi.fn(async (request: Request, bindings: unknown) => {
      expect(bindings).toEqual({ ASSETS, PREVIEW_PUBLICATION });
      if (new URL(request.url).pathname === previewCalendarPath) return PREVIEW_PUBLICATION.fetch(request);
      return Response.json({ error: "not_found" }, { status: 404 });
    }) };
    const preview = previewStatsGateway(prior);
    const unbound = { ASSETS, PREVIEW_PUBLICATION };
    const bound = { ...unbound, STATS_STAGING };
    const payload = kitResultEvent("preview-route-denied-0001");
    const detailed = {
      version: 4, kind: "confirmed_outcome", operation: "commit",
      reportId: "00000000-0000-4000-8000-000000000001", data: {},
      turnstileToken: payload.turnstileToken,
    };
    const calculation = {
      ...payload,
      event: {
        kind: "b_calculation", locale: "en", grade: "R", level: 0, kit: "blue", recommendedUses: 4,
        engineProfile: "service-fused-h14-v1", forecastStatus: "uncertain", solveMsBucket: "0_50",
      },
    };
    const rejected = [
      [statsRequest(previewStatsPath), unbound, 503],
      [statsRequest(previewEventsPath, payload), unbound, 503],
      [statsRequest(`/preview${B_OUTCOME_ENDPOINT}`, payload), bound, 404],
      [statsRequest(`${previewStatsPath}?source=production`), bound, 404],
      [statsRequest(previewEventsPath), bound, 405],
      [statsRequest(previewStatsPath, payload), bound, 405],
      [statsRequest(previewEventsPath, detailed), bound, 400],
      [statsRequest(previewEventsPath, calculation), bound, 400],
      [statsRequest(previewEventsPath, { ...payload, deliveryHealth: { queued: 1 } }), bound, 400],
      [statsRequest(previewEventsPath, {
        ...payload,
        event: { ...payload.event, start: { ...payload.event.start, analyticsId: "not-a-kit-field" } },
      }), bound, 400],
      [statsRequest(previewEventsPath, { ...payload, extra: "x".repeat(4096) }), bound, 413],
    ] as const;
    for (const [request, bindings, status] of rejected) {
      const response = await preview.fetch(request, bindings);
      expect(response.status, request.url).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    const badPreflight = new Request(`${productionOrigin}${previewEventsPath}`, {
      method: "OPTIONS",
      headers: {
        Origin: productionOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect((await preview.fetch(badPreflight, bound)).status).toBe(405);
    for (const origin of [null, "null", stagingOrigin, "https://untrusted.example"]) {
      const request = statsRequest(previewEventsPath, payload);
      if (origin === null) request.headers.delete("Origin");
      else request.headers.set("Origin", origin);
      expect((await preview.fetch(request, bound)).status).toBe(403);
    }
    expect(prior.fetch).not.toHaveBeenCalled();

    for (const endpoint of [OUTCOME_ANALYTICS_ENDPOINT, DECISION_ANALYTICS_ENDPOINT]) {
      const response = await preview.fetch(statsRequest(`/preview${endpoint}`, payload), bound);
      expect(response.status).toBe(404);
    }
    expect((await preview.fetch(statsRequest("/preview/api/outcome-summary"), bound)).status).toBe(404);
    expect((await preview.fetch(statsRequest("/api/stats"), bound)).status).toBe(404);
    expect((await preview.fetch(statsRequest("/api/events", payload), bound)).status).toBe(404);
    const calendar = await preview.fetch(statsRequest(previewCalendarPath), bound);
    expect(await calendar.json()).toEqual({ preview: "calendar" });
    expect(prior.fetch).toHaveBeenCalledTimes(6);
    expect(PREVIEW_PUBLICATION.fetch).toHaveBeenCalledTimes(1);
    expect(STATS_STAGING.fetch).not.toHaveBeenCalled();
    expect(ASSETS.fetch).not.toHaveBeenCalled();
    expect(harness.siteverifyForms).toHaveLength(0);
    expect(await harness.countRows("event_ids")).toBe(0);
  });

  it("allows Turnstile only in preview calculator shells, not in the forecast or other HTML", async () => {
    const ASSETS = { fetch: vi.fn(async () => new Response("unexpected asset")) };
    const PREVIEW_PUBLICATION = { fetch: vi.fn(async () => new Response("unexpected publication")) };
    const STATS_STAGING = { fetch: vi.fn(async () => new Response("unexpected staging Stats")) };
    const pinnedPolicy = `default-src 'none'; connect-src ${productionOrigin}/preview/; script-src ${productionOrigin}/preview/ 'sha256-aBc='`;
    const prior = { fetch: vi.fn(async (request: Request) => new Response("pinned body", {
      headers: {
        "Content-Type": new URL(request.url).pathname === previewCalendarPath ? "application/json" : "text/html",
        "Content-Security-Policy": pinnedPolicy,
      },
    })) };
    const preview = previewStatsGateway(prior);
    const bindings = { ASSETS, PREVIEW_PUBLICATION, STATS_STAGING };
    for (const path of ["/preview/", "/preview/en/", "/preview/ja/", "/preview/ja/index.html"]) {
      const response = await preview.fetch(statsRequest(path), bindings);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pinned body");
      const csp = response.headers.get("Content-Security-Policy");
      expect(csp).toContain(`connect-src ${productionOrigin}/preview/;`);
      expect(csp).toContain(`script-src https://challenges.cloudflare.com ${productionOrigin}/preview/ 'sha256-aBc='`);
      expect(csp).toContain("frame-src https://challenges.cloudflare.com");
    }
    for (const path of [previewCalendarPath, "/preview/privacy/", "/en/"]) {
      const response = await preview.fetch(statsRequest(path), bindings);
      expect(response.headers.get("Content-Security-Policy")).toBe(pinnedPolicy);
    }
    expect(STATS_STAGING.fetch).not.toHaveBeenCalled();
  });
});
