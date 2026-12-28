import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudflarePaidUsageSnapshot as Snapshot } from "../../shared/cloudflarePaidUsage.ts";
import { sha256Hex } from "../../shared/usageGuard.ts";
import schema from "../schema.sql?raw";
import { type D1Observation, observeD1 } from "./d1Observation";

const db = env.GUARD_DB;
const P = "2026-12-02T00:00:00.000Z";
const E = "2027-01-02T00:00:00.000Z";
const T = "2026-12-04T14:18:39.501Z";
const B = "2026-12-04T09:18:39.301Z";
const L = "2026-12-04T14:03:39.200Z";
const day = T.slice(0, 10);
const id = "SENTINEL_db";
function snapshot(capturedAt: string, n: number) {
  return {
    version: 2,
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    capturedAt,
    source: "cloudflare-paid-account-analytics-v2",
    plan: {
      periodStart: P,
      periodEnd: E,
      subscriptionId: "SENTINEL_sub",
      ratePlanId: "rate",
      verified: true,
    },
    daily: [{ date: day, d1RowsRead: n, d1RowsWritten: n }],
    databases: [
      { databaseId: id, rowsReadObserved: n, rowsWrittenObserved: n, storageBytesObserved: 5 },
    ],
    workers: [{ requestsObserved: 1, cpuMsObserved: 1 }],
  } as Snapshot;
}
const group = (n: number) => ({
  dimensions: { databaseId: id, date: day },
  sum: { rowsRead: n, rowsWritten: n },
  avg: { sampleInterval: 1 },
});
const response = () =>
  Response.json({
    data: {
      viewer: {
        accounts: [
          {
            part0: [group(100)],
            part1: [group(50)],
            part2: [group(30)],
            recent: [group(80)],
          },
        ],
      },
    },
  });
const original = { rows: [group(80)], ms: 200, declaredBytes: 123 };
const make = (): D1Observation => ({
  anchor: { initial: snapshot(T, 80), baseline: snapshot(B, 100), floor: null },
  rowsOnly: true,
  outcome: "regression",
  scheduledAt: Date.parse(T),
  source: { first: original, second: original, catalog: new Map([[id, "SENTINEL_name"]]) },
});
const logs: string[] = [];
const requests: string[] = [];
let responder: () => Response | Promise<Response>;
async function state() {
  return Promise.all(
    ["usage_guard_state", "usage_guard_runs", "usage_guard_snapshots"].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).raw(),
    ),
  );
}

beforeEach(async () => {
  await reset();
  for (const q of schema.split(";").filter((part) => part.trim())) await db.prepare(q).run();
  for (const item of [snapshot(B, 100), snapshot(L, 150)]) {
    const at = item.capturedAt;
    const json = JSON.stringify(item);
    const hash = await sha256Hex(json);
    await db
      .prepare("INSERT INTO usage_guard_snapshots VALUES (?,?,?,?,?,?,?)")
      .bind(at, at, P, E, json, hash, at)
      .run();
    await db
      .prepare(`INSERT INTO usage_guard_runs
      (run_id,scheduled_at,started_at,finished_at,status,effective_action,deployment_sha)
      VALUES (?,?,?,?,'completed','normal','mock')`)
      .bind(at, at, at, at)
      .run();
  }
  await db
    .prepare(`INSERT INTO usage_guard_state
    (singleton_id,action,observed_at,period_start,period_end,evidence_json,evidence_hash,
      current_percent,projected_percent,governing_metric,updated_at)
    VALUES (1,'normal',?,?,?,'{}',?,0,0,'workerCpuMs',?)`)
    .bind(L, P, E, "a".repeat(64), L)
    .run();
  logs.length = 0;
  requests.length = 0;
  responder = response;
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(T));
  vi.spyOn(console, "info").mockImplementation((s) => {
    logs.push(String(s));
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    requests.push(String(init?.body));
    return responder();
  });
});
afterEach(() => vi.restoreAllMocks());

describe("observation never changes the guard", () => {
  it("uses one bounded read after two reductions with the same B and L", async () => {
    const old = await state();
    await observeD1(env, make());
    expect(await state()).toEqual(old);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain("UsageGuardD1Shadow");
    expect(requests[0]).not.toMatch(/workerRuntime|SENTINEL|subscription/);
    expect(JSON.parse(logs[0] ?? "{}")).toMatchObject({
      status: "match",
      kind: "regression",
      latestAt: L,
      baselineAt: B,
      observedAt: T,
      first: { written: 80 },
      second: { written: 80 },
      split: { written: 180 },
    });
    expect(logs.join("")).not.toMatch(
      /SENTINEL|analytics-token|databaseId|accountId|snapshot_json/,
    );
  });
  it.each([
    ["pending", "UPDATE usage_guard_state SET release_pending=1"],
    ["held", "UPDATE usage_guard_state SET action='warning'"],
    ["bad hash", "UPDATE usage_guard_snapshots SET snapshot_hash=lower(hex(zeroblob(32)))"],
    ["rejected B", `UPDATE usage_guard_runs SET status='failure' WHERE started_at='${B}'`],
    ["rejected L", `UPDATE usage_guard_runs SET status='failure' WHERE started_at='${L}'`],
    ["time", "UPDATE usage_guard_state SET observed_at='other'"],
  ])("skips %s without a GraphQL call", async (_, sql) => {
    await db.prepare(sql).run();
    const old = await state();
    await observeD1(env, make());
    expect(requests).toHaveLength(0);
    expect(JSON.parse(logs[0] ?? "{}")).toMatchObject({ status: "skipped" });
    expect(await state()).toEqual(old);
  });
  it("does not compare after transport retries, partial results or recovery of the second reading", async () => {
    const a = make();
    for (const extra of [
      { transportRetried: true },
      { partial: true },
      { second: { ...original, rows: [group(110)] } },
    ])
      await observeD1(env, { ...a, source: { ...a.source, ...extra } });
    await observeD1(env, { ...a, rowsOnly: false });
    await observeD1(env, {
      ...a,
      anchor: { baseline: null, floor: null, initial: snapshot(T, 80) },
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(T) + 16_001);
    await observeD1(env, a);
    expect(requests).toHaveLength(0);
    expect(logs.map((l) => JSON.parse(l).reason)).toEqual([
      "transport",
      "transport",
      "recovered",
      "retry",
      "baseline",
      "budget",
    ]);
  });
  it("ignores superseded data even after a valid response", async () => {
    responder = async () => {
      await db.prepare("UPDATE usage_guard_state SET observed_at=?").bind(T).run();
      return response();
    };
    await observeD1(env, make());
    expect(JSON.parse(logs[0] ?? "{}")).toMatchObject({
      status: "unavailable",
      reason: "superseded",
    });
    expect(
      (await db.prepare("SELECT observed_at FROM usage_guard_state").first())?.["observed_at"],
    ).toBe(T);
  });
  it("does not retry 429 or expose remote errors", async () => {
    for (const reply of [
      () => new Response("SENTINEL", { status: 429 }),
      () => Response.json({ errors: [{ message: "SENTINEL" }] }),
      () => new Response("x".repeat(192 * 1024 + 1)),
      () => {
        throw new Error("SENTINEL");
      },
    ]) {
      responder = reply;
      await observeD1(env, make());
    }
    expect(requests).toHaveLength(4);
    expect(logs.map((l) => JSON.parse(l).reason)).toEqual(["http", "graphql", "size", "response"]);
    expect(logs.join("")).not.toMatch(/SENTINEL/);
  });
});
