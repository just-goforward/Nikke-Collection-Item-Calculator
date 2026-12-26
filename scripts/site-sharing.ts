import { SITE_LOCALE_ORDER, SITE_LOCALES, SITE_ORIGIN, type SiteLocale } from "../shared/siteLocales.ts";

export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// The calculator and guide share the same localized 1200 × 630 screenshot.
export function shareTags(
  locale: SiteLocale,
  type: "website" | "article",
  canonical: string,
  pageTitle: string,
  summary: string,
) {
  const metadata = SITE_LOCALES[locale];
  const imageUrl = `${SITE_ORIGIN}${metadata.ogImagePath}`;
  const imageAlt = escapeHtml(metadata.imageAlt);
  const title = escapeHtml(pageTitle);
  const description = escapeHtml(summary);
  const alternateOgLocales = SITE_LOCALE_ORDER.filter((alternate) => alternate !== locale).map(
    (alternate) =>
      `    <meta property="og:locale:alternate" content="${SITE_LOCALES[alternate].ogLocale}" />`,
  );
  return [
    `    <meta property="og:type" content="${type}" />`,
    '    <meta property="og:site_name" content="NIKKE Collection Item Calculator" />',
    `    <meta property="og:title" content="${title}" />`,
    `    <meta property="og:description" content="${description}" />`,
    `    <meta property="og:url" content="${canonical}" />`,
    `    <meta property="og:locale" content="${metadata.ogLocale}" />`,
    ...alternateOgLocales,
    `    <meta property="og:image" content="${imageUrl}" />`,
    `    <meta property="og:image:alt" content="${imageAlt}" />`,
    '    <meta property="og:image:width" content="1200" />',
    '    <meta property="og:image:height" content="630" />',
    '    <meta name="twitter:card" content="summary_large_image" />',
    `    <meta name="twitter:title" content="${title}" />`,
    `    <meta name="twitter:description" content="${description}" />`,
    `    <meta name="twitter:image" content="${imageUrl}" />`,
    `    <meta name="twitter:image:alt" content="${imageAlt}" />`,
  ];
}
