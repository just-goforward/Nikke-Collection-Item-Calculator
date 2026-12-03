import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActiveRow, ReviewRow } from "../../shared/forecast-publication/store.ts";
import { publicationHash } from "../../shared/forecastPublication.ts";
import {
  buildV3SupplyForecastCandidate,
  supplyForecastCandidateSchema,
} from "../../shared/supplyForecastCandidate.ts";
import {
  loadReviewCompetition,
  publicationReviewContent,
  publicationReviewPayload,
} from "./publication-review-message.ts";
import { localDatabase } from "./test-database.ts";

// Lead's SELECT-only staging capture, 2026-10-21. Each string preserves the original
// payload_json bytes; no Wrangler metadata or non-forecast records are retained.
const payloads: string[] = JSON.parse(
  readFileSync(new URL("./fixtures/staging-publication-candidates.json", import.meta.url), "utf8"),
);
const candidates = payloads.map((payload) =>
  supplyForecastCandidateSchema.parse(JSON.parse(payload)),
);
const ACTIVE = "forecast-8d394501e121291efebaf687";
const FIRST = "forecast-5814579f4e4be1ceffd3025f";
const LAST = "forecast-b5d86d532c4ab956a65a63c4";
const NOW = Date.parse("2026-10-21T23:01:14.000Z");
const DAY = 86_400_000;
const active: ActiveRow = {
  environment: "staging",
  sequence: 3,
  candidate_id: ACTIVE,
  operation_id: null,
  signed_pointer_json: null,
};

function candidate(id: string) {
  const value = candidates.find((row) => row.candidateId === id);
  if (!value) throw new Error("staging_candidate_fixture_missing");
  return value;
}

function snapshot(id: string) {
  const value = candidate(id).certifiedSnapshot;
  if (!value) throw new Error("staging_snapshot_fixture_missing");
  return value;
}

function withoutNotice(value: ReturnType<typeof candidate>, round: number) {
  return {
    ...value,
    schedule: {
      ...value.schedule,
      soloPeriods: value.schedule.soloPeriods.filter((period) => period.round !== round),
    },
  };
}

function cappedNotice() {
  const value = candidate(FIRST);
  const end = "2026-10-22T19:59:59.000Z";
  const original = snapshot(FIRST);
  const segments = original.soloRounds.find((round) => round.round === 42)?.segments;
  if (!segments) throw new Error("round_segments_fixture_missing");
  return buildV3SupplyForecastCandidate({
    ...value,
    schedule: {
      ...value.schedule,
      soloEnd: end,
      soloPeriods: value.schedule.soloPeriods.map((period) =>
        period.round === 42 ? { ...period, effectiveUntil: end } : period,
      ),
    },
    certifiedSnapshot: {
      ...original,
      events: original.events.map((event) =>
        event.kind === "solo" && event.round === 42 ? { ...event, expiresAt: end } : event,
      ),
      soloRounds: original.soloRounds.map((round) =>
        round.round === 42
          ? {
              ...round,
              segments: segments.map((segment) => ({ ...segment, effectiveUntil: end })),
            }
          : round,
      ),
    },
  });
}

// Actions, candidate prefixes and expiry timestamps come from the Lead's five-row
// review evidence. Actual review IDs were not supplied, so IDs are explicit test
// markers. The first two approval payloads were not supplied either: their coverage
// remains unknown in this local database rather than being fabricated.
const reviews: (ReviewRow & { created_at: number })[] = [
  ["off", null, "00:01:58.797", "fixture-off"],
  ["approve", "forecast-2f94cb74", "00:10:58.871", "fixture-2f94cb74"],
  ["approve", "forecast-1e37a007", "00:13:59.143", "fixture-1e37a007"],
  ["approve", FIRST, "20:52:59.241", "fixture-5814579f"],
  ["approve", LAST, "20:56:01.534", "fixture-b5d86d53"],
].map(([action, id, time, reviewId]) => {
  const expires = Date.parse(`2026-10-22T${time}Z`);
  return {
    review_id: String(reviewId),
    environment: "staging",
    action: action === "off" ? "off" : "approve",
    candidate_id: id ?? null,
    payload_hash: null,
    expected_sequence: 3,
    previous_candidate_id: ACTIVE,
    expires_at: expires,
    created_at: expires - DAY,
  };
});
const sqlite = new DatabaseSync(":memory:");
const db = localDatabase(sqlite);

