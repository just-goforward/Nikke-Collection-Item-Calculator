import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "vite";
import { KIT_GUIDE, KIT_GUIDE_LINK } from "../shared/kitGuide.ts";
import {
  SITE_LOCALES,
  SITE_LOCALE_ORDER,
  SITE_ORIGIN,
  siteGuidePath,
  siteGuideUrl,
  siteLocaleUrl,
} from "../shared/siteLocales.ts";
import { renderKitGuide } from "./kit-guide-pages.ts";
import { calculatorStylesheet, localizedPagesPlugin, renderLocalizedPage, renderSitemap } from "./localized-pages.ts";

test("the loading screen contains a title and links, with guidance on the separate page", async () => {
  const template = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const root = renderLocalizedPage(template, "ko");
  for (const locale of SITE_LOCALE_ORDER) {
    const html = renderLocalizedPage(root, locale);
    const intro = html.split("<!-- kit-intro:start -->")[1].split("<!-- kit-intro:end -->")[0];
    const copy = KIT_GUIDE[locale];
    const link = KIT_GUIDE_LINK[locale];
    assert.equal(html, renderLocalizedPage(html, locale));
    assert.ok(html.includes(`<title>${SITE_LOCALES[locale].pageTitle}</title>`));
    assert.ok(html.includes(`rel="canonical" href="${siteLocaleUrl(locale)}"`));
    assert.equal(html.match(/<h1>/g)?.length, 1);
    assert.ok(intro.includes(`<h1>${SITE_LOCALES[locale].title}</h1>`));
    assert.doesNotMatch(intro, /<(?:input|button|form|select|textarea|p|h2|details|summary)\b/);
    assert.ok(!intro.includes(copy.holds));
    assert.ok(intro.includes(`<noscript>${copy.noScript}</noscript>`));
    assert.equal(intro.split(`href="${siteGuidePath(locale)}"`).length, 2);
    assert.ok(
      intro.includes(`<a href="${siteGuidePath(locale)}" target="_blank" rel="noopener noreferrer"`),
    );
    assert.ok(intro.includes(link.label) && intro.includes(link.newTab));
    for (const language of SITE_LOCALE_ORDER)
      assert.ok(intro.includes(`<a href="${SITE_LOCALES[language].path}" hreflang="${language}"`));
  }
  assert.throws(() => renderLocalizedPage(root.replace("kit-intro:end", ""), "ja"), /introduction/);
});

test("guides use the calculator entry stylesheet, excluding fonts, preloads and external styles", () => {
  const other = `<link rel="stylesheet" href="/fonts/a.css">
    <link rel="preload" as="style" href="/assets/b.css">
    <link rel="stylesheet" href="https://invalid.example/assets/c.css">`;
  for (const path of ["/preview/assets/index-example.css", "/assets/index-bg-example.css"]) {
    const link = `<link href="${path}" crossorigin rel="stylesheet">`;
    assert.equal(calculatorStylesheet(other + link), path);
    assert.throws(() => calculatorStylesheet(link + link), /single calculator stylesheet/);
  }
  assert.throws(() => calculatorStylesheet(other), /single calculator stylesheet/);
});

test("three static guides have reciprocal URLs, a dated worked example and no calculator runtime", async () => {
  const sitemap = [...renderSitemap().matchAll(/<loc>([^<]+)<\/loc>/g)].map((entry) => entry[1]);
  assert.equal(sitemap.length, 15);
  assert.equal(new Set(sitemap).size, 15);
  const links = await readFile(new URL("../public/llms.txt", import.meta.url), "utf8");
  for (const locale of SITE_LOCALE_ORDER) {
    const html = renderKitGuide(locale, "/assets/index-check.css");
    assert.ok(html.includes('rel="stylesheet" crossorigin href="/assets/index-check.css"'));
    assert.ok(html.includes(`rel="stylesheet" crossorigin href="${SITE_LOCALES[locale].fontStylesheet}"`));
    assert.ok(html.includes(SITE_LOCALES[locale].title));
    assert.ok(html.includes(KIT_GUIDE_LINK[locale].label));
    assert.ok(html.includes('"preview:collectionThemeMode"'));
    assert.match(html, /data-mode="system"[\s\S]*data-mode="light"[\s\S]*data-mode="dark"/);
    assert.match(html, /class="sample-stock"[\s\S]*<dd>6<\/dd>[\s\S]*<dd>5<\/dd>[\s\S]*<dd>71<\/dd>/);
    assert.match(html, /datetime="2026-12-27T05:00:00\+09:00"/);
    assert.doesNotMatch(html, /<details(?! class="picker")|\.wasm\b|modulepreload/);
    assert.ok(html.includes(`<html lang="${locale}"`));
    assert.ok(html.includes(`rel="canonical" href="${siteGuideUrl(locale)}"`));
    assert.ok(html.includes(`<a href="${SITE_LOCALES[locale].path}"`));
    assert.ok(html.includes(KIT_GUIDE[locale].holds));
    assert.equal(html.match(/<h1>/g)?.length, 1);
    assert.match(html, /2026[\s\S]*33\.23%[\s\S]*35\.86%[\s\S]*100%/);
    assert.match(html, /name="robots" content="noindex,nofollow"/);
    assert.doesNotMatch(html, /<script[^>]+(?:src|module)|<input|\/api\//);
    assert.ok(html.includes(`hreflang="x-default" href="${siteGuideUrl("ko")}"`));
    for (const other of SITE_LOCALE_ORDER) {
      assert.ok(html.includes(`hreflang="${other}" href="${siteGuideUrl(other)}"`));
      assert.ok(html.includes(`<a href="${siteGuidePath(other)}"`));
    }
    for (const url of [siteGuideUrl(locale), siteLocaleUrl(locale)]) {
      assert.ok(sitemap.includes(url));
      assert.ok(links.includes(`(${url.replace(SITE_ORIGIN + "/preview/", SITE_ORIGIN + "/")})`));
    }
  }
});

test("a failed render retains its original error without localizing unwritten output", async () => {
  const root = await mkdtemp(join(tmpdir(), "localized-render-failure-"));
  try {
    await writeFile(join(root, "entry.js"), "export const value = 1;\n");
    await assert.rejects(
      build({
        configFile: false,
        root,
        logLevel: "silent",
        plugins: [
          localizedPagesPlugin(),
          {
            name: "original-render-failure",
            generateBundle() {
              throw new Error("ORIGINAL_RENDER_FAILURE");
            },
          },
        ],
        build: { lib: { entry: join(root, "entry.js"), formats: ["es"] } },
      }),
      /ORIGINAL_RENDER_FAILURE/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
