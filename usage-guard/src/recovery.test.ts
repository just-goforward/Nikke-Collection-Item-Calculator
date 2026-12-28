import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../schema.sql?raw";
import { usageGuardFixtures } from "./guard.test-fixtures";
import { readHeartbeatStatus } from "./heartbeat";
import { reserveRecovery, SAMPLED } from "./recovery";
import worker from "./worker";

const minute = 60_000;
const observed = Date.parse("2026-09-01T23:33:39.434Z");
const check = Date.parse("2026-09-02T00:13:12.000Z");
const iso = (at: number) => new Date(at).toISOString();
const db = env.GUARD_DB;
const { observation, reserveTestRun, recordSample } = usageGuardFixtures(env, observed);

beforeEach(async () => {
  await reset();
  for (const sql of schema.split(";").filter((part) => part.trim())) await db.prepare(sql).run();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(observed);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch"));
  await reserveTestRun("approved");
  await recordSample("approved", observation("normal", observed));
  for (const offset of [15, 30]) {
    const at = Math.floor(observed / 1000) * 1000 + offset * minute;
    await db.prepare(
      `INSERT INTO usage_guard_runs
       (run_id, scheduled_at, started_at, finished_at, status, error_code, deployment_sha)
       VALUES (?, ?, ?, ?, 'failure', ?, ?)`,
    ).bind(String(offset), iso(at), iso(at + 300), iso(at + 6000), SAMPLED, env.DEPLOY_SHA).run();
  }
  vi.setSystemTime(check);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const reserve = (id: string, t = check, lag = 300) => reserveRecovery(env, id, t, iso(t + lag));
const health = async () => {
  const req = new Request("https://guard.test/health") as Parameters<typeof worker.fetch>[0];
  const response = await worker.fetch(req, env);
  return response.json();
};
describe("conditional recovery slot", () => {
  it("claims one new run across midnight, regardless of sub-minute scheduler phase", async () => {
    const results = await Promise.all([reserve("a"), reserve("b")]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await reserve("a")).toBe(false);
    expect(await db.prepare("SELECT count(*) AS n FROM usage_guard_runs").first("n")).toBe(4);
    expect(await db.prepare("SELECT observed_at FROM usage_guard_state").first("observed_at")).toBe(iso(observed));
    expect(fetch).not.toHaveBeenCalled();
  });
  it("requires a fresh pair of ordinary readings after a sampled pre-cutoff recovery", async () => {
    // The first two failed ordinary readings were 15 and 30 minutes after
    // approval. A failed measurement at +40 is not an ordinary +30 reading.
    const failedTick = async (age: number) => {
      const at = Math.floor(observed / 1000) * 1000 + age * minute;
      await db.prepare(
        `INSERT INTO usage_guard_runs
         (run_id, scheduled_at, started_at, finished_at, status, error_code, deployment_sha)
         VALUES (?, ?, ?, ?, 'failure', ?, ?)`,
      ).bind(String(age), iso(at), iso(at + 300), iso(at + 6000), SAMPLED, env.DEPLOY_SHA).run();
    };
    expect(await reserve("early-recheck")).toBe(true);
    await db.prepare(
      `UPDATE usage_guard_runs SET status='failure', error_code=?, finished_at=?
       WHERE run_id='early-recheck'`,
    ).bind(SAMPLED, iso(check + 6_000)).run();
    await failedTick(45);
    vi.setSystemTime(check + 15 * minute + 300);
    expect(await reserve("no-pair", check + 15 * minute)).toBe(false);
    expect(await health()).toMatchObject({
      effectiveAction: "disable_forecast_production", telemetryOnlyDegraded: true,
      state: { observedAt: iso(observed) },
    });
    await failedTick(60);
    vi.setSystemTime(check + 30 * minute + 300);
    expect(await reserve("fresh-pair", check + 30 * minute)).toBe(true);
    expect(await db.prepare("SELECT observed_at FROM usage_guard_state").first("observed_at")).toBe(iso(observed));
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    "UPDATE usage_guard_runs SET error_code='usage_guard_interval_mismatch' WHERE run_id='15'",
    "UPDATE usage_guard_runs SET status='running' WHERE run_id='30'",
    "UPDATE usage_guard_runs SET status='completed' WHERE run_id='15'",
    "UPDATE usage_guard_runs SET finished_at=NULL WHERE run_id='30'",
    "UPDATE usage_guard_runs SET scheduled_at=(SELECT scheduled_at FROM usage_guard_runs WHERE run_id='15') WHERE run_id='30'",
    "UPDATE usage_guard_runs SET scheduled_at='2026-09-02T00:04:39.000Z' WHERE run_id='30'",
    "UPDATE usage_guard_state SET release_pending=1",
    "UPDATE usage_guard_state SET action='hard_stop'",
    "UPDATE usage_guard_state SET action='disable_forecast_production'",
    "UPDATE usage_guard_state SET period_end='2026-09-02T00:00:00.000Z'",
    "UPDATE usage_guard_state SET observed_at='2026-09-01T23:28:12.300Z'",
    "UPDATE usage_guard_state SET observed_at='2026-09-01T23:50:00.000Z'",
  ])("leaves the previous runs alone on %s", async (sql) => {
    await db.prepare(sql).run();
    expect(await reserve("skip")).toBe(false);
    expect(await db.prepare("SELECT count(*) AS n FROM usage_guard_runs").first("n")).toBe(3);
  });
  it("skips delayed, early and wrong-minute deliveries", async () => {
    expect(await reserve("late", check, minute)).toBe(false);
    expect(await reserve("early", check, -1)).toBe(false);
    expect(await reserve("different", check + minute)).toBe(false);
  });
  it("admits an earlier regular tick exactly on the older minute boundary", async () => {
    await db.prepare(`UPDATE usage_guard_runs
       SET started_at='2026-09-01T23:48:00.000Z',scheduled_at='2026-09-01T23:48:00.000Z'
       WHERE run_id='15'`).run();
    expect(await reserve("boundary")).toBe(true);
  });
  it("lets a newer run veto recovery even with an identical start time", async () => {
    await db.prepare(`INSERT INTO usage_guard_runs(run_id,scheduled_at,started_at,status,deployment_sha)
       SELECT 'later',scheduled_at,started_at,'running',deployment_sha
         FROM usage_guard_runs WHERE run_id='30'`).run();
    expect(await reserve("superseded")).toBe(false);
    expect(await health()).toMatchObject({
      latestRun: { status: "running" }, consecutiveFailures: 0, sampledMeasurementDeferred: false,
    });
    expect(await readHeartbeatStatus(db)).toMatchObject({ latest: "running", sampledMeasurementDeferred: false });
  });
});

describe("one measured recovery after the forecast cutoff", () => {
  const accepted = Date.parse("2026-12-25T00:48:39.391Z");
  const backup = Date.parse("2026-12-25T01:58:12.000Z");

  async function seed(at = accepted) {
    const fixtures = usageGuardFixtures(env, at);
    vi.setSystemTime(at);
    await fixtures.reserveTestRun("december");
    await fixtures.recordSample("december", fixtures.observation(
      "normal", at, "2026-12-15T00:00:00.000Z", "2027-01-15T00:00:00.000Z",
    ));
    await pair(backup);
    vi.setSystemTime(backup + 300);
  }

  async function pair(tick: number) {
    for (const offset of [25, 10]) {
      const at = tick - offset * minute + 27_000;
      await db.prepare(
        `INSERT INTO usage_guard_runs
           (run_id, scheduled_at, started_at, finished_at, status, error_code, deployment_sha)
         VALUES (?, ?, ?, ?, 'failure', ?, 'previous-deploy')`,
      ).bind(iso(at), iso(at), iso(at + 300), iso(at + 6000), SAMPLED).run();
    }
  }

  it("reserves once at 01:58 for the 01:33 and 01:48 failures without renewing state", async () => {
    await seed();
    const before = await db.prepare("SELECT * FROM usage_guard_state").first();
    expect(before).toMatchObject({ observed_at: iso(accepted), action: "normal" });
    expect(await Promise.all([reserve("retry", backup), reserve("duplicate", backup)]).then(
      results => results.filter(Boolean),
    )).toHaveLength(1);
    expect(await db.prepare("SELECT * FROM usage_guard_state").first()).toEqual(before);
    expect(await health()).toMatchObject({
      effectiveAction: "disable_forecast_production", sampledMeasurementDeferred: false,
    });
    const next = backup + 30 * minute;
    await db.prepare(`UPDATE usage_guard_runs SET status='failure', error_code=?, finished_at=started_at
      WHERE status='running'`).bind(SAMPLED).run();
    await pair(next);
    vi.setSystemTime(next + 300);
    expect(await reserve("again", next)).toBe(false);
  });

  it.each([
    [45 * minute, true],
    [120 * minute - 1, true],
    [120 * minute, false],
    [120 * minute + 1, false],
  ] as const)("checks actual start age %i ms", async (age, eligible) => {
    await seed(backup + 300 - age);
    expect(await reserve("boundary", backup)).toBe(eligible);
    expect(await health()).toMatchObject({
      effectiveAction: age >= 120 * minute ? "hard_stop" : "disable_forecast_production",
      sampledMeasurementDeferred: false,
    });
  });

  it.each([
    "UPDATE usage_guard_state SET action='warning'",
    "UPDATE usage_guard_state SET action='disable_staging'",
    "UPDATE usage_guard_state SET action='hard_stop'",
    "UPDATE usage_guard_state SET release_pending=1",
    "UPDATE usage_guard_state SET evidence_json='{'",
    "UPDATE usage_guard_state SET period_end='2026-12-25T01:58:12.300Z'",
    "UPDATE usage_guard_runs SET effective_action='normal' WHERE status='failure'",
    "UPDATE usage_guard_runs SET error_code='usage_guard_interval_http' WHERE status='failure'",
    "DELETE FROM usage_guard_runs WHERE scheduled_at='2026-12-25T01:33:39.000Z'",
    "UPDATE usage_guard_runs SET scheduled_at='2026-12-25T01:47:39.000Z' WHERE scheduled_at='2026-12-25T01:48:39.000Z'",
  ])("skips stale recovery on %s", async (sql) => {
    await seed();
    await db.prepare(sql).run();
    expect(await reserve("skip", backup)).toBe(false);
  });
});

describe("public and private sampling signals", () => {
  it("counts only the latest three failures when timestamps tie", async () => {
    for (let i = 0; i < 4; i++) {
      await db.prepare(`INSERT INTO usage_guard_runs
          (run_id,scheduled_at,started_at,finished_at,status,deployment_sha,error_code)
        SELECT ?,scheduled_at,started_at,finished_at,'failure',deployment_sha,?
          FROM usage_guard_runs WHERE run_id='30'`).bind(
        "tie-" + i, i === 3 ? "usage_guard_interval_http" : SAMPLED,
      ).run();
    }
    expect(await health()).toMatchObject({
      latestRun: { error_code: "usage_guard_interval_http" },
      consecutiveFailures: 3, sampledMeasurementDeferred: false,
    });
    expect(await readHeartbeatStatus(db)).toMatchObject({ latest: "failure", sampledMeasurementDeferred: false });
  });
  it("does not require a full history to return the last run", async () => {
    await db.prepare("DELETE FROM usage_guard_runs WHERE run_id!='30'").run();
    expect(await health()).toMatchObject({ latestRun: { status: "failure" }, consecutiveFailures: 1 });
    await db.prepare("DELETE FROM usage_guard_runs").run();
    expect(await health()).toMatchObject({ latestRun: null, ok: false, consecutiveFailures: 0 });
    expect(await readHeartbeatStatus(db)).toBeNull();
  });
  it("keeps the failure visible and independently escalates at the exact cutoff", async () => {
    expect(await health()).toMatchObject({ok:false, sampledMeasurementDeferred:true,
      telemetryWarning:true, consecutiveFailures:2, effectiveAction:"normal"});
    const cutoff = observed + 45 * minute;
    for (const at of [cutoff-1, cutoff, observed+120*minute]) {
      vi.setSystemTime(at);
      expect(await health()).toMatchObject({ok:false, sampledMeasurementDeferred: at < cutoff});
      expect(await readHeartbeatStatus(db)).toMatchObject({sampledMeasurementDeferred: at < cutoff});
    }
  });
  it.each([
    "UPDATE usage_guard_runs SET status='running' WHERE run_id='30'",
    "UPDATE usage_guard_runs SET error_code='usage_guard_interval_graphql' WHERE run_id='30'",
    "UPDATE usage_guard_runs SET finished_at=NULL WHERE run_id='30'",
    "UPDATE usage_guard_runs SET finished_at='2026-09-02T00:14:00.000Z' WHERE run_id='30'",
    "UPDATE usage_guard_state SET evidence_json='{}'",
    "UPDATE usage_guard_state SET release_pending=1",
    "UPDATE usage_guard_state SET action='warning'",
  ])("does not defer alerts for %s", async (sql) => {
    await db.prepare(sql).run();
    expect(await health()).toMatchObject({ok:false, sampledMeasurementDeferred:false});
  });
  it("retains an alert when a regular measurement is missing", async () => {
    await db.prepare("DELETE FROM usage_guard_runs WHERE run_id='30'").run();
    expect(await health()).toMatchObject({ok:false, sampledMeasurementDeferred:false});
  });
});
