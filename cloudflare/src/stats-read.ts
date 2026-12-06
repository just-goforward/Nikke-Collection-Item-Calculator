import { GREAT_SUCCESS, type Grade, KIT_ORDER, type Kit } from "../../shared/game";
import { trustedClientIp } from "./client-ip";
import {
  CURRENT_STATISTICS_DATE_BASIS,
  kstGameDateKeyFromUnixSeconds,
  LEGACY_STATISTICS_DATE_BASIS,
  STATISTICS_DATE_CONTRACT,
} from "./date-key";
import { emptyResponse, isAllowedOrigin, jsonResponse } from "./http";
import { HttpError } from "./http-error";
import { logInfo } from "./logger";
import { assertQuotaAllows } from "./quota-guard";

type StatsReadEnv = import("./env").WorkerEnv;

type StatsAggregateRow = {
  grade?: string | null;
  level?: number | string | null;
  kit?: string | null;
  events?: number | string | null;
  attempts?: number | string | null;
  great_successes?: number | string | null;
};

type SegmentGroup = NonNullable<ReturnType<typeof segmentForState>> & {
  rows: StatsAggregateRow[];
};

export async function handleStats(request: Request, env: StatsReadEnv) {
  return readStats(request, env, false);
}

/** A missing summary table is an error, never a raw-table fallback. */
export async function handleCompactStats(request: Request, env: StatsReadEnv) {
  return readStats(request, env, true);
}

async function readStats(request: Request, env: StatsReadEnv, compact: boolean) {
  if (new URL(request.url).href.includes("?")) throw new HttpError(400, "unexpected_query");
  if (!isAllowedOrigin(request, env)) throw new HttpError(403, "origin_not_allowed");
  const limit = await env.READ_RATE_LIMITER.limit({ key: trustedClientIp(request) });
  if (!limit.success) throw new HttpError(429, "rate_limited", false);
  if (!env.DB) throw new HttpError(500, "database_not_configured");
  await assertQuotaAllows(env, "statistics_read");
  const now = Math.floor(Date.now() / 1000);
  const queryStartedAt = performance.now();
  const today = kstGameDateKeyFromUnixSeconds(now);

  const aggregateStatement = env.DB.prepare(
    compact
      ? `SELECT grade,level,kit,events,attempts,great_successes FROM stats_public_totals
       ORDER BY grade,level,kit`
      : `SELECT grade, level, kit, SUM(events) AS events, SUM(attempts) AS attempts, SUM(great_successes) AS great_successes
       FROM (
         SELECT grade, level, kit, events, attempts, great_successes FROM event_aggregates
         UNION ALL
         SELECT grade, level, kit, events, attempts, great_successes FROM event_aggregates_game_day
       )
       GROUP BY grade, level, kit
       ORDER BY grade, level, kit`,
  );
  const todayStatement = env.DB.prepare(
    compact
      ? `SELECT events,attempts,great_successes FROM stats_public_game_day WHERE date_key = ?`
      : `SELECT SUM(events) AS events, SUM(attempts) AS attempts, SUM(great_successes) AS great_successes
       FROM event_aggregates_game_day
       WHERE date_key = ?`,
  ).bind(today);
  const [aggregateRowsResult, todayRowsResult] = compact
    ? ((await env.DB.batch<StatsAggregateRow>([aggregateStatement, todayStatement])) as [
        D1Result<StatsAggregateRow>,
        D1Result<StatsAggregateRow>,
      ])
    : await Promise.all([
        aggregateStatement.all<StatsAggregateRow>(),
        todayStatement.all<StatsAggregateRow>(),
      ]);

  const rows = aggregateRowsResult.results || [];
  const todayRow = todayRowsResult.results?.[0] ?? null;
  logInfo("stats_query_completed", {
    durationMs: Math.max(0, Math.round((performance.now() - queryStartedAt) * 100) / 100),
    queryCount: 2,
    rowCount: rows.length,
    rowsRead: d1RowsRead(aggregateRowsResult) + d1RowsRead(todayRowsResult),
  });
  const summary = summarizeRows(rows);
  const refresh = request.headers.get("X-Stats-Refresh") === "1";
  const cacheControl = refresh ? "no-store" : "public, max-age=60, s-maxage=60";
  const etag = statsEtag(today, summary);
  if (!refresh && etagMatches(request.headers.get("If-None-Match"), etag)) {
    return emptyResponse(request, env, 304, cacheControl, { ETag: etag });
  }
  const cumulativeSummary = summary;
  const byKit = buildByKitStats(rows);
  const cumulativeByKit = byKit;
  const levelKitStats = buildLevelKitStats(rows);
  const segmentStats = buildSegmentStats(rows);
  const mostUsedKit = mostUsedKitFromStats(byKit);
  const cumulativeMostUsedKit = mostUsedKit;

  return jsonResponse(
    request,
    env,
    {
      windowDays: 0,
      today,
      dateContract: {
        legacy: STATISTICS_DATE_CONTRACT.legacy,
        current: STATISTICS_DATE_CONTRACT.current,
        cumulativeIncludes: [LEGACY_STATISTICS_DATE_BASIS, CURRENT_STATISTICS_DATE_BASIS],
        todayBasis: CURRENT_STATISTICS_DATE_BASIS,
      },
      summary: {
        ...summary,
        greatSuccessRate: rate(summary.greatSuccesses, summary.attempts),
        todayEvents: rowNumber(todayRow, "events"),
        todayAttempts: rowNumber(todayRow, "attempts"),
        todayGreatSuccesses: rowNumber(todayRow, "great_successes"),
        mostUsedKit: mostUsedKit ? mostUsedKit.kit : null,
        mostUsedKitPieces: mostUsedKit ? Number(mostUsedKit.attempts || 0) * 10 : 0,
      },
      byKit,
      cumulative: {
        summary: {
          ...cumulativeSummary,
          mostUsedKit: cumulativeMostUsedKit ? cumulativeMostUsedKit.kit : null,
          mostUsedKitPieces: cumulativeMostUsedKit
            ? Number(cumulativeMostUsedKit.attempts || 0) * 10
            : 0,
        },
        byKit: cumulativeByKit,
      },
      levelKitStats,
      segmentStats,
      successAttemptDistribution: [],
    },
    200,
    cacheControl,
    { ETag: etag },
  );
}

