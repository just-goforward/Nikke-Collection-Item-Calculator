import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Manifest } from "vite";
import previewTrust from "../preview-gateway/trust.json" with { type: "json" };
import retention from "../rollback/production/retained.json" with { type: "json" };
import enrollment from "../site-worker/production-root-release-v1.json" with { type: "json" };
import { portablePath, portablePins } from "../src/serviceH14/portablePins.ts";
import type { BGuardWorkerChunkGraph } from "./b-guard-bundle-boundary.ts";
import { assertBGuardNative } from "./b-guard-native-integrity.ts";
import { renderSitemap } from "./localized-pages.ts";
import { retainedAssetPins } from "./production-asset-coexistence.ts";
import target from "./root-conditional-target.json" with { type: "json" };

type RootStatsProductModule = {
  assertRootStatsAssets(
    dist: string,
    manifest: Manifest,
    provenOrphans?: readonly string[],
  ): Promise<void>;
  assertRootStatsPrivacy(dist: string): Promise<void>;
};

const { assertRootStatsAssets, assertRootStatsPrivacy } = (await import(
  new URL("./root-stats-product.mjs", import.meta.url).href
)) as RootStatsProductModule;

export const B_GUARD_PRODUCTION_PROFILE = "b-guard-production-root-v1";
export const B_GUARD_PRODUCTION_RECEIPT = ".vite/b-guard-production.json";
export const PRODUCTION_SITE_WORKER = "collection-kit-site-production";
export const PRODUCTION_HOSTNAME = "nikkecollection.com";
export const PRODUCTION_ACCOUNT_ID = "15be33fd20ea78eb3d60b719be831148";

const ROOT = resolve(import.meta.dirname, "..");
const ASSETS_IGNORE = "/.vite/\n";
const IMMUTABLE = "Cache-Control: public, max-age=31536000, immutable";
const ORPHAN_RE = /^(?:worker|previewCalendar|previewTimedSupplyReader)-[\w-]+\.js$/;
const FINGERPRINTED_ASSET_RE = /^assets\/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/;

const REQUIRED_SOLVER_WORKER_MODULES = [
  "src/bGuard/browserWorker.ts",
  "src/bGuard/workerHandler.ts",
  "src/bGuard/controller.ts",
  "src/bGuard/binding.ts",
  "src/bGuard/adaptiveDecision.ts",
  "src/bGuard/rescueWitness.ts",
  "src/bGuard/earlyCertification.ts",
  "src/bGuard/wasmBackend.ts",
  "src/bGuard/loader.ts",
  "src/bGuard/profile.ts",
  "src/lib/productionRootOrigin.ts",
  "src/lib/previewJoint.ts",
  "src/lib/forecastRead.ts",
  "shared/conditionalSupplyDocument.ts",
] as const;

const REQUIRED_AUDIT_WORKER_MODULES = [
  "src/bGuard/browserAuditWorker.ts",
  "src/bGuard/auditWorkerHandler.ts",
  "src/bGuard/rescueWitness.ts",
  "src/bGuard/earlyCertification.ts",
  "src/serviceH14/sourcePlan.ts",
  "src/serviceH14/adaptiveExchange.ts",
] as const;

const FORBIDDEN_MARKERS = [
  "staging.nikkecollection.com",
  "/preview/",
  "preview:collectionThemeMode",
  "preview:nikke:legacy-reload-input:v1",
  previewTrust.publicKeyBase64,
  "nikke.preview.conditional-joint-supply.v2",
  target.isolatedCandidatePublicKeyBase64,
  "root_candidate_local_origin_required",
  '"/wasm/service-fused-h14-',
  "'/wasm/service-fused-h14-",
  "`/wasm/service-fused-h14-",
  "BEGIN PRIVATE KEY",
  "CLOUDFLARE_API_TOKEN=",
  "NPM_TOKEN=",
  "forecast-async-test",
  "native_worker_prohibited",
  "C:/Users/",
] as const;

export type BGuardProductionFilePin = { bytes: number; sha256: string };

export type BGuardProductionReceiptBody = {
  version: 1;
  profile: typeof B_GUARD_PRODUCTION_PROFILE;
  publicationApproved: false;
  deploymentApproved: false;
  approvalGate: "EXPLICIT_OPERATOR_APPROVAL_REQUIRED";
  worker: typeof PRODUCTION_SITE_WORKER;
  hostname: typeof PRODUCTION_HOSTNAME;
  sourceSha: string;
  gitTreeClean: boolean;
  bGuardNative: {
    profileId: string;
    sourceHash: string;
    wasmSha256: string;
    wasmByteLength: number;
    wasmAssetFile: string;
    abiBase: number;
  };
  conditionalJoint: {
    read: string;
    domain: string;
    keyId: string;
    publicKeyBase64: string;
  };
  workers: {
    solverEntry: string;
    auditEntry: string;
  };
  coexistence: {
    retainedGenerationCount: number;
    retainedFileCount: number;
  };
  orphansOmitted: string[];
  files: Record<string, BGuardProductionFilePin>;
};

export type BGuardProductionReceipt = BGuardProductionReceiptBody & {
  receiptSha256: string;
};

