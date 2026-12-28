import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D1_DATABASE_IDS } from "../../shared/d1QuotaEvidence.ts";
import schema from "../schema.sql?raw";
import { runUsageGuard } from "./worker";

const NOW = Date.parse("2026-12-22T05:03:39.000Z");
const BASE = NOW - 6 * 60 * 60_000;
const ids = Object.values(D1_DATABASE_IDS);
const guard = { ...env, DISCORD_BOT_TOKEN: "" };

function required<T>(item: T | undefined): T {
  if (item === undefined) throw new Error("missing_test_fixture");
  return item;
}

function usage(writes: number, reads = 200) {
  return {
    d1AnalyticsAdaptiveGroups: [
      {
        dimensions: { databaseId: ids[0], date: "2026-12-20" },
        sum: { rowsWritten: writes, rowsRead: reads },
      },
    ],
    d1StorageAdaptiveGroups: [
      { dimensions: { databaseId: ids[0] }, max: { databaseSizeBytes: 10 } },
    ],
    workersInvocationsAdaptive: [
      {
        dimensions: { date: "2026-12-20", scriptName: "SENTINEL_worker", status: "success" },
        sum: { requests: 10, errors: 0, cpuTimeUs: 5_000 },
        quantiles: { cpuTimeP95: 100, cpuTimeP99: 500 },
      },
    ],
    workerRuntime: [],
  };
}

type Sample = ReturnType<typeof usage>;
const samples: ((Omit<Sample, "workerRuntime"> & {
  workerRuntime: Sample["workersInvocationsAdaptive"];
}) | number)[] = [];
const workerReads: Record<string, unknown>[] = [];
const bodies: string[] = [];
const warnings: string[] = [];
let calls = { plan: 0, catalog: 0 };
let clock = BASE;

beforeEach(async () => {
  await reset();
  for (const sql of schema.split(";").filter((part) => part.trim())) {
    await env.GUARD_DB.prepare(sql).run();
  }
  warnings.length = 0;
  vi.spyOn(console, "warn").mockImplementation((message) => {
    warnings.push(String(message));
  });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.endsWith("/subscriptions")) {
      calls.plan++;
      return Response.json({
        success: true,
        result: [
          {
            id: "test-sub",
            state: "Paid",
            frequency: "monthly",
            current_period_start:
              clock < Date.parse("2027-01-02T00:00:00Z")
                ? "2026-12-02T00:00:00.000Z"
                : "2027-01-02T00:00:00.000Z",
            current_period_end:
              clock < Date.parse("2027-01-02T00:00:00Z")
                ? "2027-01-02T00:00:00.000Z"
                : "2027-02-02T00:00:00.000Z",
            rate_plan: { id: "workers_paid" },
          },
        ],
      });
    }
    if (url.includes("/d1/database")) {
      calls.catalog++;
      const result = ids.map((uuid, i) => ({ uuid, name: `SENTINEL_db_${i}` }));
      return Response.json({
        success: true,
        result,
        result_info: { page: 1, per_page: 100, count: ids.length, total_count: ids.length },
      });
    }
    if (!url.endsWith("/graphql")) throw new Error("unexpected_request");
    bodies.push(String(init?.body));
    if (String(init?.body).includes("scriptName_in") || String(init?.body).includes("activity:workers")) {
      return Response.json({ data: { viewer: { accounts: [required(workerReads.shift())] } } });
    }
    const account = samples.shift();
    if (typeof account === "number") return new Response(null, { status: account });
    if (!account) throw new Error("unexpected_extra_graphql_request");
    // Make the original baseline too old if the retry reselects it.
    clock += 2_000;
    const result = String(init?.body).includes("PaidD1Rows")
      ? { d1AnalyticsAdaptiveGroups: account.d1AnalyticsAdaptiveGroups }
      : account;
    return Response.json({ data: { viewer: { accounts: [result] } } });
  });
  clock = BASE;
  samples.length = workerReads.length = 0;
  samples.push(usage(100));
  await runUsageGuard(guard, BASE);
  calls = { plan: 0, catalog: 0 };
  bodies.length = 0;
  clock = NOW;
});
afterEach(() => vi.restoreAllMocks());

async function state() {
  return env.GUARD_DB.prepare(
    "SELECT observed_at, normal_streak, action, evidence_hash, json_extract(evidence_json,'$.usage.d1RowsWritten') AS writes FROM usage_guard_state",
  ).first();
}

function expectSameD1Range() {
  const { accountTag, startDate, endDate } = JSON.parse(required(bodies[0])).variables;
  const retry = JSON.parse(required(bodies[1]));
  expect(retry.variables).toEqual({ accountTag, startDate, endDate });
  expect(retry.query).toContain("rowsRead rowsWritten");
  expect(retry.query).not.toContain("workersInvocationsAdaptive");
}

