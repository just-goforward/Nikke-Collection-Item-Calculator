import {
  applyD1Migrations,
  createExecutionContext,
  reset,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedNormalUsageGuard } from "../../forecast-collector/src/test-usage-guard.ts";
import type { InteractionRouterEnv } from "../../forecast-interactions/src/types.ts";
import { handleV2Interaction } from "../../forecast-interactions/src/v2-interactions.ts";
import historicalCore from "../../scripts/fixtures/forecast-preservation-historical-core.sql?raw";
import {
  acquireEnvironmentLease,
  cleanupMessages,
  isMessageTerminal,
  PRESENTATION_LEASE_MS,
  registerMessage,
  releaseEnvironmentLease,
} from "../../shared/forecast-publication/presentation.ts";
import {
  renderForecastV2Notification,
  type ForecastV2Payloads,
} from "../../shared/forecastV2Notifications.ts";
import { executeTestSql } from "../../shared/testD1Sql.ts";
import { sha256Hex } from "./crypto.ts";
import type { DispatcherEnv } from "./types.ts";
import { drainV2Outbox } from "./v2-outbox.ts";

const migrations = new Map<number, string>(
  Object.entries(import.meta.glob<string>("../../forecast-collector/migrations/*.sql", {
    query: "?raw", import: "default", eager: true,
  })).map(([name, sql]) => [Number(name.split("/").pop()!.slice(0, 4)), sql]),
);
const dispatcherEnv = env as DispatcherEnv;
const db = dispatcherEnv.FORECAST_DB;
const channelId = dispatcherEnv.DISCORD_APPROVAL_CHANNEL_ID;
const now = Date.parse("2026-11-16T00:00:00Z");
const expiresAt = "2099-01-01T00:00:00Z";
type Environment = "staging" | "production";
type Button = { custom_id?: string; style?: number; url?: string };
type DiscordMessage = {
  content?: string;
  embeds?: { description?: string; footer?: { text: string } }[];
  components: { type: number; components: Button[] }[];
  allowed_mentions: { parse: string[] };
};
type Patch = { url: string; messageId: string; body: DiscordMessage };
type WebhookGate = {
  started: Promise<Patch>;
  enter: (patch: Patch) => void;
  released: Promise<void>;
  release: () => void;
};
type RequestFixture = {
  decisionId: string;
  messageId: string;
  environment: Environment;
  feedId: number;
  eventId: string;
  idempotencyKey: string;
  notification: ForecastV2Payloads["decision_request"];
};
let routerEnv: InteractionRouterEnv;
let serial: number;
let remote: Map<string, DiscordMessage>;
let patches: Patch[];
let deliveries: Patch[];
let unexpected: string[];
let background: Promise<void>[];
let releases: (() => void)[];
let nextWebhookGate: WebhookGate | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function holdNextWebhook() {
  const started = deferred<Patch>();
  const released = deferred<void>();
  const gate: WebhookGate = {
    started: started.promise, enter: started.resolve,
    released: released.promise, release: () => released.resolve(),
  };
  nextWebhookGate = gate;
  releases.push(gate.release);
  return gate;
}

