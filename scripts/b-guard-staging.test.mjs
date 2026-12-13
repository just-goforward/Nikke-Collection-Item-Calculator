import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "vite";
import bGuardNative from "../src/bGuard/generated/native.json" with { type: "json" };

test("b-guard staging copies public assets without Solver A WASM and caches only immutable assets", async (t) => {
  const { copyBGuardStagingPublicAssets, writeBGuardStagingHeaders } = await import(
    "./b-guard-staging.vite.config.ts"
  );
  const destination = await mkdtemp(join(tmpdir(), "b-guard-staging-assets-"));
  t.after(() => rm(destination, { recursive: true, force: true }));
  await copyBGuardStagingPublicAssets(destination);

  const rootEntries = await readdir(destination);
  assert.equal(rootEntries.includes("wasm"), false);
  assert.equal(rootEntries.includes("certified_solver.wasm"), false);
  assert.equal(rootEntries.includes("solver_rs.wasm"), false);
  const proofs = await readdir(join(destination, "proofs"));
  assert.ok(proofs.length > 0);

  const wasmFile = `b-guard-${bGuardNative.wasm.sha256}-Ab12cd34.wasm`;
  await writeBGuardStagingHeaders(
    destination,
    "default-src 'none'",
    ["index-Ab12cd34.js", "styles-56Ef78gh.css", "not-fingerprinted.js", wasmFile],
    wasmFile,
  );
  const rules = new Map(
    (await readFile(join(destination, "_headers"), "utf8"))
      .trim()
      .split("\n\n")
      .map((rule) => {
        const [path, ...headers] = rule.split("\n");
        return [path, headers.map((header) => header.trim())];
      }),
  );
  const cache = "Cache-Control: public, max-age=31536000, immutable";
  for (const path of [
    "/assets/index-Ab12cd34.js",
    "/assets/styles-56Ef78gh.css",
    `/assets/${wasmFile}`,
    "/fonts/*",
    ...proofs.map((file) => `/proofs/${file}`),
  ]) {
    assert.deepEqual(rules.get(path), [cache], path);
  }
  assert.equal(rules.has("/assets/not-fingerprinted.js"), false);
  assert.equal(rules.has("/assets/*"), false);
  assert.equal(rules.get("/*").some((header) => header.startsWith("Cache-Control:")), false);
  assert.ok(rules.get("/*").includes("Content-Security-Policy: default-src 'none'"));
  assert.ok(rules.get("/*").includes("X-Robots-Tag: noindex, nofollow, noarchive"));
});

test("b-guard staging root enables adaptiveShell, keeps stats disabled, and uses same-origin credentials", async (t) => {
  const server = await createServer({
    configFile: "scripts/b-guard-staging.vite.config.ts",
    configLoader: "native",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => server.close());

  const load = (path) => server.ssrLoadModule(path);
  const shell = await load("/src/lib/rootCandidate.ts");
  assert.equal(shell.adaptiveShell, true);
  assert.equal(shell.rootCandidate, false);

  const locales = await load("/shared/siteLocales.ts");
  assert.equal(locales.SITE_ORIGIN, "https://staging.nikkecollection.com");
  assert.equal(locales.SITE_LOCALES.ko.path, "/");
  assert.equal(locales.SITE_LOCALES.en.path, "/en/");
  assert.equal(locales.SITE_LOCALES.ja.path, "/ja/");
  assert.equal(locales.siteLocaleFromPathname("/en/"), "en");

  const { PREVIEW_TIMED_FEED, PREVIEW_LEGACY_FEED, readForecast } = await load("/src/lib/forecastRead.ts");
  assert.equal(PREVIEW_TIMED_FEED, "/api/collected-forecast/timed-v1");
  assert.equal(PREVIEW_LEGACY_FEED, "/api/current-forecast/legacy");

  await readForecast(PREVIEW_TIMED_FEED, new AbortController().signal, async (_url, init) => {
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.redirect, "error");
    return Response.json({});
  });

  const forecastConfig = await load("/src/lib/runtimeForecastConfig.ts");
  assert.equal(forecastConfig.previewLegacyD0Enabled, true);
  assert.equal(forecastConfig.runtimeForecastConfig.enabled, true);
  assert.equal(forecastConfig.runtimeForecastConfig.trust.keyId, "preview-collected-timed-v1");

  const loader = await server.transformRequest("/src/bGuard/loader.ts");
  assert.ok(loader?.code.includes('credentials: "same-origin"'));
  assert.equal(/\bcredentials\s*:\s*['"]omit['"]/.test(loader?.code ?? ""), false);

  const calendar = await server.transformRequest("/src/lib/previewCalendar.ts");
  assert.match(calendar?.code ?? "", /["']\/api\/collected-calendar["']/);
  assert.equal(calendar?.code.includes("/preview/"), false);
  assert.equal(/\bcredentials\s*:\s*['"]omit['"]/.test(calendar?.code ?? ""), false);

  const stats = await load("/src/lib/statsRuntime.ts");
  const origin = "https://staging.nikkecollection.com";
  const previousWindow = globalThis.window;
  globalThis.window = { location: new URL(origin) };
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  });
  for (const path of ["/", "/en/", "/ja/"]) {
    globalThis.window.location = new URL(path, origin);
    assert.equal(stats.statsRuntimeMode(), "disabled");
    assert.equal(stats.statsSubmissionConfig(), null);
  }
});
