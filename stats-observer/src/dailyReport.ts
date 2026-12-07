import {
  assertD1QuotaEvidence,
  type CloudflareQuotaAction,
  QUOTA_ACTIONS,
} from "../../shared/d1QuotaEvidence";
import { errorCode, persistedErrorCode } from "../../shared/errorCodes";
import { effectiveUsageGuardAction, operationAllowed, sha256Hex } from "../../shared/usageGuard";
import { beginRun, failRun, finishRun } from "./db";
import { type DailyReportEmbed, DiscordObserverError, deliverDailyReport } from "./discord";
import type { StatsObserverEnv } from "./types";

export const DAILY_REPORT_CRON = "5 0 * * *";

const KST_OFFSET_MS = 9 * 60 * 60_000;
const GAME_DAY_OFFSET_MS = 5 * 60 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const MAX_RETRY_DELAY_MS = 5_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

const COLOR_OK = 0x2ecc71;
const COLOR_WARNING = 0xf1c40f;
const COLOR_CRITICAL = 0xe74c3c;

const METRIC_LABELS: Record<string, string> = {
  workerRequests: "Worker 요청",
  workerCpuMs: "Worker CPU",
  d1RowsRead: "D1 읽기",
  d1RowsWritten: "D1 쓰기",
  d1StorageBytes: "D1 저장소",
};

export type WorkerRuntimeSummary =
  | {
      ok: true;
      startedAt: string;
      endedAt: string;
      errors: number;
      exceededCpu: number;
      affectedWorkers: string[];
    }
  | { ok: false; errorCode: string };

export type GuardSectionSummary =
  | {
      ok: true;
      action: CloudflareQuotaAction;
      storedAction: CloudflareQuotaAction;
      currentPercent: number;
      projectedPercent: number;
      governingMetric: string;
      observedAt: string;
      runsCompleted24h: number;
      runsFailed24h: number;
      runtime: WorkerRuntimeSummary;
    }
  | { ok: false; errorCode: string };

export type StatsSectionSummary =
  | {
      ok: true;
      blockedByGuard: false;
      gameDayEvents: number;
      gameDayAttempts: number;
      gameDayGreatSuccesses: number;
      totalEvents: number;
      totalAttempts: number;
      totalGreatSuccesses: number;
      solverFailures: number;
      submissionRejections: number;
      deliveryIssues: number;
    }
  | { ok: true; blockedByGuard: true; guardAction: CloudflareQuotaAction }
  | { ok: false; errorCode: string };

export type ObserverSectionSummary =
  | {
      ok: true;
      openCritical: number;
      openWarning: number;
      resolved24h: number;
      runsCompleted24h: number;
      runsFailed24h: number;
    }
  | { ok: false; errorCode: string };

export type ForecastSectionSummary =
  | {
      ok: true;
      connected: true;
      blockedByGuard: false;
      runsCompleted24h: number;
      runsFailed24h: number;
      runsHeld24h: number;
      lastCompletedAt: string | null;
      newPosts24h: number;
      pendingDecisions: number;
      openAlerts: number;
    }
  | { ok: true; connected: true; blockedByGuard: true; guardAction: CloudflareQuotaAction }
  | { ok: true; connected: false }
  | { ok: false; errorCode: string };

export type DailyOpsSummary = {
  environment: StatsObserverEnv["ENVIRONMENT"];
  reportDateKst: string;
  targetGameDay: string;
  generatedAt: string;
  guard: GuardSectionSummary;
  stats: StatsSectionSummary;
  observer: ObserverSectionSummary;
  forecast: ForecastSectionSummary;
};

export type DailyOpsReportResult =
  | { skipped: "non_production" | "not_configured" }
  | { duplicate: true; reportDateKst: string }
  | { sent: true; reportDateKst: string; targetGameDay: string; messageId: string };

