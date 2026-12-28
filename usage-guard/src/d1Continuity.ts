import {
  checkRecoverySample,
  type CloudflarePaidUsageSnapshot as Snapshot,
  evaluateD1IntervalBudget,
  evaluateD1PreflightBudget,
  type PaidUsageTrace,
  usageTotals,
} from "../../shared/cloudflarePaidUsage.ts";
import { CLOUDFLARE_PAID_THRESHOLDS as limits } from "../../shared/d1QuotaEvidence.ts";
import { sha256Hex, verifyUsageGuardEvidence } from "../../shared/usageGuard.ts";
import {
  ComparisonError,
  countDifferences,
  databaseHistory,
  ensure,
  historical,
  object,
  parseRows,
  primary,
  totals,
} from "./d1Comparison";
import { approvedPair, request, samePlan } from "./d1Observation";
import type { UsageGuardEnv } from "./types";
import { coverWorkers } from "./workerCoverage";
import { type AccountSnapshot, workerFloor } from "./workerWindow";
import {
  incident,
  incidentParts,
  inIncidentPeriod,
  onlyKnownSample,
  proofFields,
  verifyProof,
} from "./dec26Staging";

const DAY = 86_400_000;
const SIX_HOURS = DAY / 4;
const CADENCE = 15 * 60_000;
const SCHEDULER_DRIFT = 60_000;
// This tolerance applies only to the spacing of two cron ticks. The actual
// approved rate baseline must still be at least a full 30 minutes old.
const SECOND_SLOT_AGE = 2 * CADENCE - SCHEDULER_DRIFT;
const second = (t: number) => Math.floor(t / 1000) * 1000;
const stamp = (t: number) => `${new Date(t).toISOString().slice(0, 19)}Z`;
type Portion = ReturnType<typeof totals>;
type Metric = "read" | "written";
type Pair = { read: number; written: number };
type Stamp = {
  v: 1;
  origin: string;
  retired: string[];
  reserved: Pair;
  at: string;
  days: [string, number, number][];
  databases: [string, number, number][];
};
type Measured = AccountSnapshot & {
  d1Interval?: {
    parent: string;
    start: Stamp;
    raw: Pair;
    priorAdjustment: Pair;
    incident?: typeof incident;
  };
};
type Stored = Record<string, unknown> & {
  snapshot_json: string;
  snapshot_hash: string;
  captured_at: string;
  observed_at: string;
  action: string;
  release_pending: number;
  approved: number;
};
const entries = (rows: Map<string, Pair>): [string, number, number][] =>
  Array.from(rows, ([k, v]) => [k, v.read, v.written]);

// Only preserve a retired database when two prior approved readings agree.
// A zero for a rare write can come from sampling. The source must still be
// present in BOTH monthly reads, and absent from the entire recent interval.
async function stampFrom(
  db: D1Database,
  last: Snapshot,
  catalog: ReadonlyMap<string, string>,
): Promise<Stamp> {
  const h = historical(last);
  let retired: string[] = [];
  if ([...h.db.keys()].some((id) => !catalog.has(id))) {
    const row = await db
      .prepare(
        `SELECT p.snapshot_json,p.snapshot_hash,p.captured_at
         FROM usage_guard_snapshots p WHERE p.period_start=? AND p.captured_at BETWEEN ? AND ?
           AND EXISTS (SELECT 1 FROM usage_guard_runs r
             WHERE r.started_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',p.captured_at,'-5 minutes') AND p.captured_at
               AND r.finished_at=p.created_at AND r.status='completed' AND r.effective_action='normal')
         ORDER BY p.captured_at DESC LIMIT 1`,
      )
      .bind(
        last.plan.periodStart,
        new Date(Date.parse(last.capturedAt) - SIX_HOURS).toISOString(),
        new Date(Date.parse(last.capturedAt) - 1_800_000).toISOString(),
      )
      .first<Stored>();
    ensure(
      row &&
        row.snapshot_json.length <= 196608 &&
        (await sha256Hex(row.snapshot_json)) === row.snapshot_hash,
      "archive",
    );
    const prior = JSON.parse(row.snapshot_json) as Snapshot;
    ensure(samePlan(last, prior) && prior.capturedAt === row.captured_at, "archive");
    retired = [...databaseHistory(catalog, historical(prior), h, last.capturedAt).retired.keys()];
  }
  return {
    v: 1,
    origin: last.capturedAt,
    reserved: { read: 0, written: 0 },
    retired,
    at: last.capturedAt,
    days: entries(h.daily),
    databases: entries(h.db),
  };
}
function unpack(entries: Stamp["days"]) {
  const m = new Map<string, Pair>();
  for (const [key, read, written] of entries) {
    ensure(
      typeof key === "string" &&
        key.length > 0 &&
        !m.has(key) &&
        Number.isSafeInteger(read) &&
        read >= 0 &&
        Number.isSafeInteger(written) &&
        written >= 0,
      "anchor",
    );
    m.set(key, { read, written });
  }
  return m;
}
type Span = readonly [number, number];
type Window = {
  before: Span;
  middle: Span;
  recent: Span;
  suffix: Span;
  whole: Span;
  pre?: Span;
  tail?: Span;
};

