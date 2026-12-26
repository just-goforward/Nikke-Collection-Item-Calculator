import { evaluateUsageGuardStatus, type UsageGuardEvidence } from "../../shared/usageGuard.ts";
import type { UsageGuardEnv } from "./types";

export const SAMPLED = "usage_guard_interval_sampled";

// Public health, the private heartbeat and the native Discord sender share
// this signal. It never changes the run status, accepted time or quota action.
export function sampledDeferral(
  verified: UsageGuardEvidence,
  releasePending: unknown,
  latest: Record<string, unknown> | null,
  now: number,
) {
  if (
    latest?.["status"] !== "failure" ||
    latest["error_code"] !== SAMPLED ||
    latest["effective_action"] !== null ||
    releasePending !== 0 ||
    verified.action !== "normal" ||
    verified.evidence.action !== "normal" ||
    evaluateUsageGuardStatus(verified, now).effectiveAction !== "normal"
  ) return false;
  const observed = Date.parse(verified.observedAt);
  const start = Date.parse(String(latest["started_at"]));
  const end = Date.parse(String(latest["finished_at"]));
  // Never hide a missing scheduled tick behind an older sampling decision.
  return (
    observed < start && start <= end && end <= now &&
    now - start < 17 * 60_000 &&
    new Date(start).toISOString() === latest["started_at"] &&
    new Date(end).toISOString() === latest["finished_at"]
  );
}

// Ten minutes after each ordinary tick, five minutes before the next.
// Check eligibility and claim the run in ONE statement. A skipped tick
// cannot become the latest run or a new reading. Compare minute buckets
// because two cron expressions can run at different seconds.
export async function reserveRecovery(
  env: UsageGuardEnv,
  runId: string,
  scheduledTime: number,
  startedAt: string,
) {
  const minute = Math.floor(scheduledTime / 60_000) * 60_000;
  const started = Date.parse(startedAt);
  if (new Date(minute).getUTCMinutes() % 15 !== 13) return false;
  if (started < scheduledTime || started - scheduledTime >= 60_000) return false;
  const priorMinute = (n: number) => new Date(minute - n * 60_000).toISOString().slice(0, 16);
  // A qualifying pair cannot start before the older scheduled minute (?8).
  // Keep newer nonmatching rows in the window so they can veto the claim.
  // After the 45-minute cutoff, allow only one more measurement for
  // this normal observation. Count even failed or unfinished backup runs.
  // The ordinary worker must still obtain and commit new evidence.
  const result = await env.GUARD_DB.prepare(
    `INSERT INTO usage_guard_runs (run_id, scheduled_at, started_at, status, deployment_sha)
     SELECT ?1, ?2, ?3, 'running', ?4 FROM usage_guard_state s
     WHERE s.singleton_id = 1 AND s.release_pending = 0
       AND s.action IN ('normal','warning','disable_staging')
       AND s.period_start <= s.observed_at AND s.period_end > ?3
       AND s.observed_at > ?9 AND s.observed_at < ?2
       AND (s.observed_at > ?5 OR (
         s.action = 'normal'
         AND CASE WHEN json_valid(s.evidence_json) THEN
           json_extract(s.evidence_json,'$.action') = 'normal'
           AND json_extract(s.evidence_json,'$.observedAt') = s.observed_at
           AND json_extract(s.evidence_json,'$.plan.periodStart') = s.period_start
           AND json_extract(s.evidence_json,'$.plan.periodEnd') = s.period_end
         END
         AND NOT EXISTS (
           SELECT 1 FROM usage_guard_runs b
           WHERE b.started_at >= strftime('%Y-%m-%dT%H:%M:%fZ',s.observed_at,'+45 minutes')
             AND substr(b.scheduled_at,15,2) IN ('13','28','43','58')
         )
       ))
       AND (SELECT COUNT(DISTINCT substr(r.scheduled_at,1,16)) FROM (
            SELECT scheduled_at,started_at,finished_at,status,error_code,evaluated_action,effective_action
            FROM usage_guard_runs WHERE started_at >= ?8
            ORDER BY started_at DESC,rowid DESC LIMIT 2
          ) r WHERE r.status='failure' AND r.error_code=?6
            AND (s.observed_at > ?5 OR (
              r.evaluated_action IS NULL AND r.effective_action IS NULL
              AND r.started_at < strftime('%Y-%m-%dT%H:%M:%fZ',r.scheduled_at,'+1 minute')
            ))
            AND r.scheduled_at > s.observed_at
            AND r.started_at >= r.scheduled_at
            AND r.finished_at BETWEEN r.started_at AND ?3
            AND substr(r.scheduled_at,1,16) IN (?7,?8)) = 2
     ON CONFLICT(run_id) DO NOTHING`,
  ).bind(
    runId, new Date(scheduledTime).toISOString(), startedAt, env.DEPLOY_SHA,
    new Date(started - 45 * 60_000).toISOString(), SAMPLED, priorMinute(10), priorMinute(25),
    new Date(started - 120 * 60_000).toISOString(),
  ).run();
  return result.meta.changes === 1;
}
