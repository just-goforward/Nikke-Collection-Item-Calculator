import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { parseSync, Visitor } from "oxc-parser";
import { parse } from "parse5";
import type { Manifest } from "vite";
import previewTrust from "../preview-gateway/trust.json" with { type: "json" };
import previousRoot from "../rollback/b-guard-production/previous-root.json" with { type: "json" };
import forecastRoot from "../rollback/b-guard-production/forecast-root.json" with { type: "json" };
import guideRoot from "../rollback/b-guard-production/guide-root.json" with { type: "json" };
import recalculationRoot from "../rollback/b-guard-production/recalculation-root.json" with { type: "json" };
import retention from "../rollback/b-guard-production/retained.json" with { type: "json" };
import solverRoot from "../rollback/b-guard-production/solver-root.json" with { type: "json" };
import stockRoot from "../rollback/b-guard-production/stock-root.json" with { type: "json" };
import {
  B_GUARD_PRODUCTION_PRIVACY_POLICY,
  FORBIDDEN_B_GUARD_PRIVACY_MARKERS,
} from "../shared/legal/bGuardProductionPrivacy.ts";
import { SITE_LOCALE_ORDER, type SiteLocale } from "../shared/siteLocales.ts";
import enrollment from "../site-worker/production-root-release-v1.json" with { type: "json" };
import { SERVICE_H14_BUILD } from "../src/serviceH14/generated/build.ts";
import { portablePath, portablePins } from "../src/serviceH14/portablePins.ts";
import type { BGuardWorkerChunkGraph } from "./b-guard-bundle-boundary.ts";
import { assertBGuardNative } from "./b-guard-native-integrity.ts";
import { legalPageFile, renderLegalPage } from "./legal-pages.ts";
import { renderSitemap } from "./localized-pages.ts";
import target from "./root-conditional-target.json" with { type: "json" };

export const B_GUARD_PRODUCTION_PROFILE = "b-guard-production-root-v1";
export const B_GUARD_PRODUCTION_RECEIPT = ".vite/b-guard-production.json";
export const PRODUCTION_SITE_WORKER = "collection-kit-site-production";
export const PRODUCTION_HOSTNAME = "nikkecollection.com";
export const PRODUCTION_ACCOUNT_ID = "15be33fd20ea78eb3d60b719be831148";
const PRODUCTION_STATS_INLINE_SCRIPT =
  'window.COLLECTION_STATS_CONFIG={endpoint:"https://nikkecollection.com",turnstileSiteKey:"0x4AAAAAADJiF42vmIlh7EOp"};';

const ROOT = resolve(import.meta.dirname, "..");
const ASSETS_IGNORE = "/.vite/\n";
const IMMUTABLE = "Cache-Control: public, max-age=31536000, immutable";
const ORPHAN_RE = /^(?:worker|previewCalendar|previewTimedSupplyReader)-[\w-]+\.js$/;
const FINGERPRINTED_ASSET_RE = /^assets\/[\w-]+-[\w-]{8}\.(?:js|css)$/;
const CONTENT_ADDRESSED_WASM_RE = /^wasm\/[^/]+-[0-9a-f]{64}\.wasm$/;
const ROOT_WASM_RE = /^assets\/b-guard-([0-9a-f]{64})-bg-[\w-]{8}\.wasm$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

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
  "BEGIN PRIVATE KEY",
  "CLOUDFLARE_API_TOKEN=",
  "NPM_TOKEN=",
  "forecast-async-test",
  "native_worker_prohibited",
  "C:/Users/",
  "b-outcome-v1",
  "/api/outcomes",
  "decision_outcome_v4",
  "/api/decision-outcomes",
  "preview-current-candidate",
  "preview-verification",
  "preview-expected-supply",
  "conditional-supply",
  "현재 재고 기준 최적 행동",
  "조건부 모델 검증",
  "계산에 사용한 14일 키트 조각 예보",
  "Best action with current stock",
  "Conditional model verification",
  "14-day kit piece forecast used for this calculation",
  "現在の在庫での最適行動",
  "条件付きモデルの検証",
  "計算に使用した14日間のキット素材予報",
] as const;

const PRIVACY_LOCALE_BY_FILE = new Map<string, SiteLocale>(
  SITE_LOCALE_ORDER.map((locale) => [legalPageFile("privacy", locale), locale]),
);

