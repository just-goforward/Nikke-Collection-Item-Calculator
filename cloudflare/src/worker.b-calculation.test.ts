import { afterEach, beforeEach, expect, it, vi } from "vitest";
import migration from "../decision-analytics/0004_b_calculation_aggregates.proposed.sql?raw";
import type { BCalculationEvent } from "../../shared/statsContract";
import { cleanupExpiredStatistics } from "./rate-limit";
import { EventSubmissionSchema } from "./schemas";
import { kitResultEvent, TEST_TURNSTILE_TOKEN } from "./worker.test-events";
import { WorkerTestHarness } from "./worker.test-harness";

const harness = new WorkerTestHarness();
const event: BCalculationEvent = {
  kind: "b_calculation", locale: "ja", grade: "SR", level: 1, kit: "purple", recommendedUses: 10,
  engineProfile: "service-fused-h14-v1", forecastStatus: "uncertain", solveMsBucket: "5000_plus",
};
const table = "b_calculation_aggregates_game_day";
const payload = (eventId: string, fields: object = {}) => ({
  version: 1, eventId, turnstileToken: TEST_TURNSTILE_TOKEN, event: { ...event, ...fields },
});

beforeEach(async () => {
  await harness.setup();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now); // One game day even at its reset boundary.
});
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.teardown();
});

it("accepts only bounded completed-B fields, with no fabricated legacy metrics or raw dimensions", () => {
  for (const fields of [{}, { locale: "en", level: 0, kit: "yellow", recommendedUses: 1 },
    { locale: "ko", grade: "R", level: 15, kit: null, recommendedUses: 0, forecastStatus: "healthy", solveMsBucket: "unknown" }]) {
    expect(EventSubmissionSchema.safeParse(payload("b-valid-fields-001", fields)).success).toBe(true);
  }
  for (const fields of [{ locale: "fr" }, { grade: "SSR" }, { level: -1 }, { level: 16 }, { level: 1.5 },
    { kit: "none" }, { kit: null }, { recommendedUses: 0 }, { recommendedUses: 1.5 }, { recommendedUses: 11 },
    { level: 15 }, { engineProfile: "unregistered" }, { forecastStatus: "raw" }, { solveMsBucket: 5000 },
    { stockBefore: {} }, { forecastId: "arbitrary" }, { legacySupplyCostBucket: "0" }]) {
    expect(EventSubmissionSchema.safeParse(payload("b-invalid-fields-01", fields)).success).toBe(false);
  }
});

it("commits a B receipt and one aggregate atomically, independently of kit results and legacy diagnostics", async () => {
  const first = payload("b-calculation-count-1");
  expect((await harness.submit(kitResultEvent("kit-before-b-count-1"))).status).toBe(200);
  const schema = harness.database.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").bind(table);
  const bootstrap = await schema.first();
  await harness.database.prepare(`DROP TABLE ${table}`).run();
  const failed = await harness.submit(first);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "storage_unavailable", retryable: true });
  expect(await harness.countRows("event_ids")).toBe(1);

  await harness.database.prepare(migration).run();
  expect(await schema.first()).toEqual(bootstrap);
  expect(await (await harness.submit(first)).json()).toEqual({ ok: true });
  await harness.database.prepare(migration).run();
  expect(await (await harness.submit(first)).json()).toEqual({ ok: true, duplicate: true });
  expect((await harness.submit(payload("b-calculation-count-2"))).status).toBe(200);
  const noKit = payload("b-calculation-count-3", { kit: null, recommendedUses: 0 });
  expect((await harness.submit(noKit)).status).toBe(200);
  expect(await harness.countRows("event_ids")).toBe(4);
  const counts = await harness.database.prepare(`SELECT locale, engine_profile, forecast_status, solve_ms_bucket,
    recommended_kit, recommended_uses, events FROM ${table} ORDER BY recommended_kit`).all();
  const common = { locale: "ja", engine_profile: event.engineProfile, forecast_status: "uncertain", solve_ms_bucket: "5000_plus" };
  expect(counts.results).toEqual([
    { ...common, recommended_kit: "none", recommended_uses: 0, events: 1 },
    { ...common, recommended_kit: "purple", recommended_uses: 10, events: 2 },
  ]);
  const publicStats = await harness.fetchStats();
  expect(publicStats.status).toBe(200);
  expect(await publicStats.json()).toMatchObject({
    summary: { events: 1, attempts: 1, greatSuccesses: 0, mostUsedKit: "blue" },
  });
  for (const legacy of ["solver_diagnostic_aggregates_game_day", "solver_runtime_aggregates_game_day",
    "solver_cache_aggregates_game_day", "forecast_profile_aggregates_game_day", "calculation_locale_aggregates_game_day"]) {
    expect(await harness.countRows(legacy)).toBe(0);
  }
  await cleanupExpiredStatistics({ DB: harness.database }, Math.floor(Date.now() / 1000) + 15 * 86400);
  expect(await harness.countRows("event_ids")).toBe(0);
  expect(await harness.countRows(table)).toBe(2);
});

it("rejects wrong Turnstile actions before storage, and records only bounded authenticated validation failures", async () => {
  const invalid = payload("b-invalid-rejection-01", { appRevision: "f".repeat(40), recommendedUses: 0 });
  harness.mockSiteverify({ body: { success: true, action: "kit_result" } });
  for (const submission of [invalid, payload("b-wrong-action-001")]) {
    const response = await harness.submit(submission);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "turnstile_action_mismatch" });
  }
  expect(await harness.countRows("stats_rejection_event_ids")).toBe(0);
  harness.mockSiteverify();
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await harness.submit(invalid)).status).toBe(400);
  }
  const rejected = await harness.database.prepare(`SELECT event_kind, app_revision, rejection_code, events
    FROM stats_submission_rejection_aggregates_game_day`).all();
  expect(rejected.results).toEqual([{ event_kind: "b_calculation", app_revision: "unknown", rejection_code: "invalid_payload", events: 1 }]);
  await harness.setGuardAction("disable_statistics_writes");
  expect((await harness.submit(payload("b-quota-disabled-01"))).status).toBe(503);
  expect(await harness.countRows("event_ids")).toBe(0);
  expect(await harness.countRows(table)).toBe(0);
});

it("enforces the native event limiter before Turnstile and D1", async () => {
  harness.env.EVENT_RATE_LIMITER = { limit: async () => ({ success: false }) };
  try {
    const response = await harness.submit(payload("b-calculation-limited-1"));
    expect(response.status).toBe(429);
    expect(harness.siteverifyForms).toHaveLength(0);
    expect(await harness.countRows("event_ids")).toBe(0);
    expect(await harness.countRows(table)).toBe(0);
  } finally {
    delete harness.env.EVENT_RATE_LIMITER;
  }
});

it("reuses Guard state briefly, then denies both submission paths without calling Turnstile", async () => {
  const now = Date.now();
  expect((await harness.submit(payload("b-cache-first-event"))).status).toBe(200);
  await harness.setGuardAction("disable_statistics_writes", { invalidateCache: false });
  expect((await harness.submit(payload("b-cache-second-event"))).status).toBe(200);
  vi.mocked(Date.now).mockReturnValue(now + 60_000);
  harness.mockSiteverify();
  for (const submission of [payload("b-cache-third-event"), payload("b-cache-invalid-event", { recommendedUses: 0 })]) {
    const response = await harness.submit(submission);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "telemetry_budget_disabled", retryable: false });
  }
  expect(harness.siteverifyForms).toHaveLength(0);
  expect(await harness.countRows("event_ids")).toBe(2);
});
