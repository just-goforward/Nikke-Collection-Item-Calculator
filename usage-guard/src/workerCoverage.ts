import {
  aggregateWorkerUsage,
  type CloudflarePaidUsageSnapshot as Snapshot,
} from "../../shared/cloudflarePaidUsage.ts";
import { ensure, object } from "./d1Comparison";
import { request } from "./d1Observation";
import type { UsageGuardEnv } from "./types";
import { type AccountSnapshot, measureWorkers } from "./workerWindow";

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString();

// A long adaptive query can omit a script that ran only once. Look up
// absent scripts only, in non-overlapping windows. If an entire historical
// script is no longer available, start a verified account-wide series.
// Never splice partial script results into the new interval.
export async function coverWorkers(
  env: UsageGuardEnv,
  last: AccountSnapshot,
  current: Snapshot,
): Promise<AccountSnapshot> {
  if (last.workerWindow) return measureWorkers(env, last, current);
  const present = new Set(current.workers.map((w) => w.scriptName));
  const absent = last.workers.filter(
    (w) => (w.requestsObserved || w.cpuMsObserved) && !present.has(w.scriptName),
  );
  if (!absent.length) return current;
  const names = new Set(absent.map((w) => w.scriptName));
  ensure(
    names.size <= 6 && [...names].every((name) => /^[a-zA-Z0-9_-]{1,100}$/.test(name)),
    "workers",
  );
  const t = Date.parse(current.capturedAt);
  const from = Date.parse(current.plan.periodStart);
  ensure(t > from && t - from <= 31 * DAY && from % DAY === 0, "window");
  const intervals = [];
  for (let a = from; a < t; a += 5 * DAY)
    intervals.push({ name: `w${intervals.length}`, a, b: Math.min(t, a + 5 * DAY) });
  const fields = intervals
    .map(
      ({ name, a, b }) => `${name}:workersInvocationsAdaptive(limit:1000,
    filter:{datetime_geq:"${iso(a)}",datetime_lt:"${iso(b)}",scriptName_in:${JSON.stringify([...names])}}){
    dimensions{date scriptName status} sum{requests errors cpuTimeUs} quantiles{cpuTimeP95 cpuTimeP99}
  }`,
    )
    .join("\n");
  const response = object(await request(env, fields, {}));
  const errors = response["errors"];
  ensure(errors == null || (Array.isArray(errors) && errors.length === 0), "graphql");
  const accounts = object(object(response["data"])["viewer"])["accounts"];
  ensure(Array.isArray(accounts) && accounts.length === 1, "account");
  const data = object(accounts[0]);
  const seen = new Set<string>();
  const groups: unknown[] = [];
  for (const { name, a, b } of intervals) {
    const rows = data[name];
    ensure(Array.isArray(rows) && rows.length < 1000, "size");
    for (const r of rows) {
      const dims = object(object(r)["dimensions"]);
      const id = dims["scriptName"],
        date = dims["date"];
      ensure(typeof id === "string" && names.has(id), "workers");
      ensure(
        typeof date === "string" &&
          Date.parse(date) >= a &&
          Date.parse(date) < b &&
          iso(Date.parse(date)).slice(0, 10) === date,
        "date",
      );
      const key = JSON.stringify([date, id, dims["status"]]);
      ensure(!seen.has(key), "duplicate");
      seen.add(key);
      groups.push(r);
    }
  }
  const daily = new Map(current.daily.map((d) => [d.date, { ...d }]));
  const recovered = aggregateWorkerUsage(groups, daily);
  if (recovered.size !== absent.length) {
    // A partial lookup cannot establish a new measured total. Keep the
    // larger per-script and per-date estimates for budget decisions only.
    // These names are disjoint from the monthly rows by construction.
    return measureWorkers(env, last, current, {
      workers: [...current.workers, ...recovered.values()],
      daily: [...daily.values()],
    });
  }
  for (const old of absent) {
    const row = recovered.get(old.scriptName);
    ensure(
      row &&
        row.requestsObserved >= old.requestsObserved &&
        row.cpuMsObserved >= old.cpuMsObserved &&
        row.errorsObserved >= old.errorsObserved &&
        row.exceededCpuObserved >= old.exceededCpuObserved,
      "workers",
    );
  }
  return {
    ...current,
    daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    workers: [...current.workers, ...recovered.values()].sort((a, b) =>
      a.scriptName.localeCompare(b.scriptName),
    ),
  };
}