const ROOT_INDEX_PAGES = ["index.html", "en/index.html", "ja/index.html"] as const;

type Parse5Node = {
  tagName?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: Parse5Node[];
};

function htmlAttr(node: Parse5Node, name: string): string | undefined {
  return node.attrs?.find((a) => a.name === name)?.value;
}

function emittedImports(file: string, code: string): Set<string> {
  const parsed = parseSync(file, code, { lang: "js", sourceType: "module" });
  assert.equal(parsed.errors.length, 0, `b_guard_production_invalid_emitted_js:${file}`);
  const requests = new Set<string>();
  new Visitor({
    ImportDeclaration(node) {
      requests.add(node.source.value);
    },
    ExportAllDeclaration(node) {
      requests.add(node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source) requests.add(node.source.value);
    },
    ImportExpression(node) {
      const s = node.source;
      if (s.type === "Literal" && typeof s.value === "string") requests.add(s.value);
      else if (s.type === "TemplateLiteral" && !s.expressions.length && s.quasis[0]?.value.cooked) {
        requests.add(s.quasis[0].value.cooked);
      } else {
        assert.equal(s.type, "Identifier", `b_guard_production_computed_import:${file}`);
      }
    },
  }).visit(parsed.program);
  return requests;
}

async function assertBGuardProductionStatsAssets(
  dist: string,
  manifest: Manifest,
  initialModules: readonly string[],
  provenOrphans: readonly string[] = [],
): Promise<void> {
  const normalizedInitial = initialModules.map((id) => id.replaceAll("\\", "/"));
  assert.equal(
    normalizedInitial.some((id) => id.endsWith("/src/analytics/useBOutcomePort.ts")),
    false,
    "b_guard_production_unaliased_outcome_port",
  );
  assert.equal(
    normalizedInitial.some((id) => id.endsWith("/src/bGuard/disabledOutcomePort.ts")),
    true,
    "b_guard_production_disabled_outcome_port_missing",
  );
  assert.equal(
    normalizedInitial.some((id) => id.endsWith("/src/bGuard/productionPreviewSupply.ts")),
    true,
    "b_guard_production_preview_supply_alias_missing",
  );
  assert.equal(
    normalizedInitial.some((id) => id.endsWith("/src/components/PreviewSupply.tsx")),
    false,
    "b_guard_production_unaliased_preview_supply",
  );
  const omitted = new Set(
    provenOrphans.map((name) => {
      assert.match(name, ORPHAN_RE, `b_guard_production_unexpected_orphan:${name}`);
      return `assets/${name}`;
    }),
  );
  const entry = manifest["index.html"];
  assert.ok(entry?.isEntry, "b_guard_production_root_entry_missing");
  for (const file of ROOT_INDEX_PAGES) {
    const tree = parse(await readFile(join(dist, file), "utf8")) as unknown as Parse5Node;
    const nodes: Parse5Node[] = [tree];
    const configs: string[] = [];
    const entries: string[] = [];
    const bases: (string | undefined)[] = [];
    for (const node of nodes) {
      if (node.childNodes) nodes.push(...node.childNodes);
      if (node.tagName === "meta") {
        assert.ok(
          !/^content-security-policy(?:-report-only)?$/i.test(htmlAttr(node, "http-equiv") ?? ""),
          `b_guard_production_unexpected_meta_csp:${file}`,
        );
      }
      if (node.tagName === "base") bases.push(htmlAttr(node, "href"));
      if (node.tagName !== "script") continue;
      const body = (node.childNodes ?? []).map((n) => n.value ?? "").join("").trim();
      if (body.includes("COLLECTION_STATS_CONFIG")) {
        assert.ok(
          !htmlAttr(node, "src") && !htmlAttr(node, "type"),
          `b_guard_production_inactive_stats_config:${file}`,
        );
        configs.push(body);
      }
      if (htmlAttr(node, "type") === "module") entries.push(htmlAttr(node, "src") ?? "");
    }
    assert.deepEqual(bases, ["/"], file);
    assert.deepEqual(configs, [PRODUCTION_STATS_INLINE_SCRIPT], file);
    assert.deepEqual(entries, [`/${entry.file}`], file);
  }

  const requiredMarkers = [
    "/api/events",
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
  ];
  const graph = new Map<string, { edges: string[]; markers: string[] }>();
  const declared = new Set<string>(["index.html"]);
  for (const id of declared) {
    const chunk = manifest[id];
    assert.ok(chunk && /^assets\/[\w-]+\.js$/.test(chunk.file), `b_guard_production_invalid_chunk:${id}`);
    const code = await readFile(join(dist, chunk.file), "utf8");
    assert.equal(code.includes("b-outcome-v1"), false, `b_guard_production_outcome_transport_leak:${chunk.file}`);
    assert.equal(code.includes("/api/outcomes"), false, `b_guard_production_outcome_route_leak:${chunk.file}`);
    const children = new Map<string, string>();
    for (const [kind, deps] of [
      ["static", chunk.imports],
      ["dynamic", chunk.dynamicImports],
    ] as const) {
      for (const dep of deps ?? []) {
        const child = manifest[dep]?.file;
        assert.ok(child && /^assets\/[\w-]+\.js$/.test(child), `b_guard_production_invalid_dep:${dep}`);
        if (omitted.has(child)) {
          assert.ok(
            kind === "dynamic" && !code.includes(child.slice("assets/".length)),
            `b_guard_production_reachable_omitted_chunk:${child}`,
          );
        } else {
          children.set(child, dep);
          declared.add(dep);
        }
      }
    }
    const edges: string[] = [];
    for (const specifier of emittedImports(chunk.file, code)) {
      assert.match(specifier, /^(?:\.\/|\/assets\/)[\w-]+\.js$/, `b_guard_production_unexpected_import:${chunk.file}:${specifier}`);
      const targetId = children.get(specifier.replace(/^(?:\.\/|\/assets\/)/, "assets/"));
      assert.ok(targetId, `b_guard_production_missing_manifest_import:${specifier}:${chunk.file}`);
      edges.push(targetId);
    }
    graph.set(id, { edges, markers: requiredMarkers.filter((value) => code.includes(value)) });
  }

  const missing = new Set(requiredMarkers);
  const reachable = new Set<string>(["index.html"]);
  for (const id of reachable) {
    const chunk = graph.get(id);
    if (!chunk) continue;
    for (const marker of chunk.markers) missing.delete(marker);
    for (const child of chunk.edges) reachable.add(child);
  }
  assert.deepEqual([...missing], [], "b_guard_production_missing_stats_transport");
}

