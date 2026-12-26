import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { calculatorStylesheet } from "./localized-pages.ts";
import forecastRoot from "../rollback/b-guard-production/forecast-root.json" with { type: "json" };
import guideRoot from "../rollback/b-guard-production/guide-root.json" with { type: "json" };
import previousRoot from "../rollback/b-guard-production/previous-root.json" with { type: "json" };
import recalculationRoot from "../rollback/b-guard-production/recalculation-root.json" with { type: "json" };
import retention from "../rollback/b-guard-production/retained.json" with { type: "json" };
import solverRoot from "../rollback/b-guard-production/solver-root.json" with { type: "json" };
import stockRoot from "../rollback/b-guard-production/stock-root.json" with { type: "json" };
import {
  assertBGuardProductionUploadApproved,
  assertProductionWorkerWranglerConfig,
  assertSafeOutDir,
  B_GUARD_PRODUCTION_PROFILE,
  B_GUARD_PRODUCTION_RECEIPT,
  buildBGuardProduction,
  PRODUCTION_ACCOUNT_ID,
  PRODUCTION_HOSTNAME,
  PRODUCTION_SITE_WORKER,
  verifyBGuardProductionArtifact,
} from "./build-b-guard-production.ts";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const liveWasmSha = "21633faad7efb6d42af2b7a637b4d97c75d2efbf6adfd1951952bd2a14cb8603";
const liveWasm = `wasm/service-fused-h14-${liveWasmSha}.wasm`;
const liveCodeHash = "e9e2f332f9869b65f44bcb3e8ceb9e12e76916107752b7fb76fd04511802f854";
const liveEntry = "assets/index-DNrz8std.js";

