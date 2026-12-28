import { readBoundedJson } from "../../shared/boundedHttp.ts";
import {
  checkRecoverySample,
  type CloudflarePaidUsageSnapshot,
  type D1BudgetEvaluation,
  evaluateD1CanaryBudget,
  evaluateD1IntervalBudget,
  evaluateD1PreflightBudget,
  IncompleteUsageSample,
  PaidCounterRegression,
  type PaidUsageTrace,
  readPaidUsageSample,
  usageTotals,
} from "../../shared/cloudflarePaidUsage.ts";
import {
  CLOUDFLARE_PAID_THRESHOLDS,
  type CloudflareQuotaAction,
  type D1QuotaEvidence,
  QUOTA_ACTIONS,
} from "../../shared/d1QuotaEvidence.ts";
import { errorCode, persistedErrorCode, type PersistedErrorCode } from "../../shared/errorCodes.ts";
import {
  evaluateUsageGuardStatus,
  sha256Hex,
  verifyUsageGuardEvidence,
} from "../../shared/usageGuard.ts";
import { coverWorkers } from "./workerCoverage";
import { workerFloor } from "./workerWindow";
import { ComparisonError, ensure } from "./d1Comparison";
import { intervalState, measureInterval } from "./d1Continuity";
import { observeD1, type D1Observation } from "./d1Observation";
import { reserveRecovery, SAMPLED, sampledDeferral } from "./recovery";
import { claimNotice, deliveredNotice, telemetryNotice } from "./telemetryNotice";
import type { StoredGuardState, StoredSnapshot, UsageGuardEnv } from "./types";

export { UsageGuardHeartbeat } from "./heartbeat";

const SIX_HOURS_MS = 6 * 60 * 60 * 1_000;
const THIRTY_MINUTES_MS = 30 * 60 * 1_000;

