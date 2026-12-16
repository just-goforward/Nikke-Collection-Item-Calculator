import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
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

test("B-Guard production packager emits verified dual-worker root artifact with B-Stats, coexistence, and fail-closed approval gate", async (t) => {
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
  assert.equal(receipt.coexistence.retainedGenerationCount, 2);
  assert.ok(receipt.coexistence.retainedFileCount > 0);

  // Dual-worker boundary: both solver and audit workers present, zero Solver A worker or WASM.
  const boundary = JSON.parse(await readFile(join(outDir, ".vite/certified-boundary.json"), "utf8"));
  const workerSources = boundary.perWorker.map((w) => w.source).sort();
  assert.deepEqual(workerSources, [
    "src/bGuard/browserAuditWorker.ts",
    "src/bGuard/browserWorker.ts",
    "src/worker.ts",
  ]);
  assert.equal(
    Object.keys(receipt.files).some((f) => f.includes("service-fused-h14-")),
    false,
    "Solver A WASM must never be packaged in B-Guard production output",
  );

  // _headers stays within Cloudflare 100-rule limit and includes immutable rule for B-Guard WASM.
  const headers = await readFile(join(outDir, "_headers"), "utf8");
  const headerPaths = headers
    .split("\n")
    .filter((line) => line.startsWith("/"));
  assert.ok(headerPaths.length <= 100, `Expected <= 100 header rules, got ${headerPaths.length}`);
  assert.ok(headerPaths.includes(`/${receipt.bGuardNative.wasmAssetFile}`));
  assert.equal(headers.includes("noindex"), false, "Production root must remain indexable");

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

  // P2 regression: swapping B-Guard WASM bytes AND rewriting receipt.files + receiptSha256 must STILL fail closed!
  const wasmPath = join(outDir, receipt.bGuardNative.wasmAssetFile);
  const originalWasm = await readFile(wasmPath);
  const originalReceiptText = await readFile(join(outDir, B_GUARD_PRODUCTION_RECEIPT), "utf8");
  const swappedWasm = Buffer.from(originalWasm);
  swappedWasm[swappedWasm.length - 1] ^= 0xff;
  await writeFile(wasmPath, swappedWasm);
  const forgedBody = structuredClone(receipt);
  delete forgedBody.receiptSha256;
  forgedBody.files[receipt.bGuardNative.wasmAssetFile] = {
    bytes: swappedWasm.byteLength,
    sha256: createHash("sha256").update(swappedWasm).digest("hex"),
  };
  const forgedReceiptSha = createHash("sha256").update(JSON.stringify(forgedBody)).digest("hex");
  await writeFile(
    join(outDir, B_GUARD_PRODUCTION_RECEIPT),
    `${JSON.stringify({ ...forgedBody, receiptSha256: forgedReceiptSha }, null, 2)}\n`,
  );
  await assert.rejects(
    verifyBGuardProductionArtifact(outDir, testSha),
    /b_guard_production_served_wasm_mismatch/,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, receiptSha256: forgedReceiptSha }, { readGit: cleanGit }),
    /b_guard_production_served_wasm_mismatch/,
  );
  // Restore WASM & receipt.
  await writeFile(wasmPath, originalWasm);
  await writeFile(join(outDir, B_GUARD_PRODUCTION_RECEIPT), originalReceiptText);

  // P2 regression: dirty-tree build receipt (gitTreeClean: false) is rejected by upload gate even if live tree is clean.
  const dirtyBody = structuredClone(receipt);
  delete dirtyBody.receiptSha256;
  dirtyBody.gitTreeClean = false;
  const dirtyReceiptSha = createHash("sha256").update(JSON.stringify(dirtyBody)).digest("hex");
  await writeFile(
    join(outDir, B_GUARD_PRODUCTION_RECEIPT),
    `${JSON.stringify({ ...dirtyBody, receiptSha256: dirtyReceiptSha }, null, 2)}\n`,
  );
  await assert.rejects(
    assertBGuardProductionUploadApproved(outDir, { ...validApproval, receiptSha256: dirtyReceiptSha }, { readGit: cleanGit }),
    /b_guard_production_receipt_not_from_clean_tree/,
  );
  await writeFile(join(outDir, B_GUARD_PRODUCTION_RECEIPT), originalReceiptText);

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
