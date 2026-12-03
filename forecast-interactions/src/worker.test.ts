import {
  applyD1Migrations,
  createExecutionContext,
  reset,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as coverage from "../../shared/certifiedEvidenceCoverage.ts";
import * as publicationStore from "../../shared/forecast-publication/store.ts";
import {
  applyPublicationCommand, bindDirectReviewMessage, createReview, readActive, readSealedCandidate,
} from "../../shared/forecast-publication/store.ts";
import { TEST_PUBLICATION_COVERAGE } from "../../shared/forecast-publication/test-coverage.ts";
import {
  approvalReview,
  migratePublicationDb,
  TEST_NOW,
} from "../../shared/forecast-publication/test-fixtures.ts";
import { encodeBase64 } from "../../shared/forecastPublication.ts";
import { executeTestSql } from "../../shared/testD1Sql.ts";
import usageSchema from "../../usage-guard/schema.sql?raw";
import { requestPublicationInteraction } from "./publication-test-request.ts";
import type { InteractionRouterEnv } from "./types.ts";
import deployedWorker, { createInteractionWorker } from "./worker.ts";

const worker = createInteractionWorker(TEST_PUBLICATION_COVERAGE);

type SharedRouterTestEnv = InteractionRouterEnv & { PRODUCTION_FORECAST_DB: D1Database };
let testEnv: SharedRouterTestEnv;
let discordKey: CryptoKeyPair;
let webhook: ReturnType<typeof vi.fn>;
const panelMessageId = "777777777";
const emergencyMessageId = "888888888";
type MessageBody = {
  content: string;
  embeds?: { description: string }[];
  components: { components: { custom_id: string; label: string }[] }[];
  allowed_mentions: { parse: string[] };
  flags?: number;
};
type PanelAction = { reviewId: string; action: "off" | "rollback"; candidateId: string | null; payloadHash: string | null };
function discordResponse(url: string, init: RequestInit) {
  expect(JSON.parse(String(init.body)).allowed_mentions).toEqual({ parse: [] });
  return Response.json({ id: url.includes("/channels/") ? panelMessageId : "666666666" });
}
function originalMessage(token = "test-token"): MessageBody {
  const call = webhook.mock.calls.findLast(([url, init]) =>
    String(url).endsWith(`/${token}/messages/@original`) && init.method === "PATCH");
  if (!call) throw new Error("original_patch_missing");
  return JSON.parse(String(call[1].body)) as MessageBody;
}
async function currentPanel() {
  const panel = await testEnv.STAGING_FORECAST_DB.prepare(`SELECT state,message_id,rendered_sequence,rendered_candidate_id,ready_actions_json
    FROM forecast_runtime_panels WHERE environment='staging'`)
    .first<{ state: string; message_id: string; rendered_sequence: number; rendered_candidate_id: string | null; ready_actions_json: string }>();
  if (!panel) throw new Error("panel_missing");
  expect(panel.state).toBe("ready");
  expect(panel.message_id).toBe(panelMessageId);
  const call = webhook.mock.calls.findLast(([url, init]) =>
    String(url).endsWith(`/messages/${panel.message_id}`) && init.method === "PATCH");
  if (!call) throw new Error("panel_patch_missing");
  const body = JSON.parse(String(call[1].body)) as MessageBody;
  const actions = JSON.parse(panel.ready_actions_json) as PanelAction[];
  expect(body.components.flatMap((row) => row.components.map((button) => button.custom_id)).sort())
    .toEqual(actions.map((action) => custom(action.reviewId)).sort());
  return { ...panel, body, actions };
}
async function emergencyAt(
  action: "off" | "rollback",
  candidateId: string | null = null,
  messageId = emergencyMessageId,
) {
  const db = testEnv.STAGING_FORECAST_DB;
  const active = await readActive(db, "staging");
  const target = candidateId ? await readSealedCandidate(db, candidateId) : null;
  const interactionId = `fixture:${messageId}:${action}:${active.sequence}`;
  const reviewId = await createReview(db, active, action, candidateId, target?.hash ?? null, TEST_NOW, interactionId);
  await bindDirectReviewMessage(db, { reviewId, interactionId, messageId, channelId: testEnv.DISCORD_APPROVAL_CHANNEL_ID });
  return reviewId;
}
beforeEach(async () => {
  await reset();
  vi.setSystemTime(TEST_NOW);
  testEnv = { ...env } as unknown as SharedRouterTestEnv;
  testEnv.DISCORD_BOT_TOKEN = "test-bot-token";
  for (const db of [testEnv.STAGING_FORECAST_DB, testEnv.PRODUCTION_FORECAST_DB])
    await migratePublicationDb(db, applyD1Migrations);
  await executeTestSql(testEnv.USAGE_GUARD_DB, usageSchema, applyD1Migrations);
  await testEnv.USAGE_GUARD_DB.prepare(`INSERT INTO usage_guard_state
    (singleton_id,action,observed_at,period_start,period_end,evidence_json,evidence_hash,
    current_percent,projected_percent,governing_metric,normal_streak,release_pending,updated_at)
    VALUES(1,'normal',?,'2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z','{}',?,0,0,'workerRequests',2,0,?)`)
    .bind(new Date(TEST_NOW).toISOString(), "0".repeat(64), new Date(TEST_NOW).toISOString())
    .run();
  discordKey = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  testEnv.DISCORD_PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", discordKey.publicKey));
  const signing = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  testEnv.FORECAST_PUBLICATION_SIGNING_KEY = encodeBase64(
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey)),
  );
  webhook = vi.fn().mockImplementation(discordResponse);
  vi.stubGlobal("fetch", webhook);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function interaction(customId: string, overrides: object = {}) {
  return {
    id: "1001",
    application_id: testEnv.DISCORD_APPLICATION_ID,
    token: "test-token",
    type: 3,
    guild_id: testEnv.DISCORD_GUILD_ID,
    channel_id: testEnv.DISCORD_APPROVAL_CHANNEL_ID,
    member: { user: { id: testEnv.DISCORD_FORECAST_APPROVER_USER_ID } },
    message: { id: "666666666" },
    data: { custom_id: customId, component_type: 2 },
    ...overrides,
  };
}
async function request(
  value: object,
  overrides: Partial<InteractionRouterEnv> = {},
  routerEnv: InteractionRouterEnv = testEnv,
  handler = worker,
) {
  return requestPublicationInteraction(value, routerEnv, discordKey, overrides, handler);
}
function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function custom(reviewId: string, environment = "staging") {
  return `forecast_publish:${environment}:${reviewId}`;
}
async function count(db = testEnv.STAGING_FORECAST_DB) {
  return db.prepare("SELECT COUNT(*) n FROM forecast_runtime_activation_history").first();
}

it("rejects uncovered frozen-engine publication through the deployed handler", async () => {
  const review = await approvalReview(testEnv.STAGING_FORECAST_DB);
  await request(interaction(custom(review.reviewId)), {}, testEnv, deployedWorker);
  expect(await count()).toEqual({ n: 0 });
  expect(String(webhook.mock.calls.at(-1)?.[1]?.body)).toContain(
    "승인할 근거 자료가 부족합니다",
  );
});

describe("new publication Router", () => {
  it("preserves the read-only health/readiness contract", async () => {
    const context = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://router.test/health"),
      testEnv,
      context,
    );
    expect(await response.json()).toMatchObject({
      status: "ok",
      deploymentSha: "test-router-sha",
      productionMutationsEnabled: false,
      databases: { staging: { schemaVersion: 35 }, production: { schemaVersion: 35 } },
    });
    expect(webhook).not.toHaveBeenCalled();
  });
  it.each([
    "forecast_test_approve:old",
    "forecast_staging_approve:old",
    "forecast_manual_staging_requeue:old",
    "forecast_router_test:old",
    ...["staging", "production"].flatMap((environment) =>
      ["requeue", "ignore", "cancel", "requeue_confirm", "ignore_confirm", "cancel_confirm"].map(
        (action) => `forecast_manual_${environment}_${action}:mr-${"a".repeat(32)}`,
      ),
    ),
  ])("disables legacy %s without DB writes", async (id) => {
    const prepare = vi.fn(() => {
      throw new Error("legacy_interaction_must_not_access_database");
    });
    const database = { prepare } as unknown as D1Database;
    const response = await request(interaction(id), {
      STAGING_FORECAST_DB: database,
      PRODUCTION_FORECAST_DB: database,
      USAGE_GUARD_DB: database,
      PRODUCTION_MUTATIONS_ENABLED: "true",
    });
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { flags: 64, content: expect.stringContaining("이전 게시 버튼") },
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(await count()).toEqual({ n: 0 });
    expect(
      await testEnv.STAGING_FORECAST_DB.prepare(
        "SELECT COUNT(*) n FROM forecast_runtime_commands",
      ).first(),
    ).toEqual({ n: 0 });
    expect(webhook).not.toHaveBeenCalled();
  });
  it("authenticates the one guild approver, channel, application and signature", async () => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    for (const bad of [
      { member: { user: { id: "123" } } },
      { guild_id: "wrong" },
      { channel_id: "wrong" },
      { member: undefined, user: { id: testEnv.DISCORD_FORECAST_APPROVER_USER_ID } },
    ]) {
      expect(await (await request(interaction(custom(a.reviewId), bad))).json()).toMatchObject({
        type: 4,
      });
    }
    expect(
      (await request(interaction(custom(a.reviewId), { application_id: "wrong" }))).status,
    ).toBe(401);
    const context = createExecutionContext();
    expect(
      (
        await worker.fetch(
          new Request("https://router.test/discord/interactions", { method: "POST", body: "{}" }),
          testEnv,
          context,
        )
      ).status,
    ).toBe(401);
    expect(await count()).toEqual({ n: 0 });
  });
  it("rejects a signed but unparseable body with 400 before any dispatch", async () => {
    const body = "not-json{";
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = await crypto.subtle.sign(
      "Ed25519",
      discordKey.privateKey,
      new TextEncoder().encode(timestamp + body),
    );
    const context = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://router.test/discord/interactions", {
        method: "POST",
        body,
        headers: { "x-signature-ed25519": hex(signature), "x-signature-timestamp": timestamp },
      }),
      testEnv,
      context,
    );
    await waitOnExecutionContext(context);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid JSON");
    expect(webhook).not.toHaveBeenCalled();
  });

  it("rejects a forged signature without logging attacker-controlled detail", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const body = "{}";
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const context = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://router.test/discord/interactions", {
        method: "POST",
        body,
        headers: {
          "x-signature-ed25519": "a".repeat(128),
          "x-signature-timestamp": timestamp,
        },
      }),
      testEnv,
      context,
    );
    await waitOnExecutionContext(context);

    expect(response.status).toBe(401);
    // An ordinary invalid signature is a routine 401 and is not logged at all.
    expect(warning).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    warning.mockRestore();
    errorLog.mockRestore();
  });

  it("serves 401 when signature verification itself rejects, and logs a bad configured key", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    // An unusable configured public key is a misconfiguration, not attacker input.
    errorLog.mockClear();
    const request = new Request("https://router.test/discord/interactions", {
      method: "POST",
      body: JSON.stringify(interaction(custom(a.reviewId))),
      headers: {
        "x-signature-ed25519": "b".repeat(128),
        "x-signature-timestamp": String(Math.floor(Date.now() / 1_000)),
      },
    });
    const verify = vi
      .spyOn(crypto.subtle, "importKey")
      .mockRejectedValue(new Error("SENTINEL_key_import_secret"));
    const failing = await worker.fetch(request, testEnv, createExecutionContext());
    expect(failing.status).toBe(401);
    verify.mockRestore();
    // A rejected crypto.subtle.verify is also just "not verified".
    const rejectVerify = vi
      .spyOn(crypto.subtle, "verify")
      .mockRejectedValue(new Error("SENTINEL_verify_secret"));
    const rejected = await worker.fetch(request, testEnv, createExecutionContext());
    expect(rejected.status).toBe(401);
    rejectVerify.mockRestore();

    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain("discord_public_key_unusable");
    expect(logged).not.toContain("SENTINEL_key_import_secret");
    errorLog.mockRestore();
  });

  it("keeps production off even when the old mutations flag is enabled", async () => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    expect(
      await (
        await request(interaction(custom(a.reviewId, "production")), {
          PRODUCTION_MUTATIONS_ENABLED: "true",
        })
      ).json(),
    ).toMatchObject({ type: 4, data: { content: expect.stringContaining("운영 게시가 꺼져") } });
    expect(await count(testEnv.PRODUCTION_FORECAST_DB)).toEqual({ n: 0 });
    expect(await count()).toEqual({ n: 0 });
  });
});

