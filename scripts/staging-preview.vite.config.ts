import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import base from "../vite.config.ts";
import trust from "../preview-gateway/trust.json" with { type: "json" };
import legacy from "../site-worker/production-forecast.proposed.json" with { type: "json" };
import native from "../src/serviceH14/generated/native.json" with { type: "json" };
import { SITE_ORIGIN, STAGING_PREVIEW_ORIGIN as origin, SITE_LEGAL_PAGES } from "../shared/siteLocales.ts";
import { portablePath, portablePins } from "../src/serviceH14/portablePins.ts";

const root = resolve(import.meta.dirname, "..");
const out = join(root, "dist-staging");
const wasm = native.wasm.assetPath.replace(/^\//, "");

export async function copyStagingPublicAssets(destination: string) {
  for (const path of ["fonts", "og", "favicon-32.png", "icon-192.png", wasm, ...portablePins.map(portablePath)])
    await cp(join(root, "public", path), join(destination, path), { recursive: true });
}

export async function writeStagingHeaders(destination: string, csp: string, assets: readonly string[]) {
  const immutable = [
    ...assets.filter(file => /^[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/.test(file)).sort().map(file => `/assets/${file}`),
    `/${wasm}`, ...portablePins.map(pin => `/${portablePath(pin)}`), "/fonts/*",
  ].map(path => `${path}\n  Cache-Control: public, max-age=31536000, immutable\n`).join("\n");
  await writeFile(join(destination, "_headers"), `/*\n  X-Robots-Tag: noindex, nofollow, noarchive\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  X-Frame-Options: DENY\n  Content-Security-Policy: ${csp}\n\n${immutable}`);
}

// Access cookies belong on the staging browser-to-edge hop only. Keep the
// sealed source and other build targets' fetch policies unchanged.
function stagingPreviewRequests(): Plugin {
  const paths = new Set(["rootCandidate", "runtimeForecastConfig", "forecastRead", "previewJoint"]
    .map(name => resolve(root, `src/lib/${name}.ts`)));
  const fetchModules = new Set(["src/lib/forecastRead.ts", "src/lib/previewCalendar.ts", "src/lib/previewJoint.ts",
    "src/serviceH14/loader.ts", "src/serviceH14/admission.ts", "src/hooks/useStatsQuery.ts", "src/lib/statsSubmitClient.ts"]
    .map(file => resolve(root, file)));
  return { name: "staging-preview-requests", enforce: "pre",
    transform(code, id) {
      const relocated = paths.has(id) ? code.replaceAll(/(["'])\/preview\//g, "$1/") : code;
      if (fetchModules.has(id))
        return relocated.replaceAll(/\bcredentials\s*:\s*(["'])omit\1/g, 'credentials: "same-origin"');
      if (relocated !== code) return relocated;
    },
    generateBundle: { order: "post", handler(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk" || !Object.keys(chunk.modules).some(id => fetchModules.has(id))) continue;
        assert.doesNotMatch(chunk.code, /\bcredentials\s*:\s*(["'`])omit\1/,
          `Staging Access credentials omitted in ${chunk.fileName}`);
      }
    } },
  };
}

Object.assign(process.env, {
  VITE_SERVICE_CERTIFIED_SOLVER: "true", VITE_FORECAST_RUNTIME: trust.environment,
  VITE_PREVIEW_LEGACY_D0: "true", VITE_FORECAST_PUBLIC_KEY_ID: legacy.keyId,
  VITE_FORECAST_PUBLIC_KEY_BASE64: legacy.publicKeyBase64,
  VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID: trust.keyId, VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64: trust.publicKeyBase64,
});

export default defineConfig({
  ...base, base: "/", envDir: false,
  define: { ...base.define, __STAGING_PREVIEW_SITE__: "true", __PREVIEW_B_STATS_ENABLED__: "true" },
  build: { ...base.build, outDir: out, copyPublicDir: false },
  worker: { ...base.worker, plugins: () => [...base.worker!.plugins!(), stagingPreviewRequests()] },
  plugins: [...base.plugins!, stagingPreviewRequests(), {
    name: "staging-preview-assets", apply: "build",
    configResolved(config) {
      assert.equal(resolve(config.root, config.build.outDir), out);
      assert.equal(trust.keyId, "preview-collected-timed-v1");
    },
    transformIndexHtml: { order: "pre", handler: html => html.replaceAll("/preview/", "/") },
    async closeBundle() {
      await copyStagingPublicAssets(out);
      const hashes = new Set<string>();
      for (const dir of ["", "en", "ja"]) {
        for (const page of ["index", ...SITE_LEGAL_PAGES]) {
          const path = join(out, dir, `${page}.html`);
          // The localized and legal renderers run in Node, outside Vite's define transform.
          const html = (await readFile(path, "utf8")).replaceAll(`${SITE_ORIGIN}/preview/`, `${origin}/`).replaceAll("/preview/", "/");
          await writeFile(path, html);
          for (const [, attrs, script] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))
            if (!/\bsrc\s*=/.test(attrs!)) hashes.add(`'sha256-${createHash("sha256").update(script!).digest("base64")}'`);
        }
      }
      const assets = await readdir(join(out, "assets"));
      for (const file of assets)
        if (file.endsWith(".js")) assert(!(await readFile(join(out, "assets", file), "utf8")).includes("/preview/"), file);
      const challenge = "https://challenges.cloudflare.com";
      const csp = `default-src 'none'; base-uri 'self'; script-src ${origin} ${challenge} 'wasm-unsafe-eval' ${[...hashes].join(" ")}; worker-src 'self'; frame-src ${challenge}; connect-src ${origin} ${challenge}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'`;
      await writeStagingHeaders(out, csp, assets);
      await writeFile(join(out, ".assetsignore"), ".vite/\nsitemap.xml\n");
    },
  }],
});
