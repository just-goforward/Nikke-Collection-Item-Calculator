import { WorkerEntrypoint } from "cloudflare:workers";
import { assertUsageAllowed, UsageGuardError } from "../../shared/usageGuard.ts";
import { handleHttpRequest } from "./http";
import { automationOperation, opsEnvironment, requireGuardDb } from "./http-shared";
import type { CollectorEnv } from "./types";
import { runV2CandidateUnit } from "./v2/candidate";
import { runV2Invocation } from "./v2/ingest/run";
import { v2Mode } from "./v2/ingest/schedule";
import { configureRules, rulesPort } from "./v2/rules";

export default {
  async scheduled(event, env, context) {
    const mode = v2Mode(env);
    const marker = (admission: "admitted" | "skipped", reason?: string) =>
      console.log(
        JSON.stringify({
          event: "forecast_v2_scheduled_invocation",
          component: "collector",
          environment: env.ENVIRONMENT,
          deploymentSha: env.DEPLOY_SHA,
          slot: new Date(event.scheduledTime).toISOString(),
          mode,
          admission,
          ...(reason ? { reason } : {}),
        }),
      );
    if (env.COLLECT_ENABLED !== "true") {
      marker("skipped", "collection_disabled");
      console.log(
        JSON.stringify({
          event: "forecast_collection_skipped",
          environment: env.ENVIRONMENT,
          reason: "collection_disabled",
        }),
      );
      return;
    }
    if (mode === "off") {
      marker("skipped", "v2_off");
      return;
    }
    try {
      await assertUsageAllowed(requireGuardDb(env), automationOperation(env));
    } catch (error) {
      if (error instanceof UsageGuardError) {
        marker("skipped", "usage_guard");
        console.warn(
          JSON.stringify({
            event: "forecast_collection_quota_disabled",
            environment: env.ENVIRONMENT,
            action: error.action,
          }),
        );
        return;
      }
      marker("skipped", "usage_guard_error");
      throw error;
    }
    marker("admitted");
    context.waitUntil(runV2Scheduled(env, event.scheduledTime));
  },

  fetch(request, env, context) {
    return handleHttpRequest(request, env, context);
  },
} satisfies ExportedHandler<CollectorEnv>;

function runV2Scheduled(env: CollectorEnv, scheduledTime: number) {
  if (v2Mode(env) === "on") {
    configureRules({ environment: opsEnvironment(env) });
    return runV2Invocation(env, scheduledTime, {
      rules: rulesPort,
      candidate: runV2CandidateUnit,
    });
  }
  return runV2Invocation(env, scheduledTime);
}

// The monitor is bound only to this named entrypoint. No query, arguments,
// database object, administrative handler or collector trigger crosses the RPC.
export class CollectorHeartbeat extends WorkerEntrypoint<CollectorEnv> {
  async status(): Promise<{ raw: boolean; guard: boolean }> {
    const guardDb = requireGuardDb(this.env);
    const [raw, guard] = await Promise.all([
      this.env.FORECAST_DB.withSession("first-primary")
        .prepare(
          `WITH g AS (
        SELECT run_id,finished_at,pages_used FROM forecast_v2_monitor_runs
        WHERE stream_id='G' AND kind='new' AND status='completed'
        ORDER BY generation DESC LIMIT 1
      ) SELECT pages_used>0 AND unixepoch('now')-unixepoch(finished_at) BETWEEN 0 AND 7199
        AND EXISTS (SELECT 1 FROM forecast_v2_fetch_attempts a WHERE a.run_id=g.run_id
        AND a.kind='metadata' AND a.outcome='success') AS ok FROM g`,
        )
        .first<number>("ok"),
      guardDb
        .withSession("first-primary")
        .prepare(
          `SELECT action='normal'
        AND release_pending=0 AND unixepoch('now')-unixepoch(observed_at) BETWEEN 0 AND 1799
        AND unixepoch('now') BETWEEN unixepoch(period_start) AND unixepoch(period_end)-1 AS ok
        FROM usage_guard_state WHERE singleton_id=1`,
        )
        .first<number>("ok"),
    ]);
    return { raw: raw === 1, guard: guard === 1 };
  }
}