describe("isolated staging Router", () => {
  let stagingEnv: InteractionRouterEnv;
  beforeEach(() => {
    stagingEnv = { ...testEnv, FORECAST_ENVIRONMENT: "staging" };
    Object.defineProperty(stagingEnv, "PRODUCTION_FORECAST_DB", {
      get() {
        throw new Error("staging must never look up the production binding");
      },
      enumerable: true,
      configurable: true,
    });
    // A missing binding must fail closed independently of the configured flags.
    stagingEnv.PRODUCTION_MUTATIONS_ENABLED = "true";
    stagingEnv.PRODUCTION_PUBLICATION_MODE = "enabled";
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    `forecast_publish:production:${"a".repeat(32)}`,
    `forecast_manual_production_requeue:mr-${"a".repeat(32)}`,
    `forecast_manual_production_ignore:mr-${"a".repeat(32)}`,
  ])("rejects %s before database access or deferred work", async (customId) => {
    const reads = [
      stagingEnv.STAGING_FORECAST_DB,
      testEnv.PRODUCTION_FORECAST_DB,
      stagingEnv.USAGE_GUARD_DB,
    ].map((db) => vi.spyOn(db, "prepare"));
    const response = await request(
      interaction(customId, {
        channel_id: customId.startsWith("forecast_manual_")
          ? stagingEnv.DISCORD_ALERT_CHANNEL_ID
          : stagingEnv.DISCORD_APPROVAL_CHANNEL_ID,
      }),
      {},
      stagingEnv,
    );
    expect(await response.json()).toEqual({
      type: 4,
      data: {
        content: "여기서는 운영 예보를 변경할 수 없습니다. 반영된 내용은 없습니다.",
        flags: 64,
      },
    });
    for (const read of reads) expect(read).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "checks staging-only health with signing key available=%s",
    async (keyAvailable) => {
      if (!keyAvailable) delete stagingEnv.FORECAST_PUBLICATION_SIGNING_KEY;
      const productionReads = vi.spyOn(testEnv.PRODUCTION_FORECAST_DB, "prepare");
      const response = await worker.fetch(
        new Request("https://router.test/health"),
        stagingEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: "ok",
        deploymentSha: "test-router-sha",
        productionMutationsEnabled: false,
        stagingPublication: keyAvailable,
        productionPublication: false,
        publicationError: keyAvailable ? null : "publication_signing_key_unavailable",
        databases: {
          staging: { schemaVersion: 35, latestInteraction: null, latestV2Interaction: null },
        },
      });
      expect(productionReads).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    },
  );

  it("keeps staging publication opt-in and usable without a production binding", async () => {
    const { reviewId } = await approvalReview(stagingEnv.STAGING_FORECAST_DB);
    expect(
      await (
        await request(
          interaction(custom(reviewId)),
          { STAGING_PUBLICATION_MODE: "off" },
          stagingEnv,
        )
      ).json(),
    ).toMatchObject({ type: 4, data: { content: expect.stringContaining("스테이징 게시가 꺼져") } });
    expect(await count()).toEqual({ n: 0 });
    expect(await (await request(interaction(custom(reviewId)), {}, stagingEnv)).json()).toEqual({
      type: 6,
    });
    expect(await count()).toEqual({ n: 1 });
    expect(await count(testEnv.PRODUCTION_FORECAST_DB)).toEqual({ n: 0 });
  });
});

