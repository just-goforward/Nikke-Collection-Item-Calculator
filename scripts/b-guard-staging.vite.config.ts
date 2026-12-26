import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import previewTrust from "../preview-gateway/trust.json" with { type: "json" };
import { SITE_LEGAL_PAGES, SITE_ORIGIN } from "../shared/siteLocales.ts";
import legacyTrust from "../site-worker/production-forecast.proposed.json" with { type: "json" };
import bGuardNative from "../src/bGuard/generated/native.json" with { type: "json" };
import { portablePath, portablePins } from "../src/serviceH14/portablePins.ts";
import base from "./b-guard.vite.config.ts";

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function skipScriptOpenTagAttributes(
  html: string,
  start: number,
): { end: number; hasSrc: boolean; isJsonLd: boolean } | null {
  let i = start;
  let hasSrc = false;
  let isJsonLd = false;
  const len = html.length;
  while (i < len) {
    while (i < len && isAsciiWhitespace(html.charCodeAt(i))) i++;
    if (i >= len) return null;
    if (html[i] === ">") return { end: i, hasSrc, isJsonLd };
    if (html[i] === "/" && html[i + 1] === ">") return { end: i + 1, hasSrc: true, isJsonLd };
    const nameStart = i;
    while (
      i < len &&
      !isAsciiWhitespace(html.charCodeAt(i)) &&
      html[i] !== "=" &&
      html[i] !== ">" &&
      html[i] !== "/"
    ) {
      i++;
    }
    const attrName = html.slice(nameStart, i).toLowerCase();
    while (i < len && isAsciiWhitespace(html.charCodeAt(i))) i++;
    let attrValue = "";
    if (i < len && html[i] === "=") {
      i++;
      while (i < len && isAsciiWhitespace(html.charCodeAt(i))) i++;
      if (i < len && (html[i] === '"' || html[i] === "'")) {
        const quote = html[i++];
        const valStart = i;
        while (i < len && html[i] !== quote) i++;
        attrValue = html.slice(valStart, i);
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !isAsciiWhitespace(html.charCodeAt(i)) && html[i] !== ">") i++;
        attrValue = html.slice(valStart, i);
      }
    }
    if (attrName === "src") hasSrc = true;
    if (attrName === "type" && attrValue.trim().toLowerCase() === "application/ld+json") isJsonLd = true;
  }
  return null;
}

export function extractInlineScriptBodies(html: string): string[] {
  const lower = html.toLowerCase();
  const bodies: string[] = [];
  let pos = 0;
  while (pos < html.length) {
    const openStart = lower.indexOf("<script", pos);
    if (openStart === -1) break;
    const afterName = openStart + 7;
    if (afterName < html.length) {
      const nextChar = html.charCodeAt(afterName);
      if (nextChar !== 0x3e && nextChar !== 0x2f && !isAsciiWhitespace(nextChar)) {
        pos = afterName;
        continue;
      }
    }
    const openTag = skipScriptOpenTagAttributes(html, afterName);
    if (!openTag) break;
    let searchFrom = openTag.end + 1;
    let closeStart = -1;
    let closeEnd = -1;
    while (searchFrom < html.length) {
      const candidate = lower.indexOf("</script", searchFrom);
      if (candidate === -1) break;
      let j = candidate + 8;
      while (j < html.length && isAsciiWhitespace(html.charCodeAt(j))) j++;
      if (j < html.length && html[j] === ">") {
        closeStart = candidate;
        closeEnd = j + 1;
        break;
      }
      searchFrom = candidate + 8;
    }
    if (closeStart === -1) break;
    if (!openTag.hasSrc && !openTag.isJsonLd) {
      bodies.push(html.slice(openTag.end + 1, closeStart));
    }
    pos = closeEnd;
  }
  return bodies;
}

export const B_GUARD_STAGING_ORIGIN = "https://staging.nikkecollection.com";

