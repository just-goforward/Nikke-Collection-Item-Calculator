import { readBoundedBytes } from "../../shared/boundedHttp.ts";
import { persistedErrorCode } from "../../shared/errorCodes.ts";
import { publicationHash } from "../../shared/forecastPublication.ts";
import {
  closeMessage,
  isMessageTerminal,
  registerMessage,
} from "../../shared/forecast-publication/presentation.ts";
import {
  type ForecastV2NotificationKind,
  renderForecastV2Notification,
} from "../../shared/forecastV2Notifications.ts";
import { sha256Hex } from "./crypto.ts";
import { raiseOpsAlert } from "./db.ts";
import {
  DiscordMessageError,
  discordAmbiguous,
  discordRetryable,
  resolveDiscordChannelId,
  sendDiscordMessage,
} from "./discord.ts";
import type { DispatcherEnv } from "./types.ts";

// Five delivery attempts plus at most five recovery-only attempts.
const MAX_TOTAL_ATTEMPTS = 10;
const DEFINITELY_UNSENT = "v2_delivery_not_sent";

type OutboxRow = {
  outbox_id: string;
  decision_id: string | null;
  kind: ForecastV2NotificationKind;
  payload_json: string;
  payload_hash: string;
  idempotency_key: string;
  channel_role: "approval" | "activity";
  channel_id: string | null;
  message_id: string | null;
  state: "pending" | "sending";
  error_code: string | null;
  attempts: number;
  expected_calendar_revision: number | null;
  expires_at: string | null;
};

type DecisionBlock = "v2_decision_missing" | "v2_decision_resolved" |
  "v2_decision_stale" | "v2_decision_expired" | "source_changed";

class SendBlocked extends Error {
  constructor(readonly reason: DecisionBlock | null) {
    super(reason ?? "publication_off");
  }
}

