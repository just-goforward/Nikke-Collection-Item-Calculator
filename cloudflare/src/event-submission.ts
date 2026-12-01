import { type AppErrorCode, errorCode, isAppErrorCode } from "../../shared/errorCodes";
import {
  SOLVER_RECOVERY_APP_REVISION_PATTERN,
  SOLVER_RECOVERY_POLICY_VERSIONS,
  SOLVER_RECOVERY_SOLVER_VERSIONS,
  SOLVER_RECOVERY_VERSIONS,
  STATS_DELIVERY_EVENT_KINDS,
  type StatsDeliveryEventKind,
} from "../../shared/solverRecoveryContract";
import { trustedClientIp } from "./client-ip";
import type { WorkerEnv } from "./env";
import { commitSubmission, commitSubmissionRejection } from "./event-commit";
import { validatePayload } from "./event-validation";
import { isAllowedOrigin, jsonResponse } from "./http";
import { HttpError } from "./http-error";
import { logWarn } from "./logger";
import { assertQuotaAllows } from "./quota-guard";
import { EventSubmissionSchema } from "./schemas";
import { verifyTurnstile } from "./turnstile";
import { DecisionAnalyticsError } from "../../shared/decisionAnalyticsV3.ts";
import { OutcomeAnalyticsError } from "../../shared/decisionOutcomeV4.ts";
import { B_CONDITIONAL_PROJECTION_POLICY } from "../../shared/publicSupplyReference.ts";
import { applyOutcomePatch, bOutcomeConfig } from "./outcome-handler.ts";
import { D1OutcomeStore } from "./outcome-store.ts";
import { clientEnvironment } from "./client-environment.ts";
import type { ValidatedKitResultEvent } from "./event-validation-types.ts";

const MAX_BODY_BYTES = 4096;

export async function handleEvent(request: Request, env: WorkerEnv) {
  assertEventRequest(request, env);
  const now = Math.floor(Date.now() / 1000);
  await nativeRateLimit(request, env);

  const payload = await readJsonPayload(request);
  const parsedPayload = EventSubmissionSchema.safeParse(payload);
  if (!parsedPayload.success) {
    const envelope = securityEnvelope(payload);
    if (!envelope) throw new HttpError(400, "invalid_payload");
    await assertQuotaAllows(env, "statistics_write");
    await verifyTurnstile(request, env, envelope.turnstileToken, envelope.eventKind);
    const rejection = classifyRejectedPayload(envelope);
    await commitSubmissionRejection(env, rejection, now);
    throw new HttpError(400, rejection.rejectionCode);
  }

  await assertQuotaAllows(env, "statistics_write");
  await verifyTurnstile(
    request,
    env,
    parsedPayload.data.turnstileToken,
    parsedPayload.data.event.kind,
  );

  let normalized: ReturnType<typeof validatePayload>;
  try {
    normalized = validatePayload(parsedPayload.data);
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      await commitSubmissionRejection(
        env,
        {
          appRevision: rejectedAppRevision(parsedPayload.data.event),
          eventId: parsedPayload.data.eventId,
          eventKind: parsedPayload.data.event.kind,
          policyVersion: rejectedPolicyVersion(parsedPayload.data.event),
          recoveryVersion: rejectedRecoveryVersion(parsedPayload.data.event),
          rejectionCode: rejectionCode(error.message),
        },
        now,
      );
    }
    throw error;
  }

  // Upgraded reports reserve this same ID atomically with raw admission. The
  // permanent effect claim still suppresses old writes after receipt cleanup.
  if (env.STATS_CAPABILITY_CUTOVER === "true" && normalized.event.kind === "kit_result") {
    const claimed = await env.DB.withSession("first-primary").prepare(
      "SELECT 1 found FROM outcome_effects WHERE report_id=? AND raw_admitted=1",
    ).bind(normalized.eventId).first();
    if (claimed) return jsonResponse(request, env, { ok: true, duplicate: true });
  }
  let duplicate: boolean;
  try {
    duplicate = await commitSubmission(request, env, normalized, now);
  } catch (error) {
    // A permanent B reservation can outlive the ordinary 14-day event receipt.
    // Only a positive durable lookup may reclassify this ambiguous error.
    if (env.B_OUTCOME_PROFILE !== "b-outcome-v1" || normalized.event.kind !== "kit_result" ||
        !(error instanceof HttpError) || error.message !== "storage_unavailable") throw error;
    const resolved = await settleReservedKitResult(request, env, normalized.eventId, normalized.event, normalized.sourceHost);
    if (!resolved) throw error;
    return resolved;
  }
  if (duplicate && env.B_OUTCOME_PROFILE === "b-outcome-v1" && normalized.event.kind === "kit_result") {
    const resolved = await settleReservedKitResult(request, env, normalized.eventId, normalized.event, normalized.sourceHost);
    if (resolved) return resolved;
  }
  return jsonResponse(request, env, duplicate ? { ok: true, duplicate: true } : { ok: true });
}