export function kstDateKey(timestampMs: number): string {
  return new Date(timestampMs + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Previous completed 05:00 KST game day (e.g. at 09:05 KST on 12/07, returns 2026-12-06). */
export function previousGameDayKey(timestampMs: number): string {
  return kstDateKey(timestampMs - GAME_DAY_OFFSET_MS - ONE_DAY_MS);
}

export async function runDailyOpsReport(
  env: StatsObserverEnv,
  scheduledAtMs: number,
  options: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<DailyOpsReportResult> {
  if (env.ENVIRONMENT !== "production") return { skipped: "non_production" };
  const channelId = (env.DISCORD_DAILY_REPORT_CHANNEL_ID ?? "").trim();
  if (!channelId) return { skipped: "not_configured" };
  if (!/^\d{6,24}$/.test(channelId)) {
    throw new DiscordObserverError("discord_daily_report_channel_invalid", false);
  }
  if (!env.DISCORD_BOT_TOKEN) {
    throw new DiscordObserverError("discord_bot_token_missing", false);
  }

  const nowMs = options.now?.() ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const scheduledAt = new Date(scheduledAtMs).toISOString();
  const reportDateKst = kstDateKey(scheduledAtMs);
  const targetGameDay = previousGameDayKey(scheduledAtMs);
  const runId = `daily-report-${env.ENVIRONMENT}-${reportDateKst}`;

  if (!(await beginRun(env, runId, scheduledAt, now))) {
    return { duplicate: true, reportDateKst };
  }

  let deliveredMessageId: string | null = null;
  try {
    const summary = await collectDailyOpsSummary(env, nowMs, reportDateKst, targetGameDay);
    const embed = buildDailyOpsReportEmbed(summary);
    const messageId = await deliverDailyReportWithRetry(
      env,
      embed,
      `daily-ops-${reportDateKst}`,
      options.fetchImpl,
      options.sleep,
    );
    deliveredMessageId = messageId;
    await finishRun(env, runId, { rows: 4, deltas: 0, alerts: 1 });
    return {
      sent: true,
      reportDateKst,
      targetGameDay: summary.targetGameDay,
      messageId,
    };
  } catch (error) {
    if (deliveredMessageId !== null) {
      console.error(
        JSON.stringify({
          event: "daily_ops_report_finish_failed",
          code: errorCode(error, "stats_observer"),
          messageId: deliveredMessageId,
        }),
      );
    }
    try {
      await failRun(env, runId, persistedErrorCode(error, "stats_observer"));
    } catch (recordError) {
      console.error(
        JSON.stringify({
          event: "daily_ops_report_failure_record_failed",
          code: errorCode(error, "stats_observer"),
          recordCode: errorCode(recordError, "stats_observer"),
        }),
      );
    }
    throw error;
  }
}

async function deliverDailyReportWithRetry(
  env: StatsObserverEnv,
  embed: DailyReportEmbed,
  nonce: string,
  fetchImpl?: typeof fetch,
  sleepImpl: (ms: number) => Promise<void> = defaultSleep,
): Promise<string> {
  try {
    return await deliverDailyReport(env, embed, nonce, fetchImpl);
  } catch (error) {
    if (!(error instanceof DiscordObserverError) || !error.retryable) {
      throw error;
    }
    const delayMs = error.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS;
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > MAX_RETRY_DELAY_MS) {
      throw error;
    }
    await sleepImpl(delayMs);
    return deliverDailyReport(env, embed, nonce, fetchImpl);
  }
}

export async function collectDailyOpsSummary(
  env: StatsObserverEnv,
  nowMs: number,
  reportDateKst = kstDateKey(nowMs),
  targetGameDay = previousGameDayKey(nowMs),
): Promise<DailyOpsSummary> {
  const windowStartIso = new Date(nowMs - ONE_DAY_MS).toISOString();
  const [guard, observer] = await Promise.all([
    readGuardSection(env.GUARD_DB, nowMs, windowStartIso),
    readObserverSection(env.OBSERVER_DB, windowStartIso),
  ]);

  const guardAction: CloudflareQuotaAction = guard.ok ? guard.action : "hard_stop";
  const readsAllowed = guard.ok && operationAllowed(guard.action, "statistics_read");

  const [stats, forecast] = readsAllowed
    ? await Promise.all([
        readStatsSection(env.STATS_DB, targetGameDay),
        readForecastSection(env.FORECAST_DB, env.ENVIRONMENT, windowStartIso),
      ])
    : [
        { ok: true as const, blockedByGuard: true as const, guardAction },
        env.FORECAST_DB
          ? { ok: true as const, connected: true as const, blockedByGuard: true as const, guardAction }
          : { ok: true as const, connected: false as const },
      ];

  return {
    environment: env.ENVIRONMENT,
    reportDateKst,
    targetGameDay,
    generatedAt: new Date(nowMs).toISOString(),
    guard,
    stats,
    observer,
    forecast,
  };
}

export function buildDailyOpsReportEmbed(summary: DailyOpsSummary): DailyReportEmbed {
  const severity = overallSeverity(summary);
  const statusLabel =
    severity === "critical" ? "점검 필요" : severity === "warning" ? "주의" : "정상";
  const color =
    severity === "critical" ? COLOR_CRITICAL : severity === "warning" ? COLOR_WARNING : COLOR_OK;

  const issues = collectIssues(summary);
  const header = [
    `## 운영 일일 보고 · ${statusLabel}`,
    `-# ${summary.reportDateKst} KST · 전일 게임일 ${shortGameDay(summary.targetGameDay)} 기준`,
  ].join("\n");

  const sections = [
    header,
    formatIssueCallout(issues, summary.observer),
    formatGuardSection(summary.guard),
    formatStatsSection(summary.stats, summary.targetGameDay, issues.length > 0),
    formatForecastSection(summary.forecast),
  ];

  return {
    description: sections.join("\n\n"),
    color,
    timestamp: summary.generatedAt,
  };
}

function overallSeverity(summary: DailyOpsSummary): "ok" | "warning" | "critical" {
  const { guard, stats, observer, forecast } = summary;
  if (!guard.ok || !stats.ok || !observer.ok || !forecast.ok) return "critical";

  const criticalGuard = guard.action !== "normal" && guard.action !== "warning";
  const criticalRuntime =
    !guard.runtime.ok || guard.runtime.errors > 0 || guard.runtime.exceededCpu > 0;
  const criticalObserver = observer.openCritical > 0;
  const criticalSolver = !stats.blockedByGuard && stats.solverFailures > 0;
  const criticalForecast =
    forecast.connected &&
    !forecast.blockedByGuard &&
    forecast.runsCompleted24h === 0 &&
    forecast.runsFailed24h > 0;
  if (criticalGuard || criticalRuntime || criticalObserver || criticalSolver || criticalForecast) {
    return "critical";
  }

  const warningGuard = guard.action === "warning" || guard.runsFailed24h > 0;
  const warningObserver = observer.openWarning > 0 || observer.runsFailed24h > 0;
  const warningStats =
    !stats.blockedByGuard && (stats.deliveryIssues > 0 || stats.submissionRejections > 0);
  const warningForecast =
    forecast.connected &&
    !forecast.blockedByGuard &&
    (forecast.runsCompleted24h === 0 ||
      forecast.runsFailed24h > 0 ||
      forecast.openAlerts > 0 ||
      forecast.pendingDecisions > 0);
  if (warningGuard || warningObserver || warningStats || warningForecast) return "warning";

  return "ok";
}

async function readGuardSection(
  db: D1Database,
  nowMs: number,
  windowStartIso: string,
): Promise<GuardSectionSummary> {
  try {
    const [stateRow, runsResult] = await Promise.all([
      db
        .prepare(
          `SELECT action, observed_at, period_start, period_end, evidence_json, evidence_hash,
                  current_percent, projected_percent, governing_metric
           FROM usage_guard_state WHERE singleton_id = 1`,
        )
        .first<{
          action: string;
          observed_at: string;
          period_start: string;
          period_end: string;
          evidence_json: string;
          evidence_hash: string;
          current_percent: number;
          projected_percent: number;
          governing_metric: string;
        }>(),
      db
        .prepare(
          `SELECT status, COUNT(*) AS count
           FROM usage_guard_runs
           WHERE started_at >= ?
           GROUP BY status`,
        )
        .bind(windowStartIso)
        .all<{ status: string; count: number }>(),
    ]);
    if (!stateRow) return { ok: false, errorCode: "usage_guard_evidence_missing" };

    const storedAction: CloudflareQuotaAction = QUOTA_ACTIONS.includes(
      stateRow.action as CloudflareQuotaAction,
    )
      ? (stateRow.action as CloudflareQuotaAction)
      : "hard_stop";
    const action = effectiveUsageGuardAction(
      {
        action: storedAction,
        observedAt: stateRow.observed_at,
        periodStart: stateRow.period_start,
        periodEnd: stateRow.period_end,
        evidenceHash: stateRow.evidence_hash,
      },
      nowMs,
    );

    const runCounts = countByKey(runsResult.results ?? [], "status");
    const runtime = await extractWorkerRuntime(stateRow.evidence_json, stateRow.evidence_hash, {
      observedAt: stateRow.observed_at,
      periodStart: stateRow.period_start,
      periodEnd: stateRow.period_end,
    });

    return {
      ok: true,
      action,
      storedAction,
      currentPercent: Number(stateRow.current_percent ?? 0),
      projectedPercent: Number(stateRow.projected_percent ?? 0),
      governingMetric: stateRow.governing_metric,
      observedAt: stateRow.observed_at,
      runsCompleted24h: runCounts.get("completed") ?? 0,
      runsFailed24h: runCounts.get("failure") ?? 0,
      runtime,
    };
  } catch (error) {
    return { ok: false, errorCode: errorCode(error, "stats_observer") };
  }
}

async function extractWorkerRuntime(
  evidenceJson: string,
  evidenceHash: string,
  expected: { observedAt: string; periodStart: string; periodEnd: string },
): Promise<WorkerRuntimeSummary> {
  try {
    if (!/^[0-9a-f]{64}$/.test(evidenceHash) || !evidenceJson) {
      return { ok: false, errorCode: "usage_guard_evidence_missing" };
    }
    const actualHash = await sha256Hex(evidenceJson);
    if (actualHash !== evidenceHash) {
      return { ok: false, errorCode: "usage_guard_evidence_missing" };
    }
    const parsed = assertD1QuotaEvidence(JSON.parse(evidenceJson) as unknown);
    if (
      parsed.observedAt !== expected.observedAt ||
      parsed.plan.periodStart !== expected.periodStart ||
      parsed.plan.periodEnd !== expected.periodEnd
    ) {
      return { ok: false, errorCode: "usage_guard_evidence_missing" };
    }
    let errors = 0;
    let exceededCpu = 0;
    const affectedWorkers: string[] = [];
    for (const worker of parsed.workerRuntime.workers) {
      errors += worker.errorsObserved;
      exceededCpu += worker.exceededCpuObserved;
      if (worker.errorsObserved > 0 || worker.exceededCpuObserved > 0) {
        affectedWorkers.push(worker.scriptName);
      }
    }
    return {
      ok: true,
      startedAt: parsed.workerRuntime.startedAt,
      endedAt: parsed.workerRuntime.endedAt,
      errors,
      exceededCpu,
      affectedWorkers: affectedWorkers.slice(0, 3),
    };
  } catch (error) {
    return { ok: false, errorCode: errorCode(error, "stats_observer") };
  }
}

async function readStatsSection(
  db: D1Database,
  targetGameDay: string,
): Promise<StatsSectionSummary> {
  try {
    const [dayRow, totalRow, solverRow, rejectionRow, deliveryRow] = await Promise.all([
      db
        .prepare(
          `SELECT COALESCE(events, 0) AS events,
                  COALESCE(attempts, 0) AS attempts,
                  COALESCE(great_successes, 0) AS great_successes
           FROM stats_public_game_day
           WHERE date_key = ?`,
        )
        .bind(targetGameDay)
        .first<{ events: number; attempts: number; great_successes: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(events), 0) AS events,
                  COALESCE(SUM(attempts), 0) AS attempts,
                  COALESCE(SUM(great_successes), 0) AS great_successes
           FROM stats_public_totals`,
        )
        .first<{ events: number; attempts: number; great_successes: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(events), 0) AS total
           FROM solver_failure_aggregates_game_day
           WHERE date_key = ?`,
        )
        .bind(targetGameDay)
        .first<{ total: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(events), 0) AS total
           FROM stats_submission_rejection_aggregates_game_day
           WHERE date_key = ?`,
        )
        .bind(targetGameDay)
        .first<{ total: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM(events), 0) AS total
           FROM stats_delivery_health_aggregates_game_day
           WHERE date_key = ?
             AND (
               outcome = 'dropped_nonretryable'
               OR age_bucket IN ('5m_15m', 'expired')
               OR attempts_bucket IN ('3_5', '6_plus')
             )`,
        )
        .bind(targetGameDay)
        .first<{ total: number }>(),
    ]);

    return {
      ok: true,
      blockedByGuard: false,
      gameDayEvents: Number(dayRow?.events ?? 0),
      gameDayAttempts: Number(dayRow?.attempts ?? 0),
      gameDayGreatSuccesses: Number(dayRow?.great_successes ?? 0),
      totalEvents: Number(totalRow?.events ?? 0),
      totalAttempts: Number(totalRow?.attempts ?? 0),
      totalGreatSuccesses: Number(totalRow?.great_successes ?? 0),
      solverFailures: Number(solverRow?.total ?? 0),
      submissionRejections: Number(rejectionRow?.total ?? 0),
      deliveryIssues: Number(deliveryRow?.total ?? 0),
    };
  } catch (error) {
    return { ok: false, errorCode: errorCode(error, "stats_observer") };
  }
}