beforeAll(async () => {
  sqlite.exec(`
    CREATE TABLE forecast_candidates(candidate_id TEXT PRIMARY KEY,payload_json TEXT);
    CREATE TABLE forecast_runtime_reviews(review_id TEXT PRIMARY KEY,environment TEXT,
      action TEXT,candidate_id TEXT,created_at INTEGER,expires_at INTEGER,expected_sequence INTEGER);
    CREATE TABLE forecast_runtime_activation_history(review_id TEXT);
    CREATE TABLE forecast_runtime_active(environment TEXT PRIMARY KEY,sequence INTEGER);
    CREATE TABLE forecast_runtime_outbox(review_id TEXT,state TEXT,channel_id TEXT,message_id TEXT);
    CREATE TABLE forecast_runtime_panels(environment TEXT PRIMARY KEY,representative_review_id TEXT);
    CREATE TABLE forecast_runtime_message_lifecycle(environment TEXT,channel_id TEXT,message_id TEXT,
      state TEXT,replacement_review_id TEXT);
    INSERT INTO forecast_runtime_active VALUES('staging',3);
    INSERT INTO forecast_runtime_panels VALUES('staging','fixture-b5d86d53');
  `);
  for (const payload of payloads) {
    const row = JSON.parse(payload);
    sqlite.prepare("INSERT INTO forecast_candidates VALUES(?,?)").run(row.candidateId, payload);
  }
  for (const review of reviews) {
    if (review.candidate_id === FIRST || review.candidate_id === LAST)
      review.payload_hash = await publicationHash(candidate(review.candidate_id));
    sqlite
      .prepare("INSERT INTO forecast_runtime_reviews VALUES(?,?,?,?,?,?,?)")
      .run(
        review.review_id,
        review.environment,
        review.action,
        review.candidate_id,
        review.created_at,
        review.expires_at,
        review.expected_sequence,
      );
    sqlite.prepare("INSERT INTO forecast_runtime_outbox VALUES(?,'sent','approval',?)")
      .run(review.review_id, `message-${review.review_id}`);
  }
});
afterAll(() => sqlite.close());

async function input(id: string) {
  const review = reviews.find((row) => row.candidate_id === id);
  if (!review) throw new Error("staging_review_fixture_missing");
  return {
    review,
    active,
    candidate: candidate(id),
    activeCandidate: candidate(ACTIVE),
    competition: await loadReviewCompetition(db, review, NOW),
    now: NOW,
  };
}


describe("real sealed staging publication payloads", () => {
  it("retains every captured payload byte and the sealed canonical hashes", async () => {
    expect(payloads.map((payload) => createHash("sha256").update(payload).digest("hex"))).toEqual([
      "6271311a91755d97fa45adc9a8a1296af634fd894d12b088057640a70521f8b0",
      "29b35682ba2de896a719db6b2b6725404d5921b4fd08e1201eba9d13a9564114",
      "bed9b75b6394d8b9032c19a6e8463bff2fb416087867b7cd53144abc82594e54",
    ]);
    expect(await Promise.all(candidates.map(publicationHash))).toEqual([
      "641b555bc1f6594fb6b096418b9a2ff8beecaba933ea6d9fd09e2cd7fe478913",
      "b90c87ec8fdc69d0b75ad969dd1cfe69c8fd1754e35825b0bf332c2bb25c3f74",
      "c9119417022031498329c5ad18dd13f37d8aec804c48b4aa0d519efbd867c0cc",
    ]);
  });

  it.each([FIRST, LAST])("renders %s against the captured active payload", async (id) => {
    const value = await input(id);
    expect(value.competition.counts).toEqual({ approve: 4, rollback: 0, off: 0 });
    expect(value.competition.todayCount).toBe(1); // Only the supplied 5814579f payload is today.
    const payload = publicationReviewPayload(value);
    expect(payload.content).toContain("스테이징 예보 승인 요청");
    expect(payload.content).toContain("**바뀌는 내용**");
    expect(payload.content).toContain("👉 **지금 할 일**");
    expect(payload.content).toContain("누르지 않으면 현재 예보를 유지");
    expect(payload.content).toContain("예보 유효 기한");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.content.length).toBeLessThanOrEqual(2000);
    expect(payload.components[0]?.components[0]?.label).toBe("승인 (스테이징)");
    expect(value.competition.newer?.candidateId ?? null).toBe(id === FIRST ? LAST : null);
  });

  it("shows the real candidate contents without inventing an active baseline", async () => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      active: { ...active, sequence: 0, candidate_id: null },
      activeCandidate: null,
      review: { ...value.review, expected_sequence: 0, previous_candidate_id: null },
      competition: { counts: { approve: 1, rollback: 0, off: 0 }, todayCount: 1, newer: null },
    });
    expect(content).toContain("첫 반영");
    expect(content).toContain("끄기 상태");
    expect(content).toContain("👉 **지금 할 일**");
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).not.toContain("구성 동일");
  });

  it.each([FIRST, LAST])(
    "retains captured bytes while classifying rolling-window omissions: %s",
    async (id) => {
      const before = candidate(ACTIVE).certifiedSnapshot;
      const after = candidate(id).certifiedSnapshot;
      if (!before || !after) throw new Error("staging_snapshot_fixture_missing");
      expect(before.soloRounds.find((row) => row.round === 41)?.endGameDate).toBe("2026-10-01");
      expect(after.soloRounds.find((row) => row.round === 41)?.endGameDate).toBeNull();
      expect(before.rules[0]?.effectiveFrom).toBe("2026-10-11T20:00:00.000Z");
      expect(after.rules[0]?.effectiveFrom).toBe(
        id === FIRST ? "2026-10-14T20:00:00.000Z" : "2026-10-13T20:00:00.000Z",
      );
      expect(after.rules.map(({ effectiveFrom: _, ...rule }) => rule)).toEqual(
        before.rules.map(({ effectiveFrom: _, ...rule }) => rule),
      );
      expect(after.laws).toEqual(before.laws);
      expect(candidate(id).grants).toEqual(candidate(ACTIVE).grants);
      expect(Date.parse(after.coverage.from) - Date.parse(before.coverage.from)).toBe(
        Date.parse(after.coverage.currentDay) - Date.parse(before.coverage.currentDay),
      );
      const content = publicationReviewContent(await input(id));
      expect(content).not.toContain("라운드 41 변경");
      expect(content).not.toContain("파견 변경");
      expect(content).toContain("내용 검토");
      expect(content).toContain("원본 자료 변경");
      expect(content).not.toContain("입력은 같고 승인 범위를 갱신");
      expect(content.match(/지급 상태·수령·출처/g)?.length ?? 0).toBeLessThanOrEqual(2);
    },
  );
});

