import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  bGuardBundleBoundaryPlugin,
  bGuardWorkerChunkGraphPlugin,
  bGuardWorkerWhitespacePlugin,
} from "./b-guard-bundle-boundary.ts";
import { assertBGuardNative } from "./b-guard-native-integrity.ts";
import { forecastRuntimeBuildPlugin } from "./forecast-runtime-build.ts";
import { localizedPagesPlugin } from "./localized-pages.ts";
import { STATS_DELIVERY_HEALTH_EMIT_ENABLED } from "../shared/solverRecoveryContract.ts";

/** Redirect UI and incident imports without mutating sealed Solver A sources. */
function bGuardUiAliasPlugin(): Plugin {
  let root = "";
  let hookSource = "";
  let hookTarget = "";
  let presentationSource = "";
  let presentationTarget = "";
  let incidentSource = "";
  let incidentTarget = "";
  return {
    name: "b-guard-ui-alias",
    enforce: "pre",
    configResolved(config) {
      root = config.root;
      hookSource = resolve(root, "src/hooks/useServiceCertifiedSolver.ts").replaceAll("\\", "/");
      hookTarget = resolve(root, "src/bGuard/uiHook.ts").replaceAll("\\", "/");
      presentationSource = resolve(root, "src/hooks/serviceCertifiedPresentation.ts").replaceAll("\\", "/");
      presentationTarget = resolve(root, "src/bGuard/uiPresentationBridge.ts").replaceAll("\\", "/");
      incidentSource = resolve(root, "src/incidentTransport.ts").replaceAll("\\", "/");
      incidentTarget = resolve(root, "src/bGuard/incidentTransport.ts").replaceAll("\\", "/");
    },
    async resolveId(source, importer, options) {
      if (!importer || source.startsWith("\0")) return null;
      const normalizedImporter = importer.replaceAll("\\", "/");
      if (normalizedImporter === presentationTarget || normalizedImporter === incidentTarget) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved) return null;
      const target = resolved.id.replaceAll("\\", "/");
      if (target === hookSource) return hookTarget;
      if (target === presentationSource) return presentationTarget;
      if (target === incidentSource) return incidentTarget;
      return null;
    },
  };
}

function bGuardBuildGuardPlugin(): Plugin {
  let root = "";
  let stockFirst = false;
  let expectedWasmBase = "";
  return {
    name: "b-guard-build-guard",
    enforce: "post",
    configResolved(config) {
      root = config.root;
      stockFirst = config.define?.["__B_GUARD_STOCK_FIRST__"] === "true";
      if (config.env["VITE_SERVICE_CERTIFIED_SOLVER"] !== "true" || config.env["VITE_B_GUARD_SOLVER"] !== "true") {
        throw new Error("b_guard_vite_env_required");
      }
    },
    async buildStart() {
      const native = await assertBGuardNative(root);
      expectedWasmBase = native.wasm.relativePath.replace(/^\.\//, "").replace(/\.wasm$/, "");
    },
    generateBundle(_options, bundle) {
      const assets = Object.values(bundle).filter((item) => item.type === "asset").map((item) => item.fileName);
      if (!assets.some((name) => name.includes(expectedWasmBase) && name.endsWith(".wasm"))) {
        throw new Error(`b_guard_wasm_asset_not_emitted:${expectedWasmBase}`);
      }
      if (!assets.includes(".vite/worker-boundary/src_bGuard_browserWorker.ts.json")) {
        throw new Error("b_guard_worker_boundary_missing");
      }
      if (!assets.includes(".vite/worker-boundary/src_bGuard_browserAuditWorker.ts.json")) {
        throw new Error("b_guard_audit_worker_boundary_missing");
      }
      if (assets.includes(".vite/worker-boundary/src_bGuard_browserStockWorker.ts.json") !== stockFirst)
        throw new Error("b_guard_stock_worker_boundary");
      if (assets.includes(".vite/worker-boundary/src_serviceH14_browserWorker.ts.json")) {
        throw new Error("b_guard_unexpected_solver_a_worker");
      }
    },
  };
}

export default defineConfig({
  ...(process.env["B_GUARD_VITE_CACHE_DIR"] ? { cacheDir: process.env["B_GUARD_VITE_CACHE_DIR"] } : {}),
  base: process.env["B_GUARD_BASE"] ?? "/",
  define: {
    __B_GUARD_STOCK_FIRST__: "false",
    __ISOLATED_ROOT_CANDIDATE__: "false",
    __PRODUCTION_ROOT_SITE__: "false",
    __PREVIEW_B_STATS_ENABLED__: "false",
    __PRODUCTION_B_STATS_ENABLED__: "false",
    __APP_REVISION__: JSON.stringify(process.env["GITHUB_SHA"] ?? "local-b-guard"),
    __STATS_DELIVERY_HEALTH_EMIT_ENABLED__: JSON.stringify(STATS_DELIVERY_HEALTH_EMIT_ENABLED),
  },
  plugins: [
    bGuardUiAliasPlugin(),
    bGuardBuildGuardPlugin(),
    forecastRuntimeBuildPlugin(),
    localizedPagesPlugin(),
    react(),
    tailwindcss(),
    bGuardBundleBoundaryPlugin(),
  ],
  optimizeDeps: { entries: ["index.html"] },
  build: {
    outDir: process.env["B_GUARD_OUT_DIR"] ?? "dist-b-guard",
    emptyOutDir: true,
    manifest: true,
    license: { fileName: "third-party-licenses.md" },
    target: "es2022",
    minify: "oxc",
    cssMinify: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          if (normalizedId.includes("/node_modules/react")) return "react";
          return undefined;
        },
      },
    },
  },
  worker: {
    format: "es",
    plugins: () => [bGuardWorkerWhitespacePlugin(), bGuardWorkerChunkGraphPlugin()],
  },
});

