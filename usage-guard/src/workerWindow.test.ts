import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type D1BudgetEvaluation,
  type WorkerUsage,
  usageTotals,
} from "../../shared/cloudflarePaidUsage.ts";
import { coverWorkers } from "./workerCoverage";
import { type AccountSnapshot, measureWorkers, workerFloor, workerRanges } from "./workerWindow";

const hour = 3_600_000;
const day = 24 * hour;
const start = Date.UTC(2026, 11, 3);
const end = start + 30 * day;
const from = start + 20 * hour;
const midnight = start + day;
const guard = "collection-kit-usage-guard";
const iso = (time: number) => new Date(time).toISOString();
const amount = (workerRequests: number, workerCpuMs = workerRequests) => ({
  workerRequests,
  workerCpuMs,
});
const worker = (requests: number, name = guard, cpu = requests): WorkerUsage => ({
  scriptName: name,
  requestsObserved: requests,
  cpuMsObserved: cpu,
  errorsObserved: 0,
  exceededCpuObserved: 0,
  cpuTimeAverageMs: requests ? cpu / requests : 0,
  cpuTimeP95Ms: 1,
  cpuTimeP99Ms: 2,
});
const row = (requests: number, us = requests * 1000, time = from, name = guard, interval = 1) => ({
  dimensions: { date: iso(time).slice(0, 10), scriptName: name, status: "ok" },
  sum: { requests, errors: 0, cpuTimeUs: us },
  quantiles: { cpuTimeP95: 1000, cpuTimeP99: 2000 },
  avg: { sampleInterval: interval },
});
const daily = (time: number, n: number, cpu = n) => ({
  date: iso(time).slice(0, 10),
  ...amount(n, cpu),
  d1RowsRead: 81,
  d1RowsWritten: 13,
});
function snapshot(at: number, workers: WorkerUsage[] = [worker(100)]): AccountSnapshot {
  return {
    version: 2,
    source: "cloudflare-paid-account-analytics-v2",
    accountId: "a".repeat(32),
    capturedAt: iso(at),
    plan: {
      id: "workers-paid",
      verified: true,
      state: "Paid",
      frequency: "monthly",
      periodStart: iso(start),
      periodEnd: iso(end),
      subscriptionId: "test",
      ratePlanId: "local",
    },
    workers,
    daily: [
      daily(
        at,
        workers.reduce((n, w) => n + w.requestsObserved, 0),
        workers.reduce((n, w) => n + w.cpuMsObserved, 0),
      ),
    ],
    databases: [
      {
        databaseId: "local",
        databaseName: "fixture",
        rowsReadObserved: 81,
        rowsWrittenObserved: 13,
        storageBytesObserved: 17,
      },
    ],
    workerRuntime: { startedAt: iso(at - hour / 2), endedAt: iso(at), workers: [worker(1)] },
  };
}

const prior = () => snapshot(from - 125);
const current = () => snapshot(from + hour, [worker(103, guard, 101)]);
const activity = () => ({
  prefix: [row(1, 400)],
  tail: [row(2, 600)],
  activity: [row(3, 1000)],
  edge: [] as ReturnType<typeof row>[],
});
const budget = (requests = 0, cpu = 0): D1BudgetEvaluation => ({
  version: 2,
  passed: true,
  action: "normal",
  reasons: [],
  evidence: null,
  metrics: {
    currentPercent: 0,
    projectedPercent: 0,
    governingMetric: "workerRequests",
    workerRequestsProjected: requests,
    workerCpuMsProjected: cpu,
    d1RowsReadProjected: 0,
    d1RowsWrittenProjected: 0,
    d1StorageBytesProjected: 0,
  },
});
const queries: string[] = [];
const responses: Response[] = [];
const reply = (account: unknown) =>
  responses.push(Response.json({ data: { viewer: { accounts: [account] } } }));
beforeEach(() => {
  queries.length = responses.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    queries.push(JSON.parse(String(init?.body)).query);
    const response = responses.shift();
    if (!response) throw Error("unexpected_request");
    return response;
  });
});
afterEach(() => vi.restoreAllMocks());

