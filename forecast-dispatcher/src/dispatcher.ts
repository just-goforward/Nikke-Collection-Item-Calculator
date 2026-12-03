import {
  CERTIFIED_EVIDENCE_COVERAGE,
  type CertifiedEvidenceCoverage,
} from "../../shared/certifiedEvidenceCoverage.ts";
import { errorCode, persistedErrorCode } from "../../shared/errorCodes.ts";
import {
  initializePublication,
  type ReviewRow,
  readActive,
  readSealedCandidate,
} from "../../shared/forecast-publication/store.ts";
import {
  acquireEnvironmentLease, cleanupMessages, patchMessage, registerMessage, releaseEnvironmentLease,
  renewEnvironmentLease, selectRepresentative, syncPublicationPanel, withMessageEdit,
  type EnvironmentLease,
} from "../../shared/forecast-publication/presentation.ts";
import { publicationHash } from "../../shared/forecastPublication.ts";
import { admitCandidates } from "./admission.ts";
import { DiscordMessageError, discordRetryable, resolveDiscordChannelId, sendDiscordMessage } from "./discord.ts";
import { flushOperations } from "./operations.ts";
import {
  loadReviewCompetition,
  publicationResultContent,
  publicationReviewPayload,
} from "./publication-review-message.ts";
import type { DispatcherEnv } from "./types.ts";
import { drainV2Outbox } from "./v2-outbox.ts";
import { readActiveCandidateForMessage } from "./publication-change.ts";

const LEASE_MS = 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 5;
type OutboxRow = {
  outbox_id: string;
  kind: "review" | "result";
  review_id: string;
  operation_id: string | null;
  attempts: number;
  channel_id: string | null;
};

/** Only D1 -> Discord. No legacy queue mutations or GitHub workflow dispatch. */
async function isolatedV2Drain(env: DispatcherEnv) {
  try {
    return await drainV2Outbox(env);
  } catch (error) {
    // The v2 outbox is isolated from operational delivery, but its failure still gets a
    // typed code so a broken drain is diagnosable instead of a bare event. Only
    // registered codes are logged; raw `Error.message` would leak whatever the driver
    // quoted back to us.
    console.error(
      JSON.stringify({
        event: "v2_outbox_drain_failed",
        code: errorCode(error),
      }),
    );
    return 0;
  }
}