export type BGuardProductionApproval = {
  profile: typeof B_GUARD_PRODUCTION_PROFILE;
  publicationApproved: true;
  deploymentApproved: true;
  worker: typeof PRODUCTION_SITE_WORKER;
  hostname: typeof PRODUCTION_HOSTNAME;
  accountId: typeof PRODUCTION_ACCOUNT_ID;
  sourceSha: string;
  receiptSha256: string;
  wasmSha256: string;
  nativeSourceHash: string;
  approvalRef: string;
  approvedBy: string;
};

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function computeReceiptSha256(body: BGuardProductionReceiptBody): string {
  return sha256(JSON.stringify(body));
}

async function regularBytes(path: string): Promise<Uint8Array> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`b_guard_production_not_regular:${path}`);
  }
  return readFile(path);
}

async function filesIn(directory: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(directory, prefix), { withFileTypes: true });
  const paths = await Promise.all(
    entries.map((entry) => {
      const rel = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`b_guard_production_symlink:${rel}`);
      return entry.isDirectory() ? filesIn(directory, `${rel}/`) : [rel];
    }),
  );
  return paths.flat().sort();
}

export function assertProductionWorkerWranglerConfig(tomlText: string): void {
  const lines = tomlText.replace(/\r\n/g, "\n").split("\n");
  for (const required of [
    `name = "${PRODUCTION_SITE_WORKER}"`,
    'SITE_ENV = "production"',
    'FORECAST_RUNTIME_MODE = "enabled"',
    'binding = "STATS"',
    'service = "collection-kit-stats"',
    'binding = "FORECAST_DB"',
    'binding = "USAGE_GUARD_DB"',
    'name = "FORECAST_RATE_LIMITER"',
    'name = "STATS_HEALTH_RATE_LIMITER"',
    'required = ["STATS_HEALTH_PROBE_TOKEN"]',
  ]) {
    if (!lines.some((line) => line.trim() === required)) {
      throw new Error(`b_guard_production_wrangler_mismatch:${required}`);
    }
  }
}

function assertDualWorkerBoundary(
  boundary: {
    version?: unknown;
    perWorker?: BGuardWorkerChunkGraph[];
  },
): { solver: BGuardWorkerChunkGraph; audit: BGuardWorkerChunkGraph } {
  if (boundary?.version !== "certified-initial-boundary-v1" || !Array.isArray(boundary.perWorker)) {
    throw new Error("b_guard_production_boundary_invalid");
  }
  const sources = boundary.perWorker.map((w) => w.source);
  if (sources.includes("src/serviceH14/browserWorker.ts" as never)) {
    throw new Error("b_guard_production_unexpected_solver_a_worker");
  }
  if (sources.includes("src/certifiedRuntime/browserWorker.ts" as never)) {
    throw new Error("b_guard_production_unexpected_legacy_certified_worker");
  }
  const solver = boundary.perWorker.find((w) => w.source === "src/bGuard/browserWorker.ts");
  const audit = boundary.perWorker.find((w) => w.source === "src/bGuard/browserAuditWorker.ts");
  if (!solver || !audit) throw new Error("b_guard_production_dual_worker_missing");

  for (const mod of REQUIRED_SOLVER_WORKER_MODULES) {
    if (!solver.modules.includes(mod)) {
      throw new Error(`b_guard_production_solver_module_missing:${mod}`);
    }
  }
  if (solver.modules.includes("src/lib/rootCandidate.ts")) {
    throw new Error("b_guard_production_solver_unaliased_root_candidate");
  }
  for (const mod of REQUIRED_AUDIT_WORKER_MODULES) {
    if (!audit.modules.includes(mod)) {
      throw new Error(`b_guard_production_audit_module_missing:${mod}`);
    }
  }
  for (const worker of [solver, audit]) {
    for (const mod of worker.modules) {
      if (/src\/localH14|\.artifacts|fixtureCatalog/.test(mod)) {
        throw new Error(`b_guard_production_forbidden_worker_module:${mod}`);
      }
    }
  }
  return { solver, audit };
}

function buildProductionHeaders(
  packagedFiles: readonly string[],
  bGuardWasmAsset: string,
  retainedAssets: readonly string[],
): string {
  const immutable = new Set<string>();
  for (const file of packagedFiles) {
    if (FINGERPRINTED_ASSET_RE.test(file)) immutable.add(`/${file}`);
  }
  for (const file of retainedAssets) {
    if (FINGERPRINTED_ASSET_RE.test(file)) immutable.add(`/${file}`);
  }
  immutable.add(`/${bGuardWasmAsset}`);
  for (const pin of portablePins) immutable.add(`/${portablePath(pin)}`);
  immutable.add("/fonts/*");

  const sorted = [...immutable].sort();
  if (sorted.length > 100) {
    throw new Error(`b_guard_production_headers_rule_limit:${sorted.length}`);
  }
  const headers = sorted.map((path) => `${path}\n  ${IMMUTABLE}\n`).join("\n");
  if (headers.split("\n").some((line) => line.length > 2000)) {
    throw new Error("b_guard_production_headers_line_limit");
  }
  return headers;
}

export type GitTreeState = { head: string; clean: boolean };

