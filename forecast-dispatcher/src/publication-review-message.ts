import type {
  ActiveRow,
  PublicationAction,
  ReviewRow,
} from "../../shared/forecast-publication/store.ts";
import { canonicalPublicationJson } from "../../shared/forecastPublication.ts";
import { type DiscordActionRow, candidateRef, environmentName, MISSING_KO, noticeLinkButtons, publicationButtonLabel } from "../../shared/forecastDiscordComponents.ts";
export { publicationButtonLabel, publicationResultContent } from "../../shared/forecastDiscordComponents.ts";
import { gameDayKey, gameDayStartCeilMs, gameDayStartMs } from "../../shared/gameDay.ts";
import { kst, kstLabel } from "../../shared/kst.ts";
import type { SupplyForecastCandidate } from "../../shared/supplyForecastCandidate.ts";
import { comparePublicationChange, type PublicationCandidateCoverage, type PublicationChange } from "./publication-change.ts";

/** Discord rejects content above 2000 characters, so the layout is budgeted, not sliced. */
const CONTENT_LIMIT = 2000;
/** A few concrete lines, then a count: an approval request is a summary, not a report. */
const MAX_ROUND_LINES = 4;
const REWARD_LABEL_LIMIT = 160;

/** Law identifiers as operators see them. An unlisted identifier is shown verbatim. */
const LAW_KO: Readonly<Record<string, { label: string; unit: string }>> = {
  "regular-box-v1": { label: "일반 상자", unit: "개" },
  "box-ii-v1": { label: "상자 II", unit: "개" },
  "dispatch-board-v1": { label: "파견 보상", unit: "회" },
  "deterministic:10,10,0": { label: "고정 구성(10·10·0)", unit: "개" },
};

/**
 * Operator-facing Korean labels. Nothing parses a button label: interactions route on the
 * `forecast_publish:<env>:<review_id>` custom_id and read severity from `forecast_runtime_reviews`.
 */
const TITLE: Record<PublicationAction, string> = {
  approve: "예보 승인 요청",
  rollback: "예보 되돌리기 요청",
  off: "예보 끄기 요청",
};

const CHANGES: Record<PublicationAction, string> = {
  approve: "사이트의 예보가 이 후보 내용으로 바뀝니다.",
  rollback: "사이트의 예보가 이전 승인본 내용으로 돌아갑니다.",
  off: "사이트에서 예보가 내려가고 끄기 상태가 됩니다.",
};

const TODO: Record<PublicationAction, string> = {
  approve: "공지의 기간·보상·수령 기한이 맞으면",
  rollback: "이전 승인본으로 되돌릴지 다시 확인한 뒤",
  off: "예보를 내릴지 다시 확인한 뒤",
};

/** Summary / impact / operator action, rather than an untranslated failure code. */
const WARNING_KO: Readonly<Record<string, string>> = {
  "Some Solo Raid reference windows use cadence estimates.":
    "주기 추정 / 확정 공지 아님 / 과거 기록과 다음 공지를 대조",
  "New-round cadence could not be derived from the available history.":
    "주기 근거 부족 / 미래 추천 제한 가능 / 확정 라운드 기록 확인",
  "X is advisory and is evaluated during proposal review.":
    "X는 보조 출처입니다. 공식 공지를 먼저 확인하세요.",
  "Official sources report conflicting schedules.":
    "공식 일정 충돌 / 일정 확정 불가 / 각 출처의 두 기간 대조",
  healthy_no_announcement_delayed: "새 공지 대기 / 추정 일정 지연 / 다음 공식 공지 확인",
  source_uncertain_no_automatic_delay: "출처 수집 불확실 / 자동 일정 지연 보류 / 공식 공지·수집 상태 확인",
};

type NoticePeriod = { start: number; end: number };

/** Preserve the notice instants and the lower-resolution ledger separately. */
type ReviewRound = {
  round: number;
  status: "confirmed" | "estimated" | "unverified";
  startGameDate: string;
  endGameDate: string | null;
  periods: NoticePeriod[];
};

export type ReviewCandidateView = SupplyForecastCandidate;

type ReviewSibling = {
  action: PublicationAction;
  createdAt: number;
  /** `null` when the sibling has no candidate (an `off` review). */
  candidateId: string | null;
};

type ReviewCompetition = {
  counts: Record<PublicationAction, number>;
  todayCount: number;
  newer: ReviewSibling | null;
};

type ReviewMessageInput = {
  review: ReviewRow & { created_at: number };
  active: ActiveRow;
  /** The sealed candidate under review; `null` for an `off` review. */
  candidate: ReviewCandidateView | null;
  /** The candidate the site shows right now; `null` when active is off. */
  activeCandidate: ReviewCandidateView | null;
  competition: ReviewCompetition;
  now: number;
};

