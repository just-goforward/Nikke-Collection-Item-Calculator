import {
  DECISION_ANALYTICS_ENDPOINT, DECISION_ANALYTICS_KIND, MAX_BODY_BYTES, parseDecisionEnvelope,
} from "../../shared/decisionAnalyticsV3.ts";
import type { DecisionEvent, DecisionResponse } from "../../shared/decisionAnalyticsV3.ts";
import { B_OUTCOME_ENDPOINT, OUTCOME_ANALYTICS_ENDPOINT, OUTCOME_TURNSTILE_ACTION, parseOutcomeEnvelope, type OutcomeEvent } from "../../shared/decisionOutcomeV4";
import { statsSourceHost } from "../lib/statsRuntime";
import { readBoundedJson } from "../../shared/boundedHttp";
import { noteBKitRateLimit } from "../lib/bKitRateLimit";

// Exact B response contracts preceding admission of this commit or patch.
// Retry eligibility is separate from whether this particular POST wrote anything.
const preAdmissionStatus: Readonly<Record<string, number>> = {
  feature_unavailable: 404, outcome_not_ready: 503, b_supply_basis_unverified: 409,
  invalid_payload: 400, unsupported_producer: 400, analytics_maintenance_unavailable: 503,
  publication_work_budget_exceeded: 503, outcome_budget_exhausted: 429,
  rate_limited: 429, turnstile_failed: 403, turnstile_action_mismatch: 403,
  turnstile_hostname_mismatch: 403, telemetry_budget_disabled: 503,
};

type Options = {
  enabled?: boolean;
  providerReady?: () => boolean;
  origin: string;
  token: (action: string, signal: AbortSignal) => Promise<string>;
  fetch: (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "json">>;
};

/** Evidence for this send only. A later refusal cannot disprove ownership of a lost POST. */
export type TransportResult = DecisionResponse & { definitelyUnowned?: true };

/** A separate transport: no legacy envelope, sourceHost, persistent queue or credentials. */
export function createDecisionTransport(options: Options) {
  return createAnalyticsTransport<DecisionEvent>(options, DECISION_ANALYTICS_ENDPOINT, DECISION_ANALYTICS_KIND, parseDecisionEnvelope);
}

export function createOutcomeTransport(options: Options, conditional = false) {
  return createAnalyticsTransport<OutcomeEvent>(options, conditional ? B_OUTCOME_ENDPOINT : OUTCOME_ANALYTICS_ENDPOINT,
    OUTCOME_TURNSTILE_ACTION, value => parseOutcomeEnvelope(value, conditional),
    conditional ? event => event.data.legacySettlement ? { sourceHost: statsSourceHost() } : {} : undefined);
}

function createAnalyticsTransport<E>(options: Options, endpoint: string, action: string,
  parse: (value: unknown) => { event: E; token: string }, extra?: (event: E) => { sourceHost?: string }) {
  return async (event: E, signal: AbortSignal, beforePost?: () => void): Promise<TransportResult> => {
    const unavailable = { error: "feature_unavailable", retryable: false, ...(extra ? { definitelyUnowned: true as const } : {}) };
    if (options.enabled !== true) return unavailable;
    try {
      if (options.providerReady?.() !== true) return unavailable;
    } catch {
      return unavailable;
    }
    if (options.origin !== "https://nikkecollection.com")
      return unavailable;
    const aborted = { ...unavailable, error: "analytics_unavailable" };
    if (signal.aborted) return aborted;
    let dispatched = false;
    try {
      const turnstileToken = await options.token(action, signal);
      if (signal.aborted || options.providerReady?.() !== true)
        return aborted;
      const { event: validated, token } = parse({ ...event, turnstileToken });
      const body = JSON.stringify({ ...validated, ...extra?.(event), turnstileToken: token });
      if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return { ...unavailable, error: "invalid_decision_event" };
      beforePost?.();
      dispatched = true;
      const response = await options.fetch(options.origin + endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
        redirect: "error", signal: extra ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : signal,
      });
      const value: unknown = extra && response instanceof Response
        ? await readBoundedJson(response, 1024, "outcome_ack_invalid") : await response.json();
      if (value && typeof value === "object" && "ok" in value && "duplicate" in value &&
          value.ok === true && typeof value.duplicate === "boolean" && (!extra || Object.keys(value).length === 2) &&
          response.status >= 200 && response.status < 300)
        return { ok: true, duplicate: value.duplicate };
      if (value && typeof value === "object" && "error" in value && "retryable" in value &&
          typeof value.error === "string" && typeof value.retryable === "boolean" &&
          (!extra || (response.status >= 400 && response.status < 600 && Object.keys(value).length === 2))) {
        const definitelyUnowned = extra && preAdmissionStatus[value.error] === response.status &&
          (!value.retryable || value.error === "turnstile_failed");
        if (definitelyUnowned && value.error === "rate_limited")
          noteBKitRateLimit(response instanceof Response ? response.headers.get("Retry-After") : null);
        return {
          error: value.error,
          ...(definitelyUnowned ? { definitelyUnowned: true as const } : {}),
          retryable: !signal.aborted && value.retryable &&
            response.status !== 404 && response.status !== 410 &&
            value.error !== "analytics_maintenance_unavailable",
        };
      }
      return { error: "analytics_unavailable", retryable: !!extra && !signal.aborted };
    } catch {
      return { error: "analytics_unavailable", retryable: !signal.aborted,
        ...(extra && !dispatched ? { definitelyUnowned: true as const } : {}) };
    }
  };
}
