import { readBoundedText } from "../../shared/boundedHttp.ts";
import {
  CERTIFIED_EVIDENCE_COVERAGE,
  type CertifiedEvidenceCoverage,
} from "../../shared/certifiedEvidenceCoverage.ts";
import {
  parseDiscordInteraction,
  readVerifiedDiscordBody,
} from "../../shared/discordInteraction.ts";
import { errorCode, isD1TriggerAbort } from "../../shared/errorCodes.ts";
import {
  applyPublicationCommand,
  bindDirectReviewMessage,
  type CommandInput,
  candidateCoverageError,
  createReview,
  type ReviewRow,
  readActive,
  readReview,
  readSealedCandidate,
} from "../../shared/forecast-publication/store.ts";
import {
  acquireEnvironmentLease, dirtyMessage, registerMessage, releaseEnvironmentLease,
  renderBoundReviewControls, renewEnvironmentLease, syncPublicationPanel, withMessageEdit, type EnvironmentLease,
} from "../../shared/forecast-publication/presentation.ts";
import { importPublicationSigningKey } from "../../shared/forecastPublication.ts";
import { kstLabel } from "../../shared/kst.ts";
import { actionName, environmentName, publicationButtonLabel, publicationResultContent } from "../../shared/forecastDiscordComponents.ts";
import { assertUsageAllowed, UsageGuardError } from "../../shared/usageGuard.ts";
import type { InteractionRouterEnv } from "./types.ts";
import { handleV2Interaction } from "./v2-interactions.ts";

/** Discord's signature is already verified here; an unparseable body is an expected
 * 400 client error, so the parse outcome is returned explicitly instead of swallowed. */
function parseSignedJson(body: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(body) as unknown };
  } catch {
    return null;
  }
}

/** The deployed export below closes over the real registry, never request/env data. */
export const createInteractionWorker = (
  coverage: readonly CertifiedEvidenceCoverage[] = CERTIFIED_EVIDENCE_COVERAGE,
) =>
  ({
    async fetch(request: Request, env, context) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/health") {
        return health(env);
      }
      if (request.method !== "POST" || url.pathname !== "/discord/interactions")
        return new Response("Not found", { status: 404 });
      const body = await readVerifiedDiscordBody(request, env.DISCORD_PUBLIC_KEY, Date.now());
      if (body instanceof Response) return body;
      // The shared legacy parser intentionally accepts buttons only; route signed
      // v2 modal submissions here without broadening legacy interaction support.
      const signedBody = parseSignedJson(body);
      if (!signedBody) return new Response("Invalid JSON", { status: 400 });
      const v2 = signedBody.value as Parameters<typeof handleV2Interaction>[0];
      if (typeof v2?.data?.custom_id === "string" && /^fv2m?:/.test(v2.data.custom_id))
        return handleV2Interaction(v2, env, context);
      const interaction = parseDiscordInteraction(body, env.DISCORD_APPLICATION_ID);
      if (interaction instanceof Response) return interaction;
      if (interaction.type === 1) return reply({ type: 1 });
      const customId = interaction.data?.custom_id;
      if (
        env.FORECAST_ENVIRONMENT === "staging" &&
        typeof customId === "string" &&
        /^(forecast_publish:production:|forecast_manual_production_)/.test(customId)
      )
        return ephemeral(
          "여기서는 운영 예보를 변경할 수 없습니다. 반영된 내용은 없습니다.",
        );
      if (typeof customId !== "string" || !customId.startsWith("forecast_publish:"))
        return ephemeral("이전 게시 버튼은 사용할 수 없습니다. 최신 승인 요청을 확인하세요.");
      if (
        interaction.guild_id !== env.DISCORD_GUILD_ID ||
        interaction.member?.user?.id !== env.DISCORD_FORECAST_APPROVER_USER_ID
      )
        return ephemeral("예보 게시 권한이 없습니다.");
      if (interaction.channel_id !== env.DISCORD_APPROVAL_CHANNEL_ID)
        return ephemeral("지정된 예보 승인 채널에서 눌러 주세요.");
      const match = /^forecast_publish:(staging|production):([0-9a-f]{32})$/.exec(customId);
      const message = Reflect.get(interaction, "message") as { id?: unknown } | undefined;
      if (
        !match ||
        typeof interaction.id !== "string" ||
        !/^\d{1,24}$/.test(interaction.id) ||
        typeof message?.id !== "string" ||
        !/^\d{6,24}$/.test(message.id) ||
        typeof interaction.token !== "string" ||
        !/^[A-Za-z0-9._-]{1,512}$/.test(interaction.token)
      )
        return ephemeral("유효하지 않은 게시 버튼입니다.");
      const environment = match[1] as "staging" | "production";
      const db = environment === "staging" ? env.STAGING_FORECAST_DB : env.PRODUCTION_FORECAST_DB;
      if (!db)
        return ephemeral(
          `여기서는 ${environmentName(environment)} 예보를 변경할 수 없습니다.`,
        );
      if (
        environment === "production"
          ? env.PRODUCTION_PUBLICATION_MODE !== "enabled" ||
            env.PRODUCTION_MUTATIONS_ENABLED !== "true"
          : env.STAGING_PUBLICATION_MODE !== "enabled"
      )
        return ephemeral(`${environmentName(environment)} 게시가 꺼져 있어 반영하지 않았습니다.`);
      if (!(await publicationKeyAvailable(env)))
        return ephemeral(
          `${environmentName(environment)} 게시 서명 키를 확인할 수 없어 반영하지 않았습니다.`,
        );
      const input: CommandInput = {
        environment,
        reviewId: match[2]!,
        interactionId: interaction.id,
        actorId: env.DISCORD_FORECAST_APPROVER_USER_ID,
        channelId: env.DISCORD_APPROVAL_CHANNEL_ID,
        messageId: message.id,
      };
      // Edit the clicked review, never create a completion message.
      const originalContent = Reflect.get(message, "content");
      context.waitUntil(complete(env, db, input, interaction.token, coverage,
        typeof originalContent === "string" && originalContent.length <= 2000 ? originalContent : ""));
      return reply({ type: 6 });
    },
  }) satisfies ExportedHandler<InteractionRouterEnv>;