export function translateCandidateWarning(warning: string) {
  return WARNING_KO[warning] ?? `분류되지 않은 경고: ${oneLine(warning, 120)} / 영향 미확인 / 원문·근거 확인`;
}

/** Only delivered, still-effective approvals compete; creation time is not authority. */
export async function loadReviewCompetition(
  db: D1Database,
  review: ReviewRow,
  now: number,
): Promise<ReviewCompetition> {
  const rows = await db.prepare(`SELECT r.review_id,r.candidate_id,r.created_at,
      json_extract(c.payload_json,'$.certifiedSnapshot.coverage.currentDay') AS day,
      p.representative_review_id
    FROM forecast_runtime_reviews r
    JOIN forecast_runtime_outbox o ON o.review_id=r.review_id AND o.state='sent'
    JOIN forecast_runtime_active a ON a.environment=r.environment AND a.sequence=r.expected_sequence
    LEFT JOIN forecast_candidates c ON c.candidate_id=r.candidate_id
    LEFT JOIN forecast_runtime_panels p ON p.environment=r.environment
    LEFT JOIN forecast_runtime_message_lifecycle l ON l.environment=r.environment
      AND l.channel_id=o.channel_id AND l.message_id=o.message_id
    WHERE r.environment=? AND r.expected_sequence=? AND r.action='approve' AND r.expires_at>?
      AND o.channel_id IS NOT NULL AND o.message_id IS NOT NULL
      AND (l.state IS NULL OR (l.state='open' AND l.replacement_review_id IS NULL))
      AND NOT EXISTS(SELECT 1 FROM forecast_runtime_activation_history h WHERE h.review_id=r.review_id)`)
    .bind(review.environment, review.expected_sequence, now)
    .all<{ review_id: string; candidate_id: string | null; created_at: number; day: string | null; representative_review_id: string | null }>();
  const effective = [...new Map(rows.results.map((row) => [row.review_id, row])).values()];
  const representative = effective.find((row) => row.review_id === row.representative_review_id);
  return {
    counts: { approve: effective.length, rollback: 0, off: 0 },
    todayCount: effective.filter((row) => row.day === gameDayKey(now)).length,
    newer: representative && representative.review_id !== review.review_id
      ? { action: "approve", candidateId: representative.candidate_id, createdAt: representative.created_at }
      : null,
  };
}

export function publicationReviewPayload(input: ReviewMessageInput) {
  const links = reviewLinks(input);
  const components: DiscordActionRow[] = [{
    type: 1,
    components: [{
      type: 2,
      style: input.review.action === "approve" ? 3 : 4,
      label: publicationButtonLabel(input.review.action, input.review.environment),
      custom_id: `forecast_publish:${input.review.environment}:${input.review.review_id}`,
    }],
  }];
  if (links.length) components.push({ type: 1, components: links });
  return { content: publicationReviewContent(input), components, allowed_mentions: { parse: [] as string[] } };
}

export function publicationReviewContent(input: ReviewMessageInput) {
  const { review, candidate, activeCandidate } = input;
  const change = candidate ? comparePublicationChange(activeCandidate, candidate, input.now) : null;
  const kind = review.action !== "approve" ? "다시 확인"
    : !input.active.candidate_id ? "첫 반영"
    : change?.kind === "renewal" ? "기간 갱신" : "내용 검토";
  const reason = review.action !== "approve" ? ""
    : change?.kind === "renewal"
      ? "현재 비교 범위의 일정·보상 입력은 같고 승인 범위를 갱신합니다."
      : compactLabels(change?.reasons ?? [], 240);
  const competitionSummary = review.action === "approve"
    ? `승인 대기 ${input.competition.counts.approve}건 · 오늘 기준 ${input.competition.todayCount}건${input.competition.newer ? " · 다른 후보도 확인하세요." : ""}`
    : "";
  const header = [`**${environmentName(review.environment)} ${TITLE[review.action]}** · ${kind}`, competitionSummary, reason].filter(Boolean).join("\n");
  const tail = [
    uncertaintyBlock(candidate),
    coverageBlock(change),
    warningBlock(input, change),
    `👉 **지금 할 일** ${TODO[review.action]} [${publicationButtonLabel(review.action, review.environment)}]을 누르세요.`,
    `⏰ 만료 ${kst(review.expires_at)} · 누르지 않으면 ${input.active.candidate_id ? "현재 예보를" : "끄기 상태를"} 유지합니다.`,
    candidateRef(review.candidate_id, review.expected_sequence),
  ].filter(Boolean).join("\n");
  const details = changesBlock(input).split("\n");
  const room = CONTENT_LIMIT - header.length - tail.length - 2;
  return [header, fitLines(details, room), tail].join("\n");
}

