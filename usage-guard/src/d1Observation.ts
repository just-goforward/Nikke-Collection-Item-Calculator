import { readBoundedBytes } from "../../shared/boundedHttp.ts";
import {
  type CloudflarePaidUsageSnapshot as Snapshot,
  type PaidUsageTrace,
  usageTotals,
} from "../../shared/cloudflarePaidUsage.ts";
import type { D1QuotaEvidence } from "../../shared/d1QuotaEvidence.ts";
import { sha256Hex } from "../../shared/usageGuard.ts";
import {
  compare,
  ComparisonError,
  databaseHistory,
  ensure,
  historical,
  isControl,
  primary,
  revisions,
  shadowFields,
  splitWindow,
} from "./d1Comparison";
import type { StoredSnapshot, UsageGuardEnv } from "./types";

export type D1Observation = {
  scheduledAt: number;
  source: PaidUsageTrace;
  anchor?: {
    baseline: Snapshot | null;
    floor: D1QuotaEvidence | null;
    initial: Snapshot;
  };
  rowsOnly?: boolean;
  outcome?: "regression" | "normal";
};

// The account currently has 13 databases. Skip extra work if either original
// result grows far past one month of 13 daily groups.
const PRIMARY_GROUP_LIMIT = 1200;
const BODY_LIMIT = 192 * 1024;
const BUDGET_MS = 20_000;
const TIMEOUT_MS = 4_000;
const validTime = (at: string) =>
  Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === at;

export function samePlan(current: Snapshot, other: Snapshot) {
  return (
    other.version === 2 &&
    other.source === current.source &&
    other.accountId === current.accountId &&
    other.plan.periodStart === current.plan.periodStart &&
    other.plan.periodEnd === current.plan.periodEnd &&
    other.plan.subscriptionId === current.plan.subscriptionId &&
    other.plan.ratePlanId === current.plan.ratePlanId &&
    other.plan.verified === true
  );
}

// A snapshot is inserted even for a rejected observation. Require the run
// decision made in the same batch (same finish time) for BOTH B and L.
// The latest snapshot preceding T must be unambiguous. Never walk past an
// unverified snapshot to pick an easier reference. No state is written here.
export async function approvedPair(
  db: D1Database,
  initial: Snapshot,
  baseline: Snapshot,
  control: boolean,
) {
  const earliest = new Date(Date.parse(baseline.capturedAt) - 300_000).toISOString();
  const row = await db
    .prepare(
      `WITH latest AS (
       SELECT snapshot_json, snapshot_hash, captured_at, created_at, period_end
       FROM usage_guard_snapshots
       WHERE period_start=?1 AND captured_at>=?2 AND captured_at<?3
       ORDER BY captured_at DESC LIMIT 1
     )
     SELECT l.snapshot_json, l.snapshot_hash, l.captured_at, g.observed_at, b.snapshot_hash AS base_hash
     FROM latest l JOIN usage_guard_state g ON g.singleton_id=1
     JOIN usage_guard_snapshots b ON b.period_start=?1 AND b.captured_at=?2
     WHERE g.action='normal' AND g.release_pending=0
       AND g.period_start=?1 AND g.period_end=?4 AND l.period_end=?4 AND b.period_end=?4
       AND length(l.snapshot_json)<=196608
       AND EXISTS (
         SELECT 1 FROM usage_guard_runs r WHERE r.started_at BETWEEN ?5 AND b.captured_at
           AND r.finished_at=b.created_at AND r.status='completed' AND r.effective_action='normal'
       )
       AND EXISTS (
         SELECT 1 FROM usage_guard_runs r WHERE r.started_at BETWEEN ?5 AND l.captured_at
           AND r.finished_at=l.created_at AND r.status='completed' AND r.effective_action='normal'
       ) LIMIT 1`,
    )
    .bind(
      initial.plan.periodStart,
      baseline.capturedAt,
      initial.capturedAt,
      initial.plan.periodEnd,
      earliest,
    )
    .first<StoredSnapshot & { observed_at: string; base_hash: string }>();
  ensure(row && row.observed_at === (control ? initial.capturedAt : row.captured_at), "state");
  const [baseHash, lastHash] = await Promise.all([
    sha256Hex(JSON.stringify(baseline)),
    sha256Hex(row.snapshot_json),
  ]);
  ensure(baseHash === row.base_hash && lastHash === row.snapshot_hash, "hash");
  const last = JSON.parse(row.snapshot_json) as Snapshot;
  ensure(
    samePlan(initial, last) && validTime(last.capturedAt) && last.capturedAt === row.captured_at,
    "latest",
  );
  return { last, expected: row.observed_at };
}

async function stillCurrent(db: D1Database, snapshot: Snapshot, expected: string) {
  const row = await db
    .prepare(
      `SELECT 1 AS ok FROM usage_guard_state WHERE singleton_id=1 AND action='normal'
       AND release_pending=0 AND period_start=? AND period_end=? AND observed_at=?`,
    )
    .bind(snapshot.plan.periodStart, snapshot.plan.periodEnd, expected)
    .first<{ ok: number }>();
  return row?.ok === 1;
}

// Normal runs outside the pre-selected slots incur no I/O. Look for a
// reduction in an already closed day or an active database that disappeared.
function anomaly(current: Snapshot, baseline: Snapshot) {
  const daily = new Map(current.daily.map((d) => [d.date, d]));
  const closed = baseline.capturedAt.slice(0, 10);
  let changed = 0;
  for (const old of baseline.daily) {
    if (old.date >= closed) continue;
    const day = daily.get(old.date);
    if ((day?.d1RowsRead ?? 0) < old.d1RowsRead || (day?.d1RowsWritten ?? 0) < old.d1RowsWritten)
      changed++;
  }
  const db = new Map(current.databases.map((d) => [d.databaseId, d]));
  const missing = baseline.databases.filter((old) => {
    const d = db.get(old.databaseId);
    return (
      (old.rowsReadObserved > 0 && !d?.rowsReadObserved) ||
      (old.rowsWrittenObserved > 0 && !d?.rowsWrittenObserved)
    );
  }).length;
  return { changed, missing };
}