beforeEach(async () => {
  await reset();
  vi.setSystemTime(now);
  // The historical v10 route is positional input to 0027. As in the outbox
  // integration suite, 0005 precedes 0012; 0004/0006 are staging-only migrations.
  await executeTestSql(db, historicalCore, applyD1Migrations);
  for (const version of [3, 7, 8, 9, 10, 5, ...Array.from({ length: 25 }, (_, i) => i + 11)]) {
    await executeTestSql(db, migrations.get(version)!, applyD1Migrations);
  }
  expect((await db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).results)
    .toEqual([1, 2, 3, 5, ...Array.from({ length: 29 }, (_, i) => i + 7)].map((version) => ({ version })));
  await seedNormalUsageGuard(dispatcherEnv.USAGE_GUARD_DB, now);
  routerEnv = {
    FORECAST_ENVIRONMENT: "staging",
    STAGING_FORECAST_DB: db,
    USAGE_GUARD_DB: dispatcherEnv.USAGE_GUARD_DB,
    DISCORD_PUBLIC_KEY: "unused-direct-handler-fixture",
    DISCORD_APPLICATION_ID: "111111111",
    DISCORD_GUILD_ID: "222222222",
    DISCORD_FORECAST_APPROVER_USER_ID: "444444444",
    DISCORD_APPROVAL_CHANNEL_ID: channelId,
    DISCORD_ALERT_CHANNEL_ID: dispatcherEnv.DISCORD_ALERT_CHANNEL_ID,
    DISCORD_ACTIVITY_CHANNEL_ID: dispatcherEnv.DISCORD_ACTIVITY_CHANNEL_ID,
    STAGING_PUBLICATION_MODE: "enabled",
    PRODUCTION_PUBLICATION_MODE: "off",
    FORECAST_PUBLICATION_KEY_ID: "fixture",
    DEPLOY_SHA: "v2-lifecycle-test",
    PRODUCTION_MUTATIONS_ENABLED: "false",
  };
  Object.defineProperty(routerEnv, "PRODUCTION_FORECAST_DB", {
    get() { throw new Error("production_binding_must_not_be_read"); },
  });
  serial = 0;
  remote = new Map();
  patches = [];
  deliveries = [];
  unexpected = [];
  background = [];
  releases = [];
  nextWebhookGate = undefined;
  // All requests terminate here. The suite's outbox-deny outbound service is a
  // second barrier, including if a regression bypasses this fetch replacement.
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const botPrefix = `https://discord.com/api/v10/channels/${channelId}/messages/`;
    const webhookPrefix = `https://discord.com/api/v10/webhooks/${routerEnv.DISCORD_APPLICATION_ID}/v2-test-`;
    const webhook = url.startsWith(webhookPrefix) && url.endsWith("/messages/@original");
    const messageId = webhook
      ? url.slice(webhookPrefix.length, -"/messages/@original".length)
      : url.startsWith(botPrefix) ? url.slice(botPrefix.length) : "";
    if (init.method !== "PATCH" || !remote.has(messageId)) {
      unexpected.push(`${init.method} ${url}`);
      throw new Error("unexpected_outbound_request");
    }
    const patch = { url, messageId, body: JSON.parse(String(init.body)) as DiscordMessage };
    patches.push(patch);
    const gate = webhook ? nextWebhookGate : undefined;
    if (gate) {
      nextWebhookGate = undefined;
      // Resolve the entry barrier before allowing the caller to mutate D1.
      gate.enter(patch);
      await gate.released;
    }
    // Discord PATCH merges omitted fields; replacing the whole object here would
    // hide stale request embeds when a terminal edit only cleared components.
    remote.set(messageId, { ...remote.get(messageId)!, ...patch.body });
    deliveries.push(patch);
    return Response.json({ id: messageId });
  }));
});

