import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __ISOLATED_ROOT_CANDIDATE__: "false",
    __PRODUCTION_ROOT_SITE__: "false",
    __PREVIEW_B_STATS_ENABLED__: "false",
    __PRODUCTION_B_STATS_ENABLED__: "false",
  },
  test: {
    include: ["{src,shared,scripts}/**/*.{test,spec}.{ts,tsx}"],
  },
});