describe("publication comparison window and wording boundaries", () => {
  it("does not hide a shop quantity change while the coverage window moves", async () => {
    const value = await input(FIRST);
    const original = snapshot(FIRST);
    const content = publicationReviewContent({
      ...value,
      candidate: {
        ...value.candidate,
        certifiedSnapshot: {
          ...original,
          rules: original.rules.map((rule) => ({
            ...rule,
            normalShop: rule.normalShop.map((ref) => ({ ...ref, count: 6 })),
          })),
        },
      },
    });
    expect(content).toContain("· 상점(주당) 변경: 상자 II 5개 → 상자 II 6개");
    expect(content).not.toContain("파견 변경");
    expect(content).not.toContain("표시상 시작 경계 이동");
  });

  it.each(["effectiveFrom", "effectiveUntil"] as const)(
    "reports a non-window %s change and names all overflow kinds",
    async (field) => {
      const value = await input(FIRST);
      const original = snapshot(FIRST);
      const content = publicationReviewContent({
        ...value,
        candidate: {
          ...value.candidate,
          certifiedSnapshot: {
            ...original,
            rules: original.rules.map((rule) => ({
              ...rule,
              [field]: field === "effectiveFrom" ? "2026-10-15T21:00:00Z" : "2026-12-31T20:00:00Z",
            })),
          },
        },
      });
      expect(content).toContain("· 파견(일당) 적용 기간 변경:");
      expect(content).toContain("· 상점(주당) 적용 기간 변경:");
      expect(content).toContain("콜라보 상점(주당)");
      expect(content).toContain("주간 키트");
      expect(content.match(/지급 상태·수령·출처/g)?.length ?? 0).toBeLessThanOrEqual(2);
      expect(content).not.toContain("표시상 시작 경계 이동");
      expect(content).toContain(
        field === "effectiveFrom"
          ? "10/12 05:00부터 → 10/16 06:00부터"
          : "10/12 05:00부터 → 10/15 05:00~2027/01/01 04:59",
      );
    },
  );

  it("flags a lost confirmed end inside the coverage window instead of treating it as history", async () => {
    const value = await input(FIRST);
    const original = snapshot(FIRST);
    const content = publicationReviewContent({
      ...value,
      activeCandidate: value.candidate,
      candidate: {
        ...value.candidate,
        schedule: {
          ...value.candidate.schedule,
          soloPeriods: value.candidate.schedule.soloPeriods.filter((period) => period.round !== 42),
        },
        certifiedSnapshot: {
          ...original,
          soloRounds: original.soloRounds.map((round) =>
            round.round === 42 ? { ...round, endGameDate: null } : round,
          ),
        },
      },
    });
    expect(content).toContain(
      "· 라운드 42 변경: 10/15 12:00~10/22 04:59 (확정) → 게임일 10/15 05:00 시작 · 종료일 정보 없음(확인 필요) (확정)",
    );
    expect(content).not.toContain("10/15 05:00부터");
  });

  it("preserves unknown reward identifiers verbatim instead of guessing Korean names", async () => {
    const value = await input(FIRST);
    const original = snapshot(FIRST);
    const content = publicationReviewContent({
      ...value,
      active: { ...active, candidate_id: null },
      activeCandidate: null,
      candidate: {
        ...value.candidate,
        certifiedSnapshot: {
          ...original,
          rules: original.rules.map((rule) => ({
            ...rule,
            weeklyFixed: [{ lawId: "unknown-weekly-law", count: 1 }],
          })),
          laws: original.laws.map((law, index) =>
            index === 0 ? { ...law, id: "unknown-reward-law" } : law,
          ),
        },
      },
    });
    expect(content).toContain("· 주간 키트: unknown-weekly-law 1");
    expect(content).toContain("보상 종류: unknown-reward-law");
  });
});

