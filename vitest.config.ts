import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{src,scripts,shared}/**/*.{test,spec}.{ts,tsx}"],
    clearMocks: false,
  },
});
