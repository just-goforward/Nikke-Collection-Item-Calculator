import {
  type AccountDailyUsage,
  aggregateWorkerUsage,
  type D1BudgetEvaluation,
  type CloudflarePaidUsageSnapshot as Snapshot,
  type WorkerUsage,
} from "../../shared/cloudflarePaidUsage.ts";
import { CLOUDFLARE_PAID_THRESHOLDS as limits } from "../../shared/d1QuotaEvidence.ts";
import { ensure, object } from "./d1Comparison";
import { request, samePlan } from "./d1Observation";
import type { UsageGuardEnv } from "./types";

const DAY = 86_400_000;
const HOUR = DAY / 24;
const iso = (time: number) => new Date(time).toISOString();
const count = (x: unknown): x is number => Number.isSafeInteger(x) && Number(x) >= 0;
const metrics = ["workerRequests", "workerCpuMs"] as const;
type Counter = (typeof metrics)[number];
type Amount = Record<Counter, number>;
type Peak = [string, number, number];
type PerDay = Amount & { date: string };
type Prefix = {
  start: number;
  workers: WorkerUsage[];
  days: PerDay[];
  // Unknown overlap at the initial inclusive cutoff is budgeted only.
  edge: Amount;
  sealedReserve: Amount;
};
export type AccountSnapshot = Snapshot & {
  workerWindow?: {
    v: 1;
    origin: string;
    through: number;
    base: Prefix;
    risk: Amount;
    peaks: { scripts: Peak[]; dates: Peak[] };
    sealedBefore: Amount;
    sampled: number;
    uncertainty: Amount;
    hours: number;
  };
};

function sum(rows: WorkerUsage[]): Amount {
  return rows.reduce(
    (s, w) => ({
      workerRequests: s.workerRequests + w.requestsObserved,
      workerCpuMs: s.workerCpuMs + w.cpuMsObserved,
    }),
    { workerRequests: 0, workerCpuMs: 0 },
  );
}

function checkTotals(workers: WorkerUsage[], days: PerDay[]) {
  ensure(
    workers.length && new Set(workers.map((w) => w.scriptName)).size === workers.length,
    "workers",
  );
  ensure(days.length && new Set(days.map((d) => d.date)).size === days.length, "workers");
  const totals = sum(workers);
  for (const key of metrics) {
    ensure(
      days.every((day) => count(day[key])) &&
        count(totals[key]) &&
        days.reduce((n, d) => n + d[key], 0) === totals[key],
      "workers",
    );
  }
}

// On transition the previous monthly query used datetime_leq. Start with the
// next UTC second and cover the entire ambiguous second in the projection.
// Subsequent hourly/day boundaries are strictly half-open.
export function workerRanges(last: AccountSnapshot, now: Snapshot) {
  const first = Math.floor(Date.parse(last.capturedAt) / 1000) * 1000 + 1000;
  const from = last.workerWindow?.base.start ?? first;
  const end = Math.floor(Date.parse(now.capturedAt) / 1000) * 1000;
  ensure(
    samePlan(now, last) &&
      from > Date.parse(now.plan.periodStart) &&
      from % 1000 === 0 &&
      from <= first &&
      end - from >= 60_000 &&
      end - from <= 14 * DAY &&
      end < Date.parse(now.plan.periodEnd),
    "workers",
  );
  // Seal a complete UTC day only after at least six hours of rechecking.
  const midnight = Math.floor((end - 6 * HOUR) / DAY) * DAY;
  const seal = midnight - from >= 60_000;
  const pulse = end - Math.min(30 * 60_000, Math.floor((end - from) / 2000) * 1000);
  const cut = seal ? midnight : pulse;
  const spans: Record<string, [number, number]> = {
    activity: [from, end],
    prefix: [from, cut],
    tail: [cut, end],
  };
  if (seal) spans["pulse"] = [pulse, end];
  if (!last.workerWindow) spans["edge"] = [from - 1000, from];
  const fields = Object.entries(spans)
    .map(
      ([key, [a, b]]) =>
        `${key}:workersInvocationsAdaptive(limit:1000,filter:{datetime_geq:"${iso(a)}",datetime_lt:"${iso(b)}"}){
      dimensions{date scriptName status} sum{requests errors cpuTimeUs}
      quantiles{cpuTimeP95 cpuTimeP99} avg{sampleInterval}
    }`,
    )
    .join("\n");
  return { spans, fields, from, cut, end, seal };
}

