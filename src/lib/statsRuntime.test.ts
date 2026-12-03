import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.doUnmock("./rootCandidate");
  vi.resetModules();
});

it("enables the enrolled stats endpoint on localized production roots, not preview paths", async () => {
  const endpoint = "https://nikkecollection.com";
  const turnstileSiteKey = "0x4AAAAAADJiF42vmIlh7EOp";
  const location = new URL("/ja/", endpoint);
  vi.stubEnv("BASE_URL", "/");
  vi.stubGlobal("__PRODUCTION_ROOT_SITE__", true);
  vi.stubGlobal("__PRODUCTION_B_STATS_ENABLED__", true);
  vi.stubGlobal("window", { location, COLLECTION_STATS_CONFIG: { endpoint, turnstileSiteKey } });
  vi.doMock("./rootCandidate", () => import("./productionRootOrigin"));
  const { statsSubmissionConfig } = await import("./statsRuntime");
  expect(statsSubmissionConfig()).toEqual({ endpoint, turnstileSiteKey });
  location.pathname = "/preview/ja/";
  expect(statsSubmissionConfig()).toBeNull();
});
