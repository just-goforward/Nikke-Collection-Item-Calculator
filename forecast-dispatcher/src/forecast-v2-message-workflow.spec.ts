import { describe, expect, it } from "vitest";
import { noticeLinkButtons, noticeLinkUrl } from "../../shared/forecastDiscordComponents.ts";
import { renderForecastV2Notification } from "../../shared/forecastV2Notifications.ts";
import { buttonsOf, context, description, request } from "../../shared/forecastV2TestFixtures.ts";
import { frozenMessages } from "../../shared/forecastV2FrozenMessages.ts";

const notice = "https://game.naver.com/lounge/nikke/board/detail/8207413";

it.each(frozenMessages)("renders the approved $name description and controls", ({ kind, payload, expected }) => {
  const message = renderForecastV2Notification(kind, payload, context);
  expect(description(message)).toBe(expected.description);
  expect(buttonsOf(message).map(({ label, custom_id }) => ({ label, custom_id }))).toEqual(expected.buttons ?? []);
});

describe("notice link safety and immutable legacy display", () => {
  it("normalizes before deduplicating, keeps whole URLs and at most three links", () => {
    const links = noticeLinkButtons([
      { url: notice.replace("/board/detail/", "/board/56/detail/"), label: "@everyone <공지>".repeat(20) },
      { url: notice, label: "duplicate" },
      ...[2, 3, 4].map((id) => ({ url: `${notice}?post=${id}`, label: `공지 ${id}` })),
    ]);
    expect(links).toHaveLength(3);
    expect(links[0]?.url).toBe(notice);
    expect(new Set(links.map((link) => link.url)).size).toBe(3);
    for (const link of links) {
      expect(link.label.length).toBeLessThanOrEqual(80);
      expect(link.label).not.toContain("@everyone");
      expect(link.custom_id).toBeUndefined();
    }
  });

  it.each([
    "http://game.naver.com/a", "https://game.naver.com:443/a", "https://game.naver.com:8443/a",
    "https://user@game.naver.com/a", "https://game.naver.com.evil/a", "https://game.naver.com\\@evil/a",
    " https://game.naver.com/a", "https://game.naver.com/a\nb", `${notice}?${"x".repeat(512)}`,
  ])("rejects an unsafe button URL without truncating it: %s", (url) => {
    expect(noticeLinkUrl(url)).toBeNull();
    expect(noticeLinkButtons([{ url, label: "공지" }])).toEqual([]);
  });

  it("accepts exactly 512 ASCII characters, but not 513", () => {
    const boundary = notice + "?" + "x".repeat(511 - notice.length);
    expect(boundary).toHaveLength(512);
    expect(noticeLinkUrl(boundary)).toBe(boundary);
    expect(noticeLinkUrl(boundary + "x")).toBeNull();
  });
});