export function intervalWindow(
  cut: string,
  now: string,
  periodStart: string,
  periodEnd: string,
): Window {
  const at = Date.parse(cut),
    end = second(Date.parse(now)),
    start = second(at);
  const day = Math.floor(start / DAY) * DAY;
  const pivot = end - SIX_HOURS;
  ensure(
    start > day &&
      day >= Date.parse(periodStart) &&
      pivot >= Date.parse(periodStart) &&
      end - start >= SECOND_SLOT_AGE &&
      end < Date.parse(periodEnd) &&
      // Bound the data actually queried, independently of days remaining.
      end - day <= 14 * DAY &&
      Date.parse(now) < Date.parse(periodEnd),
    "window",
  );
  const main: Window = {
    before: [day, start],
    middle: [start, pivot],
    recent: [pivot, end],
    suffix: [start, end],
    whole: [day, end],
  };
  if (pivot - start >= 5 * 60_000) return main;

  // The last approval can be inside the trailing six hours. Keep exactly
  // that full rate window and independently re-sum it and the new usage.
  // Splitting BOTH at the same midpoint avoids a tiny/empty sliver if
  // scheduler jitter puts the approval precisely on the six-hour boundary.
  const mid = second(start + (end - start) / 2);
  ensure(pivot < mid && start < mid && mid < end, "window");
  return { ...main, middle: [start, mid], pre: [pivot, mid], tail: [mid, end] };
}
// On the single retry, partition the long, overlapping reads independently.
// Keep the endpoint, the anchor and the six-hour rate window unchanged.
// Short windows already have two separate cuts and need no further aliases.
type Piece = readonly [string, Span];
function intervalPlan(w: Window, retry: boolean, edges: boolean) {
  const plan = new Map<keyof Window, Piece[]>();
  const boundaries = Object.values(w).flat();
  const margin = 5 * 60_000;
  for (const key of Object.keys(w) as (keyof Window)[]) {
    const span = w[key];
    ensure(span, "window");
    const [a, b] = span;
    plan.set(key, [[key, span]]);
    if (!retry || w.tail || b - a <= 8 * 3_600_000 ||
        (key !== "middle" && key !== "suffix" && key !== "whole")) continue;
    for (const step of [0, 1, -1, 2, -2, 3, -3, 4, -4]) {
      const cut = second((a + b) / 2) + step * margin;
      if (cut <= a || cut >= b || Math.min(cut % DAY, DAY - cut % DAY) < margin ||
          boundaries.some(t => Math.abs(t - cut) < margin)) continue;
      boundaries.push(cut);
      plan.set(key, [[`${key}0`, [a, cut]], [`${key}1`, [cut, b]]]);
      break;
    }
  }
  if (edges) {
    for (const [key, fragments] of plan) {
      plan.set(key, fragments.flatMap(([alias, span]) => {
        const parts = incidentParts(span, retry ? 1 : 0);
        return parts.map((part, i) => [parts.length === 1 ? alias : `${alias}_${i}`, part] as const);
      }));
    }
  }
  return plan;
}
export function intervalFields(w: Window, retry = false, edges = false) {
  return [...intervalPlan(w, retry, edges).values()].flat()
    .map(
      ([name, [from, to]]) =>
        name +
        ': d1AnalyticsAdaptiveGroups(limit: 1000, filter: {datetime_geq:"' +
        stamp(from) +
        '", datetime_lt:"' +
        stamp(to) +
        '"}) { dimensions {date databaseId} sum {rowsRead rowsWritten} avg {sampleInterval} }',
    )
    .join("\n");
}
// Only include the names of our own query fields and the number of affected
// groups. Upstream data, database names and IDs never enter the alert path.
class SampledIntervals extends ComparisonError {
  readonly groups: Partial<Record<keyof Window, number>>;
  constructor(groups: Partial<Record<keyof Window, number>>) {
    super("sampled");
    this.groups = groups;
  }
}

