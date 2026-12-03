import { describe, expect, it } from "vitest";
import type { ActiveRow, ReviewRow } from "../../shared/forecast-publication/store.ts";
import { fixtureCandidate, snapshot } from "./publication-review-fixtures.ts";
import { COMPARISON_NOW, comparisonCandidate } from "./publication-change.fixtures.ts";
import {
  publicationButtonLabel,
  publicationResultContent,
  publicationReviewContent,
  publicationReviewPayload,
  type ReviewCandidateView,
} from "./publication-review-message.ts";

const NOW = Date.parse("2026-10-21T23:52:59.241Z");
const review = (over: Partial<ReviewRow> = {}): ReviewRow & { created_at: number } => ({
  created_at: NOW,
  review_id: "5f1c0f2a9d8e4b7a6c3d2e1f0a9b8c7d",
  environment: "staging",
  action: "approve",
  candidate_id: "forecast-5814579f4e4be1ceffd3025f",
  payload_hash: "641b555bc1f6594fb6b096418b9a2ff8beecaba933ea6d9fd09e2cd7fe478913",
  expected_sequence: 3,
  previous_candidate_id: null,
  expires_at: Date.parse("2026-10-22T20:52:59.241Z"),
  ...over,
});
const active: ActiveRow = {
  environment: "staging",
  sequence: 3,
  candidate_id: null,
  operation_id: null,
  signed_pointer_json: null,
};
const candidate = (over: Partial<ReviewCandidateView> = {}): ReviewCandidateView => ({
  ...fixtureCandidate,
  schedule: {
    ...fixtureCandidate.schedule,
    cadenceDays: 28,
    soloPeriods: [
      {
        scheduleStatus: "confirmed",
        effectiveFrom: "2026-10-15T05:00:00+09:00",
        effectiveUntil: "2026-10-22T05:00:00+09:00",
      },
    ],
    collaborationPeriods: [],
  },
  sourceEvidence: fixtureCandidate.sourceEvidence,
  warnings: [],
  certifiedSnapshot: { ...snapshot, coverage: { ...snapshot.coverage, currentDay: "2026-10-22" } },
  ...over,
});
const input = (over: Partial<Parameters<typeof publicationReviewContent>[0]> = {}) => ({
  review: review(),
  active,
  candidate: candidate(),
  activeCandidate: null,
  competition: { counts: { approve: 1, rollback: 0, off: 0 }, todayCount: 1, newer: null },
  now: NOW,
  ...over,
});

