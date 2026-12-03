const post = "🔎 [@​everyone \\*\\*공지\\*\\*](https://game.naver.com/lounge/nikke/board/detail/1)";
const noLink = "원문 링크 확인 필요";
const check = "공지 원문을 확인해 주세요.";
const undecided = "자동 판단을 마치지 못했습니다.";
const overlap = "기존 콜라보 일정과 기간이 겹쳐 새 일정인지 같은 일정인지 확정하지 못했습니다.";
const guess = "🤔 **추정** 10/23(금) 11:00 ~ 10/23(금) 16:00";
const quarter = "🤔 **추정** 10/23(금) 11:00 ~ 11/27(금) 16:00";
const expiry = "⏰ 만료 11/01(일) 09:00 · 누르지 않으면 달력은 바뀌지 않습니다.";
const reminderAction = "원래 확정 요청에서 공지에 맞는 버튼을 누르세요.";
const dateAction = "공지와 일치하는 지급일을 누르세요. [오늘]";
const soloAction = "[일정 수정]에 공지의 시작·종료를 입력하세요. 무관한 공지면 [관련 없음]을 누르세요.";
const collabAction = "맞는 일정이 없으면 [일정 수정]에 시작·종료를 입력하세요.";
const maintenanceAction = "공지의 시작·종료를 [일정 수정]에 입력하세요.";
const dateReason = "지급일 후보가 여러 개라 지급일 하나를 확정하지 못했습니다.";
const requestText = (goal: string, reason: string, action: string, facts = "", source = post, warning = "") =>
  `**스테이징 달력 확정 요청**${warning}\n\n${source}\n**${goal}**${reason ? ` · ${reason}` : ""}\n${facts ? `${facts}\n` : ""}👉 **지금 할 일** ${action}\n${expiry}`;
const reminderText = (goal: string, reason = check, facts = "") =>
  `**스테이징 달력 확정 대기 알림**${facts ? `\n\n${post}` : `\n${noLink}\n\n🔎 결정 대기 알림`}\n**${goal}** · ${reason}\n${facts ? `${facts}\n` : ""}👉 **지금 할 일** ${reminderAction}${facts ? `\n${expiry}` : ""}`;
const reportText = (action: string, facts = "") =>
  `**스테이징 일정 변경 검토**\n\n🔎 [중단](https://game.naver.com/lounge/nikke/board/detail/1) · 게시 11/01(일) 09:00\n**일정 변경 확인** · 중단·재개 공지는 일정을 자동으로 바꾸지 않습니다.\n${facts ? `${facts}\n` : ""}👉 **지금 할 일** ${action}`;
const reportEdit = "공지의 변경 구간을 확인해 [일정 수정]으로 시작·종료를 직접 입력해 주세요. 근거가 무관하면 [관련 없음].";

export type FrozenMessage = {
  name: string;
  kind: "decision_request" | "decision_reminder" | "b_report" | "calendar_changed";
  payload: unknown;
  expected: {
    description: string;
    buttons?: { label: string; custom_id: string }[];
  };
};