describe("publication period boundary formatting", () => {
  it("formats a removed round with its original sealed notice times", async () => {
    const value = await input(FIRST);
    const original = snapshot(FIRST);
    const content = publicationReviewContent({
      ...value,
      activeCandidate: value.candidate,
      candidate: {
        ...withoutNotice(value.candidate, 44),
        certifiedSnapshot: {
          ...original,
          soloRounds: original.soloRounds.filter((round) => round.round !== 44),
        },
      },
    });
    expect(content).toContain("· 라운드 44 제외: 기존 12/10 12:00~12/17 04:59");
    expect(content.length).toBeLessThanOrEqual(2000);
  });

  it("uses sealed notice times in the legacy no-snapshot branch", async () => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      active: { ...active, candidate_id: null },
      activeCandidate: null,
      candidate: {
        ...value.candidate,
        certifiedSnapshot: undefined,
      },
    });
    // The captured period ends at 04:59:59 KST, not a midnight or 05:00 instant.
    expect(value.candidate.schedule.soloPeriods[0]?.effectiveUntil).toBe(
      "2026-10-21T19:59:59.000Z",
    );
    expect(content).toContain("42 10/15 12:00~10/22 04:59 (확정)");
    expect(content).toContain("44 12/10 12:00~12/17 04:59 (추정)");
    expect(content.length).toBeLessThanOrEqual(2000);
  });
});

describe("publication notice precision and provenance", () => {
  it.each(["before", "after"] as const)(
    "does not invent a time change when only the %s side uses ledger dates",
    async (side) => {
      const value = await input(FIRST);
      const fallback = withoutNotice(value.candidate, 42);
      const content = publicationReviewContent({
        ...value,
        activeCandidate: side === "before" ? fallback : value.candidate,
        candidate: side === "after" ? fallback : value.candidate,
      });
      expect(content).not.toContain("라운드 42 변경");
      expect(content).toContain("솔로 레이드 일정은 지금과 같습니다.");
    },
  );

  it("labels a ledger-only range as a game-day range on an off-baseline listing", async () => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      active: { ...active, candidate_id: null },
      activeCandidate: null,
      candidate: withoutNotice(value.candidate, 42),
    });
    expect(content).toContain("42 게임일 10/15 05:00~10/22 04:59 (확정)");
    expect(content).toContain("43 11/12 12:00~11/19 04:59 (추정)");
  });

  it("detects a changed notice hour even though both ledger game dates are unchanged", async () => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      activeCandidate: value.candidate,
      candidate: {
        ...value.candidate,
        schedule: {
          ...value.candidate.schedule,
          soloPeriods: value.candidate.schedule.soloPeriods.map((period) =>
            period.round === 42 ? { ...period, effectiveFrom: "2026-10-15T04:00:00Z" } : period,
          ),
        },
      },
    });
    expect(content).toContain(
      "· 라운드 42 변경: 10/15 12:00~10/22 04:59 (확정) → 10/15 13:00~10/22 04:59 (확정)",
    );
  });

  it.each(["before", "after"] as const)(
    "keeps capped ledger dates when the %s side still has the longer notice",
    async (side) => {
      const value = await input(FIRST);
      // Schema-admitted collector shape: notice ends 10/23 04:59, while rewards
      // stop at the ledger's exclusive 10/22 boundary.
      const capped = cappedNotice();
      const fallback = withoutNotice(capped, 42);
      const ledger = capped.certifiedSnapshot?.soloRounds.find((round) => round.round === 42);
      expect(capped.schedule.soloPeriods.find((period) => period.round === 42)).toMatchObject({
        effectiveFrom: "2026-10-15T03:00:00.000Z",
        effectiveUntil: "2026-10-22T19:59:59.000Z",
      });
      expect(ledger).toMatchObject({
        startGameDate: "2026-10-15",
        endGameDate: "2026-10-22",
      });
      const content = publicationReviewContent({
        ...value,
        activeCandidate: side === "before" ? capped : fallback,
        candidate: side === "after" ? capped : fallback,
      });
      expect(content).not.toContain("라운드 42 변경");
      expect(content).toContain("솔로 레이드 일정은 지금과 같습니다.");
    },
  );

  it("compares equivalent timezone representations and notice-minute bounds equally", async () => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      activeCandidate: value.candidate,
      candidate: {
        ...value.candidate,
        schedule: {
          ...value.candidate.schedule,
          soloPeriods: value.candidate.schedule.soloPeriods.map((period) =>
            period.round === 42
              ? {
                  ...period,
                  effectiveFrom: "2026-10-15T12:00:00+09:00",
                  effectiveUntil: "2026-10-22T05:00:00+09:00",
                }
              : period,
          ),
        },
      },
    });
    expect(content).not.toContain("라운드 42 변경");
  });
});