describe("publication review payload", () => {
  it("keeps the parsed button custom_id and switches only the label", () => {
    const button = publicationReviewPayload(input()).components[0]?.components[0];
    if (!button || button.style === 5) throw new Error("button_fixture_missing");
    expect(button.custom_id).toBe("forecast_publish:staging:5f1c0f2a9d8e4b7a6c3d2e1f0a9b8c7d");
    expect(button.label).toBe("승인 (스테이징)");
    expect(button.style).toBe(3);
    expect(
      publicationReviewPayload(
        input({
          review: review({ action: "off", candidate_id: null, payload_hash: null }),
          candidate: null,
        }),
      ).components[0]?.components[0]?.style,
    ).toBe(4);
    expect(publicationButtonLabel("rollback", "staging")).toBe("되돌리기 (스테이징)");
  });

  it("keeps the action and consequence lines while truncating long detail", () => {
    const manySources = Array.from({ length: 40 }, (_, index) => ({
      source: "naver-board-56" as const,
      itemId: `${"9".repeat(150)}-${index}`,
      url: `https://game.naver.com/lounge/nikke/board/56/detail/${"1".repeat(150)}-${index}`,
      publishedAt: "2026-10-15T00:00:00Z",
      excerpt: "fixture",
      contentHash: "a".repeat(64),
    }));
    const content = publicationReviewContent(
      input({
        candidate: candidate({
          sourceEvidence: manySources,
          warnings: Array.from({ length: 20 }, () => "X".repeat(300)),
        }),
        competition: {
          counts: { approve: 2, rollback: 0, off: 0 },
          todayCount: 2,
          newer: {
            action: "approve",
            createdAt: NOW + 1_000,
            candidateId: "forecast-2f94cb74c1a2b3d4e5f60718293a4b5c",
          },
        },
      }),
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    // Essential guidance survives; only optional blocks were dropped.
    expect(content).toContain("스테이징 예보 승인 요청");
    expect(content).toContain("**바뀌는 내용**");
    expect(content).toContain("👉 **지금 할 일**");
    expect(content).toContain("⏰ 만료");
    expect(content).toContain("누르지 않으면");
    expect(content).toContain("분류되지 않은 경고");
    expect(content).toContain("-# 후보 5814579f · 순번 3");
  });

  it("renders the committed-result follow-up in Korean", () => {
    const content = publicationResultContent({
      environment: "staging", action: "approve", sequence: 4,
      candidate_id: "forecast-5814579f4e4be1ceffd3025f",
    });
    for (const value of ["스테이징 예보 승인 완료", "사이트에 반영했습니다", "-# 후보 5814579f · 순번 4"])
      expect(content).toContain(value);
    expect(
      publicationResultContent({
        environment: "staging",
        action: "off",
        sequence: 5,
        candidate_id: null,
      }),
    ).toContain("사이트에서 예보를 내렸습니다.");
  });
});

describe("essential publication content budget", () => {
  it("summarizes a long off-baseline reward list with an exact omitted-kind count", () => {
    const law = snapshot.laws[0];
    if (!law) throw new Error("law_fixture_missing");
    const content = publicationReviewContent(
      input({
        candidate: candidate({
          certifiedSnapshot: {
            ...snapshot,
            laws: Array.from({ length: 200 }, (_, index) => ({
              ...law,
              id: `reward-${index}-${"x".repeat(80)}`,
            })),
          },
        }),
      }),
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain(`reward-0-${"x".repeat(80)}`);
    expect(content).toContain("+199건");
    expect(content).not.toContain("reward-199-");
    expect(content).toContain("지금은 예보가 끄기 상태입니다.");
    expect(content).toContain("⏰ 만료");
    expect(content).toContain("👉 **지금 할 일**");
    expect(content).toContain("-# 후보 5814579f · 순번 3");
  });

  it("hard-caps oversized essential detail while retaining expiry, action and record blocks", () => {
    const round = snapshot.soloRounds[0];
    if (!round) throw new Error("round_fixture_missing");
    const expanded = candidate({
      certifiedSnapshot: {
        ...snapshot,
        soloRounds: Array.from({ length: 500 }, (_, index) => ({ ...round, round: index * 2 + 1 })),
      },
    });
    const content = publicationReviewContent(
      input({
        active: { ...active, candidate_id: expanded.candidateId },
        activeCandidate: expanded,
        candidate: expanded,
      }),
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toMatch(/\n\+\d+건\n/);
    expect(content).toContain("스테이징 예보 승인 요청");
    expect(content).toContain("**바뀌는 내용**");
    expect(content).toContain("👉 **지금 할 일**");
    expect(content).toContain("⏰ 만료");
    expect(content).toContain("누르지 않으면");
    expect(content).toContain("-# 후보 5814579f · 순번 3");
  });
});

describe("actionable publication workflow", () => {
  it("renders real renewal authority and retained incompleteness without promising normal recommendations", () => {
    const before = comparisonCandidate(COMPARISON_NOW, 56);
    const after = comparisonCandidate(COMPARISON_NOW, 57);
    const content = publicationReviewContent(input({
      candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId },
      now: COMPARISON_NOW,
    }));
    expect(content).toContain("기간 갱신");
    expect(content).toContain("현재 비교 범위의 일정·보상 입력은 같고");
    expect(content).toContain("예보 유효 기한");
    expect(content).toContain("다음 게임일");
    expect(content).toContain("승인 범위 부족");
    expect(content).toContain("근거가 부족하면 추천이 제한될 수 있습니다");
    expect(content).toContain("누르지 않으면 현재 예보를 유지");
    expect(content.length).toBeLessThanOrEqual(2000);
  });

  it("keeps unresolved reward rules visible even when renewal improves authority", () => {
    const incomplete = (value: ReviewCandidateView): ReviewCandidateView => {
      const ledger = value.certifiedSnapshot;
      if (!ledger) throw new Error("snapshot_fixture_missing");
      return { ...value, certifiedSnapshot: { ...ledger, coverage: { ...ledger.coverage,
        future: { ...ledger.coverage.future, complete: false, missing: [...ledger.coverage.future.missing, "reward_rules"] },
      } } };
    };
    const before = incomplete(comparisonCandidate(COMPARISON_NOW, 56));
    const after = incomplete(comparisonCandidate(COMPARISON_NOW, 57));
    const content = publicationReviewContent(input({ candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId }, now: COMPARISON_NOW + 3 * 86_400_000 }));
    expect(content).toContain("기간 갱신");
    expect(content).toContain("보상 규칙 미확인");
    expect(content).toContain("추천이 제한될 수 있습니다");
  });

  it("prioritizes changed source buttons, repairs sealed URLs only on display, and never mentions users", () => {
    const source = { source: "naver-board-56" as const, itemId: "1", excerpt: "@everyone 공지",
      url: "https://game.naver.com/lounge/nikke/board/56/detail/1",
      publishedAt: "2026-10-15T00:00:00Z", contentHash: "a".repeat(64) };
    const before = candidate({ sourceEvidence: [source] });
    const after = candidate({ sourceEvidence: [source, ...[2, 3, 4, 5].map((id) => ({
      ...source, itemId: String(id), url: source.url.replace(/1$/, String(id)),
    }))] });
    const original = JSON.stringify(after);
    const payload = publicationReviewPayload(input({ candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId } }));
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.components).toHaveLength(2);
    const links = payload.components[1]?.components;
    expect(links).toHaveLength(3);
    expect(links?.map((button) => button.style === 5 ? button.url : "")).toEqual(
      [2, 3, 4].map((id) => `https://game.naver.com/lounge/nikke/board/detail/${id}`),
    );
    expect(payload.content).toContain("공지의 기간·보상·수령 기한");
    expect(JSON.stringify(after)).toBe(original);
  });

  it("reserves source, conflict and unknown warning guidance before optional detail", () => {
    const value = candidate({ sourceStatus: "conflict", sourceEvidence: [],
      warnings: ["Official sources report conflicting schedules.", ...Array.from({ length: 19 }, (_, i) => `unknown_${i}_${"x".repeat(250)}`)] });
    const payload = publicationReviewPayload(input({ candidate: value }));
    for (const text of ["원문 링크 확인 필요", "공식 일정 충돌", "분류되지 않은 경고", "👉 **지금 할 일**", "누르지 않으면", "⏰ 만료"])
      expect(payload.content).toContain(text);
    expect(payload.components).toHaveLength(1);
    expect(payload.content.length).toBeLessThanOrEqual(2000);
  });

  it("shows changed grant counts, both claim deadlines and their sources", () => {
    const grant = { id: "grant-1", grantGameDate: "2026-10-22", refs: [{ lawId: "regular-box-v1", count: 5 }],
      claimUntil: "2026-10-24T00:00:00+09:00", claimWindowAssumed: false, sourceIds: ["notice-1"], restatementOf: [] };
    const before = candidate({ grants: [grant] });
    const after = candidate({ grants: [{ ...grant, refs: [{ lawId: "regular-box-v1", count: 6 }],
      claimUntil: "2026-10-25T00:00:00+09:00", sourceIds: ["notice-2"] }] });
    const content = publicationReviewContent(input({ candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId } }));
    for (const value of ["일반 상자 5개", "일반 상자 6개", "10/24", "10/25", "→"])
      expect(content).toContain(value);
  });
});