describe("human-triggered rollback confirmation", () => {
  it.each([
    ["legacy", false],
    ["legacy", true],
    ["uncovered", false],
    ["uncovered", true],
    ["covered", false],
  ] as const)("refresh policy %s expired=%s", async (policy, expired) => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    await request(interaction(custom(a.reviewId), { id: "1301" }));
    const rollback = await emergencyAt("rollback", a.candidate.candidateId);
    const b = await approvalReview(db, 2);
    await request(interaction(custom(b.reviewId), { id: "1302" }));
    if (expired) vi.setSystemTime(TEST_NOW + 2 * 24 * 60 * 60_000);
    const state = () =>
      db
        .prepare(`SELECT
        (SELECT sequence FROM forecast_runtime_active) sequence,
        (SELECT candidate_id FROM forecast_runtime_active) candidate,
        (SELECT COUNT(*) FROM forecast_runtime_approvals) approvals,
        (SELECT COUNT(*) FROM forecast_runtime_activation_history) history`)
        .first();
    const controls = () =>
      db
        .prepare(`SELECT
        (SELECT COUNT(*) FROM forecast_runtime_reviews) reviews,
        (SELECT COUNT(*) FROM forecast_runtime_outbox) outbox`)
        .first<{
          reviews: number;
          outbox: number;
        }>();
    const before = await state();
    const beforeControls = await controls();
    const sealed = await publicationStore.readSealedCandidate(db, a.candidate.candidateId);
    // Simulate immutable pre-policy target content at the sealed-reader boundary.
    const reader = vi.spyOn(publicationStore, "readSealedCandidate");
    if (policy === "legacy") {
      const snapshot = sealed.candidate.certifiedSnapshot;
      if (!snapshot) throw new Error("fixture_snapshot_missing");
      reader.mockResolvedValue({
        ...sealed,
        candidate: {
          ...sealed.candidate,
          certifiedSnapshot: {
            ...snapshot,
            cadence: { ...snapshot.cadence, version: "observed-mean-thursday-v1" },
          },
        },
      });
    }
    const gate = vi.spyOn(coverage, "hasCertifiedEvidenceCoverage");
    if (policy === "uncovered") gate.mockReturnValue(false);
    try {
      await request(interaction(custom(rollback), { id: "1303", message: { id: emergencyMessageId } }));
      expect(await state()).toEqual(before);
      const body = originalMessage();
      if (policy === "covered") {
        expect(await controls()).toEqual({
          reviews: Number(beforeControls?.reviews) + 1,
          outbox: Number(beforeControls?.outbox) + 1,
        });
        expect(body.components?.length).toBeGreaterThan(0);
      } else {
        expect(await controls()).toEqual(beforeControls);
        expect(body.components ?? []).toEqual([]);
        expect(await db.prepare("SELECT state,error_code FROM forecast_runtime_commands WHERE interaction_id='1303'").first())
          .toEqual({ state: "failed", error_code: expired ? "publication_review_expired" : "publication_review_stale" });
        const noticeCall = webhook.mock.calls.findLast(([url, init]) =>
          String(url).endsWith(`/${testEnv.DISCORD_APPLICATION_ID}/test-token`) && init.method === "POST");
        const notice = JSON.parse(String(noticeCall?.[1].body));
        expect(notice).toMatchObject({ flags: 64, allowed_mentions: { parse: [] } });
        expect(notice.content).toContain("반영 안 됨");
        expect(notice.content).toContain("근거");
      }
    } finally {
      reader.mockRestore();
      gate.mockRestore();
    }
  });
  it("keeps exact previous-target rollback on the one bound panel and usable during hard-stop", async () => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    await request(interaction(custom(a.reviewId), { id: "1101" }));
    const b = await approvalReview(db, 2);
    await request(interaction(custom(b.reviewId), { id: "1102" }));
    await testEnv.USAGE_GUARD_DB.prepare("UPDATE usage_guard_state SET action='hard_stop'").run();
    expect(await count()).toEqual({ n: 2 });
    expect(originalMessage().components).toEqual([]);
    const panel = await currentPanel();
    expect(panel).toMatchObject({ rendered_sequence: 2, rendered_candidate_id: b.candidate.candidateId });
    expect(panel.actions.map((action) => action.action).sort()).toEqual(["off", "rollback"]);
    const rollback = panel.actions.find((action) => action.action === "rollback")!;
    expect(rollback).toMatchObject({ candidateId: a.candidate.candidateId, payloadHash: a.hash });
    const rollbackCustomId = custom(rollback.reviewId);
    expect(await db.prepare(`SELECT r.action,r.candidate_id,r.payload_hash,r.expected_sequence,r.previous_candidate_id,o.state,o.message_id
      FROM forecast_runtime_reviews r JOIN forecast_runtime_outbox o ON o.review_id=r.review_id WHERE r.review_id=?`)
      .bind(rollback.reviewId).first()).toEqual({
      action: "rollback", candidate_id: a.candidate.candidateId, payload_hash: a.hash,
      expected_sequence: 2, previous_candidate_id: b.candidate.candidateId, state: "sent", message_id: panelMessageId,
    });
    expect(await (await request(interaction(rollbackCustomId, {
      id: "1103", member: { user: { id: "123" } }, message: { id: panelMessageId },
    }))).json()).toMatchObject({ type: 4 });
    const sendsBeforeInvalidBinding = webhook.mock.calls.length;
    await request(interaction(rollbackCustomId, { id: "1104", message: { id: emergencyMessageId } }));
    expect(webhook).toHaveBeenCalledTimes(sendsBeforeInvalidBinding);
    expect(await count()).toEqual({ n: 2 });
    await request(interaction(rollbackCustomId, { id: "1105", message: { id: panelMessageId } }));
    expect(await count()).toEqual({ n: 3 });
    const active = await db.prepare("SELECT sequence,candidate_id,signed_pointer_json FROM forecast_runtime_active")
      .first<{ sequence: number; candidate_id: string; signed_pointer_json: string }>();
    expect(active).toMatchObject({ sequence: 3, candidate_id: a.candidate.candidateId });
    expect(JSON.parse(active!.signed_pointer_json).statement).toMatchObject({
      sequence: 3, candidateId: a.candidate.candidateId, contentHash: a.hash,
    });
    await request(interaction(rollbackCustomId, { id: "1105", message: { id: panelMessageId } }));
    expect(await count()).toEqual({ n: 3 });
    expect(await currentPanel()).toMatchObject({ rendered_sequence: 3, rendered_candidate_id: a.candidate.candidateId });
    await request(interaction(custom(b.reviewId), { id: "1102" }));
    expect(originalMessage().components).toEqual([]);
    expect(await count()).toEqual({ n: 3 });
    expect(await db.prepare("SELECT operation_id,sequence FROM forecast_runtime_activation_history WHERE review_id=?")
      .bind(b.reviewId).first()).toEqual({ operation_id: "1102", sequence: 2 });
    expect(webhook.mock.calls.filter(([url, init]) => String(url).includes("/channels/") && init.method === "POST")).toHaveLength(1);
  });
});