export function verifyIntervals(body: unknown, w: Window, catalog: ReadonlyMap<string, string>, retry = false) {
  const read = inspectIntervals(body, w, catalog, retry, false);
  if (read.error) throw read.error;
  return read.result;
}

function inspectIntervals(body: unknown, w: Window, catalog: ReadonlyMap<string, string>, retry: boolean, investigate: boolean, edges = false) {
  const obj = object(body);
  ensure(
    obj["errors"] === undefined ||
      obj["errors"] === null ||
      (Array.isArray(obj["errors"]) && !obj["errors"].length),
    "graphql",
  );
  const accounts = object(object(obj["data"])["viewer"])["accounts"];
  ensure(Array.isArray(accounts) && accounts.length === 1, "account");
  const results = object(accounts[0]);
  const plan = intervalPlan(w, retry, edges);
  const quality = { groups: 0, sampled: 0, tenfold: 0, maxInterval: 0 };
  const sampled: Partial<Record<keyof Window, number>> = {};
  let scoped = investigate;
  function read(name: keyof Window, into: Portion[]) {
    const pieces = plan.get(name);
    ensure(pieces, "window");
    const part = totals();
    const prior = quality.sampled;
    for (const [alias, [a, b]] of pieces) {
      const rows = results[alias];
      ensure(Array.isArray(rows) && rows.length < 1000, "size");
      // A missing day in one half must not be masked by the other half.
      const piece = pieces.length === 1 ? part : totals();
      parseRows(rows, a, b, catalog, piece === part ? [...into, part] : [...into, part, piece], quality);
      if (scoped && !onlyKnownSample(rows, [a, b])) scoped = false;
      for (let t = Math.floor(a / DAY) * DAY; t < b; t += DAY)
        ensure(piece.daily.has(stamp(t).slice(0, 10)), "gap");
    }
    if (quality.sampled > prior) sampled[name] = quality.sampled - prior;
    return part;
  }
  const added = totals(),
    all = totals();
  const before = read("before", [all]);
  const middle = read("middle", [added, all]);
  let recent: Portion;
  let rate: Portion | undefined;
  if (w.pre || w.tail) {
    rate = totals();
    read("pre", [rate]);
    read("tail", [rate, added, all]);
    recent = read("recent", []);
  } else {
    recent = read("recent", [added, all]);
  }
  const suffix = read("suffix", []);
  const whole = read("whole", []);
  // Inspect every part for malformed, duplicate or missing records first.
  const error = quality.sampled ? new SampledIntervals(sampled) : null;
  const consistent =
    (!rate || !countDifferences(recent.keys, rate.keys)) &&
      !countDifferences(suffix.keys, added.keys) &&
      !countDifferences(whole.keys, all.keys);
  if (!error) ensure(consistent, "mismatch");
  return { result: { before, middle, recent, suffix, whole }, error, scoped: scoped && consistent };
}