function fitLines(lines: string[], budget: number) {
  const kept: string[] = [];
  if (lines.join("\n").length <= budget) return lines.join("\n");
  let used = 0;
  for (const line of lines) {
    const suffix = `+${lines.length}건`;
    if (used + line.length + suffix.length + 2 > budget) continue;
    kept.push(line);
    used += line.length + 1;
  }
  const omitted = lines.length - kept.length;
  const suffix = omitted ? `+${omitted}건` : "";
  return [...kept, ...(suffix && used + suffix.length <= budget ? [suffix] : [])].join("\n");
}

/** Every category remains named; only overly long explanations are shortened. */
function compactLabels(values: readonly string[], budget: number) {
  const full = values.join("·");
  if (full.length <= budget) return full;
  const shown = values.slice(0, 24);
  const note = values.length > shown.length ? ` +${values.length - shown.length}건` : " (요약)";
  const each = Math.max(1, Math.floor((budget - note.length - shown.length * 2) / shown.length));
  return shown.map((value) => value.length > each ? `${oneLine(value, each)}…` : value).join("·") + note;
}

function uncertaintyBlock(candidate: ReviewCandidateView | null) {
  if (!candidate) return "";
  const estimated = candidate.schedule.status === "estimated" ||
    candidate.schedule.soloPeriods.some((period) => period.scheduleStatus !== "confirmed");
  return estimated ? "**추정** 과거 주기로 계산한 일정이 포함돼 있습니다." : "";
}

function coverageStatus(value: PublicationCandidateCoverage | null | undefined) {
  if (!value) return "권한·완전성 확인 불가";
  const windows = [value.current.past, value.current.future, value.next.past, value.next.future];
  const missing = [...new Set(windows.flatMap((window) => window.missing))];
  const known = missing.filter((reason) => MISSING_KO[reason]).map((reason) => MISSING_KO[reason]);
  const unknown = missing.filter((reason) => !MISSING_KO[reason]);
  const reasons = [...known, ...(unknown.length ? [`기타 ${unknown.length}건`] : [])];
  const current = value.current.past.complete && value.current.future.complete;
  const next = value.next.past.complete && value.next.future.complete;
  return `오늘 ${current ? "충분" : "부족"} / 다음 게임일 ${next ? "충분" : "부족"}${reasons.length ? ` (${reasons.join("·")})` : ""}`;
}

function coverageBlock(change: PublicationChange | null) {
  if (!change) return "";
  const { active, candidate } = change.coverage;
  const until = (value: PublicationCandidateCoverage | null) => value
    ? kstLabel(value.authority.until) : "미확인";
  return `**예보 유효 기한** ${until(active)} → ${until(candidate)}\n현재 예보: ${coverageStatus(active)}\n새 예보: ${coverageStatus(candidate)}\n근거가 부족하면 추천이 제한될 수 있습니다.`;
}

function prioritizedSources(input: ReviewMessageInput) {
  const before = input.activeCandidate?.sourceEvidence ?? [];
  const after = input.candidate?.sourceEvidence ?? [];
  const changed = after.filter((source) => !before.some((old) =>
    old.source === source.source && old.itemId === source.itemId && old.contentHash === source.contentHash));
  return [...changed, ...after.filter((source) => !changed.includes(source)), ...before.filter((old) =>
    !after.some((source) => source.source === old.source && source.itemId === old.itemId && source.contentHash === old.contentHash))];
}

function reviewLinks(input: ReviewMessageInput) {
  if (input.review.action === "off") return [];
  return noticeLinkButtons(prioritizedSources(input).map((source) => ({
    url: source.url, label: source.excerpt || "근거 공지",
  })));
}

/**
 * A factual comparison against the candidate the site shows now. Every line comes from
 * the two sealed payloads: solo-raid rounds by number and game date, then rules and grants
 * only when their contents differ. Nothing is inferred, and long lists are summarized.
 */