async function readObserverSection(
  db: D1Database,
  windowStartIso: string,
): Promise<ObserverSectionSummary> {
  try {
    const [openResult, resolvedRow, runsResult] = await Promise.all([
      db
        .prepare(
          `SELECT severity, COUNT(*) AS count
           FROM observer_alerts
           WHERE state = 'open'
           GROUP BY severity`,
        )
        .all<{ severity: string; count: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM observer_alerts
           WHERE state = 'resolved' AND updated_at >= ?`,
        )
        .bind(windowStartIso)
        .first<{ count: number }>(),
      db
        .prepare(
          `SELECT status, COUNT(*) AS count
           FROM observer_runs
           WHERE started_at >= ? AND run_id NOT LIKE 'daily-report-%'
           GROUP BY status`,
        )
        .bind(windowStartIso)
        .all<{ status: string; count: number }>(),
    ]);

    const openCounts = countByKey(openResult.results ?? [], "severity");
    const runCounts = countByKey(runsResult.results ?? [], "status");

    return {
      ok: true,
      openCritical: openCounts.get("critical") ?? 0,
      openWarning: openCounts.get("warning") ?? 0,
      resolved24h: Number(resolvedRow?.count ?? 0),
      runsCompleted24h: runCounts.get("completed") ?? 0,
      runsFailed24h: runCounts.get("failure") ?? 0,
    };
  } catch (error) {
    return { ok: false, errorCode: errorCode(error, "stats_observer") };
  }
}

async function readForecastSection(
  db: D1Database | undefined,
  environment: StatsObserverEnv["ENVIRONMENT"],
  windowStartIso: string,
): Promise<ForecastSectionSummary> {
  if (!db) return { ok: true, connected: false };
  try {
    const [runsResult, postsRow, pendingRow, alertsRow] = await Promise.all([
      db
        .prepare(
          `SELECT status, COUNT(*) AS count,
                  MAX(CASE WHEN status = 'completed' THEN finished_at END) AS last_completed_at
           FROM forecast_v2_monitor_runs
           WHERE started_at >= ?
           GROUP BY status`,
        )
        .bind(windowStartIso)
        .all<{ status: string; count: number; last_completed_at: string | null }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM forecast_v2_post_versions
           WHERE fetched_at >= ?`,
        )
        .bind(windowStartIso)
        .first<{ count: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM forecast_v2_decision_requests
           WHERE status = 'pending'`,
        )
        .first<{ count: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM forecast_ops_alerts
           WHERE environment = ? AND state = 'open'`,
        )
        .bind(environment)
        .first<{ count: number }>(),
    ]);

    const rows = runsResult.results ?? [];
    const runCounts = countByKey(rows, "status");
    const lastCompletedAt =
      rows.find((row) => row.status === "completed")?.last_completed_at ?? null;

    return {
      ok: true,
      connected: true,
      blockedByGuard: false,
      runsCompleted24h: runCounts.get("completed") ?? 0,
      runsFailed24h: runCounts.get("failed") ?? 0,
      runsHeld24h: runCounts.get("held") ?? 0,
      lastCompletedAt,
      newPosts24h: Number(postsRow?.count ?? 0),
      pendingDecisions: Number(pendingRow?.count ?? 0),
      openAlerts: Number(alertsRow?.count ?? 0),
    };
  } catch (error) {
    return { ok: false, errorCode: errorCode(error, "stats_observer") };
  }
}

