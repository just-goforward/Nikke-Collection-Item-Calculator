import { afterEach, beforeEach, expect, it, vi } from "vitest";
import migration from "../decision-analytics/0004_b_calculation_aggregates.proposed.sql?raw";
import capMigration from "../decision-analytics/0006_b_calculation_max_uses_15.sql?raw";
import profileMigration from "../decision-analytics/0007_b_calculation_b_guard_profile.sql?raw";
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

async function applyRebuild(sql: string) {
  const statements = sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((chunk) => chunk.replace(/^--.*$/gm, "").trim())
    .filter(Boolean);
  expect(statements).toHaveLength(4);
  await harness.database.batch(statements.map((statement) => harness.database.prepare(statement)));
}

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
    { recommendedUses: 11 }, { recommendedUses: 15 },
    { locale: "ko", grade: "R", level: 15, kit: null, recommendedUses: 0, forecastStatus: "healthy", solveMsBucket: "unknown" }]) {
    expect(EventSubmissionSchema.safeParse(payload("b-valid-fields-001", fields)).success).toBe(true);
    const guard = payload("b-valid-fields-002", { ...fields, engineProfile: "service-b-guard-v1" });
    expect(EventSubmissionSchema.safeParse(guard).success).toBe(true);
  }
  for (const fields of [{ locale: "fr" }, { grade: "SSR" }, { level: -1 }, { level: 16 }, { level: 1.5 },
    { kit: "none" }, { kit: null }, { recommendedUses: 0 }, { recommendedUses: 1.5 }, { recommendedUses: 16 },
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

it("migrates legacy cap-10 table to cap-15 without losing rows and enforces 15/16 boundary in D1", async () => {
  await applyRebuild(capMigration.replace("recommended_uses BETWEEN 0 AND 15", "recommended_uses BETWEEN 0 AND 10"));

  expect((await harness.submit(payload("b-legacy-cap-10-a", { recommendedUses: 10 }))).status).toBe(200);
  expect((await harness.submit(payload("b-legacy-cap-10-b", { recommendedUses: 10 }))).status).toBe(200);
  expect((await harness.submit(payload("b-legacy-cap-00-a", { kit: null, recommendedUses: 0 }))).status).toBe(200);

  // Before running 0006, D1 still enforces CHECK <= 10 and rolls back the receipt cleanly.
  const preMigration = await harness.submit(payload("b-legacy-cap-11-pre", { recommendedUses: 11 }));
  expect(preMigration.status).toBe(503);
  expect(await harness.countRows("event_ids")).toBe(3);

  await applyRebuild(capMigration);

  const ddl = await harness.database
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .bind(table)
    .first<{ sql: string }>();
  expect(ddl?.sql).toContain("CHECK (recommended_uses BETWEEN 0 AND 15)");
  expect(ddl?.sql).toContain("STRICT, WITHOUT ROWID");

  // Natural batch cap 11..15 now commits and deduplicates while 16 is rejected at schema and DB.
  expect(await (await harness.submit(payload("b-migrated-cap-11-a", { recommendedUses: 11 }))).json()).toEqual({ ok: true });
  expect(await (await harness.submit(payload("b-migrated-cap-15-a", { recommendedUses: 15 }))).json()).toEqual({ ok: true });
  expect(await (await harness.submit(payload("b-migrated-cap-15-a", { recommendedUses: 15 }))).json()).toEqual({
    ok: true,
    duplicate: true,
  });
  expect((await harness.submit(payload("b-migrated-cap-16-a", { recommendedUses: 16 }))).status).toBe(400);

  const rows = await harness.database
    .prepare(`SELECT recommended_kit, recommended_uses, events FROM ${table} ORDER BY recommended_uses`)
    .all();
  expect(rows.results).toEqual([
    { recommended_kit: "none", recommended_uses: 0, events: 1 },
    { recommended_kit: "purple", recommended_uses: 10, events: 2 },
    { recommended_kit: "purple", recommended_uses: 11, events: 1 },
    { recommended_kit: "purple", recommended_uses: 15, events: 1 },
  ]);

  await expect(
    harness.database
      .prepare(
        `INSERT INTO ${table} (date_key, locale, grade, level, recommended_kit, recommended_uses,
          engine_profile, forecast_status, solve_ms_bucket, events, last_seen)
         VALUES ('2026-12-04', 'ko', 'SR', 1, 'purple', 16, 'service-fused-h14-v1', 'healthy', '0_50', 1, 1)`,
      )
      .run(),
  ).rejects.toThrow(/CHECK constraint failed/i);

  await expect(
    harness.database
      .prepare(
        `INSERT INTO ${table} (date_key, locale, grade, level, recommended_kit, recommended_uses,
          engine_profile, forecast_status, solve_ms_bucket, events, last_seen)
         VALUES ('2026-12-04', 'ko', 'SR', 15, 'purple', 1, 'service-fused-h14-v1', 'healthy', '0_50', 1, 1)`,
      )
      .run(),
  ).rejects.toThrow(/CHECK constraint failed/i);
});

it("preserves H14 rows across 0007 and counts retried B-Guard and H14 receipts in separate profiles", async () => {
  const schema = harness.database.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").bind(table);
  const bootstrap = await schema.first<string>("sql");
  await applyRebuild(capMigration);
  const rows = harness.database.prepare(`SELECT * FROM ${table} ORDER BY recommended_uses, engine_profile`);
  for (const seed of [
    payload("b-profile-seed-00", { kit: null, recommendedUses: 0 }),
    payload("b-profile-seed-15-a", { recommendedUses: 15 }),
    payload("b-profile-seed-15-b", { recommendedUses: 15 }),
  ]) {
    expect((await harness.submit(seed)).status).toBe(200);
  }
  const existing = (await rows.all()).results;
  expect(existing).toHaveLength(2);
  const guard = payload("b-profile-guard-15", { engineProfile: "service-b-guard-v1", recommendedUses: 15 });
  expect((await harness.submit(guard)).status).toBe(503);
  expect(await harness.countRows("event_ids")).toBe(3);

  await applyRebuild(profileMigration);
  const migrated = await schema.first<string>("sql");
  expect(migrated?.replace(`"${table}"`, table)).toBe(bootstrap);
  expect((await rows.all()).results).toEqual(existing);

  for (const submission of [guard, payload("b-profile-fused-15", { recommendedUses: 15 })]) {
    expect(await (await harness.submit(submission)).json()).toEqual({ ok: true });
    expect(await (await harness.submit(submission)).json()).toEqual({ ok: true, duplicate: true });
  }
  expect((await harness.submit(payload("b-profile-unknown", { engineProfile: "unregistered" }))).status).toBe(400);
  expect(await harness.countRows("event_ids")).toBe(5);
  expect((await rows.all()).results).toEqual([
    existing[0],
    { ...existing[1], engine_profile: "service-b-guard-v1", events: 1 },
    { ...existing[1], engine_profile: "service-fused-h14-v1", events: 3 },
  ]);
  await expect(
    harness.database.prepare(
      `INSERT INTO ${table} (date_key, locale, grade, level, recommended_kit, recommended_uses,
        engine_profile, forecast_status, solve_ms_bucket, events, last_seen)
       VALUES ('2026-12-04', 'ko', 'SR', 1, 'purple', 15, 'unregistered', 'healthy', '0_50', 1, 1)`,
    ).run(),
  ).rejects.toThrow(/CHECK constraint failed/i);
});
