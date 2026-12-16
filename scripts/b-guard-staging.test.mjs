import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "vite";
import bGuardNative from "../src/bGuard/generated/native.json" with { type: "json" };

test("b-guard staging ships only the fingerprinted unified WASM and caches immutable assets and proofs", async (t) => {
  const { copyBGuardStagingPublicAssets, writeBGuardStagingHeaders } = await import(
    "./b-guard-staging.vite.config.ts"
  );
  const destination = await mkdtemp(join(tmpdir(), "b-guard-staging-assets-"));
  t.after(() => rm(destination, { recursive: true, force: true }));
  await copyBGuardStagingPublicAssets(destination);

  const rootEntries = await readdir(destination);
  assert.equal(rootEntries.includes("wasm"), false);
  assert.deepEqual(rootEntries.filter((file) => file.endsWith(".wasm")), []);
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
  assert.deepEqual([...rules.keys()].filter((path) => path.endsWith(".wasm")), [`/assets/${wasmFile}`]);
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

test("b-guard staging runs conditional H14 waiting on timed-v1 off + joint-supply/v2 and falls back to legacyD0 when joint is null", async (t) => {
  const server = await createServer({
    configFile: "scripts/b-guard-staging.vite.config.ts",
    configLoader: "native",
    appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
  });
  t.after(() => server.close());

  const load = (path) => server.ssrLoadModule(path);
  const { createBGuardUiAdapter } = await load("/src/bGuard/uiAdapter.ts");
  const { serviceCertifiedViews } = await load("/src/bGuard/uiPresentationBridge.ts");
  const { B_GUARD_NUMERICAL_CONTRACT } = await load("/src/bGuard/types.ts");
  const { B_GUARD_PROFILE } = await load("/src/bGuard/profile.ts");
  const { prepareCertifiedForecast } = await load("/src/lib/certifiedForecast.ts");

  const asOf = "2026-12-14T02:00:00.000Z";
  const baseSnapshot = await prepareCertifiedForecast(asOf);
  const ruleId = baseSnapshot.rules[0].id;
  const jointSnapshot = {
    ...baseSnapshot,
    revision: "preview-conditional-100",
    sourceStatus: "uncertain",
    events: [
      {
        id: "joint-day2-solo",
        gameDate: "2026-12-16",
        at: "2026-12-15T20:00:00.000Z",
        ruleId,
        status: "confirmed",
        kind: "solo",
        refs: [{ lawId: "box-ii-v1", count: 12 }],
      },
    ],
    warnings: ["outside-conditional-model"],
  };
  const makePub = (seq, artifact = null) => ({
    pointer: { statement: JSON.stringify({ sequence: seq }), signature: "sig" },
    artifact,
  });
  const legacyPub = makePub(10, { authorization: { signature: "auth-sig" } });
  const timedOff = makePub(100, null);
  const waitDay2Output = {
    schemaVersion: 1,
    numericalContract: B_GUARD_NUMERICAL_CONTRACT,
    profile: B_GUARD_PROFILE,
    request: { id: 1, generation: 1, sessionId: "s" },
    inputSha256: "a".repeat(64),
    forecastIdentity: {
      forecastId: "f",
      snapshotRevision: jointSnapshot.revision,
      sourceHash: jointSnapshot.sourceHash,
      snapshotHash: "b".repeat(64),
    },
    current: {
      status: "use_certified",
      kit: "blue",
      uses: 2,
      pieces: 20,
      optimalActionMask: 1,
      h7Applied: false,
      value: {
        successP: { numerator: "1", denominator: "2" },
        expectedTotalConsumptionC: { numerator: "20", denominator: "1" },
        display: { successP: 0.5, expectedTotalConsumptionC: 20 },
      },
    },
    records: Array.from({ length: 15 }, (_, day) => ({
      day,
      prefixKey: `day-${day}`,
      p: { estimate: day >= 2 ? 0.6 : 0.5, lower: day >= 2 ? 0.59 : 0.5, upper: day >= 2 ? 0.61 : 0.5 },
      w: { estimate: day >= 2 ? 0.1 : 0, lower: day >= 2 ? 0.09 : 0, upper: day >= 2 ? 0.11 : 0 },
    })),
    accuracy: {
      practical: true,
      maxProbabilityError: 0.01,
      maxWError: 0.01,
      sourceL1Upper: 0.005,
      endpointHalfWidth: 0.005,
    },
    decision: {
      status: "wait",
      day: 2,
      waitCertified: true,
      candidateDays: [2],
      maxW: { estimate: 0.1, lower: 0.09, upper: 0.11 },
      horizon: 14,
      reason: null,
    },
    status: "complete",
    reason: null,
    elapsedMs: 12,
    diagnostics: {},
  };

  let seenRequest = null;
  let attempts = 0;
  const jointAdapter = createBGuardUiAdapter(undefined, {
    asOf: () => asOf,
    prepareForecast: async () => {
      attempts += 1;
      return {
        snapshot: baseSnapshot,
        publication: legacyPub,
        legacyD0: { timedOff: makePub(attempts === 1 ? 100 : 101, null) },
      };
    },
    readJoint: async (_base, _pub, _signal, off) => {
      const seq = JSON.parse(off.pointer.statement).sequence;
      if (seq === 100) throw new Error("preview_source_advanced");
      return { snapshot: jointSnapshot, sequence: seq, until: performance.now() + 30_000, wallUntil: Date.now() + 30_000 };
    },
    createClient: () => ({
      async request(req) {
        seenRequest = req;
        return {
          output: waitDay2Output,
          receipt: { outputMode: "result", interruption: null, interruptionReason: null, profile: B_GUARD_PROFILE },
        };
      },
      async dispose() {},
    }),
  });
  t.after(() => jointAdapter.dispose());

  const solverInput = { start: { grade: "SR", level: 5, exp: 0 }, stock: { blue: 100, purple: 20, yellow: 10 } };
  const outcome = await jointAdapter.solveBestAvailable(solverInput);
  assert.equal(attempts, 2);
  assert.ok(seenRequest?.previewJoint);
  assert.equal(seenRequest.legacyD0, undefined);
  assert.deepEqual(seenRequest.receivedEventIds, []);
  assert.equal(seenRequest.computeWaiting, true);
  assert.equal(seenRequest.computeMinimumWait, false);
  assert.equal(outcome.result.certified.previewConditional, true);
  assert.equal(outcome.result.certified.previewLegacyD0, undefined);
  assert.equal(outcome.result.certified.previewTimedSupply?.conditional, true);

  const views = serviceCertifiedViews(solverInput, outcome.result.certified);
  assert.equal(views.detail.type, "metrics");
  assert.equal(views.detail.recommendedWaitDays, 2);
  assert.equal(views.detail.recommendedWaitAt, "2026-12-15T20:00:00.000Z");
  assert.deepEqual(views.detail.waitingLabel, { key: "detail.wait.nextSupply" });
  assert.equal(views.detail.previewEvidence?.conditional, true);
  assert.equal(views.detail.previewEvidence?.legacyD0, undefined);

  // When readJoint returns null (joint-supply/v2 unavailable), adapter falls back cleanly to legacyD0.
  let seenFallback = null;
  const legacyOnlyOut = {
    ...waitDay2Output,
    records: waitDay2Output.records.slice(0, 1),
    status: "withheld",
    reason: "legacy_current_only",
    decision: { status: "unavailable", day: null, waitCertified: false, candidateDays: [], maxW: null, horizon: 0, reason: "legacy_current_only" },
  };
  const fallbackAdapter = createBGuardUiAdapter(undefined, {
    asOf: () => asOf,
    prepareForecast: async () => ({ snapshot: baseSnapshot, publication: legacyPub, legacyD0: { timedOff } }),
    readJoint: async () => null,
    createClient: () => ({
      async request(req) {
        seenFallback = req;
        return {
          output: legacyOnlyOut,
          receipt: { outputMode: "result", interruption: null, interruptionReason: null, profile: B_GUARD_PROFILE },
        };
      },
      async dispose() {},
    }),
  });
  t.after(() => fallbackAdapter.dispose());

  const fallbackOutcome = await fallbackAdapter.solveBestAvailable(solverInput);
  assert.equal(seenFallback?.previewJoint, undefined);
  assert.ok(seenFallback?.legacyD0);
  assert.equal(seenFallback.computeWaiting, false);
  assert.equal(fallbackOutcome.result.certified.previewLegacyD0, true);
  assert.equal(fallbackOutcome.result.certified.previewConditional, undefined);
  const fallbackViews = serviceCertifiedViews(solverInput, fallbackOutcome.result.certified);
  assert.equal(fallbackViews.detail.type, "metrics");
  assert.deepEqual(fallbackViews.detail.waitingLabel, { key: "detail.wait.d0Only" });
});

test("extractInlineScriptBodies matches whitespace closing tags and skips external or JSON-LD scripts", async () => {
  const { extractInlineScriptBodies } = await import("./b-guard-staging.vite.config.ts");
  const html = [
    '<script data-note="a>b">const a = 1;</script >',
    '<SCRIPT type="text/javascript">const b = 2;</SCRIPT\n\t>',
    '<script src="/assets/app.js"></script>',
    '<script type="application/ld+json">{"@type":"WebSite"}</script>',
    '<scripting>not a script</scripting>',
    '<script src="/inline.js" />',
  ].join("");
  assert.deepEqual(extractInlineScriptBodies(html), ["const a = 1;", "const b = 2;"]);
});
