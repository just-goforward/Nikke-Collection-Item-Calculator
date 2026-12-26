import { WorkerEntrypoint } from "cloudflare:workers";
import { QUOTA_ACTIONS } from "../../shared/d1QuotaEvidence.ts";
import { evaluateUsageGuardStatus, verifyUsageGuardEvidence } from "../../shared/usageGuard.ts";
import { sampledDeferral } from "./recovery";
import type { UsageGuardEnv } from "./types";

// Read one consistent view. A failed run must never masquerade as the last
// accepted measurement. No database, tokens or raw evidence cross this RPC.
export async function readHeartbeatStatus(db: D1Database, now = Date.now()) {
  const row = await db
    .withSession("first-primary")
    .prepare(
      `SELECT s.action, s.observed_at, s.period_start, s.period_end, s.release_pending,
            s.evidence_hash, s.evidence_json, r.status, r.evaluated_action, r.effective_action,
            r.started_at, r.finished_at, r.error_code
       FROM usage_guard_state s LEFT JOIN (
         SELECT status, evaluated_action, effective_action, started_at, finished_at, error_code
           FROM usage_guard_runs
           WHERE started_at=(SELECT max(started_at) FROM usage_guard_runs)
           ORDER BY rowid DESC LIMIT 1
       ) r ON 1=1 WHERE s.singleton_id=1`,
    )
    .first<Record<string, unknown>>();
  if (!row) return null;
  const verified = await verifyUsageGuardEvidence(row);
  if (!Number.isFinite(now)) return null;
  if (evaluateUsageGuardStatus(verified, now).degradationReason === "time_contract_invalid") {
    return { version: 1 as const, timeBlocked: true as const };
  }
  const { action, evidence, observedAt } = verified;
  const pending = row["release_pending"];
  const latest = row["status"];
  const captured = Date.parse(observedAt);
  if (
    captured > now ||
    (pending !== 0 && pending !== 1) ||
    (pending === 1 && action === "normal") ||
    QUOTA_ACTIONS.indexOf(action) < QUOTA_ACTIONS.indexOf(evidence.action) ||
    (latest !== "completed" && latest !== "failure" && latest !== "running")
  )
    return null;
  if (
    latest === "completed" &&
    (row["evaluated_action"] !== evidence.action ||
      row["effective_action"] !== action ||
      !(
        Date.parse(String(row["started_at"])) <= captured &&
        captured <= Date.parse(String(row["finished_at"]))
      ))
  )
    return null;

  return {
    version: 1 as const,
    observedAt,
    // Collector v13 compares unixepoch() seconds. The 45/120 minute stops
    // instead use the exact elapsed time in evaluateUsageGuardStatus().
    pulseStale: Math.floor(now / 1000) - Math.floor(captured / 1000) >= 1800,
    ageSeconds: Math.floor((now - captured) / 1000),
    measured: evidence.action,
    sampledMeasurementDeferred: sampledDeferral(verified, pending, row, now),
    applied: action,
    releasePending: pending === 1,
    latest,
  };
}

export class UsageGuardHeartbeat extends WorkerEntrypoint<UsageGuardEnv> {
  async status() {
    try {
      return await readHeartbeatStatus(this.env.GUARD_DB);
    } catch {
      console.warn(JSON.stringify({ event: "usage_guard_heartbeat_unavailable" }));
      return null;
    }
  }
}
