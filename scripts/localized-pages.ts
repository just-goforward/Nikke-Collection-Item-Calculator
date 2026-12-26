import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parse } from "parse5";
import type { Plugin, ResolvedConfig } from "vite";

import {
  SITE_LOCALE_ORDER,
  SITE_LOCALES,
  SITE_ORIGIN,
  type SiteLocale,
  siteGuidePath,
  siteLocaleFromPathname,
  siteLocaleJsonLd,
  siteLocaleUrl,
  siteSitemapUrls,
} from "../shared/siteLocales.ts";
import { escapeHtml, renderKitGuide, renderKitIntro } from "./kit-guide-pages.ts";
import { writeLegalBuildPages } from "./legal-pages.ts";

const KIT_INTRO_PATTERN = /<!-- kit-intro:start -->[\s\S]*?<!-- kit-intro:end -->/;
const SEO_BLOCK_PATTERN = /<!-- localized-seo:start -->[\s\S]*?<!-- localized-seo:end -->/;
const HTML_LOCALE_PATTERN = /<html lang="[^"]+" data-locale="[^"]+" data-site-locale-root>/;
const FONT_MAP_MARKER = "/* localized-font-stylesheets */ {}";

function serializeJsonLd(locale: SiteLocale) {
  return JSON.stringify(siteLocaleJsonLd(locale)).replaceAll("<", "\\u003c");
}

export function localizedSeoBlock(locale: SiteLocale) {
  const metadata = SITE_LOCALES[locale];
  const canonical = siteLocaleUrl(locale);
  const alternateLinks = SITE_LOCALE_ORDER.map(
    (alternate) =>
      `    <link rel="alternate" hreflang="${alternate}" href="${siteLocaleUrl(alternate)}" />`,
  );
  alternateLinks.push(
    `    <link rel="alternate" hreflang="x-default" href="${siteLocaleUrl("ko")}" />`,
  );
  const alternateOgLocales = SITE_LOCALE_ORDER.filter((alternate) => alternate !== locale).map(
    (alternate) =>
      `    <meta property="og:locale:alternate" content="${SITE_LOCALES[alternate].ogLocale}" />`,
  );
  const title = escapeHtml(metadata.pageTitle);
  const description = escapeHtml(metadata.description);
  const imageUrl = `${SITE_ORIGIN}${metadata.ogImagePath}`;

  return [
    "<!-- localized-seo:start -->",
    `    <title>${title}</title>`,
    `    <meta name="description" content="${description}" />`,
    '    <meta name="robots" content="noindex,nofollow" />',
    `    <link rel="canonical" href="${canonical}" />`,
    ...alternateLinks,
    '    <meta property="og:type" content="website" />',
    '    <meta property="og:site_name" content="NIKKE Collection Item Calculator" />',
    `    <meta property="og:title" content="${title}" />`,
    `    <meta property="og:description" content="${description}" />`,
    `    <meta property="og:url" content="${canonical}" />`,
    `    <meta property="og:locale" content="${metadata.ogLocale}" />`,
    ...alternateOgLocales,
    `    <meta property="og:image" content="${imageUrl}" />`,
    `    <meta property="og:image:alt" content="${title}" />`,
    '    <meta property="og:image:width" content="1200" />',
    '    <meta property="og:image:height" content="630" />',
    '    <meta name="twitter:card" content="summary_large_image" />',
    `    <meta name="twitter:title" content="${title}" />`,
    `    <meta name="twitter:description" content="${description}" />`,
    `    <meta name="twitter:image" content="${imageUrl}" />`,
    `    <script id="site-structured-data" type="application/ld+json">${serializeJsonLd(locale)}</script>`,
    "    <noscript>",
    "      <link",
    '        rel="stylesheet"',
    "        crossorigin",
    `        href="${metadata.fontStylesheet}"`,
    "      />",
    "    </noscript>",
    "<!-- localized-seo:end -->",
  ].join("\n");
}

function fontStylesheetMap() {
  return Object.fromEntries(
    SITE_LOCALE_ORDER.map((locale) => [locale, SITE_LOCALES[locale].fontStylesheet]),
  );
}

export function renderLocalizedPage(html: string, locale: SiteLocale) {
  if (!HTML_LOCALE_PATTERN.test(html)) {
    throw new Error("Localized HTML marker is missing from the document element.");
  }
  if (!SEO_BLOCK_PATTERN.test(html)) {
    throw new Error("Localized SEO block marker is missing from the document head.");
  }
  if (!KIT_INTRO_PATTERN.test(html)) {
    throw new Error("Localized calculator introduction marker is missing.");
  }
  const metadata = SITE_LOCALES[locale];
  let rendered = html
    .replace(
      HTML_LOCALE_PATTERN,
      `<html lang="${metadata.htmlLang}" data-locale="${locale}" data-site-locale-root>`,
    )
    .replace(SEO_BLOCK_PATTERN, localizedSeoBlock(locale))
    .replace(KIT_INTRO_PATTERN, renderKitIntro(locale));
  if (rendered.includes(FONT_MAP_MARKER)) {
    rendered = rendered.replace(FONT_MAP_MARKER, JSON.stringify(fontStylesheetMap()));
  }
  return rendered;
}

export function renderSitemap() {
  const urls = siteSitemapUrls()
    .map((url) => `  <url>\n    <loc>${url}</loc>\n  </url>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function calculatorStylesheet(rootHtml: string) {
  // Use the exact CSS already cached by the calculator. Do not copy its module
  // scripts, preload hints or any of the historical stylesheets in the build.
  const doc = parse(rootHtml);
  const html = doc.childNodes.find((node) => "tagName" in node && node.tagName === "html");
  const head = html && "childNodes" in html
    ? html.childNodes.find((node) => "tagName" in node && node.tagName === "head")
    : undefined;
  const styles: string[] = [];
  if (head && "childNodes" in head) {
    for (const node of head.childNodes) {
      if (!("tagName" in node) || node.tagName !== "link") continue;
      const attr = (name: string) => node.attrs.find((item) => item.name === name)?.value;
      const href = attr("href");
      if (attr("rel") === "stylesheet" && href && /^(?:\/preview)?\/assets\/[\w.-]+\.css$/.test(href)) {
        styles.push(href);
      }
    }
  }
  if (styles.length !== 1 || !styles[0]) {
    throw new Error("Expected a single calculator stylesheet for the kit guides");
  }
  return styles[0];
}

async function writeLocalizedBuildPages(distDir: string) {
  const rootIndex = resolve(distDir, "index.html");
  const rootHtml = await readFile(rootIndex, "utf8");
  const calculatorStyle = calculatorStylesheet(rootHtml);
  for (const locale of SITE_LOCALE_ORDER) {
    const directory = resolve(distDir, locale === "ko" ? "" : locale);
    await mkdir(resolve(directory, "guide"), { recursive: true });
    if (locale !== "ko") {
      await writeFile(resolve(directory, "index.html"), renderLocalizedPage(rootHtml, locale), "utf8");
    }
    await writeFile(resolve(directory, "guide/index.html"), renderKitGuide(locale, calculatorStyle), "utf8");
  }
  await writeFile(resolve(distDir, "sitemap.xml"), renderSitemap(), "utf8");
  await writeLegalBuildPages(distDir);
}

export function localizedPagesPlugin(): Plugin {
  let resolvedConfig: ResolvedConfig | null = null;
  return {
    name: "localized-pages",
    enforce: "post",
    configResolved(config) {
      resolvedConfig = config;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== "GET" && req.method !== "HEAD") return next();
        const path = req.url?.split("?", 1)[0];
        const locale = SITE_LOCALE_ORDER.find((value) => siteGuidePath(value) === path);
        if (!locale) return next();
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(req.method === "HEAD" ? undefined : renderKitGuide(locale));
      });
    },
    transformIndexHtml(html, context) {
      // Only the app shell is localized; diagnostic pages such as benchmarks/ stay as authored.
      const root = resolvedConfig?.root ?? process.cwd();
      if (resolve(context.filename) !== resolve(root, "index.html")) return html;
      const locale = siteLocaleFromPathname(context.path);
      return renderLocalizedPage(html, locale);
    },
    async writeBundle() {
      if (resolvedConfig?.command !== "build") return;
      await writeLocalizedBuildPages(resolve(resolvedConfig.root, resolvedConfig.build.outDir));
    },
  };
}
