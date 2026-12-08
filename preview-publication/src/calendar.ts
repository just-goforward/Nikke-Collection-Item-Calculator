import { GAME_DAY_MS, gameDayStartMs } from "../../shared/gameDay.ts";
import { publicationBytesHash } from "../../shared/publicationBytesHash.ts";
import { canonicalPublicationJson } from "../../shared/canonicalPublicationJson.ts";

const DELETED_HITS_FROM = `FROM forecast_v2_search_hits dh
  JOIN forecast_v2_monitor_runs dr ON dr.run_id = dh.run_id
  JOIN forecast_v2_monitors dm ON dm.stream_id = dr.stream_id
  WHERE dm.board_id = 48
    AND json_extract(dh.metadata_json, '$.bodyDisposition') = 'deleted'
    AND json_extract(dh.metadata_json, '$.bodyFailure') = 'http_404'`;
const NOTICES = `WITH editions AS (
  SELECT feed_id, created_at, updated_date, content_hash, body_text,
    ROW_NUMBER() OVER (PARTITION BY feed_id ORDER BY updated_date DESC, fetched_at DESC, version_id DESC) AS n
  FROM forecast_v2_post_versions WHERE board_id=48 AND created_at>=?
) SELECT feed_id,created_at,updated_date,content_hash,
    CASE WHEN length(CAST(body_text AS BLOB))<=65536 THEN body_text END AS body_text,
    EXISTS (SELECT 1 ${DELETED_HITS_FROM} AND dh.feed_id = e.feed_id AND dh.updated_date >= e.updated_date) AS retracted
  FROM editions e WHERE n=1 ORDER BY feed_id LIMIT 65`;
const HEARTBEAT = `SELECT run_id,status,finished_at FROM forecast_v2_monitor_runs
  WHERE stream_id='G' ORDER BY generation DESC LIMIT 1`;
const MISSING_BODIES = `SELECT COUNT(*) AS missing_count
  FROM (
    SELECT h.feed_id, MAX(h.updated_date) AS latest_updated
    FROM forecast_v2_search_hits h
    JOIN forecast_v2_monitor_runs r ON r.run_id = h.run_id
    JOIN forecast_v2_monitors m ON m.stream_id = r.stream_id
    WHERE m.board_id = 48 AND h.created_at >= ?
    GROUP BY h.feed_id
  ) latest
  WHERE NOT EXISTS (
    SELECT 1 FROM forecast_v2_post_versions v
    WHERE v.board_id = 48 AND v.feed_id = latest.feed_id AND v.updated_date >= latest.latest_updated
  ) AND NOT EXISTS (
    SELECT 1 ${DELETED_HITS_FROM} AND dh.feed_id = latest.feed_id AND dh.updated_date >= latest.latest_updated
  )`;
const EDITION_WATERMARK = `WITH editions AS (
    SELECT feed_id, updated_date, fetched_at, version_id, length(CAST(body_text AS BLOB)) AS body_bytes
    FROM forecast_v2_post_versions
    WHERE board_id=48 AND created_at>=?
  ) SELECT COUNT(*) AS editionCount, MAX(updated_date) AS maxUpdated, MAX(fetched_at) AS maxFetched,
    MAX(version_id) AS maxVersion, COALESCE(SUM(CASE WHEN body_bytes>65536 THEN 1 ELSE 0 END),0) AS oversizedCount,
    (SELECT COALESCE(SUM((SELECT COUNT(*) ${DELETED_HITS_FROM}
      AND dh.feed_id=e.feed_id AND dh.updated_date>=e.updated_date)),0)
      FROM (SELECT feed_id,MAX(updated_date) AS updated_date FROM editions GROUP BY feed_id) e) AS retractedHits
    FROM editions`;