test("B-Guard production packager emits verified three-worker root artifact with B-Stats, coexistence, and fail-closed approval gate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "b-guard-prod-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outDir = join(dir, "dist");
  const testSha = "a".repeat(40);
  const cleanGit = () => ({ head: testSha, clean: true });
  const dirtyGit = () => ({ head: testSha, clean: false });

  // Dirty tree is refused by default; allowDirty emits receipt with gitTreeClean: false that upload gate still rejects.
  await assert.rejects(
    buildBGuardProduction({ outDir, sourceSha: testSha, readGit: dirtyGit }),
    /b_guard_production_dirty_working_tree/,
  );

  const receipt = await buildBGuardProduction({ outDir, sourceSha: testSha, readGit: cleanGit });
  assert.equal(receipt.profile, B_GUARD_PRODUCTION_PROFILE);
  assert.equal(receipt.sourceSha, testSha);
  assert.equal(receipt.gitTreeClean, true);
  assert.equal(receipt.publicationApproved, false);
  assert.equal(receipt.deploymentApproved, false);
  const legacy = retention.generations[0].assets;
  const retained = new Set(
    [...legacy, ...previousRoot.assets, ...solverRoot.assets, ...stockRoot.assets,
      ...recalculationRoot.assets, ...forecastRoot.assets, ...guideRoot.assets]
      .map(({ url }) => url.slice(1)),
  );
  const formerWasm = solverRoot.assets.find(({ url }) => url.endsWith(".wasm")).url.slice(1);
  await t.test("open B-1 tabs keep their exact 22 assets from one live generation", async () => {
    assert.equal(receipt.coexistence.retainedGenerationCount, 7);
    assert.equal(receipt.coexistence.retainedFileCount, 115);
    assert.equal(legacy.length, 22);
    assert.equal(retained.size, receipt.coexistence.retainedFileCount);
    for (const rel of retained) assert.ok(Object.hasOwn(receipt.files, rel), rel);
    for (const [rel, digest] of [
      [liveWasm, liveWasmSha],
      [liveEntry, "7fef5ef0a90473ea7f353b62ee6e42362ab2bca5ab43035a997dbbe2d3f1cb2c"],
      ["assets/browserWorker-Dp7BlEnn.js", "103538e760b4cbf1410b5320e49fa8d5beaef820936577d69a9d87cc673071de"],
      ["assets/incidentTransport-CY4vqrCH.js", "165973de2e2acf34d04dc0d22555d1a850af82897f889941806e67cdc83e1cb0"],
    ]) {
      assert.equal(sha256(await readFile(join(outDir, rel))), digest, rel);
    }
  });

  await t.test("open B-Guard tabs can still load all ten superseded scripts", async () => {
    assert.equal(previousRoot.assets.length, 10);
    for (const { url, bytes, sha256: digest } of previousRoot.assets) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
  });

  await t.test("the previous solver can start both workers and fetch the matching WASM after rollout", async () => {
    assert.equal(solverRoot.assets.length, 17);
    assert.equal(solverRoot.wasmSha256, "5b12cd771b9d401cbecfb47eb9db34be700a6d7e354266a8b295bd849a23dc00");
    assert.notEqual(receipt.bGuardNative.wasmSha256, solverRoot.wasmSha256);
    for (const { url, bytes, sha256: digest } of solverRoot.assets) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
    for (const rel of [
      "assets/browserWorker-bg-BEv6tcTh.js", "assets/browserAuditWorker-bg-DxVd1_R7.js",
      "assets/index-bg-Dv7Royem.js", "assets/index-bg-Dl74R_g9.css", formerWasm,
    ]) assert.ok(retained.has(rel), rel);
    assert.equal(sha256(await readFile(join(outDir, formerWasm))), solverRoot.wasmSha256);
  });

  await t.test("an open stock-first tab keeps its full production runtime including all three workers", async () => {
    const runtime = [...stockRoot.assets, ...stockRoot.shared];
    assert.equal(new Set(runtime.map(({ url }) => url)).size, 33);
    for (const { url, bytes, sha256: digest } of runtime) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
    for (const rel of [
      "assets/browserWorker-bg-DGMyHCdC.js", "assets/browserAuditWorker-bg-b8nCT_RD.js",
      "assets/browserStockWorker-bg-Bqf27brA.js", "assets/stockSession-bg-lrE6nnOt.js",
    ]) assert.ok(retained.has(rel), rel);
    assert.ok(stockRoot.shared.some(({ url }) => url === "/" + receipt.bGuardNative.wasmAssetFile));
  });

  await t.test("an open recalculation tab keeps its entry, lazy modules and workers", async () => {
    const runtime = [...recalculationRoot.assets, ...recalculationRoot.shared];
    assert.equal(new Set(runtime.map(({ url }) => url)).size, 33);
    for (const { url, bytes, sha256: digest } of runtime) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
    for (const rel of [
      "assets/index-bg-BQnq1pwk.js", "assets/browserWorker-bg-o5UxFCxp.js",
      "assets/browserAuditWorker-bg-CPXheSIy.js", "assets/browserStockWorker-bg-DWRU9wa9.js",
      "assets/stockSession-bg-B0V7RnBn.js",
    ]) assert.ok(retained.has(rel), rel);
    assert.ok(recalculationRoot.shared.some(({ url }) => url === "/" + receipt.bGuardNative.wasmAssetFile));
  });

  await t.test("open forecast tabs keep their original stylesheet, scripts, workers and engine", async () => {
    const runtime = [...forecastRoot.assets, ...forecastRoot.shared];
    assert.equal(new Set(runtime.map(({ url }) => url)).size, 34);
    assert.equal(runtime.length, 34);
    assert.ok(retained.has("assets/index-bg-D0BYP1E9.css"));
    for (const { url, bytes, sha256: digest } of runtime) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
    assert.ok(forecastRoot.shared.some(({ url }) => url === "/" + receipt.bGuardNative.wasmAssetFile));
  });

  await t.test("open v37 tabs can still load the guide release's lazy chunks after the retry update", async () => {
    const runtime = [...guideRoot.assets, ...guideRoot.shared];
    assert.equal(guideRoot.assets.length, 10);
    assert.equal(runtime.length, 34);
    assert.equal(new Set(runtime.map(({ url }) => url)).size, runtime.length);
    for (const rel of [
      "assets/index-bg-Dyu5nMfv.js",
      "assets/RecommendationContent-bg-DadQjq2r.js",
      "assets/StatsPanelBody-bg-BdjrQ126.js",
      "assets/stockSession-bg-ORtYRtd_.js",
    ]) assert.ok(retained.has(rel), rel);
    for (const { url, bytes, sha256: digest } of runtime) {
      const content = await readFile(join(outDir, url.slice(1)));
      assert.equal(content.byteLength, bytes, url);
      assert.equal(sha256(content), digest, url);
    }
    assert.ok(guideRoot.shared.some(({ url }) => url === "/" + receipt.bGuardNative.wasmAssetFile));
  });

  const boundary = JSON.parse(await readFile(join(outDir, ".vite/certified-boundary.json"), "utf8"));
  const workerSources = boundary.perWorker.map((w) => w.source).sort();
  assert.deepEqual(workerSources, [
    "src/bGuard/browserAuditWorker.ts",
    "src/bGuard/browserStockWorker.ts",
    "src/bGuard/browserWorker.ts",
    "src/worker.ts",
  ]);
  await t.test("B-Guard pages, chunks, workers and Vite metadata never reference retained scripts or B-1", async () => {
    const markers = ["service-fused-h14-", liveCodeHash, ...[...retained].map((f) => f.split("/").at(-1))];
    for (const rel of Object.keys(receipt.files)) {
      if (retained.has(rel)) continue;
      assert.ok(!rel.includes("service-fused-h14-"), rel);
      if (rel.endsWith(".wasm")) assert.equal(rel, receipt.bGuardNative.wasmAssetFile);
      if (!/\.(?:html|js|css|json)$/.test(rel)) continue;
      const text = await readFile(join(outDir, rel), "utf8");
      for (const marker of markers) assert.ok(!text.includes(marker), `${rel} references ${marker}`);
    }
  });

  await t.test("all three WASMs are immutable within the 100-rule limit", async () => {
    const headers = await readFile(join(outDir, "_headers"), "utf8");
    const rules = headers.trim().split("\n\n");
    assert.ok(rules.length <= 100, `Expected <= 100 header rules, got ${rules.length}`);
    const immutable = "  Cache-Control: public, max-age=31536000, immutable";
    assert.ok(rules.includes(`/assets/:chunk-bg-:hash.js\n${immutable}`));
    assert.ok(!headers.includes("/assets/*"));
    for (const rel of Object.keys(receipt.files).filter((path) => /^assets\/.*\.js$/.test(path))) {
      const grouped = /^assets\/[\w-]+-bg-[\w-]{8}\.js$/.test(rel);
      assert.equal(rules.includes(`/${rel}\n${immutable}`), !grouped, rel);
    }
    for (const wasm of [receipt.bGuardNative.wasmAssetFile, liveWasm, formerWasm]) {
      assert.ok(rules.includes(`/${wasm}\n  Cache-Control: public, max-age=31536000, immutable`), wasm);
    }
    assert.equal(headers.includes("noindex"), false, "Production root must remain indexable");
  });

  await t.test("the public candidate has only public guide URLs and reciprocal localized links", async () => {
    const sitemap = await readFile(join(outDir, "sitemap.xml"), "utf8");
    const links = await readFile(join(outDir, "llms.txt"), "utf8");
    const dirs = ["", "en/", "ja/"];
    assert.equal(sitemap.match(/<loc>/g)?.length, 15);
    for (const dir of dirs) {
      const home = await readFile(join(outDir, dir, "index.html"), "utf8");
      const guide = await readFile(join(outDir, dir, "guide/index.html"), "utf8");
      const canonical = `https://nikkecollection.com/${dir}guide/`;
      assert.equal(calculatorStylesheet(guide), calculatorStylesheet(home));
      assert.ok(guide.includes('href="/fonts/pretendard-1.3.9/'));
      assert.ok(guide.includes('"collectionThemeMode"'));
      assert.doesNotMatch(guide, /<script[^>]*\bsrc=|modulepreload|\.wasm\b|\/api\//);
      assert.ok(home.includes(`href="/${dir}guide/"`));
      assert.ok(guide.includes(`rel="canonical" href="${canonical}"`));
      assert.ok(guide.includes(`<a href="/${dir}"`));
      assert.ok(sitemap.includes(`<loc>${canonical}</loc>`));
      assert.ok(links.includes(`(${canonical})`));
      for (const other of dirs) assert.ok(guide.includes(`<a href="/${other}guide/"`));
      assert.doesNotMatch(home + guide + sitemap + links, /noindex|staging\.nikkecollection\.com|\/preview\//);
    }
  });

  // Re-verification succeeds on clean artifact.
  const verified = await verifyBGuardProductionArtifact(outDir, testSha);
  assert.equal(verified.receiptSha256, receipt.receiptSha256);

  // Approval gate fails closed on default unapproved receipt, dirty live tree, and mismatched fields.
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, receipt, { readGit: cleanGit }),
    /b_guard_production_upload_not_approved/,
  );
  const validApproval = {
    profile: B_GUARD_PRODUCTION_PROFILE,
    publicationApproved: true,
    deploymentApproved: true,
    worker: PRODUCTION_SITE_WORKER,
    hostname: PRODUCTION_HOSTNAME,
    accountId: PRODUCTION_ACCOUNT_ID,
    sourceSha: testSha,
    receiptSha256: receipt.receiptSha256,
    wasmSha256: receipt.bGuardNative.wasmSha256,
    nativeSourceHash: receipt.bGuardNative.sourceHash,
    approvalRef: "operator-release-2026-12-16-01",
    approvedBy: "owner",
  };
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, validApproval, { readGit: dirtyGit }),
    /b_guard_production_dirty_or_mismatched_git_tree/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, accountId: "0".repeat(32) }, { readGit: cleanGit }),
    /b_guard_production_approval_target_mismatch/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, receiptSha256: "f".repeat(64) }, { readGit: cleanGit }),
    /b_guard_production_approval_artifact_mismatch/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, wasmSha256: "f".repeat(64) }, { readGit: cleanGit }),
    /b_guard_production_approval_artifact_mismatch/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, approvalRef: "short" }, { readGit: cleanGit }),
    /b_guard_production_approval_fields_invalid/,
  );

  // Exact matching explicit approval on clean git tree succeeds.
  const approved = await assertBGuardProductionUploadApproved(outDir, validApproval, { readGit: cleanGit });
  assert.equal(approved.receipt.receiptSha256, receipt.receiptSha256);

  const receiptPath = join(outDir, B_GUARD_PRODUCTION_RECEIPT);
  const originalReceiptText = await readFile(receiptPath, "utf8");
  async function forgeReceipt(change) {
    const body = structuredClone(receipt);
    delete body.receiptSha256;
    change(body);
    const receiptSha256 = sha256(JSON.stringify(body));
    await writeFile(receiptPath, JSON.stringify({ ...body, receiptSha256 }));
    return receiptSha256;
  }

  async function rejectForgedFile(rel, change, error) {
    const path = join(outDir, rel);
    const original = receipt.files[rel] && await readFile(path);
    const bytes = change(original);
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, bytes);
      const receiptSha256 = await forgeReceipt((body) => {
        body.files[rel] = { bytes: bytes.length, sha256: sha256(bytes) };
      });
      await assert.rejects(verifyBGuardProductionArtifact(outDir, testSha), error);
      if (rel === receipt.bGuardNative.wasmAssetFile) {
        await assert.rejects(
          assertBGuardProductionUploadApproved(outDir, { ...validApproval, receiptSha256 }, { readGit: cleanGit }),
          error,
        );
      }
    } finally {
      if (original) await writeFile(path, original);
      else await rm(path);
      await writeFile(receiptPath, originalReceiptText);
    }
  }

  await t.test("a rewritten receipt cannot authorize a swapped B-Guard WASM", async () => {
    await rejectForgedFile(receipt.bGuardNative.wasmAssetFile, (original) => {
      const swapped = Buffer.from(original);
      swapped[swapped.length - 1] ^= 0xff;
      return swapped;
    }, /b_guard_production_served_wasm_mismatch/);
  });
  await t.test("both paths must use the new solver and local inventory cannot call an API", async () => {
    for (const rel of [receipt.workers.stockEntry, receipt.workers.solverEntry]) {
      await rejectForgedFile(rel, (bytes) =>
        Buffer.from(bytes.toString().replaceAll(receipt.bGuardNative.wasmSha256, "e".repeat(64))),
      /b_guard_production_worker_native_mismatch/);
    }
    await rejectForgedFile(receipt.workers.stockEntry, (bytes) =>
      Buffer.from(`${bytes}\nfetch("/api/forecast")`), /b_guard_production_stock_worker_not_local/);
  });
  await t.test("production rejects the staging forecast panel even with a rewritten receipt", async () => {
    await rejectForgedFile("index.html", (bytes) =>
      Buffer.from(bytes.toString() + '<div data-testid="preview-expected-supply"></div>'),
      /b_guard_production_forbidden_marker/);
  });
  await t.test("a rewritten receipt cannot authorize tampered retained B-1 bytes", async () => {
    await rejectForgedFile(liveEntry, () => Buffer.from("tampered"), /b_guard_production_retained_file_mismatch/);
  });
  await t.test("a rewritten receipt cannot authorize a changed previous B-Guard script", async () => {
    await rejectForgedFile("assets/uiAdapter-bg-BLSl9Vjy.js", () => Buffer.from("tampered"), /b_guard_production_retained_file_mismatch/);
  });
  await t.test("a rewritten receipt cannot replace a retained stock worker or a shared chunk", async () => {
    await rejectForgedFile(receipt.workers.stockEntry, (bytes) => Buffer.concat([bytes, Buffer.from("\n")]),
      /b_guard_production_shared_stock_asset_mismatch/);
    await rejectForgedFile("assets/stockSession-bg-ORtYRtd_.js", () => Buffer.from("tampered"),
      /b_guard_production_retained_file_mismatch/);
    await rejectForgedFile("assets/index-bg-DvWnR9iw.css", () => Buffer.from("tampered"),
      /b_guard_production_shared_stock_asset_mismatch/);
    await rejectForgedFile("assets/index-bg-D0BYP1E9.css", () => Buffer.from("tampered"),
      /b_guard_production_retained_file_mismatch/);
    await rejectForgedFile("assets/browserWorker-bg-C0x99PPa.js", () => Buffer.from("tampered"),
      /b_guard_production_retained_file_mismatch/);
    await rejectForgedFile("assets/browserStockWorker-bg-DWRU9wa9.js", () => Buffer.from("tampered"),
      /b_guard_production_retained_file_mismatch/);
    await rejectForgedFile("assets/browserStockWorker-bg-Bqf27brA.js", () => Buffer.from("tampered"),
      /b_guard_production_retained_file_mismatch/);
    await rejectForgedFile("assets/supplyForecastRuntime-bg-BpgpOzmm.js", () => Buffer.from("tampered"),
      /b_guard_production_shared_stock_asset_mismatch/);
  });
  await t.test("a rewritten receipt cannot substitute the old solver or its workers", async () => {
    for (const rel of [formerWasm, "assets/browserWorker-bg-BEv6tcTh.js", "assets/browserAuditWorker-bg-DxVd1_R7.js"]) {
      await rejectForgedFile(rel, () => Buffer.from("tampered"), /b_guard_production_retained_file_mismatch/);
    }
  });
  await t.test("a rewritten receipt cannot authorize an unpinned Solver A WASM", async () => {
    await rejectForgedFile("wasm/service-fused-h14-fake.wasm", () => Buffer.from("fake"), /b_guard_production_solver_a_file_packaged/);
  });
  await t.test("an unversioned script cannot inherit the grouped immutable cache policy", async () => {
    await rejectForgedFile("assets/example-bg-latest.js", () => Buffer.from("void 0"),
      /b_guard_production_unversioned_script/);
  });
  await t.test("a rewritten receipt cannot undercount the retained files", async () => {
    try {
      await forgeReceipt((body) => { body.coexistence.retainedFileCount--; });
      await assert.rejects(verifyBGuardProductionArtifact(outDir, testSha), /b_guard_production_coexistence_mismatch/);
    } finally {
      await writeFile(receiptPath, originalReceiptText);
    }
  });
  await t.test("a rewritten receipt cannot hide active references to B-1", async () => {
    for (const [rel, leak] of [
      ["index.html", `/${liveEntry}`],
      ["ja/index.html", "/assets/uiAdapter-bg-BLSl9Vjy.js"],
      [receipt.workers.solverEntry, "./browserWorker-Dp7BlEnn.js"],
      [receipt.workers.auditEntry, liveCodeHash],
      [".vite/manifest.json", "assets/incidentTransport-CY4vqrCH.js"],
      [".vite/certified-boundary.json", "service-fused-h14-v1"],
    ]) {
      await rejectForgedFile(rel, (original) => rel.endsWith(".json")
        ? Buffer.from(JSON.stringify({ ...JSON.parse(original), leak }))
        : Buffer.from(`${original}\n/*${leak}*/`), /b_guard_production_retained_reference/);
    }
  });

  // Dirty-tree build receipt is rejected by upload gate even if live tree is clean.
  const dirtyReceiptSha = await forgeReceipt((body) => { body.gitTreeClean = false; });
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, receiptSha256: dirtyReceiptSha }, { readGit: cleanGit }),
    /b_guard_production_receipt_not_from_clean_tree/,
  );
  await writeFile(join(outDir, B_GUARD_PRODUCTION_RECEIPT), originalReceiptText);

  // Isolated no-coexistence artifact is rejected by upload approval gate.
  const noCoexistDir = join(dir, "dist-no-coexistence");
  const noCoexistReceipt = await buildBGuardProduction({
    outDir: noCoexistDir,
    sourceSha: testSha,
    includeCoexistence: false,
    readGit: cleanGit,
  });
  assert.equal(noCoexistReceipt.coexistence.retainedGenerationCount, 0);
  assert.equal(noCoexistReceipt.coexistence.retainedFileCount, 0);
  await assert.rejects(
    assertBGuardProductionUploadApproved(
      noCoexistDir,
      { ...validApproval, receiptSha256: noCoexistReceipt.receiptSha256 },
      { readGit: cleanGit },
    ),
    /b_guard_production_coexistence_required/,
  );

  // Lazy incident transport chunk uses B-Guard codeHash (not Solver A) and is not unaliased.
  const manifest = JSON.parse(await readFile(join(outDir, ".vite/manifest.json"), "utf8"));
  assert.equal(Object.hasOwn(manifest, "src/incidentTransport.ts"), false);
  const normalizedInitial = boundary.initialModules.map((id) => id.replaceAll("\\", "/"));
  assert.equal(normalizedInitial.some((id) => id.endsWith("/src/analytics/useBOutcomePort.ts")), false);
  assert.equal(normalizedInitial.some((id) => id.endsWith("/src/bGuard/disabledOutcomePort.ts")), true);
  assert.equal(normalizedInitial.some((id) => id.endsWith("/src/bGuard/productionPreviewSupply.ts")), true);
  assert.equal(normalizedInitial.some((id) => id.endsWith("/src/components/PreviewSupply.tsx")), false);
  const incidentEntry = manifest["src/bGuard/incidentTransport.ts"];
  assert.ok(incidentEntry?.file, "Expected aliased src/bGuard/incidentTransport.ts chunk in manifest");
  const incidentChunkCode = await readFile(join(outDir, incidentEntry.file), "utf8");
  assert.ok(incidentChunkCode.includes("/api/recalculation-incident"));
  const incidentGraphCodes = [incidentChunkCode];
  for (const dep of incidentEntry.imports ?? []) {
    if (manifest[dep]?.file) incidentGraphCodes.push(await readFile(join(outDir, manifest[dep].file), "utf8"));
  }
  assert.ok(incidentGraphCodes.join("\n").includes(receipt.bGuardNative.sourceHash));

  await t.test("production site excludes optional detailed outcome consent/transport and privacy disclosure", async () => {
    const activeJsFiles = Object.keys(receipt.files).filter(
      (rel) => rel.startsWith("assets/") && rel.endsWith(".js") && !retained.has(rel),
    );
    const activeJs = (await Promise.all(activeJsFiles.map((rel) => readFile(join(outDir, rel), "utf8")))).join("\n");
    assert.ok(activeJs.includes("/api/events"), "Expected anonymous aggregate stats endpoint");
    assert.equal(activeJs.includes("b-outcome-v1"), false, "Must not ship optional relational outcome action");
    assert.equal(activeJs.includes("/api/outcomes"), false, "Must not ship optional relational outcome endpoint");
    for (const marker of [
      "preview-current-candidate",
      "preview-verification",
      "현재 재고 기준 최적 행동",
      "조건부 모델 검증",
      "Best action with current stock",
      "Conditional model verification",
      "現在の在庫での最適行動",
      "条件付きモデルの検証",
    ]) {
      assert.equal(activeJs.includes(marker), false, `Must not ship preview evidence marker: ${marker}`);
    }

    for (const [rel, forbidden] of [
      ["privacy.html", "선택 사항: B 상세 결과 기록"],
      ["en/privacy.html", "Optional detailed B result reports"],
      ["ja/privacy.html", "任意のB詳細結果レポート"],
    ]) {
      const html = await readFile(join(outDir, rel), "utf8");
      assert.equal(html.includes(forbidden), false, `${rel} must not contain ${forbidden}`);
    }

    await rejectForgedFile(
      "en/privacy.html",
      (original) =>
        Buffer.from(
          original.toString("utf8").replace("</article>", "<p>Optional detailed B result reports</p></article>"),
          "utf8",
        ),
      /b_guard_production_privacy_mismatch:en\/privacy\.html/,
    );
    await rejectForgedFile(
      manifest["index.html"].file,
      (original) => Buffer.from(`${original.toString("utf8")}\n// b-outcome-v1`, "utf8"),
      /b_guard_production_forbidden_marker/,
    );
    await rejectForgedFile(
      manifest["index.html"].file,
      (original) => Buffer.from(`${original.toString("utf8")}\n// preview-current-candidate`, "utf8"),
      /b_guard_production_forbidden_marker/,
    );
  });

  // Tampering any packaged file invalidates both verification and upload approval.
  const indexPath = join(outDir, "index.html");
  const originalHtml = await readFile(indexPath, "utf8");
  await writeFile(indexPath, `${originalHtml}\n<!-- tampered -->`);
  await assert.rejects(
    verifyBGuardProductionArtifact(outDir, testSha),
    /b_guard_production_file_tampered:index\.html/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, validApproval, { readGit: cleanGit }),
    /b_guard_production_file_tampered:index\.html/,
  );

  // Restoring index.html and tampering receipt publicationApproved must still fail closed.
  await writeFile(indexPath, originalHtml);
  const tamperedReceipt = { ...receipt, publicationApproved: true };
  await writeFile(join(outDir, B_GUARD_PRODUCTION_RECEIPT), JSON.stringify(tamperedReceipt, null, 2));
  await assert.rejects(
    verifyBGuardProductionArtifact(outDir, testSha),
    /b_guard_production_receipt_must_stay_unapproved/,
  );
});