describe("durable emergency controls without Cron", () => {
  it.each(["", "\n**추정** 과거 기록 기준"])("retains only the requested changes on completion %s", async (estimate) => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    const response = await request(interaction(custom(a.reviewId), {
      message: { id: "666666666", content: `**스테이징 예보 승인 요청**\n**바뀌는 내용**\n일반 상자 5개 → 6개\n수령 마감 변경${estimate}\n👉 **지금 할 일** 예전 버튼 안내` },
    }));
    expect(await response.json()).toEqual({ type: 6 });
    const body = originalMessage();
    expect(body.embeds).toEqual([{ description: "**반영된 내용**\n일반 상자 5개 → 6개\n수령 마감 변경" }]);
    expect(body.content).toContain("승인");
    expect(await testEnv.STAGING_FORECAST_DB.prepare("SELECT sequence,applied_at,candidate_id FROM forecast_runtime_activation_history").first())
      .toEqual({ sequence: 1, applied_at: TEST_NOW, candidate_id: a.candidate.candidateId });
    expect(body.content).not.toContain("⏳ 승인 대기");
    expect(body.content).not.toContain("🕔 그대로 두면");
    expect(body.content).not.toContain("예전 버튼 안내");
    expect((await readSealedCandidate(testEnv.STAGING_FORECAST_DB, a.candidate.candidateId)).hash).toBe(a.hash);
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(webhook.mock.calls.at(-1)?.[1]?.method).toBe("PATCH");
  });
  it("keeps off and rollback on one public panel with exact sent bindings during hard-stop", async () => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    expect(await (await request(interaction(custom(a.reviewId), { id: "1201" }))).json()).toEqual({ type: 6 });
    expect(originalMessage().components).toEqual([]);
    const first = await currentPanel();
    expect(first).toMatchObject({ rendered_sequence: 1, rendered_candidate_id: a.candidate.candidateId });
    expect(first.actions).toHaveLength(1);
    const off = first.actions[0]!;
    expect(off).toMatchObject({ action: "off", candidateId: null, payloadHash: null });
    expect(await db.prepare(`SELECT r.expected_sequence,r.previous_candidate_id,r.review_key,o.state,o.message_id,o.channel_id
      FROM forecast_runtime_reviews r JOIN forecast_runtime_outbox o ON o.review_id=r.review_id WHERE r.review_id=?`)
      .bind(off.reviewId).first()).toEqual({
      expected_sequence: 1, previous_candidate_id: a.candidate.candidateId,
      review_key: expect.stringContaining(":panel:1"), state: "sent", message_id: panelMessageId,
      channel_id: testEnv.DISCORD_APPROVAL_CHANNEL_ID,
    });
    await testEnv.USAGE_GUARD_DB.prepare("UPDATE usage_guard_state SET action='hard_stop'").run();
    expect(await (await request(interaction(custom(off.reviewId), { id: "1202", message: { id: panelMessageId } }))).json()).toEqual({ type: 6 });
    expect(await db.prepare("SELECT sequence,candidate_id FROM forecast_runtime_active").first()).toEqual({ sequence: 2, candidate_id: null });
    const offPanel = await currentPanel();
    expect(offPanel).toMatchObject({ rendered_sequence: 2, rendered_candidate_id: null });
    expect(offPanel.actions).toHaveLength(1);
    const rollback = offPanel.actions[0]!;
    expect(rollback).toMatchObject({ action: "rollback", candidateId: a.candidate.candidateId, payloadHash: a.hash });
    await request(interaction(custom(rollback.reviewId), { id: "1203", message: { id: panelMessageId } }));
    expect(await db.prepare("SELECT sequence,candidate_id FROM forecast_runtime_active").first())
      .toEqual({ sequence: 3, candidate_id: a.candidate.candidateId });
    const restored = await currentPanel();
    expect(restored).toMatchObject({ rendered_sequence: 3, rendered_candidate_id: a.candidate.candidateId });
    expect(restored.actions.some((action) => action.action === "off")).toBe(true);
    expect(await count()).toEqual({ n: 3 });
    const panelPosts = webhook.mock.calls.filter(([url, init]) => String(url).includes("/channels/") && init.method === "POST");
    expect(panelPosts).toHaveLength(1);
    expect(JSON.parse(String(panelPosts[0]![1].body)).components).toEqual([]);
  });
});