function d1RowsRead(result: { meta?: { rows_read?: number } }) {
  const rowsRead = Number(result.meta?.rows_read ?? 0);
  return Number.isFinite(rowsRead) && rowsRead >= 0 ? rowsRead : 0;
}

function statsEtag(
  today: string,
  summary: { attempts: number; events: number; greatSuccesses: number },
) {
  return `W/"stats-v2-${today}-${summary.events}-${summary.attempts}-${summary.greatSuccesses}"`;
}

function etagMatches(header: string | null, etag: string) {
  if (!header) return false;
  const strongEtag = etag.replace(/^W\//, "");
  return header
    .split(",")
    .map((value) => value.trim())
    .some(
      (value) => value === etag || value === strongEtag || value.replace(/^W\//, "") === strongEtag,
    );
}

function summarizeRows(rows: StatsAggregateRow[]) {
  const totals = rows.reduce(
    (total: { events: number; attempts: number; greatSuccesses: number }, row) => {
      total.events += Number(row.events || 0);
      total.attempts += Number(row.attempts || 0);
      total.greatSuccesses += Number(row.great_successes || 0);
      return total;
    },
    { events: 0, attempts: 0, greatSuccesses: 0 },
  );
  return {
    ...totals,
    greatSuccessRate: rate(totals.greatSuccesses, totals.attempts),
  };
}

function buildByKitStats(rows: StatsAggregateRow[]) {
  return KIT_ORDER.map((kit) => {
    const kitRows = rows.filter((item) => item.kit === kit);
    const totals = aggregateRows(kitRows);
    return {
      kit,
      events: totals.events,
      attempts: totals.attempts,
      pieces: totals.attempts * 10,
      greatSuccesses: totals.greatSuccesses,
      greatSuccessRate: rate(totals.greatSuccesses, totals.attempts),
      theoreticalGreatSuccessRate: rate(totals.expectedGreatSuccesses, totals.attempts),
    };
  });
}

function aggregateRows(rows: StatsAggregateRow[]) {
  return rows.reduce(
    (
      total: {
        events: number;
        attempts: number;
        greatSuccesses: number;
        expectedGreatSuccesses: number;
      },
      row,
    ) => {
      const attempts = Number(row.attempts || 0);
      total.events += Number(row.events || 0);
      total.attempts += attempts;
      total.greatSuccesses += Number(row.great_successes || 0);
      const grade = rowGrade(row);
      const kit = rowKit(row);
      if (grade && kit) {
        // Validated recommendation runs stop when a failed attempt changes level,
        // so every aggregated attempt uses the row's starting-level probability.
        total.expectedGreatSuccesses +=
          attempts * greatSuccessProbability(grade, Number(row.level), kit);
      }
      return total;
    },
    { events: 0, attempts: 0, greatSuccesses: 0, expectedGreatSuccesses: 0 },
  );
}

function buildSegmentStats(rows: StatsAggregateRow[]) {
  const groups = new Map<string, SegmentGroup>();
  for (const row of rows) {
    const grade = rowGrade(row);
    if (!grade) continue;
    const segment = segmentForState(grade, Number(row.level));
    if (!segment) continue;
    const group = groups.get(segment.key) || { ...segment, rows: [] };
    group.rows.push(row);
    groups.set(segment.key, group);
  }

  return ["R:0", "R:5", "R:10", "SR:0", "SR:5", "SR:10"].map((key) => {
    const group = groups.get(key) || segmentForKey(key);
    const totals = aggregateRows(group.rows || []);
    const actualRate = rate(totals.greatSuccesses, totals.attempts);
    const byKit = buildByKitStats(group.rows || []);
    return {
      key,
      label: group.label,
      events: totals.events,
      attempts: totals.attempts,
      pieces: totals.attempts * 10,
      greatSuccesses: totals.greatSuccesses,
      greatSuccessRate: actualRate,
      theoreticalGreatSuccessRate: rate(totals.expectedGreatSuccesses, totals.attempts),
      averageAttempts: rate(totals.attempts, totals.events),
      byKit,
    };
  });
}

function buildLevelKitStats(rows: StatsAggregateRow[]) {
  return (["R", "SR"] as const).flatMap((grade) =>
    Array.from({ length: 15 }, (_, level) => {
      const levelRows = rows.filter(
        (row) => rowGrade(row) === grade && Number(row.level) === level,
      );
      const byKit = buildByKitStats(levelRows);
      const kits = Object.fromEntries(
        KIT_ORDER.map((kit) => [kit, byKit.find((row) => row.kit === kit) || emptyKitStats(kit)]),
      );
      return { grade, level, kits };
    }),
  );
}

function emptyKitStats(kit: Kit) {
  return {
    kit,
    events: 0,
    attempts: 0,
    pieces: 0,
    greatSuccesses: 0,
    greatSuccessRate: 0,
    theoreticalGreatSuccessRate: 0,
  };
}

function mostUsedKitFromStats(stats: ReturnType<typeof buildByKitStats>) {
  return stats.reduce<(typeof stats)[number] | null>((best, item) => {
    if (item.attempts > (best?.attempts ?? 0)) return item;
    return best;
  }, null);
}

function rowGrade(row: StatsAggregateRow): Grade | null {
  return row.grade === "R" || row.grade === "SR" ? row.grade : null;
}

function rowKit(row: StatsAggregateRow): Kit | null {
  return row.kit === "blue" || row.kit === "purple" || row.kit === "yellow" ? row.kit : null;
}

function greatSuccessProbability(grade: Grade, level: number, kit: Kit) {
  const table = GREAT_SUCCESS[grade]?.[kit];
  if (!table || level < 0 || level > 14) return 0;
  return Number(table[level] || 0) / 100;
}

function segmentForState(grade: Grade, level: number) {
  if (grade !== "R" && grade !== "SR") return null;
  if (level >= 0 && level <= 4) return { key: `${grade}:0`, label: `${grade} 0→5` };
  if (level >= 5 && level <= 9) return { key: `${grade}:5`, label: `${grade} 5→10` };
  if (level >= 10 && level <= 14) return { key: `${grade}:10`, label: `${grade} 10→15` };
  return null;
}

function segmentForKey(key: string) {
  const [grade, start] = key.split(":");
  let end = "15";
  if (start === "0") {
    end = "5";
  } else if (start === "5") {
    end = "10";
  }
  return { key, label: `${grade} ${start}→${end}`, rows: [] };
}

function rate(numerator: number, denominator: number) {
  return denominator > 0 ? numerator / denominator : 0;
}

function rowNumber(row: Record<string, unknown> | null | undefined, key: string) {
  return Number(row?.[key] || 0);
}