async function verifyOrRecheck(
  env: UsageGuardEnv,
  first: unknown,
  window: Window,
  catalog: ReadonlyMap<string, string>,
  began: number,
  investigate: boolean,
  edges: boolean,
) {
  const verify = (body: unknown, attempt: 1 | 2) => {
    const read = inspectIntervals(body, window, catalog, attempt === 2, investigate, edges);
    if (read.error)
      console.warn(JSON.stringify({ event: "usage_guard_interval_sampled", attempt, groups: read.error.groups }));
    return read;
  };
  const original = verify(first, 1);
  if (!original.error) return { ...original.result, estimated: false };
  const firstElapsed = Date.now() - began;
  if (firstElapsed < 0 || firstElapsed > 24_000) throw original.error;
  await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  const elapsed = Date.now() - began;
  ensure(elapsed >= 0 && elapsed <= 26_000, "budget");
  // The full second response must stand on its own. No merging, averaging,
  // rolling forward the cutoff, or re-reading the monthly rate baseline.
  const secondRead = await request(env, intervalFields(window, true, edges), {});
  const checked = verify(secondRead, 2);
  if (checked.error) {
    if (!original.scoped || !checked.scoped || Date.now() - began > 29_000)
      throw checked.error;
    for (const k of ["before", "middle", "recent", "suffix", "whole"] as const)
      ensure(!countDifferences(original.result[k].keys, checked.result[k].keys), "mismatch");
    const proof = await request(env, proofFields(window.whole, edges), {});
    verifyProof(proof, window.whole, catalog, checked.result.whole, edges);
    console.info(JSON.stringify({ event: "usage_guard_isolated_estimate", ...incident }));
    return { ...checked.result, estimated: true };
  }
  console.info(JSON.stringify({ event: "usage_guard_interval_recheck_verified" }));
  return { ...checked.result, estimated: false };
}

export async function intervalState(db: D1Database, current: Snapshot, bootstrap = false) {
  // A failed or superseded batch must never provide a starting point. A
  // continuation always reads the exact snapshot named by the accepted state.
  const row = await db
    .prepare(
      `SELECT s.action, s.observed_at, s.period_start, s.period_end, s.release_pending,
       s.evidence_json,s.evidence_hash,p.captured_at,p.snapshot_json,p.snapshot_hash,
       EXISTS (SELECT 1 FROM usage_guard_runs r
         WHERE r.started_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',s.observed_at,'-5 minutes') AND s.observed_at AND r.finished_at=p.created_at
          AND r.status='completed' AND r.effective_action=s.action) AS approved
     FROM usage_guard_state s LEFT JOIN usage_guard_snapshots p
       ON p.captured_at=s.observed_at AND p.period_start=s.period_start AND p.period_end=s.period_end
     WHERE s.singleton_id=1 AND s.period_start=?1
       AND (json_type(p.snapshot_json,'$.d1Interval') IS NOT NULL
         OR json_type(p.snapshot_json,'$.workerWindow') IS NOT NULL
         OR (?2=1 AND s.observed_at<=?3)
         OR (s.release_pending=0 AND EXISTS (
           SELECT 1 FROM json_each(p.snapshot_json,'$.workers') w
           WHERE (json_extract(w.value,'$.requestsObserved')>0 OR json_extract(w.value,'$.cpuMsObserved')>0)
             AND json_extract(w.value,'$.scriptName') NOT IN (SELECT value FROM json_each(?4))
         )))
     LIMIT 1`,
    )
    .bind(
      current.plan.periodStart,
      bootstrap ? 1 : 0,
      new Date(Date.parse(current.capturedAt) - SECOND_SLOT_AGE).toISOString(),
      JSON.stringify(
        current.workers
          .filter((w) => w.requestsObserved || w.cpuMsObserved)
          .map((w) => w.scriptName),
      ),
    )
    .first<Stored>();
  if (!row) return null;
  ensure(
    row.snapshot_json &&
      row.snapshot_json.length <= 196608 &&
      row.approved === 1 &&
      row.release_pending === 0,
    "state",
  );
  const [old, hash] = await Promise.all([
    verifyUsageGuardEvidence(row),
    sha256Hex(row.snapshot_json),
  ]);
  ensure(hash === row.snapshot_hash, "hash");
  const last = JSON.parse(row.snapshot_json) as Measured;
  ensure(
    samePlan(current, last) &&
      last.capturedAt === old.observedAt &&
      last.capturedAt === row.captured_at &&
      Date.parse(current.capturedAt) > Date.parse(last.capturedAt),
    "state",
  );
  ensure(
    last.workers.length === old.evidence.workers.length &&
      old.evidence.workers.every((w, i) =>
        (Object.keys(w) as (keyof typeof w)[]).every((k) => w[k] === last.workers[i]?.[k]),
      ),
    "anchor",
  );
  const usage = usageTotals(last);
  for (const key of Object.keys(usage) as (keyof typeof usage)[])
    ensure(usage[key] === old.evidence.usage[key], "anchor");
  if (Object.hasOwn(last, "d1Interval")) ensure(last.d1Interval?.start?.v === 1, "anchor");
  if (Object.hasOwn(last, "workerWindow")) ensure(last.workerWindow?.v === 1, "anchor");
  return { last, old };
}
type Context = NonNullable<Awaited<ReturnType<typeof intervalState>>>;

