import {
  type CertifiedSupplyCoverageWindow,
  type CertifiedSupplyEvent,
  type CertifiedSupplySnapshot,
  createCertifiedSupplyRule,
  viewCertifiedSupplySnapshot,
} from "../../shared/certifiedSupply.ts";
import { dateStart, ruleAt, timestamp } from "../../shared/certifiedSupplyModel.ts";
import { knownArrayFields, knownFields, validateSnapshot } from "../../shared/certifiedSupplyValidation.ts";
import { forecastVersionsForSnapshot } from "../../shared/certifiedVersionPolicy.ts";
import { errorCode } from "../../shared/errorCodes.ts";
import { readSealedCandidate } from "../../shared/forecast-publication/store.ts";
import { canonicalPublicationJson } from "../../shared/canonicalPublicationJson.ts";
import { GAME_DAY_MS, gameDayKey, gameDayStartMs } from "../../shared/gameDay.ts";
import type { SupplyForecastCandidate } from "../../shared/supplyForecastCandidate.ts";
import { assertLedgerForecastProfiles } from "../../shared/supplyForecastProjection.ts";

export type PublicationCoverageView = {
  asOf: string;
  gameDay: string;
  past: CertifiedSupplyCoverageWindow;
  future: CertifiedSupplyCoverageWindow;
  warnings: string[];
};
export type PublicationCandidateCoverage = {
  authority: { from: string; until: string };
  current: PublicationCoverageView;
  next: PublicationCoverageView;
};
export type PublicationChange = {
  kind: "content" | "renewal" | "routine";
  /** Operator-facing Korean descriptions, including differences absent from the display diff. */
  reasons: string[];
  coverage: {
    active: PublicationCandidateCoverage | null;
    candidate: PublicationCandidateCoverage | null;
  };
};

/** Same trusted read as delivery: missing/corrupt old artifacts cannot suppress a new review. */
export async function readActiveCandidateForMessage(
  db: D1Database,
  candidateId: string,
): Promise<SupplyForecastCandidate | null> {
  try {
    return (await readSealedCandidate(db, candidateId)).candidate;
  } catch (error) {
    const code = errorCode(error, "publication");
    if (
      code !== "publication_candidate_unsealed" &&
      code !== "publication_candidate_missing" &&
      code !== "publication_candidate_hash" &&
      !(error instanceof SyntaxError)
    )
      throw error;
    console.warn(
      JSON.stringify({ event: "publication_review_active_candidate_unknown", code, candidateId }),
    );
    return null;
  }
}

/**
 * Compare validated publication candidates, never display-only diffs. Unknown versions,
 * fields or derivations fail closed. This does not extend authority or admit a candidate;
 * callers must retain the cadence/evidence/seal gates before using its decision.
 */
