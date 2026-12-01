import { errorCode } from "../../shared/errorCodes.ts";
import { assertUsageAllowed, UsageGuardError } from "../../shared/usageGuard.ts";
import { handleHttpRequest } from "./http";
import { automationOperation, opsEnvironment, requireGuardDb } from "./http-shared";
import { upsertOpsAlert } from "./ops";
import type { CollectorEnv } from "./types";
import { runV2CandidateUnit } from "./v2/candidate";
import { runV2Invocation } from "./v2/ingest/run";
import { v2Mode } from "./v2/ingest/schedule";
import { applyPendingDecisions, configureRules, rulesPort } from "./v2/rules";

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
    context.waitUntil(runV2Scheduled(env, event.scheduledTime).catch(async (error: unknown) => {
      const environment = opsEnvironment(env);
      const code = errorCode(error);
      console.error(JSON.stringify({ event: "forecast_v2_scheduled_failed", environment, code }));
      try {
        await upsertOpsAlert(env.FORECAST_DB, {
          alertKey: `forecast-v2-scheduled:${environment}`,
          environment,
          severity: "warning",
          component: "collector",
          errorCode: "forecast_v2_scheduled_failed",
          context: { code, mode },
        });
      } catch (alertError) {
        console.error(JSON.stringify({
          event: "forecast_v2_scheduled_alert_failed", environment, code: errorCode(alertError),
        }));
      }
    }));
  },

  fetch(request, env, context) {
    return handleHttpRequest(request, env, context);
  },
} satisfies ExportedHandler<CollectorEnv>;

function runV2Scheduled(env: CollectorEnv, scheduledTime: number) {
  if (v2Mode(env) === "on") {
    const environment = opsEnvironment(env);
    configureRules({ environment });
    return runV2Invocation(env, scheduledTime, {
      rules: {
        ...rulesPort,
        applyPendingDecisions: (db, now) => applyPendingDecisions(db, now, environment),
      },
      candidate: runV2CandidateUnit,
    });
  }
  return runV2Invocation(env, scheduledTime);
}
