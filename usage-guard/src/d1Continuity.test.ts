import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { D1_DATABASE_IDS } from "../../shared/d1QuotaEvidence.ts";
import schema from "../schema.sql?raw";
import { intervalFields, intervalWindow, verifyIntervals } from "./d1Continuity";
import { readHeartbeatStatus } from "./heartbeat";
import workerHandler, { runScheduledGuard, runUsageGuard } from "./worker";

const day = 86400000;
const ids = Object.values(D1_DATABASE_IDS);
const id = D1_DATABASE_IDS.usageGuard;
const retired = "01234567-89ab-40de-8000-ba9876543210";
const start = "2026-12-02T00:00:00.000Z";
const end = "2027-01-02T00:00:00.000Z";
const midnight = Date.parse("2026-12-23T00:00:00Z");
const anchor = midnight + 8 * 3600000 + 33 * 60000 + 39441;
const now = anchor + 18.25 * 3600000;
const stamp = (t: number) => new Date(t).toISOString();
const date = (t: number) => stamp(t).slice(0, 10);
const guard = { ...env, DISCORD_BOT_TOKEN: "" };
const ticks = (t: number) => Math.floor((t - midnight) / 60000);
const row = (at: number, n: number, w = n, databaseId: string = id) => ({
  dimensions: { date: date(at), databaseId },
  sum: { rowsRead: n, rowsWritten: w },
  avg: { sampleInterval: 1 },
});
const catalog = new Map([[id, "local"]]);
const window = intervalWindow(stamp(anchor), stamp(now), start, end);
const wrapped = (account: unknown) => ({ data: { viewer: { accounts: [account] } } });
function range(a: number, b: number) {
  const rows = [];
  for (let cursor = a; cursor < b; ) {
    const next = Math.min((Math.floor(cursor / day) + 1) * day, b);
    rows.push(row(cursor, ticks(next) - ticks(cursor)));
    cursor = next;
  }
  return rows;
}
function parts() {
  const rows = (key: "before" | "middle" | "recent" | "suffix" | "whole") => range(...window[key]);
  return {
    before: rows("before"),
    middle: rows("middle"),
    recent: rows("recent"),
    suffix: rows("suffix"),
    whole: rows("whole"),
  };
}
describe("strict interval validation", () => {
  it("rechecks the overlapping Dec 25 windows with three independent cuts and no sampled rows", () => {
    const w = intervalWindow("2026-12-24T03:03:39.000Z", "2026-12-25T01:48:39.391Z", start, end);
    const data: Record<string, ReturnType<typeof range>> = {};
    const spans: Record<string, [number, number]> = {};
    for (const m of intervalFields(w, true).matchAll(
      /(\w+): d1AnalyticsAdaptiveGroups.+?datetime_geq:"([^"]+)", datetime_lt:"([^"]+)"/g,
    )) {
      const name = String(m[1]);
      const span: [number, number] = [Date.parse(String(m[2])), Date.parse(String(m[3]))];
      spans[name] = span;
      data[name] = range(...span);
    }
    expect(Object.keys(data)).toHaveLength(8);
    const cuts = new Set<number>();
    for (const key of ["middle", "suffix", "whole"] as const) {
      const left = spans[`${key}0`], right = spans[`${key}1`];
      if (!left || !right) throw Error("missing partition");
      expect([left[0], right[1]]).toEqual(w[key]);
      expect(left[1]).toBe(right[0]);
      cuts.add(left[1]);
    }
    expect(cuts.size).toBe(3);
    expect(spans["recent"]).toEqual(w.recent);
    const raw = Object.fromEntries(Object.entries(w).map(([k, s]) => [k, range(...s)]));
    expect(verifyIntervals(wrapped(data), w, catalog, true)).toEqual(verifyIntervals(wrapped(raw), w, catalog));
    for (const [name, rows] of Object.entries(data)) {
      const first = rows[0];
      if (!first) throw Error("empty partition");
      const check = (value: unknown) => verifyIntervals(wrapped({ ...data, [name]: value }), w, catalog, true);
      expect(() => check(undefined)).toThrow("size");
      expect(() => check([...rows, first])).toThrow("duplicate");
      expect(() => check([{ ...first, avg: { sampleInterval: 1.01 } }, ...rows.slice(1)])).toThrow("sampled");
      const sum = { ...first.sum, rowsRead: first.sum.rowsRead + 1 };
      expect(() => check([{ ...first, sum }, ...rows.slice(1)])).toThrow("mismatch");
      if (rows.length > 1) expect(() => check(rows.slice(1))).toThrow("gap");
    }
  });
  it.each([1740, 1799, 1800, 2700, 21599, 21600, 21601, 21899, 21900, 22500])(
    "preserves the full prior six hours and counts only the suffix at %i seconds",
    (seconds) => {
      const at = anchor + seconds * 1000;
      const w = intervalWindow(stamp(anchor), stamp(at), start, end);
      const data = Object.fromEntries(
        Object.entries(w).map(([name, [a, b]]) => [name, range(a, b)]),
      );
      expect(w.recent[1] - w.recent[0]).toBe(21_600_000);
      const result = verifyIntervals(wrapped(data), w, catalog);
      expect(result.recent.total.read).toBe(360);
      expect(result.suffix.total.read).toBe(ticks(at) - ticks(anchor));
      if (seconds < 21900) {
        expect(Object.keys(data)).toHaveLength(7);
        const y = data["pre"]?.[0];
        if (!y) throw Error("fixture");
        y.sum.rowsWritten++;
        expect(() => verifyIntervals(wrapped(data), w, catalog)).toThrow("mismatch");
      } else expect(Object.keys(data)).toHaveLength(5);
    },
  );
  it("keeps cross-midnight rate bins inside the billing period and bounds the actual query length", () => {
    const early = midnight + 8 * 60_000,
      at = early + 1_800_000;
    const w = intervalWindow(stamp(early), stamp(at), start, end);
    const data = Object.fromEntries(Object.entries(w).map(([name, [a, b]]) => [name, range(a, b)]));
    const verified = verifyIntervals(wrapped(data), w, catalog);
    expect(verified.recent.total.read).toBe(360);
    expect(verified.suffix.total.read).toBe(30);
    expect(() => intervalWindow(stamp(early), stamp(at), stamp(midnight), end)).toThrow("window");
    const old = Date.parse(start) + day * 3 + 8 * 3_600_000;
    expect(() => intervalWindow(stamp(old), stamp(old + 1_800_000), start, end)).not.toThrow();
    expect(() => intervalWindow(stamp(old), stamp(old + day * 15), start, end)).toThrow("window");
  });

  it("counts the two disjoint segments exactly once at a whole second boundary", () => {
    const data = verifyIntervals(wrapped(parts()), window, catalog);
    expect(data.suffix.total.read).toBe(ticks(now) - ticks(anchor));
    expect(data.whole.total.written).toBe(ticks(now));
  });
  it.each([
    "sampled",
    "nan",
    "duplicate",
    "catalog",
    "date",
    "wrong",
    "negative",
    "absent",
    "overflow",
    "truncated",
    "gap",
    "partial",
  ] as const)("rejects %s responses", (kind) => {
    const data = parts();
    const first = data.recent[0];
    if (!first) throw Error("fixture");
    switch (kind) {
      case "sampled":
        first.avg.sampleInterval = 1.001;
        break;
      case "nan":
        first.avg.sampleInterval = NaN;
        break;
      case "duplicate":
        data.recent.push(first);
        break;
      case "catalog":
        first.dimensions.databaseId = retired;
        break;
      case "date":
        first.dimensions.date = "2026-11-01";
        break;
      case "wrong":
        first.sum.rowsRead++;
        break;
      case "negative":
        first.sum.rowsWritten = -1;
        break;
      case "absent":
        data.before = [];
        break;
      case "overflow":
        first.sum.rowsRead = Number.MAX_SAFE_INTEGER + 1;
        break;
      case "truncated":
        data.whole = Array(1000).fill(first);
        break;
      case "gap":
        data.whole.pop();
        data.recent.pop();
        data.suffix.pop();
        break;
      case "partial":
        Object.assign(data, { errors: [{}] });
        break;
    }
    const result = kind === "partial" ? { ...wrapped(data), errors: [{}] } : wrapped(data);
    expect(() => verifyIntervals(result, window, catalog)).toThrow();
  });
  it("does not net opposite changes on different dates", () => {
    const data = parts();
    data.suffix.forEach((r, i) => {
      r.sum.rowsRead += i === 0 ? 1 : -1;
    });
    expect(() => verifyIntervals(wrapped(data), window, catalog)).toThrow("mismatch");
  });
  it("never bridges billing periods or trusts a single short slot", () => {
    expect(() => intervalWindow(stamp(anchor), end, start, end)).toThrow();
    expect(() => intervalWindow(stamp(anchor), stamp(anchor + 15 * 60000), start, end)).toThrow();
    expect(() => intervalWindow(stamp(anchor), stamp(now), stamp(midnight + day), end)).toThrow();
  });
});