export default createInteractionWorker();

async function complete(
  env: InteractionRouterEnv,
  db: D1Database,
  input: CommandInput,
  token: string,
  coverage: readonly CertifiedEvidenceCoverage[],
  originalContent: string,
) {
  const address = { environment: input.environment, channelId: input.channelId, messageId: input.messageId };
  let lease: EnvironmentLease | null = null;
  try {
    const binding = await db.prepare(`SELECT 1 FROM forecast_runtime_outbox
      WHERE kind='review' AND review_id=? AND environment=? AND state='sent' AND channel_id=? AND message_id=?`)
      .bind(input.reviewId, input.environment, input.channelId, input.messageId).first();
    if (!binding) return;
    await registerMessage(db, { ...address, kind: "review" }, Date.now());
    await dirtyMessage(db, address, Date.now());
    lease = await acquireEnvironmentLease(db, input.environment, Date.now());
    if (!lease) {
      await publicationFollowup(env, token, "현재 상태를 갱신 중입니다. 잠시 후 같은 버튼을 다시 눌러 주세요.");
      return;
    }
  let message: PublicationResponse;
  let review: ReviewRow | undefined;
  try {
    review = await readReview(db, input);
    // A fresh Discord click has a new interaction ID. Resolve the bound review's
    // durable outcome before expiry/CAS checks; never treat it as a new mutation.
    const previous = await appliedReviewOperation(db, input);
    if (previous) input = { ...input, interactionId: previous.operation_id };
    message = await publicationResponse(env, db, input, review, coverage, lease);
    if (!message.outcome) {
      const block = /(?:^|\n)\*\*바뀌는 내용\*\*\n([\s\S]*?)(?=\n(?:\*\*|👉|⏰|-#)|$)/.exec(originalContent)?.[1];
      if (block) message.detail = `**반영된 내용**\n${block.trim()}`;
      else if (!previous) message.detail = "";
    }
  } catch (error) {
    message = {
      content: publicationFailedContent(errorCode(error, "publication"), review?.action),
      outcome: "failed",
    };
  }
  // A panel or a legacy shared message must render latest state, not a stale response.
  // Keep this click's failure/reconfirmation reason privately accessible as well.
  if (message.outcome) await publicationFollowup(env, token,
    message.directReviewIds?.length ? `${message.content}\n재확인 버튼은 원래 메시지에서 사용해 주세요.` : message.content);
  await deliverPublicationResponse(env, db, input, token, message, coverage, lease);
  } catch (error) {
    console.warn(JSON.stringify({ event: "publication_discord_response_failed", interactionId: input.interactionId, code: errorCode(error, "publication") }));
  } finally {
    if (lease) await releaseEnvironmentLease(db, lease);
  }
}

async function publicationFollowup(env: InteractionRouterEnv, token: string, content: string) {
  try {
    const response = await fetch(`https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${encodeURIComponent(token)}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: content.slice(0, 2000), flags: 64, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(8000),
    });
    await readBoundedText(response, 16_384, "publication_discord_response_too_large");
    if (!response.ok) throw new Error("publication_discord_response_failed");
  } catch (error) {
    console.warn(JSON.stringify({ event: "publication_followup_failed", code: errorCode(error, "publication") }));
  }
}

type PublicationResponse = {
  content: string;
  detail?: string;
  directReviewIds?: string[];
  components?: object[];
  outcome?: "failed" | "not_applied";
};

function appliedReviewOperation(db: D1Database, input: CommandInput) {
  return db.prepare(`SELECT operation_id FROM forecast_runtime_activation_history
    WHERE review_id=? AND environment=?`)
    .bind(input.reviewId, input.environment).first<{ operation_id: string }>();
}

async function publicationResponse(
  env: InteractionRouterEnv,
  db: D1Database,
  input: CommandInput,
  review: ReviewRow,
  coverage: readonly CertifiedEvidenceCoverage[],
  lease: EnvironmentLease,
): Promise<PublicationResponse> {
  const now = Date.now();
  if (!await renewEnvironmentLease(db, lease, now)) throw new Error("publication_delivery_lease_lost");
  let result: { sequence: number; duplicate: boolean };
  try {
    // Applied command lookup precedes expiry, quota and pointer checks: replay must return
    // its original outcome even after a later publication or Usage Guard stop.
    result = await applyPublicationCommand(
      db,
      input,
      {
        privateKey: env.FORECAST_PUBLICATION_SIGNING_KEY ?? "",
        keyId: env.FORECAST_PUBLICATION_KEY_ID,
      },
      now,
      () =>
        assertUsageAllowed(
          env.USAGE_GUARD_DB,
          input.environment === "staging" ? "staging_automation" : "production_forecast_automation",
        ),
      coverage,
    );
  } catch (error) {
    // `runtime_activation_stale` is a D1 trigger abort. The branch compares the registered
    // token against the driver message (whole word, any layout) instead of depending on
    // the exact shape the sanitizer recognises; what is rendered is a registered code
    // either way, never text read out of the message.
    const code = isD1TriggerAbort(error, "runtime_activation_stale")
      ? "runtime_activation_stale"
      : errorCode(error, "publication");
    if (
      ![
        "publication_review_expired",
        "publication_review_stale",
        "runtime_activation_stale",
      ].includes(code)
    )
      throw error;
    // Both clicks can pass the initial history check before either commits.
    // Recover only this already-bound review's winner, then replay its command
    // through the existing request-hash/binding checks. Propagate the winner ID
    // to timestamp rendering and durable delivery bookkeeping in complete().
    const winner = await appliedReviewOperation(db, input);
    if (winner && winner.operation_id !== input.interactionId) {
      input.interactionId = winner.operation_id;
      return publicationResponse(env, db, input, review, coverage, lease);
    }
    if (review.action === "approve")
      return {
        outcome: "not_applied",
        components: [],
        content: publicationNotAppliedContent(
          "이미 지난 승인 요청입니다. 만료되었거나 다른 요청이 먼저 반영되었습니다",
        ),
      };
    if (review.action === "rollback") {
      const target = await readSealedCandidate(db, review.candidate_id!);
      if (candidateCoverageError(target.candidate, coverage))
        return {
          outcome: "not_applied",
          components: [],
          content: publicationNotAppliedContent(
            "이전 후보의 근거 자료가 부족해 되돌릴 수 없습니다",
          ),
        };
    }
    const active = await readActive(db, input.environment);
    // Explicit second confirmation, never an automatic stale emergency mutation. This
    // refresh is human-triggered and works even when Usage Guard has stopped the Cron.
    if (!await renewEnvironmentLease(db, lease, Date.now())) throw new Error("publication_delivery_lease_lost");
    const refreshedReviewId = await createReview(
      db,
      active,
      review.action,
      review.candidate_id,
      review.payload_hash,
      now,
      input.interactionId,
    );
    const confirmation = await emergencyConfirmation(
      db,
      [refreshedReviewId],
      publicationStaleContent(input.environment, review.action),
    );
    return { ...confirmation, outcome: "not_applied" };
  }
  const content = publicationResultContent({
    environment: input.environment,
    action: review.action,
    sequence: result.sequence,
    candidate_id: review.candidate_id,
  });
  return { content, components: [] };
}

function publicationFailedContent(code: string, action?: ReviewRow["action"]) {
  const reason = code === "publication_review_missing" ? "승인 요청을 찾지 못했습니다."
    : code === "telemetry_budget_disabled" ? "사용량 한도로 게시가 일시 중지되었습니다."
    : code === "publication_evidence_uncovered" ? "이 예보를 승인할 근거 자료가 부족합니다."
    : code === "publication_signing_key_unavailable" ? "게시 서명 키를 확인할 수 없습니다." : "게시 처리를 마치지 못했습니다.";
  return `**${action ? `${actionName(action)} ` : ""}처리 실패** · ${reason}\n아직 사이트 내용은 바뀌지 않았습니다.\n👉 **지금 할 일** 최신 요청을 확인하고 다시 시도하세요.`;
}

function publicationNotAppliedContent(reason: string) {
  return `**반영 안 됨** · ${reason}.\n👉 **지금 할 일** 최신 승인 요청을 확인하세요.`;
}

function publicationStaleContent(environment: string, action: string) {
  return `**${environmentName(environment)} 예보 ${actionName(action)} 다시 확인**\n이전 요청은 만료되었거나 현재 예보와 달라 반영하지 않았습니다.`;
}

async function emergencyConfirmation(
  db: D1Database,
  reviewIds: string[],
  content: string,
): Promise<PublicationResponse> {
  const details: string[] = [];
  const buttons: object[] = [];
  for (const reviewId of reviewIds) {
    const review = await db
      .prepare("SELECT * FROM forecast_runtime_reviews WHERE review_id=?")
      .bind(reviewId)
      .first<ReviewRow>();
    if (!review) throw new Error("publication_review_missing");
    const label = publicationButtonLabel(review.action, review.environment);
    const consequence = review.action === "off" ? "예보가 꺼집니다" : "이전 후보로 되돌아갑니다";
    details.push(
      `누르면 ${consequence}.\n👉 **지금 할 일** 계속하려면 [${label}]을 누르세요.` +
        `\n⏰ 만료 ${kstLabel(new Date(review.expires_at).toISOString())} · 누르지 않으면 현재 예보를 유지합니다.`,
    );
    buttons.push({
      type: 2,
      style: 4,
      label,
      custom_id: `forecast_publish:${review.environment}:${reviewId}`,
    });
  }
  return {
    directReviewIds: reviewIds,
    content: `${content}\n${details.join("\n\n")}`,
    components: [{ type: 1, components: buttons }],
  };
}


async function deliverPublicationResponse(
  env: InteractionRouterEnv,
  db: D1Database,
  input: CommandInput,
  token: string,
  { content, directReviewIds, components, outcome, detail }: PublicationResponse,
  coverage: readonly CertifiedEvidenceCoverage[],
  lease: EnvironmentLease,
) {
  const address = { environment: input.environment, channelId: input.channelId, messageId: input.messageId };
  try {
    if (!await renewEnvironmentLease(db, lease, Date.now())) {
      if (!outcome) await publicationFollowup(env, token, "현재 상태를 갱신 중입니다. 잠시 후 같은 버튼을 다시 눌러 주세요.");
      return;
    }
    // Refresh creation and this binding share the environment lease with cleanup.
    for (const reviewId of directReviewIds ?? []) await bindDirectReviewMessage(db, {
      reviewId, interactionId: input.interactionId, messageId: input.messageId, channelId: input.channelId,
    });
    await dirtyMessage(db, address, Date.now());
    const applied = await appliedReviewOperation(db, input);
    if (applied) {
      try {
        await syncPublicationPanel(db, {
          environment: input.environment, channelId: input.channelId,
          ...(env.DISCORD_BOT_TOKEN === undefined ? {} : { botToken: env.DISCORD_BOT_TOKEN }), enabled: true,
        }, Date.now(), lease, coverage);
      } catch (error) {
        console.warn(JSON.stringify({ event: "publication_panel_sync_failed", code: errorCode(error, "publication") }));
      }
    }
    const delivered = await withMessageEdit(db, address, Date.now(), async () => ({
      content, components: components ?? await renderBoundReviewControls(db, address, Date.now()), allowed_mentions: { parse: [] },
    }), (message) => fetch(
      `https://discord.com/api/v10/webhooks/${env.DISCORD_APPLICATION_ID}/${encodeURIComponent(token)}/messages/@original`,
      {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify(message), signal: AbortSignal.timeout(8_000),
      },
    ), lease, detail === undefined ? undefined : { reviewId: input.reviewId, text: detail });
    if (!delivered) return;
    await db.prepare(`UPDATE forecast_runtime_outbox SET state='sent',message_id=?,channel_id=?,
      lease_token=NULL,lease_until=NULL,error_code=NULL
      WHERE kind='result' AND operation_id=? AND state='pending'`)
      .bind(input.messageId, input.channelId, input.interactionId).run();
  } catch (error) {
    console.warn(JSON.stringify({
      event: "publication_discord_response_failed", interactionId: input.interactionId,
      code: errorCode(error, "publication"),
    }));
  }
}

function reply(value: object) {
  return Response.json(value, { headers: { "cache-control": "no-store" } });
}
function ephemeral(content: string) {
  return reply({ type: 4, data: { content, flags: 64 } });
}

/** Expected configuration check, not a hidden failure: a missing or unusable key makes every
 * caller report `publication_signing_key_unavailable` and keep publication disabled, so the
 * unusable outcome is a deliberate `false` rather than a swallowed error. */
async function publicationKeyAvailable(env: InteractionRouterEnv) {
  if (
    !env.FORECAST_PUBLICATION_SIGNING_KEY ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(env.FORECAST_PUBLICATION_KEY_ID)
  )
    return false;
  try {
    await importPublicationSigningKey(env.FORECAST_PUBLICATION_SIGNING_KEY);
    return true;
  } catch {
    return false;
  }
}

async function health(env: InteractionRouterEnv) {
  try {
    await assertUsageAllowed(env.USAGE_GUARD_DB, "admin_read");
  } catch (error) {
    if (!(error instanceof UsageGuardError)) throw error;
    return Response.json(
      {
        status: "quota_disabled",
        deploymentSha: env.DEPLOY_SHA,
        quotaAction: error.action,
      },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  const productionDb =
    env.FORECAST_ENVIRONMENT === "staging" ? undefined : env.PRODUCTION_FORECAST_DB;
  const [staging, production] = await Promise.all([
    healthRow(env.STAGING_FORECAST_DB),
    productionDb ? healthRow(productionDb) : undefined,
  ]);
  const keyAvailable = await publicationKeyAvailable(env);
  return reply({
    status: "ok",
    deploymentSha: env.DEPLOY_SHA,
    productionMutationsEnabled: !!productionDb && env.PRODUCTION_MUTATIONS_ENABLED === "true",
    stagingPublication: env.STAGING_PUBLICATION_MODE === "enabled" && keyAvailable,
    productionPublication:
      !!productionDb &&
      env.PRODUCTION_PUBLICATION_MODE === "enabled" &&
      env.PRODUCTION_MUTATIONS_ENABLED === "true" &&
      keyAvailable,
    publicationError: keyAvailable ? null : "publication_signing_key_unavailable",
    databases: { staging, production },
  });
}

async function healthRow(db: D1Database) {
  const migration = await db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .first<{ version: number | null }>();
  const version = Number(migration?.version ?? 0);
  // Retain the existing readiness response shape; new databases report the runtime command log.
  const audit =
    version >= 23
      ? await db
          .prepare(`SELECT state AS result,strftime('%Y-%m-%dT%H:%M:%fZ',created_at/1000.0,'unixepoch') AS received_at
        FROM forecast_runtime_commands ORDER BY created_at DESC LIMIT 1`)
          .first<{ result: string; received_at: string }>()
      : version >= 8
        ? await db
            .prepare(
              "SELECT result,received_at FROM discord_interaction_audit ORDER BY received_at DESC LIMIT 1",
            )
            .first<{ result: string | null; received_at: string }>()
        : null;
  // v2 decision buttons are recorded separately (migration 0031); older schemas omit the field.
  const v2 =
    version >= 31
      ? await db
          .prepare(
            "SELECT consumed_at FROM forecast_v2_consumed_interactions ORDER BY consumed_at DESC LIMIT 1",
          )
          .first<{ consumed_at: string }>()
      : undefined;
  return {
    schemaVersion: version,
    latestInteraction: audit ? { result: audit.result, receivedAt: audit.received_at } : null,
    ...(v2 === undefined
      ? {}
      : { latestV2Interaction: v2 ? { consumedAt: v2.consumed_at } : null }),
  };
}
