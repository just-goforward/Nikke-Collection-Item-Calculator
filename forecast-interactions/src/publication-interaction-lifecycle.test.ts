import {
  applyD1Migrations,
  createExecutionContext,
  reset,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import {
  acquireEnvironmentLease,
  cleanupMessages,
  registerMessage,
  releaseEnvironmentLease,
  renderBoundReviewControls,
} from "../../shared/forecast-publication/presentation.ts";
import * as store from "../../shared/forecast-publication/store.ts";
import { TEST_PUBLICATION_COVERAGE } from "../../shared/forecast-publication/test-coverage.ts";
import {
  approvalReview,
  migratePublicationDb,
  TEST_NOW,
} from "../../shared/forecast-publication/test-fixtures.ts";
import { encodeBase64 } from "../../shared/forecastPublication.ts";
import { executeTestSql } from "../../shared/testD1Sql.ts";
import usageSchema from "../../usage-guard/schema.sql?raw";
import type { InteractionRouterEnv } from "./types.ts";
import { createInteractionWorker } from "./worker.ts";

const worker = createInteractionWorker(TEST_PUBLICATION_COVERAGE);
const address = { environment: "staging" as const, channelId: "333333333", messageId: "666666666" };
const cleanupOptions = { environment: "staging" as const, channelId: address.channelId, botToken: "fixture", enabled: true };
type Gate = { promise: Promise<void>; release: () => void };
type PendingClick = { response: Response; completion: Promise<unknown> };
type MessageBody = {
  content: string;
  components?: { type: number; components: { custom_id?: string; label: string; style: number }[] }[];
  flags?: number;
  allowed_mentions: { parse: string[] };
};
let testEnv: InteractionRouterEnv;
let db: D1Database;
let discordKey: CryptoKeyPair;
let outbound: Mock<(url: string, init: RequestInit) => Promise<Response>>;

beforeEach(async () => {
  await reset();
  vi.setSystemTime(TEST_NOW);
  testEnv = { ...env } as unknown as InteractionRouterEnv;
  db = testEnv.STAGING_FORECAST_DB;
  await migratePublicationDb(db, applyD1Migrations);
  await executeTestSql(testEnv.USAGE_GUARD_DB, usageSchema, applyD1Migrations);
  await testEnv.USAGE_GUARD_DB.prepare(`INSERT INTO usage_guard_state
    (singleton_id,action,observed_at,period_start,period_end,evidence_json,evidence_hash,
    current_percent,projected_percent,governing_metric,normal_streak,release_pending,updated_at)
    VALUES(1,'normal',?,'2026-10-01T00:00:00.000Z','2026-11-01T00:00:00.000Z','{}',?,0,0,'workerRequests',2,0,?)`)
    .bind(new Date(TEST_NOW).toISOString(), "0".repeat(64), new Date(TEST_NOW).toISOString())
    .run();
  discordKey = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  testEnv.DISCORD_PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", discordKey.publicKey));
  const signing = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  testEnv.FORECAST_PUBLICATION_SIGNING_KEY = encodeBase64(
    new Uint8Array(await crypto.subtle.exportKey("pkcs8", signing.privateKey)),
  );
  // Every request, including cleanup's bot PATCH, terminates in this local stub.
  outbound = vi.fn(async () => Response.json({ id: address.messageId }));
  vi.stubGlobal("fetch", outbound);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function custom(reviewId: string) {
  return `forecast_publish:staging:${reviewId}`;
}
function input(reviewId: string, interactionId: string, messageId = address.messageId): store.CommandInput {
  return { ...address, reviewId, interactionId, messageId, actorId: testEnv.DISCORD_FORECAST_APPROVER_USER_ID };
}
// This package targets ES2023, which does not expose Promise.withResolvers.
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
async function reach(entered: Gate, completion: Promise<unknown>) {
  await Promise.race([
    entered.promise,
    completion.then(() => { throw new Error("interaction_finished_before_expected_gate"); }),
  ]);
}

// The shared request helper drains waitUntil before returning; these races need to
// inspect the type-6 response while the separately drained background work is held.
async function click(
  reviewId: string,
  interactionId: string,
  messageId = address.messageId,
  handler = worker,
) {
  const body = JSON.stringify({
    id: interactionId,
    application_id: testEnv.DISCORD_APPLICATION_ID,
    token: `token-${interactionId}`,
    type: 3,
    guild_id: testEnv.DISCORD_GUILD_ID,
    channel_id: testEnv.DISCORD_APPROVAL_CHANNEL_ID,
    member: { user: { id: testEnv.DISCORD_FORECAST_APPROVER_USER_ID } },
    message: { id: messageId },
    data: { custom_id: custom(reviewId), component_type: 2 },
  });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const signature = await crypto.subtle.sign(
    "Ed25519", discordKey.privateKey, new TextEncoder().encode(timestamp + body),
  );
  const context = createExecutionContext();
  const response = await handler.fetch(new Request("https://router.test/discord/interactions", {
    method: "POST", body,
    headers: { "x-signature-ed25519": hex(signature), "x-signature-timestamp": timestamp },
  }), testEnv, context);
  return { response, completion: waitOnExecutionContext(context) };
}
function bodyAt(index: number): MessageBody {
  return JSON.parse(String(outbound.mock.calls[index]![1].body)) as MessageBody;
}
function controlIds(body: MessageBody) {
  return (body.components ?? []).flatMap((row) => row.components.flatMap((button) =>
    button.custom_id === undefined ? [] : [button.custom_id]));
}
function binding(reviewId: string) {
  return db.prepare("SELECT * FROM forecast_runtime_outbox WHERE kind='review' AND review_id=?")
    .bind(reviewId).first();
}
function publicationState() {
  return db.prepare(`SELECT sequence,candidate_id,signed_pointer_json,
    (SELECT COUNT(*) FROM forecast_runtime_approvals) approvals,
    (SELECT COUNT(*) FROM forecast_runtime_activation_history) activations
    FROM forecast_runtime_active WHERE environment='staging'`).first();
}
async function messageState(messageId: string) {
  return db.prepare(`SELECT state,close_reason,replacement_review_id FROM forecast_runtime_message_lifecycle
    WHERE environment=? AND channel_id=? AND message_id=?`)
    .bind(address.environment, address.channelId, messageId).first();
}

it("retains the bound approve control after retryable Usage Guard and candidate-gate failures, then applies a fresh click", async () => {
  const review = await approvalReview(db);
  const before = await publicationState();
  const sent = await binding(review.reviewId);
  const failures = [
    { id: "4101", action: "hard_stop", handler: worker, code: "telemetry_budget_disabled", reason: "사용량 한도" },
    { id: "4102", action: "normal", handler: createInteractionWorker([]), code: "publication_evidence_uncovered", reason: "승인할 근거 자료가 부족" },
  ];
  for (const [index, failure] of failures.entries()) {
    await testEnv.USAGE_GUARD_DB.prepare("UPDATE usage_guard_state SET action=?").bind(failure.action).run();
    const pending = await click(review.reviewId, failure.id, address.messageId, failure.handler);
    expect(await pending.response.json()).toEqual({ type: 6 });
    await pending.completion;
    const calls = outbound.mock.calls.slice(index * 2);
    expect(calls).toHaveLength(2);
    const original = calls.find(([url]) => url.endsWith("/messages/@original"))!;
    expect(original[0]).toBe(
      `https://discord.com/api/v10/webhooks/${testEnv.DISCORD_APPLICATION_ID}/token-${failure.id}/messages/@original`,
    );
    expect(original[1].method).toBe("PATCH");
    const notice = calls.find(([, init]) => init.method === "POST")!;
    expect(JSON.parse(String(notice[1].body))).toMatchObject({
      flags: 64, allowed_mentions: { parse: [] },
    });
    const body = JSON.parse(String(original[1].body)) as MessageBody;
    expect(body.content).toContain(failure.reason);
    expect(body.content).toContain("다시 시도");
    expect(body.content).toContain("아직 사이트 내용은 바뀌지 않았습니다");
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(controlIds(body)).toEqual([custom(review.reviewId)]);
    expect(body.components).toEqual(await renderBoundReviewControls(db, address, Date.now()));
    expect(await publicationState()).toEqual(before);
    expect(await binding(review.reviewId)).toEqual(sent);
    expect(await messageState(address.messageId)).toEqual({ state: "open", close_reason: null, replacement_review_id: null });
    expect(await db.prepare("SELECT state,error_code FROM forecast_runtime_commands WHERE interaction_id=?")
      .bind(failure.id).first()).toEqual({ state: "failed", error_code: failure.code });
    await expect(store.readReview(db, input(review.reviewId, "4103"))).resolves.toMatchObject({ review_id: review.reviewId });
  }
  const retry = await click(review.reviewId, "4103");
  expect(await retry.response.json()).toEqual({ type: 6 });
  await retry.completion;
  expect(await publicationState()).toMatchObject({ sequence: 1, candidate_id: review.candidate.candidateId, approvals: 1, activations: 1 });
  expect(await db.prepare("SELECT state,result_sequence FROM forecast_runtime_commands WHERE interaction_id='4103'").first())
    .toEqual({ state: "applied", result_sequence: 1 });
  expect(await binding(review.reviewId)).toEqual(sent);
  expect(outbound).toHaveBeenCalledTimes(5);
  expect(controlIds(bodyAt(4))).toEqual([]);
});

it("defers a signed click under an occupied environment lease without mutations or original PATCH and sends an ephemeral retry", async () => {
  const review = await approvalReview(db);
  const before = await publicationState();
  const sent = await binding(review.reviewId);
  const held = await acquireEnvironmentLease(db, address.environment, Date.now());
  if (!held) throw new Error("fixture_lease_busy");
  const entered = gate(), release = gate();
  outbound.mockImplementation(async () => {
    entered.release();
    await release.promise;
    return Response.json({ id: "777777777" });
  });
  let pending: PendingClick | undefined;
  try {
    pending = await click(review.reviewId, "4201");
    expect(await pending.response.json()).toEqual({ type: 6 });
    await reach(entered, pending.completion);
    // The followup has not completed, but Discord already received the defer.
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(outbound.mock.calls[0]![0]).toBe(
      `https://discord.com/api/v10/webhooks/${testEnv.DISCORD_APPLICATION_ID}/token-4201`,
    );
    expect(outbound.mock.calls[0]![1].method).toBe("POST");
    const body = bodyAt(0);
    expect(body.flags).toBe(64);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.content).toContain("같은 버튼을 다시");
    expect(await publicationState()).toEqual(before);
    expect(await db.prepare("SELECT COUNT(*) n FROM forecast_runtime_commands").first()).toEqual({ n: 0 });
    expect(await binding(review.reviewId)).toEqual(sent);
    expect(await messageState(address.messageId)).toEqual({ state: "open", close_reason: null, replacement_review_id: null });
    expect(await db.prepare("SELECT lease_token FROM forecast_runtime_panels WHERE environment='staging'").first())
      .toEqual({ lease_token: held.token });
    release.release();
    await pending.completion;
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT COUNT(*) n FROM forecast_runtime_commands").first()).toEqual({ n: 0 });
    expect(await publicationState()).toEqual(before);
    expect(await binding(review.reviewId)).toEqual(sent);
  } finally {
    release.release();
    if (pending) await pending.completion;
    await releaseEnvironmentLease(db, held);
  }
});

it("fences stale emergency reconfirmation creation, binding and PATCH against cleanup without closing a valid control or auto-applying", async () => {
  const approval = await approvalReview(db);
  const staleMessageId = "888888888", validMessageId = "999999999";
  async function offReview(messageId: string, interactionId: string) {
    const reviewId = await store.createReview(db, await store.readActive(db, "staging"), "off", null, null, Date.now(), interactionId);
    await store.bindDirectReviewMessage(db, { reviewId, interactionId, messageId, channelId: address.channelId });
    await registerMessage(db, { ...address, messageId, kind: "review" }, Date.now());
    return reviewId;
  }
  const stale = await offReview(staleMessageId, "4300");
  await store.applyPublicationCommand(db, input(approval.reviewId, "4301"), {
    privateKey: testEnv.FORECAST_PUBLICATION_SIGNING_KEY!, keyId: testEnv.FORECAST_PUBLICATION_KEY_ID,
  }, TEST_NOW, undefined, TEST_PUBLICATION_COVERAGE);
  const valid = await offReview(validMessageId, "4302");
  const before = await publicationState();
  const staleSent = await binding(stale), validSent = await binding(valid);
  // A cleaner that resumes with this relinquished token must not cross the new owner's fence.
  const retired = await acquireEnvironmentLease(db, "staging", Date.now());
  if (!retired) throw new Error("fixture_lease_busy");
  await releaseEnvironmentLease(db, retired);

  const creating = gate(), createAllowed = gate();
  const bindingStarted = gate(), bindAllowed = gate();
  const patchStarted = gate(), patchAllowed = gate();
  const realCreate = store.createReview, realBind = store.bindDirectReviewMessage;
  let fresh: string | undefined;
  const create = vi.spyOn(store, "createReview").mockImplementation(async (...args) => {
    if (args[6] === "4303") {
      creating.release();
      await createAllowed.promise;
    }
    const id = await realCreate(...args);
    if (args[6] === "4303") fresh = id;
    return id;
  });
  const bind = vi.spyOn(store, "bindDirectReviewMessage").mockImplementation(async (...args) => {
    if (args[1].interactionId === "4303") {
      bindingStarted.release();
      await bindAllowed.promise;
    }
    return realBind(...args);
  });
  outbound.mockImplementation(async (url) => {
    if (url.endsWith("/messages/@original")) {
      patchStarted.release();
      await patchAllowed.promise;
    }
    return Response.json({ id: staleMessageId });
  });
  async function blockedCleanup() {
    expect(await acquireEnvironmentLease(db, "staging", Date.now())).toBeNull();
    expect(await cleanupMessages(db, cleanupOptions, Date.now(), retired!)).toBe(0);
    for (const messageId of [staleMessageId, validMessageId])
      expect(await messageState(messageId)).toEqual({ state: "open", close_reason: null, replacement_review_id: null });
    expect(await binding(stale)).toEqual(staleSent);
    expect(await binding(valid)).toEqual(validSent);
    await expect(store.readReview(db, input(valid, "4399", validMessageId))).resolves.toMatchObject({ expected_sequence: 1 });
    expect(await publicationState()).toEqual(before);
  }
  let pending: PendingClick | undefined;
  try {
    pending = await click(stale, "4303", staleMessageId);
    expect(await pending.response.json()).toEqual({ type: 6 });
    await reach(creating, pending.completion);
    expect(fresh).toBeUndefined();
    await blockedCleanup();
    expect(outbound).not.toHaveBeenCalled();

    createAllowed.release();
    await reach(bindingStarted, pending.completion);
    expect(fresh).toMatch(/^[0-9a-f]{32}$/);
    expect(fresh).not.toBe(stale);
    expect(fresh).not.toBe(valid);
    expect(await binding(fresh!)).toMatchObject({ state: "sending", message_id: null, channel_id: null, lease_token: "4303" });
    await expect(store.readReview(db, input(fresh!, "4399", staleMessageId))).rejects.toThrow("publication_review_binding");
    await blockedCleanup();
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(outbound.mock.calls[0]![1].method).toBe("POST");
    expect(bodyAt(0)).toMatchObject({ flags: 64, allowed_mentions: { parse: [] } });
    expect(controlIds(bodyAt(0))).toEqual([]);

    bindAllowed.release();
    await reach(patchStarted, pending.completion);
    expect(outbound).toHaveBeenCalledTimes(2);
    expect(outbound.mock.calls[1]![0]).toBe(
      `https://discord.com/api/v10/webhooks/${testEnv.DISCORD_APPLICATION_ID}/token-4303/messages/@original`,
    );
    expect(outbound.mock.calls[1]![1].method).toBe("PATCH");
    // Observe real D1 while the HTTP response is held: no unbound control is exposed.
    expect(await binding(fresh!)).toMatchObject({ state: "sent", message_id: staleMessageId, channel_id: address.channelId, lease_token: null, lease_until: null });
    await expect(store.readReview(db, input(fresh!, "4399", staleMessageId))).resolves.toMatchObject({
      action: "off", expected_sequence: 1, previous_candidate_id: approval.candidate.candidateId,
    });
    const body = bodyAt(1);
    expect(controlIds(body)).toEqual([custom(fresh!)]);
    expect(body.content).toContain("반영하지 않았습니다");
    expect(body.content).toContain("다시 확인");
    expect(body.components?.[0]?.components[0]?.label).toBe("끄기 (스테이징)");
    expect(body.allowed_mentions).toEqual({ parse: [] });
    await blockedCleanup();
    expect(outbound).toHaveBeenCalledTimes(2);
    patchAllowed.release();
    await pending.completion;
  } finally {
    createAllowed.release(); bindAllowed.release(); patchAllowed.release();
    if (pending) await pending.completion;
    create.mockRestore(); bind.mockRestore();
  }
  expect(await db.prepare("SELECT state,error_code FROM forecast_runtime_commands WHERE interaction_id='4303'").first())
    .toEqual({ state: "failed", error_code: "publication_review_stale" });
  // Once the interaction releases ownership, real cleanup can fold the processed
  // approval, but neither an independent valid emergency nor the fresh confirmation.
  const cleaner = await acquireEnvironmentLease(db, "staging", Date.now());
  if (!cleaner) throw new Error("interaction_did_not_release_environment_lease");
  try {
    expect(await cleanupMessages(db, cleanupOptions, Date.now(), cleaner)).toBe(1);
  } finally {
    await releaseEnvironmentLease(db, cleaner);
  }
  expect(outbound).toHaveBeenCalledTimes(3);
  expect(outbound.mock.calls[2]![0]).toBe(`https://discord.com/api/v10/channels/${address.channelId}/messages/${address.messageId}`);
  expect(controlIds(bodyAt(2))).toEqual([]);
  for (const messageId of [staleMessageId, validMessageId])
    expect(await messageState(messageId)).toEqual({ state: "open", close_reason: null, replacement_review_id: null });
  expect(await renderBoundReviewControls(db, { ...address, messageId: staleMessageId }, Date.now())).toEqual(bodyAt(1).components);
  expect(await binding(stale)).toEqual(staleSent);
  expect(await binding(valid)).toEqual(validSent);
  expect(await publicationState()).toEqual(before);
});
