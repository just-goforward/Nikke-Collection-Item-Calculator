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

  return {
    title: `운영 일일 보고 (${summary.reportDateKst} KST) · ${statusLabel}`,
    color,
    fields: [
      { name: "1. Cloudflare 할당량 · Guard", value: formatGuardSection(summary.guard) },
      {
        name: `2. 통계 기록 (${summary.targetGameDay} 게임일)`,
        value: formatStatsSection(summary.stats),
      },
      {
        name: "3. 오류 · 경고 · 런타임",
        value: formatIssuesSection(summary.observer, summary.stats, summary.guard),
      },
      { name: "4. 공지 수집기 (Forecast)", value: formatForecastSection(summary.forecast) },
    ],
    footer: {
      text: `환경: ${summary.environment} · 게임일 기준 05:00 KST · 24h·월간 기준 병기`,
    },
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

function formatGuardSection(guard: GuardSectionSummary): string {
  if (!guard.ok) return `조회 실패 (\`${guard.errorCode}\`)`;
  const metric = METRIC_LABELS[guard.governingMetric] ?? guard.governingMetric;
  const escalation =
    guard.action !== guard.storedAction
      ? ` (저장값 ${guard.storedAction} · 근거 지연)`
      : "";
  return [
    `상태: **${guard.action}**${escalation} · 월간 현재 ${guard.currentPercent.toFixed(2)}% / 월말 예상 ${guard.projectedPercent.toFixed(2)}% (${metric})`,
    `실행 24h: 성공 ${fmtInt(guard.runsCompleted24h)} / 실패 ${fmtInt(guard.runsFailed24h)} · 기준 ${kstShort(guard.observedAt)}`,
  ].join("\n");
}

function formatStatsSection(stats: StatsSectionSummary): string {
  if (!stats.ok) return `조회 실패 (\`${stats.errorCode}\`)`;
  if (stats.blockedByGuard) return `조회 생략 (Guard \`${stats.guardAction}\` 차단)`;
  const dayRate = fmtRate(stats.gameDayGreatSuccesses, stats.gameDayAttempts);
  const totalRate = fmtRate(stats.totalGreatSuccesses, stats.totalAttempts);
  return [
    `전일: 기록 ${fmtInt(stats.gameDayEvents)}건 · 시도 ${fmtInt(stats.gameDayAttempts)}회 · 대성공 ${fmtInt(stats.gameDayGreatSuccesses)}회 (${dayRate})`,
    `누적: 기록 ${fmtInt(stats.totalEvents)}건 · 시도 ${fmtInt(stats.totalAttempts)}회 · 대성공 ${fmtInt(stats.totalGreatSuccesses)}회 (${totalRate})`,
  ].join("\n");
}

function formatIssuesSection(
  observer: ObserverSectionSummary,
  stats: StatsSectionSummary,
  guard: GuardSectionSummary,
): string {
  const lines: string[] = [];
  if (!observer.ok) {
    lines.push(`Observer: 조회 실패 (\`${observer.errorCode}\`)`);
  } else {
    const openTotal = observer.openCritical + observer.openWarning;
    lines.push(
      `미해결 알림: ${fmtInt(openTotal)}건 (오류 ${fmtInt(observer.openCritical)} · 경고 ${fmtInt(observer.openWarning)}) · 24h 복구 ${fmtInt(observer.resolved24h)}건`,
    );
    lines.push(
      `Observer 24h: 성공 ${fmtInt(observer.runsCompleted24h)} / 실패 ${fmtInt(observer.runsFailed24h)}`,
    );
  }
  if (!stats.ok) {
    lines.push(`전일 통계 이슈: 조회 실패 (\`${stats.errorCode}\`)`);
  } else if (stats.blockedByGuard) {
    lines.push(`전일 통계 이슈: 조회 생략 (Guard \`${stats.guardAction}\` 차단)`);
  } else {
    lines.push(
      `전일 통계 이슈: Solver 실패 ${fmtInt(stats.solverFailures)} · 제출 거부 ${fmtInt(stats.submissionRejections)} · 전달 지연·실패 ${fmtInt(stats.deliveryIssues)}`,
    );
  }
  if (!guard.ok) {
    lines.push(`Worker 런타임: 확인 불가 (\`${guard.errorCode}\`)`);
  } else if (!guard.runtime.ok) {
    lines.push(`Worker 런타임: 증거 확인 불가 (\`${guard.runtime.errorCode}\`)`);
  } else {
    const windowLabel = formatRuntimeWindow(guard.runtime.startedAt, guard.runtime.endedAt);
    const suffix =
      guard.runtime.affectedWorkers.length > 0
        ? ` (${guard.runtime.affectedWorkers.join(", ")})`
        : "";
    lines.push(
      `Worker 런타임(${windowLabel}): 오류 ${fmtInt(guard.runtime.errors)} · CPU 초과 ${fmtInt(guard.runtime.exceededCpu)}${suffix}`,
    );
  }
  return lines.join("\n");
}

function formatForecastSection(forecast: ForecastSectionSummary): string {
  if (!forecast.ok) return `조회 실패 (\`${forecast.errorCode}\`)`;
  if (!forecast.connected) return "미연결";
  if (forecast.blockedByGuard) return `조회 생략 (Guard \`${forecast.guardAction}\` 차단)`;
  const lastText = forecast.lastCompletedAt ? kstShort(forecast.lastCompletedAt) : "24h 내 없음";
  const heldPart = forecast.runsHeld24h > 0 ? ` / 보류 ${fmtInt(forecast.runsHeld24h)}` : "";
  return [
    `수집 24h: 성공 ${fmtInt(forecast.runsCompleted24h)} / 실패 ${fmtInt(forecast.runsFailed24h)}${heldPart} · 최근 완료 ${lastText}`,
    `수집 공지 24h: ${fmtInt(forecast.newPosts24h)}건 · 승인 대기: ${fmtInt(forecast.pendingDecisions)}건 · 미해결 알림: ${fmtInt(forecast.openAlerts)}건`,
  ].join("\n");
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