describe("publication ranges crossing a KST year", () => {
  it.each([
    ["2027-01-06T19:59:59Z", "12/31 12:00~2027/01/07 04:59"],
    ["2026-12-31T20:00:00Z", "12/31 12:00~2027/01/01 04:59"],
  ])("includes the end's KST year for %s", async (end, expected) => {
    const value = await input(FIRST);
    const content = publicationReviewContent({
      ...value,
      active: { ...active, candidate_id: null },
      activeCandidate: null,
      candidate: {
        ...value.candidate,
        schedule: {
          ...value.candidate.schedule,
          soloPeriods: value.candidate.schedule.soloPeriods.map((period) =>
            period.round === 44
              ? { ...period, effectiveFrom: "2026-12-31T03:00:00Z", effectiveUntil: end }
              : period,
          ),
        },
      },
    });
    expect(content).toContain(`44 ${expected} (추정)`);
    expect(content.length).toBeLessThanOrEqual(2000);
  });
});

describe("delivered approval competition", () => {
  it("uses the lifecycle representative even when a newer candidate exists, excluding terminal messages", async () => {
    sqlite.prepare("UPDATE forecast_runtime_panels SET representative_review_id=?").run("fixture-5814579f");
    try {
      const value = await input(LAST);
      expect(value.competition.newer?.candidateId).toBe(FIRST);
      expect(value.competition.counts).toEqual({ approve: 4, rollback: 0, off: 0 });
      sqlite.prepare("INSERT INTO forecast_runtime_message_lifecycle VALUES('staging','approval',?,'closed',?)")
        .run("message-fixture-5814579f", "fixture-b5d86d53");
      const closed = await input(LAST);
      expect(closed.competition.counts.approve).toBe(3);
      expect(closed.competition.newer).toBeNull();
    } finally {
      sqlite.exec("DELETE FROM forecast_runtime_message_lifecycle");
      sqlite.prepare("UPDATE forecast_runtime_panels SET representative_review_id=?").run("fixture-b5d86d53");
    }
  });

  it("does not count an unbound replacement as effective or use its creation date", async () => {
    sqlite.prepare("UPDATE forecast_runtime_outbox SET state='pending' WHERE review_id=?").run("fixture-b5d86d53");
    sqlite.prepare("UPDATE forecast_runtime_panels SET representative_review_id=?").run("fixture-5814579f");
    try {
      const value = await input(LAST);
      expect(value.competition.counts.approve).toBe(3);
      expect(value.competition.newer?.candidateId).toBe(FIRST);
    } finally {
      sqlite.prepare("UPDATE forecast_runtime_outbox SET state='sent' WHERE review_id=?").run("fixture-b5d86d53");
      sqlite.prepare("UPDATE forecast_runtime_panels SET representative_review_id=?").run("fixture-b5d86d53");
    }
  });
});