async function expectUnchanged(code: string) {
  const previous = await state();
  await expect(runUsageGuard(guard, NOW)).rejects.toThrow(code);
  expect(await state()).toEqual(previous);
  expect(
    await env.GUARD_DB.prepare("SELECT count(*) AS n FROM usage_guard_snapshots").first("n"),
  ).toBe(1);
  const runs = await env.GUARD_DB.prepare(
    "SELECT status, error_code FROM usage_guard_runs WHERE scheduled_at=?",
  )
    .bind(new Date(NOW).toISOString())
    .all();
  expect(runs.results).toEqual([{ status: "failure", error_code: code }]);
  expect(bodies).toHaveLength(2);
  expectSameD1Range();
  expect(calls).toEqual({ plan: 1, catalog: 1 });
}

describe("usage guard counter regression", () => {
  it("persists independent Worker coverage without a D1 interval and starts fresh on rollover", async () => {
    const row = (n: number) => ({
      dimensions: {
        date: "2026-12-22", scriptName: "collection-kit-usage-guard", status: "success",
      },
      sum: { requests: n, errors: 0, cpuTimeUs: n * 1000 },
      quantiles: { cpuTimeP95: 1000, cpuTimeP99: 1000 },
      avg: { sampleInterval: 1 },
    });
    const initial = usage(101);
    samples.push({
      ...initial, workerRuntime: [row(1)],
      workersInvocationsAdaptive: [...initial.workersInvocationsAdaptive, row(20)],
    });
    await runUsageGuard(guard, NOW);
    let parent = (await state())?.["evidence_hash"];
    const origin = new Date(NOW).toISOString();
    const latest = async () => JSON.parse(required(await env.GUARD_DB.prepare(
      "SELECT snapshot_json FROM usage_guard_snapshots ORDER BY captured_at DESC LIMIT 1",
    ).first<string>("snapshot_json") ?? undefined));
    workerReads.push({ w0: [], w1: [], w2: [], w3: [], w4: [] });
    for (const tick of [1, 2]) {
      clock = NOW + 15 * 60_000 * tick;
      samples.push({
        ...usage(101 + tick), workerRuntime: [row(1)], workersInvocationsAdaptive: [row(20 + 2 * tick)],
      });
      workerReads.push({
        activity: [row(2 * tick)], prefix: [row(tick)], tail: [row(tick)],
        ...(tick === 1 ? { edge: [row(1)] } : {}),
      });
      await runUsageGuard(guard, clock);
      const accepted = await latest();
      expect(accepted.d1Interval).toBeUndefined();
      expect(accepted.workerParent).toBe(parent);
      expect(accepted.workerWindow).toMatchObject({ origin, base: { edge: { workerRequests: 1 } } });
      expect(accepted.workers).toHaveLength(2);
      expect(accepted.workers).toEqual(expect.arrayContaining([
        expect.objectContaining({ scriptName: "SENTINEL_worker", requestsObserved: 10 }),
        expect.objectContaining({ scriptName: "collection-kit-usage-guard", requestsObserved: 20 + 2 * tick }),
      ]));
      parent = (await state())?.["evidence_hash"];
    }
    expect(bodies.filter(x => x.includes("scriptName_in"))).toHaveLength(1);
    expect(bodies.filter(x => x.includes("activity:workers"))).toHaveLength(2);
    expect(bodies.some(x => x.includes("before:"))).toBe(false);
    expect(workerReads).toHaveLength(0);
    clock = Date.parse("2027-01-02T02:03:39Z");
    const next = usage(1);
    for (const group of [...next.d1AnalyticsAdaptiveGroups, ...next.workersInvocationsAdaptive])
      group.dimensions.date = "2027-01-02";
    samples.push(next);
    await runUsageGuard(guard, clock);
    const renewed = await latest();
    expect(renewed.workerParent).toBeUndefined();
    expect(renewed.workerWindow).toBeUndefined();
    expect(renewed.workers).toHaveLength(1);
  });

  it("does not recheck a non-decreasing sample", async () => {
    samples.push(usage(100));
    await runUsageGuard(guard, NOW);
    expect(bodies).toHaveLength(1);
    expect(warnings).toHaveLength(0);
  });

  it("rechecks the same D1 range once and admits the complete second series", async () => {
    samples.push(usage(85), usage(104));
    await runUsageGuard(guard, NOW);
    await runUsageGuard(guard, NOW);
    expect(bodies).toHaveLength(2);
    expectSameD1Range();
    expect(calls).toEqual({ plan: 1, catalog: 1 });
    expect(await state()).toMatchObject({
      observed_at: new Date(NOW).toISOString(),
      writes: 104,
      normal_streak: 2,
      action: "normal",
    });
    expect(
      await env.GUARD_DB.prepare("SELECT count(*) AS n FROM usage_guard_snapshots").first("n"),
    ).toBe(2);
    expect(JSON.parse(String(warnings[0]))).toEqual({
      event: "usage_guard_counter_regression",
      field: "d1RowsWritten",
      before: 100,
      observed: 85,
      attempt: 1,
    });
    expect(JSON.stringify(warnings)).not.toContain("SENTINEL");
  });

  it("does not refresh old evidence if both samples are below the original six-hour baseline", async () => {
    samples.push(usage(81), usage(99));
    await expectUnchanged("cloudflare_paid_counter_regression");
    expect(warnings).toHaveLength(2);
  });

  it("does not release a stale guard if both samples are below the last accepted reading", async () => {
    clock = NOW - 2 * 60 * 60_000;
    samples.push(usage(200));
    await runUsageGuard(guard, clock);
    const prior = await state();
    expect(prior).toMatchObject({ writes: 200 });
    clock = NOW;
    samples.push(usage(85), usage(105));
    await expect(runUsageGuard(guard, NOW)).rejects.toThrow("cloudflare_paid_counter_regression");
    expect(await state()).toEqual(prior);
  });

  it("cannot silently drop the same positive database from both recovery attempts", async () => {
    const incomplete = usage(200);
    required(incomplete.d1AnalyticsAdaptiveGroups[0]).dimensions.databaseId = ids[1];
    const prior = await state();
    samples.push(incomplete, incomplete);
    await expect(runUsageGuard(guard, NOW)).rejects.toThrow("cloudflare_paid_retry_groups_missing");
    expect(await state()).toEqual(prior);
    expect(bodies).toHaveLength(2);
  });

  it("cannot reset an expired six-hour baseline using two smaller samples", async () => {
    clock = NOW + 60_000;
    samples.push(usage(80), usage(90));
    await expectUnchanged("cloudflare_paid_counter_regression");
  });

  it("can recover after the rate window expires with verified totals", async () => {
    clock = NOW + 60_000;
    samples.push(usage(80), usage(102));
    await runUsageGuard(guard, NOW);
    expect(await state()).toMatchObject({ action: "normal", writes: 102 });
    expectSameD1Range();
  });

  it("rejects a retry losing a second counter, even when above the old baseline", async () => {
    samples.push(usage(81, 250), usage(110, 205));
    await expectUnchanged("cloudflare_paid_counter_regression");
    expect(warnings[1]).toContain("d1RowsRead");
  });

  it("rejects a missing D1 group even if other groups mask the loss in the total", async () => {
    const incomplete = usage(120);
    required(incomplete.d1AnalyticsAdaptiveGroups[0]).dimensions.databaseId = ids[1];
    samples.push(usage(85), incomplete);
    await expectUnchanged("cloudflare_paid_retry_groups_missing");
    expect(JSON.parse(String(warnings[1]))).toEqual({
      event: "usage_guard_incomplete_recheck",
      missingGroups: 1,
    });
  });

  it("does not multiply the transport retry budget if the recheck returns 503", async () => {
    samples.push(usage(70), 503);
    await expectUnchanged("cloudflare_paid_graphql_http_503");
  });

  it("keeps the other measurement intact on a D1-only retry", async () => {
    const first = usage(90);
    required(first.d1StorageAdaptiveGroups[0]).max.databaseSizeBytes = 1_500_000_000;
    samples.push(first, usage(103));
    await runUsageGuard(guard, NOW);
    expectSameD1Range();
    expect(await state()).toMatchObject({ writes: 103, action: "hard_stop" });
  });

  it("rechecks the full window when both D1 writes and storage drop", async () => {
    const first = usage(80);
    required(first.d1StorageAdaptiveGroups[0]).max.databaseSizeBytes = 0;
    samples.push(first, usage(105));
    await runUsageGuard(guard, NOW);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(await state()).toMatchObject({ writes: 105, action: "normal" });
  });

  it("starts fresh after a real billing-period rollover", async () => {
    clock = Date.parse("2027-01-02T00:00:01Z");
    samples.push(usage(1));
    await runUsageGuard(guard, clock);
    expect(bodies).toHaveLength(1);
    expect(await state()).toMatchObject({ writes: 1, action: "normal" });
  });

  it("uses the full fixed window when a worker counter regresses", async () => {
    const first = usage(105);
    required(first.workersInvocationsAdaptive[0]).sum.requests = 5;
    samples.push(first, usage(105));
    await runUsageGuard(guard, NOW);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(await state()).toMatchObject({ writes: 105, action: "normal" });
  });

  it.each(["d1RowsRead", "workerCpuMs", "d1StorageBytes"])(
    "rechecks %s once and preserves its field name in the diagnostic",
    async (field) => {
      const first = usage(100);
      if (field === "d1RowsRead") required(first.d1AnalyticsAdaptiveGroups[0]).sum.rowsRead = 150;
      if (field === "workerCpuMs")
        required(first.workersInvocationsAdaptive[0]).sum.cpuTimeUs = 2000;
      if (field === "d1StorageBytes")
        required(first.d1StorageAdaptiveGroups[0]).max.databaseSizeBytes = 5;
      samples.push(first, usage(120));
      await runUsageGuard(guard, NOW);
      expect(bodies).toHaveLength(2);
      expect(JSON.parse(required(warnings[0])).field).toBe(field);
      if (field === "d1RowsRead") expectSameD1Range();
      else expect(bodies[1]).toBe(bodies[0]);
      expect(await state()).toMatchObject({ writes: 120, action: "normal" });
    },
  );

  it("preserves a real high-usage stop revealed by the recheck", async () => {
    samples.push(usage(80), usage(30_000_000));
    await runUsageGuard(guard, NOW);
    expect(await state()).toMatchObject({ writes: 30_000_000, action: "hard_stop" });
  });
});
