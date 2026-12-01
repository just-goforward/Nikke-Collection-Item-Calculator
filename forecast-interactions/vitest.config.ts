import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest({
      main: "./src/worker.ts",
      miniflare: {
        compatibilityDate: "2026-08-22",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          FORECAST_ENVIRONMENT: "production",
          DISCORD_PUBLIC_KEY: "unset",
          DISCORD_APPLICATION_ID: "123456789",
          DISCORD_GUILD_ID: "222222222",
          DISCORD_FORECAST_APPROVER_USER_ID: "987654321",
          DISCORD_APPROVAL_CHANNEL_ID: "333333333",
          DISCORD_ALERT_CHANNEL_ID: "444444444",
          DISCORD_ACTIVITY_CHANNEL_ID: "555555555",
          DEPLOY_SHA: "test-router-sha",
          PRODUCTION_MUTATIONS_ENABLED: "false",
          STAGING_PUBLICATION_MODE: "enabled",
          PRODUCTION_PUBLICATION_MODE: "off",
          FORECAST_PUBLICATION_KEY_ID: "test-key",
        },
        d1Databases: ["STAGING_FORECAST_DB", "PRODUCTION_FORECAST_DB", "USAGE_GUARD_DB"],
      },
    }),
  ],
  test: {
    // Temporary: workerd cannot read Vitest 5 fsModuleCache entries; remove when cloudflare/workers-sdk#16163 ships
    fsModuleCache: false,
    clearMocks: false,
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
  },
});