function changesBlock({ review, active, candidate, activeCandidate }: ReviewMessageInput) {
  const heading = "**바뀌는 내용**";
  if (review.action !== "approve") return `${heading}\n${CHANGES[review.action]}`;
  if (!candidate) return `${heading}\n확인할 후보 내용이 없습니다.`;
  if (!active.candidate_id)
    return [
      heading,
      "· 지금은 예보가 끄기 상태입니다. 승인하면 아래 후보 내용이 표시됩니다.",
      ...detailLines(candidate),
    ].join("\n");
  if (!activeCandidate)
    return [
      heading,
      "· 현재 예보를 읽을 수 없어 비교할 수 없습니다.",
      ...detailLines(candidate),
    ].join("\n");

  const { roundLines, unchanged } = roundDiff(activeCandidate, candidate);
  const { changes, windowShifted } = ruleDiffLines(activeCandidate, candidate);
  // Select one actual before/after value per semantic category before budgeting.
  // Repeated derived events must not evict an independent grant or shop change.
  const groups = new Map<string, { line: string; count: number }>();
  for (const change of changes) {
    const group = groups.get(change.kind);
    if (group) group.count++;
    else groups.set(change.kind, { line: oneLine(change.line, 420), count: 1 });
  }
  const lines = [heading];
  if (groups.size) lines.push(`· 변경 항목: ${[...groups].map(([kind, group]) =>
    `${kind} ${group.count}건`).join(" · ")}`);
  const grant = groups.get("지급 내용·수령 기간");
  if (grant) lines.push(grant.line);
  for (const [kind, group] of groups)
    if (kind !== "지급 내용·수령 기간" && kind !== "지급 상태·수령·출처") lines.push(group.line);
  const shown = roundLines.slice(0, MAX_ROUND_LINES);
  lines.push(...(shown.length ? shown : ["· 솔로 레이드 일정은 지금과 같습니다."]));
  if (roundLines.length > shown.length)
    lines.push(`+${roundLines.length - shown.length}건`);
  const events = groups.get("지급 상태·수령·출처");
  if (events) lines.push(events.line);
  lines.push(...unchangedLine(unchanged, changes.length === 0));
  if (windowShifted) lines.push("· 기본 지급 규칙의 표시 시작일 변경");
  return lines.join("\n");
}

/** One line per round that differs, plus the numbers that are unchanged. */
function roundDiff(before: ReviewCandidateView, after: ReviewCandidateView) {
  const previous = roundsByNumber(before);
  const next = roundsByNumber(after);
  const roundLines: string[] = [];
  const unchanged: number[] = [];
  for (const round of [...new Set([...previous.keys(), ...next.keys()])].sort((a, b) => a - b)) {
    const old = previous.get(round);
    const current = next.get(round);
    const historyOnly =
      old?.status === "confirmed" &&
      current?.status === "confirmed" &&
      old.startGameDate === current.startGameDate &&
      old.endGameDate !== null &&
      current.endGameDate === null &&
      current.periods.length === 0 &&
      outsideWindow(old, after) &&
      outsideWindow(current, after);
    const line = historyOnly ? null : roundLine(round, old, current);
    if (line === null) unchanged.push(round);
    else roundLines.push(line);
  }
  return { roundLines, unchanged };
}

function roundLine(round: number, before: ReviewRound | undefined, after: ReviewRound | undefined) {
  if (!before && after)
    return `· 라운드 ${round} 추가: ${roundRange(after)} (${statusKo(after.status)})`;
  if (before && !after) return `· 라운드 ${round} 제외: 기존 ${roundRange(before)}`;
  if (!before || !after) return null;
  return sameRound(before, after)
    ? null
    : `· 라운드 ${round} 변경: ${roundRange(before)} (${statusKo(before.status)}) → ${roundRange(after)} (${statusKo(after.status)})`;
}

/** The unchanged rounds and rule blocks, in one line; empty when nothing is unchanged. */
function unchangedLine(unchanged: number[], rulesSame: boolean) {
  if (unchanged.length)
    return [
      `· 변경 없음: 라운드 ${summarizeNumbers(unchanged)}${rulesSame ? ", 지급·상점·주간 키트·파견·보상 구성 동일" : ""}`,
    ];
  return rulesSame ? ["· 변경 없음: 지급·상점·주간 키트·파견·보상 구성 동일"] : [];
}

function roundsByNumber(candidate: ReviewCandidateView) {
  const rounds = new Map<number, ReviewRound>();
  for (const round of candidate.certifiedSnapshot?.soloRounds ?? []) {
    rounds.set(round.round, {
      round: round.round,
      status: round.status,
      startGameDate: round.startGameDate,
      endGameDate: round.endGameDate,
      periods: sealedPeriods(candidate, round.round),
    });
  }
  // Legacy periods can carry explicit identities, never fabricate a round by array index.
  if (!candidate.certifiedSnapshot)
    candidate.schedule.soloPeriods.forEach((period) => {
      if (period.round === undefined || rounds.has(period.round)) return;
      const periods = sealedPeriods(candidate, period.round);
      rounds.set(period.round, {
        round: period.round,
        status: period.scheduleStatus,
        ...noticeGameDays(periods),
        periods,
      });
    });
  return rounds;
}