describe("Workers coverage independent of D1 observations", () => {
  it("does no work when all active names are present and restores exactly the missing history when available", async () => {
    const now = current();
    expect(await coverWorkers(env, prior(), now)).toBe(now);
    expect(queries).toHaveLength(0);
    const last = snapshot(from - 125, [worker(100), worker(5, "quiet")]);
    reply({ w0: [row(6, 9000, start, "quiet")] });
    const measured = await coverWorkers(env, last, now);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('scriptName_in:["quiet"]');
    expect(queries[0]).not.toMatch(/d1Analytics|activity:/);
    expect(measured.workerWindow).toBeUndefined();
    expect(usageTotals(measured)).toMatchObject(amount(109, 110));
    expect(measured.daily).toEqual([daily(start, 109, 110)]);
    expect(measured.databases).toEqual(now.databases);
  });

  it("partitions a longer named lookup at five-day UTC boundaries with no shared endpoint", async () => {
    const cut = start + 5 * day;
    const final = start + 10 * day;
    const last = snapshot(final, [worker(100), worker(5, "quiet")]);
    const now = snapshot(final + hour, [worker(103)]);
    const rows = {
      w0: [row(2, 2000, start, "quiet")],
      w1: [row(3, 3000, cut, "quiet")],
      w2: [row(1, 1000, final, "quiet")],
    };
    reply(rows);
    const measured = await coverWorkers(env, last, now);
    expect(usageTotals(measured)).toMatchObject(amount(109));
    expect(measured.daily.map((d) => d.workerRequests)).toEqual([2, 3, 104]);
    for (const [a, b] of [
      [start, cut],
      [cut, final],
      [final, final + hour],
    ] as const)
      expect(queries[0]).toContain(`datetime_geq:"${iso(a)}",datetime_lt:"${iso(b)}"`);
    reply({ ...rows, w0: rows.w1 });
    await expect(coverWorkers(env, last, now)).rejects.toThrow("date");
  });

  it("switches on an empty lookup, keeps the ambiguous second in the budget and rounds once", async () => {
    const last = snapshot(from - 125, [worker(100), worker(5, "quiet", 8)]);
    const now = current();
    now.capturedAt = now.workerRuntime.endedAt = iso(from + hour + 984);
    const { spans, fields } = workerRanges(last, now);
    expect(spans).toEqual({
      edge: [from - 1000, from],
      activity: [from, from + hour],
      prefix: [from, from + hour / 2],
      tail: [from + hour / 2, from + hour],
    });
    for (const [a, b] of Object.values(spans))
      expect(fields).toContain(`datetime_geq:"${iso(a)}",datetime_lt:"${iso(b)}"`);
    expect(fields).not.toContain("datetime_leq");
    reply({ w0: [] });
    reply({ ...activity(), edge: [row(2, 1201, from - 1000, guard, 2)] });
    const measured = await coverWorkers(env, last, now);
    expect(queries).toHaveLength(2);
    expect(queries[1]).not.toContain("scriptName_in");
    // The 400 and 600 microsecond halves are one observed millisecond.
    expect(usageTotals(measured)).toMatchObject(amount(108, 109));
    expect(measured.daily).toEqual([daily(start, 108, 109)]);
    expect(measured.workerWindow).toMatchObject({
      origin: last.capturedAt,
      through: from + hour,
      risk: amount(0),
      base: { start: from, edge: amount(4) },
      uncertainty: amount(0),
    });
    expect(workerFloor(measured, budget(50_000, 1), budget(1, 60_000))).toEqual(
      amount(50_004, 60_004),
    );
    reply({ prefix: [row(2)], tail: [row(2)], activity: [row(4)] });
    const next = await coverWorkers(env, measured, snapshot(from + 2 * hour, [worker(104)]));
    expect(queries).toHaveLength(3);
    expect(queries[2]).not.toMatch(/scriptName_in|edge:/);
    expect(usageTotals(next)).toMatchObject(amount(109, 112));
    expect(next.workerWindow?.base.edge).toEqual(amount(4));
    expect(usageTotals(last)).toMatchObject(amount(105, 108));
    expect(usageTotals(now)).toMatchObject(amount(103, 101));
  });

  it("discards partial history and requires a valid account interval for every reactivated name", async () => {
    const last = snapshot(from - 125, [worker(100), worker(5, "one"), worker(5, "two")]);
    const now = current();
    now.workerRuntime.workers.push(worker(1, "one"));
    const partial = { w0: [row(25, 25_000, start, "one")] };
    reply(partial);
    reply(activity());
    await expect(coverWorkers(env, last, now)).rejects.toThrow("workers");
    const active = row(1, 1000, from, "one");
    const data = activity();
    data.activity.push(active);
    data.tail.push(active);
    reply(partial);
    reply(data);
    const measured = await coverWorkers(env, last, now);
    expect(queries).toHaveLength(4);
    expect(measured.workerWindow).toBeDefined();
    expect(usageTotals(measured)).toMatchObject(amount(114, 112));
    expect(measured.workers.find((w) => w.scriptName === "one")?.requestsObserved).toBe(6);
    expect(measured.workers.find((w) => w.scriptName === "two")?.requestsObserved).toBe(5);
  });

  it("preserves a high partial lookup as a budget floor across later measurements", async () => {
    const last = snapshot(from - 125, [worker(100), worker(5, "one"), worker(5, "two")]);
    const now = current();
    const original = structuredClone(now);
    reply({ w0: [row(5_500_000, 16_000_000_000, start, "one")] });
    reply(activity());
    const first = await coverWorkers(env, last, now);
    expect(now).toEqual(original);
    expect(usageTotals(first)).toMatchObject(amount(113, 111));
    expect(first.workerWindow?.risk).toEqual(amount(5_499_995, 15_999_995));
    expect(workerFloor(first, budget(), budget()).workerRequests).toBeGreaterThan(5_500_000);
    expect(workerFloor(first, budget(), budget()).workerCpuMs).toBeGreaterThan(16_000_000);
    reply({ prefix: [row(2)], tail: [row(2)], activity: [row(4)] });
    const next = await coverWorkers(env, first, snapshot(from + 2 * hour, [worker(104)]));
    expect(usageTotals(next)).toMatchObject(amount(114));
    expect(next.workerWindow?.risk).toEqual(first.workerWindow?.risk);
    expect(queries.filter((q) => q.includes("scriptName_in"))).toHaveLength(1);
  });

  it("rejects a regressing, unrelated, duplicate or truncated named lookup", async () => {
    const last = snapshot(from - 125, [worker(100), worker(5, "one"), worker(5, "two")]);
    const one = row(5, 5000, start, "one");
    for (const rows of [
      [one, row(4, 5000, start, "two")],
      [one, row(5, 4000, start, "two")],
      [row(5, 5000, start, "other")],
      [one, one],
      Array(1000).fill(null),
    ]) {
      reply({ w0: rows });
      await expect(coverWorkers(env, last, current())).rejects.toThrow(/workers|duplicate|size/);
    }
    expect(queries).toHaveLength(5);
    expect(queries.every((query) => query.includes("scriptName_in"))).toBe(true);
  });

  it("rejects unbounded or invalid name filters before a request", async () => {
    for (const names of [Array.from({ length: 7 }, (_, i) => `retired-${i}`), ["invalid name"]]) {
      const last = snapshot(from - 125, [worker(100), ...names.map((name) => worker(1, name))]);
      await expect(coverWorkers(env, last, current())).rejects.toThrow("workers");
    }
    expect(queries).toHaveLength(0);
  });
});