export async function request(env: UsageGuardEnv, fields: string, log: Record<string, unknown>) {
  const began = Date.now();
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      redirect: "manual",
      signal,
      headers: {
        authorization: `Bearer ${env.CLOUDFLARE_D1_ANALYTICS_TOKEN}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        query: `query UsageGuardD1Shadow($accountTag: string!) {
          viewer { accounts(filter: { accountTag: $accountTag }) { ${fields} } }
        }`,
        variables: { accountTag: env.CLOUDFLARE_ACCOUNT_ID },
      }),
    });
    log["http"] = response.status;
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new ComparisonError("http");
    }
    const bytes = await readBoundedBytes(response, BODY_LIMIT, "shadow_size");
    log["bytes"] = bytes.byteLength;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (e) {
    if (e instanceof ComparisonError) throw e;
    throw new ComparisonError(
      signal.aborted
        ? "timeout"
        : e instanceof Error && e.message === "shadow_size"
          ? "size"
          : "response",
    );
  } finally {
    log["ms"] = Math.max(0, Date.now() - began);
  }
}

export async function observeD1(env: UsageGuardEnv, observation: D1Observation): Promise<void> {
  const { anchor, source, outcome, rowsOnly, scheduledAt } = observation;
  if (!outcome || !anchor) return;
  const { baseline, floor, initial } = anchor;
  const control = outcome === "normal";
  const log: Record<string, unknown> = {
    event: "usage_guard_d1_shadow",
    kind: control ? "control" : "regression",
    observedAt: initial.capturedAt,
    status: "skipped",
  };
  if (control && !isControl(scheduledAt)) {
    if (baseline && rowsOnly === undefined) {
      const { changed, missing } = anomaly(initial, baseline);
      if (changed || missing)
        console.info(
          JSON.stringify({
            event: "usage_guard_d1_history",
            observedAt: initial.capturedAt,
            changed,
            missing,
          }),
        );
    }
    return;
  }
  try {
    ensure(baseline && validTime(baseline.capturedAt) && samePlan(initial, baseline), "baseline");
    log["baselineAt"] = baseline.capturedAt;
    ensure(control ? rowsOnly === undefined : rowsOnly && source.second, "retry");
    ensure(!source.transportRetried && !source.partial, "transport");
    ensure(
      source.catalog &&
        source.first &&
        source.first.rows.length < PRIMARY_GROUP_LIMIT &&
        (source.second?.rows.length ?? 0) < PRIMARY_GROUP_LIMIT,
      "primary",
    );
    const base = historical(baseline);
    log["primaryGroups"] = source.first.rows.length;
    log["recheckGroups"] = source.second?.rows.length;
    const clock = Date.parse(initial.capturedAt);
    const hasTime = () => Date.now() >= clock && Date.now() - clock <= BUDGET_MS - TIMEOUT_MS;
    ensure(hasTime(), "budget");
    const { last, expected } = await approvedPair(
      env.GUARD_DB, initial, baseline, control,
    );
    ensure(!floor || floor.observedAt === last.capturedAt, "floor");
    log["latestAt"] = last.capturedAt;
    const latest = historical(last);
    const history = databaseHistory(source.catalog, base, latest, baseline.capturedAt);
    log["historicalDatabases"] = history.retired.size;
    const first = primary(source.first, initial, source.catalog, history);
    log["first"] = first.summary;
    const attempts = [first.m];
    if (source.second) {
      const next = primary(source.second, initial, source.catalog, history);
      log["second"] = next.summary;
      attempts.push(next.m);
    }
    const below = (n: typeof base.total) =>
      attempts.every((a) => a.total.read < n.read || a.total.written < n.written);
    // A second read may be below the first but still above both anchors.
    if (!control)
      ensure(
        below(base.total) ||
          (floor &&
            below({
              read: floor.usage.d1RowsRead,
              written: floor.usage.d1RowsWritten,
            })),
        "recovered",
      );
    // The production rule compares against L only after its warning age.
    // For this experiment exclude mixed regressions even before then.
    const current = usageTotals(initial);
    for (const old of [baseline, last]) {
      const n = usageTotals(old);
      ensure(
        current.workerRequests >= n.workerRequests &&
          current.workerCpuMs >= n.workerCpuMs &&
          current.d1StorageBytes >= n.d1StorageBytes,
        "mixed",
      );
    }
    log["vsLatest"] = attempts.map((a) => revisions(a, latest, last.capturedAt));
    const window = splitWindow(
      initial.plan.periodStart,
      initial.plan.periodEnd,
      baseline.capturedAt,
      last.capturedAt,
      initial.capturedAt,
    );
    ensure(hasTime(), "budget");
    log["status"] = "unavailable";
    const body = await request(env, shadowFields(window), log);
    const result = compare(body, window, source.catalog, base, latest, attempts);
    ensure(Date.now() - clock <= BUDGET_MS, "budget");
    ensure(await stillCurrent(env.GUARD_DB, initial, expected), "superseded");
    Object.assign(log, result);
  } catch (error) {
    // No provider messages, identifiers, response bodies or SQL in events.
    log["reason"] = error instanceof ComparisonError ? error.message : "internal";
  }
  console.info(JSON.stringify(log));
}