export async function runDispatcher(
  env: DispatcherEnv,
  _options: { scheduledTime?: number } = {},
  coverage: readonly CertifiedEvidenceCoverage[] = CERTIFIED_EVIDENCE_COVERAGE,
) {
  if (env.DISPATCH_ENABLED !== "true") return { status: "disabled", sent: 0 };
  const operationsSent = (await flushOperations(env)) + (await isolatedV2Drain(env));
  const db = env.FORECAST_DB;
  const now = Date.now();
  const presentation = { environment: env.ENVIRONMENT, channelId: resolveDiscordChannelId(env, "approval"),
    botToken: env.DISCORD_BOT_TOKEN, enabled: env.PUBLICATION_MODE === "enabled" };
  const environmentLease = await acquireEnvironmentLease(db, env.ENVIRONMENT, now);
  if (!environmentLease) return { status: "completed", sent: operationsSent };
  try {
    if (!presentation.enabled) {
      await cleanupMessages(db, presentation, now, environmentLease);
      return { status: "completed", sent: operationsSent };
    }
  const active = await initializePublication(db, env.ENVIRONMENT);
  try {
    // Separate the costly new seal from a backlog of hash-checked deliveries.
    // Delivery takes priority; a fresh candidate is admitted on the next idle pass.
    const deliveryDue = await db
      .prepare(`SELECT outbox_id FROM forecast_runtime_outbox
      WHERE environment=? AND attempts<? AND next_attempt_at<=?
        AND (kind='result' OR EXISTS(SELECT 1 FROM forecast_runtime_reviews r WHERE r.review_id=forecast_runtime_outbox.review_id AND r.action='approve'))
        AND (state='pending' OR (state='sending' AND lease_until<=?)) LIMIT 1`)
      .bind(env.ENVIRONMENT, MAX_ATTEMPTS, now, now)
      .first();
    if (!deliveryDue) await admitCandidates(db, active, now, coverage);
  } catch (error) {
    // A concurrent activation can stale this snapshot. Existing outbox deliveries
    // (especially committed results) must still proceed.
    console.warn(
      JSON.stringify({ event: "publication_review_failed", code: errorCode(error, "publication") }),
    );
  }
  const due = await db
    .prepare(`SELECT outbox_id,kind,review_id,operation_id,attempts,channel_id FROM forecast_runtime_outbox
    WHERE environment=? AND attempts<? AND next_attempt_at<=?
      AND (kind='result' OR EXISTS(SELECT 1 FROM forecast_runtime_reviews r WHERE r.review_id=forecast_runtime_outbox.review_id AND r.action='approve'))
      AND (state='pending' OR (state='sending' AND lease_until<=?))
    ORDER BY next_attempt_at,outbox_id LIMIT ?`)
    .bind(env.ENVIRONMENT, MAX_ATTEMPTS, now, now, BATCH_SIZE)
    .all<OutboxRow>();
  // An interrupted final attempt must not remain leased forever.
  await db
    .prepare(`UPDATE forecast_runtime_outbox SET state='dead',error_code='publication_delivery_exhausted',
    lease_token=NULL,lease_until=NULL WHERE environment=? AND state='sending' AND lease_until<=? AND attempts>=?`)
    .bind(env.ENVIRONMENT, now, MAX_ATTEMPTS)
    .run();
  let sent = operationsSent;
  for (const row of due.results) {
    if (!await renewEnvironmentLease(db, environmentLease, Date.now())) break;
    const lease = crypto.randomUUID();
    const claimed = await db
      .prepare(`UPDATE forecast_runtime_outbox SET state='sending',attempts=attempts+1,lease_token=?,lease_until=?
      WHERE outbox_id=? AND environment=? AND attempts<? AND next_attempt_at<=?
        AND (state='pending' OR (state='sending' AND lease_until<=?))`)
      .bind(lease, now + LEASE_MS, row.outbox_id, env.ENVIRONMENT, MAX_ATTEMPTS, now, now)
      .run();
    if (claimed.meta.changes !== 1) continue;
    try {
      // Human publication results belong on the original interaction message.
      // A failed interaction PATCH leaves a bounded original-message repair job,
      // never a second activity notification. Automatic events are unaffected.
      if (row.kind === "result") {
        const human = await db
          .prepare("SELECT interaction_id FROM forecast_runtime_commands WHERE interaction_id=? AND state='applied'")
          .bind(row.operation_id)
          .first();
        if (human) {
          await repairPublicationMessage(db, env, row, now, environmentLease);
          const consumed = await db
            .prepare(`UPDATE forecast_runtime_outbox SET state='sent',lease_token=NULL,lease_until=NULL,error_code=NULL
              WHERE outbox_id=? AND state='sending' AND lease_token=?`)
            .bind(row.outbox_id, lease)
            .run();
          if (consumed.meta.changes !== 1) throw new Error("publication_delivery_lease_lost");
          continue;
        }
      }
      const message = await outboxMessage(db, row, now);
      if (!message) {
        await finishDelivery(db, row.outbox_id, lease, "dead", "publication_review_stale", now);
        continue;
      }
      const nonce = (await publicationHash(row.outbox_id)).slice(0, 24);
      // Legacy result attempts have no pre-send channel binding or reconciliation
      // marker. Fail closed instead of potentially duplicating them across channels.
      const channelKind = row.kind === "review" ? "approval" : "activity";
      const channelId = resolveDiscordChannelId(env, channelKind);
      if (row.attempts > 0 && row.channel_id !== channelId)
        throw new DiscordMessageError("publication_delivery_exhausted", false);
      const bound = await db
        .prepare("UPDATE forecast_runtime_outbox SET channel_id=? WHERE outbox_id=? AND lease_token=?")
        .bind(channelId, row.outbox_id, lease)
        .run();
      if (bound.meta.changes !== 1) throw new Error("publication_delivery_lease_lost");
      const result = await sendDiscordMessage(env, channelKind, {
        ...message,
        nonce,
        enforce_nonce: true,
        allowed_mentions: { parse: [] },
      });
      if (row.kind === "review") await registerMessage(db, {
        environment: env.ENVIRONMENT, channelId: result.channelId, messageId: result.messageId, kind: "review",
      }, now);
      const changed = await db
        .prepare(`UPDATE forecast_runtime_outbox SET state='sent',message_id=?,channel_id=?,
        lease_token=NULL,lease_until=NULL,error_code=NULL WHERE outbox_id=? AND state='sending' AND lease_token=?`)
        .bind(result.messageId, result.channelId, row.outbox_id, lease)
        .run();
      if (changed.meta.changes !== 1) throw new Error("publication_delivery_lease_lost");
      sent += 1;
    } catch (error) {
      const retryable = discordRetryable(error);
      const retryAfter =
        error instanceof DiscordMessageError ? (error.retryAfterMs ?? RETRY_MS) : RETRY_MS;
      await finishDelivery(
        db,
        row.outbox_id,
        lease,
        retryable && row.attempts + 1 < MAX_ATTEMPTS ? "pending" : "dead",
        // Persisted on the row and later rendered in an ops alert: a registered code or
        // the fixed publication fallback, never a driver message or a runtime error name.
        persistedErrorCode(error, "publication"),
        now + Math.max(RETRY_MS, retryAfter),
      );
    }
  }
  try {
    await syncPublicationPanel(db, presentation, Date.now(), environmentLease, coverage);
  } catch (error) {
    console.warn(JSON.stringify({ event: "publication_panel_sync_failed", code: errorCode(error, "publication") }));
  }
  await selectRepresentative(db, environmentLease, Date.now(), coverage);
  await cleanupMessages(db, presentation, Date.now(), environmentLease);
  return { status: "completed", sent };
  } finally {
    await releaseEnvironmentLease(db, environmentLease);
  }
}