describe("publication emergency controls and delivery recovery", () => {
  it("blocks approval on stop but allows signed off and rollback", async () => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    const signing = {
      privateKey: testEnv.FORECAST_PUBLICATION_SIGNING_KEY ?? "",
      keyId: testEnv.FORECAST_PUBLICATION_KEY_ID,
    };
    await applyPublicationCommand(
      db,
      {
        interactionId: "9001",
        reviewId: a.reviewId,
        environment: "staging",
        actorId: testEnv.DISCORD_FORECAST_APPROVER_USER_ID,
        messageId: "666666666",
        channelId: "333333333",
      },
      signing,
      TEST_NOW,
      undefined,
      TEST_PUBLICATION_COVERAGE,
    );
    const b = await approvalReview(db, 2);
    await testEnv.USAGE_GUARD_DB.prepare("UPDATE usage_guard_state SET action='hard_stop'").run();
    await request(interaction(custom(b.reviewId)));
    expect(await count()).toEqual({ n: 1 });
    expect(
      await db
        .prepare("SELECT state FROM forecast_runtime_commands WHERE interaction_id='1001'")
        .first(),
    ).toEqual({ state: "failed" });
    const off = await emergencyAt("off");
    vi.setSystemTime(TEST_NOW + 2 * 24 * 60 * 60_000);
    await request(interaction(custom(off), { id: "1002", message: { id: emergencyMessageId } }));
    expect(await count()).toEqual({ n: 1 });
    const reconfirmation = originalMessage();
    const refreshedOff = await db
      .prepare(`SELECT review_id FROM forecast_runtime_reviews
      WHERE action='off' AND review_key LIKE '%:1002'`)
      .first<{ review_id: string }>();
    expect(refreshedOff).not.toBeNull();
    expect(reconfirmation.components.flatMap((row) => row.components.map((button) => button.custom_id)))
      .toContain(custom(refreshedOff!.review_id));
    await request(
      interaction(custom(refreshedOff!.review_id), { id: "1004", message: { id: emergencyMessageId } }),
    );
    expect(await count()).toEqual({ n: 2 });
    const rollbackMessageId = "999999999";
    const rollback = await emergencyAt("rollback", a.candidate.candidateId, rollbackMessageId);
    await testEnv.USAGE_GUARD_DB.prepare("DELETE FROM usage_guard_state").run();
    await request(interaction(custom(rollback), { id: "1003", message: { id: rollbackMessageId } }));
    expect(await count()).toEqual({ n: 2 });
    const refreshedRollback = await db
      .prepare(`SELECT review_id FROM forecast_runtime_reviews
      WHERE action='rollback' AND review_key LIKE '%:1003'`)
      .first<{ review_id: string }>();
    expect(refreshedRollback).not.toBeNull();
    await request(
      interaction(custom(refreshedRollback!.review_id), {
        id: "1005",
        message: { id: rollbackMessageId },
      }),
    );
    expect(await count()).toEqual({ n: 3 });
    expect(
      await db.prepare("SELECT sequence,candidate_id FROM forecast_runtime_active").first(),
    ).toEqual({ sequence: 3, candidate_id: a.candidate.candidateId });
  });
  it("refreshes a stale emergency pointer without applying it, even when Cron is stopped", async () => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    const off = await emergencyAt("off");
    await request(interaction(custom(a.reviewId)));
    await testEnv.USAGE_GUARD_DB.prepare("UPDATE usage_guard_state SET action='hard_stop'").run();
    await request(interaction(custom(off), { id: "1002", message: { id: emergencyMessageId } }));
    expect(await count()).toEqual({ n: 1 });
    const next = await db
      .prepare(
        "SELECT review_id FROM forecast_runtime_reviews WHERE action='off' AND expected_sequence=1 AND review_key LIKE '%:1002'",
      )
      .first<{ review_id: string }>();
    expect(next).not.toBeNull();
    await request(
      interaction(custom(next!.review_id), { id: "1003", message: { id: emergencyMessageId } }),
    );
    expect(await count()).toEqual({ n: 2 });
    const reviewsBeforeReplay = await db
      .prepare("SELECT COUNT(*) n FROM forecast_runtime_reviews")
      .first();
    await request(
      interaction(custom(next!.review_id), { id: "1003", message: { id: emergencyMessageId } }),
    );
    expect(await db.prepare("SELECT COUNT(*) n FROM forecast_runtime_reviews").first()).toEqual(
      reviewsBeforeReplay,
    );
    expect(await count()).toEqual({ n: 2 });
    expect(await db.prepare("SELECT operation_id,sequence FROM forecast_runtime_activation_history WHERE review_id=?")
      .bind(next!.review_id).first()).toEqual({ operation_id: "1003", sequence: 2 });
  });
  it("retains committed outcome and durable result when Discord fails after DB commit", async () => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    let loseOriginalResponse = true;
    webhook.mockImplementation(async (url: string, init: RequestInit) => {
      if (loseOriginalResponse && url.endsWith("/messages/@original")) {
        loseOriginalResponse = false;
        throw new Error("connection lost");
      }
      return discordResponse(url, init);
    });
    expect(await (await request(interaction(custom(a.reviewId)))).json()).toEqual({
      type: 6,
    });
    expect(await count()).toEqual({ n: 1 });
    expect(
      await testEnv.STAGING_FORECAST_DB.prepare(
        "SELECT state FROM forecast_runtime_outbox WHERE kind='result'",
      ).first(),
    ).toEqual({ state: "pending" });
    vi.setSystemTime(TEST_NOW + 60_000);
    await request(interaction(custom(a.reviewId), { id: "1002" }));
    expect(await count()).toEqual({ n: 1 });
    const repaired = originalMessage();
    expect(repaired.components).toEqual([]);
    expect(await testEnv.STAGING_FORECAST_DB.prepare("SELECT operation_id,sequence FROM forecast_runtime_activation_history").first())
      .toEqual({ operation_id: "1001", sequence: 1 });
    expect(repaired.content).toContain("처리 시각: 10/07(수) 12:00");
    expect(repaired.content).not.toContain("반영 안 됨");
    expect(await testEnv.STAGING_FORECAST_DB.prepare("SELECT state FROM forecast_runtime_outbox WHERE kind='result'").first()).toEqual({ state: "sent" });
  });
  it.each(["winner-first", "loser-first"])("keeps one mutation and an ephemeral busy response under concurrent clicks: %s", async (order) => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      return { promise, release };
    };
    const enteredApply = gate(), allowApply = gate(), busyStarted = gate(), allowBusyResponse = gate();
    const realApply = publicationStore.applyPublicationCommand;
    const apply = vi.spyOn(publicationStore, "applyPublicationCommand").mockImplementation(async (...args) => {
      expect(args[1].interactionId).toBe("1001");
      enteredApply.release();
      await allowApply.promise;
      return realApply(...args);
    });
    webhook.mockImplementation(async (url: string, init: RequestInit) => {
      if (url.endsWith("/loser")) {
        expect(init.method).toBe("POST");
        expect(JSON.parse(String(init.body))).toMatchObject({ flags: 64, allowed_mentions: { parse: [] } });
        busyStarted.release();
        await allowBusyResponse.promise;
      }
      return discordResponse(url, init);
    });
    const winner = request(interaction(custom(a.reviewId), { id: "1001", token: "winner" }));
    let loser: Promise<Response> | undefined;
    try {
      await enteredApply.promise;
      loser = request(interaction(custom(a.reviewId), { id: "1002", token: "loser" }));
      await busyStarted.promise;
      if (order === "winner-first") {
        allowApply.release();
        await winner;
        allowBusyResponse.release();
      } else {
        allowBusyResponse.release();
        await loser;
        expect(await count()).toEqual({ n: 0 });
        allowApply.release();
      }
      const responses = await Promise.all([winner, loser]);
      for (const response of responses) expect(await response.json()).toEqual({ type: 6 });
      expect(apply).toHaveBeenCalledTimes(1);
      expect(await count()).toEqual({ n: 1 });
      expect(await testEnv.STAGING_FORECAST_DB.prepare("SELECT interaction_id,state FROM forecast_runtime_commands").all())
        .toMatchObject({ results: [{ interaction_id: "1001", state: "applied" }] });
      expect(webhook.mock.calls.some(([url]) => String(url).includes("/loser/messages/@original"))).toBe(false);
      const applied = originalMessage("winner");
      expect(applied.components).toEqual([]);
      expect(applied.content).toMatch(/처리 시각: \d\d\/\d\d\(.\) \d\d:\d\d/);
      expect(await testEnv.STAGING_FORECAST_DB.prepare("SELECT state FROM forecast_runtime_outbox WHERE kind='result'").first()).toEqual({ state: "sent" });
    } finally {
      allowApply.release();
      allowBusyResponse.release();
      await Promise.allSettled(loser ? [winner, loser] : [winner]);
      apply.mockRestore();
    }
  });
  it("returns signing failure to Discord while leaving the original review retryable", async () => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    for (const key of ["", "invalid"]) {
      const response = await request(interaction(custom(a.reviewId)), {
        FORECAST_PUBLICATION_SIGNING_KEY: key,
      });
      expect(await response.json()).toMatchObject({
        type: 4,
        data: {
          content: expect.stringContaining("게시 서명 키를 확인할 수 없어"),
        },
      });
      expect(await count()).toEqual({ n: 0 });
      expect(
        await testEnv.STAGING_FORECAST_DB.prepare(
          "SELECT COUNT(*) n FROM forecast_runtime_commands",
        ).first(),
      ).toEqual({ n: 0 });
    }
    expect(webhook).not.toHaveBeenCalled();
    await request(interaction(custom(a.reviewId)));
    expect(await count()).toEqual({ n: 1 });
  });
});

