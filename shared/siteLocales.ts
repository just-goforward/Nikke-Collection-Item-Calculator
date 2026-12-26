import type { StatsLocale } from "./statsContract.ts";

declare const __ISOLATED_ROOT_CANDIDATE__: boolean;
declare const __PRODUCTION_ROOT_SITE__: boolean;
const siteBase = (typeof __ISOLATED_ROOT_CANDIDATE__ !== 'undefined' && __ISOLATED_ROOT_CANDIDATE__) ||
  (typeof __PRODUCTION_ROOT_SITE__ !== 'undefined' && __PRODUCTION_ROOT_SITE__) ? '/' : '/preview/';

export const SITE_ORIGIN = "https://nikkecollection.com";

export const SITE_LOCALE_ORDER = ["ko", "en", "ja"] as const satisfies readonly StatsLocale[];

export type SiteLocale = StatsLocale;

export type SiteLocaleMetadata = {
  description: string;
  pageTitle: string;
  fontFamily: string;
  fontStylesheet: string;
  htmlLang: SiteLocale;
  imageAlt: string;
  ogImagePath: string;
  ogLocale: string;
  path: `${typeof siteBase}${"" | "en/" | "ja/"}`;
  title: string;
};

export const SITE_LOCALES = {
  ko: {
    pageTitle: "니케 소장품 계산기 | 관리 키트 사용 순서와 SR 15 도달 확률",
    description: "니케 소장품의 단계와 경험치, 보유한 관리 키트 수를 입력하세요. 먼저 쓸 키트와 횟수를 확인하고, 보상 수령 전후의 SR 15 도달 확률을 비교하세요.",
    fontFamily: "Pretendard Variable",
    fontStylesheet: `${siteBase}fonts/pretendard-1.3.9/ko/pretendardvariable-dynamic-subset.css`,
    htmlLang: "ko",
    imageAlt: "니케 소장품 등급과 단계, 경험치, 관리 키트 수를 입력하는 계산기 화면",
    ogImagePath: `${siteBase}og/collection-calculator-ko.png`,
    ogLocale: "ko_KR",
    path: `${siteBase}`,
    title: "NIKKE 소장품 레벨업 계산기",
  },
  en: {
    pageTitle: "NIKKE Collection Item Calculator | Maintenance Kits and SR 15",
    description:
      "Enter your Collection Item phase, EXP and Maintenance Kits to see which kit to use first. Compare your chances of reaching SR Phase 15 before and after rewards.",
    fontFamily: "Pretendard Std Variable",
    fontStylesheet: `${siteBase}fonts/pretendard-1.3.9/en/pretendardvariable-std-dynamic-subset.css`,
    htmlLang: "en",
    imageAlt: "NIKKE calculator with fields for rarity, phase, EXP and Maintenance Kit inventory",
    ogImagePath: `${siteBase}og/collection-calculator-en.png`,
    ogLocale: "en_US",
    path: `${siteBase}en/`,
    title: "NIKKE Collection Item Upgrade Calculator",
  },
  ja: {
    pageTitle: "NIKKE コレクション強化計算機｜お手入れキットの順番とSR15到達率",
    description:
      "ニケのコレクションの段階、経験値、お手入れキットの所持数を入力すると、最初に使うキットと回数がわかります。報酬を受け取る前後のSR15段階への到達率を比較できます。",
    fontFamily: "Pretendard JP Variable",
    fontStylesheet: `${siteBase}fonts/pretendard-1.3.9/ja/pretendardvariable-jp-dynamic-subset.css`,
    htmlLang: "ja",
    imageAlt: "コレクションのレア度・段階・経験値とお手入れキットの所持数を入力するニケの計算画面",
    ogImagePath: `${siteBase}og/collection-calculator-ja.png`,
    ogLocale: "ja_JP",
    path: `${siteBase}ja/`,
    title: "NIKKE コレクション強化計算機",
  },
} as const satisfies Record<SiteLocale, SiteLocaleMetadata>;

export function siteLocaleFromPathname(pathname: string): SiteLocale {
  const firstSegment = pathname.slice(siteBase.length).split("/")[0]?.toLowerCase();
  if (firstSegment === "en" || firstSegment === "ja") return firstSegment;
  return "ko";
}

export function siteLocaleUrl(locale: SiteLocale) {
  return `${SITE_ORIGIN}${SITE_LOCALES[locale].path}`;
}

export const SITE_CONTACT_EMAIL = "contact@nikkecollection.com";
export const SITE_SOURCE_REPOSITORY =
  "https://github.com/just-goforward/Nikke-Collection-Item-Calculator";
export const SITE_LICENSE_URL = `${SITE_SOURCE_REPOSITORY}/blob/main/LICENSE`;

export const SITE_LEGAL_PAGES = ["privacy", "terms", "licenses"] as const;
export type SiteLegalPage = (typeof SITE_LEGAL_PAGES)[number];

/** Extensionless path served from the build's `<page>.html` asset. */
export function siteLegalPagePath(locale: SiteLocale, page: SiteLegalPage) {
  return `${SITE_LOCALES[locale].path}${page}`;
}

export function siteLegalPageUrl(locale: SiteLocale, page: SiteLegalPage) {
  return `${SITE_ORIGIN}${siteLegalPagePath(locale, page)}`;
}

export function siteGuidePath(locale: SiteLocale) {
  return `${SITE_LOCALES[locale].path}guide/`;
}

export function siteGuideUrl(locale: SiteLocale) {
  return `${SITE_ORIGIN}${siteGuidePath(locale)}`;
}

/** Every indexable URL, with the calculator and its guide first. */
export function siteSitemapUrls() {
  return [
    ...SITE_LOCALE_ORDER.map(siteLocaleUrl),
    ...SITE_LOCALE_ORDER.map(siteGuideUrl),
    ...SITE_LOCALE_ORDER.flatMap((locale) =>
      SITE_LEGAL_PAGES.map((page) => siteLegalPageUrl(locale, page)),
    ),
  ];
}

export function siteLocaleJsonLd(locale: SiteLocale) {
  const metadata = SITE_LOCALES[locale];
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    applicationCategory: "UtilitiesApplication",
    description: metadata.description,
    image: `${SITE_ORIGIN}${metadata.ogImagePath}`,
    inLanguage: metadata.htmlLang,
    isAccessibleForFree: true,
    name: metadata.title,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
    operatingSystem: "Any",
    url: siteLocaleUrl(locale),
  };
}