export function comparePublicationChange(
  active: SupplyForecastCandidate | null,
  candidate: SupplyForecastCandidate,
  now: number,
): PublicationChange {
  const coverage = {
    active: candidateCoverage(active, now),
    candidate: candidateCoverage(candidate, now),
  };
  const reasons: string[] = [];
  const content = (): PublicationChange => ({ kind: "content", reasons, coverage });
  if (!active) {
    reasons.push("첫 반영 또는 기존 승인본 확인 불가");
    return content();
  }
  const before = active.certifiedSnapshot;
  const after = candidate.certifiedSnapshot;
  if (!before || !after || !coverage.active || !coverage.candidate) {
    reasons.push("이전 예보와 새 예보의 유효 기간을 비교할 자료가 없습니다.");
    return content();
  }
  if (
    active.payloadVersion !== candidate.payloadVersion ||
    active.rulesVersion !== candidate.rulesVersion ||
    before.version !== after.version
  ) {
    reasons.push("예보·규칙·스냅샷 버전 변경");
    return content();
  }
  try {
    assertKnownCandidate(active);
    assertKnownCandidate(candidate);
  } catch {
    reasons.push("자료 형식이 달라 자동으로 비교할 수 없습니다.");
    return content();
  }
  const from = Math.max(timestamp(before.coverage.from), timestamp(after.coverage.from));
  const until = Math.min(timestamp(before.coverage.until), timestamp(after.coverage.until));
  if (from >= until) {
    reasons.push("기존 승인본과 후보의 승인 범위가 겹치지 않음");
    return content();
  }
  const compare = (a: unknown, b: unknown, reason: string) => {
    if (!same(a, b)) reasons.push(reason);
  };
  compare(active.dispatchPolicyId, candidate.dispatchPolicyId, "파견 정책 변경");
  compare(active.sourceStatus, candidate.sourceStatus, "공지 수집 상태 변경");
  compare(active.schedule, candidate.schedule, "일정·주기·라운드 구간 변경");
  compare(active.grants, candidate.grants, "지급 수량·수령 기한·추정·정정 대상·출처 변경");
  compare(active.sourceEvidence, candidate.sourceEvidence, "근거 공지 변경");
  compare(active.warnings, candidate.warnings, "예보 경고 변경");
  // The collector's sourceHash includes forecastDate AND input history. The candidate
  // does not retain that entire preimage; a changed hash is not proven date-only.
  compare(before.sourceHash, after.sourceHash, "원본 자료 변경 · 날짜만 바뀌었는지 확인 필요");
  compare(before.futureLawSemantics, after.futureLawSemantics, "확률 결합 의미 변경");
  compare(before.sourceStatus, after.sourceStatus, "예보에 사용한 출처 상태 변경");
  compare(before.laws, after.laws, "보상 법칙·확률 변경");
  compare(before.cadence, after.cadence, "추정 주기 값·근거 변경");
  compare(before.delayState, after.delayState, "공지 대기·지연 상태 변경");
  compare(before.soloRounds, after.soloRounds, "라운드 상태·구간·수령 의미·출처 변경");
  compare(before.provenance, after.provenance, "규칙·스냅샷 근거 변경");
  compare(before.warnings, after.warnings, "스냅샷 경고 변경");
  compare(normalizedRules(before, active.rulesVersion), normalizedRules(after, candidate.rulesVersion),
    "보상 규칙 본문·유효 구간·근거 변경");
  compare(coverageMeaning(before), coverageMeaning(after), "승인 범위의 불완전 사유 변경");
  const commonEvents = (snapshot: CertifiedSupplySnapshot) => snapshot.events.filter((event) => {
    const at = timestamp(event.at);
    return at >= from && at < until;
  });
  compare(commonEvents(before), commonEvents(after), "공통 승인 범위의 지급·취소·수령 기한·출처 변경");
  // Out-of-overlap rows are not discarded blindly: they must exactly match the known
  // generator, including every expected row. Unknown cancellations/claims stay content.
  if (!boundaryEventsProven(active, from, until) || !boundaryEventsProven(candidate, from, until))
    reasons.push("겹치지 않는 기간의 지급 내역은 별도 확인 필요");
  if (reasons.length) return content();
  // Profiles are derived, not independent inputs. Only omit their changing rolling
  // windows after proving BOTH complete projections against the compared ledgers.
  if (!same(active.profiles, candidate.profiles)) {
    try {
      assertLedgerForecastProfiles(active.forecastId, before, active.profiles);
      assertLedgerForecastProfiles(candidate.forecastId, after, candidate.profiles);
    } catch {
      reasons.push("기간별 예상 지급량이 동일 입력에서 파생되었는지 확인 필요");
      return content();
    }
  }
  for (const point of ["current", "next"] as const) {
    const oldView = coverage.active[point];
    const newView = coverage.candidate[point];
    for (const window of ["past", "future"] as const) {
      if (
        oldView[window].missing.includes("authority_coverage") &&
        authorityDeficit(newView[window], coverage.candidate.authority) <
          authorityDeficit(oldView[window], coverage.active.authority)
      ) reasons.push(`${point === "current" ? "현재" : "다음 게임일"} ${window === "past" ? "과거" : "미래"} 계산 창의 승인 범위 부족 개선`);
    }
  }
  if (reasons.length) return { kind: "renewal", reasons, coverage };
  return {
    kind: "routine",
    reasons: ["비교한 입력이 같고 후보가 필요한 승인 범위를 추가로 확보하지 않음"],
    coverage,
  };
}

function candidateCoverage(candidate: SupplyForecastCandidate | null, now: number): PublicationCandidateCoverage | null {
  const snapshot = candidate?.certifiedSnapshot;
  if (!snapshot) return null;
  try {
    const view = (at: number): PublicationCoverageView => {
      const current = viewCertifiedSupplySnapshot(snapshot, new Date(at).toISOString());
      return { asOf: current.asOf, gameDay: current.coverage.currentDay,
        past: current.coverage.past, future: current.coverage.future, warnings: [...current.warnings] };
    };
    return { authority: { from: snapshot.coverage.from, until: snapshot.coverage.until },
      current: view(now), next: view(gameDayStartMs(now) + GAME_DAY_MS) };
  } catch {
    return null;
  }
}