describe("stale activation re-confirmation is decided by the registered trigger token", () => {
  it.each(["publication_review_stale", "publication_review_expired", "runtime_activation_stale"])(
    "directs a passed approve request to the newest message: %s",
    async (code) => {
      const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
      const apply = vi
        .spyOn(publicationStore, "applyPublicationCommand")
        .mockRejectedValueOnce(new Error(code));
      try {
        await request(interaction(custom(a.reviewId), { id: "1901" }));
      } finally {
        apply.mockRestore();
      }
      const body = originalMessage();
      expect(body.content).toContain("최신 승인 요청을 확인하세요");
      expect(body.components).toEqual([]);
      expect(await count()).toEqual({ n: 0 });
    },
  );
  it.each([
    ["driver layout", "D1_ERROR: runtime_activation_stale: SQLITE_CONSTRAINT"],
    [
      "extended result code",
      "D1_ERROR: runtime_activation_stale: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)",
    ],
    [
      "prefixed variant",
      "Error: D1_ERROR: runtime_activation_stale: SQLITE_CONSTRAINT: SENTINEL_layout_9f3a",
    ],
  ])("re-confirms a stale activation whatever the %s of the trigger abort", async (_, message) => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    const off = await emergencyAt("off");
    await request(interaction(custom(a.reviewId)));
    const reviews = () =>
      db.prepare("SELECT COUNT(*) n FROM forecast_runtime_reviews").first<{ n: number }>();
    const before = await reviews();
    // The branch is decided by comparing the registered token against the message, not
    // by the exact shape the sanitizer recognises.
    const apply = vi
      .spyOn(publicationStore, "applyPublicationCommand")
      .mockRejectedValueOnce(new Error(message));
    try {
      await request(interaction(custom(off), { id: "1002", message: { id: emergencyMessageId } }));
    } finally {
      apply.mockRestore();
    }
    expect(await count()).toEqual({ n: 1 });
    expect(await reviews()).toEqual({ n: Number(before?.n) + 1 });
    const body = originalMessage();
    const refreshed = await db.prepare("SELECT review_id FROM forecast_runtime_reviews WHERE review_key LIKE '%:1002'")
      .first<{ review_id: string }>();
    expect(refreshed).not.toBeNull();
    expect(body.components.flatMap((row) => row.components.map((button) => button.custom_id))).toContain(custom(refreshed!.review_id));
    expect(JSON.stringify(body)).not.toContain("SENTINEL_layout_9f3a");
    expect(JSON.stringify(body)).not.toContain("D1_ERROR");
  });
  it("does not re-confirm when the token is only a fragment of an unregistered abort", async () => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    const off = await emergencyAt("off");
    await request(interaction(custom(a.reviewId)));
    const reviews = () =>
      db.prepare("SELECT COUNT(*) n FROM forecast_runtime_reviews").first<{ n: number }>();
    const before = await reviews();
    const apply = vi
      .spyOn(publicationStore, "applyPublicationCommand")
      .mockRejectedValueOnce(
        new Error("D1_ERROR: runtime_activation_stale_sentinel_9f3a: SQLITE_CONSTRAINT"),
      );
    try {
      await request(interaction(custom(off), { id: "1002", message: { id: emergencyMessageId } }));
    } finally {
      apply.mockRestore();
    }
    expect(await count()).toEqual({ n: 1 });
    expect(await reviews()).toEqual(before);
    const body = JSON.stringify(originalMessage());
    expect(body).toContain("게시 처리를 마치지 못했습니다");
    expect(body).not.toContain("sentinel_9f3a");
  });
});