afterEach(async () => {
  for (const release of releases) release();
  try {
    await Promise.all(background);
    expect(unexpected).toEqual([]);
    for (const patch of patches) expect(patch.body.allowed_mentions).toEqual({ parse: [] });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

async function seed(decisionId: string, messageId: string, environment: Environment = "staging", sent = true): Promise<RequestFixture> {
  const feedId = ++serial;
  const eventId = `event-${decisionId}`;
  const idempotencyKey = `decision:${environment}:${decisionId}:0`;
  const sourceHash = await sha256Hex(`source-${decisionId}`);
  const notification: ForecastV2Payloads["decision_request"] = {
    decisionRequestId: decisionId,
    type: "grant_quantity",
    feedIds: [feedId],
    title: `${decisionId} 보상 공지`,
    url: `https://game.naver.com/lounge/nikke/board/detail/${feedId}`,
    options: Array.from({ length: 25 }, (_, i) => ({ id: `q${i}`, label: `${i + 1}개 지급` })),
    expiresAt,
  };
  const decision = JSON.stringify({ ...notification, env: environment, eventId, sourceVersion: `source-${decisionId}`, sourceHash });
  const payload = JSON.stringify(notification);
  await db.prepare(`INSERT INTO forecast_v2_post_versions
    (version_id,feed_id,board_id,created_at,updated_date,content_hash,body_text,fetched_at)
    VALUES(?,?,56,?,?,?,'original',?)`)
    .bind(`source-${decisionId}`, String(feedId), new Date(now).toISOString(), new Date(now).toISOString(), sourceHash, new Date(now).toISOString()).run();
  await db.prepare(`INSERT INTO forecast_v2_decision_requests
    (decision_id,type,event_id,payload_json,payload_hash,expected_calendar_revision,expires_at,status,created_at)
    VALUES(?,'grant_quantity',?,?,?,0,?,'pending',?)`)
    .bind(decisionId, eventId, decision, await sha256Hex(decision), expiresAt, new Date(now).toISOString()).run();
  await db.prepare(`INSERT INTO forecast_v2_notification_outbox
    (outbox_id,idempotency_key,kind,decision_id,channel_role,payload_json,payload_hash,state,attempts,next_attempt_at,message_id,channel_id,created_at,updated_at)
    VALUES(?,?,'decision_request',?,'approval',?,?,?,?,0,?,?,?,?)`)
    .bind(`outbox-${decisionId}`, idempotencyKey, decisionId, payload, await sha256Hex(payload), sent ? "sent" : "pending", sent ? 1 : 0,
      sent ? messageId : null, sent ? channelId : null, new Date(now).toISOString(), new Date(now).toISOString()).run();
  if (sent) remote.set(messageId, renderForecastV2Notification("decision_request", notification, {
    environment, expectedRevision: 0, idempotencyKey,
  }));
  return { decisionId, messageId, environment, feedId, eventId, idempotencyKey, notification };
}

function address(request: RequestFixture) {
  return { environment: request.environment, channelId, messageId: request.messageId };
}
async function lifecycle(request: RequestFixture) {
  return db.prepare(`SELECT state,close_reason,desired_generation,rendered_generation,decision_page
    FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=?`)
    .bind(request.environment, channelId, request.messageId).first<{
      state: string; close_reason: string | null; desired_generation: number; rendered_generation: number; decision_page: number;
    }>();
}
async function sentIdentity() {
  return (await db.prepare("SELECT * FROM forecast_v2_notification_outbox WHERE state='sent' ORDER BY outbox_id").all()).results;
}
async function cleanup(enabled = true, environment: Environment = "staging") {
  const lease = await acquireEnvironmentLease(db, environment, Date.now());
  if (!lease) throw new Error("test_environment_lease_busy");
  try {
    return await cleanupMessages(db, { environment, channelId, botToken: "fixture", enabled }, Date.now(), lease);
  } finally {
    await releaseEnvironmentLease(db, lease);
  }
}
async function click(request: RequestFixture, option: string, mode: "enabled" | "off" = "enabled") {
  const context = createExecutionContext();
  const response = await handleV2Interaction({
    id: String(1000 + ++serial),
    token: `v2-test-${request.messageId}`,
    application_id: routerEnv.DISCORD_APPLICATION_ID,
    type: 3,
    guild_id: routerEnv.DISCORD_GUILD_ID,
    channel_id: channelId,
    member: { user: { id: routerEnv.DISCORD_FORECAST_APPROVER_USER_ID } },
    message: { id: request.messageId },
    data: { custom_id: `fv2:${request.environment === "staging" ? "s" : "p"}:opt:${request.decisionId}:0:${option}`, component_type: 2 },
  }, mode === "enabled" ? routerEnv : { ...routerEnv, STAGING_PUBLICATION_MODE: mode }, context);
  const done = waitOnExecutionContext(context);
  background.push(done);
  return { body: await response.json() as { type: number; data?: { flags?: number } }, done };
}
async function enterNavigation(request: RequestFixture) {
  const gate = holdNextWebhook();
  const navigation = await click(request, "page_1");
  expect(navigation.body.type).toBe(6);
  const patch = await Promise.race([
    gate.started,
    navigation.done.then(() => { throw new Error("navigation_completed_without_PATCH"); }),
  ]);
  expect(actionIds(patch.body)).toContain(`fv2:s:opt:${request.decisionId}:0:q24`);
  return { ...gate, done: navigation.done };
}
function actionIds(message: DiscordMessage) {
  return message.components.flatMap((row) => row.components.flatMap((button) => button.custom_id ? [button.custom_id] : []));
}
function expectFooter(request: RequestFixture) {
  expect(remote.get(request.messageId)!.embeds?.map((embed) => embed.footer?.text)).toContain(`ref:${request.idempotencyKey}`);
}
function expectFolded(request: RequestFixture) {
  const visible = remote.get(request.messageId)!;
  expect(visible.components).toEqual([]);
  expect(visible.content).toContain(`[${request.decisionId} 보상 공지](https://game.naver.com/lounge/nikke/board/detail/`);
  expect(visible.embeds?.some((embed) => Boolean(embed.description))).toBe(false);
  expectFooter(request);
}
async function applyRecordedCommand(request: RequestFixture) {
  // In V2 the command table is the collector's applied-command receipt, not a
  // pending queue. A decision result without this row is still unfinished work.
  const result = await db.prepare("SELECT result_json FROM forecast_v2_decision_results WHERE decision_id=?")
    .bind(request.decisionId).first<{ result_json: string }>();
  if (!result) throw new Error("test_decision_result_missing");
  await db.prepare(`INSERT INTO forecast_v2_admin_commands
    (command_id,idempotency_key,payload_hash,event_id,decision_id,expected_revision,created_at)
    VALUES(?,?,?,?,?,0,?)`)
    .bind(`command-${request.decisionId}`, `command:${request.decisionId}`, await sha256Hex(result.result_json), request.eventId,
      request.decisionId, new Date(Date.now()).toISOString()).run();
}

it("persists navigation pages without consuming a decision or changing the sent ref and binding", async () => {
  const request = await seed("pages", "666666661");
  const identity = await sentIdentity();
  const first = await click(request, "page_1");
  expect(first.body.type).toBe(6);
  await first.done;
  expect(actionIds(remote.get(request.messageId)!)).toEqual([
    ...Array.from({ length: 7 }, (_, i) => `fv2:s:opt:pages:0:q${i + 18}`), "fv2:s:opt:pages:0:page_0",
  ]);
  expect(remote.get(request.messageId)!.components.flatMap((row) => row.components))
    .toContainEqual(expect.objectContaining({ style: 5, url: request.notification.url }));
  expect(await lifecycle(request)).toMatchObject({ state: "open", decision_page: 1 });
  expectFooter(request);
  const second = await click(request, "page_0");
  expect(second.body.type).toBe(6);
  await second.done;
  expect(actionIds(remote.get(request.messageId)!)).toContain("fv2:s:opt:pages:0:page_1");
  expect(actionIds(remote.get(request.messageId)!)).not.toContain("fv2:s:opt:pages:0:q24");
  expect(await lifecycle(request)).toMatchObject({ state: "open", decision_page: 0 });
  expect(await cleanup()).toBe(0);
  expect(patches).toHaveLength(2);
  expect(await sentIdentity()).toEqual(identity);
  for (const table of ["forecast_v2_consumed_interactions", "forecast_v2_decision_results", "forecast_v2_admin_commands"]) {
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).toEqual({ n: 0 });
  }
  expectFooter(request);
});

it("re-renders a decision resolved during an in-flight page PATCH instead of restoring its options", async () => {
  const request = await seed("resolved-race", "666666662");
  const identity = await sentIdentity();
  const navigation = await enterNavigation(request);
  const decision = await click(request, "q24");
  expect(decision.body.type).toBe(6);
  await decision.done;
  expect(await db.prepare("SELECT status FROM forecast_v2_decision_requests WHERE decision_id=?")
    .bind(request.decisionId).first()).toEqual({ status: "resolved" });
  expect(await acquireEnvironmentLease(db, "staging", Date.now())).toBeNull();
  navigation.release();
  await navigation.done;
  expect(deliveries).toHaveLength(2);
  expect(actionIds(deliveries[0]!.body)).toContain("fv2:s:opt:resolved-race:0:q24");
  expect(remote.get(request.messageId)!.components).toEqual([]);
  expect(remote.get(request.messageId)!.content).toContain("25개 지급");
  expect(remote.get(request.messageId)!.embeds?.some((embed) => Boolean(embed.description))).toBe(false);
  expectFooter(request);
  expect(await cleanup()).toBe(0);
  await applyRecordedCommand(request);
  expect(await cleanup()).toBe(1);
  expect(await lifecycle(request)).toMatchObject({ state: "closed", close_reason: "decision_resolved" });
  expectFolded(request);
  const beforeReplay = patches.length;
  const replay = await click(request, "page_0");
  expect(replay.body).toMatchObject({ type: 4, data: { flags: 64 } });
  await replay.done;
  expect(patches).toHaveLength(beforeReplay);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_decision_results").first()).toEqual({ n: 1 });
  expect(await sentIdentity()).toEqual(identity);
});

it.each(["resolved", "source", "calendar", "expired", "off"] as const)(
  "compensates a delayed navigation PATCH after %s closes the message under a recovered lease",
  async (condition) => {
    const request = await seed(`late-${condition}`, "666666663");
    const identity = await sentIdentity();
    const navigation = await enterNavigation(request);
    if (condition === "resolved") {
      const decision = await click(request, "q0");
      expect(decision.body.type).toBe(6);
      await decision.done;
      await applyRecordedCommand(request);
    }
    vi.setSystemTime(now + PRESENTATION_LEASE_MS + 1);
    if (condition === "source") {
      await db.prepare(`INSERT INTO forecast_v2_post_versions
        (version_id,feed_id,board_id,created_at,updated_date,content_hash,body_text,fetched_at)
        VALUES(?,?,56,?,?,?,'edited',?)`)
        .bind(`edited-${request.decisionId}`, String(request.feedId), new Date(now).toISOString(), new Date(Date.now()).toISOString(),
          await sha256Hex("edited source"), new Date(Date.now()).toISOString()).run();
    } else if (condition === "calendar") {
      await db.prepare(`INSERT INTO forecast_v2_calendar_revisions
        (event_id,revision,kind,status,source_feed_ids_json,created_at) VALUES(?,1,'solo','pending',?,?)`)
        .bind(request.eventId, JSON.stringify([request.feedId]), new Date(Date.now()).toISOString()).run();
      await db.prepare("INSERT INTO forecast_v2_calendar_heads(event_id,revision) VALUES(?,1)").bind(request.eventId).run();
    } else if (condition === "expired") {
      await db.prepare("UPDATE forecast_v2_decision_requests SET expires_at=? WHERE decision_id=?")
        .bind(new Date(Date.now()).toISOString(), request.decisionId).run();
    }
    const enabled = condition !== "off";
    expect(await cleanup(enabled)).toBe(1);
    const closeReason = condition === "off" ? "publication_off" : condition === "resolved" ? "decision_resolved"
      : condition === "expired" ? "decision_expired" : "decision_stale";
    expect(await lifecycle(request)).toMatchObject({ state: "closed", close_reason: closeReason });
    expectFolded(request);
    navigation.release();
    await navigation.done;
    // An expired lease cannot cancel an already accepted remote PATCH. Its late
    // completion must mark the terminal presentation dirty for bounded repair.
    expect(actionIds(deliveries.at(-1)!.body)).not.toEqual([]);
    expect(await lifecycle(request)).toMatchObject({ state: "closing", close_reason: closeReason });
    expect(await isMessageTerminal(db, address(request))).toBe(true);
    const beforeRejectedClick = patches.length;
    const rejected = await click(request, "q0");
    expect(rejected.body).toMatchObject({ type: 4, data: { flags: 64 } });
    await rejected.done;
    expect(patches).toHaveLength(beforeRejectedClick);
    expect(await cleanup(enabled)).toBe(1);
    const final = await lifecycle(request);
    expect(final).toMatchObject({ state: "closed", close_reason: closeReason });
    expect(final!.rendered_generation).toBe(final!.desired_generation);
    expectFolded(request);
    expect(await cleanup(enabled)).toBe(0);
    expect(patches).toHaveLength(3);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_decision_results").first())
      .toEqual({ n: condition === "resolved" ? 1 : 0 });
    expect(await sentIdentity()).toEqual(identity);
  },
);

it.each([true, false])("preserves an unapplied admin decision while publication enabled=%s", async (enabled) => {
  const request = await seed("pending-command", "666666664");
  const identity = await sentIdentity();
  const result = await click(request, "q0");
  expect(result.body.type).toBe(6);
  await result.done;
  const recorded = (await db.prepare("SELECT * FROM forecast_v2_decision_results").all()).results;
  expect(recorded).toHaveLength(1);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_admin_commands").first()).toEqual({ n: 0 });
  const beforeCleanup = patches.length;
  expect(await cleanup(enabled)).toBe(0);
  expect(await cleanup(enabled)).toBe(0);
  expect(patches).toHaveLength(beforeCleanup);
  expect(await lifecycle(request)).toMatchObject({ state: "open", close_reason: null });
  expect(remote.get(request.messageId)!.components).toEqual([]);
  expectFooter(request);
  await applyRecordedCommand(request);
  expect(await cleanup(enabled)).toBe(1);
  expect(await lifecycle(request)).toMatchObject({ state: "closed", close_reason: enabled ? "decision_resolved" : "publication_off" });
  expectFolded(request);
  expect((await db.prepare("SELECT * FROM forecast_v2_decision_results").all()).results).toEqual(recorded);
  expect(await sentIdentity()).toEqual(identity);
});

it.each([true, false])("closes a stale decision with an unapplied immutable result while publication enabled=%s", async (enabled) => {
  const request = await seed("stale-command", "666666671");
  const identity = await sentIdentity();
  const decision = await click(request, "q0");
  expect(decision.body.type).toBe(6);
  await decision.done;
  const recorded = (await db.prepare("SELECT * FROM forecast_v2_decision_results").all()).results;
  expect(recorded).toHaveLength(1);
  await db.prepare("UPDATE forecast_v2_decision_requests SET status='stale' WHERE decision_id=?")
    .bind(request.decisionId).run();
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_admin_commands").first()).toEqual({ n: 0 });
  const beforeCleanup = patches.length;
  expect(await cleanup(enabled)).toBe(1);
  expect(patches).toHaveLength(beforeCleanup + 1);
  expect(await lifecycle(request)).toMatchObject({
    state: "closed", close_reason: enabled ? "decision_stale" : "publication_off",
  });
  expectFolded(request);
  expect(remote.get(request.messageId)!.content).not.toContain("다음 처리");
  expect((await db.prepare("SELECT * FROM forecast_v2_decision_results").all()).results).toEqual(recorded);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_admin_commands").first()).toEqual({ n: 0 });
  expect(await db.prepare("SELECT status FROM forecast_v2_decision_requests WHERE decision_id=?")
    .bind(request.decisionId).first()).toEqual({ status: "stale" });
  const replay = await click(request, "page_1");
  expect(replay.body).toMatchObject({ type: 4, data: { flags: 64 } });
  await replay.done;
  expect(await cleanup(enabled)).toBe(0);
  expect(patches).toHaveLength(beforeCleanup + 1);
  expect(await sentIdentity()).toEqual(identity);
});

it("closes only the stale decision while independent pending notices share the approval channel", async () => {
  const older = await seed("independent-older", "666666665");
  const stale = await seed("independent-stale", "666666666");
  const newer = await seed("independent-newer", "666666667");
  const identity = await sentIdentity();
  const beforeOlder = remote.get(older.messageId);
  const beforeNewer = remote.get(newer.messageId);
  await db.prepare("UPDATE forecast_v2_decision_requests SET status='stale' WHERE decision_id=?").bind(stale.decisionId).run();
  expect(await cleanup()).toBe(1);
  expect(patches.map((patch) => patch.messageId)).toEqual([stale.messageId]);
  expect(await lifecycle(stale)).toMatchObject({ state: "closed", close_reason: "decision_stale" });
  expect(await lifecycle(older)).toMatchObject({ state: "open" });
  expect(await lifecycle(newer)).toMatchObject({ state: "open" });
  expect(remote.get(older.messageId)).toEqual(beforeOlder);
  expect(remote.get(newer.messageId)).toEqual(beforeNewer);
  expect(actionIds(remote.get(older.messageId)!)).not.toEqual([]);
  expect(actionIds(remote.get(newer.messageId)!)).not.toEqual([]);
  expectFolded(stale);
  const navigated = await click(older, "page_1");
  expect(navigated.body.type).toBe(6);
  await navigated.done;
  expect(actionIds(remote.get(older.messageId)!)).toContain("fv2:s:opt:independent-older:0:q24");
  expectFooter(older);
  expect(await sentIdentity()).toEqual(identity);
});

it("staging off suppresses unsent requests and closes only staging-owned messages in a mixed channel", async () => {
  const staging = await seed("owned-staging", "666666668");
  const production = await seed("owned-production", "666666669", "production");
  const queued = await seed("queued-staging", "666666670", "staging", false);
  const identity = await sentIdentity();
  const productionBefore = remote.get(production.messageId);
  // A registration alone must never be evidence that staging owns this address.
  await registerMessage(db, { ...address(production), environment: "staging", kind: "v2" }, now);
  expect(await drainV2Outbox({ ...dispatcherEnv, ENVIRONMENT: "staging", PUBLICATION_MODE: "off", FORECAST_V2_NOTIFICATIONS_ENABLED: "true" })).toBe(0);
  expect(patches).toHaveLength(0);
  expect(await db.prepare(`SELECT state,attempts,message_id FROM forecast_v2_notification_outbox WHERE decision_id=?`)
    .bind(queued.decisionId).first()).toEqual({ state: "pending", attempts: 0, message_id: null });
  const disabledClick = await click(staging, "page_1", "off");
  expect(disabledClick.body).toMatchObject({ type: 4, data: { flags: 64 } });
  await disabledClick.done;
  expect(await cleanup(false)).toBe(1);
  expect(patches.map((patch) => patch.messageId)).toEqual([staging.messageId]);
  expect(await lifecycle(staging)).toMatchObject({ state: "closed", close_reason: "publication_off" });
  expectFolded(staging);
  expect(await isMessageTerminal(db, address(production))).toBe(false);
  expect(remote.get(production.messageId)).toEqual(productionBefore);
  // Publication-off is not a production V2 suppression policy.
  expect(await cleanup(false, "production")).toBe(0);
  expect(await lifecycle(production)).toMatchObject({ state: "open", close_reason: null });
  expect(patches).toHaveLength(1);
  expect(actionIds(remote.get(production.messageId)!)).not.toEqual([]);
  expectFooter(production);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_v2_consumed_interactions").first()).toEqual({ n: 0 });
  expect(await sentIdentity()).toEqual(identity);
});