function collectIssues(summary: DailyOpsSummary): string[][] {
  const issues: string[][] = [];
  const { guard, stats, observer, forecast } = summary;

  if (!guard.ok) issues.push([`• Guard 조회 실패 (\`${guard.errorCode}\`)`]);
  if (!observer.ok) issues.push([`• Observer 조회 실패 (\`${observer.errorCode}\`)`]);
  if (!stats.ok) issues.push([`• 통계 DB 조회 실패 (\`${stats.errorCode}\`)`]);
  if (!forecast.ok) issues.push([`• 공지 수집기 DB 조회 실패 (\`${forecast.errorCode}\`)`]);

  if (guard.ok) {
    if (!guard.runtime.ok) {
      issues.push([`• Worker 런타임 증거 확인 불가 (\`${guard.runtime.errorCode}\`)`]);
    } else if (guard.runtime.errors > 0 || guard.runtime.exceededCpu > 0) {
      const runtimeParts: string[] = [];
      if (guard.runtime.errors > 0) {
        runtimeParts.push(`오류 **${fmtInt(guard.runtime.errors)}건**`);
      }
      if (guard.runtime.exceededCpu > 0) {
        runtimeParts.push(`CPU 초과 **${fmtInt(guard.runtime.exceededCpu)}건**`);
      }
      const windowLabel = formatRuntimeWindow(guard.runtime.startedAt, guard.runtime.endedAt);
      const entry = [`• Worker 런타임 ${runtimeParts.join(" · ")} (${windowLabel})`];
      if (guard.runtime.affectedWorkers.length > 0) {
        entry.push(
          `\u00A0\u00A0${guard.runtime.affectedWorkers.map((worker) => `\`${worker}\``).join(" · ")}`,
        );
      }
      issues.push(entry);
    }
  }

  const alertParts: string[] = [];
  if (observer.ok) {
    const openTotal = observer.openCritical + observer.openWarning;
    if (openTotal > 0) {
      if (observer.openCritical > 0 && observer.openWarning > 0) {
        alertParts.push(
          `Observer **${fmtInt(openTotal)}건** (오류 ${fmtInt(observer.openCritical)} · 경고 ${fmtInt(observer.openWarning)})`,
        );
      } else if (observer.openCritical > 0) {
        alertParts.push(`Observer **${fmtInt(observer.openCritical)}건**`);
      } else {
        alertParts.push(`Observer 경고 **${fmtInt(observer.openWarning)}건**`);
      }
    }
  }
  if (forecast.ok && forecast.connected && !forecast.blockedByGuard && forecast.openAlerts > 0) {
    alertParts.push(`공지 수집기 **${fmtInt(forecast.openAlerts)}건**`);
  }
  if (alertParts.length > 0) {
    issues.push([`• 미해결 운영 알림 — ${alertParts.join(" · ")}`]);
  }

  if (stats.ok && !stats.blockedByGuard) {
    const statIssues = formatStatIssueParts(stats);
    if (statIssues.length > 0) {
      issues.push([`• 전일 통계 이슈 — ${statIssues.join(" · ")}`]);
    }
  }

  if (guard.ok && (guard.action !== "normal" || guard.runsFailed24h > 0)) {
    if (guard.action !== "normal") {
      const details: string[] = [];
      if (guard.action !== guard.storedAction) {
        details.push(`저장값 ${guard.storedAction} · 근거 지연`);
      }
      if (guard.runsFailed24h > 0) {
        details.push(`24h 실행 실패 ${fmtInt(guard.runsFailed24h)}건`);
      }
      const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
      issues.push([`• Guard 상태 \`${guard.action}\`${suffix}`]);
    } else {
      issues.push([`• Guard 24h 실행 실패 **${fmtInt(guard.runsFailed24h)}건**`]);
    }
  }

  if (observer.ok && observer.runsFailed24h > 0) {
    issues.push([`• Observer 24h 실행 실패 **${fmtInt(observer.runsFailed24h)}건**`]);
  }

  if (forecast.ok && forecast.connected && !forecast.blockedByGuard) {
    if (forecast.runsCompleted24h === 0) {
      const details: string[] = [];
      if (forecast.runsFailed24h > 0) details.push(`실패 ${fmtInt(forecast.runsFailed24h)}건`);
      if (forecast.runsHeld24h > 0) details.push(`보류 ${fmtInt(forecast.runsHeld24h)}건`);
      const suffix = details.length > 0 ? ` (${details.join(" · ")})` : "";
      issues.push([`• 공지 수집기 24h 완료 없음${suffix}`]);
    } else if (forecast.runsFailed24h > 0) {
      issues.push([`• 공지 수집기 24h 실행 실패 **${fmtInt(forecast.runsFailed24h)}건**`]);
    }
    if (forecast.pendingDecisions > 0) {
      issues.push([`• 공지 수집기 승인 대기 **${fmtInt(forecast.pendingDecisions)}건**`]);
    }
  }

  return issues;
}