describe("retryable publication failures preserve usable controls", () => {
  it.each([
    ["approve", "승인"],
    ["rollback", "되돌리기"],
    ["off", "끄기"],
  ] as const)("keeps the valid %s control and sanitized reason after failure", async (action, label) => {
    const db = testEnv.STAGING_FORECAST_DB;
    const a = await approvalReview(db);
    let reviewId = a.reviewId;
    if (action !== "approve") {
      await request(interaction(custom(a.reviewId), { id: "2100" }));
      reviewId = await emergencyAt(action, action === "rollback" ? a.candidate.candidateId : null);
    }
    const before = await count();
    const apply = vi
      .spyOn(publicationStore, "applyPublicationCommand")
      .mockRejectedValueOnce(new Error("publication_signing_key_unavailable"));
    try {
      await request(interaction(custom(reviewId), { id: "2101", message: { id: action === "approve" ? "666666666" : emergencyMessageId } }));
    } finally {
      apply.mockRestore();
    }
    const body = originalMessage();
    expect(body.content).toContain(label);
    expect(body.content).toContain("게시 처리를 마치지 못했습니다");
    expect(body.content).not.toContain("publication_signing_key_unavailable");
    expect(body.components.flatMap((row) => row.components.map((button) => button.custom_id))).toContain(custom(reviewId));
    expect(await count()).toEqual(before);
  });

  it("uses a generic failure title when the review cannot be read", async () => {
    const a = await approvalReview(testEnv.STAGING_FORECAST_DB);
    const read = vi
      .spyOn(publicationStore, "readReview")
      .mockRejectedValueOnce(new Error("publication_review_missing"));
    try {
      await request(interaction(custom(a.reviewId)));
    } finally {
      read.mockRestore();
    }
    const body = originalMessage();
    expect(body.content).toContain("승인 요청을 찾지 못했습니다");
    expect(body.components.flatMap((row) => row.components.map((button) => button.custom_id))).toContain(custom(a.reviewId));
    expect(await count()).toEqual({ n: 0 });
  });
});

