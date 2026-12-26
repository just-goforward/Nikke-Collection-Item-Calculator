import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "parse5";
import { build } from "vite";
import { failOnce, GREAT_SUCCESS, greatSuccessState, KIT_EXP, KIT_ORDER } from "../shared/game.ts";
import { KIT_GUIDE, KIT_GUIDE_LINK } from "../shared/kitGuide.ts";
import {
  SITE_LOCALE_ORDER,
  SITE_LOCALES,
  SITE_ORIGIN,
  siteGuidePath,
  siteGuideUrl,
  siteLocaleUrl,
} from "../shared/siteLocales.ts";
import { renderKitGuide } from "./kit-guide-pages.ts";
import {
  calculatorStylesheet,
  localizedPagesPlugin,
  renderLocalizedPage,
  renderSitemap,
} from "./localized-pages.ts";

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
    assert.ok(
      html.includes(`rel="stylesheet" crossorigin href="${SITE_LOCALES[locale].fontStylesheet}"`),
    );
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
      assert.ok(links.includes(`(${url.replace(`${SITE_ORIGIN}/preview/`, `${SITE_ORIGIN}/`)})`));
    }
  }
});

function elements(html) {
  const nodes = [];
  function visit(node) {
    if (node.tagName) {
      const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
      nodes.push({ name: node.tagName, attrs, text: content(node).trim(), node });
    }
    for (const child of node.childNodes ?? []) visit(child);
  }
  function content(node) {
    return node.value ?? node.childNodes?.map(content).join("") ?? "";
  }
  visit(typeof html === "string" ? parse(html) : html);
  return nodes;
}

test("each static guide exposes both complete rate tables with color names and working jump links", () => {
  for (const locale of SITE_LOCALE_ORDER) {
    const html = renderKitGuide(locale);
    const all = elements(html);
    const ids = all.map((node) => node.attrs.id).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
    const jumps = all.map((node) => node.attrs.href).filter((href) => href?.startsWith("#"));
    for (const target of jumps) assert.ok(ids.includes(target.slice(1)), target);
    for (const id of ["inventory", "timing", "rates", "rates-r", "rates-sr"]) {
      assert.ok(jumps.includes(`#${id}`));
    }
    assert.ok(all.some((node) => node.name === "a" && node.attrs.href === SITE_LOCALES[locale].path));
    const exp = all.find((node) => node.attrs.class === "guide-exp").text;
    for (const kit of KIT_ORDER) {
      assert.ok(exp.includes(`+${KIT_EXP[kit].toLocaleString("en-US")} EXP`));
    }
    for (const grade of ["R", "SR"]) {
      const table = all.find(({ attrs }) => attrs.id === `rates-${grade.toLowerCase()}`);
      assert.equal(table.name, "table");
      const cells = elements(table.node);
      assert.equal(
        cells.filter((node) => node.name === "caption" && node.text.startsWith(grade)).length,
        1,
      );
      const headings = cells.filter((node) => node.attrs.scope === "col");
      assert.equal(headings.length, 4);
      for (const node of headings.slice(1)) assert.ok(node.text && exp.includes(node.text));
      assert.deepEqual(
        cells.filter((node) => node.attrs.scope === "row").map((node) => node.text),
        Array.from({ length: 15 }, (_, phase) => `${grade} ${phase}`),
      );
      assert.deepEqual(
        cells.filter((node) => node.name === "td").map((node) => node.text),
        Array.from({ length: 15 }, (_, phase) =>
          KIT_ORDER.map((kit) => `${GREAT_SUCCESS[grade][kit][phase]}%`),
        ).flat(),
      );
    }
    const labels = { ko: "파랑|보라|노랑", en: "Blue|Purple|Yellow", ja: "青|紫|黄" }[locale].split("|");
    const stock = all.find((node) => node.attrs.id === "inventory");
    assert.ok(stock.text.includes("2,800"));
    assert.match(stock.text, /210[\s\S]*95\.27%/);
    const values = elements(stock.node)
      .filter((node) => node.name === "td")
      .map((node) => node.text);
    assert.deepEqual(values, [
      "100",
      "100",
      "100",
      labels[0],
      "10",
      "280",
      "10",
      labels[1],
      "10",
      "10",
      "280",
      labels[2],
    ]);
    const timing = all.find((node) => node.attrs.id === "timing");
    assert.match(timing.text, /15%[\s\S]+27\.75%[\s\S]+32\.47%[\s\S]+27\.8%[\s\S]+32\.87%/);
    if (locale === "en") assert.match(html, /Collection Item \(Doll\)/);
  }
});

test("the dated guide scenarios still match the EXP thresholds used in the examples", () => {
  const boundary = { grade: "SR", level: 9, exp: 2800 };
  for (const kit of KIT_ORDER) {
    assert.deepEqual(failOnce(boundary, kit), { grade: "SR", level: 10, exp: 0 });
    assert.deepEqual(failOnce(boundary, kit), greatSuccessState(boundary));
  }
  const start = { grade: "SR", level: 10, exp: 0 };
  let state = start;
  for (const kit of ["yellow", "yellow", "purple", "blue"]) {
    assert.deepEqual(greatSuccessState(state), { grade: "SR", level: 15, exp: 0 });
    state = failOnce(state, kit);
    assert.equal(state.level, start.level);
  }
  assert.equal(state.exp, 2700);
});

test("localized calculator and guide metadata describe their own page with the matching share image", async () => {
  const root = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const titles = new Set();
  for (const locale of SITE_LOCALE_ORDER) {
    const c = SITE_LOCALES[locale];
    const image = await readFile(
      new URL(`../public/${c.ogImagePath.split("/").slice(-2).join("/")}`, import.meta.url),
    );
    const imageUrl = SITE_ORIGIN + c.ogImagePath;
    for (const [html, url, type] of [
      [renderLocalizedPage(root, locale), siteLocaleUrl(locale), "website"],
      [renderKitGuide(locale), siteGuideUrl(locale), "article"],
    ]) {
      const nodes = elements(html);
      const title = nodes.find((node) => node.name === "title").text;
      titles.add(title);
      function meta(key) {
        const tags = nodes.filter(({ attrs }) => (attrs.property ?? attrs.name) === key);
        assert.equal(tags.length, 1, key);
        return tags[0].attrs.content;
      }
      const json = JSON.parse(nodes.find(({ attrs }) => attrs.type === "application/ld+json").text);
      assert.equal(json.url, url);
      assert.equal(json.description, meta("description"));
      assert.equal(meta("og:type"), type);
      assert.equal(meta("og:url"), url);
      assert.equal(meta("og:locale"), c.ogLocale);
      assert.equal(meta("og:site_name"), "NIKKE Collection Item Calculator");
      assert.equal(meta("twitter:card"), "summary_large_image");
      for (const key of ["og", "twitter"]) {
        assert.equal(meta(`${key}:title`), title);
        assert.equal(meta(`${key}:description`), json.description);
        assert.equal(meta(`${key}:image`), imageUrl);
      }
      if (type === "article") {
        assert.ok(meta("og:image:alt").length > 0);
        assert.notEqual(meta("og:image:alt"), title);
        assert.equal(meta("twitter:image:alt"), meta("og:image:alt"));
      } else {
        assert.equal(meta("og:image:alt"), title);
      }
      assert.equal(Number(meta("og:image:width")), image.readUInt32BE(16));
      assert.equal(Number(meta("og:image:height")), image.readUInt32BE(20));
    }
  }
  assert.equal(titles.size, 6);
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