function worker(scriptName: string, requests: number) {
  return {
    dimensions: { scriptName, date: "2026-12-08", status: "success" },
    sum: { requests, errors: 0, cpuTimeUs: requests * 1000 },
    quantiles: { cpuTimeP95: 100, cpuTimeP99: 200 },
  };
}
const rare = worker("rare", 2);
const state = () =>
  env.GUARD_DB.prepare(
    "SELECT observed_at, action, evidence_hash,json_extract(evidence_json,'$.usage.d1RowsRead') AS reads,json_extract(evidence_json,'$.usage.d1RowsWritten') AS writes,json_extract(evidence_json,'$.usage.workerRequests') AS workers FROM usage_guard_state",
  ).first();
describe("scheduled recovery with a real local D1 transaction", () => {
  let mode: string;
  let calls: string[];
  let logs: string[];
  let intervalQueries: string[];
  beforeEach(async () => {
    await reset();
    for (const sql of schema.split(";").filter((s) => s.trim()))
      await env.GUARD_DB.prepare(sql).run();
    mode = "seed";
    calls = [];
    logs = [];
    intervalQueries = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    for (const k of ["error", "info", "warn"] as const)
      vi.spyOn(console, k).mockImplementation((v) => {
        logs.push(String(v));
      });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      const t = Date.now();
      if (url.startsWith("https://discord.com/")) {
        calls.push("discord");
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/subscriptions")) {
        const next = t >= Date.parse(end);
        return Response.json({
          success: true,
          result: [
            {
              id: "test-sub",
              state: "Paid",
              frequency: "monthly",
              current_period_start: next ? end : start,
              current_period_end: next ? "2027-02-02T00:00:00.000Z" : end,
              rate_plan: { id: "workers_paid" },
            },
          ],
        });
      }
      if (url.includes("/d1/database")) {
        return Response.json({
          success: true,
          result: ids.map((uuid, i) => ({ uuid, name: `fixture${i}` })),
          result_info: { page: 1, per_page: 100, count: ids.length, total_count: ids.length },
        });
      }
      if (!url.endsWith("/graphql")) throw Error("unexpected endpoint");
      const query = String(JSON.parse(String(init?.body)).query);
      if (query.includes("scriptName_in")) {
        calls.push("narrow");
        const w = {
          w0: [],
          w1: mode === "worker-gap" ? [] : [rare],
          w2: [],
          w3: [],
          w4: [],
          w5: [],
          w6: [],
        };
        if (mode === "worker-injected") w.w1 = [worker("unrelated", 100)];
        if (mode === "worker-duplicate") w.w1.push(rare);
        return Response.json(wrapped(w));
      }
      if (query.includes("before:")) {
        calls.push("pieces");
        intervalQueries.push(query);
        const result: Record<string, ReturnType<typeof range>> = {};
        for (const match of query.matchAll(
          /(\w+): d1AnalyticsAdaptiveGroups.+?datetime_geq:"([^"]+)", datetime_lt:"([^"]+)"/g,
        )) {
          const name = String(match[1]),
            a = Date.parse(String(match[2])),
            b = Date.parse(String(match[3]));
          result[name] = range(a, b);
        }
        const first = result["recent"]?.[0];
        if (!first) throw Error("fixture");
        if (mode.startsWith("recheck-")) {
          if (intervalQueries.length === 1) {
            first.avg.sampleInterval = 2;
            first.sum.rowsRead += 1_000_000; // Must not survive a retry.
            const last = result["whole"]?.[0];
            if (last) last.avg.sampleInterval = 10;
            if (mode === "recheck-partial") delete result["suffix"];
            if (mode === "recheck-too-late") vi.setSystemTime(t + 24_001);
          } else {
            if (mode === "recheck-http") return new Response("SECRET_BODY", { status: 503 });
            if (mode === "recheck-mismatch") first.sum.rowsWritten++;
            if (mode === "recheck-race")
              await env.GUARD_DB.prepare("UPDATE usage_guard_state SET release_pending=1").run();
            if (mode === "recheck-late-response") vi.setSystemTime(t + 35_000);
            if (mode === "recheck-sampled") first.avg.sampleInterval = 1.1;
          }
        }
        if (mode === "sampled") first.avg.sampleInterval = 2;
        if (mode === "different") first.sum.rowsWritten++;
        if (mode === "missing-pre") delete result["pre"];
        if (mode === "unrelated-activity") result["pre"]?.push(row(midnight, 100, 1, retired));
        if (mode === "http") return new Response("SENTINEL_upstream_body", { status: 503 });
        if (mode === "error") return Response.json({ errors: [{}], ...wrapped(result) });
        if (mode === "race")
          await env.GUARD_DB.prepare("UPDATE usage_guard_state SET release_pending=1").run();
        return Response.json(wrapped(result));
      }
      const retry = query.includes("PaidD1Rows");
      calls.push(retry ? "repeat" : "monthly");
      const seed = mode === "seed";
      const historical = seed
        ? 50000
        : mode === "high"
          ? 30_000_000
          : mode === "flip"
            ? 70000
            : mode === "diverge" && retry
              ? 22000
              : 21000;
      const d1 = [
        row(midnight - day, historical, mode === "zero" ? 0 : historical),
        row(midnight - day, seed ? 272 : 90, seed ? 1 : 0, retired),
        row(midnight, seed ? ticks(t) : 900, mode === "zero" ? 0 : 900),
      ];
      if (seed) d1[2] = row(midnight, ticks(t));
      for (let cursor = midnight + day; cursor <= t; cursor += day) {
        d1.push(row(cursor, 10, mode === "zero" ? 0 : 10));
      }
      if (mode === "archive-gap") d1.splice(1, 1);
      if (mode === "new-archive") d1.push(row(midnight, 9, 9, retired));
      const current = worker(
        "active",
        seed ? 100 : mode === "worker-loss" ? 3 : mode === "spike" ? 40000 : 200,
      );
      if (t >= Date.parse(end)) {
        d1.splice(0, d1.length, row(t, 7));
        current.dimensions.date = date(t);
      }
      const base = { d1AnalyticsAdaptiveGroups: d1 };
      return Response.json(
        wrapped(
          retry
            ? base
            : {
                ...base,
                workersInvocationsAdaptive: seed ? [current, rare] : [current],
                workerRuntime: [],
                d1StorageAdaptiveGroups: [
                  {
                    dimensions: { databaseId: id },
                    max: { databaseSizeBytes: mode === "storage" ? 1_500_000_000 : 10 },
                  },
                ],
              },
        ),
      );
    });
    for (const t of [anchor - 3600000, anchor]) {
      vi.setSystemTime(t);
      await runUsageGuard(guard, t);
    }
    calls = [];
    logs = [];
    mode = "ordinary";
    vi.setSystemTime(now);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const baseSlot = Math.floor(anchor / 1000) * 1000;
  const slotNow = Math.floor(now / 1000) * 1000;
  async function health() {
    const req = new Request("https://guard.test/health") as Parameters<typeof workerHandler.fetch>[0];
    const response = await workerHandler.fetch(req, guard);
    return response.json();
  }
  async function activate() {
    await runScheduledGuard(guard, slotNow);
    calls = [];
    logs = [];
    intervalQueries = [];
  }

  it("discards the sampled response and rechecks the same coverage once with smaller ranges", async () => {
    await activate();
    mode = "recheck-clean";
    vi.setSystemTime(now + 900_000);
    await runScheduledGuard(guard, slotNow + 900_000);
    expect(intervalQueries).toHaveLength(2);
    expect(intervalQueries[0]).toContain("whole:");
    expect(intervalQueries[1]).toContain("whole0:");
    expect(intervalQueries[1]).toContain("whole1:");
    expect(calls).toEqual(["monthly", "pieces", "narrow", "pieces"]);
    expect(await state()).toMatchObject({
      reads: 50272 + ticks(now + 900_000), writes: 50001 + ticks(now + 900_000),
      observed_at: stamp(now + 900_000), action: "normal",
    });
    const log = logs.find(s => s.includes("usage_guard_interval_sampled"));
    expect(JSON.parse(log ?? "{}")).toEqual({
      event: "usage_guard_interval_sampled", attempt: 1, groups: { recent: 1, whole: 1 },
    });
    expect(logs.join("")).not.toContain(id);
    expect(await health()).toMatchObject({ ok: true, sampledMeasurementDeferred: false });
  });
  it.each([
    ["sampled", "sampled", 2], ["mismatch", "mismatch", 2],
    ["http", "http", 2], ["partial", "size", 1],
    ["race", "state", 2], ["too-late", "sampled", 1],
    ["late-response", "budget", 2],
  ] as const)("preserves the previous observation after a %s recheck", async (flag, reason, attempts) => {
    await activate();
    mode = `recheck-${flag}`;
    const before = await state();
    vi.setSystemTime(now + 900_000);
    await expect(runScheduledGuard(guard, slotNow + 900_000)).rejects.toThrow("usage_guard_evidence_rejected");
    expect(await state()).toEqual(before);
    expect(intervalQueries).toHaveLength(attempts);
    expect(new Set(intervalQueries).size).toBe(attempts);
    expect(await health()).toMatchObject({
      ok: false, latestRun: { status: "failure", error_code: `usage_guard_interval_${reason}` },
    });
    expect(logs.join("")).not.toContain("SECRET_BODY");
  });
  it("claims one recovery only after two sampled slots, then resumes regular measurements", async () => {
    await activate();
    const earlier = await state();
    const extra = async (minutes: number) => {
      const t = slotNow + minutes * 60_000 - 25_000;
      vi.setSystemTime(t + 100);
      await runScheduledGuard(env, t);
    };
    const reject = async (minutes: number) => {
      const t = slotNow + minutes * 60_000;
      vi.setSystemTime(t + 450);
      mode = "sampled";
      await expect(runScheduledGuard(env, t)).rejects.toThrow("usage_guard_evidence_rejected");
    };
    await extra(10);
    expect(calls).toEqual([]);
    await reject(15);
    await extra(25);
    expect(intervalQueries).toHaveLength(2);
    await reject(30);
    expect(intervalQueries).toHaveLength(4);
    expect(await state()).toEqual(earlier);
    expect(calls).not.toContain("discord");
    expect(await health()).toMatchObject({
      ok: false, effectiveAction: "normal", consecutiveFailures: 2, telemetryWarning: true,
      sampledMeasurementDeferred: true, latestRun: { status: "failure" },
    });
    expect(await readHeartbeatStatus(env.GUARD_DB)).toMatchObject({
      sampledMeasurementDeferred: true, latest: "failure", pulseStale: true,
    });
    mode = "flip";
    await extra(40);
    await extra(40);
    expect(intervalQueries).toHaveLength(5);
    expect(await health()).toMatchObject({ ok: true, consecutiveFailures: 0, sampledMeasurementDeferred: false });
    const recovery = await state();
    expect(recovery).toMatchObject({ observed_at: stamp(Date.now()), action: "normal" });
    // Two more misses immediately after an extra approval. Do not require
    // a full 30 minutes between the last approval and the next extra tick.
    await reject(45);
    await reject(60);
    mode = "flip";
    await extra(70);
    expect(await state()).toMatchObject({ observed_at: stamp(Date.now()) });
    vi.setSystemTime(now + 75 * 60_000);
    await runScheduledGuard(guard, slotNow + 75 * 60_000);
    expect(await state()).toMatchObject({ observed_at: stamp(Date.now()) });
  }, 15_000);
  it("keeps fallback alerts and the 45-minute restriction after a rejected rescue", async () => {
    await activate();
    const before = await state();
    mode = "sampled";
    for (const m of [15, 30, 40, 45]) {
      const t = slotNow + m * 60_000;
      vi.setSystemTime(t + 900);
      await expect(runScheduledGuard(env, t)).rejects.toThrow("usage_guard_evidence_rejected");
      expect(await state()).toEqual(before);
      expect(calls.filter(x => x === "discord")).toHaveLength(m < 45 ? 0 : 1);
    }
    expect(await health()).toMatchObject({
      ok: false, sampledMeasurementDeferred: false, effectiveAction: "disable_forecast_production",
    });
    expect(await readHeartbeatStatus(env.GUARD_DB)).toMatchObject({ sampledMeasurementDeferred: false });
  }, 12_000);
  async function failFirst() {
    vi.setSystemTime(anchor + 900_000);
    const previous = await state();
    await expect(runScheduledGuard(guard, baseSlot + 900_000)).rejects.toThrow(
      "cloudflare_paid_counter_regression",
    );
    expect(await state()).toEqual(previous);
    expect(calls).not.toContain("pieces");
    calls = [];
    logs = [];
  }
  it("checks the second slot despite fractional-second jitter and transitions to long intervals", async () => {
    await failFirst();
    const t = baseSlot + 1_800_000 + 110;
    vi.setSystemTime(t);
    await runScheduledGuard(guard, baseSlot + 1_800_000);
    expect(calls).toEqual(["monthly", "repeat", "pieces", "narrow"]);
    expect(await state()).toMatchObject({
      observed_at: stamp(t),
      action: "normal",
      reads: 50272 + ticks(t),
      writes: 50001 + ticks(t),
    });
    expect(logs.filter((x) => x.includes("metered_interval"))).toHaveLength(1);
    expect(logs.join("")).not.toContain("rare");
    mode = "flip";
    for (const offset of [
      45 * 60_000,
      120 * 60_000,
      21_599_000,
      21_600_000,
      21_601_000,
      22_500_000,
      23_400_000,
    ]) {
      const at = baseSlot + offset;
      vi.setSystemTime(at + 410);
      await runScheduledGuard(guard, at);
      expect(await state()).toMatchObject({
        observed_at: stamp(at + 410),
        action: "normal",
        reads: 50272 + ticks(at + 410),
        writes: 50001 + ticks(at + 410),
      });
    }
  });
  it("applies the approved rate baseline even if the monthly D1 total decreased", async () => {
    await failFirst();
    mode = "spike";
    vi.setSystemTime(anchor + 1_800_000);
    await runScheduledGuard(guard, baseSlot + 1_800_000);
    expect(await state()).toMatchObject({ action: "hard_stop", workers: 40002 });
  });
  it.each([
    "wrong-slot",
    "failed-transport",
    "older-deployment",
    "unapproved-base",
    "pending-release",
    "worker-loss",
    "other-clock",
    "diverge",
    "sampled",
    "different",
    "worker-gap",
    "admin",
    "missing-pre",
    "unrelated-activity",
  ])("does not start early verification on %s", async (flag) => {
    await failFirst();
    const before = await state();
    const run = async (sql: string) => env.GUARD_DB.prepare(sql).run();
    if (flag === "wrong-slot")
      await run(
        "UPDATE usage_guard_runs SET scheduled_at='2026-12-23T00:03:39.000Z' WHERE status='failure'",
      );
    if (flag === "failed-transport")
      await run(
        "UPDATE usage_guard_runs SET error_code='cloudflare_paid_graphql_http_503' WHERE status='failure'",
      );
    if (flag === "older-deployment")
      await run("UPDATE usage_guard_runs SET deployment_sha='other' WHERE status='failure'");
    if (flag === "pending-release") await run("UPDATE usage_guard_state SET release_pending=1");
    if (flag === "unapproved-base")
      await run(
        "UPDATE usage_guard_runs SET status='failure' WHERE started_at=(SELECT min(started_at) FROM usage_guard_runs)",
      );
    mode = flag;
    const slot = baseSlot + 1_800_000;
    vi.setSystemTime(slot + (flag === "other-clock" ? 65_000 : 390));
    const runCheck = flag === "admin" ? runUsageGuard : runScheduledGuard;
    await expect(runCheck(guard, slot)).rejects.toThrow();
    expect(await state()).toEqual(before);
    if (
      [
        "wrong-slot",
        "failed-transport",
        "older-deployment",
        "unapproved-base",
        "pending-release",
        "other-clock",
        "admin",
      ].includes(flag)
    )
      expect(calls).not.toContain("pieces");
  });

  it("recovers historical rare usage, never flips back, rotates with overlap, and resets next month", async () => {
    await runScheduledGuard(guard, now);
    expect(calls).toEqual(["monthly", "repeat", "pieces", "narrow"]);
    const expected = (t: number) => ({
      observed_at: stamp(t),
      reads: 50272 + ticks(t),
      writes: 50001 + ticks(t),
      workers: 202,
      action: "normal",
    });
    expect(await state()).toMatchObject(expected(now));
    expect(logs.join("")).not.toContain(retired);
    expect(logs.join("")).not.toContain("rare");
    mode = "flip";
    for (const t of [
      now + 900000,
      now + 1801000,
      now + 3600000,
      midnight + day + 10 * 3600000,
      midnight + day + 10 * 3600000 + 900000,
    ]) {
      vi.setSystemTime(t);
      if (t === now + 900000) await runUsageGuard(guard, t);
      else await runScheduledGuard(guard, t);
      expect(await state()).toMatchObject(expected(t));
    }
    const latest = await env.GUARD_DB.prepare(
      "SELECT json_extract(snapshot_json,'$.d1Interval.start.at') AS at FROM usage_guard_snapshots ORDER BY captured_at DESC LIMIT 1",
    ).first("at");
    expect(latest).toBe(stamp(midnight + day + 4 * 3600000));
    // Rebuild an entire day, cross midnight and rotate on each succeeding
    // day. Older checkpoints will be removed by the ordinary cleanup code.
    for (let tick = midnight + day + 13 * 3600000; tick < Date.parse(end); tick += 6 * 3600000) {
      vi.setSystemTime(tick);
      await runScheduledGuard(guard, tick);
      expect(await state()).toMatchObject(expected(tick));
    }
    const rollover = Date.parse(end) + 3600000;
    vi.setSystemTime(rollover);
    calls = [];
    await runScheduledGuard(guard, rollover);
    expect(calls).toEqual(["monthly"]);
    expect(await state()).toMatchObject({ observed_at: stamp(rollover), reads: 7 });
  });
  it("enforces monthly and storage risk and never silently bypasses coverage after activation", async () => {
    await runScheduledGuard(guard, now);
    const previous = await state();
    for (const [i, flag] of [
      "different",
      "sampled",
      "worker-duplicate",
      "worker-gap",
      "worker-injected",
      "error",
    ].entries()) {
      mode = flag;
      const t = now + (i + 1) * 60000;
      vi.setSystemTime(t);
      await expect(runScheduledGuard(guard, t)).rejects.toThrow("usage_guard_evidence_rejected");
      expect(await state()).toEqual(previous);
    }
    mode = "high";
    vi.setSystemTime(now + 900000);
    await runScheduledGuard(guard, Date.now());
    expect(await state()).toMatchObject({ action: "hard_stop", writes: 50001 + ticks(Date.now()) });
  });
  it.each([
    ["sampled", "sampled"],
    ["different", "mismatch"],
    ["worker-gap", "workers"],
    ["worker-duplicate", "duplicate"],
    ["error", "graphql"],
    ["http", "http"],
  ])("persists a bounded reason and recovers after %s", async (flag, reason) => {
    await runScheduledGuard(guard, now);
    const previous = await state();
    mode = flag;
    vi.setSystemTime(now + 900_000);
    await expect(runScheduledGuard(guard, Date.now())).rejects.toThrow("usage_guard_evidence_rejected");
    expect(await state()).toEqual(previous);
    const latest = () =>
      env.GUARD_DB.prepare(
        "SELECT status, error_code FROM usage_guard_runs ORDER BY started_at DESC LIMIT 1",
      ).first();
    expect(await latest()).toEqual({ status: "failure", error_code: `usage_guard_interval_${reason}` });
    expect(logs.join("")).not.toContain("SENTINEL_");
    mode = "flip";
    vi.setSystemTime(now + 1_800_000);
    await runScheduledGuard(guard, Date.now());
    expect(await latest()).toEqual({ status: "completed", error_code: null });
    expect(await state()).toMatchObject({ observed_at: stamp(Date.now()), action: "normal" });
  });

  it("does not suppress a storage spike", async () => {
    mode = "storage";
    await runScheduledGuard(guard, now);
    expect(await state()).toMatchObject({ action: "hard_stop" });
  });
  it.each([
    "zero",
    "archive-gap",
    "new-archive",
    "worker-loss",
    "worker-gap",
    "different",
    "sampled",
    "diverge",
    "race",
    "hash",
    "unapproved",
    "archive-conflict",
  ])("keeps the last approved evidence on %s", async (flag) => {
    mode = flag;
    if (flag === "hash")
      await env.GUARD_DB.prepare(
        "UPDATE usage_guard_snapshots SET snapshot_hash=printf('%064d',0)",
      ).run();
    if (flag === "unapproved")
      await env.GUARD_DB.prepare("UPDATE usage_guard_runs SET status='failure'").run();
    if (flag === "archive-conflict")
      await env.GUARD_DB.prepare("DELETE FROM usage_guard_snapshots WHERE captured_at<?")
        .bind(stamp(anchor))
        .run();
    const old = await state();
    await expect(runScheduledGuard(guard, now)).rejects.toThrow();
    expect(await state()).toEqual(old);
  });
});