export default {
  async scheduled(event, env, context) {
    context.waitUntil(runScheduledGuard(env, event.scheduledTime));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/admin/refresh") {
      if (!(await timingSafeBearer(request, env.ADMIN_TOKEN))) {
        return Response.json(
          { error: "unauthorized" },
          { status: 401, headers: { "cache-control": "no-store" } },
        );
      }
      await runUsageGuard(env, Date.now());
      return Response.json(
        { ok: true, state: await readState(env.GUARD_DB) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (request.method !== "GET" || url.pathname !== "/health") {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    const state = await readState(env.GUARD_DB);
    const { latestRun, consecutiveFailures } = await recentRunHealth(env.GUARD_DB);
    const sampledMeasurementDeferred = await isDeferred(state, latestRun);
    const status = state
      ? evaluateUsageGuardStatus(
          {
            action: parseAction(state.action),
            observedAt: state.observed_at,
            periodStart: state.period_start,
            periodEnd: state.period_end,
            evidenceHash: state.evidence_hash,
          },
          Date.now(),
        )
      : null;
    const effectiveAction = status?.effectiveAction ?? "hard_stop";
    return Response.json(
      {
        ok: state !== null && latestRun?.["status"] === "completed",
        sampledMeasurementDeferred,
        environment: env.ENVIRONMENT,
        deploymentSha: env.DEPLOY_SHA,
        effectiveAction,
        degradationReason: status?.degradationReason ?? "time_contract_invalid",
        telemetryAgeMinutes: status?.ageMinutes ?? null,
        telemetryWarning: status?.telemetryWarning ?? false,
        telemetryOnlyDegraded: status?.telemetryOnlyDegraded ?? false,
        consecutiveFailures,
        telemetryIncident: await deliveredNotice(env.GUARD_DB, state, latestRun, Date.now()),
        state: state
          ? {
              action: effectiveAction,
              observedAt: state.observed_at,
              periodStart: state.period_start,
              periodEnd: state.period_end,
              currentPercent: state.current_percent,
              projectedPercent: state.projected_percent,
              governingMetric: state.governing_metric,
            }
          : null,
        latestRun,
      },
      { headers: { "cache-control": "no-store" } },
    );
  },
} satisfies ExportedHandler<UsageGuardEnv>;

// A single waitUntil preserves the scheduled rejection. Neither the HTTP
// refresh path nor CLI consumers run a second measurement experiment.
export async function runScheduledGuard(env: UsageGuardEnv, scheduledAt: number) {
  const observation: D1Observation = { source: {}, scheduledAt };
  try {
    await runUsageGuard(env, scheduledAt, observation);
  } finally {
    if (observation.outcome) {
      try {
        await observeD1(env, observation);
      } catch {
        // A diagnostic must not replace the original error or a successful run.
      }
    }
  }
}

export async function runUsageGuard(
  env: UsageGuardEnv,
  scheduledTime: number,
  observation?: D1Observation,
) {
  const startedAt = new Date(Date.now()).toISOString();
  const scheduledAt = new Date(scheduledTime).toISOString();
  const runId = await usageGuardRunId(env.DEPLOY_SHA, scheduledAt);
  // HTTP refreshes are never supplementary ticks, even at the same minute.
  if (observation && new Date(scheduledTime).getUTCMinutes() % 15 === 13) {
    if (!(await reserveRecovery(env, runId, scheduledTime, startedAt))) return;
  } else {
    const reservation = await env.GUARD_DB.prepare(
      `INSERT INTO usage_guard_runs (
         run_id, scheduled_at, started_at, status, deployment_sha
       ) VALUES (?, ?, ?, 'running', ?)
       ON CONFLICT(run_id) DO NOTHING`,
    )
      .bind(runId, scheduledAt, startedAt, env.DEPLOY_SHA)
      .run();
    if (reservation.meta.changes === 0) return;
  }

  let fallback: PersistedErrorCode = "usage_guard_source_failed";
  try {
    const source = observation?.source ?? {};
    const sample = await readPaidUsageSample(
      {
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        analyticsToken: env.CLOUDFLARE_D1_ANALYTICS_TOKEN,
        billingToken: env.CLOUDFLARE_BILLING_READ_TOKEN,
        nowMs: Date.now(),
      },
      source,
    );
    fallback = "usage_guard_evaluation_failed";
    const { snapshot, evaluation } = await evaluateSample(env, sample, source, observation);
    const evidence = evaluation.evidence;
    if (!evidence) throw new Error("usage_guard_evidence_missing");
    fallback = "usage_guard_commit_failed";
    const decision = await recordSuccessfulEvaluation(env, snapshot, evaluation, evidence, runId);
    if (
      observation?.anchor &&
      !("d1Interval" in snapshot) &&
      evaluation.action === "normal" &&
      decision === "normal"
    ) {
      observation.outcome = "normal";
    }
  } catch (error) {
    // The column takes the registry's persisted output (a registered code or `D1_ERROR`);
    // the log keeps the diagnostic output, which may also be a fixed runtime error name.
    // Neither ever carries the message.
    const detail = persistedErrorCode(error, "usage_guard");
    const code = detail === "usage_guard_unknown_error" ? fallback : detail;
    try {
      await env.GUARD_DB.prepare(
        `UPDATE usage_guard_runs
         SET finished_at = ?, status = 'failure', error_code = ?
         WHERE run_id = ? AND status = 'running'`,
      )
        .bind(new Date(Date.now()).toISOString(), code, runId)
        .run();
      await warnOnTelemetryFailure(env, runId, code);
      if (observation && error instanceof PaidCounterRegression && error.rowsOnly)
        observation.outcome = "regression";
    } catch (reportError) {
      logFailureReportingError(reportError);
    }
    console.error(
      JSON.stringify({
        event: "usage_guard_failure",
        runCode: code,
        errorCode: errorCode(error, "usage_guard"),
        deploymentSha: env.DEPLOY_SHA,
      }),
    );
    throw error;
  }
}

async function evaluateSample(
  env: UsageGuardEnv,
  sample: Awaited<ReturnType<typeof readPaidUsageSample>>,
  source: PaidUsageTrace,
  observation?: D1Observation,
) {
  const { snapshot } = sample;
  const db = env.GUARD_DB;
  // The oldest rate baseline can be lower than the last accepted reading.
  // Before resuming restricted operations, also check the most recent totals.
  // This is a safety floor only, never a new extrapolation window.
  const [baseline, floor, active] = await Promise.all([
    findQuotaBaseline(db, snapshot),
    recoveryEvidence(db, snapshot),
    intervalState(db, snapshot),
  ]);

  // Never switch back to the sampled series halfway through this period.
  if (active?.last.d1Interval) {
    try {
      return await measureInterval(env, snapshot, baseline, active, source);
    } catch (failure) {
      logIntervalFailure(failure);
      // Keep the public rejection category, but retain a reviewed reason in the run.
      // This must not advance observed_at or alter the quota decision.
      const code = persistedErrorCode(failure, "usage_guard");
      if (code === "D1_ERROR") throw failure;
      throw Object.assign(new Error("usage_guard_evidence_rejected"), {
        code: code === "usage_guard_unknown_error" ? "usage_guard_interval_invalid" : code,
      });
    }
  }

  if (observation) {
    observation.anchor = { baseline, floor, initial: snapshot };
  }

  async function evaluate(raw: CloudflarePaidUsageSnapshot) {
    // A quiet Worker can disappear in a month with perfectly healthy D1.
    // This independent checkpoint cannot weaken any D1 counter comparison.
    if (active)
      ensure(
        source.catalog && source.first && !source.partial && !source.transportRetried,
        "source",
      );
    // A rows-only D1 retry keeps exactly the same Worker groups. Defer
    // the expensive missing-script lookup until the row source is chosen.
    if (active) {
      const before = active.old.evidence.usage;
      const totals = usageTotals(raw);
      if (
        totals.workerRequests >= before.workerRequests &&
        totals.workerCpuMs >= before.workerCpuMs
      ) {
        for (const field of ["d1RowsRead", "d1RowsWritten"] as const)
          if (totals[field] < before[field]) throw new PaidCounterRegression(field, before, totals);
      }
    }
    const current = active ? await coverWorkers(env, active.last, raw) : raw;
    if (active) checkRecoverySample(active.old.evidence, current);
    else if (floor) checkRecoverySample(floor, current);
    const ordinary = baseline
      ? evaluateD1CanaryBudget(baseline, current)
      : evaluateD1PreflightBudget(current);
    if (!active) return { snapshot: current, evaluation: ordinary };
    const monthly = evaluateD1PreflightBudget(raw);
    return {
      snapshot: { ...current, workerParent: active.old.evidenceHash },
      evaluation: evaluateD1IntervalBudget(current, baseline, {
        ...workerFloor(current, monthly, ordinary),
        d1RowsRead: Math.max(
          ordinary.metrics.d1RowsReadProjected,
          monthly.metrics.d1RowsReadProjected,
        ),
        d1RowsWritten: Math.max(
          ordinary.metrics.d1RowsWrittenProjected,
          monthly.metrics.d1RowsWrittenProjected,
        ),
      }),
    };
  }

  let regression: PaidCounterRegression | IncompleteUsageSample;
  try {
    return await evaluate(snapshot);
  } catch (error) {
    if (!(error instanceof PaidCounterRegression || error instanceof IncompleteUsageSample))
      throw error;
    regression = error;
    if (observation) observation.rowsOnly = error instanceof PaidCounterRegression && error.rowsOnly;
    logRegression(error, 1);
  }

  // Do not reserve a second run, pick a newer baseline or refresh observed_at
  // on failure. Only a complete observation can reach the existing D1 batch.
  try {
    const repeated = await sample.recheck(regression);
    const accepted = await evaluate(repeated);
    console.info(
      JSON.stringify({
        event: "usage_guard_counter_rechecked",
        action: accepted.evaluation.action,
      }),
    );
    return accepted;
  } catch (error) {
    if (error instanceof PaidCounterRegression || error instanceof IncompleteUsageSample)
      logRegression(error, 2);
    if (
      observation &&
      (floor || baseline) &&
      regression instanceof PaidCounterRegression &&
      regression.rowsOnly &&
      error instanceof PaidCounterRegression &&
      error.rowsOnly &&
      error.field === regression.field
    ) {
      try {
        const prior = await intervalState(db, snapshot, true);
        if (
          prior &&
          !prior.last.d1Interval &&
          (!floor || prior.old.observedAt === floor.observedAt)
        ) {
          return await measureInterval(env, snapshot, baseline, prior, source, observation.scheduledAt);
        }
      } catch (failure) {
        logIntervalFailure(failure);
      }
    }
    throw error;
  }
}

function logIntervalFailure(error: unknown) {
  const code = error instanceof ComparisonError ? persistedErrorCode(error, "usage_guard") : "";
  console.warn(JSON.stringify({
    event: "usage_guard_interval_rejected",
    reason: code.startsWith("usage_guard_interval_")
      ? code.slice("usage_guard_interval_".length)
      : "invalid",
  }));
}

async function recoveryEvidence(db: D1Database, snapshot: CloudflarePaidUsageSnapshot) {
  const cutoff = new Date(
    Date.parse(snapshot.capturedAt) - CLOUDFLARE_PAID_THRESHOLDS.evidenceWarningMinutes * 60_000,
  ).toISOString();
  const row = await db
    .prepare(
      `SELECT action, observed_at, period_start, period_end, evidence_json, evidence_hash
       FROM usage_guard_state WHERE singleton_id=1 AND period_start=? AND observed_at<=?`,
    )
    .bind(snapshot.plan.periodStart, cutoff)
    .first<Record<string, unknown>>();
  return row ? (await verifyUsageGuardEvidence(row)).evidence : null;
}

function logRegression(error: PaidCounterRegression | IncompleteUsageSample, attempt: number) {
  if (error instanceof IncompleteUsageSample) {
    console.warn(
      JSON.stringify({
        event: "usage_guard_incomplete_recheck",
        missingGroups: error.missingGroups,
      }),
    );
    return;
  }
  const { field, before, observed } = error;
  console.warn(
    JSON.stringify({
      event: "usage_guard_counter_regression",
      field,
      before,
      observed,
      attempt,
    }),
  );
}

async function recentRunHealth(db: D1Database) {
  // Locate the third timestamp with the time index, then resolve ties by
  // rowid. Sorting the entire history on both fields can scan every run.
  const { results } = await db.prepare(
    `SELECT status, started_at, finished_at, error_code, effective_action
     FROM usage_guard_runs
     WHERE started_at >= (SELECT min(started_at) FROM (
       SELECT started_at FROM usage_guard_runs ORDER BY started_at DESC LIMIT 3
     ))
     ORDER BY started_at DESC, rowid DESC LIMIT 3`,
  ).all<{ status: string; error_code: string | null }>();
  let consecutiveFailures = 0;
  for (const run of results) {
    if (run.status !== "failure") break;
    consecutiveFailures++;
  }
  return { latestRun: results[0] ?? null, consecutiveFailures };
}

async function isDeferred(
  state: StoredGuardState | null,
  latest: Record<string, unknown> | null,
) {
  if (!state || latest?.["error_code"] !== SAMPLED) return false;
  try {
    const verified = await verifyUsageGuardEvidence(state);
    return sampledDeferral(verified, state.release_pending, latest, Date.now());
  } catch {
    // A missing or inconsistent proof cannot suppress a notification.
    return false;
  }
}

function logFailureReportingError(error: unknown) {
  console.warn(JSON.stringify({
    event: "usage_guard_failure_reporting_failed",
    errorCode: persistedErrorCode(error, "usage_guard"),
  }));
}

async function warnOnTelemetryFailure(
  env: UsageGuardEnv,
  runId: string,
  reason: PersistedErrorCode,
) {
  const { latestRun, consecutiveFailures } = await recentRunHealth(env.GUARD_DB);
  const state = await readState(env.GUARD_DB);
  const observedAt = state?.observed_at;
  const now = Date.now();
  const age = observedAt ? now - Date.parse(observedAt) : NaN;
  if (consecutiveFailures < 2 && !(age >= THIRTY_MINUTES_MS)) return;
  // Azure owns the initial sampling delay. Never claim the emergency
  // cooldown for an advisory that was not sent.
  if (reason === SAMPLED && (await isDeferred(state, latestRun))) return;
  const mark = await claimNotice(env.GUARD_DB, runId, reason, observedAt ?? null, now);
  if (!mark) return;
  const accepted =
    state?.action === "normal" &&
    state.release_pending === 0 &&
    Date.parse(state.period_start) <= Date.parse(state.observed_at) &&
    now < Date.parse(state.period_end);
  const delivery = await sendGuardAlert(env, telemetryNotice(age, reason, accepted), true);
  const receipt =
    delivery === "sent" || delivery === "confirmed"
      ? delivery === "confirmed" && accepted && reason !== "usage_guard_evidence_rejected"
        ? mark + new Date(Date.now()).toISOString()
        : "sent"
      : "retry|" + mark + delivery;
  await env.GUARD_DB.prepare(
    "UPDATE usage_guard_runs SET alert_status = ? WHERE run_id = ? AND status='failure' AND alert_status='pending'",
  )
    .bind(receipt, runId)
    .run();
}

export async function recordSuccessfulEvaluation(
  env: UsageGuardEnv,
  snapshot: CloudflarePaidUsageSnapshot,
  evaluation: D1BudgetEvaluation,
  evidence: D1QuotaEvidence,
  runId: string,
) {
  const evidenceJson = stableJson(evidence);
  const evidenceHash = await sha256Hex(evidenceJson);
  const snapshotJson = stableJson(snapshot);
  const snapshotHash = await sha256Hex(snapshotJson);
  const snapshotId = await sha256Hex(`${snapshot.plan.periodStart}\n${snapshot.capturedAt}`);
  const finishedAt = new Date(Date.now()).toISOString();
  const results = await env.GUARD_DB.batch([
    env.GUARD_DB.prepare(
      `INSERT INTO usage_guard_snapshots (
         snapshot_id, captured_at, period_start, period_end,
         snapshot_json, snapshot_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(snapshot_id) DO NOTHING`,
    ).bind(
      snapshotId,
      snapshot.capturedAt,
      snapshot.plan.periodStart,
      snapshot.plan.periodEnd,
      snapshotJson,
      snapshotHash,
      finishedAt,
    ),
    prepareRunDecision(
      env.GUARD_DB,
      evaluation,
      evidence,
      evidenceHash,
      finishedAt,
      runId,
      "d1Interval" in snapshot
        ? (snapshot.d1Interval as { parent: string }).parent
        : "workerParent" in snapshot && typeof snapshot.workerParent === "string"
          ? snapshot.workerParent
          : null,
    ),
    prepareAcceptedGuardState(
      env.GUARD_DB,
      evaluation,
      evidence,
      evidenceJson,
      evidenceHash,
      finishedAt,
      runId,
    ),
    // A rejected concurrent run must not expire the only approved checkpoint.
    env.GUARD_DB.prepare(`DELETE FROM usage_guard_snapshots WHERE captured_at < ?
       AND captured_at IS NOT (SELECT observed_at FROM usage_guard_state WHERE singleton_id=1)`).bind(
      new Date(Date.now() - 8 * 60 * 60 * 1_000).toISOString(),
    ),
  ]);

  // The run decision and state transition share one transaction and the same current row.
  const decision = results[1]?.results[0] as
    | { status: string; effective_action: CloudflareQuotaAction; alert_status: string }
    | undefined;
  if (decision?.status === "failure") {
    await warnOnTelemetryFailure(env, runId, "usage_guard_evidence_rejected").catch(
      logFailureReportingError,
    );
    return;
  }
  if (decision?.status !== "completed") return;
  // The batch has committed. A Discord or receipt failure must never
  // rewrite the approved run or invalidate the next checkpoint.
  try {
    if (decision.alert_status === "measurement_pending") {
      const outcome = await sendGuardAlert(env, {
        title: "사용량 측정 복구",
        description: [
          "새 사용량을 확인했습니다. 측정 지연에 따른 제한이 해제됐습니다.",
          "예보 재발행과 통계 응답은 외부 점검에서 별도로 확인합니다.",
          `현재 사용률 ${evidence.utilization.currentPercent.toFixed(2)}% · 청구 기간 종료 예상 ${evidence.utilization.projectedPercent.toFixed(2)}%`,
        ].join("\n"),
        color: 0x2ecc71,
      });
      await env.GUARD_DB.prepare(
        "UPDATE usage_guard_runs SET alert_status=? WHERE run_id=? AND alert_status='measurement_pending'",
      )
        .bind(outcome === "sent" ? "measurement_sent" : "measurement_retry", runId)
        .run();
    } else if (decision.alert_status === "pending") {
      await deliverQuota(env, evidence, decision.effective_action, runId, evidenceHash);
    }
  } catch (error) {
    logFailureReportingError(error);
  }
  return decision.effective_action;
}

async function deliverQuota(
  env: UsageGuardEnv,
  evidence: D1QuotaEvidence,
  effectiveAction: CloudflareQuotaAction,
  runId: string,
  evidenceHash: string,
) {
  const alertStatus = await sendQuotaAlert(env, evidence, effectiveAction);
  await env.GUARD_DB.prepare(`UPDATE usage_guard_runs SET alert_status = ? WHERE run_id = ?`)
    .bind(alertStatus, runId)
    .run();
  if (alertStatus === "sent") {
    const recorded = await env.GUARD_DB.prepare(
      `UPDATE usage_guard_state
       SET last_alert_action = ?, updated_at = ?
       WHERE singleton_id = 1 AND action = ? AND observed_at = ?
         AND period_start = ? AND period_end = ? AND evidence_hash = ?`,
    )
      .bind(
        effectiveAction,
        new Date(Date.now()).toISOString(),
        effectiveAction,
        evidence.observedAt,
        evidence.plan.periodStart,
        evidence.plan.periodEnd,
        evidenceHash,
      )
      .run();
    // The guard state was superseded by a newer observation between the batch and this
    // guarded update; recording it keeps a re-alert loop from looking like a clean run.
    if (Number(recorded.meta.changes ?? 0) === 0) {
      console.warn(JSON.stringify({ event: "usage_guard_alert_marker_not_recorded", runId }));
    }
  }
}

function prepareRunDecision(
  db: D1Database,
  evaluation: D1BudgetEvaluation,
  evidence: D1QuotaEvidence,
  evidenceHash: string,
  finishedAt: string,
  runId: string,
  parent: string | null,
) {
  return db
    .prepare(
      `WITH current_state AS (
         SELECT *, CASE action
           WHEN 'normal' THEN 0
           WHEN 'warning' THEN 1
           WHEN 'disable_staging' THEN 2
           WHEN 'disable_forecast_production' THEN 3
           WHEN 'disable_statistics_writes' THEN 4
           ELSE 5
         END AS action_rank
         FROM usage_guard_state WHERE singleton_id = 1
       ), transition AS (
         SELECT current_state.*,
           CASE
             WHEN singleton_id IS NULL THEN ?2
             WHEN period_start = ?4 AND release_pending = 1
               AND ?2 = 'normal' AND normal_streak >= 1 THEN 'normal'
             WHEN period_start <> ?4 AND ?2 = 'normal' THEN action
             WHEN CASE ?2
               WHEN 'normal' THEN 0
               WHEN 'warning' THEN 1
               WHEN 'disable_staging' THEN 2
               WHEN 'disable_forecast_production' THEN 3
               WHEN 'disable_statistics_writes' THEN 4
               ELSE 5
             END > action_rank THEN ?2
             ELSE action
           END AS next_action,
           CASE
             WHEN ?8 IS NOT NULL AND (evidence_hash IS NOT ?8 OR release_pending <> 0) THEN 'rejected'
             WHEN singleton_id IS NULL THEN 'accepted'
             WHEN ?3 < observed_at OR ?4 < period_start
               OR (period_start = ?4 AND period_end <> ?5) THEN 'rejected'
             WHEN ?3 = observed_at THEN
               CASE WHEN period_start = ?4 AND period_end = ?5 AND evidence_hash = ?6
                 THEN 'duplicate' ELSE 'rejected' END
             ELSE 'accepted'
           END AS disposition
         FROM (SELECT 1) LEFT JOIN current_state ON 1 = 1
       )
       UPDATE usage_guard_runs
       SET finished_at = ?1,
           status = CASE WHEN (SELECT disposition FROM transition) = 'rejected'
             THEN 'failure' ELSE 'completed' END,
           evaluated_action = ?2,
           effective_action = (
             SELECT CASE WHEN disposition = 'accepted' THEN next_action ELSE action END
             FROM transition
           ),
           error_code = CASE WHEN (SELECT disposition FROM transition) = 'rejected'
             THEN 'usage_guard_evidence_rejected' ELSE NULL END,
           alert_status = (
             SELECT CASE WHEN disposition = 'accepted' AND
               CASE WHEN singleton_id IS NULL THEN next_action <> 'normal'
                 ELSE coalesce(last_alert_action,'normal') <> next_action END
               THEN 'pending'
               WHEN disposition = 'accepted' AND next_action='normal' AND action='normal'
                 AND release_pending=0 AND ?2='normal' AND (
                   EXISTS (SELECT 1 FROM usage_guard_runs f
                     WHERE f.started_at>=transition.observed_at AND f.started_at<=?3 AND f.status='failure'
                       AND f.error_code<>'usage_guard_evidence_rejected'
                       AND (f.alert_status='sent' OR substr(f.alert_status,1,7)='notice|'))
                   OR EXISTS (SELECT 1 FROM usage_guard_runs p
                     WHERE p.started_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',transition.observed_at,'-5 minutes')
                       AND transition.observed_at AND p.status='completed'
                       AND p.finished_at>=transition.observed_at AND (p.alert_status='measurement_retry'
                         OR (p.alert_status='measurement_pending' AND p.started_at < strftime('%Y-%m-%dT%H:%M:%fZ',?1,'-1 minute'))))
                 ) THEN 'measurement_pending'
               ELSE 'unchanged' END
             FROM transition
           )
       WHERE run_id = ?7
       RETURNING status, effective_action, alert_status`,
    )
    .bind(
      finishedAt,
      evaluation.action,
      evidence.observedAt,
      evidence.plan.periodStart,
      evidence.plan.periodEnd,
      evidenceHash,
      runId,
      parent,
    );
}

function prepareAcceptedGuardState(
  db: D1Database,
  evaluation: D1BudgetEvaluation,
  evidence: D1QuotaEvidence,
  evidenceJson: string,
  evidenceHash: string,
  finishedAt: string,
  runId: string,
) {
  return db
    .prepare(
      `INSERT INTO usage_guard_state (
         singleton_id, action, observed_at, period_start, period_end,
         evidence_json, evidence_hash, current_percent, projected_percent,
         governing_metric, normal_streak, release_pending, last_alert_action, updated_at
       )
       SELECT 1, effective_action, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
         CASE WHEN ?9 = 'normal' THEN 1 ELSE 0 END, 0, NULL, ?10
       FROM usage_guard_runs WHERE run_id = ?11 AND status = 'completed'
       ON CONFLICT(singleton_id) DO UPDATE SET
         action = excluded.action,
         observed_at = excluded.observed_at,
         period_start = excluded.period_start,
         period_end = excluded.period_end,
         evidence_json = excluded.evidence_json,
         evidence_hash = excluded.evidence_hash,
         current_percent = excluded.current_percent,
         projected_percent = excluded.projected_percent,
         governing_metric = excluded.governing_metric,
         normal_streak = CASE
           WHEN usage_guard_state.period_start = excluded.period_start THEN
             CASE
               WHEN usage_guard_state.release_pending = 1 AND ?9 = 'normal' THEN
                 CASE WHEN usage_guard_state.normal_streak < 1 THEN 1 ELSE 2 END
               WHEN ?9 = 'normal' THEN usage_guard_state.normal_streak + 1
               ELSE 0
             END
           ELSE excluded.normal_streak
         END,
         release_pending = CASE
           WHEN usage_guard_state.period_start = excluded.period_start THEN
             CASE WHEN usage_guard_state.release_pending = 1 AND ?9 = 'normal'
               AND usage_guard_state.normal_streak >= 1 THEN 0
               ELSE usage_guard_state.release_pending END
           ELSE CASE WHEN excluded.action <> 'normal' THEN 1 ELSE 0 END
         END,
         updated_at = excluded.updated_at
       WHERE excluded.observed_at > usage_guard_state.observed_at
         AND excluded.period_start >= usage_guard_state.period_start
         AND (excluded.period_start <> usage_guard_state.period_start
           OR excluded.period_end = usage_guard_state.period_end)`,
    )
    .bind(
      evidence.observedAt,
      evidence.plan.periodStart,
      evidence.plan.periodEnd,
      evidenceJson,
      evidenceHash,
      evidence.utilization.currentPercent,
      evidence.utilization.projectedPercent,
      evidence.utilization.governingMetric,
      evaluation.action,
      finishedAt,
      runId,
    );
}

export function transitionAction(
  previous: StoredGuardState | null,
  evidence: D1QuotaEvidence,
): { action: CloudflareQuotaAction; normalStreak: number; releasePending: boolean } {
  const evaluated = evidence.action;
  if (!previous) {
    return {
      action: evaluated,
      normalStreak: evaluated === "normal" ? 1 : 0,
      releasePending: false,
    };
  }
  const previousAction = parseAction(previous.action);
  if (previous.period_start === evidence.plan.periodStart) {
    if (previous.release_pending === 1 && evaluated === "normal") {
      if (previous.normal_streak < 1) {
        return { action: previousAction, normalStreak: 1, releasePending: true };
      }
      return { action: "normal", normalStreak: 2, releasePending: false };
    }
    return {
      action: actionRank(evaluated) > actionRank(previousAction) ? evaluated : previousAction,
      normalStreak: evaluated === "normal" ? previous.normal_streak + 1 : 0,
      releasePending: previous.release_pending === 1,
    };
  }
  if (evaluated !== "normal") {
    const action = actionRank(evaluated) > actionRank(previousAction) ? evaluated : previousAction;
    return {
      action,
      normalStreak: 0,
      releasePending: actionRank(action) > actionRank("normal"),
    };
  }
  return {
    action: previousAction,
    normalStreak: 1,
    releasePending: previousAction !== "normal",
  };
}

export function usageGuardRunId(deploymentSha: string, scheduledAt: string) {
  return sha256Hex(`${deploymentSha}\n${scheduledAt}`);
}

export function actionAlertRequired(
  previous: Pick<StoredGuardState, "last_alert_action"> | null,
  nextAction: CloudflareQuotaAction,
) {
  return (previous?.last_alert_action ?? "normal") !== nextAction;
}

export async function findQuotaBaseline(
  db: D1Database,
  snapshot: Pick<CloudflarePaidUsageSnapshot, "capturedAt" | "plan">,
) {
  const latestAllowed = new Date(Date.parse(snapshot.capturedAt) - THIRTY_MINUTES_MS).toISOString();
  const earliestAllowed = new Date(Date.parse(snapshot.capturedAt) - SIX_HOURS_MS).toISOString();
  const row = await db
    .prepare(
      `SELECT snapshot_json, snapshot_hash, captured_at,
         EXISTS (SELECT 1 FROM usage_guard_runs r
           WHERE r.started_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',p.captured_at,'-5 minutes') AND p.captured_at
             AND r.finished_at=p.created_at AND r.status='completed' AND r.error_code IS NULL) AS approved
       FROM usage_guard_snapshots p
       WHERE p.period_start = ? AND p.captured_at BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM usage_guard_runs f
           WHERE f.started_at BETWEEN strftime('%Y-%m-%dT%H:%M:%fZ',p.captured_at,'-5 minutes') AND p.captured_at
             AND f.finished_at=p.created_at AND f.status='failure' AND f.error_code='usage_guard_evidence_rejected')
       ORDER BY captured_at ASC LIMIT 1`,
    )
    .bind(snapshot.plan.periodStart, earliestAllowed, latestAllowed)
    .first<StoredSnapshot & { approved: number }>();
  if (!row) return null;
  // An explicitly rejected attempt is never a baseline. A missing approval
  // for the selected interval is an integrity failure, not a shorter window.
  if (row.approved !== 1) throw new ComparisonError("baseline");
  if ((await sha256Hex(row.snapshot_json)) !== row.snapshot_hash) {
    throw new Error("usage_guard_snapshot_hash_mismatch");
  }
  return JSON.parse(row.snapshot_json) as CloudflarePaidUsageSnapshot;
}

async function readState(db: D1Database) {
  return db
    .prepare(
      `SELECT action, observed_at, period_start, period_end, evidence_json,
              evidence_hash, current_percent, projected_percent, governing_metric,
              normal_streak, release_pending, last_alert_action
       FROM usage_guard_state WHERE singleton_id = 1`,
    )
    .first<StoredGuardState>();
}

async function sendQuotaAlert(
  env: UsageGuardEnv,
  evidence: D1QuotaEvidence,
  effectiveAction: CloudflareQuotaAction,
) {
  // An initial normal observation never has a pending alert.
  const recovering = effectiveAction === "normal";
  let color = 0xe74c3c;
  if (recovering) {
    color = 0x2ecc71;
  } else if (effectiveAction === "warning") {
    color = 0xf1c40f;
  }
  return sendGuardAlert(env, {
    title: recovering ? "Cloudflare quota guard 복구" : "Cloudflare quota guard 단계 변경",
    description: [
      `상태: **${effectiveAction}**`,
      `현재 사용률: ${evidence.utilization.currentPercent.toFixed(3)}%`,
      `월말 예상: ${evidence.utilization.projectedPercent.toFixed(3)}%`,
      `지배 지표: ${evidence.utilization.governingMetric}`,
      `결제 기간: ${evidence.plan.periodStart} ~ ${evidence.plan.periodEnd}`,
    ].join("\n"),
    color,
  });
}

async function sendGuardAlert(
  env: UsageGuardEnv,
  embed: { title: string; description: string; color: number },
  verifyReceipt = false,
) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_ALERT_CHANNEL_ID) return "not_configured";
  try {
    const response = await fetch(
      `https://discord.com/api/v10/channels/${env.DISCORD_ALERT_CHANNEL_ID}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          allowed_mentions: { parse: [] },
          embeds: [embed],
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (response.ok) {
      // An HTTP acknowledgment by itself cannot silence a second sender.
      // Verify Discord's message envelope without persisting its ID or body.
      if (verifyReceipt && response.status === 200) {
        try {
          const sent = (await readBoundedJson(
            response,
            32 * 1024,
            "discord_response_too_large",
          )) as {
            id?: unknown;
            channel_id?: unknown;
            author?: { bot?: boolean };
          };
          if (
            typeof sent?.id === "string" &&
            /^[1-9]\d{16,19}$/.test(sent.id) &&
            sent.channel_id === env.DISCORD_ALERT_CHANNEL_ID &&
            sent.author?.bot === true
          )
            return "confirmed";
        } catch {
          // Keep the external alert fallback eligible.
        }
        return "sent";
      }
      await discardAlertBody(response);
      return "sent";
    }
    await discardAlertBody(response);
    return `discord_http_${response.status}`;
  } catch (error) {
    // `alert_status` is a column: a fetch failure is one of two registered transport codes
    // (the same pair the Observer and the dispatcher use), never a runtime error name. The
    // diagnostic output goes to the log only.
    console.warn(
      JSON.stringify({
        event: "usage_guard_alert_transport_failed",
        errorCode: errorCode(error, "usage_guard"),
      }),
    );
    return error instanceof Error && error.name === "TimeoutError"
      ? "discord_timeout"
      : "discord_network";
  }
}

/** Discarding an unread Discord body must not reclassify a delivered alert as a transport
 * failure, so its own rejection is recorded separately. */
async function discardAlertBody(response: Response) {
  try {
    await response.body?.cancel();
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "usage_guard_alert_body_discard_failed",
        errorCode: errorCode(error, "usage_guard"),
      }),
    );
  }
}

function parseAction(value: string): CloudflareQuotaAction {
  if ((QUOTA_ACTIONS as readonly string[]).includes(value)) return value as CloudflareQuotaAction;
  return "hard_stop";
}

function actionRank(action: CloudflareQuotaAction) {
  return QUOTA_ACTIONS.indexOf(action);
}

function stableJson(value: unknown) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortValue(item)]),
  );
}

async function timingSafeBearer(request: Request, expected: string) {
  const provided = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!provided || !expected) return false;
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(provided)),
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(expected)),
  ]);
  const left = new Uint8Array(providedHash);
  const right = new Uint8Array(expectedHash);
  let different = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    different |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return different === 0;
}
