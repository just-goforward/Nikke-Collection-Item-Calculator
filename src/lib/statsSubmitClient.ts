import { readBoundedJson } from "../../shared/boundedHttp";
import { STATS_DELIVERY_EVENT_KINDS } from "../../shared/solverRecoveryContract";
import { ignoreExpectedError } from "./errorHandling";
import { bKitRateLimited, noteBKitRateLimit } from "./bKitRateLimit";
import {
  makeStatsEventId,
  aggregateBStats,
  type StatsSubmissionConfig,
  statsSourceHost,
  statsSubmissionConfig,
} from "./statsRuntime";
import {
  type StatsSubmissionEnvelope,
  StatsSubmissionError,
  type StatsSubmissionEvent,
} from "./statsSubmissionQueue";
import { type TurnstileApi, TurnstileTokenProvider } from "./turnstileTokenProvider";

type MutableValue<T> = {
  current: T;
};

/** Interactive challenges must stay visible and above the fixed mobile bottom bar. */
export function createTurnstileHost(): HTMLElement {
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;top:max(12px,env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);z-index:50";
  document.body.append(host);
  return host;
}

function turnstileContainer(kind: StatsSubmissionEvent["kind"]): HTMLElement {
  const id = `turnstileContainer-${kind}`;
  const existing = document.getElementById(id);
  if (existing) return existing;
  const host = createTurnstileHost();
  host.id = id;
  return host;
}

export async function loadTurnstileApi(): Promise<TurnstileApi> {
  const { loadTurnstileScriptApi } = await import("./turnstileScriptLoader");
  if (!statsSubmissionConfig()) throw new StatsSubmissionError("Statistics submission is not configured.");
  return loadTurnstileScriptApi();
}

export function statsSubmissionProvider(
  providerRef: MutableValue<TurnstileTokenProvider | null>,
  providerSiteKeyRef: MutableValue<string | null>,
  loadTurnstile: () => Promise<TurnstileApi>,
): TurnstileTokenProvider {
  const config = statsSubmissionConfig();
  if (!config) throw new StatsSubmissionError("Statistics submission is not configured.");
  if (!providerRef.current || providerSiteKeyRef.current !== config.turnstileSiteKey) {
    providerRef.current?.dispose();
    providerRef.current = new TurnstileTokenProvider(
      config.turnstileSiteKey,
      loadTurnstile,
      turnstileContainer,
    );
    providerSiteKeyRef.current = config.turnstileSiteKey;
  }
  return providerRef.current;
}

async function postStatsEnvelope(
  config: StatsSubmissionConfig,
  envelope: StatsSubmissionEnvelope,
  turnstileToken: string,
): Promise<Response> {
  try {
    return await fetch(`${config.endpoint}/api/events`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 1,
        ...envelope,
        turnstileToken,
      }),
      keepalive: true,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    ignoreExpectedError("Statistics fetch failed; raising retryable submission error.", error);
    if (!__STATS_DELIVERY_HEALTH_EMIT_ENABLED__) {
      throw new StatsSubmissionError("Statistics request failed.", true);
    }
    const failureClass =
      error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
        ? "timeout"
        : "network";
    throw new StatsSubmissionError("Statistics request failed.", true, failureClass);
  }
}

export async function readStatsError(response: Response): Promise<StatsSubmissionError> {
  const { parseStatsSubmissionError } = await import("./statsErrorResponse");
  return parseStatsSubmissionError(response);
}

export async function submitStatsEnvelope(
  envelope: StatsSubmissionEnvelope,
  provider: TurnstileTokenProvider,
): Promise<void> {
  const config = statsSubmissionConfig();
  if (!config) throw new StatsSubmissionError("Statistics submission is not configured.");
  // Loading the third-party API and issuing a token can both outlive this page scope.
  const assertScope = () => {
    const current = statsSubmissionConfig();
    if (current?.endpoint !== config.endpoint || current.turnstileSiteKey !== config.turnstileSiteKey)
      throw new StatsSubmissionError("Statistics submission scope changed.");
    if (bKitRateLimited(envelope.event.kind)) throw new StatsSubmissionError("rate_limited", true, "rate_limited");
  };
  const containerId = `turnstileContainer-${envelope.event.kind}`;
  try {
    const existingHost = document.getElementById(containerId);
    if (existingHost) existingHost.hidden = false;
    let turnstileToken: string;
    try {
      turnstileToken = await provider.issueToken(envelope.event.kind, assertScope);
    } finally {
      const activeHost = document.getElementById(containerId);
      if (activeHost) activeHost.hidden = true;
    }
    assertScope();
    const response = await postStatsEnvelope(config, envelope, turnstileToken);
    if (!response.ok) {
      if (aggregateBStats && envelope.event.kind === "kit_result" && response.status === 429)
        noteBKitRateLimit(response.headers.get("Retry-After"));
      throw await readStatsError(response);
    }
    const ack = await readBoundedJson(response, 1024, "stats_ack_invalid").catch(() => null);
    if (!ack || typeof ack !== "object" || !("ok" in ack) || ack.ok !== true)
      throw new StatsSubmissionError("Statistics acknowledgement was not received.", true);
  } finally {
    provider.reset(envelope.event.kind);
  }
}

export function makeStatsSubmissionEnvelope(event: StatsSubmissionEvent, reportId?: string): StatsSubmissionEnvelope {
  return {
    eventId: reportId ?? makeStatsEventId(),
    ...(event.kind === "kit_result" ? { sourceHost: statsSourceHost() } : {}),
    event,
  };
}

export function cleanupStatsSubmissionDom(
  providerRef: MutableValue<TurnstileTokenProvider | null>,
) {
  providerRef.current?.dispose();
  providerRef.current = null;
  for (const kind of STATS_DELIVERY_EVENT_KINDS) {
    document.getElementById(`turnstileContainer-${kind}`)?.remove();
  }
}