function authorityDeficit(window: CertifiedSupplyCoverageWindow, authority: { from: string; until: string }) {
  const from = timestamp(window.from);
  const until = timestamp(window.until);
  return until - from - Math.max(0, Math.min(until, timestamp(authority.until)) - Math.max(from, timestamp(authority.from)));
}

function same(a: unknown, b: unknown): boolean {
  return a === b || (a !== undefined && b !== undefined && canonicalPublicationJson(a) === canonicalPublicationJson(b));
}

function coverageMeaning(snapshot: CertifiedSupplySnapshot) {
  const meaning = (window: CertifiedSupplyCoverageWindow) => {
    const missing = window.missing.filter((reason) => reason !== "authority_coverage");
    return {
      complete: window.complete || (window.missing.length > 0 && missing.length === 0),
      missing,
    };
  };
  return { past: meaning(snapshot.coverage.past), future: meaning(snapshot.coverage.future) };
}

function normalizedRules(snapshot: CertifiedSupplySnapshot, rulesVersion: string) {
  return snapshot.rules.map((rule) => {
    // Only the exact built-in rule has a generation-relative start. A sourced/custom
    // rule whose date happens to equal coverage.from is NOT a rolling boundary.
    const expected = { ...createCertifiedSupplyRule(snapshot.coverage.from),
      id: `${rulesVersion}:documented-physical-supply-v2` };
    return snapshot.rules.length === 1 && same(rule, expected)
      ? { ...rule, effectiveFrom: "generation-coverage-start" }
      : rule;
  });
}

function assertKnownCandidate(candidate: SupplyForecastCandidate) {
  knownFields(candidate, "payloadVersion candidateId forecastId rulesVersion dispatchPolicyId generatedAt sourceStatus schedule sourceEvidence profiles warnings certifiedSnapshot grants");
  for (const list of [
    candidate.schedule.soloPeriods, candidate.schedule.collaborationPeriods,
    candidate.sourceEvidence, candidate.profiles, candidate.warnings, candidate.grants ?? [],
  ]) knownArrayFields(list);
  knownFields(candidate.schedule, "status cadenceDays soloStart soloEnd soloPeriods collaborationPeriods");
  for (const period of candidate.schedule.soloPeriods)
    knownFields(period, "effectiveFrom effectiveUntil scheduleStatus round segment");
  for (const period of candidate.schedule.collaborationPeriods)
    knownFields(period, "effectiveFrom effectiveUntil");
  for (const source of candidate.sourceEvidence)
    knownFields(source, "source itemId url publishedAt excerpt contentHash");
  for (const profile of candidate.profiles) {
    knownFields(profile, "id effectiveFrom effectiveUntil scheduleStatus expectedGain referenceFrom referenceUntil referenceDays");
    knownFields(profile.expectedGain, "blue purple yellow");
  }
  for (const grant of candidate.grants ?? []) {
    knownFields(grant, "id grantGameDate refs claimUntil claimWindowAssumed sourceIds restatementOf");
    for (const list of [grant.refs, grant.sourceIds, grant.restatementOf]) knownArrayFields(list);
    for (const ref of grant.refs) knownFields(ref, "lawId count");
  }
  const snapshot = validateSnapshot(candidate.certifiedSnapshot);
  // Keep the comparison's understood field/version set independent of future validator
  // additions: a new wire field must not silently inherit review suppression.
  knownFields(snapshot, "version futureLawSemantics revision sourceHash asOf sourceStatus rules laws events soloRounds cadence delayState coverage warnings provenance");
  if (!["certified-daily-v3", "certified-daily-v4", "certified-daily-v5"].includes(snapshot.version))
    throw new Error("unsupported_forecast_version");
  const versions = forecastVersionsForSnapshot(snapshot.version);
  if (versions.payloadVersion !== candidate.payloadVersion || versions.rulesVersion !== candidate.rulesVersion)
    throw new Error("unsupported_forecast_version");
  for (const round of snapshot.soloRounds)
    for (const segment of round.segments ?? [])
      knownFields(segment, "segment kind effectiveFrom effectiveUntil rewardFromGameDate rewardUntilGameDate sourceIds");
}