async function assertBGuardProductionPrivacy(dist: string): Promise<void> {
  const article = (text: string) => text.match(/<article>[\s\S]*?<\/article>/g) ?? [];
  for (const locale of SITE_LOCALE_ORDER) {
    const path = legalPageFile("privacy", locale);
    const html = await readFile(join(dist, path), "utf8");
    const expected = renderLegalPage(
      "privacy",
      locale,
      { npmLicensesMarkdown: "", rustCrates: [] },
      { privacyPolicy: B_GUARD_PRODUCTION_PRIVACY_POLICY },
    ).replaceAll("/preview/", "/");
    const articles = article(html);
    assert.equal(articles.length, 1, `b_guard_production_privacy_article_count:${path}`);
    assert.deepEqual(articles, article(expected), `b_guard_production_privacy_mismatch:${path}`);
    for (const forbidden of FORBIDDEN_B_GUARD_PRIVACY_MARKERS) {
      assert.equal(
        html.includes(forbidden),
        false,
        `b_guard_production_privacy_forbidden_disclosure:${path}:${forbidden}`,
      );
    }
  }
}

export type BGuardProductionFilePin = { bytes: number; sha256: string };
// Oldest first. A shared chunk may subsequently be archived by a newer root.
const stockGenerations = [stockRoot, recalculationRoot, forecastRoot, guideRoot];
const retainedRoots = [previousRoot, solverRoot, ...stockGenerations];

