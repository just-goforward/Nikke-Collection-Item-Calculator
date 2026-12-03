import { afterEach, expect, it, vi } from "vitest";
import { closeMessage, isMessageTerminal, registerMessage } from "../../shared/forecast-publication/presentation.ts";
import { sha256Hex } from "./crypto.ts";
import type { DispatcherEnv } from "./types.ts";
import { drainV2Outbox } from "./v2-outbox.ts";

vi.mock("../../shared/forecast-publication/presentation.ts", () => ({
  registerMessage: vi.fn(async () => {}),
  isMessageTerminal: vi.fn(async () => false),
  closeMessage: vi.fn(async () => {}),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function fixture(attempts = 0, commitFailure = false, calendarChanged = false) {
  const payload = JSON.stringify(calendarChanged ? {
    snapshotId: "snapshot", revision: 3,
    adminUrl: "https://forecast-admin-staging.nikkecollection.com/?rev=3#gd-2026-10-18",
    changes: [],
  } : { decisionRequestId: "one" });
  const row = {
    outbox_id: "one",
    decision_id: calendarChanged ? null : "one",
    channel_id: null as string | null,
    message_id: null as string | null,
    state: "pending",
    error_code: null as string | null,
    next_attempt_at: 0,
    kind: calendarChanged ? "calendar_changed" : "decision_reminder",
    payload_json: payload,
    payload_hash: await sha256Hex(payload),
    idempotency_key: "key",
    channel_role: "approval",
    attempts,
    expected_calendar_revision: 3,
  };
  let done = false;
  const decision = {
    status: "pending",
    expires_at: "2099-01-01T00:00:00Z",
    environment: "staging",
    expected_calendar_revision: 3,
    current_revision: 3,
    current_source: 1,
    current_options: 1,
  };
  const control = {
    row,
    decision,
    decisionReads: 0,
    failBeforeSend: false,
    beforeDecisionRead: (_read: number) => {},
  };
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      return {
        bind(...values: unknown[]) {
          args = values;
          return this;
        },
        async all() {
          return { results: done ? [] : [{ ...row }] };
        },
        async first() {
          if (sql.includes("SELECT q.status")) {
            control.beforeDecisionRead(++control.decisionReads);
            return { ...decision };
          }
          return null;
        },
        async run() {
          if (sql.includes("SET channel_id=?") && control.failBeforeSend) {
            control.failBeforeSend = false;
            throw new Error("channel binding failed before POST");
          }
          if (sql.includes("SET attempts=attempts+1")) row.attempts++;
          if (sql.includes("SET state=?,next_attempt_at=?")) {
            row.state = String(args[0]);
            row.next_attempt_at = Number(args[1]);
            row.error_code = args[2] as string | null;
            if (sql.includes("attempts=attempts+?")) row.attempts += Number(args[3]);
            if (sql.includes("attempts=attempts-?")) row.attempts -= Number(args[3]);
            if (row.state === "dead") done = true;
          }
          if (sql.includes("state='sent'")) {
            if (commitFailure) {
              commitFailure = false;
              throw new Error("commit failed");
            }
            done = true;
            row.state = "sent";
            row.message_id = String(args[0]);
            row.channel_id = String(args[1]);
          }
          return { meta: { changes: 1 } };
        },
      };
    },
  };
  const env = {
    FORECAST_V2_NOTIFICATIONS_ENABLED: "true",
    FORECAST_DB: db,
    ENVIRONMENT: "staging",
    PUBLICATION_MODE: "enabled",
    DISCORD_APPROVAL_CHANNEL_ID: "123456789",
    DISCORD_ACTIVITY_CHANNEL_ID: "987654321",
    DISCORD_BOT_TOKEN: "fake",
  } as DispatcherEnv;
  return Object.assign(env, { control });
}
it("routes calendar changes to activity despite a persisted approval role", async () => {
  const fetcher = vi.fn(async () => Response.json({ id: "123456789" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture(0, false, true))).toBe(1);
  expect(fetcher).toHaveBeenCalledWith(
    "https://discord.com/api/v10/channels/987654321/messages",
    expect.any(Object),
  );
});
it("reconciles an old-channel send instead of posting to the new channel", async () => {
  const fetcher = vi.fn(async (_url: string) =>
    Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture(1, false, true))).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("/123456789/messages?limit=50");
});
it("never resends a cross-channel ambiguous attempt outside the history window", async () => {
  const fetcher = vi.fn(async () => Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture(1, false, true))).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("immediately retries an ambiguous send with the identical nonce", async () => {
  const fetcher = vi
    .fn()
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce(Response.json({ id: "123456789" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture())).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0]![1].body).toBe(fetcher.mock.calls[1]![1].body);
});
it.each([true, false])("reconciles later retries, marker found=%s", async (found) => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json(found ? [{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }] : []),
    )
    .mockResolvedValueOnce(Response.json({ id: "123456789" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture(1))).toBe(1);
  expect(fetcher.mock.calls[0]![0]).toContain("?limit=50");
  expect(fetcher).toHaveBeenCalledTimes(found ? 1 : 2);
});
it("reconciles a successful send whose database commit failed without resending", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: "123456789" }))
    .mockResolvedValueOnce(
      Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]),
    );
  vi.stubGlobal("fetch", fetcher);
  const env = await fixture(0, true);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1]![0]).toContain("?limit=50");
});
it("sends a legacy reminder payload with the actionable fallback layout", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ id: "123456789" }),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture())).toBe(1);
  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as {
    embeds: { description: string; footer: { text: string } }[];
  };
  const description = body.embeds[0]?.description ?? "";
  expect(description).toContain("달력 확정 대기 알림");
  expect(description).toContain("👉 **지금 할 일** 원래 확정 요청");
  expect(description).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  expect(body.embeds[0]?.footer.text).toBe("ref:key");
});
it.each([429, 403, 503])("handles HTTP %s without unbounded sends", async (status) => {
  const fetcher = vi.fn(async () => Response.json({ retry_after: 90 }, { status }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(await fixture())).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
});

it.each(["decision_request", "decision_reminder", "b_report"])(
  "suppresses new staging/off %s without consuming attempts or faking sent",
  async (kind) => {
    const env = await fixture();
    env.PUBLICATION_MODE = "off";
    env.control.row.kind = kind;
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect(await drainV2Outbox(env)).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    expect(env.control.decisionReads).toBe(1);
    expect(env.control.row).toMatchObject({ state: "pending", attempts: 0, message_id: null });
    expect(env.control.row.next_attempt_at).toBeGreaterThan(Date.now());
    expect(registerMessage).not.toHaveBeenCalled();
  },
);

it.each([
  [{ status: "resolved" }, "v2_decision_resolved"],
  [{ status: "stale" }, "v2_decision_stale"],
  [{ expires_at: "2000-01-01T00:00:00Z" }, "v2_decision_expired"],
  [{ current_revision: 4 }, "v2_decision_stale"],
  [{ current_options: 0 }, "v2_decision_stale"],
  [{ current_source: 0 }, "source_changed"],
] as const)("retires obsolete backlog before staging suppression: %j", async (patch, code) => {
  const env = await fixture();
  env.PUBLICATION_MODE = "off";
  Object.assign(env.control.decision, patch);
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(env.control.row).toMatchObject({ state: "dead", error_code: code, attempts: 0 });
  env.PUBLICATION_MODE = "enabled";
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps calendar delivery enabled while staging publication is off", async () => {
  const env = await fixture(0, false, true);
  env.PUBLICATION_MODE = "off";
  const fetcher = vi.fn(async (_url: string) => Response.json({ id: "123456789" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(env.control.decisionReads).toBe(0);
  expect(fetcher.mock.calls[0]?.[0]).toBe("https://discord.com/api/v10/channels/987654321/messages");
});

it("does not apply the staging suppression policy to production", async () => {
  const env = await fixture();
  env.ENVIRONMENT = "production";
  env.control.decision.environment = "production";
  env.PUBLICATION_MODE = "off";
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "123456789" })));
  expect(await drainV2Outbox(env)).toBe(1);
});