export async function drainV2Outbox(env: DispatcherEnv) {
  if (env.FORECAST_V2_NOTIFICATIONS_ENABLED !== "true") return 0;
  const db = env.FORECAST_DB,
    now = Date.now();
  const rows = await db
    .prepare(`SELECT o.*,d.expected_calendar_revision,d.expires_at FROM forecast_v2_notification_outbox o
    LEFT JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
    WHERE o.next_attempt_at<=?
      AND (o.state='pending' OR (o.state='sending' AND o.lease_until<=?))
    ORDER BY o.next_attempt_at LIMIT 1`)
    .bind(now, now)
    .all<OutboxRow>();
  let sent = 0;
  for (const row of rows.results) {
    // Eligibility is checked before a delivery attempt is consumed, including
    // while staging is off. Re-enabling must not flush an obsolete backlog.
    const block = await decisionBlock(env, row);
    const reconcileExisting = deliveryMayExist(row);
    if (!reconcileExisting && (block || suppressed(env, row))) {
      await deferOrRetire(env, row, now, block);
      continue;
    }
    if (row.attempts >= MAX_TOTAL_ATTEMPTS) {
      // An interrupted final claim is cleanup-only, never another Discord lookup.
      // Reserve the existing retry delay before the alert: failure or interruption
      // must leave cleanup retryable without monopolizing the one-row due queue.
      const retryAt = now + 60000;
      const cleanup = await db
        .prepare(`UPDATE forecast_v2_notification_outbox SET next_attempt_at=?
        WHERE outbox_id=? AND attempts=? AND attempts>=? AND next_attempt_at<=?
          AND (state='pending' OR (state='sending' AND lease_until<=?))`)
        .bind(retryAt, row.outbox_id, row.attempts, MAX_TOTAL_ATTEMPTS, now, now)
        .run();
      if (cleanup.meta.changes !== 1) continue;
      await alertReconciliationExhausted(env, row.outbox_id, now);
      await db
        .prepare(`UPDATE forecast_v2_notification_outbox
        SET state='dead',error_code='v2_reconciliation_exhausted',lease_token=NULL,lease_until=NULL
        WHERE outbox_id=? AND attempts=? AND attempts>=? AND next_attempt_at=?
          AND (state='pending' OR (state='sending' AND lease_until<=?))`)
        .bind(row.outbox_id, row.attempts, MAX_TOTAL_ATTEMPTS, retryAt, now)
        .run();
      continue;
    }
    const lease = crypto.randomUUID();
    const claimed = await db
      .prepare(`UPDATE forecast_v2_notification_outbox SET state='sending',lease_token=?,lease_until=?
      WHERE outbox_id=? AND attempts=? AND attempts<? AND next_attempt_at<=?
        AND (state='pending' OR (state='sending' AND lease_until<=?))`)
      .bind(lease, now + 60000, row.outbox_id, row.attempts, MAX_TOTAL_ATTEMPTS, now, now)
      .run();
    if (claimed.meta.changes !== 1) continue;
    let phase: "render" | "delivery" | "commit" = "render";
    let deliveryStarted = false;
    let attemptCounted = false;
    let uncertainDelivery = reconcileExisting;
    try {
      if ((await sha256Hex(row.payload_json)) !== row.payload_hash)
        throw new DiscordMessageError("v2_payload_hash", false);
      if (row.kind !== "calendar_changed" && row.expected_calendar_revision === null)
        throw new DiscordMessageError("v2_decision_missing", false);
      const payload = renderForecastV2Notification(row.kind, JSON.parse(row.payload_json), {
        environment: env.ENVIRONMENT,
        expectedRevision: row.expected_calendar_revision ?? 0,
        idempotencyKey: row.idempotency_key,
        ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
      });
      // Calendar publications are informational even if an older producer queued
      // them with the approval role. Decision-bearing messages stay actionable.
      const channelRole = row.kind === "calendar_changed" ? "activity" : "approval";
      let channelId = resolveDiscordChannelId(env, channelRole);
      phase = "delivery";
      let messageId: string | undefined;
      if (reconcileExisting) {
        deliveryStarted = true;
        // A legacy ambiguous attempt may have reached the old channel. Never
        // treat an empty bounded history window there as proof of non-delivery.
        const previousChannel = row.channel_id ??
          (/^\d{6,24}$/.test(env.DISCORD_CHANNEL_ID ?? "")
            ? env.DISCORD_CHANNEL_ID
            : resolveDiscordChannelId(env, row.channel_role));
        if (previousChannel !== channelId) {
          messageId = await findDeliveredMessage(env, previousChannel, row.idempotency_key);
          if (!messageId) throw new DiscordMessageError("v2_delivery_exhausted", false);
          channelId = previousChannel;
        }
      }
      if (reconcileExisting && !messageId) {
        messageId = await findDeliveredMessage(env, channelId, row.idempotency_key);
      }
      if (!messageId) {
        await assertSendable(env, row);
        if (row.attempts >= 5) throw new DiscordMessageError("v2_delivery_exhausted", false);
        const message = {
          ...payload,
          nonce: (await publicationHash(row.idempotency_key)).slice(0, 24),
          enforce_nonce: true,
        };
        const bound = await db
          .prepare("UPDATE forecast_v2_notification_outbox SET channel_id=? WHERE outbox_id=? AND lease_token=?")
          .bind(channelId, row.outbox_id, lease)
          .run();
        if (bound.meta.changes !== 1) throw new Error("v2_lease_lost");
        messageId = await sendWithImmediateRetry(env, channelRole, message, async () => {
          // This also runs before the immediate ambiguous-send retry.
          // Reserve only a real POST attempt; a late eligibility change releases it.
          if (!attemptCounted) {
            const attempt = await db
              .prepare(`UPDATE forecast_v2_notification_outbox SET attempts=attempts+1
                WHERE outbox_id=? AND lease_token=? AND attempts=?`)
              .bind(row.outbox_id, lease, row.attempts)
              .run();
            if (attempt.meta.changes !== 1) throw new Error("v2_lease_lost");
            attemptCounted = true;
          }
          await assertSendable(env, row);
          deliveryStarted = true;
        }, () => { uncertainDelivery = true; });
      }
      phase = "commit";
      if (row.kind !== "calendar_changed") {
        const address = { environment: env.ENVIRONMENT, channelId, messageId };
        await registerMessage(db, { ...address, kind: "v2" }, Date.now());
        const terminal = await isMessageTerminal(db, address);
        const latestBlock = await decisionBlock(env, row);
        if (!terminal && (latestBlock || suppressed(env, row))) {
          const reason = latestBlock === "v2_decision_resolved" ? "decision_resolved" :
            latestBlock === "v2_decision_expired" ? "decision_expired" :
              latestBlock ? "decision_stale" : "publication_off";
          await closeMessage(db, address, reason, Date.now());
        }
      }
      const committed = await db
        .prepare(
          `UPDATE forecast_v2_notification_outbox SET state='sent',message_id=?,channel_id=?,lease_token=NULL,lease_until=NULL,error_code=NULL WHERE outbox_id=? AND lease_token=?`,
        )
        .bind(messageId, channelId, row.outbox_id, lease)
        .run();
      if (committed.meta.changes !== 1) throw new Error("v2_lease_lost");
      sent++;
    } catch (error) {
      if (error instanceof SendBlocked) {
        if (!deliveryStarted) {
          await deferOrRetire(env, row, Date.now(), error.reason, lease, attemptCounted);
        } else {
          // A failed bounded lookup (or a lost POST response) is not proof that
          // no message exists. Only an actual recovery failure consumes budget.
          console.warn(JSON.stringify({
            event: "v2_reconciliation_deferred", outboxId: row.outbox_id,
            reason: error.reason ?? "publication_off",
          }));
          await recordDeliveryFailure(env, row, lease, now,
            new DiscordMessageError("v2_delivery_exhausted", false), "commit", attemptCounted);
        }
        continue;
      }
      if (uncertainDelivery && (block || suppressed(env, row)))
        console.warn(JSON.stringify({
          event: "v2_reconciliation_failed", outboxId: row.outbox_id,
          reason: block ?? "publication_off", code: deliveryErrorCode(error),
        }));
      await recordDeliveryFailure(env, row, lease, now, error,
        uncertainDelivery ? "commit" : phase, attemptCounted,
        !uncertainDelivery && phase !== "commit" &&
          (!deliveryStarted || (error instanceof DiscordMessageError && !discordAmbiguous(error))));
    }
  }
  return sent;
}

