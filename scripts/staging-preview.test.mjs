import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "vite";
import native from "../src/serviceH14/generated/native.json" with { type: "json" };

test("staging ships the exact WASM requested by its loader", async t => {
  const { copyStagingPublicAssets } = await import("./staging-preview.vite.config.ts");
  const destination = await mkdtemp(join(tmpdir(), "staging-assets-"));
  t.after(() => rm(destination, { recursive: true }));
  await copyStagingPublicAssets(destination);
  const bytes = await readFile(join(destination, native.wasm.assetPath));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), native.wasm.sha256);
});

test("staging root admits preview batches and reads only the enrolled stats and forecast feeds", async t => {
  const server = await createServer({ configFile: "scripts/staging-preview.vite.config.ts", configLoader: "native",
    appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
  t.after(() => server.close());
  const load = path => server.ssrLoadModule(`/src/lib/${path}.ts`);
  const shell = await load("rootCandidate");
  assert.equal(shell.admittedBatchLimit(), 15);
  assert.equal(shell.adaptiveShell && !shell.rootCandidate, true);
  const { PREVIEW_TIMED_FEED, PREVIEW_LEGACY_FEED, readForecast } = await load("forecastRead");
  assert.equal(PREVIEW_TIMED_FEED, "/api/collected-forecast/timed-v1");
  assert.equal(PREVIEW_LEGACY_FEED, "/api/current-forecast/legacy");
  await t.test("sends Access cookies only to the same origin and still rejects redirects", async () => {
    await readForecast(PREVIEW_TIMED_FEED, new AbortController().signal, async (_url, init) => {
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.redirect, "error");
      return Response.json({});
    });
  });
  assert.equal((await load("runtimeForecastConfig")).previewLegacyD0Enabled, true);
  const stats = await load("statsRuntime");
  const origin = "https://staging.nikkecollection.com";
  const window = { location: new URL(origin) };
  globalThis.window = window;
  t.after(() => { delete globalThis.window; });
  for (const path of ["/", "/en/", "/ja/"]) {
    window.location = new URL(path, origin);
    assert.deepEqual(stats.statsSubmissionConfig(), { endpoint: origin, turnstileSiteKey: "0x4AAAAAADW5XM4osvVaOofe" });
    assert.equal(stats.statsRuntimeMode(), "staging");
  }
  for (const url of [origin + "/privacy", origin + "/preview/en/", "https://nikkecollection.com/"]) {
    window.location = new URL(url);
    assert.equal(stats.statsSubmissionConfig(), null);
  }
});