it("rechecks revision after render and before sending", async () => {
  const env = await fixture();
  env.control.beforeDecisionRead = (read) => {
    if (read === 2) env.control.decision.current_revision++;
  };
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(env.control.row).toMatchObject({ state: "dead", attempts: 0 });
});

it("never immediately retries a POST after the decision expires", async () => {
  const env = await fixture();
  const fetcher = vi.fn(async () => {
    env.control.decision.expires_at = "2000-01-01T00:00:00Z";
    throw new Error("lost response");
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  // The first POST may exist: retain reconciliation instead of declaring it unsent.
  expect(env.control.row).toMatchObject({ state: "pending", attempts: 1, message_id: null });
});

it("registers and closes an off-mode recovered delivery without another POST or attempt", async () => {
  const env = await fixture(1);
  env.PUBLICATION_MODE = "off";
  const fetcher = vi.fn(async (_url: string) =>
    Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("?limit=50");
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 1 });
  expect(registerMessage).toHaveBeenCalledWith(env.FORECAST_DB,
    { environment: "staging", channelId: "123456789", messageId: "123456789", kind: "v2" },
    expect.any(Number));
  expect(closeMessage).toHaveBeenCalledWith(env.FORECAST_DB,
    { environment: "staging", channelId: "123456789", messageId: "123456789" },
    "publication_off", expect.any(Number));
});

it("counts an actual failed off-mode reconciliation, never an attempted POST", async () => {
  const env = await fixture(1);
  env.PUBLICATION_MODE = "off";
  const fetcher = vi.fn(async (_url: string) => Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("?limit=50");
  expect(env.control.row).toMatchObject({ state: "pending", attempts: 2, message_id: null });
  expect(registerMessage).not.toHaveBeenCalled();
});

it("does not reopen a terminal message found by reconciliation", async () => {
  const env = await fixture(1);
  vi.mocked(isMessageTerminal).mockResolvedValueOnce(true);
  const fetcher = vi.fn(async () =>
    Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(closeMessage).not.toHaveBeenCalled();
  expect(env.control.row.attempts).toBe(1);
});

it("releases a reserved attempt when the source changes immediately before POST", async () => {
  const env = await fixture();
  env.control.beforeDecisionRead = (read) => {
    if (read === 3) env.control.decision.current_source = 0;
  };
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(env.control.row).toMatchObject({ state: "dead", attempts: 0, error_code: "source_changed" });
});

it("registers a delivered message as closing when its decision resolves during POST", async () => {
  const env = await fixture();
  vi.stubGlobal("fetch", vi.fn(async () => {
    env.control.decision.status = "resolved";
    return Response.json({ id: "123456789" });
  }));
  expect(await drainV2Outbox(env)).toBe(1);
  expect(closeMessage).toHaveBeenCalledWith(env.FORECAST_DB,
    { environment: "staging", channelId: "123456789", messageId: "123456789" },
    "decision_resolved", expect.any(Number));
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 1 });
});

it.each([
  [{ status: "resolved" }, "decision_resolved"],
  [{ expires_at: "2000-01-01T00:00:00Z" }, "decision_expired"],
  [{ current_source: 0 }, "decision_stale"],
  [{ current_options: 0 }, "decision_stale"],
] as const)("recovers but never re-sends an obsolete attempted decision: %j", async (patch, reason) => {
  const env = await fixture(1);
  Object.assign(env.control.decision, patch);
  const fetcher = vi.fn(async (_url: string) =>
    Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("?limit=50");
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 1 });
  expect(closeMessage).toHaveBeenCalledWith(env.FORECAST_DB,
    { environment: "staging", channelId: "123456789", messageId: "123456789" },
    reason, expect.any(Number));
});

