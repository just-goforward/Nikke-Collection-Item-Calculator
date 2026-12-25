import assert from "node:assert/strict";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { receiptTables } from "./b-guard-rewards.ts";
import enrollment from "../site-worker/production-root-release-v1.json" with { type: "json" };
import base from "./b-guard.vite.config.ts";
import { assertProductionKey } from "./root-release-custody.mjs";

export const PRODUCTION_STATS_INLINE_SCRIPT =
  'window.COLLECTION_STATS_CONFIG={endpoint:"https://nikkecollection.com",turnstileSiteKey:"0x4AAAAAADJiF42vmIlh7EOp"};';

/** Alias rootCandidate, disable optional detailed outcome consent, and omit preview evidence in B-Guard production. */
function bGuardProductionOriginAliasPlugin(): Plugin {
  let rootCandidateFile = "";
  let productionOriginFile = "";
  let outcomePortSource = "";
  let disabledOutcomePortTarget = "";
  let previewSupplySource = "";
  let productionPreviewSupplyTarget = "";
  return {
    name: "b-guard-production-origin-alias",
    enforce: "pre",
    configResolved(config) {
      rootCandidateFile = resolve(config.root, "src/lib/rootCandidate.ts").replaceAll("\\", "/");
      productionOriginFile = resolve(config.root, "src/lib/productionRootOrigin.ts").replaceAll("\\", "/");
      outcomePortSource = resolve(config.root, "src/analytics/useBOutcomePort.ts").replaceAll("\\", "/");
      disabledOutcomePortTarget = resolve(config.root, "src/bGuard/disabledOutcomePort.ts").replaceAll("\\", "/");
      previewSupplySource = resolve(config.root, "src/components/PreviewSupply.tsx").replaceAll("\\", "/");
      productionPreviewSupplyTarget = resolve(config.root, "src/bGuard/productionPreviewSupply.ts").replaceAll("\\", "/");
    },
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith("\0")) return null;
      if (importer.replaceAll("\\", "/") === productionPreviewSupplyTarget) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const target = resolved.id.replaceAll("\\", "/");
      if (target === rootCandidateFile) return productionOriginFile;
      if (target === outcomePortSource) return disabledOutcomePortTarget;
      if (target === previewSupplySource) return productionPreviewSupplyTarget;
      return null;
    },
  };
}

function bGuardProductionRootGuardPlugin(): Plugin {
  return {
    name: "b-guard-production-root-v1",
    configResolved({ base: baseUrl, env }) {
      assert.equal(baseUrl, "/", "b_guard_production_base_must_be_root");
      assert.equal(env["VITE_SERVICE_CERTIFIED_SOLVER"], "true");
      assert.equal(env["VITE_B_GUARD_SOLVER"], "true");
      assert.equal(env["VITE_FORECAST_RUNTIME"], "bundled");
      assert.deepEqual(
        Object.keys(env).filter((k) => k.startsWith("VITE_")).sort(),
        [
          "VITE_B_GUARD_SOLVER",
          "VITE_FORECAST_RUNTIME",
          "VITE_ROOT_CONDITIONAL_PUBLIC_KEY",
          "VITE_SERVICE_CERTIFIED_SOLVER",
        ],
      );
      assertProductionKey(env["VITE_ROOT_CONDITIONAL_PUBLIC_KEY"]);
      assert.equal(env["VITE_ROOT_CONDITIONAL_PUBLIC_KEY"], enrollment.publicKeyBase64);
      assert.match(process.env["GITHUB_SHA"] ?? "", /^[0-9a-f]{40}$/, "b_guard_production_full_sha_required");
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        return html
          .replaceAll("/preview/", "/")
          .replace("preview:collectionThemeMode", "collectionThemeMode")
          .replace("</head>", `<script>${PRODUCTION_STATS_INLINE_SCRIPT}</script></head>`);
      },
    },
  };
}

export default defineConfig({
  ...base,
  base: "/",
  envDir: false,
  define: {
    ...base.define,
    __ISOLATED_ROOT_CANDIDATE__: "false",
    __PRODUCTION_ROOT_SITE__: "true",
    __B_GUARD_STOCK_FIRST__: "true",
    __B_GUARD_COMPARISON__: "true",
    __B_GUARD_RECEIPTS__: JSON.stringify(receiptTables()),
    __PREVIEW_B_STATS_ENABLED__: "false",
    __PRODUCTION_B_STATS_ENABLED__: "true",
    __APP_REVISION__: JSON.stringify(process.env["GITHUB_SHA"] ?? ""),
  },
  plugins: [
    bGuardProductionOriginAliasPlugin(),
    ...(base.plugins ?? []),
    bGuardProductionRootGuardPlugin(),
  ],
  worker: {
    format: "es",
    plugins: () => [
      bGuardProductionOriginAliasPlugin(),
      ...(typeof base.worker?.plugins === "function" ? base.worker.plugins() : []),
    ],
  },
});