type Totals = [number, number, number];
function inspect(
  rows: unknown,
  span: [number, number],
  combined: Map<string, Totals>,
  allowEmpty: boolean,
) {
  ensure(Array.isArray(rows) && (allowEmpty || rows.length) && rows.length < 1000, "workers");
  const raw = new Map<string, Totals>();
  const estimates = new Map<string, Amount>();
  let sampled = 0;
  const reserve: Amount = { workerRequests: 0, workerCpuMs: 0 };
  for (const row of rows) {
    const item = object(row);
    const { date, scriptName, status } = object(item["dimensions"]);
    const { requests, errors, cpuTimeUs } = object(item["sum"]);
    const interval = object(item["avg"])["sampleInterval"];
    const { cpuTimeP95, cpuTimeP99 } = object(item["quantiles"]);
    ensure(
      typeof date === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(date) &&
        date >= iso(span[0]).slice(0, 10) &&
        date <= iso(span[1] - 1).slice(0, 10) &&
        typeof scriptName === "string" &&
        scriptName.length > 0 &&
        typeof status === "string" &&
        status.length > 0 &&
        count(requests) &&
        count(errors) &&
        count(cpuTimeUs) &&
        typeof interval === "number" &&
        Number.isFinite(interval) &&
        interval >= 1 &&
        typeof cpuTimeP95 === "number" &&
        typeof cpuTimeP99 === "number" &&
        cpuTimeP95 >= 0 &&
        cpuTimeP95 <= cpuTimeP99 &&
        Number.isFinite(cpuTimeP99),
      "workers",
    );
    const key = JSON.stringify([date, scriptName, status]);
    ensure(!raw.has(key), "duplicate");
    raw.set(key, [requests, errors, cpuTimeUs]);
    // Workers invocation totals are adaptive estimates even on small ranges.
    // Leave the provider totals intact. Budget another copy of each sampled
    // group (more for sparse sampling) separately; this is not a billing bound.
    if (interval > 1) {
      sampled++;
      const factor = Math.max(1, Math.ceil(interval) - 1);
      estimates.set(key, {
        workerRequests: requests * factor,
        workerCpuMs: Math.ceil(cpuTimeUs / 1000) * factor,
      });
      reserve.workerRequests += requests * factor;
      reserve.workerCpuMs += Math.ceil(cpuTimeUs / 1000) * factor;
      ensure(
        metrics.every((k) => count(reserve[k])),
        "projection",
      );
    }
    const prev = combined.get(key) ?? [0, 0, 0];
    const next: Totals = [prev[0] + requests, prev[1] + errors, prev[2] + cpuTimeUs];
    ensure(next.every(count), "workers");
    combined.set(key, next);
  }
  return { rows: rows as unknown[], sampled, reserve, raw, estimates };
}

function append(base: Prefix, rows: unknown[], end: number): Prefix {
  const days = new Map<string, AccountDailyUsage>(
    base.days.map((d) => [d.date, { ...d, d1RowsRead: 0, d1RowsWritten: 0 }]),
  );
  const scripts = new Map(base.workers.map((w) => [w.scriptName, w]));
  for (const [id, added] of aggregateWorkerUsage(rows, days)) {
    const old = scripts.get(id);
    if (old) {
      added.requestsObserved += old.requestsObserved;
      added.cpuMsObserved += old.cpuMsObserved;
      added.errorsObserved += old.errorsObserved;
      added.exceededCpuObserved += old.exceededCpuObserved;
      added.cpuTimeAverageMs = added.requestsObserved
        ? added.cpuMsObserved / added.requestsObserved
        : 0;
      added.cpuTimeP95Ms = Math.max(added.cpuTimeP95Ms, old.cpuTimeP95Ms);
      added.cpuTimeP99Ms = Math.max(added.cpuTimeP99Ms, old.cpuTimeP99Ms);
    }
    scripts.set(id, added);
  }
  return {
    start: end,
    edge: base.edge,
    sealedReserve: { ...base.sealedReserve },
    workers: [...scripts.values()].sort((a, b) => a.scriptName.localeCompare(b.scriptName)),
    days: [...days.values()].map(({ date, workerRequests, workerCpuMs }) => ({
      date,
      workerRequests,
      workerCpuMs,
    })),
  };
}

// Sum positive revisions BEFORE comparing totals. A downward revision for
// one Worker must never hide another Worker's increased estimate.
function exposure(previous: Peak[], before: Peak[], monthly: Peak[], measured: Peak[]) {
  const peaks = new Map<string, Peak>();
  for (const rows of [previous, before, monthly, measured]) {
    const unique = new Set<string>();
    for (const [key, n, c] of rows) {
      ensure(!unique.has(key) && count(n) && count(c), "workers");
      unique.add(key);
      const prior = peaks.get(key);
      peaks.set(key, [key, Math.max(n, prior?.[1] ?? 0), Math.max(c, prior?.[2] ?? 0)]);
    }
  }
  const risk: Amount = { workerRequests: 0, workerCpuMs: 0 };
  const actual = new Map(measured.map((row) => [row[0], row]));
  for (const [key, n, c] of peaks.values()) {
    risk.workerRequests += n - (actual.get(key)?.[1] ?? 0);
    risk.workerCpuMs += c - (actual.get(key)?.[2] ?? 0);
  }
  return { peaks: [...peaks.values()], risk };
}