function formatIssueCallout(issues: string[][], observer: ObserverSectionSummary): string {
  if (issues.length === 0) {
    if (observer.ok && observer.resolved24h > 0) {
      return `> **특이사항 없음** — 미해결 오류·경고 0건 · 24h 복구 ${fmtInt(observer.resolved24h)}건`;
    }
    return "> **특이사항 없음** — 오류 · 경고 · 지연 0건";
  }
  const lines = [`> **확인 필요 ${fmtInt(issues.length)}건**`];
  for (const entry of issues) {
    for (const line of entry) {
      lines.push(`> ${line}`);
    }
  }
  return lines.join("\n");
}

function formatGuardSection(guard: GuardSectionSummary): string {
  const lines = ["### Cloudflare 할당량"];
  if (!guard.ok) {
    lines.push(`조회 실패 (\`${guard.errorCode}\`)`);
    return lines.join("\n");
  }
  const metric = METRIC_LABELS[guard.governingMetric] ?? guard.governingMetric;
  const escalation =
    guard.action !== guard.storedAction
      ? ` (저장값 ${guard.storedAction} · 근거 지연)`
      : "";
  lines.push(`월간 사용률 **${guard.currentPercent.toFixed(2)}%**`);
  lines.push(`월말 예상 **${guard.projectedPercent.toFixed(2)}%** \`${metric}\``);
  lines.push(`-# Guard ${guard.action}${escalation} · ${kstShort(guard.observedAt)} 갱신`);
  return lines.join("\n");
}

