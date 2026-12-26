import { reset } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../schema.sql?raw";
import { usageGuardFixtures } from "./guard.test-fixtures";
import { readHeartbeatStatus } from "./heartbeat";

const NOW = Date.parse("2026-09-01T02:00:00.000Z");
const { observation, reserveTestRun, recordSample } = usageGuardFixtures(env, NOW);
const db = env.GUARD_DB;

beforeEach(async () => {
  await reset();
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected_fetch"));
  for (const sql of schema.split(";").filter((part) => part.trim())) await db.prepare(sql).run();
});

afterEach(() => vi.restoreAllMocks());

async function save(id: string, kind: "normal" | "warning" | "hard_stop", offset = 0) {
  await reserveTestRun(id);
  await recordSample(id, observation(kind, NOW + offset));
}

describe("private collector guard diagnostics", () => {
  it("only returns the accepted observation and bounded status fields", async () => {
    expect(await readHeartbeatStatus(db, NOW)).toBeNull();
    await save("one", "warning");
    expect(await readHeartbeatStatus(db, NOW + 1_799_999)).toEqual({
      version: 1,
      observedAt: new Date(NOW).toISOString(),
      ageSeconds: 1799,
      pulseStale: false,
      applied: "warning",
      measured: "warning",
      latest: "completed",
      sampledMeasurementDeferred: false,
      releasePending: false,
    });
    expect((await readHeartbeatStatus(db, NOW + 1_800_000))?.ageSeconds).toBe(1800);
  });

  it("matches the collector second boundary without advancing the guard cutoffs", async () => {
    const capture = NOW + 750;
    await save("milliseconds", "normal", 750);
    for (const [offset, ageSeconds, pulseStale] of [
      [1_799_249, 1799, false],
      [1_799_250, 1799, true],
      [1_800_000, 1800, true],
      [2_699_999, 2699, true],
      [2_700_000, 2700, true],
      [7_199_999, 7199, true],
      [7_200_000, 7200, true],
    ] as const) {
      expect(await readHeartbeatStatus(db, capture + offset)).toMatchObject({
        ageSeconds,
        pulseStale,
      });
    }
  });

  it("distinguishes a stored warning from the new normal reading", async () => {
    await save("one", "warning");
    await save("two", "normal", 900_000);
    expect(await readHeartbeatStatus(db, NOW + 900_000)).toMatchObject({
      applied: "warning",
      measured: "normal",
      latest: "completed",
      releasePending: false,
    });
  });

  it("reports an intervening failed or running check without refreshing the old time", async () => {
    await save("one", "normal");
    await reserveTestRun("later");
    expect(await readHeartbeatStatus(db, NOW + 2_700_000)).toMatchObject({
      latest: "running",
      ageSeconds: 2700,
    });
    await db.prepare("UPDATE usage_guard_runs SET status='failure' WHERE run_id='later'").run();
    expect(await readHeartbeatStatus(db, NOW + 7_200_000)).toMatchObject({
      latest: "failure",
      ageSeconds: 7200,
      applied: "normal",
    });
  });

  it("does not accept a future observation, expired period or mismatched run", async () => {
    await save("one", "normal");
    expect(await readHeartbeatStatus(db, NOW - 1)).toBeNull();
    expect(await readHeartbeatStatus(db, Date.parse("2026-09-15T00:00:00Z"))).toEqual({
      version: 1,
      timeBlocked: true,
    });
    expect(await readHeartbeatStatus(db, NOW - 60_001)).toMatchObject({ timeBlocked: true });
    await db.prepare("UPDATE usage_guard_runs SET effective_action='warning'").run();
    expect(await readHeartbeatStatus(db, NOW)).toBeNull();
  });

  it("does not use unauthenticated evidence to silence an alert", async () => {
    await save("one", "normal");
    await db.prepare("UPDATE usage_guard_state SET evidence_json='{}'").run();
    await expect(readHeartbeatStatus(db, NOW)).rejects.toThrow();
  });

  it("leaves diagnosis off the public HTTP interface", async () => {
    const response = await exports.default.fetch("https://guard.example.invalid/status");
    expect(response.status).toBe(404);
  });
});