function retainedAssetPins(): Map<string, BGuardProductionFilePin> {
  if (retention.version !== 1 || !Array.isArray(retention.generations) || !retention.generations.length) {
    throw new Error("b_guard_production_retention_invalid");
  }
  const pins = new Map<string, BGuardProductionFilePin>();
  for (const generation of retention.generations) {
    const ids = generation.sharedFrontendVersionIds;
    if (
      !["current", "previous"].includes(generation.role) ||
      generation.worker !== PRODUCTION_SITE_WORKER ||
      !UUID_RE.test(generation.workerVersionId) ||
      !UUID_RE.test(generation.deploymentId) ||
      !Array.isArray(ids) || !ids.includes(generation.workerVersionId) ||
      !ids.every((id) => UUID_RE.test(id)) || new Set(ids).size !== ids.length ||
      generation.engineProfile !== "service-fused-h14-v1" ||
      !SHA256_RE.test(generation.serviceCodeHash) ||
      !SHA256_RE.test(generation.wasmSha256) ||
      !Array.isArray(generation.assets)
    ) {
      throw new Error("b_guard_production_retained_generation_invalid");
    }
    const wasm = `/wasm/service-fused-h14-${generation.wasmSha256}.wasm`;
    if (!generation.assets.some((pin) => pin.url === wasm && pin.sha256 === generation.wasmSha256)) {
      throw new Error("b_guard_production_retained_wasm_invalid");
    }
    for (const { url, bytes, sha256 } of generation.assets) {
      if (
        !url.startsWith("/") || (url !== wasm && !FINGERPRINTED_ASSET_RE.test(url.slice(1))) ||
        !Number.isSafeInteger(bytes) || bytes < 1 || !SHA256_RE.test(sha256)
      ) {
        throw new Error(`b_guard_production_retained_pin_invalid:${url}`);
      }
      const rel = url.slice(1);
      const previous = pins.get(rel);
      if (previous && (previous.bytes !== bytes || previous.sha256 !== sha256)) {
        throw new Error(`b_guard_production_asset_url_conflict:${url}`);
      }
      pins.set(rel, { bytes, sha256 });
    }
  }
  // Earlier pages need their exact lazy chunks. The first two share an old
  // solver. Stock-first pages share their WASM with the active build.
  for (const root of retainedRoots) {
    if (
      root.profile !== B_GUARD_PRODUCTION_PROFILE ||
      !/^[0-9a-f]{40}$/.test(root.sourceSha) ||
      !SHA256_RE.test(root.receiptSha256) ||
      !Array.isArray(root.assets) || !root.assets.length
    ) {
      throw new Error("b_guard_production_previous_root_invalid");
    }
    let wasmCount = 0;
    for (const { url, bytes, sha256 } of root.assets) {
      const rel = url.slice(1);
      const wasm = ROOT_WASM_RE.exec(rel);
      const valid = wasm
        ? root === solverRoot && wasm[1] === sha256 && sha256 === solverRoot.wasmSha256
        : FINGERPRINTED_ASSET_RE.test(rel) &&
          (root === solverRoot || root === forecastRoot || rel.endsWith(".js"));
      if (
        !url.startsWith("/") || !valid ||
        !Number.isSafeInteger(bytes) || bytes < 1 || !SHA256_RE.test(sha256)
      ) {
        throw new Error(`b_guard_production_retained_pin_invalid:${url}`);
      }
      if (wasm) wasmCount++;
      if (pins.has(rel)) throw new Error(`b_guard_production_asset_url_conflict:${url}`);
      pins.set(rel, { bytes, sha256 });
    }
    if (wasmCount !== (root === solverRoot ? 1 : 0)) {
      throw new Error("b_guard_production_retained_wasm_invalid");
    }
  }
  return pins;
}

const retainedGenerationCount = retention.generations.length + retainedRoots.length;
const retainedPins = retainedAssetPins();

// An older shared URL may have been retired by a later release (e.g. the
// pre-guide stylesheet). It must match the later archive or the active build.
function assertSharedStockAssets(files: Record<string, BGuardProductionFilePin>): void {
  for (const [index, generation] of stockGenerations.entries()) {
    const laterAssets = stockGenerations.slice(index + 1).flatMap((root) => root.assets);
    for (const { url, bytes, sha256 } of generation.shared) {
      const rel = url.slice(1);
      const archived = laterAssets.find((asset) => asset.url === url);
      const pin = archived ?? files[rel];
      if (!url.startsWith("/assets/") || (retainedPins.has(rel) && !archived) ||
          !pin || pin.bytes !== bytes || pin.sha256 !== sha256) {
        throw new Error(`b_guard_production_shared_stock_asset_mismatch:${url}`);
      }
    }
  }
}

const retainedReferences = new Set([
  "service-fused-h14-",
  SERVICE_H14_BUILD.codeHash,
  ...retention.generations.map((generation) => generation.serviceCodeHash),
  ...[...retainedPins.keys()].map((rel) => basename(rel)),
]);