describe("V2 decision action and source contracts", () => {
  it("keeps evidence, target, short identity and independent source access under budget", () => {
    const payload = {
      ...request, decisionRequestId: "d_0123456789abcdef01234567", title: "긴 공지 @everyone **특수** ".repeat(100),
      url: notice.replace("/board/detail/", "/board/56/detail/"),
      confirmed: ["읽은 수량: 상자 5개", ...Array.from({ length: 5 }, () => "긴 근거 ".repeat(30))],
      guessed: Array.from({ length: 6 }, () => "불확실한 구간 ".repeat(15)),
      blocked: "지급 날짜를 확정하지 못했습니다.", todo: "공지의 지급일을 대조한 후 날짜를 선택하세요.",
    };
    const result = renderForecastV2Notification("decision_request", payload, context);
    const text = description(result);
    expect(text).toContain("스테이징 달력 확정 요청");
    expect(text).toContain("**보상 지급일 확정**");
    expect(text).toContain(payload.blocked);
    expect(text).toContain(payload.todo);
    expect(text).toContain("⏰ 만료 11/01(일) 09:00 · 누르지 않으면");
    expect(text.length + (result.embeds[0]?.footer.text.length ?? 0)).toBeLessThanOrEqual(2000);
    expect(result.allowed_mentions).toEqual({ parse: [] });
    expect(result.components.at(-1)?.components).toMatchObject([{ style: 5, url: notice }]);
    expect(buttonsOf(result)).toHaveLength(1);
    expect(result.embeds[0]?.footer.text).toBe("ref:decision:one");
  });

  it("does not pretend a source link is an actionable decision", () => {
    expect(() => renderForecastV2Notification("decision_request", { ...request, options: [] }, context))
      .toThrow("v2_payload_invalid");
    const reminder = renderForecastV2Notification("decision_reminder", {
      decisionRequestId: "d_0123456789abcdef01234567", title: "독립 공지", url: notice,
    }, context);
    expect(buttonsOf(reminder)).toHaveLength(0);
    expect(reminder.components.at(-1)?.components).toMatchObject([{ label: "공지 원문 보기", style: 5, url: notice }]);
  });

  it("warns instead of silently dropping unavailable source access", () => {
    const result = renderForecastV2Notification("decision_request", { ...request, url: `${notice}?${"x".repeat(512)}` }, context);
    expect(description(result)).toContain("원문 링크 확인 필요");
    expect(result.components.flatMap((row) => row.components).filter((button) => button.style === 5)).toEqual([]);
    expect(buttonsOf(result)).toHaveLength(1);
  });

  it("preserves every one of 25 actions through bounded pagination and keeps the source row", () => {
    const options = Array.from({ length: 25 }, (_, index) => ({ id: `date_${index}`, label: `날짜 ${index}` }));
    const ids: string[] = [];
    for (const decisionPage of [0, 1]) {
      const result = renderForecastV2Notification("decision_request", { ...request, options }, { ...context, decisionPage });
      expect(result.components.length).toBeLessThanOrEqual(5);
      expect(result.components.every((row) => row.components.length <= 5)).toBe(true);
      expect(result.components.at(-1)?.components.every((button) => button.style === 5)).toBe(true);
      expect(description(result)).toContain(`선택지 ${decisionPage + 1}/2쪽`);
      const actions = buttonsOf(result);
      ids.push(...actions.filter((button) => !/:page_\d+$/.test(button.custom_id)).map((button) => button.custom_id));
      expect(actions.some((button) => button.custom_id.endsWith(`:page_${decisionPage === 0 ? 1 : 0}`))).toBe(true);
    }
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
    for (const option of options) expect(ids.some((id) => id.endsWith(`:${option.id}`))).toBe(true);
    expect(() => renderForecastV2Notification("decision_request", { ...request, options }, { ...context, decisionPage: 2 }))
      .toThrow("v2_decision_page_invalid");
  });

  it("does not describe an edit action hidden on the other action page", () => {
    const payload = { ...request, type: "maintenance", todo: "원문과 대조하세요. 다르면 [일정 수정]을 누르세요.", options: Array.from({ length: 24 }, (_, i) => ({ id: `window_${i}`, label: `일정 ${i}` })) };
    const first = renderForecastV2Notification("decision_request", payload, context);
    const second = renderForecastV2Notification("decision_request", payload, { ...context, decisionPage: 1 });
    expect(description(first)).not.toContain("[일정 수정]");
    expect(description(first)).toContain("👉 **지금 할 일** 원문과 대조하세요. [일정 0]\n");
    expect(buttonsOf(second).some((button) => button.custom_id.includes(":bedit:"))).toBe(true);
    expect(description(second)).toContain("[일정 수정]");
  });

  it("keeps calendar access on its existing admin URL rather than treating it as a notice", () => {
    const result = renderForecastV2Notification("calendar_changed", {
      snapshotId: "snapshot", revision: 7,
      adminUrl: "https://forecast-admin-staging.nikkecollection.com/?rev=7#gd-2026-11-16", changes: [],
    }, context);
    expect(description(result)).toContain("[달력에서 전체 보기](https://forecast-admin-staging.nikkecollection.com/?rev=7#gd-2026-11-16)");
    expect(result.components).toEqual([]);
  });

  it("links the two calendar changes omitted from an eight-change digest", () => {
    const url = "https://forecast-admin-staging.nikkecollection.com/?rev=7#gd-2026-11-16";
    const result = renderForecastV2Notification("calendar_changed", {
      snapshotId: "snapshot", revision: 7, adminUrl: url,
      changes: Array.from({ length: 8 }, (_, i) => ({ kind: "grant", change: "added", label: `보상 ${i + 1}`, after: "상자 1개" })),
    }, context);
    expect(description(result)).toContain("🗓 **스테이징 달력이 바뀌었습니다** · 변경 8건");
    expect(description(result)).toContain(`➕ 지급 · 보상 6: 상자 1개\n+2건 더 있음 → [달력에서 전체 보기](${url})`);
  });
});

it("keeps B report actions and the source link in separate rows", () => {
  const result = renderForecastV2Notification("b_report", {
    feedId: 8207413, title: "솔로 레이드 일시 중단", url: notice, postedAt: "2026-11-16T00:00:00Z",
    decisionRequestId: "d_0123456789abcdef01234567", extracted: {
      segments: [{ kind: "suspend", startAt: "2026-11-16T01:00:00Z" }], kits: [],
    }, decision: { complete: false, startAt: "2026-11-16T01:00:00Z" },
  }, context);
  expect(description(result)).toContain("**확인한 것**");
  expect(description(result)).toContain("재개");
  expect(buttonsOf(result).map((button) => button.label)).toEqual(["일정 수정", "관련 없음"]);
  expect(result.components.at(-1)?.components).toMatchObject([{ style: 5, url: notice }]);
});