const HEAD = /^\s*\d{1,3}[.)]\s*(.*?)\s*$/u;
const PERIOD = /^[\s▶▷✔✅️]*(?:이벤트\s*진행\s*기간|오픈\s*일시)\s*(?:[:：]\s*(.*?)\s*)?$/u;
const BOSS_LINE = /^\s*(?:[-•]\s*)?(?:\[[^\]\r\n]+\]|\d+\s*차)\s*[:：]\s*(.*?)\s*$/u;
const BOSS_LABEL = /^\s*(?:[-•]\s*)?(?:\[|\d+\s*차)/u;
const DATE_BEARING = /\d+\s*[년월일]|\d{1,2}:\d{2}|[~～]/u;
const MARKER = /^\s*[▶▷✔✅]/u;
const DATE = /^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일(?:\s*\(([월화수목금토일])\))?\s+(\d{1,2}):(\d{2}):(\d{2})$/u;
const amendment = /(?:일정|기간)[^\n]*(?:변경|취소|연기|연장|조정|단축)|조기\s*종료|(?:긴급|임시|일시)\s*중단|재개|재오픈|연장|취소|연기/u;
const disruption = /기존|변경|조정|종료|중지|앞당|단축|긴급|임시|일시|재개|재오픈|연장|취소|연기|수정|오류|이슈|현상/u;
const soloRaid = /솔로\s*레이드/u;
const rushWindow = String.raw`레이드\s*러시\s*(?:(?:진행\s*|개최\s*)?기간\s*(?:동안|중)?|(?:가|이)?\s*(?:진행되는|개최되는|열리는)\s*동안|동안)(?:에는|에|은)?`;
const regularRaids = String.raw`(?:정규\s*)?(?:솔로|유니온)\s*레이드(?:(?:와|과|\s*(?:및|또는|[/,]))\s*(?:유니온|솔로)\s*레이드)?(?:가|는|를|도|이|은|을)?`;
const plannedSuspension = new RegExp(
  String.raw`(?:${rushWindow}[\s,:：]+${regularRaids}|${regularRaids}\s+${rushWindow})(?:의)?\s*(?:(?:운영|진행|개최)(?:이|은|을)?\s*)?중단`,
  "u",
);

interface PublisherStatement {
  bind(...values: unknown[]): PublisherStatement;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface PublisherSession {
  prepare(query: string): PublisherStatement;
  batch<T>(statements: PublisherStatement[]): Promise<{ results: T[] }[]>;
}

export type CalendarNotice = {
  feed_id: string;
  created_at?: string;
  updated_date: string;
  content_hash: string;
  body_text: string | null;
};
type NoticeEdition = CalendarNotice & { retracted: number };
type MonitorRun = { run_id: string; status: string; finished_at: string | null };
type BodyCompleteness = { missing_count: number };
type EditionStats = { editionCount: number; maxUpdated: string | null; maxFetched: string | null; maxVersion: string | null; retractedHits: number; oversizedCount: number };
type BatchResult = { results: (MonitorRun | NoticeEdition | BodyCompleteness | EditionStats)[] };
type EventKind = "solo" | "cooperation";
export type CalendarFact = {
  kind: EventKind;
  startsAt: string;
  endsAt: string;
  sourceUrl: string;
  sourceHash: string;
};
export type CalendarProjection = { facts: CalendarFact[]; disputed: boolean };

function instant(text: string): number | null {
  const m = DATE.exec(text.trim());
  if (!m) return null;
  const local = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${m[5].padStart(2, "0")}:${m[6]}:${m[7]}`;
  const stamp = Date.parse(`${local}+09:00`);
  if (!Number.isFinite(stamp)) return null;
  const shifted = new Date(stamp + 9 * 36e5);
  if (shifted.toISOString().slice(0, 19) !== local || m[4] && "일월화수목금토"[shifted.getUTCDay()] !== m[4]) return null;
  return stamp;
}

function amendmentDisposition(kind: EventKind | undefined, subject: string, line: string) {
  if (amendment.test(line)) return "amendment";
  if (!line.includes("중단")) return;
  if (kind || disruption.test(subject)) return "amendment";
  const planned = plannedSuspension.exec(subject);
  if (!planned) return "amendment";
  const offset = subject.length - line.length;
  if (subject.slice(offset, planned.index).includes("중단") ||
    subject.slice(Math.max(offset, planned.index + planned[0].length)).includes("중단")) return "amendment";
  if (/협동\s*작전/u.test(subject)) return "amendment";
  if (soloRaid.test(planned[0])) return "planned-solo";
  if (soloRaid.test(subject)) return "amendment";
}

export async function announcedIntervals(posts: readonly CalendarNotice[], now: number): Promise<CalendarProjection> {
  if (posts.length > 64) throw new Error("calendar_post_limit");
  const reset = gameDayStartMs(now);
  const intervals = new Map<string, { fact: CalendarFact; season: string | undefined; announcedAt: number }>();
  const disputed = new Set<EventKind>();
  const soloSuspensions: number[] = [];
  for (const post of posts) {
    const updatedAt = Date.parse(post.updated_date);
    const createdAt = post.created_at === undefined ? updatedAt : Date.parse(post.created_at);
    if (!/^[1-9]\d{0,19}$/.test(post.feed_id) || !/^[a-f0-9]{64}$/.test(post.content_hash) ||
      !Number.isFinite(updatedAt) || updatedAt > now || !Number.isFinite(createdAt) || createdAt > now ||
      !post.body_text || await publicationBytesHash(post.body_text) !== post.content_hash) throw new Error("calendar_source_binding");
    const announcedAt = Math.min(createdAt, updatedAt);
    const sourceUrl = `https://game.naver.com/lounge/nikke/board/detail/${post.feed_id}`;
    let kind: EventKind | undefined;
    let season: string | undefined;
    let previousLine = "";
    let periods: string[] = [];
    let bossStart: number | undefined;
    const closeBossBlock = () => {
      if (bossStart === periods.length) periods.push("");
      bossStart = undefined;
    };
    const flush = () => {
      if (!kind) return;
      closeBossBlock();
      if (!periods.length || (kind === "solo" && periods.length > 1)) {
        disputed.add(kind);
        return;
      }
      const sectionKeys = new Set<string>();
      for (const period of periods) {
        const range = period.split(/[~～]/u);
        const start = range.length === 2 ? instant(range[0]) : null;
        const end = range.length === 2 ? instant(range[1]) : null;
        if (start === null || end === null || end <= start || end - start > 31 * GAME_DAY_MS) {
          disputed.add(kind);
          continue;
        }
        const startsAt = new Date(start).toISOString(), endsAt = new Date(end).toISOString();
        const key = `${startsAt}|${kind}|${endsAt}`;
        if (sectionKeys.has(key)) disputed.add(kind);
        sectionKeys.add(key);
        const existing = intervals.get(key);
        if (existing) {
          existing.announcedAt = Math.min(existing.announcedAt, announcedAt);
          continue;
        }
        if (intervals.size >= 64) throw new Error("calendar_interval_limit");
        for (const { fact, season: otherSeason } of intervals.values()) {
          if (fact.kind === kind &&
            (season !== undefined && season === otherSeason || fact.startsAt <= endsAt && startsAt <= fact.endsAt)) disputed.add(kind);
        }
        intervals.set(key, { fact: { kind, startsAt, endsAt, sourceUrl, sourceHash: post.content_hash }, season, announcedAt });
      }
    };
    for (const line of post.body_text.split(/\r?\n/u)) {
      const heading = HEAD.exec(line);
      if (heading) {
        flush();
        periods = [];
        const name = heading[1];
        kind = /^협동\s*작전$/u.test(name) ? "cooperation" :
          /^솔로\s*레이드(?:\s*오픈)?(?:\s*\(시즌\s*\d+\))?$/u.test(name) ? "solo" : undefined;
        season = kind === "solo" ? /시즌\s*(\d+)/u.exec(name)?.[1] : undefined;
      } else if (kind) {
        const period = PERIOD.exec(line);
        if (period) {
          closeBossBlock();
          if (kind === "cooperation" && !period[1]) bossStart = periods.length;
          else periods.push(period[1] ?? "");
        } else if (bossStart !== undefined) {
          if (BOSS_LABEL.test(line)) {
            periods.push(BOSS_LINE.exec(line)?.[1] ?? "");
          } else {
            if (!MARKER.test(line) && DATE_BEARING.test(line)) disputed.add(kind);
            closeBossBlock();
          }
        }
      }
      const subject = `${previousLine}\n${line}`;
      const disposition = amendmentDisposition(kind, subject, line);
      if (disposition === "amendment") {
        if (kind) disputed.add(kind);
        if (/협동\s*작전/u.test(subject)) disputed.add("cooperation");
        if (soloRaid.test(subject)) disputed.add("solo");
      } else if (disposition === "planned-solo") {
        soloSuspensions.push(updatedAt);
      }
      previousLine = line;
    }
    flush();
  }
  for (const { fact, announcedAt } of intervals.values()) {
    if (fact.kind !== "solo") continue;
    const startsAt = Date.parse(fact.startsAt), endsAt = Date.parse(fact.endsAt);
    if (endsAt < reset - 7 * GAME_DAY_MS || startsAt >= reset + 15 * GAME_DAY_MS) continue;
    if (soloSuspensions.some(suspendedAt => (announcedAt <= suspendedAt || startsAt <= suspendedAt) && endsAt > suspendedAt)) {
      disputed.add("solo");
      break;
    }
  }
  const facts = [...intervals.keys()].sort().map(key => intervals.get(key)!.fact)
    .filter(event => !disputed.has(event.kind) && Date.parse(event.endsAt) >= reset - 7 * GAME_DAY_MS &&
      Date.parse(event.startsAt) < reset + 15 * GAME_DAY_MS);
  return { facts, disputed: disputed.size !== 0 };
}

const cutoffAt = (now: number) => new Date(gameDayStartMs(now) - 60 * GAME_DAY_MS).toISOString();

function heartbeat(monitor: MonitorRun | null | undefined, now: number) {
  const last = Date.parse(monitor?.finished_at ?? "");
  if (monitor?.status !== "completed" || !Number.isFinite(last) || now < last || now - last >= 2 * 36e5)
    throw new Error("calendar_monitor_stale");
  return { runId: monitor.run_id, freshUntil: last + 2 * 36e5 };
}

// Reserved for a collector-committed revision covering bodies, edits, hits and tombstones.
// Without that revision there is no fast key. Shadow still pays for MISSING_BODIES and NOTICES.
export async function readCalendarRevisionKey(db: PublisherSession, now: number, sourceRevision: string | null) {
  if (!sourceRevision) return null;
  const pulse = heartbeat(await db.prepare(HEARTBEAT).first<MonitorRun>(), now);
  return canonicalPublicationJson({ parserVersion: 1, gameDayStart: gameDayStartMs(now), sourceRevision, ...pulse });
}

async function fullProjection(notices: BatchResult | undefined, completeness: BatchResult | undefined, now: number) {
  if (!notices) throw new Error("calendar_monitor_stale");
  if ((completeness?.results[0] as BodyCompleteness | undefined)?.missing_count !== 0)
    throw new Error("calendar_bodies_incomplete");
  const editions = notices.results as NoticeEdition[];
  // Dropping a retracted edition could revive a schedule it had corrected.
  return editions.some(edition => edition.retracted === 1)
    ? { facts: [], disputed: true }
    : await announcedIntervals(editions, now);
}

export async function readCalendarLease(db: PublisherSession, now: number) {
  const cutoff = cutoffAt(now);
  const [pulse, notices, completeness] = await db.batch<MonitorRun | NoticeEdition | BodyCompleteness>([
    db.prepare(HEARTBEAT), db.prepare(NOTICES).bind(cutoff), db.prepare(MISSING_BODIES).bind(cutoff),
  ]);
  const { freshUntil } = heartbeat(pulse?.results[0] as MonitorRun | undefined, now);
  return { projection: await fullProjection(notices, completeness, now), freshUntil };
}

function watermarkStatements(db: PublisherSession, cutoff: string) {
  return [db.prepare(HEARTBEAT), db.prepare(EDITION_WATERMARK).bind(cutoff), db.prepare(MISSING_BODIES).bind(cutoff)];
}

function watermarkFrom([pulse, stats, completeness]: BatchResult[], now: number) {
  const run = heartbeat(pulse?.results[0] as MonitorRun | undefined, now);
  const editions = stats?.results[0] as EditionStats | undefined;
  const missingCount = (completeness?.results[0] as BodyCompleteness | undefined)?.missing_count;
  if (!editions || missingCount === undefined) throw new Error("calendar_bodies_incomplete");
  return { gameDayStart: gameDayStartMs(now), ...run, ...editions, missingCount };
}

export async function readCalendarWatermark(db: PublisherSession, now: number) {
  return watermarkFrom(await db.batch<MonitorRun | EditionStats | BodyCompleteness>(watermarkStatements(db, cutoffAt(now))), now);
}

type ShadowSnapshot = { watermark: ReturnType<typeof watermarkFrom>; projection: CalendarProjection; freshUntil: number };
export class CalendarShadowMismatch extends Error {
  readonly shadowParity = { cacheEligible: true, matched: false, estimatedFullScanSkipped: false, error: "full_projection_failed" };
}

export async function readCalendarLeaseWithShadow(db: PublisherSession, now: number, cached?: ShadowSnapshot) {
  const cutoff = cutoffAt(now);
  // One transaction: a collector commit cannot split the fingerprint from its reference projection.
  const rows = await db.batch<MonitorRun | EditionStats | BodyCompleteness | NoticeEdition>([
    ...watermarkStatements(db, cutoff), db.prepare(NOTICES).bind(cutoff),
  ]);
  const watermark = watermarkFrom(rows, now);
  const cacheEligible = !!cached && canonicalPublicationJson(cached.watermark) === canonicalPublicationJson(watermark);
  const projection = await fullProjection(rows[3], rows[2], now).catch(cause => {
    if (cacheEligible) throw new CalendarShadowMismatch("calendar_shadow_full_projection_failed", { cause });
    throw cause;
  });
  const matched = cacheEligible && cached.freshUntil === watermark.freshUntil &&
    canonicalPublicationJson(cached.projection) === canonicalPublicationJson(projection);
  // Aggregates can collide. Savings are hypothetical; only the full projection is authoritative.
  return { projection, freshUntil: watermark.freshUntil, watermark, shadowParity: { cacheEligible, matched, estimatedFullScanSkipped: matched } };
}