function assertActiveFile(rel: string, bytes: Buffer, wasmAssetFile: string): void {
  if (retainedPins.has(rel)) throw new Error(`b_guard_production_asset_url_conflict:/${rel}`);
  if (rel.includes("service-fused-h14-")) {
    throw new Error(`b_guard_production_solver_a_file_packaged:${rel}`);
  }
  if (/\.wasm$/i.test(rel) && rel !== wasmAssetFile) {
    throw new Error(`b_guard_production_unexpected_wasm:${rel}`);
  }
  for (const marker of retainedReferences) {
    if (bytes.includes(marker)) {
      throw new Error(`b_guard_production_retained_reference:${rel}:${marker}`);
    }
  }
}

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
    stockEntry: string;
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

async function regularBytes(path: string): Promise<Buffer> {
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

function assertCalculatorWorkerBoundary(
  boundary: {
    version?: unknown;
    perWorker?: BGuardWorkerChunkGraph[];
  },
): { solver: BGuardWorkerChunkGraph; audit: BGuardWorkerChunkGraph; stock: BGuardWorkerChunkGraph } {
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
  const stock = boundary.perWorker.find((w) => w.source === "src/bGuard/browserStockWorker.ts");
  if (!solver || !audit || !stock || !sources.includes("src/worker.ts") || sources.length !== 4 ||
      new Set([solver.entryFile, audit.entryFile, stock.entryFile]).size !== 3) {
    throw new Error("b_guard_production_calculator_worker_mismatch");
  }
  for (const mod of ["browserStockWorker", "stockRuntimeProtocol", "stockRules", "wasmBackend", "loader"]) {
    if (!stock.modules.includes(`src/bGuard/${mod}.ts`)) throw new Error(`b_guard_production_stock_module_missing:${mod}`);
  }
  for (const mod of stock.modules) {
    if (/^src\/(?:analytics\/|lib\/(?:runtimeForecast|forecastRead|previewJoint)|bGuard\/(?:browserWorker|controller|workerHandler))/.test(mod)) {
      throw new Error(`b_guard_production_stock_worker_not_local:${mod}`);
    }
  }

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
  for (const worker of [solver, audit, stock]) {
    for (const mod of worker.modules) {
      if (/src\/localH14|\.artifacts|fixtureCatalog/.test(mod)) {
        throw new Error(`b_guard_production_forbidden_worker_module:${mod}`);
      }
    }
  }
  return { solver, audit, stock };
}

function buildProductionHeaders(
  packagedFiles: readonly string[],
  bGuardWasmAsset: string,
): string {
  const immutable = new Set<string>();
  for (const file of packagedFiles) {
    // One rule for B-Guard script generations. Refuse to cache any matching
    // file without a fingerprint. Keep exact paths for WASM and other scripts.
    if (/^assets\/[^/]+-bg-[^/]+\.js$/.test(file)) {
      if (!/^assets\/[\w-]+-bg-[\w-]{8}\.js$/.test(file)) {
        throw new Error(`b_guard_production_unversioned_script:${file}`);
      }
      immutable.add("/assets/:chunk-bg-:hash.js");
      continue;
    }
    if (FINGERPRINTED_ASSET_RE.test(file) || CONTENT_ADDRESSED_WASM_RE.test(file) || ROOT_WASM_RE.test(file)) {
      immutable.add(`/${file}`);
    }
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

// Vite otherwise emits identical shared chunks at live B-1 URLs. Keep [name] first for lazy retries.
export default async function bGuardProductionViteConfig() {
  const { default: base } = await import("./b-guard-production.vite.config.ts");
  const { mergeConfig } = await import("vite");
  const output = {
    entryFileNames: "assets/[name]-bg-[hash].js",
    chunkFileNames: "assets/[name]-bg-[hash].js",
    assetFileNames: "assets/[name]-bg-[hash].[ext]",
  };
  return mergeConfig(base, {
    build: { rolldownOptions: { output } },
    worker: { rolldownOptions: { output } },
  });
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
        import.meta.filename,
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
    ) as { version: string; initialModules: string[]; perWorker: BGuardWorkerChunkGraph[] };
    const { solver, audit, stock } = assertCalculatorWorkerBoundary(boundary);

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

    const pages = ["index", "guide/index", "privacy", "terms", "licenses"];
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
    if (!baseFiles.includes(solver.entryFile) || !baseFiles.includes(audit.entryFile) || !baseFiles.includes(stock.entryFile)) {
      throw new Error("b_guard_production_worker_entry_not_packaged");
    }

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    const fileMap: Record<string, BGuardProductionFilePin> = {};
    const expectedSitemap = renderSitemap().replaceAll("/preview/", "/");

    for (const rel of [...new Set(baseFiles)].sort()) {
      const privacyLocale = PRIVACY_LOCALE_BY_FILE.get(rel);
      let bytes = privacyLocale
        ? Buffer.from(
            renderLegalPage(
              "privacy",
              privacyLocale,
              { npmLicensesMarkdown: "", rustCrates: [] },
              { privacyPolicy: B_GUARD_PRODUCTION_PRIVACY_POLICY },
            ),
            "utf8",
          )
        : Buffer.from(await regularBytes(join(viteBuildDir, rel)));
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
      assertActiveFile(rel, bytes, wasmAssetFile);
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
    if (includeCoexistence) {
      assertSharedStockAssets(fileMap);
      for (const [rel, pin] of retainedPins) {
        const srcPath = join(ROOT, "rollback/b-guard-production/files", rel);
        const bytes = await regularBytes(srcPath);
        if (bytes.byteLength !== pin.bytes || sha256(bytes) !== pin.sha256) {
          throw new Error(`b_guard_production_retained_source_mismatch:/${rel}`);
        }
        const destPath = join(outDir, rel);
        await mkdir(dirname(destPath), { recursive: true });
        await writeFile(destPath, bytes, { flag: "wx" });
        fileMap[rel] = { bytes: bytes.byteLength, sha256: pin.sha256 };
      }
    }

    // Verify aggregate B-Stats transport (/api/events, Turnstile, COLLECTION_STATS_CONFIG),
    // absence of optional detailed outcome consent/transport, and production privacy pages.
    await assertBGuardProductionStatsAssets(outDir, manifest, boundary.initialModules, orphans);
    await assertBGuardProductionPrivacy(outDir);

    const jsTexts = await Promise.all(
      baseFiles
        .filter((f) => f.startsWith("assets/") && f.endsWith(".js"))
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
    const headers = buildProductionHeaders(Object.keys(fileMap), wasmAssetFile);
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
      assertActiveFile(metaFile, bytes, wasmAssetFile);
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
        stockEntry: stock.entryFile,
      },
      coexistence: {
        retainedGenerationCount: includeCoexistence ? retainedGenerationCount : 0,
        retainedFileCount: includeCoexistence ? retainedPins.size : 0,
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

  const bytesByFile = new Map<string, Buffer>();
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

  const includeCoexistence = receipt.coexistence.retainedFileCount > 0;
  assert.deepEqual(
    receipt.coexistence,
    {
      retainedGenerationCount: includeCoexistence ? retainedGenerationCount : 0,
      retainedFileCount: includeCoexistence ? retainedPins.size : 0,
    },
    "b_guard_production_coexistence_mismatch",
  );
  const retainedRelPaths = new Set<string>();
  if (includeCoexistence) {
    for (const [rel, pin] of retainedPins) {
      const bytes = bytesByFile.get(rel);
      if (!bytes || bytes.byteLength !== pin.bytes || sha256(bytes) !== pin.sha256) {
        throw new Error(`b_guard_production_retained_file_mismatch:/${rel}`);
      }
      retainedRelPaths.add(rel);
    }
  }

  for (const rel of actualFiles) {
    if (retainedRelPaths.has(rel) || rel === "_headers") continue;
    const bytes = bytesByFile.get(rel)!;
    assertActiveFile(rel, bytes, receipt.bGuardNative.wasmAssetFile);
    if (rel.endsWith(".bin")) {
      const pin = portablePins.find((item) => portablePath(item) === rel);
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
  );
  const actualHeaders = Buffer.from(bytesByFile.get("_headers") ?? []).toString("utf8");
  assert.equal(actualHeaders, expectedHeaders, "b_guard_production_headers_mismatch");
  assert.equal(actualHeaders.includes("noindex"), false, "b_guard_production_headers_noindex");
  assert.equal(
    Buffer.from(bytesByFile.get(".assetsignore") ?? []).toString("utf8"),
    ASSETS_IGNORE,
    "b_guard_production_assetsignore_mismatch",
  );

  // Re-verify calculator worker boundary and chunk inventory.
  const boundary = JSON.parse(
    Buffer.from(bytesByFile.get(".vite/certified-boundary.json") ?? []).toString("utf8"),
  ) as { version: string; initialModules: string[]; perWorker: BGuardWorkerChunkGraph[] };
  const { solver, audit, stock } = assertCalculatorWorkerBoundary(boundary);
  assert.equal(solver.entryFile, receipt.workers.solverEntry);
  assert.equal(audit.entryFile, receipt.workers.auditEntry);
  assert.equal(stock.entryFile, receipt.workers.stockEntry);
  for (const worker of [solver, audit, stock]) {
    for (const chunk of worker.chunks) {
      assert.ok(bytesByFile.get(chunk.file)?.length, `b_guard_production_worker_chunk_missing:${chunk.file}`);
    }
  }
  // The inventory path must not need a live publication, and must use the
  // exact same arithmetic as the signed comparison, even with old files present.
  for (const worker of [solver, stock]) {
    const entry = bytesByFile.get(worker.entryFile)?.toString("utf8") ?? "";
    if (!entry.includes(basename(receipt.bGuardNative.wasmAssetFile)) ||
        !entry.includes(native.sourceHash) || retainedRelPaths.has(worker.entryFile)) {
      throw new Error(`b_guard_production_worker_native_mismatch:${worker.entryFile}`);
    }
  }
  if (stock.chunks.length !== 1 || stock.chunks[0]?.file !== stock.entryFile ||
      stock.chunks[0].imports.length || stock.chunks[0].dynamicImports.length ||
      bytesByFile.get(stock.entryFile)?.includes("/api/")) {
    throw new Error("b_guard_production_stock_worker_not_local");
  }

  // v37 shares the active workers. Report a broken worker contract before
  // checking that all shared files also match their historical bytes.
  if (includeCoexistence) assertSharedStockAssets(receipt.files);

  const manifest = JSON.parse(
    Buffer.from(bytesByFile.get(".vite/manifest.json") ?? []).toString("utf8"),
  ) as Manifest;
  await assertBGuardProductionStatsAssets(outDir, manifest, boundary.initialModules, receipt.orphansOmitted);
  await assertBGuardProductionPrivacy(outDir);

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

  assert.equal(
    Object.hasOwn(manifest, "src/incidentTransport.ts"),
    false,
    "b_guard_production_unaliased_incident_transport",
  );
  const incidentChunk = manifest["src/bGuard/incidentTransport.ts"];
  assert.ok(incidentChunk?.file, "b_guard_production_incident_chunk_missing");
  const incidentJs = Buffer.from(bytesByFile.get(incidentChunk.file) ?? []).toString("utf8");
  assert.ok(
    incidentJs.includes("/api/recalculation-incident"),
    "b_guard_production_incident_chunk_path_missing",
  );
  const incidentGraphFiles = new Set<string>();
  const visitIncidentManifest = (key: string) => {
    const chunk = manifest[key];
    if (!chunk?.file || incidentGraphFiles.has(chunk.file)) return;
    incidentGraphFiles.add(chunk.file);
    for (const dep of chunk.imports ?? []) visitIncidentManifest(dep);
  };
  visitIncidentManifest("src/bGuard/incidentTransport.ts");
  const incidentGraphJs = [...incidentGraphFiles]
    .map((f) => Buffer.from(bytesByFile.get(f) ?? []).toString("utf8"))
    .join("\n");
  assert.ok(
    incidentGraphJs.includes(native.sourceHash),
    "b_guard_production_incident_chunk_pin_missing",
  );
  assert.equal(
    incidentGraphJs.includes(SERVICE_H14_BUILD.codeHash),
    false,
    "b_guard_production_incident_chunk_solver_a_leak",
  );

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
    receipt.coexistence.retainedGenerationCount !== retainedGenerationCount ||
    receipt.coexistence.retainedFileCount !== retainedPins.size
  ) {
    throw new Error("b_guard_production_coexistence_required");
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
      stockWorker: receipt.workers.stockEntry,
      fileCount: Object.keys(receipt.files).length,
      retainedFiles: receipt.coexistence.retainedFileCount,
      receiptSha256: receipt.receiptSha256,
      publicationApproved: receipt.publicationApproved,
      deploymentApproved: receipt.deploymentApproved,
    }),
  );
}