it.each(["legacy-shared", "panel"] as const)("keeps the failed click reason accessible without overwriting latest %s state", async (location) => {
  const db = testEnv.STAGING_FORECAST_DB;
  const a = await approvalReview(db);
  await request(interaction(custom(a.reviewId), { id: "2200" }));
  const panel = await currentPanel();
  const reviewId = location === "legacy-shared"
    ? await emergencyAt("off", null, "666666666")
    : panel.actions.find((action) => action.action === "off")!.reviewId;
  const messageId = location === "legacy-shared" ? "666666666" : panelMessageId;
  const before = await db.prepare("SELECT sequence,candidate_id FROM forecast_runtime_active").first();
  const callsBefore = webhook.mock.calls.length;
  const apply = vi.spyOn(publicationStore, "applyPublicationCommand")
    .mockRejectedValueOnce(new Error("publication_signing_key_unavailable"));
  try {
    await request(interaction(custom(reviewId), { id: "2201", message: { id: messageId } }));
  } finally {
    apply.mockRestore();
  }
  expect(await db.prepare("SELECT sequence,candidate_id FROM forecast_runtime_active").first()).toEqual(before);
  expect(await count()).toEqual({ n: 1 });
  const calls = webhook.mock.calls.slice(callsBefore);
  const privateCalls = calls.filter(([url, init]) => String(url).endsWith(`/${testEnv.DISCORD_APPLICATION_ID}/test-token`) && init.method === "POST");
  expect(privateCalls).toHaveLength(1);
  const notice = JSON.parse(String(privateCalls[0]![1].body));
  expect(notice).toMatchObject({ flags: 64, allowed_mentions: { parse: [] } });
  expect(notice.content).toContain("게시 처리를 마치지 못했습니다");
  expect(notice.content).not.toContain("publication_signing_key_unavailable");
  expect(notice.content).toContain("끄기");
  expect(notice.content.length).toBeLessThanOrEqual(2000);
  const current = location === "panel" ? (await currentPanel()).body : originalMessage();
  expect(current.content).not.toMatch(/끄기 (?:처리됨|반영 완료)/);
  expect(current.components.flatMap((row) => row.components.map((button) => button.custom_id))).toContain(custom(reviewId));
  expect(calls.some(([url, init]) => String(url).includes("/channels/") && init.method === "POST")).toBe(false);
});
