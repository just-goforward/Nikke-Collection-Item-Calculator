import { SITE_LOCALE_ORDER, SITE_LOCALES, SITE_ORIGIN, stagingPreview } from "../../shared/siteLocales";
import type { StatsConfig, StatsEndpointConfig } from "../types";
import { ignoreExpectedError } from "./errorHandling";
import { rootCandidate } from "./rootCandidate";

declare const __PRODUCTION_ROOT_SITE__: boolean;
declare const __PRODUCTION_B_STATS_ENABLED__: boolean;
declare const __PREVIEW_B_STATS_ENABLED__: boolean;
export const productionBStats = typeof __PRODUCTION_ROOT_SITE__ !== "undefined" && __PRODUCTION_ROOT_SITE__ &&
  typeof __PRODUCTION_B_STATS_ENABLED__ !== "undefined" && __PRODUCTION_B_STATS_ENABLED__;
export const previewBStats = typeof __PREVIEW_B_STATS_ENABLED__ !== "undefined" && __PREVIEW_B_STATS_ENABLED__;
export const aggregateBStats = productionBStats || previewBStats;

export type StatsRuntimeMode =
  | "production"
  | "staging"
  | "demo"
  | "disabled"
  | "staging-misconfigured";

export type StatsSubmissionConfig = { endpoint: string; turnstileSiteKey: string };
type StatsConfigRecord = Record<string, unknown> & {
  endpoint?: unknown;
  staging?: unknown;
  turnstileSiteKey?: unknown;
};

type ParsedStatsConfig =
  | { success: true; data: StatsConfig }
  | { success: false; data?: undefined };

function isRecord(value: unknown): value is StatsConfigRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizedUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed).toString();
  } catch {
    return undefined;
  }
}

function normalizedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function endpointConfig(value: unknown): StatsEndpointConfig | undefined {
  if (!isRecord(value)) return undefined;
  const config: StatsEndpointConfig = {};
  const endpoint = normalizedUrl(value.endpoint);
  const turnstileSiteKey = normalizedNonEmptyString(value.turnstileSiteKey);
  if (endpoint) config.endpoint = endpoint;
  if (turnstileSiteKey) config.turnstileSiteKey = turnstileSiteKey;
  return config;
}

function parsedStatsConfig(): ParsedStatsConfig {
  const raw = window.COLLECTION_STATS_CONFIG || {};
  if (!isRecord(raw)) return { success: false };
  const base = endpointConfig(raw);
  if (!base) return { success: false };
  const staging = endpointConfig(raw.staging);
  return {
    success: true,
    data: {
      ...base,
      ...(staging ? { staging } : {}),
    },
  };
}

function normalizedEndpoint(endpoint: string): string {
  return endpoint.replace(/\/+$/, "");
}

function completeSubmissionConfig(config?: {
  endpoint?: string | undefined;
  turnstileSiteKey?: string | undefined;
}): StatsSubmissionConfig | null {
  if (!config?.endpoint || !config.turnstileSiteKey) return null;
  return {
    endpoint: normalizedEndpoint(config.endpoint),
    turnstileSiteKey: config.turnstileSiteKey,
  };
}

function isLocalHost(hostname?: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

export function statsRuntimeMode(): StatsRuntimeMode {
  if (previewBStats) {
    if (rootCandidate || import.meta.env?.BASE_URL !== (stagingPreview ? "/" : "/preview/") || window.location.origin !== SITE_ORIGIN ||
        !SITE_LOCALE_ORDER.some(locale => SITE_LOCALES[locale].path === window.location.pathname)) return "disabled";
    const params = new URLSearchParams(window.location.search);
    return params.has("demoStats") || params.has("statsEnv") ? "disabled" : "staging";
  }
  if (stagingPreview || import.meta.env?.BASE_URL === "/preview/") return "disabled";
  if (productionBStats && (window.location.origin !== SITE_ORIGIN ||
      !/^\/(?:en\/|ja\/)?$/.test(window.location.pathname))) return "disabled";
  const params = new URLSearchParams(window.location.search);
  if (params.getAll("demoStats").includes("1")) return "demo";
  if (productionBStats && params.has("statsEnv")) return "disabled";
  if (params.get("statsEnv") === "disabled") return "disabled";
  if (isLocalHost(window.location.hostname)) return "disabled";
  return "production";
}

function usesStatsEndpoint(mode: StatsRuntimeMode): mode is "production" | "staging" {
  return mode === "production" || mode === "staging";
}

export function statsApiBase(): string {
  const mode = statsRuntimeMode();
  if (!usesStatsEndpoint(mode)) return "";
  if (previewBStats) return stagingPreview ? SITE_ORIGIN : `${SITE_ORIGIN}/preview`;

  const parsed = parsedStatsConfig();
  if (!parsed.success) return "";
  const endpoint = normalizedEndpoint((mode === "staging" ? parsed.data.staging : parsed.data)?.endpoint || "");
  return productionBStats && endpoint !== SITE_ORIGIN ? "" : endpoint;
}

export function statsSubmissionConfig(): StatsSubmissionConfig | null {
  // A root build and a preview build cannot borrow each other's enrollment.
  if (rootCandidate && !productionBStats) return null;
  const mode = statsRuntimeMode();
  if (!usesStatsEndpoint(mode)) return null;
  // This is the public staging widget, not the production widget or an HTML override.
  if (previewBStats) return { endpoint: statsApiBase(), turnstileSiteKey: "0x4AAAAAADW5XM4osvVaOofe" };

  const parsed = parsedStatsConfig();
  if (!parsed.success) return null;
  const config = completeSubmissionConfig(mode === "staging" ? parsed.data.staging : parsed.data);
  if (productionBStats && (!rootCandidate || mode !== "production" || config?.endpoint !== SITE_ORIGIN))
    return null;
  return config;
}

export function makeStatsEventId(): string {
  if (previewBStats) return window.crypto.randomUUID(); // Secure-context preview; legacy receiver requires 16–80 characters.
  const randomPart =
    window.crypto && typeof window.crypto.getRandomValues === "function"
      ? Array.from(window.crypto.getRandomValues(new Uint32Array(2)))
          .map((value) => value.toString(16))
          .join("")
      : Math.random().toString(16).slice(2);
  return `${Date.now().toString(36)}-${randomPart}`;
}

export function statsSourceHost(): string {
  try {
    if (!document.referrer) return "direct";
    const referrer = new URL(document.referrer);
    if (referrer.host === window.location.host) return "same-site";
    return referrer.host || "unknown";
  } catch (error) {
    ignoreExpectedError("document.referrer may not be a parseable URL", error);
    return "unknown";
  }
}
