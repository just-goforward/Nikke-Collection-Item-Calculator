import { relative } from "node:path";
import { transform } from "esbuild";
import type { Plugin } from "vite";
import { assertCertifiedHtmlBoundary } from "./certified-bundle-boundary.ts";

export const B_GUARD_WORKER_SOURCE_KINDS = {
  "src/worker.ts": "worker",
  "src/bGuard/browserWorker.ts": "b-guard-worker",
  "src/bGuard/browserStockWorker.ts": "b-guard-stock-worker",
  "src/bGuard/browserAuditWorker.ts": "b-guard-audit-worker",
} as const;

export type BGuardWorkerChunkGraph = {
  version: "worker-chunk-graph-v1";
  source: keyof typeof B_GUARD_WORKER_SOURCE_KINDS;
  entryFile: string;
  chunks: { file: string; imports: string[]; dynamicImports: string[] }[];
  modules: string[];
};

const WORKER_GRAPH_PREFIX = ".vite/worker-boundary/";

export function bGuardWorkerWhitespacePlugin(): Plugin {
  return {
    name: "b-guard-worker-whitespace",
    apply: "build",
    enforce: "post",
    async generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (
          output.type !== "chunk" ||
          !output.isEntry ||
          !/\/src\/bGuard\/browser(?:Audit|Stock)?Worker\.ts$/.test(output.facadeModuleId?.replaceAll("\\", "/") ?? "")
        )
          continue;
        output.code = (
          await transform(output.code, {
            minifyWhitespace: true,
            minifyIdentifiers: false,
            minifySyntax: false,
            legalComments: "inline",
            target: "es2022",
          })
        ).code;
      }
    },
  };
}

export function bGuardWorkerChunkGraphPlugin(): Plugin {
  let root = "";
  return {
    name: "b-guard-worker-chunk-ownership",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      const chunks = new Map(
        Object.values(bundle)
          .filter((output) => output.type === "chunk")
          .map((chunk) => [chunk.fileName, chunk]),
      );
      const entries = [...chunks.values()].filter((chunk) => chunk.isEntry);
      const entry = entries[0];
      if (entries.length !== 1 || !entry?.facadeModuleId)
        throw new Error("b_guard_worker_entry_graph_missing");
      const source = relative(root, entry.facadeModuleId).replaceAll("\\", "/");
      if (!Object.hasOwn(B_GUARD_WORKER_SOURCE_KINDS, source))
        throw new Error(`b_guard_worker_source_not_allowed:${source}`);
      const reachable = new Set<string>();
      const visit = (file: string) => {
        if (reachable.has(file)) return;
        const chunk = chunks.get(file);
        if (!chunk) throw new Error(`b_guard_worker_chunk_missing:${file}`);
        reachable.add(file);
        for (const dependency of [...chunk.imports, ...chunk.dynamicImports]) visit(dependency);
      };
      visit(entry.fileName);
      const graph: BGuardWorkerChunkGraph = {
        version: "worker-chunk-graph-v1",
        source: source as BGuardWorkerChunkGraph["source"],
        entryFile: entry.fileName,
        modules: [...new Set([...reachable].flatMap((file) =>
          Object.keys(chunks.get(file)!.modules).map((id) => relative(root, id).replaceAll("\\", "/")),
        ))].sort(),
        chunks: [...reachable].sort().map((file) => {
          const chunk = chunks.get(file)!;
          return {
            file,
            imports: [...chunk.imports].sort(),
            dynamicImports: [...chunk.dynamicImports].sort(),
          };
        }),
      };
      this.emitFile({
        type: "asset",
        fileName: `${WORKER_GRAPH_PREFIX}${source.replaceAll("/", "_")}.json`,
        source: JSON.stringify(graph),
      });
    },
  };
}

type Chunk = {
  fileName: string;
  isEntry: boolean;
  imports: string[];
  modules: Record<string, unknown>;
  facadeModuleId: string | null;
};

function forbiddenInitialModule(id: string): boolean {
  return /(?:^|\/)(?:src\/(?:certified|certifiedRuntime|certifiedUi)\/|src\/bGuard\/(?!(?:uiPresentation|uiPresentationBridge|uiHook|disabledOutcomePort|productionPreviewSupply|types)\.ts$)|src\/serviceH14\/(?!(?:presentation|deadline)\.ts$)|src\/lib\/certifiedForecast[^/]*\.[^/]+|shared\/certified[^/]*\.[^/]+|shared\/generated\/certified[^/]*\.[^/]+)/.test(
    id.replaceAll("\\", "/"),
  );
}

function staticGraph(chunks: Map<string, Chunk>): Set<string> {
  const reachable = new Set<string>();
  const visit = (name: string) => {
    if (reachable.has(name)) return;
    const chunk = chunks.get(name);
    if (!chunk) throw new Error(`b_guard_initial_graph_missing:${name}`);
    reachable.add(name);
    for (const dependency of chunk.imports) if (chunks.has(dependency)) visit(dependency);
  };
  for (const chunk of chunks.values()) if (chunk.isEntry) visit(chunk.fileName);
  return reachable;
}

function moduleGraph(
  roots: readonly string[],
  info: (id: string) => { importedIds: readonly string[] } | null,
): string[] {
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    for (const imported of info(id)?.importedIds ?? []) visit(imported);
  };
  for (const root of roots) visit(root);
  return [...visited].sort();
}

function chunkRoots(chunk: Chunk): string[] {
  return [...Object.keys(chunk.modules), ...(chunk.facadeModuleId ? [chunk.facadeModuleId] : [])];
}

export function bGuardBundleBoundaryPlugin(): Plugin {
  return {
    name: "b-guard-initial-bundle-boundary",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const chunks = new Map<string, Chunk>();
      for (const output of Object.values(bundle))
        if (output.type === "chunk") chunks.set(output.fileName, output);
      const initialFiles = [...staticGraph(chunks)].sort();
      const initialRoots = initialFiles.flatMap((name) => {
        const chunk = chunks.get(name);
        return chunk ? chunkRoots(chunk) : [];
      });
      const initialModules = moduleGraph(initialRoots, (id) => this.getModuleInfo(id));
      const leaked = initialModules.filter(forbiddenInitialModule);
      if (leaked.length) throw new Error(`b_guard_eager_initial_modules:${leaked.join(",")}`);
      const certifiedFiles = [...chunks.values()]
        .filter((chunk) =>
          moduleGraph(chunkRoots(chunk), (id) => this.getModuleInfo(id)).some(forbiddenInitialModule),
        )
        .map((chunk) => chunk.fileName)
        .sort();
      for (const output of Object.values(bundle)) {
        if (output.type === "asset" && output.fileName.endsWith(".html")) {
          const html = typeof output.source === "string" ? output.source : new TextDecoder().decode(output.source);
          assertCertifiedHtmlBoundary(html, output.fileName, certifiedFiles);
        }
      }
      const perWorker = Object.values(bundle)
        .filter((output) => output.type === "asset" && output.fileName.startsWith(WORKER_GRAPH_PREFIX))
        .map((output) => {
          if (output.type !== "asset") throw new Error("b_guard_worker_graph_asset_missing");
          const source = typeof output.source === "string" ? output.source : new TextDecoder().decode(output.source);
          return JSON.parse(source) as BGuardWorkerChunkGraph;
        })
        .sort((a, b) => a.source.localeCompare(b.source));
      this.emitFile({
        type: "asset",
        fileName: ".vite/certified-boundary.json",
        source: JSON.stringify({
          version: "certified-initial-boundary-v1",
          initialFiles,
          initialModules,
          certifiedFiles,
          perWorker,
        }),
      });
    },
  };
}