test("assertSafeOutDir refuses repo root, ancestor directories, filesystem root, home, and source trees", async (t) => {
  const repoRoot = resolve(import.meta.dirname, "..");
  assert.throws(() => assertSafeOutDir(repoRoot, repoRoot), /b_guard_production_unsafe_out_dir/);
  assert.throws(() => assertSafeOutDir(resolve(repoRoot, ".."), repoRoot), /b_guard_production_unsafe_out_dir/);
  assert.throws(() => assertSafeOutDir("/", repoRoot), /b_guard_production_unsafe_out_dir/);
  assert.throws(() => assertSafeOutDir(homedir(), repoRoot), /b_guard_production_unsafe_out_dir/);

  const scratch = await mkdtemp(join(tmpdir(), "b-guard-safe-outdir-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, "package.json"), "{}");
  assert.throws(() => assertSafeOutDir(scratch, repoRoot), /b_guard_production_unsafe_out_dir/);
  assert.doesNotThrow(() => assertSafeOutDir(join(scratch, "dist"), repoRoot));
});

test("assertProductionWorkerWranglerConfig rejects missing STATS, D1, or rate-limiter bindings", () => {
  const valid = `
name = "collection-kit-site-production"
[vars]
SITE_ENV = "production"
FORECAST_RUNTIME_MODE = "enabled"
[[services]]
binding = "STATS"
service = "collection-kit-stats"
[secrets]
required = ["STATS_HEALTH_PROBE_TOKEN"]
[[d1_databases]]
binding = "FORECAST_DB"
[[d1_databases]]
binding = "USAGE_GUARD_DB"
[[ratelimits]]
name = "FORECAST_RATE_LIMITER"
[[ratelimits]]
name = "STATS_HEALTH_RATE_LIMITER"
`;
  assert.doesNotThrow(() => assertProductionWorkerWranglerConfig(valid));
  assert.throws(
    () => assertProductionWorkerWranglerConfig(valid.replace('binding = "STATS"', 'binding = "OTHER"')),
    /b_guard_production_wrangler_mismatch:binding = "STATS"/,
  );
  assert.throws(
    () => assertProductionWorkerWranglerConfig(valid.replace('FORECAST_RUNTIME_MODE = "enabled"', 'FORECAST_RUNTIME_MODE = "off"')),
    /b_guard_production_wrangler_mismatch:FORECAST_RUNTIME_MODE = "enabled"/,
  );
});
