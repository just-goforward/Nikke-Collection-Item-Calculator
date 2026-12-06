import type { AnalyticsEnv } from "./decision-analytics-handler.ts";
import type { AnalyticsMaintenanceEnv } from "./decision-analytics-maintenance.ts";

export type WorkerEnv = GeneratedWorkerEnv & AnalyticsEnv & AnalyticsMaintenanceEnv & {
  ADMIN_TOKEN?: string;
  DEPLOYMENT_SHA?: string;
  FORECAST_DB?: D1Database;
  SITE_ENV?: string;
};
