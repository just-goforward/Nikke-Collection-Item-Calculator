import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCloudflarePaidUsageSnapshot } from "../../shared/cloudflarePaidUsage.ts";
import { D1_DATABASE_IDS } from "../../shared/d1QuotaEvidence.ts";
import { errorCode, persistedErrorCode } from "../../shared/errorCodes.ts";
import schemaSql from "../schema.sql?raw";
import type { UsageGuardEnv } from "./types";
import { ComparisonError } from "./d1Comparison";
import { runUsageGuard } from "./worker";

const safeErrorCode = (error: unknown) => errorCode(error, "usage_guard");

const testEnv: UsageGuardEnv = {
  GUARD_DB: env.GUARD_DB,
  ENVIRONMENT: env.ENVIRONMENT,
  DEPLOY_SHA: env.DEPLOY_SHA,
  CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_D1_ANALYTICS_TOKEN: env.CLOUDFLARE_D1_ANALYTICS_TOKEN,
  CLOUDFLARE_BILLING_READ_TOKEN: env.CLOUDFLARE_BILLING_READ_TOKEN,
  DISCORD_BOT_TOKEN: env.DISCORD_BOT_TOKEN,
  DISCORD_ALERT_CHANNEL_ID: env.DISCORD_ALERT_CHANNEL_ID,
  ADMIN_TOKEN: env.ADMIN_TOKEN,
};
const NOW = Date.parse("2026-09-01T02:00:00.000Z");

describe("usage guard log and record codes", () => {
  it("records only allowlisted codes, never an arbitrary error message", () => {
    // A recognised application code survives so a real failure stays diagnosable.
    expect(safeErrorCode(new Error("cloudflare_paid_quota_period_invalid"))).toBe(
      "cloudflare_paid_quota_period_invalid",
    );
    expect(safeErrorCode(new Error("usage_guard_evidence_missing"))).toBe(
      "usage_guard_evidence_missing",
    );
    // A suffix-bearing code drops to its fixed family token, so ids never leak.
    expect(safeErrorCode(new Error("cloudflare_d1_database_missing:SENTINEL_database_id"))).toBe(
      "cloudflare_d1_database_missing",
    );
    // An enumerated HTTP status is kept; any other status drops to the family token.
    expect(safeErrorCode(new Error("cloudflare_subscription_http_403"))).toBe(
      "cloudflare_subscription_http_403",
    );
    expect(safeErrorCode(new Error("cloudflare_subscription_http_599"))).toBe(
      "cloudflare_subscription_http",
    );
    // D1 keeps only its fixed prefix token, never the table name.
    expect(
      safeErrorCode(new Error("D1_ERROR: no such table: SENTINEL_secret_table: SQLITE_ERROR")),
    ).toBe("D1_ERROR");
    // Unknown names and foreign messages fall back to fixed categories; a runtime name is
    // log vocabulary only, a column takes the Worker's registered fallback.
    expect(safeErrorCode(new TypeError("SENTINEL_type_secret"))).toBe("TypeError");
    expect(persistedErrorCode(new TypeError("SENTINEL_type_secret"), "usage_guard")).toBe(
      "usage_guard_unknown_error",
    );
    expect(safeErrorCode(new Error("SENTINEL_freeform_secret"))).toBe("usage_guard_unknown_error");
    class ProviderFailure extends Error {
      override name = "ProviderFailure";
    }
    expect(safeErrorCode(new ProviderFailure("SENTINEL_provider_secret"))).toBe(
      "usage_guard_unknown_error",
    );
    expect(safeErrorCode("SENTINEL_thrown_string")).toBe("usage_guard_unknown_error");
  });

  it("allows only registered interval reasons and keeps HTTP response text out of the code", () => {
    expect(persistedErrorCode(new ComparisonError("timeout"), "usage_guard")).toBe(
      "usage_guard_interval_timeout",
    );
    for (const value of ["__proto__", "sampled:SENTINEL_private", "unexpected_new_value"]) {
      const error = new ComparisonError(value);
      expect(persistedErrorCode(error, "usage_guard")).toBe("usage_guard_interval_invalid");
      expect(error.message).toBe("invalid");
    }
  });

  it("never emits a sentinel secret for any category it maps", () => {
    const sentinel = "SENTINEL_leak_canary";
    class UnknownNameError extends Error {
      override name = "UnknownNameError";
    }
    const thrown: unknown[] = [
      new Error(sentinel),
      new TypeError(sentinel),
      new Error(`D1_ERROR: ${sentinel}: SQLITE_ERROR`),
      new Error(`cloudflare_d1_database_missing:${sentinel}`),
      new UnknownNameError(sentinel),
      { message: sentinel },
    ];
    for (const value of thrown) expect(safeErrorCode(value)).not.toContain(sentinel);
  });
});