describe("combined publication budget", () => {
  it("bounds simultaneous semantic changes, maximum source identities, warnings and incomplete windows", () => {
    const base = comparisonCandidate();
    const original = base.certifiedSnapshot;
    if (!original || !base.grants?.length) throw new Error("comparison_fixture_missing");
    const missing = ["authority_coverage", "history_coverage", "raid_durations", "collaboration_periods",
      "reward_rules", "unverified_solo_rounds", "ongoing_unverified_round", "cadence", "cadence_stale",
      "solo_round_identities", "unknown_reason_abcdefghij", "unknown_reason_klmnopqrst", "unknown_reason_uvwxyz"];
    const knownWarnings = [
      "Some Solo Raid reference windows use cadence estimates.",
      "New-round cadence could not be derived from the available history.",
      "X is advisory and is evaluated during proposal review.",
      "Official sources report conflicting schedules.",
      "healthy_no_announcement_delayed", "source_uncertain_no_automatic_delay",
    ];
    const before: ReviewCandidateView = {
      ...base, candidateId: `forecast-${"a".repeat(120)}`,
      sourceEvidence: Array.from({ length: 5 }, (_, i) => ({
        ...base.sourceEvidence[0]!, itemId: `${"9".repeat(159)}${i}`,
        url: `https://game.naver.com/lounge/nikke/board/56/detail/${8000000 + i}`,
      })),
      warnings: [...knownWarnings, ...[0, 1, 2].map((i) => `unknown_${i}_${"x".repeat(280)}`)],
      certifiedSnapshot: { ...original, warnings: knownWarnings, coverage: {
        ...original.coverage, past: { ...original.coverage.past, complete: false, missing },
        future: { ...original.coverage.future, complete: false, missing },
      } },
    };
    const ledger = before.certifiedSnapshot!;
    const after: ReviewCandidateView = {
      ...before, candidateId: `forecast-${"b".repeat(120)}`,
      schedule: { ...before.schedule, cadenceDays: 30, collaborationPeriods: [{
        effectiveFrom: "2026-09-02T03:00:00Z", effectiveUntil: "2026-09-30T19:59:59Z",
      }] },
      grants: before.grants?.map((grant) => ({ ...grant, claimUntil: "2026-09-11T20:00:00Z",
        refs: grant.refs.map((ref) => ({ ...ref, count: ref.count + 1 })) })),
      sourceEvidence: before.sourceEvidence.map((source) => ({ ...source, contentHash: "c".repeat(64) })),
      warnings: [...before.warnings, `unknown_3_${"x".repeat(280)}`],
      certifiedSnapshot: { ...ledger, sourceHash: "d".repeat(64), sourceStatus: "healthy",
        provenance: ["changed source"], warnings: [...ledger.warnings, "changed_snapshot_warning"],
        delayState: { ...ledger.delayState, offsetDays: ledger.delayState.offsetDays + 1 },
        rules: ledger.rules.map((rule) => ({ ...rule, provenance: ["changed rule source"] })),
        soloRounds: ledger.soloRounds.map((round) => ({ ...round, sourceIds: ["changed round source"] })),
        events: ledger.events.map((event, i) => i === 0 ? { ...event, cancelled: true } : event),
      },
    };
    const result = publicationReviewPayload(input({ candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId }, now: COMPARISON_NOW,
      review: review({ candidate_id: after.candidateId }) }));
    expect(result.content.length).toBeLessThanOrEqual(2000);
    for (const text of ["**바뀌는 내용**", "일정", "지급", "출처", "규칙", "경고", "👉 **지금 할 일**", "누르지 않으면", "⏰ 만료", "분류되지 않은 경고"])
      expect(result.content).toContain(text);
    expect(result.components[1]?.components).toHaveLength(3);
    expect(result.components[1]?.components.every((button) => button.style === 5 && button.url.includes("/board/detail/"))).toBe(true);
  });

  it("does not let one verbose round comparison hide shorter reward and claim changes", () => {
    const round = snapshot.soloRounds[0];
    const period = candidate().schedule.soloPeriods[0];
    if (!round || !period) throw new Error("round_fixture_missing");
    const grant = { id: "grant-short", grantGameDate: "2026-10-22", refs: [{ lawId: "regular-box-v1", count: 5 }],
      claimUntil: "2026-10-24T00:00:00+09:00", claimWindowAssumed: false, sourceIds: ["notice-1"], restatementOf: [] };
    const before = candidate({ grants: [grant], schedule: { ...candidate().schedule,
      soloPeriods: Array.from({ length: 12 }, () => ({ ...period, round: 42 })),
    }, certifiedSnapshot: { ...snapshot, soloRounds: [{ ...round, round: 42 }] } });
    const after = { ...before, grants: [{ ...grant, refs: [{ lawId: "regular-box-v1", count: 6 }],
      claimUntil: "2026-10-25T00:00:00+09:00" }], schedule: { ...before.schedule,
      soloPeriods: before.schedule.soloPeriods.map((value) => ({ ...value, effectiveFrom: "2026-10-16T05:00:00+09:00" })),
    } };
    const content = publicationReviewContent(input({ candidate: after, activeCandidate: before,
      active: { ...active, candidate_id: before.candidateId } }));
    for (const text of ["일반 상자 5개", "일반 상자 6개", "10/24", "10/25"])
      expect(content).toContain(text);
    expect(content.length).toBeLessThanOrEqual(2000);
  });
});
