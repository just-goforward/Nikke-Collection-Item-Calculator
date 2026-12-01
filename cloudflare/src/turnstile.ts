import type { StatsDeliveryEventKind } from "../../shared/solverRecoveryContract";
import { HttpError } from "./http-error";
import { logWarn } from "./logger";

type TurnstileEventKind =
  | StatsDeliveryEventKind
  | "decision_episode"
  | "decision_outcome_v4";

type TurnstileEnv = {
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_ALLOWED_HOSTNAMES?: string;
};

type SiteverifyResult = {
  success?: boolean;
  action?: string;
  hostname?: string;
  "error-codes"?: string[];
};

type SiteverifyTransportFailure = "fetch_error" | "http_status" | "invalid_json" | "timeout";

const TURNSTILE_VERIFY_TIMEOUT_MS = 5_000;
const TURNSTILE_CLIENT_RETRY_CODES = new Set(["timeout-or-duplicate", "invalid-input-response"]);
const TURNSTILE_LOG_ERROR_CODES = new Set([
  "missing-input-secret", "invalid-input-secret", "missing-input-response", "invalid-input-response",
  "bad-request", "timeout-or-duplicate", "internal-error",
]);

class SiteverifyTransportError extends Error {
  failure: SiteverifyTransportFailure;
  httpStatus: number | null;

  constructor(failure: SiteverifyTransportFailure, httpStatus: number | null = null) {
    super("Siteverify transport failed.");
    this.failure = failure;
    this.httpStatus = httpStatus;
  }
}

function validateVerificationInput(env: TurnstileEnv, token: string) {
  if (!env.TURNSTILE_SECRET_KEY) throw new HttpError(500, "turnstile_not_configured");
  const hostnames = (env.TURNSTILE_ALLOWED_HOSTNAMES || "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
  if (!hostnames.length) throw new HttpError(500, "turnstile_hostnames_not_configured");
  if (typeof token !== "string" || token.length < 20 || token.length > 2048) {
    throw new HttpError(403, "turnstile_token_required", false);
  }
  return hostnames;
}

export async function verifyTurnstile(
  request: Request,
  env: TurnstileEnv,
  token: string,
  eventKind: TurnstileEventKind,
) {
  const hostnames = validateVerificationInput(env, token);
  const idempotencyKey = crypto.randomUUID();
  let internallyRetried = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let result: SiteverifyResult;
    try {
      result = await requestTurnstileVerification(request, env, token, idempotencyKey);
    } catch (error) {
      if (attempt === 0) {
        internallyRetried = true;
        continue;
      }
      logTurnstileTransportFailure(eventKind, error, internallyRetried);
      throw new HttpError(502, "turnstile_unavailable", true);
    }

    if (result.success) {
      if (result.action !== eventKind) {
        logWarn("turnstile_action_mismatch", {
          eventKind,
          expectedAction: eventKind,
          internallyRetried,
        });
        throw new HttpError(403, "turnstile_action_mismatch", false);
      }
      if (!result.hostname || !hostnames.includes(result.hostname)) {
        logWarn("turnstile_hostname_mismatch", {
          eventKind,
          expectedAction: eventKind,
          internallyRetried,
        });
        throw new HttpError(403, "turnstile_hostname_mismatch", false);
      }
      return;
    }

    const errorCodes = Array.isArray(result["error-codes"]) ? result["error-codes"] : [];
    if (errorCodes.includes("internal-error") && attempt === 0) {
      internallyRetried = true;
      continue;
    }
    logTurnstileFailure(eventKind, result, internallyRetried);
    if (errorCodes.includes("internal-error")) {
      throw new HttpError(502, "turnstile_unavailable", true);
    }
    const retryable = errorCodes.some((code) => TURNSTILE_CLIENT_RETRY_CODES.has(code));
    throw new HttpError(403, "turnstile_failed", retryable);
  }
}

async function requestTurnstileVerification(
  request: Request,
  env: TurnstileEnv,
  token: string,
  idempotencyKey: string,
): Promise<SiteverifyResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TURNSTILE_VERIFY_TIMEOUT_MS);
  try {
    const form = new URLSearchParams();
    form.append("secret", String(env.TURNSTILE_SECRET_KEY));
    form.append("response", token);
    form.append("idempotency_key", idempotencyKey);
    const ip = request.headers.get("CF-Connecting-IP");
    if (ip) form.append("remoteip", ip);

    try {
      const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
        signal: controller.signal,
      });
      let result: SiteverifyResult;
      try {
        result = (await response.json()) as SiteverifyResult;
      } catch {
        throw new SiteverifyTransportError("invalid_json", response.status);
      }
      if (!response.ok && !Array.isArray(result["error-codes"])) {
        throw new SiteverifyTransportError("http_status", response.status);
      }
      return result;
    } catch (error) {
      if (error instanceof SiteverifyTransportError) throw error;
      throw new SiteverifyTransportError(controller.signal.aborted ? "timeout" : "fetch_error");
    }
  } finally {
    clearTimeout(timeout);
  }
}

function logTurnstileFailure(
  eventKind: TurnstileEventKind,
  result: SiteverifyResult | null,
  internallyRetried: boolean,
) {
  const reported = Array.isArray(result?.["error-codes"]) ? result["error-codes"] : [];
  const errorCodes = [...TURNSTILE_LOG_ERROR_CODES].filter((code) => reported.includes(code));
  if (reported.length === 0 || reported.some((code) => !TURNSTILE_LOG_ERROR_CODES.has(code)))
    errorCodes.push("unknown");
  logWarn("turnstile_verification_failed", {
    eventKind,
    expectedAction: eventKind,
    errorCodes,
    internallyRetried,
  });
}

function logTurnstileTransportFailure(
  eventKind: TurnstileEventKind,
  error: unknown,
  internallyRetried: boolean,
) {
  const transportError = error instanceof SiteverifyTransportError ? error : null;
  logWarn("turnstile_verification_unavailable", {
    eventKind,
    expectedAction: eventKind,
    failure: transportError?.failure || "fetch_error",
    httpStatus: transportError?.httpStatus ?? null,
    internallyRetried,
  });
}