describe("usage guard failed-run code", () => {
  beforeEach(async () => {
    await reset();
    for (const statement of schemaSql
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean)) {
      await testEnv.GUARD_DB.prepare(statement).run();
    }
  });

  it.each([
    ["a plain Error", new Error("SENTINEL_fetch_secret"), "usage_guard_unknown_error"],
    ["a runtime TypeError", new TypeError("SENTINEL_fetch_secret"), "TypeError"],
  ])(
    "records the failed stage without exposing the thrown message for %s",
    async (_, thrown, loggedCode) => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The analytics/billing fetch rejects: the run must still fail with the Worker's
      // registered source stage, and neither the record nor the log may contain the sentinel.
      vi.spyOn(globalThis, "fetch").mockRejectedValue(thrown);

      await expect(runUsageGuard(testEnv, NOW)).rejects.toThrow();

      const run = await testEnv.GUARD_DB.prepare(
        "SELECT status, error_code FROM usage_guard_runs",
      ).first<{ status: string; error_code: string }>();
      // A foreign message and a runtime error name both map to the source stage
      // in the column; the log keeps the diagnostic output (the fixed runtime name).
      expect(run).toMatchObject({ status: "failure", error_code: "usage_guard_source_failed" });
      const failure = errorLog.mock.calls
        .map(([line]) => JSON.parse(String(line)) as { event: string; errorCode: string })
        .find((entry) => entry.event === "usage_guard_failure");
      expect(failure).toMatchObject({ errorCode: loggedCode });
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("SENTINEL_fetch_secret");
      vi.restoreAllMocks();
    },
  );

  it("persists cloudflare_paid_graphql_timeout when both GraphQL attempts time out", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let graphqlCalls = 0;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/subscriptions")) return subscriptionResponse();
      if (url.includes("/d1/database")) return d1ListResponse();
      if (url.endsWith("/graphql")) {
        graphqlCalls += 1;
        throw timeoutDomException();
      }
      throw new Error(`unexpected_url:${url}`);
    });

    try {
      await expect(runUsageGuard(testEnv, NOW)).rejects.toThrow("cloudflare_paid_graphql_timeout");
      expect(graphqlCalls).toBe(2);

      const run = await testEnv.GUARD_DB.prepare(
        "SELECT status, error_code FROM usage_guard_runs",
      ).first<{ status: string; error_code: string }>();
      expect(run).toMatchObject({
        status: "failure",
        error_code: "cloudflare_paid_graphql_timeout",
      });
      const failure = errorLog.mock.calls
        .map(([line]) => JSON.parse(String(line)) as { event: string; errorCode: string })
        .find((entry) => entry.event === "usage_guard_failure");
      expect(failure).toMatchObject({ errorCode: "cloudflare_paid_graphql_timeout" });
    } finally {
      nowSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });
});