// A failed slot is only a timing signal. Do not use any reading from it.
// Revalidate the ordinary rate baseline and the latest approval, then
// independently verify the current pair and the complete six-hour rate.
async function verifyEarlySlot(
  env: UsageGuardEnv,
  current: Snapshot,
  last: Snapshot,
  baseline: Snapshot,
  scheduledAt: number,
) {
  const t = Date.parse(current.capturedAt);
  const b = Date.parse(baseline.capturedAt);
  const l = Date.parse(last.capturedAt);
  const slot = scheduledAt - CADENCE;
  ensure(
    scheduledAt <= t &&
      t - scheduledAt < SCHEDULER_DRIFT &&
      t - b >= limits.burnInMinutes * 60_000 &&
      t - b <= SIX_HOURS &&
      b <= l &&
      t - l >= SECOND_SLOT_AGE &&
      l < slot &&
      samePlan(current, baseline),
    "baseline",
  );
  const prev = await env.GUARD_DB.prepare(
    `SELECT 1 AS ok FROM usage_guard_runs WHERE deployment_sha=?1 AND scheduled_at=?2
       AND started_at BETWEEN ?2 AND ?3 AND finished_at BETWEEN started_at AND ?3
       AND status='failure' AND error_code='cloudflare_paid_counter_regression' LIMIT 1`,
  )
    .bind(env.DEPLOY_SHA, new Date(slot).toISOString(), current.capturedAt)
    .first<{ ok: number }>();
  ensure(prev?.ok === 1, "slot");
  const pair = await approvedPair(env.GUARD_DB, current, baseline, false);
  ensure(pair.expected === last.capturedAt && !("d1Interval" in baseline), "baseline");
}

