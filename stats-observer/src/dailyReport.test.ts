import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMetricEvidence,
  CLOUDFLARE_PAID_INCLUDED_LIMITS,
  CLOUDFLARE_PAID_THRESHOLDS,
  type CloudflareQuotaAction,
  D1_DATABASE_IDS,
  type D1QuotaEvidence,
} from "../../shared/d1QuotaEvidence";
import statsSchema from "../fixtures/stats-schema.sql?raw";
import observerSchema from "../schema.sql?raw";
import {
  buildDailyOpsReportEmbed,
  DAILY_REPORT_CRON,
  kstDateKey,
  previousGameDayKey,
  runDailyOpsReport,
} from "./dailyReport";
import type { StatsObserverEnv } from "./types";
import worker from "./worker";

const REPORT_SCHEDULED_MS = Date.parse("2026-12-07T00:05:00.000Z"); // 2026-12-07 09:05 KST
const DAILY_CHANNEL_ID = "1561375968441143306";
const ALERT_CHANNEL_ID = "1561376052209778769";

const STATS_PUBLIC_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS stats_public_totals (
  grade TEXT NOT NULL,
  level INTEGER NOT NULL,
  kit TEXT NOT NULL,
  events INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  great_successes INTEGER NOT NULL,
  PRIMARY KEY (grade, level, kit)
);
CREATE TABLE IF NOT EXISTS stats_public_game_day (
  date_key TEXT PRIMARY KEY NOT NULL,
  events INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  great_successes INTEGER NOT NULL
);
`;

const GUARD_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS usage_guard_state (
  singleton_id INTEGER PRIMARY KEY,
  action TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  current_percent REAL NOT NULL,
  projected_percent REAL NOT NULL,
  governing_metric TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_guard_runs (
  run_id TEXT PRIMARY KEY,
  scheduled_at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  deployment_sha TEXT NOT NULL
);
`;