describe("cloudflare paid usage timeout and GraphQL retry", () => {
  it("recovers when the first GraphQL request times out and the retry succeeds", async () => {
    let graphqlCalls = 0;
    let subscriptionCalls = 0;
    let d1ListCalls = 0;
    const snapshot = await fetchCloudflarePaidUsageSnapshot({
      accountId: testEnv.CLOUDFLARE_ACCOUNT_ID,
      analyticsToken: testEnv.CLOUDFLARE_D1_ANALYTICS_TOKEN,
      billingToken: testEnv.CLOUDFLARE_BILLING_READ_TOKEN,
      nowMs: NOW,
      graphqlRetryDelayMs: 0,
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/subscriptions")) {
          subscriptionCalls += 1;
          return subscriptionResponse();
        }
        if (url.includes("/d1/database")) {
          d1ListCalls += 1;
          return d1ListResponse();
        }
        if (url.endsWith("/graphql")) {
          graphqlCalls += 1;
          if (graphqlCalls === 1) throw timeoutDomException();
          return graphqlSuccessResponse();
        }
        throw new Error(`unexpected_url:${url}`);
      },
    });

    expect(subscriptionCalls).toBe(1);
    expect(d1ListCalls).toBe(1);
    expect(graphqlCalls).toBe(2);
    expect(snapshot.databases).toHaveLength(Object.values(D1_DATABASE_IDS).length);
  });

  it("recovers when the first GraphQL request returns HTTP 503 and the retry succeeds", async () => {
    let graphqlCalls = 0;
    const snapshot = await fetchCloudflarePaidUsageSnapshot({
      accountId: testEnv.CLOUDFLARE_ACCOUNT_ID,
      analyticsToken: testEnv.CLOUDFLARE_D1_ANALYTICS_TOKEN,
      billingToken: testEnv.CLOUDFLARE_BILLING_READ_TOKEN,
      nowMs: NOW,
      graphqlRetryDelayMs: 0,
      fetchImpl: async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/subscriptions")) return subscriptionResponse();
        if (url.includes("/d1/database")) return d1ListResponse();
        if (url.endsWith("/graphql")) {
          graphqlCalls += 1;
          if (graphqlCalls === 1) return new Response("service unavailable", { status: 503 });
          return graphqlSuccessResponse();
        }
        throw new Error(`unexpected_url:${url}`);
      },
    });

    expect(graphqlCalls).toBe(2);
    expect(snapshot.plan.subscriptionId).toBe("sub-1");
  });

  it("does not retry a non-retryable GraphQL HTTP 403 error", async () => {
    let graphqlCalls = 0;
    await expect(
      fetchCloudflarePaidUsageSnapshot({
        accountId: testEnv.CLOUDFLARE_ACCOUNT_ID,
        analyticsToken: testEnv.CLOUDFLARE_D1_ANALYTICS_TOKEN,
        billingToken: testEnv.CLOUDFLARE_BILLING_READ_TOKEN,
        nowMs: NOW,
        graphqlRetryDelayMs: 0,
        fetchImpl: async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/subscriptions")) return subscriptionResponse();
          if (url.includes("/d1/database")) return d1ListResponse();
          if (url.endsWith("/graphql")) {
            graphqlCalls += 1;
            return new Response("forbidden", { status: 403 });
          }
          throw new Error(`unexpected_url:${url}`);
        },
      }),
    ).rejects.toThrow("cloudflare_paid_graphql_http_403");
    expect(graphqlCalls).toBe(1);
  });

  it("maps subscription and D1 list timeouts to explicit persisted error codes", async () => {
    await expect(
      fetchCloudflarePaidUsageSnapshot({
        accountId: testEnv.CLOUDFLARE_ACCOUNT_ID,
        analyticsToken: testEnv.CLOUDFLARE_D1_ANALYTICS_TOKEN,
        billingToken: testEnv.CLOUDFLARE_BILLING_READ_TOKEN,
        nowMs: NOW,
        graphqlRetryDelayMs: 0,
        fetchImpl: async () => {
          throw timeoutDomException();
        },
      }),
    ).rejects.toThrow("cloudflare_subscription_timeout");

    await expect(
      fetchCloudflarePaidUsageSnapshot({
        accountId: testEnv.CLOUDFLARE_ACCOUNT_ID,
        analyticsToken: testEnv.CLOUDFLARE_D1_ANALYTICS_TOKEN,
        billingToken: testEnv.CLOUDFLARE_BILLING_READ_TOKEN,
        nowMs: NOW,
        graphqlRetryDelayMs: 0,
        fetchImpl: async (input) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.endsWith("/subscriptions")) return subscriptionResponse();
          if (url.includes("/d1/database")) throw timeoutDomException();
          if (url.endsWith("/graphql")) return graphqlSuccessResponse();
          throw new Error(`unexpected_url:${url}`);
        },
      }),
    ).rejects.toThrow("cloudflare_d1_list_timeout");

    expect(persistedErrorCode(new Error("cloudflare_subscription_timeout"), "usage_guard")).toBe(
      "cloudflare_subscription_timeout",
    );
    expect(persistedErrorCode(new Error("cloudflare_d1_list_timeout"), "usage_guard")).toBe(
      "cloudflare_d1_list_timeout",
    );
    expect(persistedErrorCode(new Error("cloudflare_paid_graphql_timeout"), "usage_guard")).toBe(
      "cloudflare_paid_graphql_timeout",
    );
  });
});

function timeoutDomException() {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

function subscriptionResponse() {
  return Response.json({
    success: true,
    result: [
      {
        id: "sub-1",
        state: "Paid",
        frequency: "monthly",
        current_period_start: "2026-08-15T00:00:00.000Z",
        current_period_end: "2026-09-15T00:00:00.000Z",
        rate_plan: { id: "workers_paid" },
      },
    ],
  });
}

function d1ListResponse() {
  const entries = Object.values(D1_DATABASE_IDS).map((uuid, index) => ({
    uuid,
    name: `db-${index}`,
  }));
  return Response.json({
    success: true,
    result: entries,
    result_info: {
      count: entries.length,
      page: 1,
      per_page: 100,
      total_count: entries.length,
    },
  });
}

function graphqlSuccessResponse() {
  return Response.json({
    data: {
      viewer: {
        accounts: [
          {
            d1AnalyticsAdaptiveGroups: [],
            d1StorageAdaptiveGroups: [],
            workersInvocationsAdaptive: [],
            workerRuntime: [],
          },
        ],
      },
    },
  });
}