function sameRound(left: ReviewRound, right: ReviewRound) {
  // Snapshot ledger dates include reward caps; do not derive them again from a
  // notice that may remain open beyond the reward window.
  if (
    left.status !== right.status ||
    left.startGameDate !== right.startGameDate ||
    left.endGameDate !== right.endGameDate
  )
    return false;
  // Notice-minute precision is an additional comparison only when both sides have it.
  if (left.periods.length && right.periods.length) {
    return (
      left.periods.length === right.periods.length &&
      left.periods.every((period, index) => {
        const other = right.periods[index];
        return (
          other !== undefined &&
          Math.floor(period.start / 60_000) === Math.floor(other.start / 60_000) &&
          lastNoticeMinute(period.end) === lastNoticeMinute(other.end)
        );
      })
    );
  }
  return true;
}

function sealedPeriods(candidate: ReviewCandidateView, round: number): NoticePeriod[] {
  return candidate.schedule.soloPeriods
    .filter((period) => period.round === round)
    .map((period) => ({
      start: Date.parse(period.effectiveFrom),
      end: Date.parse(period.effectiveUntil),
    }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
}

function noticeGameDays(periods: NoticePeriod[]) {
  return {
    startGameDate: gameDayKey(Math.min(...periods.map((period) => period.start))),
    endGameDate: gameDayKey(gameDayStartCeilMs(Math.max(...periods.map((period) => period.end)))),
  };
}

/** 04:59:59 and an exclusive 05:00 boundary both end in the 04:59 notice minute. */
function lastNoticeMinute(end: number) {
  return Math.floor((end - 1) / 60_000) * 60_000;
}

/**
 * readCandidateHeads keeps the latest confirmed anchor plus overlapping periods.
 * Earlier starts remain in cadence history without durations; confirmedLedgerRound
 * emits null ends when that period association is absent. Do not infer this for an
 * in-window round, a changed start/status, or a round without a later confirmed anchor.
 */
function outsideWindow(round: ReviewRound, candidate: ReviewCandidateView) {
  const snapshot = candidate.certifiedSnapshot;
  if (!snapshot) return false;
  const from = Date.parse(snapshot.coverage.from);
  if (round.endGameDate) return Date.parse(`${round.endGameDate}T05:00:00+09:00`) <= from;
  return (
    Date.parse(`${round.startGameDate}T05:00:00+09:00`) < from &&
    !candidate.schedule.soloPeriods.some(
      (period) =>
        period.round === round.round ||
        gameDayKey(Date.parse(period.effectiveFrom)) === round.startGameDate,
    ) &&
    candidate.schedule.soloPeriods.some(
      (period) =>
        period.scheduleStatus === "confirmed" &&
        period.round !== undefined &&
        period.round > round.round,
    )
  );
}

/** Prefer notice times; explicitly label lower-resolution game-day fallbacks. */
function roundRange(round: ReviewRound) {
  if (round.periods.length)
    return round.periods
      .map((period) => displayedPeriod(period.start, lastNoticeMinute(period.end)))
      .join(" / ");
  const start = gameDayStartMs(Date.parse(round.startGameDate));
  if (round.endGameDate === null)
    return `게임일 ${periodTime(start)} 시작 · 종료일 정보 없음(확인 필요)`;
  return `게임일 ${periodRange(start, gameDayStartMs(Date.parse(round.endGameDate)))}`;
}

/** Reuse the shared KST formatter, omitting weekdays only for compact period ranges. */
function periodTime(at: number, includeYear = false) {
  return kst(at, includeYear).replace(/\([일월화수목금토]\)/, "");
}

function periodRange(start: number, exclusiveEnd: number | null) {
  return displayedPeriod(start, exclusiveEnd === null ? null : exclusiveEnd - 60_000);
}

function displayedPeriod(start: number, lastMinute: number | null) {
  if (lastMinute === null) return `${periodTime(start)}부터`;
  const yearChanged = kst(start, true).slice(0, 4) !== kst(lastMinute, true).slice(0, 4);
  return `${periodTime(start)}~${periodTime(lastMinute, yearChanged)}`;
}

function statusKo(status: ReviewRound["status"]) {
  return status === "confirmed" ? "확정" : status === "estimated" ? "추정" : "미확인";
}

type Refs = readonly { lawId: string; count: number }[];
const RULE_PARTS = [
  // certifiedSupplyBuild:recurringEvents emits the dispatch allowance every game day and the
  // shop allowance once each Tuesday.
  ["파견(일당)", "dispatch"],
  ["상점(주당)", "normalShop"],
  ["콜라보 상점(주당)", "collaborationShop"],
  ["주간 키트", "weeklyFixed"],
] as const;

function normalizedRefs(refs: Refs) {
  const counts = new Map<string, number>();
  for (const ref of refs) counts.set(ref.lawId, (counts.get(ref.lawId) ?? 0) + ref.count);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

function rollingWindowShift(before: ReviewCandidateView, after: ReviewCandidateView) {
  const left = before.certifiedSnapshot?.coverage;
  const right = after.certifiedSnapshot?.coverage;
  if (!left || !right) return false;
  const delta = Date.parse(right.from) - Date.parse(left.from);
  return (
    delta !== 0 &&
    delta === Date.parse(right.currentDay) - Date.parse(left.currentDay) &&
    left.past.days === right.past.days
  );
}

function rulePart(
  candidate: ReviewCandidateView,
  key: (typeof RULE_PARTS)[number][1],
  rolling: boolean,
) {
  const windowStart = Date.parse(candidate.certifiedSnapshot?.coverage.from ?? "");
  return [...(candidate.certifiedSnapshot?.rules ?? [])]
    .sort((a, b) => Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom))
    .map((rule) => ({
      from:
        rolling && Date.parse(rule.effectiveFrom) === windowStart
          ? "coverage-start"
          : Date.parse(rule.effectiveFrom),
      until: rule.effectiveUntil ? Date.parse(rule.effectiveUntil) : null,
      refs: normalizedRefs(rule[key] ?? []),
    }));
}


function rulePartChange(
  before: ReviewCandidateView,
  after: ReviewCandidateView,
  label: string,
  key: (typeof RULE_PARTS)[number][1],
  rolling: boolean,
) {
  const left = rulePart(before, key, rolling),
    right = rulePart(after, key, rolling);
  if (canonicalPublicationJson(left) === canonicalPublicationJson(right)) return null;
  const from = before.certifiedSnapshot?.rules ?? [],
    to = after.certifiedSnapshot?.rules ?? [];
  const datesChanged = left[0]?.from !== right[0]?.from || left[0]?.until !== right[0]?.until;
  const quantitiesChanged =
    canonicalPublicationJson(left[0]?.refs ?? []) !==
    canonicalPublicationJson(right[0]?.refs ?? []);
  let line = `· ${label} 규칙·적용 기간 변경: ${from.length}구간 → ${to.length}구간`;
  if (from.length === 1 && to.length === 1) {
    line = quantitiesChanged
      ? `· ${label} 변경: ${refsLabel(from[0]?.[key] ?? [])} → ${refsLabel(to[0]?.[key] ?? [])}`
      : `· ${label} 적용 기간 변경`;
    if (datesChanged) line += `: ${ruleDateRange(from[0])} → ${ruleDateRange(to[0])}`;
  }
  return { kind: label, line };
}

function ruleDiffLines(before: ReviewCandidateView, after: ReviewCandidateView) {
  if (!before.certifiedSnapshot || !after.certifiedSnapshot)
    return {
      changes: [
        { kind: "인증 원장", line: "· 지급·상점·주간 키트·파견 구성: 인증 원장 없어 비교 불가" },
      ],
      windowShifted: false,
    };
  const rolling = rollingWindowShift(before, after);
  const changes: { kind: string; line: string }[] = [];
  for (const [label, key] of RULE_PARTS) {
    const change = rulePartChange(before, after, label, key, rolling);
    if (change) changes.push(change);
  }
  if (canonicalPublicationJson(before.schedule.collaborationPeriods) !== canonicalPublicationJson(after.schedule.collaborationPeriods)) {
    const periods = (value: ReviewCandidateView["schedule"]["collaborationPeriods"]) =>
      value.length ? value.slice(0, 2).map((period) =>
        displayedPeriod(Date.parse(period.effectiveFrom), lastNoticeMinute(Date.parse(period.effectiveUntil)))).join(" / ") +
        (value.length > 2 ? ` +${value.length - 2}건` : "") : "없음";
    changes.push({ kind: "콜라보 일정", line: `· 콜라보 일정 변경: ${periods(before.schedule.collaborationPeriods)} → ${periods(after.schedule.collaborationPeriods)}` });
  }
  const oldGrants = new Map((before.grants ?? []).map((grant) => [grant.id, grant]));
  const newGrants = new Map((after.grants ?? []).map((grant) => [grant.id, grant]));
  for (const id of new Set([...oldGrants.keys(), ...newGrants.keys()])) {
    const left = oldGrants.get(id), right = newGrants.get(id);
    if (canonicalPublicationJson(left ?? null) === canonicalPublicationJson(right ?? null)) continue;
    const describe = (grant: typeof left) => grant
      ? `${kstLabel(`${grant.grantGameDate}T00:00:00+09:00`).slice(0, 8)} ${oneLine(refsLabel(grant.refs), 60)}, 수령 ${grant.claimUntil ? `${kstLabel(grant.claimUntil)}까지` : "마감 미확인"}${grant.claimWindowAssumed ? "(추정)" : ""}`
      : "없음";
    changes.push({ kind: "지급 내용·수령 기간", line: `· 지급 내용·수령 기간 변경: ${describe(left)} → ${describe(right)}` });
  }
  const from = Math.max(Date.parse(before.certifiedSnapshot.coverage.from), Date.parse(after.certifiedSnapshot.coverage.from));
  const until = Math.min(Date.parse(before.certifiedSnapshot.coverage.until), Date.parse(after.certifiedSnapshot.coverage.until));
  const oldEvents = new Map(before.certifiedSnapshot.events.filter((event) => Date.parse(event.at) >= from && Date.parse(event.at) < until).map((event) => [event.id, event]));
  const newEvents = new Map(after.certifiedSnapshot.events.filter((event) => Date.parse(event.at) >= from && Date.parse(event.at) < until).map((event) => [event.id, event]));
  for (const id of new Set([...oldEvents.keys(), ...newEvents.keys()])) {
    const left = oldEvents.get(id), right = newEvents.get(id);
    if (canonicalPublicationJson(left ?? null) === canonicalPublicationJson(right ?? null)) continue;
    const describe = (event: typeof left) => event
      ? `${kstLabel(event.at)} ${event.cancelled ? "취소" : statusKo(event.status)}, ${oneLine(refsLabel(event.refs), 50)}, 수령 ${event.expiresAt ? `${kstLabel(event.expiresAt)}까지` : "마감 미확인"}`
      : "없음";
    changes.push({ kind: "지급 상태·수령·출처", line: `· 지급 상태·수령·출처: ${describe(left)} → ${describe(right)}` });
  }
  const comparisons: [string, unknown, unknown][] = [
    ["보상 내용·확률", before.certifiedSnapshot.laws, after.certifiedSnapshot.laws],
    [
      "솔로 보상",
      before.certifiedSnapshot.rules.map((rule) => rule.soloDays.map(normalizedRefs)),
      after.certifiedSnapshot.rules.map((rule) => rule.soloDays.map(normalizedRefs)),
    ],
    ["파견 정책", before.dispatchPolicyId, after.dispatchPolicyId],
    ["추정 주기", before.schedule.cadenceDays, after.schedule.cadenceDays],
  ];
  for (const [label, left, right] of comparisons)
    if (canonicalPublicationJson(left) !== canonicalPublicationJson(right)) {
      changes.push({ kind: label, line: `· ${label} 변경${typeof left === "number" && typeof right === "number" ? `: ${left} → ${right}` : ""}` });
    }
  return {
    changes,
    windowShifted:
      rolling &&
      changes.length === 0 &&
      before.certifiedSnapshot.rules.some(
        (rule) =>
          Date.parse(rule.effectiveFrom) ===
          Date.parse(before.certifiedSnapshot?.coverage.from ?? ""),
      ) &&
      after.certifiedSnapshot.rules.some(
        (rule) =>
          Date.parse(rule.effectiveFrom) ===
          Date.parse(after.certifiedSnapshot?.coverage.from ?? ""),
      ),
  };
}

function ruleDateRange(rule: { effectiveFrom: string; effectiveUntil: string | null } | undefined) {
  if (!rule) return "없음";
  return periodRange(
    Date.parse(rule.effectiveFrom),
    rule.effectiveUntil === null ? null : Date.parse(rule.effectiveUntil),
  );
}

/** Law references as counts, e.g. "일반 상자 5, Box II 5"; an unknown law keeps its id. */
function refsLabel(refs: Refs) {
  if (refs.length === 0) return "없음";
  return normalizedRefs(refs)
    .map(([id, count]) => `${LAW_KO[id]?.label ?? id} ${count}${LAW_KO[id]?.unit ?? ""}`)
    .join(", ");
}

function detailLines(candidate: ReviewCandidateView) {
  const allRounds = [...roundsByNumber(candidate).values()];
  const rounds = allRounds.filter((round) => !outsideWindow(round, candidate));
  const past = allRounds.length - rounds.length;
  const additional = Math.max(0, rounds.length - MAX_ROUND_LINES);
  const omitted = [
    ...(past ? [`지난 라운드 +${past}건`] : []),
    ...(additional ? [`+${additional}건`] : []),
  ].join(" · ");
  const lines = [
    rounds.length
      ? `· 라운드: ${rounds
          .slice(-MAX_ROUND_LINES)
          .map((round) => `${round.round} ${roundRange(round)} (${statusKo(round.status)})`)
          .join(", ")}${omitted ? ` (${omitted})` : ""}`
      : "· 라운드 번호: 원장에 없음 (번호를 추정하지 않습니다)",
  ];
  const rules = candidate.certifiedSnapshot?.rules;
  if (!rules) return [...lines, "· 지급·상점·주간 키트·파견 구성: 인증 원장 없음"];
  for (const [label, key] of RULE_PARTS)
    lines.push(
      `· ${label}: ${oneLine(rules.map((rule) => refsLabel(rule[key] ?? [])).join(" / "), 150)}`,
    );
  lines.push(`· 지급 ${candidate.grants?.length ?? 0}건 · 보상 종류: ${rewardSummary(candidate)}`);
  return lines;
}

/** Keep whole reward labels, reserving room for the explicit omitted-kind count. */
function rewardSummary(candidate: ReviewCandidateView) {
  const labels = (candidate.certifiedSnapshot?.laws ?? []).map(
    (law) => LAW_KO[law.id]?.label ?? law.id,
  );
  const shown: string[] = [];
  for (const label of labels) {
    const remaining = labels.length - shown.length - 1;
    const next = [...shown, label, ...(remaining ? [`+${remaining}건`] : [])].join(" · ");
    if (next.length > REWARD_LABEL_LIMIT) break;
    shown.push(label);
  }
  const remaining = labels.length - shown.length;
  return [...shown, ...(remaining ? [`+${remaining}건`] : [])].join(" · ") || "없음";
}

/** "42, 43, 44" with a compact range when the numbers are consecutive. */
function summarizeNumbers(numbers: number[]) {
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const consecutive = sorted.every(
    (value, index) => index === 0 || value === Number(sorted[index - 1]) + 1,
  );
  return consecutive && sorted.length > 2
    ? `${sorted[0]}~${sorted[sorted.length - 1]}`
    : sorted.join(", ");
}

function warningBlock(input: ReviewMessageInput, change: PublicationChange | null) {
  const candidate = input.candidate;
  const viewWarnings = [change?.coverage.active, change?.coverage.candidate].flatMap((coverage) =>
    coverage ? [...coverage.current.warnings, ...coverage.next.warnings] : []);
  const warnings = [...new Set([...(candidate?.warnings ?? []), ...viewWarnings])];
  const known = warnings.filter((warning) => WARNING_KO[warning]);
  const unverified = warnings.filter((warning) => /^(unverified_solo_round:|ongoing_unverified_round_excluded|solo_reward_rule_missing:)/.test(warning));
  const unknown = warnings.filter((warning) => !WARNING_KO[warning] && !unverified.includes(warning)
    && warning !== "query_outside_adopted_authority_coverage");
  const lines = known.map((warning) => WARNING_KO[warning]!);
  if (unverified.length) lines.push("라운드·보상 미확인 / 추천 제한 가능 / 해당 라운드 공지와 지급 규칙 확인");
  if (candidate?.sourceStatus === "conflict" && !known.includes("Official sources report conflicting schedules."))
    lines.push("공식 출처 충돌 / 확정 불가 / 출처별 일정·보상 대조");
  if (candidate?.sourceStatus === "x_unavailable" && !known.includes("X is advisory and is evaluated during proposal review."))
    lines.push("X 보조 출처 미확인 / 공식 일정 실패와 별개 / 공식 공지 우선");
  if (unknown.length) {
    lines.push(`분류되지 않은 경고 ${unknown.length}건 · 원문 확인 필요`);
  }
  if (input.review.action !== "off" && !reviewLinks(input).length)
    lines.unshift("원문 링크 확인 필요 / 대조 불가 / 공지 주소 확보 후 승인");
  return lines.length ? `**주의** ${lines.join("\n")}` : "";
}

/** Cuts at most `maxUnits` UTF-16 units without splitting a surrogate pair (emoji). */
function safeCut(value: string, maxUnits: number) {
  let result = "";
  for (const character of value) {
    if (result.length + character.length > Math.max(0, maxUnits)) break;
    result += character;
  }
  return result;
}

/** Single-line, control-character-free text so operator text cannot break the layout. */
function oneLine(value: string, maxLength: number) {
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
    .replaceAll("@", "＠").replaceAll("<", "＜").replaceAll("`", "ˋ")
    .replaceAll("*", "＊");
  return safeCut(text, maxLength);
}