function formatStatsSection(
  stats: StatsSectionSummary,
  targetGameDay: string,
  hasAnyIssues: boolean,
): string {
  const lines = ["### 통계 기록"];
  if (!stats.ok) {
    lines.push(`조회 실패 (\`${stats.errorCode}\`)`);
    return lines.join("\n");
  }
  if (stats.blockedByGuard) {
    lines.push(`조회 생략 (Guard \`${stats.guardAction}\` 차단)`);
    return lines.join("\n");
  }
  const dayRate = fmtRate(stats.gameDayGreatSuccesses, stats.gameDayAttempts);
  const totalRate = fmtRate(stats.totalGreatSuccesses, stats.totalAttempts);
  lines.push(`**전일 (${shortGameDay(targetGameDay)})**`);
  lines.push(
    `기록 **${fmtInt(stats.gameDayEvents)}건** · 시도 ${fmtInt(stats.gameDayAttempts)}회 · 대성공 **${fmtInt(stats.gameDayGreatSuccesses)}회** \`${dayRate}\``,
  );
  lines.push("");
  lines.push("**누적**");
  lines.push(
    `기록 **${fmtInt(stats.totalEvents)}건** · 시도 ${fmtInt(stats.totalAttempts)}회 · 대성공 **${fmtInt(stats.totalGreatSuccesses)}회** \`${totalRate}\``,
  );

  const issueParts = formatStatIssueParts(stats, false);
  if (issueParts.length > 0) {
    lines.push(`-# 전일 이슈: ${issueParts.join(" · ")}`);
  } else if (hasAnyIssues) {
    lines.push("-# Solver 실패 · 제출 거부 · 전달 지연 모두 0건");
  }
  return lines.join("\n");
}