it("does not resurrect a known terminal address when bounded history no longer contains it", async () => {
  const env = await fixture(1);
  env.control.row.channel_id = "123456789";
  env.control.row.message_id = "123456789";
  vi.mocked(isMessageTerminal).mockResolvedValueOnce(true);
  const fetcher = vi.fn(async (_url: string) => Response.json([]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("?limit=50");
  expect(env.control.row.state).toBe("pending");
  expect(registerMessage).not.toHaveBeenCalled();
});

it("preserves a 429-rejected request across repeated off visits and sends after re-enabling", async () => {
  const env = await fixture();
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ id: "123456789" }))
    .mockResolvedValueOnce(Response.json({ retry_after: 90 }, { status: 429 }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(env.control.row).toMatchObject({
    state: "pending", attempts: 1, error_code: "v2_delivery_not_sent", message_id: null,
  });
  env.PUBLICATION_MODE = "off";
  // More visits than the recovery cap cannot turn suppression into exhaustion.
  for (let i = 0; i < 12; i++) expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(env.control.row).toMatchObject({
    state: "pending", attempts: 1, error_code: "v2_delivery_not_sent", message_id: null,
  });
  env.PUBLICATION_MODE = "enabled";
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls.every(([url, init]) => !url.includes("?limit=") && init.method === "POST")).toBe(true);
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 2 });
});