describe("rechecked account windows", () => {
  const sealedData = () => ({
    prefix: [row(4, 4000, from, guard, 2)],
    tail: [row(6, 6000, midnight, guard, 2)],
    activity: [row(4, 4000, from, guard, 2), row(6, 6000, midnight, guard, 2)],
    pulse: [row(1, 1000, midnight)],
    edge: [],
  });
  const tomorrow = (hours: number) => ({
    ...snapshot(midnight + hours * hour, [worker(104 + hours)]),
    daily: [daily(start, 104), daily(midnight, hours)],
  });

  it("seals once after six hours, remeasures the open day and charges overlapping sampling uncertainty once", async () => {
    const last = prior();
    expect(workerRanges(last, tomorrow(6 - 1 / 3600)).seal).toBe(false);
    const now = tomorrow(6);
    expect(workerRanges(last, now).spans).toMatchObject({
      prefix: [from, midnight],
      tail: [midnight, midnight + 6 * hour],
      pulse: [midnight + 5.5 * hour, midnight + 6 * hour],
    });
    reply(sealedData());
    const first = await measureWorkers(env, last, now);
    expect(first.workerWindow).toMatchObject({
      base: { start: midnight, sealedReserve: amount(4) },
      sealedBefore: amount(0),
      uncertainty: amount(10),
      risk: amount(0),
      hours: 10,
    });
    const high = budget(100_000, 100_000);
    // Both the whole range and its split have the same sampled exposure.
    const remaining = (end - midnight) / hour - 6;
    expect(workerFloor(first, high, high)).toEqual(amount(100_000 + 10 + 2 * remaining));
    const before = structuredClone(first);
    reply({
      prefix: [row(6, 6000, midnight, guard, 2)],
      tail: [row(1, 1000, midnight, guard, 2)],
      activity: [row(7, 7000, midnight, guard, 2)],
    });
    const next = await coverWorkers(env, first, tomorrow(7));
    expect(first).toEqual(before);
    expect(next.daily).toEqual([daily(start, 104), daily(midnight, 7)]);
    expect(usageTotals(next)).toMatchObject(amount(111));
    expect(next.workerWindow).toMatchObject({
      base: { start: midnight, sealedReserve: amount(4) },
      sealedBefore: amount(4),
      uncertainty: amount(7),
      risk: amount(0),
      hours: 7,
    });
    expect(workerFloor(next, high, high)).toEqual(amount(100_000 + 4 + 7 + 2 * (remaining - 1)));
    expect(queries[1]).not.toMatch(/pulse:|edge:/);
  });

  it("retains disjoint sampled groups across views and seals only the earlier date", async () => {
    const data = sealedData();
    data.activity[1] = row(6, 6000, midnight);
    data.prefix[0] = row(4, 4000, from);
    reply(data);
    const measured = await measureWorkers(env, prior(), tomorrow(6));
    expect(measured.workerWindow).toMatchObject({
      sampled: 2,
      uncertainty: amount(10),
      base: { sealedReserve: amount(4) },
    });
  });

  it("rechecks three days of staging and production activity without duplicating the open day", async () => {
    const quiet = [worker(2, "staging-admin"), worker(1, "production-admin")];
    let last = snapshot(from - 125, [worker(100), ...quiet]);
    const rows = (a: number, b: number) => {
      const groups = [];
      for (let cursor = a; cursor < b; ) {
        const until = Math.min(b, (Math.floor(cursor / day) + 1) * day);
        const seconds = (until - cursor) / 1000;
        groups.push(row(seconds, seconds * 1000, cursor));
        groups.push(row(3 * seconds, 3000 * seconds, cursor, "staging", 2));
        cursor = until;
      }
      return groups;
    };
    // Both historical scripts have disappeared from the provider's monthly
    // view. Their approved use remains chargeable throughout the period.
    reply({ w0: [] });
    const cadence = hour / 4;
    for (let elapsed = cadence; elapsed <= 3 * day; elapsed += cadence) {
      const at = from + elapsed;
      const n = elapsed / 1000;
      const raw = snapshot(at, [worker(100 + n), worker(3 * n, "staging")]);
      raw.daily = [];
      for (let d = start; d < at; d += day) {
        const seconds = (Math.min(at, d + day) - Math.max(from, d)) / 1000;
        raw.daily.push(daily(d, 4 * seconds + (d === start ? 100 : 0)));
      }
      const { spans, from: openStart } = workerRanges(last, raw);
      reply(
        Object.fromEntries(
          Object.entries(spans).map(([name, [a, b]]) => [name, name === "edge" ? [] : rows(a, b)]),
        ),
      );
      last = await coverWorkers(env, last, raw);
      const marker = last.workerWindow;
      if (!marker) throw new Error("missing checkpoint");
      const sealed = (3 * (marker.base.start - from)) / 1000;
      expect(marker.base.sealedReserve).toEqual(amount(sealed));
      // The sealing measurement prices the entire observed window. Only
      // the next reading takes the new prefix out of the active rate.
      expect(marker.uncertainty).toEqual(amount((3 * (at - openStart)) / 1000));
      for (const key of ["workerRequests", "workerCpuMs"] as const) {
        expect(marker.sealedBefore[key] + marker.uncertainty[key]).toBe(3 * n);
      }
      expect(usageTotals(last)).toMatchObject(amount(103 + 4 * n));
      expect(last.workers).toHaveLength(4);
      expect(last.daily.map((d) => d.workerRequests)).toEqual(
        raw.daily.map((d, i) => d.workerRequests + (i === 0 ? 3 : 0)),
      );
    }
    expect(queries.filter((q) => q.includes("scriptName_in"))).toHaveLength(1);
    expect(queries.filter((q) => q.includes("pulse:"))).toHaveLength(3);
    expect(queries.filter((q) => q.includes("activity:"))).toHaveLength(288);
    expect(responses).toHaveLength(0);
  }, 15_000);

  it("rejects a missing, nonpositive, excessive or unrelated recent control on a seal", async () => {
    for (const pulse of [
      [],
      [row(0, 0, midnight)],
      [row(12, 1000, midnight)],
      [row(7, 1000, midnight)],
      [row(1, 6001, midnight)],
      [row(1, 1000, midnight, "other")],
      [row(1, 1000, midnight), row(1, 1000, midnight, "unseen")],
    ]) {
      reply({ ...sealedData(), pulse });
      await expect(measureWorkers(env, prior(), tomorrow(6))).rejects.toThrow("workers");
    }
  });

  it("rejects a missing UTC day even when both partitions and the recent control balance", async () => {
    const later = midnight + day;
    const older = row(4);
    const recent = row(6, 6000, later);
    reply({
      activity: [older, recent],
      prefix: [older],
      tail: [recent],
      pulse: [row(1, 1000, later)],
      edge: [],
    });
    await expect(measureWorkers(env, prior(), snapshot(later + 6 * hour))).rejects.toThrow(
      "workers",
    );
  });

  it("charges the larger of whole and split sampling reserves without inflating readings", async () => {
    for (const [whole, split, expected] of [
      [3.1, 2, 9],
      [2, 4, 9],
      [1, 1.01, 3],
    ] as const) {
      reply({
        activity: [row(3, 3000, from, guard, whole)],
        edge: [],
        prefix: [row(1, 1000, from, guard, split)],
        tail: [row(2, 2000, from, guard, split)],
      });
      const measured = await measureWorkers(env, prior(), snapshot(from + hour, [worker(103)]));
      expect(measured.workerWindow?.uncertainty).toEqual(amount(expected));
      expect(usageTotals(measured)).toMatchObject(amount(103));
    }
  });

  it("requires new runtime activity inside the window, even for a name retained in the prefix", async () => {
    const last = snapshot(from - 125, [worker(100), worker(1, "quiet")]);
    const now = current();
    now.workerRuntime.workers.push(worker(1, "quiet"));
    reply(activity());
    await expect(measureWorkers(env, last, now)).rejects.toThrow("workers");
    const absent = snapshot(from + hour, [worker(103, guard, 101), worker(1, "new")]);
    reply(activity());
    await expect(measureWorkers(env, last, absent)).rejects.toThrow("workers");
    const noControl = current();
    noControl.workerRuntime.workers = [worker(1, "other")];
    await expect(measureWorkers(env, last, noControl)).rejects.toThrow("workers");
    expect(queries).toHaveLength(2);
  });

  it("keeps each script's peak across successive declines without counting the same daily decline twice", async () => {
    let last = prior();
    for (const [hours, a, b, risk] of [
      [1, 10, 1, 0],
      [2, 2, 8, 8],
      [3, 2, 3, 13],
    ] as const) {
      const apps = [row(a, a * 2000, from, "alpha"), row(b, b * 2000, from, "beta")];
      reply({
        activity: [row(hours + 1), ...apps],
        prefix: [row(hours), ...apps],
        tail: [row(1)],
        edge: [],
      });
      const now = snapshot(from + hours * hour, [
        worker(101 + hours),
        worker(a, "alpha", a * 2),
        worker(b, "beta", b * 2),
      ]);
      last = await measureWorkers(env, last, now);
      expect(last.workerWindow?.risk).toEqual(amount(risk, 2 * risk));
      expect(usageTotals(last)).toEqual(usageTotals(now));
    }
    expect(last.workerWindow?.peaks.scripts).toContainEqual(["alpha", 10, 20]);
    expect(last.workerWindow?.peaks.scripts).toContainEqual(["beta", 8, 16]);
    expect(workerFloor(last, budget(100_000), budget(1, 100_000))).toEqual(
      amount(100_013, 100_026),
    );
  });

  it("retains an independent monthly peak when the following raw reading declines", async () => {
    reply(activity());
    const first = await measureWorkers(
      env,
      prior(),
      snapshot(from + hour, [worker(153, guard, 111)]),
    );
    expect(usageTotals(first)).toMatchObject(amount(103, 101));
    expect(first.workerWindow?.risk).toEqual(amount(50, 10));
    reply({ prefix: [row(2)], tail: [row(2)], activity: [row(4)] });
    const next = await measureWorkers(env, first, snapshot(from + 2 * hour, [worker(104)]));
    expect(usageTotals(next)).toMatchObject(amount(104));
    expect(next.workerWindow?.risk).toEqual(amount(49, 7));
  });

  it("applies recent runtime, raw and ordinary floors per metric without adding projections to observed totals", async () => {
    const now = current();
    now.workerRuntime.workers = [worker(2, guard, 1)];
    expect(workerFloor(now, budget(), budget())).toEqual({});
    reply(activity());
    const measured = await measureWorkers(env, prior(), now);
    const windowsLeft = (end - from - hour) / (hour / 2);
    const runtime = amount(103 + 2 * 2 * windowsLeft, 101 + 2 * windowsLeft);
    expect(workerFloor(measured, budget(), budget())).toEqual(runtime);
    expect(workerFloor(measured, budget(90_000), budget())).toEqual(
      amount(90_000, runtime.workerCpuMs),
    );
    expect(workerFloor(measured, budget(), budget(0, 99_000))).toEqual(
      amount(runtime.workerRequests, 99_000),
    );
    expect(usageTotals(measured)).toMatchObject(amount(103, 101));
    for (const change of [
      { startedAt: now.capturedAt },
      { startedAt: iso(from - 8 * hour) },
      { endedAt: iso(from + hour - 1) },
    ]) {
      const invalid = { ...measured, workerRuntime: { ...now.workerRuntime, ...change } };
      expect(() => workerFloor(invalid, budget(), budget())).toThrow("workers");
    }
    expect(() => workerFloor(measured, budget(Number.MAX_SAFE_INTEGER + 1), budget())).toThrow(
      "projection",
    );
    const expired = { ...measured, plan: { ...measured.plan, periodEnd: measured.capturedAt } };
    expect(() => workerFloor(expired, budget(), budget())).toThrow("workers");
  });

  it("rejects malformed or truncated reads and even a one-microsecond mismatch hidden by rounding", async () => {
    const exact = activity();
    for (const bad of [
      { activity: [] },
      { tail: null },
      { prefix: Array(1000).fill(null) },
      { prefix: [...exact.prefix, ...exact.prefix] },
      { tail: [row(2, 599)] },
      { tail: [row(2, 600, midnight)] },
      { prefix: [row(-1, 400)] },
      { tail: [row(2, 600, from, guard, 0)] },
      { activity: [row(Number.MAX_SAFE_INTEGER + 1)] },
      { activity: [row(3, 1000, from, "unexpected")] },
      { activity: [{ ...row(3), quantiles: { cpuTimeP95: 2, cpuTimeP99: 1 } }] },
      { activity: [{ ...row(3), avg: null }] },
    ]) {
      reply({ ...exact, ...bad });
      await expect(measureWorkers(env, prior(), current())).rejects.toThrow(
        /workers|duplicate|shape/,
      );
    }
    for (const [response, error] of [
      [Response.json({ errors: [{}] }), "graphql"],
      [Response.json({ data: { viewer: { accounts: [] } } }), "account"],
      [new Response("bad JSON"), "response"],
      [new Response(null, { status: 503 }), "http"],
    ] as const) {
      responses.push(response);
      await expect(measureWorkers(env, prior(), current())).rejects.toThrow(error);
    }
  });

  it("rejects expired, changed, too short and excessive billing windows before querying", async () => {
    const now = current();
    for (const candidate of [
      snapshot(from + 59_999),
      snapshot(from + 14 * day + 1000),
      { ...now, accountId: "b".repeat(32) },
      { ...now, plan: { ...now.plan, periodEnd: iso(end + day) } },
      { ...now, plan: { ...now.plan, subscriptionId: "different" } },
    ])
      await expect(measureWorkers(env, prior(), candidate)).rejects.toThrow("workers");
    await expect(measureWorkers(env, snapshot(end - hour), snapshot(end))).rejects.toThrow(
      "workers",
    );
    expect(queries).toHaveLength(0);
  });
});