/** Ordinary kit validation, rate limit, siteverify and Guard have already run.
 * Only B-reserved IDs use this path; legacy clients never need a new envelope. */
async function settleReservedKitResult(request: Request, env: WorkerEnv, id: string,
  event: ValidatedKitResultEvent, sourceHost: string): Promise<Response | null> {
  const store = new D1OutcomeStore(env.DB.withSession("first-primary"));
  if (!await store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='outcome_reserved_event_id'").first())
    return null;
  const previous = await store.lookup(id);
  if (!previous || previous.facts.supplyReference.projectionPolicyVersion !== B_CONDITIONAL_PROJECTION_POLICY) return null;
  const config = bOutcomeConfig(env);
  if (!config || previous.rawAdmitted !== 1)
    return jsonResponse(request, env, { error: "outcome_not_ready", retryable: false }, 503);
  try {
    // V1 deliberately has loose stock objects. Never let client extensions
    // enter the normalized settlement digest for a previously reserved B ID.
    const stock = ({ blue, purple, yellow }: ValidatedKitResultEvent["stockBefore"]) => ({ blue, purple, yellow });
    const settlement = { ...event, stockBefore: stock(event.stockBefore), stockAfter: stock(event.stockAfter) };
    const duplicate = await applyOutcomePatch(store, previous, id, { attemptCount: null, legacySettlement: settlement }, config,
      { now: Date.now, nonce: () => crypto.randomUUID() }, { sourceHost, environment: clientEnvironment(request) });
    return jsonResponse(request, env, { ok: true, duplicate });
  } catch (error) {
    if (error instanceof OutcomeAnalyticsError || error instanceof DecisionAnalyticsError)
      return jsonResponse(request, env, { error: error.message, retryable: error.retryable }, error.status);
    throw error;
  }
}

type SecurityEnvelope = {
  event: Record<string, unknown>;
  eventId: string;
  eventKind: StatsDeliveryEventKind;
  turnstileToken: string;
};

const EVENT_KINDS = new Set<StatsDeliveryEventKind>(STATS_DELIVERY_EVENT_KINDS);

function securityEnvelope(payload: unknown): SecurityEnvelope | null {
  if (!isRecord(payload) || payload["version"] !== 1) return null;
  const eventId = payload["eventId"];
  const token = payload["turnstileToken"];
  const event = payload["event"];
  if (
    typeof eventId !== "string" ||
    !/^[a-zA-Z0-9-]{16,80}$/.test(eventId) ||
    typeof token !== "string" ||
    token.length < 20 ||
    token.length > 2048 ||
    !isRecord(event) ||
    typeof event["kind"] !== "string" ||
    !EVENT_KINDS.has(event["kind"] as SecurityEnvelope["eventKind"])
  ) {
    return null;
  }
  return {
    event,
    eventId,
    eventKind: event["kind"] as SecurityEnvelope["eventKind"],
    turnstileToken: token,
  };
}

function classifyRejectedPayload(envelope: SecurityEnvelope) {
  // A malformed B event has no registered revision or recovery dimensions.
  const event: Record<string, unknown> = envelope.eventKind === "b_calculation" ? {} : envelope.event;
  let code: AppErrorCode = "invalid_payload";
  if (envelope.eventKind === "solver_recovery") {
    if (!SOLVER_RECOVERY_VERSIONS.includes(event["recoveryVersion"] as never)) {
      code = "unsupported_recovery_version";
    } else if (!SOLVER_RECOVERY_POLICY_VERSIONS.includes(event["policyVersion"] as never)) {
      code = "unsupported_recovery_policy";
    } else if (event["recoveryVersion"] === 2 && !hasKnownSolverVersions(event["solverVersions"])) {
      code = "unsupported_solver_version";
    }
  }
  return {
    appRevision: rejectedAppRevision(event),
    eventId: envelope.eventId,
    eventKind: envelope.eventKind,
    policyVersion: rejectedPolicyVersion(event),
    recoveryVersion: rejectedRecoveryVersion(event),
    rejectionCode: code,
  };
}

function hasKnownSolverVersions(value: unknown) {
  return (
    isRecord(value) &&
    value["rustMinEf"] === SOLVER_RECOVERY_SOLVER_VERSIONS.rustMinEf &&
    value["rustPhase2"] === SOLVER_RECOVERY_SOLVER_VERSIONS.rustPhase2 &&
    value["jsPhase2"] === SOLVER_RECOVERY_SOLVER_VERSIONS.jsPhase2
  );
}

function rejectedRecoveryVersion(event: Record<string, unknown>) {
  return SOLVER_RECOVERY_VERSIONS.includes(event["recoveryVersion"] as never)
    ? String(event["recoveryVersion"])
    : "unsupported";
}

function rejectedPolicyVersion(event: Record<string, unknown>) {
  return SOLVER_RECOVERY_POLICY_VERSIONS.includes(event["policyVersion"] as never)
    ? String(event["policyVersion"])
    : "unsupported";
}

function rejectedAppRevision(event: Record<string, unknown>) {
  const value = event["appRevision"];
  return typeof value === "string" && SOLVER_RECOVERY_APP_REVISION_PATTERN.test(value)
    ? value
    : "unknown";
}

/** A validation HttpError carries a registered code by construction; anything else is the
 * generic rejection rather than text copied into the rejection aggregates. */
function rejectionCode(value: string): AppErrorCode {
  return isAppErrorCode(value) ? value : "invalid_payload";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertEventRequest(request: Request, env: WorkerEnv) {
  if (!isAllowedOrigin(request, env)) throw new HttpError(403, "origin_not_allowed");
  if (!env.DB) throw new HttpError(500, "database_not_configured");
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.includes("application/json")) throw new HttpError(415, "json_required");
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > MAX_BODY_BYTES) throw new HttpError(413, "payload_too_large");
}

async function nativeRateLimit(request: Request, env: WorkerEnv) {
  const ip = trustedClientIp(request);
  const result = await env.EVENT_RATE_LIMITER.limit({ key: ip });
  if (!result.success) throw new HttpError(429, "rate_limited", false);
}

/** Cancelling a reader rejects with the underlying source's error; the caller is already
 * failing the request for its own reason, so the cancel outcome is recorded, not thrown. */
async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    await reader.cancel("payload_too_large");
  } catch (error) {
    logWarn("stream_cancel_failed", { error: errorCode(error) });
  }
}

export async function readJsonPayload(request: Request) {
  const stream = request.body;
  if (!stream) throw new HttpError(400, "invalid_json");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > MAX_BODY_BYTES) {
        await cancelReader(reader);
        throw new HttpError(413, "payload_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(body);

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  return payload;
}