const FORECAST_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS forecast_v2_monitor_runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  stream_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS forecast_v2_post_versions (
  version_id TEXT PRIMARY KEY NOT NULL,
  feed_id TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forecast_v2_decision_requests (
  decision_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forecast_ops_alerts (
  alert_key TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  state TEXT NOT NULL
);
`;

function forecastDb(): D1Database {
  const db = (env as unknown as { FORECAST_DB?: D1Database }).FORECAST_DB;
  if (!db) throw new Error("FORECAST_DB test binding missing");
  return db;
}

function productionEnv(overrides: Partial<StatsObserverEnv> = {}): StatsObserverEnv {
  return {
    STATS_DB: env.STATS_DB,
    OBSERVER_DB: env.OBSERVER_DB,
    GUARD_DB: env.GUARD_DB,
    FORECAST_DB: forecastDb(),
    ENVIRONMENT: "production",
    DEPLOY_SHA: "a".repeat(40),
    DISCORD_BOT_TOKEN: "test-discord-token",
    DISCORD_ALERT_CHANNEL_ID: ALERT_CHANNEL_ID,
    DISCORD_DAILY_REPORT_CHANNEL_ID: DAILY_CHANNEL_ID,
    ...overrides,
  };
}

describe("daily ops report date boundaries", () => {
  it("computes KST report date and previous completed 05:00 KST game day accurately", () => {
    expect(kstDateKey(REPORT_SCHEDULED_MS)).toBe("2026-12-07");
    expect(previousGameDayKey(REPORT_SCHEDULED_MS)).toBe("2026-12-06");
    // 2026-12-07 04:59:59 KST: 2026-12-06 game day is still active, so previous completed is 2026-12-05
    expect(previousGameDayKey(Date.parse("2026-12-06T19:59:59.000Z"))).toBe("2026-12-05");
    // 2026-12-07 05:00:00 KST: 2026-12-07 game day just started, so previous completed is 2026-12-06
    expect(previousGameDayKey(Date.parse("2026-12-06T20:00:00.000Z"))).toBe("2026-12-06");
  });
});

describe("daily ops report D1 integration", () => {
  beforeEach(async () => {
    await reset();
    await applySql(env.STATS_DB, statsSchema);
    await applySql(env.STATS_DB, STATS_PUBLIC_TABLES_SQL);
    await applySql(env.OBSERVER_DB, observerSchema);
    await applySql(env.GUARD_DB, GUARD_TABLES_SQL);
    await applySql(forecastDb(), FORECAST_TABLES_SQL);
  });

  it("collects all four areas accurately and delivers one Korean embed with date-scoped idempotency", async () => {
    await seedGuard(env.GUARD_DB, {
      nowMs: REPORT_SCHEDULED_MS,
      observedAtMs: REPORT_SCHEDULED_MS - 10 * 60_000,
      action: "normal",
      currentPercent: 1.63,
      projectedPercent: 10.39,
      governingMetric: "d1RowsWritten",
      runsCompleted24h: 95,
      runsFailed24h: 0,
    });

    await env.STATS_DB.batch([
      env.STATS_DB.prepare(
        "INSERT INTO stats_public_game_day (date_key, events, attempts, great_successes) VALUES (?, ?, ?, ?)",
      ).bind("2026-12-06", 12, 30, 6),
      env.STATS_DB.prepare(
        "INSERT INTO stats_public_game_day (date_key, events, attempts, great_successes) VALUES (?, ?, ?, ?)",
      ).bind("2026-12-07", 99, 99, 99),
      env.STATS_DB.prepare(
        "INSERT INTO stats_public_totals (grade, level, kit, events, attempts, great_successes) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("SR", 5, "blue", 1000, 2500, 500),
      env.STATS_DB.prepare(
        "INSERT INTO stats_public_totals (grade, level, kit, events, attempts, great_successes) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("R", 3, "purple", 500, 1500, 300),
      // Non-alertable retried_success should not be counted as a delivery issue
      env.STATS_DB.prepare(
        `INSERT INTO stats_delivery_health_aggregates_game_day
          (date_key, outcome, event_kind, attempts_bucket, age_bucket, last_failure_class, app_revision, events, first_seen, last_seen)
         VALUES ('2026-12-06', 'retried_success', 'kit_result', '2', '2m_5m', 'network', ?, 4, 1, 1)`,
      ).bind("a".repeat(40)),
    ]);

    await env.OBSERVER_DB.batch([
      env.OBSERVER_DB.prepare(
        `INSERT INTO observer_runs (run_id, scheduled_at, started_at, finished_at, status, deployment_sha)
         VALUES ('obs-production-1', ?, ?, ?, 'completed', ?)`,
      ).bind(
        iso(REPORT_SCHEDULED_MS - 30 * 60_000),
        iso(REPORT_SCHEDULED_MS - 30 * 60_000),
        iso(REPORT_SCHEDULED_MS - 29 * 60_000),
        "a".repeat(40),
      ),
      env.OBSERVER_DB.prepare(
        `INSERT INTO observer_runs (run_id, scheduled_at, started_at, finished_at, status, deployment_sha)
         VALUES ('daily-report-production-2026-12-06', ?, ?, ?, 'failure', ?)`,
      ).bind(
        iso(REPORT_SCHEDULED_MS - 23 * 60 * 60_000),
        iso(REPORT_SCHEDULED_MS - 23 * 60 * 60_000),
        iso(REPORT_SCHEDULED_MS - 23 * 60 * 60_000),
        "a".repeat(40),
      ),
      env.OBSERVER_DB.prepare(
        `INSERT INTO observer_alerts
          (fingerprint, source_kind, severity, error_code, state, context_json, first_seen, last_seen,
           window_started_at, window_count, total_count, send_status, updated_at)
         VALUES (?, 'solver_failure', 'warning', 'memo_full', 'resolved', '{}', ?, ?, ?, 1, 1, 'sent', ?)`,
      ).bind(
        "1".repeat(64),
        iso(REPORT_SCHEDULED_MS - 5 * 60 * 60_000),
        iso(REPORT_SCHEDULED_MS - 4 * 60 * 60_000),
        iso(REPORT_SCHEDULED_MS - 5 * 60 * 60_000),
        iso(REPORT_SCHEDULED_MS - 2 * 60 * 60_000),
      ),
    ]);

    const fdb = forecastDb();
    await fdb.batch([
      fdb
        .prepare(
          `INSERT INTO forecast_v2_monitor_runs (run_id, stream_id, generation, kind, status, started_at, finished_at)
           VALUES ('run-1', 's1', 1, 'new', 'completed', ?, ?)`,
        )
        .bind(iso(REPORT_SCHEDULED_MS - 15 * 60_000), iso(REPORT_SCHEDULED_MS - 14 * 60_000)),
      fdb
        .prepare(
          `INSERT INTO forecast_v2_monitor_runs (run_id, stream_id, generation, kind, status, started_at, finished_at)
           VALUES ('run-old', 's1', 0, 'new', 'failed', ?, ?)`,
        )
        .bind(iso(REPORT_SCHEDULED_MS - 30 * 60 * 60_000), iso(REPORT_SCHEDULED_MS - 30 * 60 * 60_000)),
      fdb
        .prepare(
          `INSERT INTO forecast_v2_post_versions (version_id, feed_id, fetched_at) VALUES ('v1', 'f1', ?)`,
        )
        .bind(iso(REPORT_SCHEDULED_MS - 60 * 60_000)),
      // Staging alert must not be counted in production report
      fdb
        .prepare(
          `INSERT INTO forecast_ops_alerts (alert_key, environment, state) VALUES ('a-stg', 'staging', 'open')`,
        ),
    ]);

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "998877665544332211" }));
    const result = await runDailyOpsReport(productionEnv(), REPORT_SCHEDULED_MS, {
      fetchImpl,
      now: () => REPORT_SCHEDULED_MS,
    });

    expect(result).toEqual({
      sent: true,
      reportDateKst: "2026-12-07",
      targetGameDay: "2026-12-06",
      messageId: "998877665544332211",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(`https://discord.com/api/v10/channels/${DAILY_CHANNEL_ID}/messages`);
    const payload = JSON.parse(String(init?.body)) as {
      allowed_mentions: { parse: string[] };
      nonce: string;
      enforce_nonce: boolean;
      embeds: Array<{
        description: string;
        color: number;
      }>;
    };
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.nonce).toBe("daily-ops-2026-12-07");
    expect(payload.enforce_nonce).toBe(true);
    const embed = payload.embeds[0];
    expect(embed?.color).toBe(0x2ecc71);
    const desc = embed?.description ?? "";
    expect(desc).toContain("## 운영 일일 보고 · 정상");
    expect(desc).toContain("-# 2026-12-07 KST · 전일 게임일 12-06 기준");
    expect(desc).toContain("> **특이사항 없음** — 미해결 오류·경고 0건 · 24h 복구 1건");
    expect(desc).toContain("### Cloudflare 할당량\n월간 사용률 **1.63%**\n월말 예상 **10.39%** `D1 쓰기`");
    expect(desc).toContain("-# Guard normal · 12/7 08:55 갱신");
    expect(desc).toContain(
      "### 통계 기록\n**전일 (12-06)**\n기록 **12건** · 시도 30회 · 대성공 **6회** `20.0%`\n\n**누적**\n기록 **1,500건** · 시도 4,000회 · 대성공 **800회** `20.0%`",
    );
    expect(desc).toContain("### 공지 수집기\n정상 가동 중 · 24h 신규 공지 **1건**");
    expect(desc).toContain("-# 최근 수집 완료 12/7 08:51 · 승인 대기 없음");
    // Healthy run omits cron run-count noise and zero-issue enumerations
    expect(desc).not.toContain("Observer 24h:");
    expect(desc).not.toContain("성공 95");
    expect(desc).not.toContain("Solver 실패");

    // Duplicate invocation on the same KST day across redeploys must not double-send
    const duplicate = await runDailyOpsReport(
      productionEnv({ DEPLOY_SHA: "b".repeat(40) }),
      REPORT_SCHEDULED_MS + 60_000,
      { fetchImpl, now: () => REPORT_SCHEDULED_MS + 60_000 },
    );
    expect(duplicate).toEqual({ duplicate: true, reportDateKst: "2026-12-07" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const runRow = await env.OBSERVER_DB.prepare(
      "SELECT status, duplicate_attempts FROM observer_runs WHERE run_id = ?",
    )
      .bind("daily-report-production-2026-12-07")
      .first<{ status: string; duplicate_attempts: number }>();
    expect(runRow).toEqual({ status: "completed", duplicate_attempts: 1 });
  });

  it("never sends from staging even if daily report channel is populated", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await runDailyOpsReport(
      productionEnv({ ENVIRONMENT: "staging" }),
      REPORT_SCHEDULED_MS,
      { fetchImpl, now: () => REPORT_SCHEDULED_MS },
    );
    expect(result).toEqual({ skipped: "non_production" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      await env.OBSERVER_DB.prepare("SELECT COUNT(*) AS count FROM observer_runs").first(),
    ).toEqual({ count: 0 });
  });

  it("skips when daily report channel is unset in production", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await runDailyOpsReport(
      productionEnv({ DISCORD_DAILY_REPORT_CHANNEL_ID: "   " }),
      REPORT_SCHEDULED_MS,
      { fetchImpl, now: () => REPORT_SCHEDULED_MS },
    );
    expect(result).toEqual({ skipped: "not_configured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("suppresses STATS_DB and FORECAST_DB reads under hard_stop while still alerting operators", async () => {
    // Drop stats and forecast tables to prove neither DB is queried when Guard is hard_stop
    await env.STATS_DB.exec("DROP TABLE stats_public_game_day;");
    await forecastDb().exec("DROP TABLE forecast_v2_monitor_runs;");
    await seedGuard(env.GUARD_DB, {
      nowMs: REPORT_SCHEDULED_MS,
      observedAtMs: REPORT_SCHEDULED_MS - 3 * 60 * 60_000, // stale >= 120m -> hard_stop
      action: "normal",
      currentPercent: 1.5,
      projectedPercent: 8.0,
      governingMetric: "d1RowsWritten",
    });

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "554433221100998877" }));
    await runDailyOpsReport(productionEnv(), REPORT_SCHEDULED_MS, {
      fetchImpl,
      now: () => REPORT_SCHEDULED_MS,
    });

    const payload = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      embeds: Array<{ description: string; color: number }>;
    };
    const embed = payload.embeds[0];
    expect(embed?.color).toBe(0xe74c3c);
    const desc = embed?.description ?? "";
    expect(desc).toContain("## 운영 일일 보고 · 점검 필요");
    expect(desc).toContain("> **확인 필요 1건**");
    expect(desc).toContain("> • Guard 상태 `hard_stop` (저장값 normal · 근거 지연)");
    expect(desc).toContain("-# Guard hard_stop (저장값 normal · 근거 지연)");
    expect(desc).toContain("### 통계 기록\n조회 생략 (Guard `hard_stop` 차단)");
    expect(desc).toContain("### 공지 수집기\n조회 생략 (Guard `hard_stop` 차단)");
  });

  it("distinguishes corrupt guard evidence and dropped delivery events from clean zero counts", async () => {
    await seedGuard(env.GUARD_DB, {
      nowMs: REPORT_SCHEDULED_MS,
      observedAtMs: REPORT_SCHEDULED_MS - 5 * 60_000,
      action: "normal",
      corruptEvidenceHash: true,
    });
    await env.STATS_DB.prepare(
      `INSERT INTO stats_delivery_health_aggregates_game_day
        (date_key, outcome, event_kind, attempts_bucket, age_bucket, last_failure_class, app_revision, events, first_seen, last_seen)
       VALUES ('2026-12-06', 'dropped_nonretryable', 'kit_result', '1', 'lt_30s', 'contract_rejected', ?, 3, 1, 1)`,
    )
      .bind("a".repeat(40))
      .run();

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "443322110099887766" }));
    const envWithoutForecast = productionEnv();
    delete envWithoutForecast.FORECAST_DB;
    await runDailyOpsReport(envWithoutForecast, REPORT_SCHEDULED_MS, {
      fetchImpl,
      now: () => REPORT_SCHEDULED_MS,
    });

    const payload = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      embeds: Array<{ description: string }>;
    };
    const desc = payload.embeds[0]?.description ?? "";
    expect(desc).toContain("## 운영 일일 보고 · 점검 필요");
    expect(desc).toContain("> **확인 필요 2건**");
    expect(desc).toContain("> • Worker 런타임 증거 확인 불가 (`usage_guard_evidence_missing`)");
    expect(desc).toContain("> • 전일 통계 이슈 — 전달 지연·실패 **3건**");
    expect(desc).toContain("기록 **0건** · 시도 0회 · 대성공 **0회** `0.0%`");
    expect(desc).toContain("-# 전일 이슈: 전달 지연·실패 3건");
    expect(desc).toContain("### 공지 수집기\n미연결");
  });

  it("rejects worker runtime evidence when evidence_json timestamps disagree with usage_guard_state", async () => {
    await seedGuard(env.GUARD_DB, {
      nowMs: REPORT_SCHEDULED_MS,
      observedAtMs: REPORT_SCHEDULED_MS - 5 * 60_000,
      action: "normal",
    });
    await env.GUARD_DB.prepare(
      "UPDATE usage_guard_state SET observed_at = ? WHERE singleton_id = 1",
    )
      .bind(iso(REPORT_SCHEDULED_MS - 2 * 60_000))
      .run();

    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ id: "332211009988776655" }));
    await runDailyOpsReport(productionEnv(), REPORT_SCHEDULED_MS, {
      fetchImpl,
      now: () => REPORT_SCHEDULED_MS,
    });

    const payload = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as {
      embeds: Array<{ description: string }>;
    };
    const desc = payload.embeds[0]?.description ?? "";
    expect(desc).toContain("## 운영 일일 보고 · 점검 필요");
    expect(desc).toContain("> • Worker 런타임 증거 확인 불가 (`usage_guard_evidence_missing`)");
  });

  it("flags warning when connected Forecast collector has zero completed runs in 24h", () => {
    const embed = buildDailyOpsReportEmbed({
      environment: "production",
      reportDateKst: "2026-12-07",
      targetGameDay: "2026-12-06",
      generatedAt: iso(REPORT_SCHEDULED_MS),
      guard: {
        ok: true,
        action: "normal",
        storedAction: "normal",
        currentPercent: 1,
        projectedPercent: 5,
        governingMetric: "d1RowsWritten",
        observedAt: iso(REPORT_SCHEDULED_MS),
        runsCompleted24h: 96,
        runsFailed24h: 0,
        runtime: {
          ok: true,
          startedAt: iso(REPORT_SCHEDULED_MS - 8 * 60 * 60_000),
          endedAt: iso(REPORT_SCHEDULED_MS),
          errors: 0,
          exceededCpu: 0,
          affectedWorkers: [],
        },
      },
      stats: {
        ok: true,
        blockedByGuard: false,
        gameDayEvents: 0,
        gameDayAttempts: 0,
        gameDayGreatSuccesses: 0,
        totalEvents: 100,
        totalAttempts: 200,
        totalGreatSuccesses: 40,
        solverFailures: 0,
        submissionRejections: 0,
        deliveryIssues: 0,
      },
      observer: {
        ok: true,
        openCritical: 0,
        openWarning: 0,
        resolved24h: 0,
        runsCompleted24h: 48,
        runsFailed24h: 0,
      },
      forecast: {
        ok: true,
        connected: true,
        blockedByGuard: false,
        runsCompleted24h: 0,
        runsFailed24h: 0,
        runsHeld24h: 12,
        lastCompletedAt: null,
        newPosts24h: 0,
        pendingDecisions: 0,
        openAlerts: 0,
      },
    });

    expect(embed.color).toBe(0xf1c40f);
    expect(embed.description).toContain("## 운영 일일 보고 · 주의");
    expect(embed.description).toContain("> • 공지 수집기 24h 완료 없음 (보류 12건)");
    expect(embed.description).toContain("수집 보류 중 (24h 완료 없음 · 보류 12건)");
    expect(embed.description).toContain("-# 최근 완료 24h 내 없음 · 승인 대기 없음");
  });

  it("highlights active worker, observer, forecast, and guard issues in the top briefing callout", () => {
    const embed = buildDailyOpsReportEmbed({
      environment: "production",
      reportDateKst: "2026-12-07",
      targetGameDay: "2026-12-06",
      generatedAt: iso(REPORT_SCHEDULED_MS),
      guard: {
        ok: true,
        action: "warning",
        storedAction: "warning",
        currentPercent: 1.6318,
        projectedPercent: 10.3416,
        governingMetric: "workerCpuMs",
        observedAt: "2026-12-07T08:18:39.553Z",
        runsCompleted24h: 95,
        runsFailed24h: 1,
        runtime: {
          ok: true,
          startedAt: "2026-12-07T00:18:39.553Z",
          endedAt: "2026-12-07T08:18:39.553Z",
          errors: 8,
          exceededCpu: 0,
          affectedWorkers: ["collection-kit-forecast-collector-staging"],
        },
      },
      stats: {
        ok: true,
        blockedByGuard: false,
        gameDayEvents: 32,
        gameDayAttempts: 128,
        gameDayGreatSuccesses: 15,
        totalEvents: 10540,
        totalAttempts: 23062,
        totalGreatSuccesses: 1480,
        solverFailures: 0,
        submissionRejections: 0,
        deliveryIssues: 0,
      },
      observer: {
        ok: true,
        openCritical: 1,
        openWarning: 0,
        resolved24h: 0,
        runsCompleted24h: 54,
        runsFailed24h: 0,
      },
      forecast: {
        ok: true,
        connected: true,
        blockedByGuard: false,
        runsCompleted24h: 220,
        runsFailed24h: 0,
        runsHeld24h: 0,
        lastCompletedAt: "2026-12-07T08:18:35.000Z",
        newPosts24h: 0,
        pendingDecisions: 0,
        openAlerts: 1,
      },
    });

    expect(embed.color).toBe(0xe74c3c);
    const desc = embed.description ?? "";
    expect(desc).toContain("## 운영 일일 보고 · 점검 필요");
    expect(desc).toContain("> **확인 필요 3건**");
    expect(desc).toContain(
      "> • Worker 런타임 오류 **8건** (최근 8h)\n> \u00A0\u00A0`collection-kit-forecast-collector-staging`",
    );
    expect(desc).toContain("> • 미해결 운영 알림 — Observer **1건** · 공지 수집기 **1건**");
    expect(desc).toContain("> • Guard 상태 `warning` (24h 실행 실패 1건)");
    expect(desc).toContain("-# Solver 실패 · 제출 거부 · 전달 지연 모두 0건");
    expect(desc).toContain("정상 가동 중 · 24h 신규 공지 **없음**\n미해결 알림 **1건**");
  });

  it("retries once with the same nonce on transient Discord failure and records persistent failures", async () => {
    await seedGuard(env.GUARD_DB, {
      nowMs: REPORT_SCHEDULED_MS,
      observedAtMs: REPORT_SCHEDULED_MS - 5 * 60_000,
      action: "normal",
    });
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ id: "776655443322110099" }));

    const retried = await runDailyOpsReport(productionEnv(), REPORT_SCHEDULED_MS, {
      fetchImpl,
      now: () => REPORT_SCHEDULED_MS,
      sleep,
    });
    expect(retried).toMatchObject({ sent: true, messageId: "776655443322110099" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1_000);
    const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { nonce: string };
    const secondBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body)) as { nonce: string };
    expect(firstBody.nonce).toBe(secondBody.nonce);

    // Next day fails permanently with 403 -> recorded as failure in observer_runs
    const nextDayMs = REPORT_SCHEDULED_MS + 24 * 60 * 60_000;
    await seedGuard(env.GUARD_DB, {
      nowMs: nextDayMs,
      observedAtMs: nextDayMs - 5 * 60_000,
      action: "normal",
    });
    const failFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("forbidden", { status: 403 }));
    await expect(
      runDailyOpsReport(productionEnv(), nextDayMs, {
        fetchImpl: failFetch,
        now: () => nextDayMs,
        sleep,
      }),
    ).rejects.toMatchObject({ code: "discord_403", retryable: false });
    expect(failFetch).toHaveBeenCalledTimes(1);
    const failedRun = await env.OBSERVER_DB.prepare(
      "SELECT status, error_code FROM observer_runs WHERE run_id = ?",
    )
      .bind("daily-report-production-2026-12-08")
      .first<{ status: string; error_code: string }>();
    expect(failedRun).toEqual({ status: "failure", error_code: "discord_403" });
  });

  it("routes DAILY_REPORT_CRON to daily report without initializing observer baseline", async () => {
    const tasks: Array<Promise<unknown>> = [];
    worker.scheduled(
      { cron: DAILY_REPORT_CRON, scheduledTime: REPORT_SCHEDULED_MS },
      productionEnv({ ENVIRONMENT: "staging" }),
      { waitUntil: (promise) => tasks.push(promise) },
    );
    await Promise.all(tasks);

    const baseline = await env.OBSERVER_DB.prepare(
      "SELECT baseline_initialized FROM observer_state WHERE singleton_id = 1",
    ).first<{ baseline_initialized: number }>();
    expect(baseline?.baseline_initialized).toBe(0);
  });
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

