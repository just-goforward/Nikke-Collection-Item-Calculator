import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "vite";
import native from "../src/serviceH14/generated/native.json" with { type: "json" };

test("staging ships the exact WASM requested by its loader and caches only immutable assets", async t => {
  const { copyStagingPublicAssets, writeStagingHeaders } = await import("./staging-preview.vite.config.ts");
  const destination = await mkdtemp(join(tmpdir(), "staging-assets-"));
  t.after(() => rm(destination, { recursive: true }));
  await copyStagingPublicAssets(destination);
  const bytes = await readFile(join(destination, native.wasm.assetPath));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), native.wasm.sha256);
  await writeStagingHeaders(destination, "default-src 'none'", ["index-Ab12cd34.js", "styles-56Ef78gh.css", "not-fingerprinted.js"]);
  const rules = new Map((await readFile(join(destination, "_headers"), "utf8")).trim().split("\n\n")
    .map(rule => { const [path, ...headers] = rule.split("\n"); return [path, headers.map(header => header.trim())]; }));
  const cache = "Cache-Control: public, max-age=31536000, immutable";
  const proofs = await readdir(join(destination, "proofs"));
  assert.ok(proofs.length > 0);
  for (const path of ["/assets/index-Ab12cd34.js", "/assets/styles-56Ef78gh.css", native.wasm.assetPath, "/fonts/*",
    ...proofs.map(file => `/proofs/${file}`)])
    assert.deepEqual(rules.get(path), [cache], path);
  assert.equal(rules.has("/assets/not-fingerprinted.js"), false);
  assert.equal(rules.has("/assets/*"), false);
  assert.equal(rules.get("/*").some(header => header.startsWith("Cache-Control:")), false);
  assert.ok(rules.get("/*").includes("Content-Security-Policy: default-src 'none'"));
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