export const frozenMessages: FrozenMessage[] = [
  {
    name: "request:grant_date:bare",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("보상 지급일 확정", check, dateAction),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:grant_date:guess",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        requestText("보상 지급일 확정", dateReason, dateAction, guess),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "reminder:grant_date:bare",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "grant_date" },
    expected: {
      description:
        reminderText("보상 지급일 확정"),
    },
  },
  {
    name: "reminder:grant_date:guess",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        reminderText("보상 지급일 확정", undecided, guess),
    },
  },
  {
    name: "reminder:grant_date:quarter",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-11-27T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
      reason: "collaboration_overlap",
    },
    expected: {
      description:
        reminderText("보상 지급일 확정", overlap, quarter),
    },
  },
  {
    name: "request:grant_quantity:bare",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_quantity",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("지급 수량 확인", check, "[오늘]"),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:grant_quantity:guess",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_quantity",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        requestText("지급 수량 확인", "같은 날 지급 수량이 이미 달력에 있는 값과 달라 별도 지급인지 정정인지 확인이 필요합니다.", "[오늘]", guess),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "reminder:grant_quantity:bare",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "grant_quantity" },
    expected: {
      description:
        reminderText("지급 수량 확인"),
    },
  },
  {
    name: "reminder:grant_quantity:guess",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "grant_quantity",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        reminderText("지급 수량 확인", undecided, guess),
    },
  },
  {
    name: "reminder:grant_quantity:quarter",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "grant_quantity",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-11-27T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
      reason: "collaboration_overlap",
    },
    expected: {
      description:
        reminderText("지급 수량 확인", overlap, quarter),
    },
  },
  {
    name: "request:solo_review:bare",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "solo_review",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("솔로 레이드 일정 확정", check, soloAction),
      buttons: [
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "request:solo_review:guess",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "solo_review",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        requestText("솔로 레이드 일정 확정", "솔로 레이드 진행 기간(시작·종료)을 확정하지 못했습니다.", soloAction, guess),
      buttons: [
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "reminder:solo_review:bare",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "solo_review" },
    expected: {
      description:
        reminderText("솔로 레이드 일정 확정"),
    },
  },
  {
    name: "reminder:solo_review:guess",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "solo_review",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        reminderText("솔로 레이드 일정 확정", undecided, guess),
    },
  },
  {
    name: "reminder:solo_review:quarter",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "solo_review",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-11-27T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
      reason: "collaboration_overlap",
    },
    expected: {
      description:
        reminderText("솔로 레이드 일정 확정", overlap, quarter),
    },
  },
  {
    name: "request:collaboration:bare",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "collaboration",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("콜라보 일정 확정", check, collabAction),
      buttons: [{ label: "일정 수정", custom_id: "fv2:s:bedit:one:7" }],
    },
  },
  {
    name: "request:collaboration:guess",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "collaboration",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        requestText("콜라보 일정 확정", "콜라보 시작 시각('점검 완료 후' 등)을 확정하지 못했습니다.", collabAction, guess),
      buttons: [{ label: "일정 수정", custom_id: "fv2:s:bedit:one:7" }],
    },
  },
  {
    name: "reminder:collaboration:bare",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "collaboration" },
    expected: {
      description:
        reminderText("콜라보 일정 확정"),
    },
  },
  {
    name: "reminder:collaboration:guess",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "collaboration",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        reminderText("콜라보 일정 확정", undecided, guess),
    },
  },
  {
    name: "reminder:collaboration:quarter",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "collaboration",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-11-27T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
      reason: "collaboration_overlap",
    },
    expected: {
      description:
        reminderText("콜라보 일정 확정", overlap, quarter),
    },
  },
  {
    name: "request:maintenance:bare",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "maintenance",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("점검 일정 확정", check, maintenanceAction),
      buttons: [{ label: "일정 수정", custom_id: "fv2:s:bedit:one:7" }],
    },
  },
  {
    name: "request:maintenance:guess",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "maintenance",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [],
      expiresAt: "2026-11-01T00:00:00Z",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        requestText("점검 일정 확정", "점검 공지에서 점검 일시(시작·종료)를 읽지 못했습니다.", maintenanceAction, guess),
      buttons: [{ label: "일정 수정", custom_id: "fv2:s:bedit:one:7" }],
    },
  },
  {
    name: "reminder:maintenance:bare",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "maintenance" },
    expected: {
      description:
        reminderText("점검 일정 확정"),
    },
  },
  {
    name: "reminder:maintenance:guess",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "maintenance",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        reminderText("점검 일정 확정", undecided, guess),
    },
  },
  {
    name: "reminder:maintenance:quarter",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "maintenance",
      guess: { startAt: "2026-10-23T02:00:00Z", endAt: "2026-11-27T07:00:00Z" },
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      expiresAt: "2026-11-01T00:00:00Z",
      reason: "collaboration_overlap",
    },
    expected: {
      description:
        reminderText("점검 일정 확정", overlap, quarter),
    },
  },
  {
    name: "request:longTitle",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title:
        "가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가가",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("보상 지급일 확정", check, dateAction, "", `🔎 [${"가".repeat(200)}](https://game.naver.com/lounge/nikke/board/detail/1)`),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:longUrl",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1?pad=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("보상 지급일 확정", check, dateAction, "", "🔎 @​everyone \\*\\*공지\\*\\*", `\n${noLink}`),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:manyItems",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
      confirmed: ["확인 0", "확인 1", "확인 2", "확인 3", "확인 4", "확인 5"],
      guessed: ["후보 0", "후보 1", "후보 2", "후보 3", "후보 4", "후보 5"],
    },
    expected: {
      description:
        requestText("보상 지급일 확정", dateReason, dateAction, "✅ **확인한 것** 확인 0 · 확인 1 · 확인 2 · 확인 3 · 확인 4 · 확인 5\n🤔 **추정** 후보 0 · 후보 1 · 후보 2 · 후보 3 · 후보 4 · 후보 5"),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:blockedBrackets",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
      blocked: "[없는 버튼]과 [일정 수정] 안내",
    },
    expected: {
      description:
        requestText("보상 지급일 확정", "", dateAction),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "request:legacy",
    kind: "decision_request",
    payload: {
      decisionRequestId: "one",
      type: "grant_date",
      feedIds: [1],
      title: "@everyone **공지**",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      options: [{ id: "a", label: "오늘" }],
      expiresAt: "2026-11-01T00:00:00Z",
    },
    expected: {
      description:
        requestText("보상 지급일 확정", check, dateAction),
      buttons: [{ label: "오늘", custom_id: "fv2:s:opt:one:7:a" }],
    },
  },
  {
    name: "reminder:minimal",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one" },
    expected: {
      description:
        reminderText("결정 대기 중인 요청 확인"),
    },
  },
  {
    name: "reminder:noType",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one" },
    expected: {
      description:
        reminderText("결정 대기 중인 요청 확인"),
    },
  },
  {
    name: "reminder:legacy",
    kind: "decision_reminder",
    payload: { decisionRequestId: "one", type: "collaboration" },
    expected: {
      description:
        reminderText("콜라보 일정 확정"),
    },
  },
  {
    name: "reminder:longUrl",
    kind: "decision_reminder",
    payload: {
      decisionRequestId: "one",
      type: "collaboration",
      url: "https://game.naver.com/lounge/nikke/board/detail/1?pad=yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy",
    },
    expected: {
      description:
        reminderText("콜라보 일정 확정"),
    },
  },
  {
    name: "b:none",
    kind: "b_report",
    payload: {
      feedId: 1,
      title: "중단",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      postedAt: "2026-11-01T00:00:00Z",
      decisionRequestId: "one",
      extracted: { segments: [], kits: [] },
    },
    expected: {
      description:
        reportText(reportEdit),
      buttons: [
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "b:complete",
    kind: "b_report",
    payload: {
      feedId: 1,
      title: "중단",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      postedAt: "2026-11-01T00:00:00Z",
      decisionRequestId: "one",
      extracted: { segments: [{ kind: "suspend" }], kits: [] },
      decision: { complete: true, startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        reportText("추출한 일정이 맞으면 [이 일정으로 확정], 다르면 [일정 수정]으로 직접 입력, 근거가 무관하면 [관련 없음].", `✅ **확인한 것** 중단: 시각 미확정\n${guess}`),
      buttons: [
        { label: "이 일정으로 확정", custom_id: "fv2:s:bok:one:7" },
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "b:incomplete",
    kind: "b_report",
    payload: {
      feedId: 1,
      title: "중단",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      postedAt: "2026-11-01T00:00:00Z",
      decisionRequestId: "one",
      extracted: { segments: [{ kind: "suspend" }], kits: [] },
      decision: { complete: false, startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        reportText(reportEdit, "✅ **확인한 것** 중단: 시각 미확정"),
      buttons: [
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "b:dozens",
    kind: "b_report",
    payload: {
      feedId: 1,
      title: "중단",
      url: "https://game.naver.com/lounge/nikke/board/detail/1",
      postedAt: "2026-11-01T00:00:00Z",
      decisionRequestId: "one",
      extracted: {
        segments: [
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
          { kind: "suspend" },
        ],
        kits: [],
      },
      decision: { complete: false, startAt: "2026-10-23T02:00:00Z", endAt: "2026-10-23T07:00:00Z" },
    },
    expected: {
      description:
        reportText(reportEdit, `✅ **확인한 것** ${"중단: 시각 미확정 · ".repeat(6)}+64건`),
      buttons: [
        { label: "일정 수정", custom_id: "fv2:s:bedit:one:7" },
        { label: "관련 없음", custom_id: "fv2:s:bno:one:7" },
      ],
    },
  },
  {
    name: "cal:none",
    kind: "calendar_changed",
    payload: {
      snapshotId: "s1",
      revision: 2,
      adminUrl: "https://forecast-admin-staging.nikkecollection.com/?rev=8#gd-2026-10-18",
      changes: [],
    },
    expected: {
      description:
        "🗓 **스테이징 달력이 바뀌었습니다** · 변경 0건\n[달력에서 전체 보기](https://forecast-admin-staging.nikkecollection.com/?rev=2#gd-2026-10-18)",
    },
  },
  {
    name: "cal:changes",
    kind: "calendar_changed",
    payload: {
      snapshotId: "s1",
      revision: 9,
      adminUrl: "https://forecast-admin-staging.nikkecollection.com/?rev=8#gd-2026-10-18",
      changes: [
        { kind: "solo", label: "솔로 1", change: "added", after: "2026-10-18" },
        {
          kind: "collaboration",
          label: "콜라보",
          change: "changed",
          before: '{"startAt":"2026-10-23T02:00:00Z","endAt":"2026-10-23T07:00:00Z"}',
          after: '{"startAt":"2026-10-23T02:00:00Z","endAt":"2026-10-23T07:00:00Z"}',
        },
        {
          kind: "grant",
          label: "2026-10-18",
          change: "added",
          after: '{"gameDay":"2026-10-18","ii":3,"box":4}',
        },
        { kind: "maintenance", label: "점검", change: "removed", before: "plain label" },
      ],
    },
    expected: {
      description:
        "🗓 **스테이징 달력이 바뀌었습니다** · 변경 4건\n➕ 솔로 · 솔로 1: 10/18(일)\n✏️ 콜라보 · 콜라보: 10/23(금) 11:00~16:00 → 10/23(금) 11:00~16:00\n➕ 지급 · 10/18(일): 10/18(일) 관리 키트 II 3 · 상자 4\n🗑 점검 · 점검: plain label\n[달력에서 전체 보기](https://forecast-admin-staging.nikkecollection.com/?rev=9#gd-2026-10-18)",
    },
  },
  {
    name: "cal:longLabel",
    kind: "calendar_changed",
    payload: {
      snapshotId: "s1",
      revision: 2,
      adminUrl: "https://forecast-admin-staging.nikkecollection.com/?rev=8#gd-2026-10-18",
      changes: [
        {
          kind: "grant",
          label:
            "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
          change: "changed",
          before: "1",
          after: "2",
        },
      ],
    },
    expected: {
      description:
        `🗓 **스테이징 달력이 바뀌었습니다** · 변경 1건\n✏️ 지급 · ${"x".repeat(159)}…: 1 → 2\n[달력에서 전체 보기](https://forecast-admin-staging.nikkecollection.com/?rev=2#gd-2026-10-18)`,
    },
  },
];
