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

async function statsModeFor(url: string, productionB: boolean) {
  vi.stubEnv("BASE_URL", "/");
  vi.stubGlobal("__PRODUCTION_ROOT_SITE__", productionB);
  vi.stubGlobal("__PRODUCTION_B_STATS_ENABLED__", productionB);
  vi.stubGlobal("window", { location: new URL(url) });
  const { statsRuntimeMode } = await import("./statsRuntime");
  return statsRuntimeMode();
}

it("never enters demo mode on the production B origin", async () => {
  for (const path of ["/", "/en/", "/ja/"]) {
    vi.resetModules();
    expect(await statsModeFor(`https://nikkecollection.com${path}?demoStats=1`, true)).toBe("production");
  }
});

it("keeps demo mode available on a local build", async () => {
  expect(await statsModeFor("http://localhost:5173/?demoStats=1", false)).toBe("demo");
});