const named = (rows: WorkerUsage[]): Peak[] =>
  rows.map((w) => [w.scriptName, w.requestsObserved, w.cpuMsObserved]);
const dated = (rows: PerDay[]): Peak[] =>
  rows.map((d) => [d.date, d.workerRequests, d.workerCpuMs]);

export async function measureWorkers(
  env: UsageGuardEnv,
  last: AccountSnapshot,
  now: Snapshot,
  budgetView: Pick<Snapshot, "workers" | "daily"> = now,
): Promise<AccountSnapshot> {
  checkTotals(last.workers, last.daily);
  checkTotals(now.workers, now.daily);
  if (budgetView !== now) checkTotals(budgetView.workers, budgetView.daily);
  const previous = last.workerWindow;
  const window = workerRanges(last, now);
  const { from, cut, end, seal, spans } = window;
  if (previous) {
    ensure(
      previous.v === 1 &&
        previous.through === Math.floor(Date.parse(last.capturedAt) / 1000) * 1000 &&
        from <= previous.through &&
        previous.through < end &&
        Date.parse(previous.origin) >= Date.parse(now.plan.periodStart) &&
        Date.parse(previous.origin) < from &&
        metrics.every(
          (k) =>
            count(previous.risk[k]) &&
            count(previous.base.edge[k]) &&
            count(previous.base.sealedReserve[k]),
        ),
      "workers",
    );
    checkTotals(previous.base.workers, previous.base.days);
  }
  const control = "collection-kit-usage-guard";
  const active = (w: WorkerUsage) => w.scriptName === control && w.requestsObserved > 0;
  ensure(
    now.workerRuntime.workers.some(active) && now.workers.some(active) && last.workers.some(active),
    "workers",
  );
  const body = object(await request(env, window.fields, {}));
  ensure(
    body["errors"] == null || (Array.isArray(body["errors"]) && !body["errors"].length),
    "graphql",
  );
  const accounts = object(object(body["data"])["viewer"])["accounts"];
  ensure(Array.isArray(accounts) && accounts.length === 1, "account");
  const data = object(accounts[0]);
  const whole = new Map<string, Totals>(),
    parts = new Map<string, Totals>();
  const read = (name: string, into: Map<string, Totals>) => {
    const span = spans[name];
    ensure(span, "workers");
    return inspect(data[name], span, into, name === "edge");
  };
  const all = read("activity", whole);
  const left = read("prefix", parts);
  const right = read("tail", parts);
  // Require an independently read, recent positive control. Historical
  // totals alone cannot refresh the measurement during an analytics gap.
  const pulse = seal ? read("pulse", new Map()) : right;
  const pulseUsage = aggregateWorkerUsage(pulse.rows);
  ensure((pulseUsage.get(control)?.requestsObserved ?? 0) > 0, "workers");
  const observedDays = new Set(all.rows.map((row) => object(object(row)["dimensions"])["date"]));
  for (let day = Math.floor(from / DAY) * DAY; day < end; day += DAY)
    ensure(observedDays.has(iso(day).slice(0, 10)), "workers");
  ensure(whole.size === parts.size, "workers");
  // Compare raw microseconds. Rounding to milliseconds before combining
  // adjacent windows can turn a single millisecond into two.
  for (const [k, v] of whole)
    ensure(
      v.every((n, i) => n === parts.get(k)?.[i]),
      "workers",
    );
  const fresh = aggregateWorkerUsage(all.rows);
  ensure((fresh.get(control)?.requestsObserved ?? 0) > 0, "workers");
  if (seal)
    for (const [name, counts] of pulse.raw) {
      const tail = right.raw.get(name);
      ensure(tail && counts.every((value, i) => value <= (tail[i] ?? -1)), "workers");
    }
  // A runtime-only script cannot be explained by an old prefix if its
  // activity is wholly inside the independently checked interval.
  if (Date.parse(now.workerRuntime.startedAt) >= from) {
    for (const w of now.workerRuntime.workers)
      ensure(
        !w.requestsObserved || (fresh.get(w.scriptName)?.requestsObserved ?? 0) > 0,
        "workers",
      );
  }
  const boundary = previous ? null : read("edge", new Map());
  const edge = sum([...aggregateWorkerUsage(boundary?.rows ?? []).values()]);
  if (boundary) for (const k of metrics) edge[k] += boundary.reserve[k];
  const base = previous?.base ?? {
    start: from,
    workers: last.workers,
    days: last.daily.map(({ date, workerRequests, workerCpuMs }) => ({
      date,
      workerRequests,
      workerCpuMs,
    })),
    edge,
    sealedReserve: { workerRequests: 0, workerCpuMs: 0 },
  };
  const actual = append(base, all.rows, end);
  const dayMap = new Map(
    now.daily.map((d) => [d.date, { ...d, workerRequests: 0, workerCpuMs: 0 }]),
  );
  for (const d of actual.days)
    dayMap.set(d.date, {
      d1RowsRead: 0,
      d1RowsWritten: 0,
      ...dayMap.get(d.date),
      ...d,
    });
  const daily = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  checkTotals(actual.workers, daily);
  // Do not silently discard a newly seen script from either independent view.
  const ids = new Set(
    actual.workers.filter((w) => w.requestsObserved > 0).map((w) => w.scriptName),
  );
  for (const w of [...now.workers, ...now.workerRuntime.workers])
    ensure(!w.requestsObserved || ids.has(w.scriptName), "workers");
  const scripts = exposure(
    previous?.peaks.scripts ?? [],
    named(last.workers),
    named(budgetView.workers),
    named(actual.workers),
  );
  const dates = exposure(
    previous?.peaks.dates ?? [],
    dated(last.daily),
    dated(budgetView.daily),
    dated(actual.days),
  );
  const risk: Amount = { workerRequests: 0, workerCpuMs: 0 };
  for (const k of metrics) {
    risk[k] = Math.max(scripts.risk[k], dates.risk[k]);
    ensure(count(risk[k]), "projection");
  }
  const stamp = seal ? append(base, left.rows, cut) : base;
  const uncertainty: Amount = { workerCpuMs: 0, workerRequests: 0 };
  // Take the larger allowance per date, script and status. Sampling in a
  // different group in each view must not cancel out. A midnight seal
  // partitions dates, so each group belongs to exactly one side.
  const estimated = new Set([
    ...all.estimates.keys(),
    ...left.estimates.keys(),
    ...right.estimates.keys(),
    ...pulse.estimates.keys(),
  ]);
  for (const id of estimated)
    for (const key of metrics) {
      const extra = Math.max(
        all.estimates.get(id)?.[key] ?? 0,
        (left.estimates.get(id)?.[key] ?? 0) + (right.estimates.get(id)?.[key] ?? 0),
        pulse.estimates.get(id)?.[key] ?? 0,
      );
      uncertainty[key] += extra;
      if (seal && left.raw.has(id)) stamp.sealedReserve[key] += extra;
      ensure(count(uncertainty[key]) && count(stamp.sealedReserve[key]), "projection");
    }
  return {
    ...now,
    daily,
    workers: actual.workers,
    workerWindow: {
      v: 1,
      origin: previous?.origin ?? last.capturedAt,
      through: end,
      base: stamp,
      peaks: { scripts: scripts.peaks, dates: dates.peaks },
      sealedBefore: base.sealedReserve,
      risk,
      sampled: estimated.size + (boundary?.sampled ?? 0),
      uncertainty,
      hours: (end - from) / HOUR,
    },
  };
}