const root = resolve(import.meta.dirname, "..");
const out = join(root, ".tmp", "b-guard-staging");
const bGuardWasmPrefix = bGuardNative.wasm.relativePath.replace(/^\.\//, "").replace(/\.wasm$/, "");

export async function copyBGuardStagingPublicAssets(destination: string) {
  for (const assetPath of [
    "fonts",
    "og",
    "favicon-32.png",
    "icon-192.png",
    ...portablePins.map(portablePath),
  ]) {
    await cp(join(root, "public", assetPath), join(destination, assetPath), { recursive: true });
  }
}

export async function writeBGuardStagingHeaders(
  destination: string,
  csp: string,
  assets: readonly string[],
  bGuardWasmFile: string,
) {
  assert.ok(
    bGuardWasmFile.startsWith(bGuardWasmPrefix) && bGuardWasmFile.endsWith(".wasm"),
    `Unexpected B-Guard WASM asset name: ${bGuardWasmFile}`,
  );
  const immutable = [
    ...assets
      .filter((file) => /^[^/]+-[A-Za-z0-9_-]{8}\.(?:js|css)$/.test(file))
      .sort()
      .map((file) => `/assets/${file}`),
    `/assets/${bGuardWasmFile}`,
    ...portablePins.map((pin) => `/${portablePath(pin)}`),
    "/fonts/*",
  ]
    .map((path) => `${path}\n  Cache-Control: public, max-age=31536000, immutable\n`)
    .join("\n");

  await writeFile(
    join(destination, "_headers"),
    `/*\n  X-Robots-Tag: noindex, nofollow, noarchive\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  X-Frame-Options: DENY\n  Content-Security-Policy: ${csp}\n\n${immutable}`,
  );
}

// Keep all Solver A and shared sources untouched; relocate staging root paths and
// Zero Trust Access same-origin credentials purely at Vite transform time.
function bGuardStagingRequests(): Plugin {
  const normalizeId = (id: string) => (id.split("?", 1)[0] ?? "").replaceAll("\\", "/");
  const siteLocalesId = resolve(root, "shared/siteLocales.ts").replaceAll("\\", "/");
  const relocatePaths = new Set(
    [
      "shared/siteLocales.ts",
      "src/lib/rootCandidate.ts",
      "src/lib/runtimeForecastConfig.ts",
      "src/lib/forecastRead.ts",
      "src/lib/runtimeForecast.ts",
      "src/hooks/serviceCertifiedForecast.ts",
      "src/lib/previewCalendar.ts",
      "src/lib/previewJoint.ts",
      "src/lib/lazyModuleRetry.ts",
      "src/lib/statsRuntime.ts",
      "src/serviceH14/admission.ts",
    ].map((file) => resolve(root, file).replaceAll("\\", "/")),
  );
  const fetchModules = new Set(
    [
      "src/bGuard/loader.ts",
      "src/lib/forecastRead.ts",
      "src/lib/previewCalendar.ts",
      "src/lib/previewJoint.ts",
      "src/serviceH14/admission.ts",
      "src/hooks/useStatsQuery.ts",
      "src/lib/statsSubmitClient.ts",
      "src/analytics/decisionBootstrap.ts",
      "src/analytics/decisionTransport.ts",
      "src/incidentTransport.ts",
    ].map((file) => resolve(root, file).replaceAll("\\", "/")),
  );

  return {
    name: "b-guard-staging-requests",
    enforce: "pre",
    transform(code, id) {
      const cleanId = normalizeId(id);
      let next = code;
      if (relocatePaths.has(cleanId)) {
        next = next.replaceAll(/(["'])\/preview\//g, "$1/");
      }
      if (cleanId === siteLocalesId) {
        next = next.replaceAll(`"${SITE_ORIGIN}"`, `"${B_GUARD_STAGING_ORIGIN}"`);
      }
      if (fetchModules.has(cleanId)) {
        next = next.replaceAll(/\bcredentials\s*:\s*(["'])omit\1/g, 'credentials: "same-origin"');
      }
      return next === code ? null : next;
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (
            chunk.type !== "chunk" ||
            !Object.keys(chunk.modules).some((id) => fetchModules.has(normalizeId(id)))
          ) {
            continue;
          }
          assert.doesNotMatch(
            chunk.code,
            /\bcredentials\s*:\s*(["'`])omit\1/,
            `Staging Access credentials omitted in ${chunk.fileName}`,
          );
        }
      },
    },
  };
}

Object.assign(process.env, {
  VITE_SERVICE_CERTIFIED_SOLVER: "true",
  VITE_B_GUARD_SOLVER: "true",
  VITE_FORECAST_RUNTIME: previewTrust.environment,
  VITE_PREVIEW_LEGACY_D0: "true",
  VITE_FORECAST_PUBLIC_KEY_ID: legacyTrust.keyId,
  VITE_FORECAST_PUBLIC_KEY_BASE64: legacyTrust.publicKeyBase64,
  VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID: previewTrust.keyId,
  VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64: previewTrust.publicKeyBase64,
});

export default defineConfig({
  ...base,
  base: "/",
  envDir: false,
  build: {
    ...base.build,
    outDir: out,
    copyPublicDir: false,
  },
  worker: {
    ...base.worker,
    plugins: () => [...(base.worker?.plugins?.() ?? []), bGuardStagingRequests()],
  },
  plugins: [
    ...(base.plugins ?? []),
    bGuardStagingRequests(),
    {
      name: "b-guard-staging-assets",
      apply: "build",
      configResolved(config) {
        assert.equal(resolve(config.root, config.build.outDir), out);
        assert.equal(previewTrust.keyId, "preview-collected-timed-v1");
        assert.equal(legacyTrust.keyId, "production-v1");
      },
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replaceAll("/preview/", "/"),
      },
      async closeBundle() {
        await copyBGuardStagingPublicAssets(out);
        const links = await readFile(join(root, "public", "llms.txt"), "utf8");
        await writeFile(join(out, "llms.txt"), links.replaceAll(SITE_ORIGIN, B_GUARD_STAGING_ORIGIN));
        const hashes = new Set<string>();
        for (const dir of ["", "en", "ja"]) {
          for (const page of ["index", "guide/index", ...SITE_LEGAL_PAGES]) {
            const path = join(out, dir, `${page}.html`);
            // localizedPagesPlugin renders in Node outside Vite's transform pipeline.
            const html = (await readFile(path, "utf8"))
              .replaceAll(`${SITE_ORIGIN}/preview/`, `${B_GUARD_STAGING_ORIGIN}/`)
              .replaceAll("/preview/", "/");
            assert.ok(!html.includes("/preview/"), `Unexpected /preview/ in ${path}`);
            await writeFile(path, html);
            for (const script of extractInlineScriptBodies(html)) {
              hashes.add(`'sha256-${createHash("sha256").update(script).digest("base64")}'`);
            }
          }
        }
        const assets = await readdir(join(out, "assets"));
        const wasmMatches = assets.filter((file) => file.endsWith(".wasm"));
        assert.equal(wasmMatches.length, 1, `Expected 1 B-Guard WASM asset, found ${wasmMatches.join(",")}`);
        const bGuardWasmFile = wasmMatches[0]!;
        const wasmBytes = await readFile(join(out, "assets", bGuardWasmFile));
        assert.equal(wasmBytes.byteLength, bGuardNative.wasm.byteLength, "B-Guard WASM byteLength mismatch");
        assert.equal(
          createHash("sha256").update(wasmBytes).digest("hex"),
          bGuardNative.wasm.sha256,
          "B-Guard WASM sha256 mismatch",
        );
        for (const file of assets) {
          if (file.endsWith(".js")) {
            const code = await readFile(join(out, "assets", file), "utf8");
            assert.ok(!code.includes("/preview/"), `Unexpected /preview/ reference in ${file}`);
          }
        }
        const sortedHashes = [...hashes].sort().join(" ");
        const csp = `default-src 'none'; base-uri 'self'; script-src ${B_GUARD_STAGING_ORIGIN} 'wasm-unsafe-eval' ${sortedHashes}; worker-src 'self'; connect-src ${B_GUARD_STAGING_ORIGIN}; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'none'`;
        await writeBGuardStagingHeaders(out, csp, assets, bGuardWasmFile);
        await writeFile(join(out, ".assetsignore"), ".vite/\nsitemap.xml\n");
      },
    },
  ],
});