/** A prior attempt is not proof of delivery: 429 and pre-POST failures can be
 * definitively unsent. In-flight/legacy rows remain uncertain. */
function deliveryMayExist(row: OutboxRow) {
  return !!row.message_id || (row.attempts > 0 &&
    !(row.state === "pending" && row.error_code === DEFINITELY_UNSENT));
}

function suppressed(env: DispatcherEnv, row: OutboxRow) {
  return row.kind !== "calendar_changed" && env.ENVIRONMENT === "staging" &&
    env.PUBLICATION_MODE !== "enabled";
}

/** Match the click-side source fence, including ABA edits with identical hashes. */
async function decisionBlock(env: DispatcherEnv, row: OutboxRow): Promise<DecisionBlock | null> {
  if (row.kind === "calendar_changed") return null;
  if (!row.decision_id) return "v2_decision_missing";
  const decision = await env.FORECAST_DB
    .prepare(`SELECT q.status,q.expires_at,q.expected_calendar_revision,
      json_extract(q.payload_json,'$.env') AS environment,
      COALESCE((SELECT revision FROM forecast_v2_calendar_heads h
        WHERE h.event_id=q.event_id),0) AS current_revision,
      (json_type(q.payload_json,'$.feedIds')='array'
        AND json_array_length(q.payload_json,'$.feedIds')>0
        AND NOT EXISTS (
          SELECT 1 FROM json_each(q.payload_json,'$.feedIds') feed
          WHERE NOT EXISTS (
            SELECT 1 FROM forecast_v2_post_versions v
            WHERE v.feed_id=CAST(feed.value AS TEXT)
              AND v.version_id=json_extract(q.payload_json,'$.sourceVersion')
              AND v.content_hash=json_extract(q.payload_json,'$.sourceHash')
              AND v.version_id=(SELECT latest.version_id FROM forecast_v2_post_versions latest
                WHERE latest.feed_id=v.feed_id ORDER BY julianday(latest.updated_date) DESC,
                julianday(latest.fetched_at) DESC,latest.version_id DESC LIMIT 1)
          ))) AS current_source,
      NOT EXISTS (
        SELECT 1 FROM json_each(q.payload_json,'$.options') option
        WHERE json_extract(option.value,'$.eventId') IS NOT NULL
          AND json_extract(option.value,'$.expectedRevision') IS NOT NULL
          AND json_extract(option.value,'$.expectedRevision')<>COALESCE(
            (SELECT revision FROM forecast_v2_calendar_heads h
              WHERE h.event_id=json_extract(option.value,'$.eventId')),0)
      ) AS current_options
      FROM forecast_v2_decision_requests q WHERE q.decision_id=?`)
    .bind(row.decision_id)
    .first<{
      status: string;
      expires_at: string;
      expected_calendar_revision: number;
      environment: string;
      current_revision: number;
      current_source: number;
      current_options: number;
    }>();
  if (!decision) return "v2_decision_missing";
  if (decision.status === "resolved") return "v2_decision_resolved";
  if (decision.status === "expired" || !(Date.parse(decision.expires_at) > Date.now()))
    return "v2_decision_expired";
  if (decision.status !== "pending" || decision.environment !== env.ENVIRONMENT ||
    decision.expected_calendar_revision !== row.expected_calendar_revision ||
    decision.current_revision !== row.expected_calendar_revision || decision.current_options !== 1)
    return "v2_decision_stale";
  if (decision.current_source !== 1) return "source_changed";
  return null;
}