export function readGitTreeState(rootDir = ROOT): GitTreeState {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).trim();
  assert.match(head, /^[0-9a-f]{40}$/, "b_guard_production_git_head_invalid");
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: rootDir,
    encoding: "utf8",
  }).trim();
  return { head, clean: status === "" };
}

export function assertSafeOutDir(outDirInput: string, rootDir = ROOT): string {
  const resolved = resolve(outDirInput);
  const home = resolve(homedir());
  const root = resolve(rootDir);
  if (
    resolved === sep ||
    resolved === dirname(resolved) ||
    resolved === home ||
    resolved === root ||
    root.startsWith(`${resolved}${sep}`)
  ) {
    throw new Error(`b_guard_production_unsafe_out_dir:${resolved}`);
  }
  for (const sentinel of [".git", "package.json", "src"]) {
    if (existsSync(join(resolved, sentinel))) {
      throw new Error(`b_guard_production_unsafe_out_dir:${resolved}`);
    }
  }
  return resolved;
}

export async function buildBGuardProduction(options: {
  outDir: string;
  sourceSha?: string;
  includeCoexistence?: boolean;
  allowDirty?: boolean;
  readGit?: () => GitTreeState;
}): Promise<BGuardProductionReceipt> {
  const outDir = assertSafeOutDir(options.outDir);
  const gitState = (options.readGit ?? readGitTreeState)();
  const sourceSha = options.sourceSha ?? gitState.head;
  const includeCoexistence = options.includeCoexistence ?? true;
  const allowDirty = options.allowDirty ?? false;
  assert.match(sourceSha, /^[0-9a-f]{40}$/, "b_guard_production_source_sha_invalid");
  const gitTreeClean = gitState.clean && gitState.head === sourceSha;
  if (!gitTreeClean && !allowDirty) {
    throw new Error("b_guard_production_dirty_working_tree");
  }

  assertProductionWorkerWranglerConfig(
    await readFile(join(ROOT, "site-worker/production.wrangler.toml"), "utf8"),
  );
  const native = await assertBGuardNative(ROOT);
  const wasmPrefix = native.wasm.relativePath.replace(/^\.\//, "").replace(/\.wasm$/, "");

  const tempRoot = await mkdtemp(join(dirname(outDir), ".b-guard-prod-vite-"));
  const viteBuildDir = join(tempRoot, "vite");
  try {
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(
        ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "CARGO_HOME", "RUSTUP_HOME", "NODE_COMPILE_CACHE"]
          .filter((k) => process.env[k] !== undefined)
          .map((k) => [k, process.env[k]]),
      ),
      VITE_SERVICE_CERTIFIED_SOLVER: "true",
      VITE_B_GUARD_SOLVER: "true",
      VITE_FORECAST_RUNTIME: "bundled",
      VITE_ROOT_CONDITIONAL_PUBLIC_KEY: enrollment.publicKeyBase64,
      GITHUB_SHA: sourceSha,
      B_GUARD_OUT_DIR: viteBuildDir,
    };

    const result = spawnSync(
      process.execPath,
      [
        join(ROOT, "node_modules/vite/bin/vite.js"),
        "build",
        "--configLoader",
        "native",
        "--config",
        join(ROOT, "scripts/b-guard-production.vite.config.ts"),
        "--outDir",
        viteBuildDir,
      ],
      { cwd: ROOT, env, encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `b_guard_production_vite_failed: ${result.error?.message ?? ""} ${result.stdout ?? ""} ${result.stderr ?? ""}`,
      );
    }

    const manifest = JSON.parse(
      await readFile(join(viteBuildDir, ".vite/manifest.json"), "utf8"),
    ) as Manifest;
    const boundary = JSON.parse(
      await readFile(join(viteBuildDir, ".vite/certified-boundary.json"), "utf8"),
    ) as { version: string; perWorker: BGuardWorkerChunkGraph[] };
    const { solver, audit } = assertDualWorkerBoundary(boundary);

    const emittedAssets = await readdir(join(viteBuildDir, "assets"));
    const orphans = emittedAssets.filter((name) => ORPHAN_RE.test(name)).sort();
    const bGuardWasmMatches = emittedAssets.filter(
      (name) => name.startsWith(wasmPrefix) && name.endsWith(".wasm"),
    );
    if (bGuardWasmMatches.length !== 1) {
      throw new Error(`b_guard_production_wasm_asset_count:${bGuardWasmMatches.length}`);
    }
    const wasmAssetFile = `assets/${bGuardWasmMatches[0]!}`;
    const unexpectedWasm = emittedAssets.filter(
      (name) => name.endsWith(".wasm") && name !== bGuardWasmMatches[0],
    );
    if (unexpectedWasm.length > 0) {
      throw new Error(`b_guard_production_unexpected_wasm:${unexpectedWasm.join(",")}`);
    }

    const pages = ["index", "privacy", "terms", "licenses"];
    const baseFiles = [
      ...emittedAssets.filter((name) => !orphans.includes(name)).map((name) => `assets/${name}`),
      ...["", "en/", "ja/"].flatMap((dir) => pages.map((p) => `${dir}${p}.html`)),
      "robots.txt",
      "llms.txt",
      "sitemap.xml",
      "decision-production-catalog.json",
      "favicon-32.png",
      "icon-192.png",
      "third-party-licenses.md",
      ...["ko", "en", "ja"].map((l) => `og/collection-calculator-${l}.png`),
      ...portablePins.map(portablePath),
    ];

    const collectFonts = async (dir: string) => {
      for (const entry of await readdir(join(viteBuildDir, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isSymbolicLink()) throw new Error(`b_guard_production_symlink:${rel}`);
        if (entry.isDirectory()) await collectFonts(rel);
        else if (entry.isFile() && /\.(?:css|woff2|txt)$/i.test(rel)) baseFiles.push(rel);
      }
    };
    await collectFonts("fonts");
    if (!baseFiles.includes(solver.entryFile) || !baseFiles.includes(audit.entryFile)) {
      throw new Error("b_guard_production_worker_entry_not_packaged");
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    const fileMap: Record<string, BGuardProductionFilePin> = {};
    const expectedSitemap = renderSitemap().replaceAll("/preview/", "/");

    for (const rel of [...new Set(baseFiles)].sort()) {
      let bytes = Buffer.from(await regularBytes(join(viteBuildDir, rel)));
      if (/\.(?:html|xml)$/.test(rel)) {
        bytes = Buffer.from(bytes.toString("utf8").replaceAll("/preview/", "/"), "utf8");
      }
      if (rel.endsWith(".html")) {
        const robots = rel.endsWith("index.html")
          ? "index,follow,max-image-preview:large"
          : "index,follow";
        const html = bytes
          .toString("utf8")
          .replace('content="noindex,nofollow"', `content="${robots}"`)
          .replaceAll("preview:collectionThemeMode", "collectionThemeMode");
        assert.deepEqual(
          [...html.matchAll(/<meta name="robots" content="([^"]+)"/g)].map((m) => m[1]),
          [robots],
          `b_guard_production_robots_meta:${rel}`,
        );
        assert.ok(
          html.includes('"collectionThemeMode"') && !html.includes("preview:collectionThemeMode"),
          `b_guard_production_theme_key:${rel}`,
        );
        const canonical = `https://${PRODUCTION_HOSTNAME}/${rel.replace(/index\.html$/, "").replace(/\.html$/, "")}`;
        assert.ok(
          html.includes(`<link rel="canonical" href="${canonical}"`),
          `b_guard_production_canonical:${rel}:${canonical}`,
        );
        bytes = Buffer.from(html, "utf8");
      }
      if (rel === "robots.txt") {
        assert.equal(
          bytes.toString("utf8").trim(),
          `User-agent: *\nAllow: /\nSitemap: https://${PRODUCTION_HOSTNAME}/sitemap.xml`,
          "b_guard_production_robots_txt_mismatch",
        );
      }
      if (rel === "sitemap.xml") {
        assert.equal(bytes.toString("utf8"), expectedSitemap, "b_guard_production_sitemap_mismatch");
      }
      if (/\.(?:html|js|xml|json|css|md)$/.test(rel)) {
        const text = bytes.toString("utf8");
        for (const orphan of orphans) {
          if (text.includes(orphan)) {
            throw new Error(`b_guard_production_orphan_reference:${rel}:${orphan}`);
          }
        }
        for (const marker of FORBIDDEN_MARKERS) {
          if (text.includes(marker)) {
            throw new Error(`b_guard_production_forbidden_marker:${rel}:${marker}`);
          }
        }
      }
      const digest = sha256(bytes);
      if (rel === wasmAssetFile) {
        assert.equal(digest, native.wasm.sha256, "b_guard_production_wasm_sha_mismatch");
        assert.equal(bytes.byteLength, native.wasm.byteLength, "b_guard_production_wasm_size_mismatch");
      }
      if (rel.endsWith(".bin")) {
        const pin = portablePins.find((item) => portablePath(item) === rel);
        assert.ok(pin && digest === pin.sha256, `b_guard_production_proof_pin:${rel}`);
      }
      const targetPath = join(outDir, rel);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, bytes, { flag: "wx" });
      fileMap[rel] = { bytes: bytes.byteLength, sha256: digest };
    }

    // Stage retained rollback runtime assets for conflict-free coexistence with open legacy tabs.
    const retainedAssetFiles: string[] = [];
    let retainedGenerationCount = 0;
    if (includeCoexistence) {
      if (retention.version !== 1 || retention.generations.length !== 2) {
        throw new Error("b_guard_production_retention_invalid");
      }
      retainedGenerationCount = retention.generations.length;
      const retainedPins = retainedAssetPins(retention.generations);
      for (const pin of retainedPins.values()) {
        const rel = pin.url.slice(1);
        const srcPath = join(ROOT, "rollback/production/files", rel);
        const bytes = await regularBytes(srcPath);
        if (bytes.byteLength !== pin.bytes || sha256(bytes) !== pin.sha256) {
          throw new Error(`b_guard_production_retained_source_mismatch:${pin.url}`);
        }
        if (Object.hasOwn(fileMap, rel)) {
          if (fileMap[rel]!.sha256 !== pin.sha256 || fileMap[rel]!.bytes !== pin.bytes) {
            throw new Error(`b_guard_production_asset_url_conflict:${pin.url}`);
          }
          continue;
        }
        const destPath = join(outDir, rel);
        await mkdir(dirname(destPath), { recursive: true });
        await writeFile(destPath, bytes, { flag: "wx" });
        fileMap[rel] = { bytes: bytes.byteLength, sha256: pin.sha256 };
        retainedAssetFiles.push(rel);
      }
    }

    // Verify B-Stats page graph (/api/events, b-outcome-v1, Turnstile, COLLECTION_STATS_CONFIG) & privacy tables.
    await assertRootStatsAssets(outDir, manifest, orphans);
    await assertRootStatsPrivacy(outDir);

    // Verify required production runtime pins exist in emitted JS and B-Guard workers stay free of Solver A pins.
    for (const worker of [solver, audit]) {
      for (const chunk of worker.chunks) {
        const body = await readFile(join(outDir, chunk.file), "utf8");
        if (body.includes("service-fused-h14-")) {
          throw new Error(`b_guard_production_worker_solver_a_leak:${chunk.file}`);
        }
      }
    }
    const jsTexts = await Promise.all(
      Object.keys(fileMap)
        .filter((f) => f.startsWith("assets/") && f.endsWith(".js") && !retainedAssetFiles.includes(f))
        .map((f) => readFile(join(outDir, f), "utf8")),
    );
    const allJs = jsTexts.join("\n");
    for (const required of [
      enrollment.publicKeyBase64,
      target.domain,
      target.read,
      "production_root_origin_required",
      native.wasm.sha256,
      native.sourceHash,
      sourceSha,
    ]) {
      assert.ok(allJs.includes(required), `b_guard_production_js_pin_missing:${required}`);
    }

    // Write _headers and .assetsignore.
    const headers = buildProductionHeaders(Object.keys(fileMap), wasmAssetFile, retainedAssetFiles);
    await writeFile(join(outDir, "_headers"), headers, { flag: "wx" });
    fileMap["_headers"] = { bytes: Buffer.byteLength(headers), sha256: sha256(headers) };
    await writeFile(join(outDir, ".assetsignore"), ASSETS_IGNORE, { flag: "wx" });
    fileMap[".assetsignore"] = {
      bytes: Buffer.byteLength(ASSETS_IGNORE),
      sha256: sha256(ASSETS_IGNORE),
    };

    // Preserve .vite metadata excluded from public serving by .assetsignore.
    await mkdir(join(outDir, ".vite"), { recursive: true });
    for (const metaFile of [
      ".vite/manifest.json",
      ".vite/certified-boundary.json",
      ".vite/forecast-runtime.json",
    ]) {
      const bytes = await regularBytes(join(viteBuildDir, metaFile));
      await writeFile(join(outDir, metaFile), bytes, { flag: "wx" });
      fileMap[metaFile] = { bytes: bytes.byteLength, sha256: sha256(bytes) };
    }

    const sortedFiles = Object.fromEntries(
      Object.entries(fileMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    const body: BGuardProductionReceiptBody = {
      version: 1,
      profile: B_GUARD_PRODUCTION_PROFILE,
      publicationApproved: false,
      deploymentApproved: false,
      approvalGate: "EXPLICIT_OPERATOR_APPROVAL_REQUIRED",
      worker: PRODUCTION_SITE_WORKER,
      hostname: PRODUCTION_HOSTNAME,
      sourceSha,
      gitTreeClean,
      bGuardNative: {
        profileId: native.profileId,
        sourceHash: native.sourceHash,
        wasmSha256: native.wasm.sha256,
        wasmByteLength: native.wasm.byteLength,
        wasmAssetFile,
        abiBase: native.abi.base,
      },
      conditionalJoint: {
        read: enrollment.read,
        domain: enrollment.domain,
        keyId: enrollment.keyId,
        publicKeyBase64: enrollment.publicKeyBase64,
      },
      workers: {
        solverEntry: solver.entryFile,
        auditEntry: audit.entryFile,
      },
      coexistence: {
        retainedGenerationCount,
        retainedFileCount: retainedAssetFiles.length,
      },
      orphansOmitted: orphans,
      files: sortedFiles,
    };
    const receipt: BGuardProductionReceipt = { ...body, receiptSha256: computeReceiptSha256(body) };
    await writeFile(
      join(outDir, B_GUARD_PRODUCTION_RECEIPT),
      `${JSON.stringify(receipt, null, 2)}\n`,
      { flag: "wx" },
    );

    await verifyBGuardProductionArtifact(outDir, sourceSha);
    return receipt;
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

export async function verifyBGuardProductionArtifact(
  outDirInput: string,
  expectedSourceSha?: string,
): Promise<BGuardProductionReceipt> {
  const outDir = resolve(outDirInput);
  const receiptRaw = await regularBytes(join(outDir, B_GUARD_PRODUCTION_RECEIPT));
  const receipt = JSON.parse(Buffer.from(receiptRaw).toString("utf8")) as BGuardProductionReceipt;

  assert.equal(receipt.version, 1, "b_guard_production_receipt_version");
  assert.equal(receipt.profile, B_GUARD_PRODUCTION_PROFILE, "b_guard_production_receipt_profile");
  assert.equal(receipt.publicationApproved, false, "b_guard_production_receipt_must_stay_unapproved");
  assert.equal(receipt.deploymentApproved, false, "b_guard_production_receipt_must_stay_unapproved");
  assert.equal(receipt.approvalGate, "EXPLICIT_OPERATOR_APPROVAL_REQUIRED");
  assert.equal(receipt.worker, PRODUCTION_SITE_WORKER);
  assert.equal(receipt.hostname, PRODUCTION_HOSTNAME);
  assert.equal(typeof receipt.gitTreeClean, "boolean", "b_guard_production_receipt_git_flag_invalid");
  assert.match(receipt.sourceSha, /^[0-9a-f]{40}$/);
  if (expectedSourceSha !== undefined) {
    assert.equal(receipt.sourceSha, expectedSourceSha, "b_guard_production_source_sha_mismatch");
  }

  const { receiptSha256, ...body } = receipt;
  assert.equal(receiptSha256, computeReceiptSha256(body), "b_guard_production_receipt_hash_mismatch");

  const native = await assertBGuardNative(ROOT);
  const wasmPrefix = native.wasm.relativePath.replace(/^\.\//, "").replace(/\.wasm$/, "");
  assert.equal(receipt.bGuardNative.profileId, native.profileId, "b_guard_production_native_profile_drift");
  assert.equal(receipt.bGuardNative.sourceHash, native.sourceHash, "b_guard_production_native_source_drift");
  assert.equal(receipt.bGuardNative.wasmSha256, native.wasm.sha256, "b_guard_production_native_wasm_drift");
  assert.equal(receipt.bGuardNative.wasmByteLength, native.wasm.byteLength);
  assert.equal(receipt.bGuardNative.abiBase, native.abi.base);
  assert.ok(
    receipt.bGuardNative.wasmAssetFile.startsWith(`assets/${wasmPrefix}`) &&
      receipt.bGuardNative.wasmAssetFile.endsWith(".wasm"),
    "b_guard_production_wasm_asset_name_invalid",
  );
  assert.deepEqual(
    receipt.conditionalJoint,
    {
      read: enrollment.read,
      domain: enrollment.domain,
      keyId: enrollment.keyId,
      publicKeyBase64: enrollment.publicKeyBase64,
    },
    "b_guard_production_conditional_joint_mismatch",
  );

  const actualFiles = (await filesIn(outDir)).filter((f) => f !== B_GUARD_PRODUCTION_RECEIPT);
  const expectedFiles = Object.keys(receipt.files).sort();
  assert.deepEqual(actualFiles, expectedFiles, "b_guard_production_file_inventory_mismatch");

  const bytesByFile = new Map<string, Uint8Array>();
  for (const rel of actualFiles) {
    const bytes = await regularBytes(join(outDir, rel));
    const pin = receipt.files[rel]!;
    if (bytes.byteLength !== pin.bytes || sha256(bytes) !== pin.sha256) {
      throw new Error(`b_guard_production_file_tampered:${rel}`);
    }
    bytesByFile.set(rel, bytes);
  }

  // Bind the served B-Guard WASM bytes directly to the checked-in native pin (not just receipt metadata).
  const servedWasm = bytesByFile.get(receipt.bGuardNative.wasmAssetFile);
  if (!servedWasm || servedWasm.byteLength !== native.wasm.byteLength || sha256(servedWasm) !== native.wasm.sha256) {
    throw new Error("b_guard_production_served_wasm_mismatch");
  }

  // Verify retained coexistence files against rollback/production/retained.json when present.
  const retainedPins =
    receipt.coexistence.retainedFileCount > 0 ? retainedAssetPins(retention.generations) : new Map();
  const retainedRelPaths = new Set<string>();
  for (const pin of retainedPins.values()) {
    const rel = pin.url.slice(1);
    const bytes = bytesByFile.get(rel);
    if (!bytes || bytes.byteLength !== pin.bytes || sha256(bytes) !== pin.sha256) {
      throw new Error(`b_guard_production_retained_file_mismatch:${pin.url}`);
    }
    retainedRelPaths.add(rel);
  }

  // Reject any unexpected WASM binary (including Solver A WASM) outside the verified B-Guard WASM & retained pins.
  for (const rel of actualFiles) {
    if (rel.includes("service-fused-h14-")) {
      throw new Error(`b_guard_production_solver_a_file_packaged:${rel}`);
    }
    if (rel.endsWith(".wasm") && rel !== receipt.bGuardNative.wasmAssetFile && !retainedRelPaths.has(rel)) {
      throw new Error(`b_guard_production_unexpected_wasm:${rel}`);
    }
    if (rel.endsWith(".bin") && !retainedRelPaths.has(rel)) {
      const pin = portablePins.find((item) => portablePath(item) === rel);
      const bytes = bytesByFile.get(rel)!;
      if (!pin || sha256(bytes) !== pin.sha256) {
        throw new Error(`b_guard_production_proof_pin:${rel}`);
      }
    }
  }

  // Re-verify robots.txt, sitemap.xml, localized HTML SEO/canonical/robots, and forbidden markers.
  assert.equal(
    Buffer.from(bytesByFile.get("robots.txt") ?? []).toString("utf8").trim(),
    `User-agent: *\nAllow: /\nSitemap: https://${PRODUCTION_HOSTNAME}/sitemap.xml`,
    "b_guard_production_robots_txt_mismatch",
  );
  assert.equal(
    Buffer.from(bytesByFile.get("sitemap.xml") ?? []).toString("utf8"),
    renderSitemap().replaceAll("/preview/", "/"),
    "b_guard_production_sitemap_mismatch",
  );
  for (const rel of actualFiles) {
    if (rel.startsWith(".vite/") || retainedRelPaths.has(rel)) continue;
    if (rel.endsWith(".html")) {
      const html = Buffer.from(bytesByFile.get(rel)!).toString("utf8");
      const expectedRobots = rel.endsWith("index.html")
        ? "index,follow,max-image-preview:large"
        : "index,follow";
      assert.deepEqual(
        [...html.matchAll(/<meta name="robots" content="([^"]+)"/g)].map((m) => m[1]),
        [expectedRobots],
        `b_guard_production_robots_meta:${rel}`,
      );
      assert.ok(
        html.includes('"collectionThemeMode"') && !html.includes("preview:collectionThemeMode"),
        `b_guard_production_theme_key:${rel}`,
      );
      const canonical = `https://${PRODUCTION_HOSTNAME}/${rel.replace(/index\.html$/, "").replace(/\.html$/, "")}`;
      assert.ok(
        html.includes(`<link rel="canonical" href="${canonical}"`),
        `b_guard_production_canonical:${rel}:${canonical}`,
      );
    }
    if (/\.(?:html|js|xml|json|css|md)$/.test(rel)) {
      const text = Buffer.from(bytesByFile.get(rel)!).toString("utf8");
      for (const orphan of receipt.orphansOmitted) {
        if (text.includes(orphan)) {
          throw new Error(`b_guard_production_orphan_reference:${rel}:${orphan}`);
        }
      }
      for (const marker of FORBIDDEN_MARKERS) {
        if (text.includes(marker)) {
          throw new Error(`b_guard_production_forbidden_marker:${rel}:${marker}`);
        }
      }
    }
  }

  // Re-verify _headers and .assetsignore directly against the packaged file inventory.
  const expectedHeaders = buildProductionHeaders(
    actualFiles.filter((f) => f !== "_headers" && f !== ".assetsignore" && !f.startsWith(".vite/")),
    receipt.bGuardNative.wasmAssetFile,
    [...retainedRelPaths],
  );
  const actualHeaders = Buffer.from(bytesByFile.get("_headers") ?? []).toString("utf8");
  assert.equal(actualHeaders, expectedHeaders, "b_guard_production_headers_mismatch");
  assert.equal(actualHeaders.includes("noindex"), false, "b_guard_production_headers_noindex");
  assert.equal(
    Buffer.from(bytesByFile.get(".assetsignore") ?? []).toString("utf8"),
    ASSETS_IGNORE,
    "b_guard_production_assetsignore_mismatch",
  );

  // Re-verify dual-worker boundary and zero Solver A references in either B-Guard worker bundle.
  const boundary = JSON.parse(
    Buffer.from(bytesByFile.get(".vite/certified-boundary.json") ?? []).toString("utf8"),
  ) as { version: string; perWorker: BGuardWorkerChunkGraph[] };
  const { solver, audit } = assertDualWorkerBoundary(boundary);
  assert.equal(solver.entryFile, receipt.workers.solverEntry);
  assert.equal(audit.entryFile, receipt.workers.auditEntry);
  for (const worker of [solver, audit]) {
    for (const chunk of worker.chunks) {
      const bodyText = Buffer.from(bytesByFile.get(chunk.file) ?? []).toString("utf8");
      assert.ok(bodyText.length > 0, `b_guard_production_worker_chunk_missing:${chunk.file}`);
      if (bodyText.includes("service-fused-h14-")) {
        throw new Error(`b_guard_production_worker_solver_a_leak:${chunk.file}`);
      }
    }
  }

  const manifest = JSON.parse(
    Buffer.from(bytesByFile.get(".vite/manifest.json") ?? []).toString("utf8"),
  ) as Manifest;
  await assertRootStatsAssets(outDir, manifest, receipt.orphansOmitted);
  await assertRootStatsPrivacy(outDir);

  const runtime = JSON.parse(
    Buffer.from(bytesByFile.get(".vite/forecast-runtime.json") ?? []).toString("utf8"),
  );
  if (!isDeepStrictEqual(runtime, { version: 1, mode: "bundled", keyId: "", publicKeyBase64: "" })) {
    throw new Error("b_guard_production_forecast_runtime_mismatch");
  }

  // Re-verify required runtime pins across non-retained emitted JS chunks.
  const emittedJs = actualFiles
    .filter((f) => f.startsWith("assets/") && f.endsWith(".js") && !retainedRelPaths.has(f))
    .map((f) => Buffer.from(bytesByFile.get(f)!).toString("utf8"))
    .join("\n");
  for (const required of [
    enrollment.publicKeyBase64,
    target.domain,
    target.read,
    "production_root_origin_required",
    native.wasm.sha256,
    native.sourceHash,
    receipt.sourceSha,
  ]) {
    assert.ok(emittedJs.includes(required), `b_guard_production_js_pin_missing:${required}`);
  }

  const entryChunk = manifest["index.html"];
  assert.ok(entryChunk?.isEntry, "b_guard_production_entry_missing");
  const entryJs = Buffer.from(bytesByFile.get(entryChunk.file) ?? []).toString("utf8");
  assert.ok(entryJs.includes(receipt.sourceSha), "b_guard_production_entry_sha_missing");

  return receipt;
}

/** Fail-closed production upload approval gate.
 * Packaging always emits `publicationApproved: false`; no upload may proceed
 * unless an explicit operator approval record matches the verified artifact,
 * clean git provenance, native WASM pin, commit SHA, account ID, and production
 * Wrangler bindings.
 */
export async function assertBGuardProductionUploadApproved(
  outDirInput: string,
  approval: unknown,
  options: { readGit?: () => GitTreeState } = {},
): Promise<{ receipt: BGuardProductionReceipt; approval: BGuardProductionApproval }> {
  if (!approval || typeof approval !== "object") {
    throw new Error("b_guard_production_approval_required");
  }
  const candidate = approval as Partial<BGuardProductionApproval>;
  if (candidate.publicationApproved !== true || candidate.deploymentApproved !== true) {
    throw new Error("b_guard_production_upload_not_approved");
  }
  if (
    candidate.profile !== B_GUARD_PRODUCTION_PROFILE ||
    candidate.worker !== PRODUCTION_SITE_WORKER ||
    candidate.hostname !== PRODUCTION_HOSTNAME ||
    candidate.accountId !== PRODUCTION_ACCOUNT_ID
  ) {
    throw new Error("b_guard_production_approval_target_mismatch");
  }
  if (
    typeof candidate.sourceSha !== "string" || !/^[0-9a-f]{40}$/.test(candidate.sourceSha) ||
    typeof candidate.receiptSha256 !== "string" || !/^[0-9a-f]{64}$/.test(candidate.receiptSha256) ||
    typeof candidate.wasmSha256 !== "string" || !/^[0-9a-f]{64}$/.test(candidate.wasmSha256) ||
    typeof candidate.nativeSourceHash !== "string" || !/^[0-9a-f]{64}$/.test(candidate.nativeSourceHash) ||
    typeof candidate.approvalRef !== "string" || candidate.approvalRef.trim().length < 8 ||
    typeof candidate.approvedBy !== "string" || candidate.approvedBy.trim().length < 2
  ) {
    throw new Error("b_guard_production_approval_fields_invalid");
  }

  assertProductionWorkerWranglerConfig(
    await readFile(join(ROOT, "site-worker/production.wrangler.toml"), "utf8"),
  );
  const gitState = (options.readGit ?? readGitTreeState)();
  if (!gitState.clean || gitState.head !== candidate.sourceSha) {
    throw new Error("b_guard_production_dirty_or_mismatched_git_tree");
  }
  const receipt = await verifyBGuardProductionArtifact(outDirInput, candidate.sourceSha);
  if (receipt.gitTreeClean !== true) {
    throw new Error("b_guard_production_receipt_not_from_clean_tree");
  }
  if (
    candidate.receiptSha256 !== receipt.receiptSha256 ||
    candidate.wasmSha256 !== receipt.bGuardNative.wasmSha256 ||
    candidate.nativeSourceHash !== receipt.bGuardNative.sourceHash
  ) {
    throw new Error("b_guard_production_approval_artifact_mismatch");
  }
  return { receipt, approval: candidate as BGuardProductionApproval };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let checkOnly = false;
  let allowDirty = false;
  let outDir = join(ROOT, ".tmp/b-guard-production");
  let sourceSha: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--check") checkOnly = true;
    else if (arg === "--allow-dirty") allowDirty = true;
    else if (arg === "--out-dir" && args[i + 1]) outDir = resolve(args[++i]!);
    else if (arg === "--source-sha" && args[i + 1]) sourceSha = args[++i]!;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const receipt = checkOnly
    ? await verifyBGuardProductionArtifact(outDir, sourceSha)
    : await buildBGuardProduction({
        outDir,
        allowDirty,
        ...(sourceSha !== undefined ? { sourceSha } : {}),
      });
  console.log(
    JSON.stringify({
      profile: receipt.profile,
      outDir,
      sourceSha: receipt.sourceSha,
      gitTreeClean: receipt.gitTreeClean,
      wasmAssetFile: receipt.bGuardNative.wasmAssetFile,
      wasmSha256: receipt.bGuardNative.wasmSha256,
      solverWorker: receipt.workers.solverEntry,
      auditWorker: receipt.workers.auditEntry,
      fileCount: Object.keys(receipt.files).length,
      retainedFiles: receipt.coexistence.retainedFileCount,
      receiptSha256: receipt.receiptSha256,
      publicationApproved: receipt.publicationApproved,
      deploymentApproved: receipt.deploymentApproved,
    }),
  );
}