it("preserves definitely unsent pre-POST failures while off without history lookups", async () => {
  const env = await fixture();
  env.control.failBeforeSend = true;
  const fetcher = vi.fn(async (_url: string) => Response.json({ id: "123456789" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(env.control.row).toMatchObject({
    state: "pending", attempts: 1, error_code: "v2_delivery_not_sent",
  });
  env.PUBLICATION_MODE = "off";
  for (let i = 0; i < 12; i++) expect(await drainV2Outbox(env)).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
  expect(env.control.row).toMatchObject({ state: "pending", attempts: 1 });
  env.PUBLICATION_MODE = "enabled";
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).not.toContain("?limit=");
});

it("keeps an ambiguous POST uncertain even when its immediate retry returns 429", async () => {
  const env = await fixture();
  const fetcher = vi.fn()
    .mockRejectedValueOnce(new Error("lost response"))
    .mockResolvedValueOnce(Response.json({ retry_after: 90 }, { status: 429 }))
    .mockResolvedValueOnce(Response.json([
      { id: "123456789", embeds: [{ footer: { text: "ref:key" } }] },
    ]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(0);
  expect(env.control.row.state).toBe("pending");
  expect(env.control.row.error_code).not.toBe("v2_delivery_not_sent");
  env.PUBLICATION_MODE = "off";
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[2]?.[0]).toContain("?limit=50");
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 1 });
  expect(closeMessage).toHaveBeenCalledWith(env.FORECAST_DB,
    { environment: "staging", channelId: "123456789", messageId: "123456789" },
    "publication_off", expect.any(Number));
});

it("does not trust an old nondelivery marker after an interrupted sending attempt", async () => {
  const env = await fixture(2);
  env.PUBLICATION_MODE = "off";
  env.control.row.state = "sending";
  env.control.row.error_code = "v2_delivery_not_sent";
  const fetcher = vi.fn(async (_url: string) =>
    Response.json([{ id: "123456789", embeds: [{ footer: { text: "ref:key" } }] }]));
  vi.stubGlobal("fetch", fetcher);
  expect(await drainV2Outbox(env)).toBe(1);
  expect(fetcher.mock.calls[0]?.[0]).toContain("?limit=50");
  expect(env.control.row).toMatchObject({ state: "sent", attempts: 2 });
});