async function assertSendable(env: DispatcherEnv, row: OutboxRow) {
  const block = await decisionBlock(env, row);
  if (block || suppressed(env, row)) throw new SendBlocked(block);
  if (row.kind !== "calendar_changed" && row.channel_id && row.message_id &&
    await isMessageTerminal(env.FORECAST_DB, {
      environment: env.ENVIRONMENT, channelId: row.channel_id, messageId: row.message_id,
    }))
    throw new SendBlocked("v2_decision_stale");
}

/** Suppression is retryable, not a fabricated delivery or a delivery failure. */
async function deferOrRetire(
  env: DispatcherEnv,
  row: OutboxRow,
  now: number,
  reason: DecisionBlock | null,
  lease?: string,
  releaseAttempt = false,
) {
  await env.FORECAST_DB
    .prepare(`UPDATE forecast_v2_notification_outbox
      SET state=?,next_attempt_at=?,error_code=?,lease_token=NULL,lease_until=NULL,attempts=attempts-?
      WHERE outbox_id=? AND ${lease
        ? "state='sending' AND lease_token=?"
        : "attempts=? AND next_attempt_at<=? AND (state='pending' OR (state='sending' AND lease_until<=?))"}`)
    .bind(
      reason ? "dead" : "pending", now + 60000,
      reason ?? (row.error_code === DEFINITELY_UNSENT ? DEFINITELY_UNSENT : null),
      releaseAttempt ? 1 : 0, row.outbox_id,
      ...(lease ? [lease] : [row.attempts, now, now]),
    )
    .run();
}