/** Prove the entire nonoverlapping ledger from explicit, already compared inputs. */
function boundaryEventsProven(candidate: SupplyForecastCandidate, from: number, until: number): boolean {
  const snapshot = candidate.certifiedSnapshot!;
  const start = timestamp(snapshot.coverage.from);
  const end = timestamp(snapshot.coverage.until);
  if (start === from && end === until) return true;
  // Bound this proof independently of malformed authority windows.
  if ((end - start) / GAME_DAY_MS > 367) return false;
  const outside = (at: number) => at >= start && at < end && (at < from || at >= until);
  const actual = snapshot.events.filter((event) => outside(timestamp(event.at)));
  const expected: CertifiedSupplyEvent[] = [];
  for (let at = start; at < end; at += GAME_DAY_MS) {
    if (!outside(at)) continue;
    const rule = ruleAt(snapshot.rules, at);
    if (!rule) continue;
    const gameDate = gameDayKey(at);
    const recurring = (kind: "dispatch" | "shop" | "weekly-kits", refs: CertifiedSupplyEvent["refs"]) => {
      expected.push({ id: `${kind}:${gameDate}`, gameDate, at: new Date(at).toISOString(), kind,
        status: "confirmed", refs, ruleId: rule.id, expiresAt: kind === "weekly-kits" ? new Date(at + 6 * GAME_DAY_MS).toISOString() : null,
        sourceIds: rule.provenance });
    };
    recurring("dispatch", rule.dispatch);
    const weekday = new Date(at + 9 * 3_600_000).getUTCDay();
    if (weekday === 2) {
      const collaboration = candidate.schedule.collaborationPeriods.some((period) =>
        timestamp(period.effectiveFrom) <= at && at < timestamp(period.effectiveUntil));
      recurring("shop", collaboration ? rule.collaborationShop : rule.normalShop);
    }
    if (weekday === 3 && rule.weeklyFixed) recurring("weekly-kits", rule.weeklyFixed);
  }
  for (const grant of candidate.grants ?? []) {
    const at = dateStart(grant.grantGameDate);
    if (!outside(at)) continue;
    const rule = ruleAt(snapshot.rules, at);
    if (!rule) return false;
    expected.push({ id: grant.id, gameDate: grant.grantGameDate, at: new Date(at).toISOString(),
      kind: "grant", status: "confirmed", refs: grant.refs, ruleId: rule.id,
      claimWindowAssumed: grant.claimWindowAssumed, sourceIds: grant.sourceIds, restatementOf: grant.restatementOf,
      ...(grant.claimUntil === undefined ? {} : { expiresAt: grant.claimUntil }) });
  }
  for (const round of snapshot.soloRounds) {
    if (round.status === "unverified" || round.endGameDate === null) continue;
    // Historical nonsegmented claim provenance is not recoverable from the snapshot.
    if (!round.segments) {
      if (dateStart(round.startGameDate) < end && dateStart(round.endGameDate) > start &&
        (dateStart(round.startGameDate) < from || dateStart(round.endGameDate) > until)) return false;
      continue;
    }
    for (const segment of round.segments) {
      for (let day = dateStart(segment.rewardFromGameDate), dayNumber = 1;
        day < dateStart(segment.rewardUntilGameDate); day += GAME_DAY_MS, dayNumber += 1) {
        const at = Math.max(day, timestamp(segment.effectiveFrom));
        if (!outside(at)) continue;
        const rule = ruleAt(snapshot.rules, day);
        const refs = rule?.soloDays[dayNumber - 1];
        if (!rule || !refs) return false;
        expected.push({ id: segment.segment === 1 ? `solo:r${round.round}:day${dayNumber}` : `solo:r${round.round}:segment${segment.segment}:day${dayNumber}`,
          gameDate: gameDayKey(day), at: new Date(at).toISOString(), kind: "solo",
          status: round.status === "confirmed" ? "confirmed" : "estimated", refs, ruleId: rule.id,
          round: round.round, dayNumber, segment: segment.segment,
          expiresAt: segment.effectiveUntil, sourceIds: segment.sourceIds });
      }
    }
  }
  const order = (a: CertifiedSupplyEvent, b: CertifiedSupplyEvent) => timestamp(a.at) - timestamp(b.at) || a.id.localeCompare(b.id);
  return same(actual, expected.sort(order));
}