async function applySql(db: D1Database, sql: string) {
  for (const statement of sql
    .split(";")
    .map((value) => value.trim())
    .filter(Boolean)) {
    await db.prepare(statement).run();
  }
}

async function seedGuard(
  db: D1Database,
  input: {
    nowMs: number;
    observedAtMs: number;
    action: CloudflareQuotaAction;
    currentPercent?: number;
    projectedPercent?: number;
    governingMetric?: string;
    runsCompleted24h?: number;
    runsFailed24h?: number;
    corruptEvidenceHash?: boolean;
  },
) {
  const evidence = buildEvidence(input.observedAtMs);
  const json = JSON.stringify(evidence);
  const hash = input.corruptEvidenceHash ? "0".repeat(64) : await sha256(json);
  await db
    .prepare(
      `INSERT INTO usage_guard_state
        (singleton_id, action, observed_at, period_start, period_end, evidence_json, evidence_hash,
         current_percent, projected_percent, governing_metric)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(singleton_id) DO UPDATE SET
         action=excluded.action, observed_at=excluded.observed_at,
         period_start=excluded.period_start, period_end=excluded.period_end,
         evidence_json=excluded.evidence_json, evidence_hash=excluded.evidence_hash,
         current_percent=excluded.current_percent, projected_percent=excluded.projected_percent,
         governing_metric=excluded.governing_metric`,
    )
    .bind(
      input.action,
      evidence.observedAt,
      evidence.plan.periodStart,
      evidence.plan.periodEnd,
      json,
      hash,
      input.currentPercent ?? 1.0,
      input.projectedPercent ?? 5.0,
      input.governingMetric ?? "d1RowsWritten",
    )
    .run();

  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < (input.runsCompleted24h ?? 0); i += 1) {
    const started = iso(input.nowMs - (i + 1) * 60_000);
    statements.push(
      db
        .prepare(
          `INSERT INTO usage_guard_runs (run_id, scheduled_at, started_at, finished_at, status, deployment_sha)
           VALUES (?, ?, ?, ?, 'completed', ?)`,
        )
        .bind(`guard-ok-${i}`, started, started, started, "a".repeat(40)),
    );
  }
  for (let i = 0; i < (input.runsFailed24h ?? 0); i += 1) {
    const started = iso(input.nowMs - (i + 1) * 60_000);
    statements.push(
      db
        .prepare(
          `INSERT INTO usage_guard_runs (run_id, scheduled_at, started_at, finished_at, status, deployment_sha)
           VALUES (?, ?, ?, ?, 'failure', ?)`,
        )
        .bind(`guard-fail-${i}`, started, started, started, "a".repeat(40)),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}

function buildEvidence(observedAtMs: number): D1QuotaEvidence {
  const databases = Object.values(D1_DATABASE_IDS).map((databaseId, index) => ({
    databaseId,
    databaseName: `database-${index}`,
    rowsReadObserved: 0,
    rowsWrittenObserved: 0,
    storageBytesObserved: 0,
  }));
  const workers: D1QuotaEvidence["workers"] = [
    {
      scriptName: "collection-kit-stats",
      requestsObserved: 10,
      cpuMsObserved: 10,
      errorsObserved: 0,
      exceededCpuObserved: 0,
      cpuTimeAverageMs: 1,
      cpuTimeP95Ms: 1,
      cpuTimeP99Ms: 1,
    },
  ];
  const usage = {
    workerRequests: 10,
    workerCpuMs: 10,
    d1RowsRead: 0,
    d1RowsWritten: 0,
    d1StorageBytes: 0,
  };
  const metrics = buildMetricEvidence(usage, usage);
  const governing = [...metrics].sort(
    (left, right) =>
      Math.max(right.currentPercent, right.projectedPercent) -
        Math.max(left.currentPercent, left.projectedPercent) ||
      left.metric.localeCompare(right.metric),
  )[0];
  if (!governing) throw new Error("missing_test_governing_metric");
  return {
    version: 2,
    source: "cloudflare-paid-account-analytics-v2",
    observedAt: iso(observedAtMs),
    plan: {
      id: "workers-paid",
      verified: true,
      state: "Paid",
      frequency: "monthly",
      periodStart: iso(observedAtMs - 5 * 24 * 60 * 60_000),
      periodEnd: iso(observedAtMs + 25 * 24 * 60 * 60_000),
    },
    limits: CLOUDFLARE_PAID_INCLUDED_LIMITS,
    thresholds: CLOUDFLARE_PAID_THRESHOLDS,
    usage,
    projectedUsage: usage,
    metrics,
    utilization: {
      currentPercent: Math.max(...metrics.map((metric) => metric.currentPercent)),
      projectedPercent: Math.max(...metrics.map((metric) => metric.projectedPercent)),
      governingMetric: governing.metric,
    },
    action: "normal",
    databases,
    workers,
    workerRuntime: {
      startedAt: iso(observedAtMs - CLOUDFLARE_PAID_THRESHOLDS.canaryHours * 60 * 60_000),
      endedAt: iso(observedAtMs),
      workers,
    },
    passed: true,
  };
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}