async function recordDeliveryFailure(
  env: DispatcherEnv,
  row: { attempts: number; outbox_id: string },
  lease: string,
  now: number,
  error: unknown,
  phase: "render" | "delivery" | "commit",
  attemptCounted: boolean,
  definitelyUnsent = false,
) {
  const db = env.FORECAST_DB;
  const retry = phase !== "render" && (discordRetryable(error) || discordAmbiguous(error));
  const reconcile = phase === "commit" || (phase === "delivery" && discordAmbiguous(error));
  const exhausted = row.attempts + 1 >= MAX_TOTAL_ATTEMPTS;
  if (exhausted) await alertReconciliationExhausted(env, row.outbox_id, now);
  const pending = !exhausted && (reconcile || (retry && row.attempts < 4));
  if (pending && definitelyUnsent)
    console.warn(JSON.stringify({
      event: "v2_notification_not_sent", outboxId: row.outbox_id, code: deliveryErrorCode(error),
    }));
  if (phase === "render")
    console.error(JSON.stringify({ event: "v2_notification_invalid", outboxId: row.outbox_id }));
  const recorded = await db
    .prepare(
      `UPDATE forecast_v2_notification_outbox SET state=?,next_attempt_at=?,error_code=?,lease_token=NULL,lease_until=NULL,attempts=attempts+? WHERE outbox_id=? AND lease_token=?`,
    )
    .bind(
      pending ? "pending" : "dead",
      now + Math.max(60000, error instanceof DiscordMessageError ? (error.retryAfterMs ?? 0) : 0),
      exhausted ? "v2_reconciliation_exhausted" :
        pending && definitelyUnsent ? DEFINITELY_UNSENT : deliveryErrorCode(error),
      attemptCounted ? 0 : 1,
      row.outbox_id,
      lease,
    )
    .run();
  // Losing the lease means another drain owns the row now; say so instead of
  // assuming this failure was persisted.
  if (recorded.meta.changes !== 1)
    console.warn(
      JSON.stringify({
        event: "v2_delivery_failure_not_recorded",
        outboxId: row.outbox_id,
        code: "lease_lost",
      }),
    );
}

function deliveryErrorCode(error: unknown) {
  // Persisted verbatim and later rendered in an ops alert, so only a registered code
  // (or the fixed v2 delivery fallback) reaches D1 instead of a driver message or a
  // runtime error name.
  return persistedErrorCode(error, "v2_delivery");
}

async function alertReconciliationExhausted(env: DispatcherEnv, outboxId: string, now: number) {
  await raiseOpsAlert(env.FORECAST_DB, {
    alertKey: `v2-reconciliation:${outboxId}`,
    environment: env.ENVIRONMENT,
    severity: "critical",
    component: "forecast-dispatcher",
    errorCode: "v2_reconciliation_exhausted",
    context: { outboxId },
    nowMs: now,
  });
}

async function findDeliveredMessage(
  env: DispatcherEnv,
  channelId: string,
  idempotencyKey: string,
): Promise<string | undefined> {
  const response = await fetch(
    `https://discord.com/api/v10/channels/${channelId}/messages?limit=50`,
    {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!response.ok)
    throw new DiscordMessageError(
      `v2_reconcile_${response.status}`,
      response.status === 429 || response.status >= 500,
    );
  const messages: unknown = JSON.parse(
    new TextDecoder().decode(await readBoundedBytes(response, 512000, "v2_reconcile_too_large")),
  );
  if (!Array.isArray(messages)) throw new Error("v2_reconcile_invalid");
  return messages.find((m) =>
    m.embeds?.some(
      (e: { footer?: { text?: string } }) => e.footer?.text === `ref:${idempotencyKey}`,
    ),
  )?.id;
}

async function sendWithImmediateRetry(
  env: DispatcherEnv,
  channelRole: "approval" | "activity",
  message: object,
  beforeSend: () => Promise<void>,
  onAmbiguous: () => void,
) {
  const started = Date.now();
  await beforeSend();
  try {
    return (await sendDiscordMessage(env, channelRole, message)).messageId;
  } catch (error) {
    if (!discordAmbiguous(error)) throw error;
    onAmbiguous();
    if (Date.now() - started >= 60000) throw error;
    await beforeSend();
    // A later 429 does not disprove delivery by the first ambiguous POST.
    return (await sendDiscordMessage(env, channelRole, message)).messageId;
  }
}