// Monthly preflight, the verified recent runtime rate, and the regular
// baseline projection are all floors. Risk allowances never become usage.
export function workerFloor(
  now: AccountSnapshot,
  raw: D1BudgetEvaluation,
  ordinary: D1BudgetEvaluation,
): Partial<Amount> {
  const marker = now.workerWindow;
  if (!marker) return {};
  const live = now.workerRuntime;
  const width = Date.parse(live.endedAt) - Date.parse(live.startedAt);
  const remaining = Date.parse(now.plan.periodEnd) - Date.parse(now.capturedAt);
  ensure(
    width > 0 && width <= 8 * HOUR && live.endedAt === now.capturedAt && remaining > 0,
    "workers",
  );
  const recent = sum(live.workers),
    observed = sum(now.workers);
  const floor: Amount = { workerRequests: 0, workerCpuMs: 0 };
  for (const key of metrics) {
    const metric = key === "workerRequests" ? "workerRequestsProjected" : "workerCpuMsProjected";
    floor[key] =
      Math.max(
        raw.metrics[metric],
        ordinary.metrics[metric],
        observed[key] + Math.ceil((recent[key] * limits.safetyFactor * remaining) / width),
      ) +
      marker.base.edge[key] +
      marker.risk[key] +
      marker.sealedBefore[key] +
      Math.ceil(
        marker.uncertainty[key] * (1 + (limits.safetyFactor * remaining) / (marker.hours * HOUR)),
      );
    ensure(count(floor[key]), "projection");
  }
  return floor;
}