// Recheck every non-D1 counter and coverage condition, even when the
// 30-minute rate baseline expired. No previous clock is ever advanced here.
export async function measureInterval(
  env: UsageGuardEnv,
  current: Snapshot,
  baseline: Snapshot | null,
  state: Context,
  trace: PaidUsageTrace,
  scheduledAt?: number,
) {
  const { last, old } = state;
  const initial = !last.d1Interval;
  if (initial) {
    ensure(old.action === "normal" && old.evidence.action === "normal", "action");
    if (baseline) {
      ensure(scheduledAt !== undefined, "slot");
      await verifyEarlySlot(env, current, last, baseline, scheduledAt);
    } else {
      ensure(Date.parse(current.capturedAt) - Date.parse(last.capturedAt) > SIX_HOURS, "baseline");
    }
  }
  ensure(trace.catalog && trace.first && !trace.partial && !trace.transportRetried, "source");
  const { catalog } = trace;
  const start = last.d1Interval?.start ?? (await stampFrom(env.GUARD_DB, last, catalog));
  ensure(start.at <= last.capturedAt && start.origin <= start.at && start.v === 1, "anchor");
  const previous = historical(last);
  const history = databaseHistory(catalog, previous, previous, start.origin);
  ensure(
    history.retired.size === start.retired.length &&
      start.retired.every((id) => history.retired.has(id)),
    "archive",
  );
  const raw = primary(trace.first, current, catalog, history).m;
  const head = historical(current);
  ensure(head.total.read === raw.total.read && head.total.written === raw.total.written, "source");
  if (initial) {
    ensure(trace.second, "retry");
    const retry = primary(trace.second, current, catalog, history).m;
    ensure(!countDifferences(raw.keys, retry.keys), "retry");
    ensure(
      raw.total.read < previous.total.read || raw.total.written < previous.total.written,
      "regression",
    );
  }
  const days = unpack(start.days),
    dbs = unpack(start.databases);
  const cutoff = start.at.slice(0, 10);
  const prevDay = days.get(cutoff);
  ensure(prevDay && days.size > 1 && dbs.size > 0, "anchor");
  for (const [key, value] of days) {
    ensure(
      key >= current.plan.periodStart.slice(0, 10) && key <= cutoff && head.daily.has(key),
      "day",
    );
    const was = previous.daily.get(key);
    ensure(was && was.read >= value.read && was.written >= value.written, "history");
  }
  for (const [id, value] of dbs) {
    const was = previous.db.get(id);
    const monthly = head.db.get(id);
    ensure(was && was.read >= value.read && was.written >= value.written && monthly, "history");
    if (history.retired.has(id)) {
      ensure(raw.db.has(id) && was.read === value.read && was.written === value.written, "archive");
      continue;
    }
    // Live sources cannot disappear, even from a sampled monthly read.
    ensure(
      (value.read === 0 || monthly.read > 0) && (value.written === 0 || monthly.written > 0),
      "coverage",
    );
  }
  const window = intervalWindow(
    start.at,
    current.capturedAt,
    current.plan.periodStart,
    current.plan.periodEnd,
  );
  const began = Date.parse(current.capturedAt);
  ensure(Date.now() >= began && Date.now() - began < 30_000, "budget");
  const eligible = !initial && inIncidentPeriod(current);
  const investigate = eligible && old.action === "normal" && old.evidence.action === "normal" &&
    window.whole[0] < Date.parse(incident.at) && window.whole[1] > Date.parse(incident.at) + 1000;
  const edges = investigate && last.d1Interval?.incident?.at === incident.at;
  const [body, full] = await Promise.all([
    request(env, intervalFields(window, false, edges), {}),
    coverWorkers(env, last, current),
  ]);
  const { before, middle, recent, suffix, whole, estimated } = await verifyOrRecheck(
    env, body, window, catalog, began, investigate, edges,
  );
  const reserved = eligible && (estimated || last.d1Interval?.incident !== undefined);
  const adjustment = {
    read: before.total.read - prevDay.read,
    written: before.total.written - prevDay.written,
  };
  ensure(adjustment.read >= 0 && adjustment.written >= 0, "prefix");
  const zero = { read: 0, written: 0 };
  const add = (a: Pair = zero, b: Pair = zero) => ({
    read: a.read + b.read,
    written: a.written + b.written,
  });
  // Retain at least six hours of overlap. A query over many days may be
  // sampled again, so seal the re-verified older part at most once per UTC
  // day, and only after crossing midnight by at least three hours.
  const pivot = window.recent[0];
  const carry = add(start.reserved, adjustment);
  let next = start;
  if (
    !window.tail &&
    pivot - window.suffix[0] >= 3 * SIX_HOURS &&
    pivot % DAY >= SIX_HOURS / 2 &&
    stamp(pivot).slice(0, 10) > cutoff
  ) {
    function append(prefix: Map<string, Pair>, tail: Map<string, Pair>) {
      const m = new Map(prefix);
      for (const [id, n] of tail) m.set(id, add(m.get(id), n));
      return entries(m);
    }
    next = {
      ...start,
      at: new Date(pivot).toISOString(),
      reserved: carry,
      days: append(days, middle.daily),
      databases: append(dbs, middle.db),
    };
  }
  const dayMap = new Map(full.daily.map((d) => [d.date, d]));
  for (const date of suffix.daily.keys()) {
    if (!dayMap.has(date))
      dayMap.set(date, {
        date,
        workerRequests: 0,
        workerCpuMs: 0,
        d1RowsRead: 0,
        d1RowsWritten: 0,
      });
  }
  const snapshot: Measured = {
    ...full,
    d1Interval: {
      parent: old.evidenceHash,
      start: next,
      raw: raw.total,
      priorAdjustment: adjustment,
      ...(reserved ? { incident } : {}),
    },
    databases: current.databases.map((d) => {
      const n = add(dbs.get(d.databaseId), suffix.db.get(d.databaseId));
      return { ...d, rowsReadObserved: n.read, rowsWrittenObserved: n.written };
    }),
    daily: [...dayMap.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => {
        const n = add(days.get(d.date), suffix.daily.get(d.date));
        return { ...d, d1RowsRead: n.read, d1RowsWritten: n.written };
      }),
  };
  const measured = historical(snapshot);
  for (const [id, count] of suffix.db) {
    const row = measured.db.get(id);
    ensure(row && row.read >= count.read && row.written >= count.written, "catalog");
  }
  for (const [key, was] of previous.daily) {
    const now = measured.daily.get(key);
    ensure(now && now.read >= was.read && now.written >= was.written, "continuity");
  }
  for (const [id, was] of previous.db) {
    const now = measured.db.get(id);
    ensure(now && now.read >= was.read && now.written >= was.written, "continuity");
  }
  checkRecoverySample(old.evidence, snapshot);
  const monthly = evaluateD1PreflightBudget(current);
  // Late arrivals before the original cut cannot safely be assigned to a DB.
  // Reserve all positive date and DB revisions in the risk estimate, never
  // report them as measured rows. Do not net different historical days.
  const remaining = (Date.parse(current.plan.periodEnd) - began) / DAY;
  function reserve(field: Metric) {
    function increases(a: Map<string, Pair>, b: Map<string, Pair>) {
      let n = 0;
      for (const [key, value] of a) n += Math.max(0, value[field] - (b.get(key)?.[field] ?? 0));
      return n;
    }
    const risk = Math.max(
      increases(raw.daily, measured.daily),
      increases(raw.db, measured.db),
      carry[field],
    );
    const observed = measured.total[field] + risk;
    const rate = Math.max(
      recent.total[field] * 4,
      ...[...whole.daily.values()].map((p) => p[field]),
    );
    const result = Math.ceil(observed + rate * limits.safetyFactor * remaining);
    ensure(Number.isSafeInteger(result), "projection");
    return result;
  }
  const ordinary = evaluateD1IntervalBudget(snapshot, baseline, {
    d1RowsRead: Math.max(monthly.metrics.d1RowsReadProjected, reserve("read")),
    d1RowsWritten: Math.max(monthly.metrics.d1RowsWrittenProjected, reserve("written")),
  });
  // Add the uncertainty exactly once above every existing safety floor,
  // even after the timestamp rotates out. Never report it as observed usage.
  const evaluation =
    reserved || snapshot.workerWindow
      ? evaluateD1IntervalBudget(snapshot, baseline, {
          ...workerFloor(snapshot, monthly, ordinary),
          d1RowsRead: ordinary.metrics.d1RowsReadProjected + (reserved ? incident.reserveRead : 0),
          d1RowsWritten:
            ordinary.metrics.d1RowsWrittenProjected + (reserved ? incident.reserveWritten : 0),
        })
      : ordinary;
  ensure(Date.now() - began < 35_000, "budget");
  const same = await env.GUARD_DB.prepare(
    "SELECT 1 AS ok FROM usage_guard_state WHERE singleton_id=1 AND observed_at=? AND evidence_hash=? AND action=? AND release_pending=0",
  )
    .bind(old.observedAt, old.evidenceHash, old.action)
    .first<{ ok: number }>();
  ensure(same?.ok === 1, "state");
  console.info(
    JSON.stringify({
      event: "usage_guard_metered_interval",
      initial,
      from: start.at,
      through: current.capturedAt,
      measured: measured.total,
      monthly: raw.total,
      added: suffix.total,
      late: adjustment,
      workerCut: snapshot.workerWindow?.base.start,
      workerRisk: snapshot.workerWindow?.risk,
      sampledWorkers: snapshot.workerWindow?.sampled,
      recent: recent.total,
      action: evaluation.action,
    }),
  );
  return { snapshot, evaluation };
}