async function repairPublicationMessage(db: D1Database, env: DispatcherEnv, row: OutboxRow, now: number, lease: EnvironmentLease) {
  const binding = await db.prepare(`SELECT message_id,channel_id FROM forecast_runtime_outbox
    WHERE kind='review' AND review_id=? AND environment=? AND state='sent'`)
    .bind(row.review_id, env.ENVIRONMENT)
    .first<{ message_id: string; channel_id: string }>();
  if (!binding || !/^\d{6,24}$/.test(binding.message_id) || !/^\d{6,24}$/.test(binding.channel_id))
    throw new DiscordMessageError("publication_review_binding", false);
  const address = { environment: env.ENVIRONMENT, channelId: binding.channel_id, messageId: binding.message_id };
  const options = { environment: env.ENVIRONMENT, channelId: binding.channel_id, botToken: env.DISCORD_BOT_TOKEN, enabled: true };
  const delivered = await withMessageEdit(db, address, now, async () => ({
    content: "처리 결과를 확인하는 중입니다. 현재 상태 메시지를 확인해 주세요.", components: [], allowed_mentions: { parse: [] },
  }), (message) => patchMessage(options, address, message), lease);
  if (!delivered) throw new DiscordMessageError("publication_discord_response_failed", true);
}

async function finishDelivery(
  db: D1Database,
  id: string,
  lease: string,
  state: "pending" | "dead",
  code: string,
  next: number,
) {
  const changed = await db
    .prepare(`UPDATE forecast_runtime_outbox SET state=?,error_code=?,next_attempt_at=?,
    lease_token=NULL,lease_until=NULL WHERE outbox_id=? AND state='sending' AND lease_token=?`)
    .bind(state, code, next, id, lease)
    .run();
  if (changed.meta.changes !== 1) throw new Error("publication_delivery_lease_lost");
}

async function outboxMessage(db: D1Database, row: OutboxRow, now: number) {
  if (row.kind === "result") {
    const result = await db
      .prepare(`SELECT environment,action,sequence,candidate_id FROM forecast_runtime_activation_history
      WHERE operation_id=?`)
      .bind(row.operation_id)
      .first<{
        environment: string;
        action: string;
        sequence: number;
        candidate_id: string | null;
      }>();
    if (!result) throw new Error("publication_result_missing");
    return {
      content: publicationResultContent(result),
    };
  }
  const review = await db
    .prepare(`SELECT r.* FROM forecast_runtime_reviews r JOIN forecast_runtime_active a
    ON a.environment=r.environment AND a.sequence=r.expected_sequence AND a.candidate_id IS r.previous_candidate_id
    WHERE r.review_id=? AND r.expires_at>? AND NOT EXISTS(
      SELECT 1 FROM forecast_runtime_activation_history h WHERE h.review_id=r.review_id)`)
    .bind(row.review_id, now)
    .first<ReviewRow & { created_at: number }>();
  if (!review) return null;
  const candidate = review.candidate_id ? await readSealedCandidate(db, review.candidate_id) : null;
  if (candidate && candidate.hash !== review.payload_hash)
    throw new Error("publication_candidate_hash");
  const active = await readActive(db, review.environment);
  // The operator-facing diff needs the candidate the site shows now. It is read for
  // comparison only; a known-missing artifact degrades the diff, never the delivery.
  const activeCandidate = active.candidate_id
    ? await readActiveCandidateForMessage(db, active.candidate_id)
    : null;
  return publicationReviewPayload({
    review,
    active,
    candidate: candidate?.candidate ?? null,
    activeCandidate,
    competition: await loadReviewCompetition(db, review, now),
    now,
  });
}