function formatStatIssueParts(
  stats: Extract<StatsSectionSummary, { ok: true; blockedByGuard: false }>,
  bold = true,
): string[] {
  const count = (n: number) => (bold ? `**${fmtInt(n)}건**` : `${fmtInt(n)}건`);
  const parts: string[] = [];
  if (stats.solverFailures > 0) parts.push(`Solver 실패 ${count(stats.solverFailures)}`);
  if (stats.submissionRejections > 0) {
    parts.push(`제출 거부 ${count(stats.submissionRejections)}`);
  }
  if (stats.deliveryIssues > 0) parts.push(`전달 지연·실패 ${count(stats.deliveryIssues)}`);
  return parts;
}

function formatForecastSection(forecast: ForecastSectionSummary): string {
  const lines = ["### 공지 수집기"];
  if (!forecast.ok) {
    lines.push(`조회 실패 (\`${forecast.errorCode}\`)`);
    return lines.join("\n");
  }
  if (!forecast.connected) {
    lines.push("미연결");
    return lines.join("\n");
  }
  if (forecast.blockedByGuard) {
    lines.push(`조회 생략 (Guard \`${forecast.guardAction}\` 차단)`);
    return lines.join("\n");
  }

  let statusText = "정상 가동 중";
  if (forecast.runsCompleted24h === 0) {
    if (forecast.runsFailed24h > 0) {
      statusText = `수집 실패 (24h 완료 없음 · 실패 ${fmtInt(forecast.runsFailed24h)}건)`;
    } else if (forecast.runsHeld24h > 0) {
      statusText = `수집 보류 중 (24h 완료 없음 · 보류 ${fmtInt(forecast.runsHeld24h)}건)`;
    } else {
      statusText = "24h 내 수집 완료 없음";
    }
  } else if (forecast.runsFailed24h > 0) {
    statusText = `가동 중 (24h 실패 ${fmtInt(forecast.runsFailed24h)}건)`;
  }

  const postsText = forecast.newPosts24h > 0 ? `**${fmtInt(forecast.newPosts24h)}건**` : "**없음**";
  lines.push(`${statusText} · 24h 신규 공지 ${postsText}`);

  const activeParts: string[] = [];
  if (forecast.openAlerts > 0) activeParts.push(`미해결 알림 **${fmtInt(forecast.openAlerts)}건**`);
  if (forecast.pendingDecisions > 0) {
    activeParts.push(`승인 대기 **${fmtInt(forecast.pendingDecisions)}건**`);
  }
  if (activeParts.length > 0) {
    lines.push(activeParts.join(" · "));
  }

  const subParts = [
    forecast.lastCompletedAt
      ? `최근 수집 완료 ${kstShort(forecast.lastCompletedAt)}`
      : "최근 완료 24h 내 없음",
  ];
  if (forecast.pendingDecisions === 0) {
    subParts.push("승인 대기 없음");
  } else if (forecast.runsHeld24h > 0 && forecast.runsCompleted24h > 0) {
    subParts.push(`보류 ${fmtInt(forecast.runsHeld24h)}건`);
  }
  lines.push(`-# ${subParts.join(" · ")}`);
  return lines.join("\n");
}

function shortGameDay(dateKey: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateKey) ? dateKey.slice(5) : dateKey;
}

function formatRuntimeWindow(startedAt: string, endedAt: string): string {
  const durationMs = Date.parse(endedAt) - Date.parse(startedAt);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "최근 구간";
  const minutes = Math.round(durationMs / 60_000);
  if (minutes >= 60 && minutes % 60 === 0) return `최근 ${minutes / 60}h`;
  if (minutes >= 60) return `최근 ${(minutes / 60).toFixed(1)}h`;
  return `최근 ${minutes}m`;
}

function countByKey<K extends string>(
  rows: Array<Record<K, string> & { count: number }>,
  key: K,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(String(row[key]), Number(row.count ?? 0));
  }
  return counts;
}

function fmtInt(value: number): string {
  return Number.isFinite(value) ? Math.trunc(value).toLocaleString("en-US") : "0";
}

function fmtRate(numerator: number, denominator: number): string {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return "0.0%";
  }
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function kstShort(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "알 수 없음";
  const shifted = new Date(ms + KST_OFFSET_MS);
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = String(shifted.getUTCHours()).padStart(2, "0");
  const minute = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${month}/${day} ${hour}:${minute}`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
