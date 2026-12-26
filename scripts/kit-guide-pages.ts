import { readFileSync } from "node:fs";
import { KIT_GUIDE, KIT_GUIDE_LINK, LANGUAGE_NAMES } from "../shared/kitGuide.ts";
import {
  SITE_CONTACT_EMAIL,
  SITE_LOCALE_ORDER,
  SITE_LOCALES,
  type SiteLocale,
  siteGuidePath,
  siteGuideUrl,
  siteLegalPagePath,
  siteLocaleUrl,
} from "../shared/siteLocales.ts";
import { enMessages } from "../src/i18n/messages.en.ts";
import { jaMessages } from "../src/i18n/messages.ja.ts";
import { koMessages } from "../src/i18n/messages.ko.ts";
import { guideReference, referenceLinks } from "./kit-guide-reference.ts";
import { escapeHtml, shareTags } from "./site-sharing.ts";

const messages = { ko: koMessages, en: enMessages, ja: jaMessages };
const guideStyle = readFileSync(new URL("./kit-guide.css", import.meta.url), "utf8");
const guideControls = readFileSync(new URL("./kit-guide-controls.js", import.meta.url), "utf8");

type Guide = {
  heading: string;
  description: string;
  answer: string;
  steps: [string, string, string];
  order: string;
  inventory: string;
  example: string;
  exampleDate: string;
  once: string;
  questions: string;
  result: string;
  confirm: [string, string];
  hold: string;
  saturated: [string, string];
};

// Build-time only. The dated example is deliberately separate from the live calculator.
const guides = {
  ko: {
    heading: "니케 소장품 관리 키트 사용 순서와 단계별 대성공 확률",
    description:
      "니케 R·SR 소장품의 단계별 대성공 확률과 키트별 경험치를 확인하세요. 같은 단계에서도 먼저 쓸 키트가 달라지는 이유와 보상 수령 전후의 SR 15 도달 확률을 예시로 설명합니다.",
    answer:
      "먼저 쓸 키트는 소장품의 현재 단계와 남은 경험치, 키트 재고에 따라 달라집니다. 계산기가 제시한 첫 묶음만 사용하고 대성공하거나 단계가 오르면 멈추세요.",
    steps: [
      "지금 받을 수 있는 보상을 수령한 뒤 소장품 등급과 단계, 현재 경험치를 입력합니다.",
      "초심자용·중급자용·상급자용 관리 키트 수를 각각 입력하고 계산을 누릅니다.",
      "‘지금 사용 가능’이면 추천 키트와 횟수를 확인하세요. ‘수급 후 재계산’이면 표시된 시각까지 받은 보상을 더해 실제 재고로 다시 계산하세요.",
    ],
    order: "관리 키트 사용 순서",
    inventory: "입력 예시",
    example: "계산 결과 예시",
    exampleDate: "2026년 12월 26일 기준",
    once: "1회",
    questions: "자주 묻는 질문",
    result:
      "이 예시에서는 보상을 더 받으면 SR 15에 도달할 확률이 높아집니다. 표시된 시각에 실제로 받은 키트를 더해 다시 계산하세요. 보상과 일정에 따라 결과는 달라집니다.",
    confirm: [
      "대성공 O와 X는 언제 누르나요?",
      "대성공하면 바로 멈추고 O를 확정하세요. 몇 번째 시도였는지 묻는 창이 뜨면 실제 횟수를 선택합니다. X는 추천 횟수를 모두 썼는데도 대성공이 없을 때만 확정하세요. 도중에 멈췄다면 실제 경험치와 재고로 다시 계산하세요. O나 X를 선택만 하면 기존 결과가 유지됩니다.",
    ],
    hold: "‘판단 보류’와 ‘비교 보류’는 어떻게 다른가요?",
    saturated: [
      "현재 재고로 SR 15 도달 확률이 100%면 기다려야 하나요?",
      "표시된 도달 확률만 보면 기다릴 이득은 없습니다. 구간 대성공 확률은 이번 추천 횟수 안에 대성공할 확률이고, SR 15 도달 확률은 현재 재고로 최종 목표에 도달할 확률입니다. 도달 확률이 같아도 사용하는 키트 수는 달라질 수 있습니다.",
    ],
  },
  en: {
    heading: "NIKKE Collection Item Guide | Kit Order and Super Success Rates",
    description:
      "Check Super Success rates for each R and SR phase in NIKKE. See how your Maintenance Kit inventory and upcoming rewards affect the chance of reaching SR Phase 15.",
    answer:
      "Your Collection Item (Doll) phase, EXP and kit inventory determine which kit to use first. Start with the recommended batch and stop at a Super Success or a phase increase.",
    steps: [
      "Claim available rewards. Enter your Collection Item rarity, phase and current EXP.",
      "Enter the number of Beginner, Intermediate and Elite Maintenance Kits you have, then calculate.",
      "For “Use now”, check the kit and quantity. For “Recheck after supply”, claim rewards through the time shown and recalculate with your actual inventory.",
    ],
    order: "How to use Maintenance Kits",
    inventory: "Example input",
    example: "Example result",
    exampleDate: "December 26, 2026 (KST)",
    once: "1",
    questions: "Frequently asked questions",
    result:
      "In this example, the extra kits increase the chance of reaching SR Phase 15. At the time shown, recalculate with the kits you actually received. Results depend on your rewards and the event schedule.",
    confirm: [
      "How do I record a Super Success?",
      "Stop at the first Super Success. Confirm “Super Success” and choose the actual attempt if asked. Only confirm “No Super Success” if you finished the entire recommended batch without one. If you stopped early, recalculate with your current EXP and inventory. Selecting an outcome alone keeps the previous result visible.",
    ],
    hold: "How do “Uncertain” and “On hold” differ?",
    saturated: [
      "Should I wait if my current kits show 100% for SR Phase 15?",
      "The displayed completion chance shows no gain from waiting. The batch rate covers a Super Success in the recommended uses. The SR Phase 15 chance covers reaching the goal with your current inventory. Equal completion chances can still involve different kit costs.",
    ],
  },
  ja: {
    heading: "ニケのコレクション強化｜お手入れキットの使い方と段階別の大成功確率",
    description:
      "NIKKEのR・SRコレクションの段階別大成功確率と、各キットで得られる経験値を掲載。所持数で使う順番が変わる理由や、報酬受け取り前後のSR15段階への到達率を例で解説します。",
    answer:
      "NIKKEのコレクション強化で最初に使うキットは、現在の段階、次の段階までの経験値、キットの所持数によって変わります。まず推奨回数を確認し、大成功するか段階が上がったらそこで止めましょう。",
    steps: [
      "受け取れる報酬を先に受け取り、コレクションのレア度、段階、現在の経験値を入力します。",
      "初心者用・中級者用・上級者用お手入れキットの所持数をそれぞれ入力し、計算します。",
      "「今使えます」と表示されたらキットの種類と回数を確認します。「補給後に再計算」の場合は表示時刻までの報酬を受け取り、実際の所持数で計算し直します。",
    ],
    order: "お手入れキットの使い方",
    inventory: "入力例",
    example: "計算結果の例",
    exampleDate: "2026年12月26日時点",
    once: "1回",
    questions: "よくある質問",
    result:
      "この例では報酬のキットを加えるとSR15段階への到達率が上がります。表示時刻に実際に受け取ったキットを加えて再計算してください。報酬や日程によって結果は変わります。",
    confirm: [
      "大成功のOとXはいつ選ぶ？",
      "大成功したらすぐに止めてOを確定し、何回目かを聞かれたら実際の回数を選びます。Xを確定するのは、推奨回数をすべて使っても大成功しなかった場合だけです。途中で止めた場合は実際の経験値と所持数で再計算してください。OかXを選んだだけでは結果は変わりません。",
    ],
    hold: "「判定保留」と「比較保留」の違いは？",
    saturated: [
      "手持ちでSR15段階への到達率が100%なら待つべき？",
      "表示上の到達率だけを見ると、待つ利点はありません。区間の大成功確率は今回の推奨回数内で大成功する確率、SR15段階への到達率は手持ちで目標に届く確率です。到達率が同じでも消費するキットの数は変わることがあります。",
    ],
  },
} satisfies Record<SiteLocale, Guide>;

function languages(locale: SiteLocale, guide: boolean) {
  const links = SITE_LOCALE_ORDER.map((other) => {
    const path = guide ? siteGuidePath(other) : SITE_LOCALES[other].path;
    const current = other === locale ? ' aria-current="page"' : "";
    return `<a href="${path}" hreflang="${other}" lang="${other}"${current}>${LANGUAGE_NAMES[other]}</a>`;
  });
  return `<nav aria-label="${escapeHtml(KIT_GUIDE[locale].language)}">${links.join(" ")}</nav>`;
}

export function renderKitIntro(locale: SiteLocale) {
  const link = KIT_GUIDE_LINK[locale];
  return `<!-- kit-intro:start -->
<main class="kit-intro">
<h1>${escapeHtml(SITE_LOCALES[locale].title)}</h1>
<div class="kit-intro-links">
<a href="${siteGuidePath(locale)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(link.newTab)}">${escapeHtml(link.label)} <span aria-hidden="true">↗</span><span class="sr-only">${escapeHtml(link.newTab)}</span></a>
${languages(locale, false)}
</div>
<noscript>${escapeHtml(KIT_GUIDE[locale].noScript)}</noscript>
</main>
<!-- kit-intro:end -->`;
}

function guideHeader(locale: SiteLocale) {
  const t = messages[locale];
  const home = SITE_LOCALES[locale].path;
  const themeOptions = (["system", "light", "dark"] as const)
    .map((mode) => `<button type="button" data-mode="${mode}">${escapeHtml(t[`theme.${mode}`])}</button>`)
    .join("");
  return `<header class="guide-header">
<a href="${home}" class="site-title" data-app-title title="${escapeHtml(KIT_GUIDE[locale].back)}">${escapeHtml(t["app.title"])}</a>
<nav class="guide-tabs" aria-label="${escapeHtml(t["app.title"])}">
  <a href="${home}">${escapeHtml(t["top.calculator"])}</a>
  <a href="#guide" aria-current="page">${escapeHtml(KIT_GUIDE_LINK[locale].label)}</a>
</nav>
<div class="guide-tools">
  <details class="picker" name="guide-picker">
    <summary aria-label="${escapeHtml(t["top.language"])}">
      <svg aria-hidden="true" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
        <circle cx="8" cy="8" r="6.4"/><ellipse cx="8" cy="8" rx="2.9" ry="6.4"/><path d="M1.9 8h12.2"/>
      </svg><span aria-hidden="true">▾</span>
    </summary>
    ${languages(locale, true)}
  </details>
  <div class="mode-switch" role="group" aria-label="${escapeHtml(t["top.theme"])}" hidden>
    <div class="mode-row">${themeOptions}</div>
    <details class="picker" name="guide-picker">
      <summary><span class="sr-only">${escapeHtml(t["top.theme"])} </span><span data-mode-label>${escapeHtml(t["theme.system"])}</span> <span aria-hidden="true">▾</span></summary>
      <div>${themeOptions}</div>
    </details>
  </div>
</div>
</header>`;
}

function guideFooter(locale: SiteLocale) {
  const t = messages[locale];
  const pages = [
    [siteLegalPagePath(locale, "privacy"), t["footer.privacy"]],
    [siteLegalPagePath(locale, "terms"), t["footer.terms"]],
    [`mailto:${SITE_CONTACT_EMAIL}?subject=${encodeURIComponent(t["footer.contactSubject"])}`, t["footer.contact"]],
    [siteLegalPagePath(locale, "licenses"), t["footer.license"]],
  ] as const;
  return `<footer class="guide-footer">
<nav aria-label="${escapeHtml(t["footer.nav"])}">${pages
    .map(([url, label]) => `<a href="${url}">${escapeHtml(label)}</a>`)
    .join('<span aria-hidden="true">·</span>')}</nav>
<p>${escapeHtml(t["rights.notice"])}</p>
</footer>`;
}

function guideExample(locale: SiteLocale) {
  const g = guides[locale];
  const t = messages[locale];
  const kits = [["blue", 6], ["purple", 5], ["yellow", 71]] as const;
  const stock = kits.map(([kit, count]) => {
    const label = escapeHtml(t[`kit.${kit}Panel`]).replace("キット", "<wbr>キット");
    return `<div><dt><i class="kit-dot ${kit}" aria-hidden="true"></i>${label}</dt><dd>${count}</dd></div>`;
  });
  const input = `<section class="guide-panel sample-input">
  <div class="guide-heading"><h2>${escapeHtml(g.inventory)}</h2><time datetime="2026-12-26">${escapeHtml(g.exampleDate)}</time></div>
  <div class="guide-body">
    <div class="sample-state"><b>R</b> ${escapeHtml(t["common.phase"].replace("{phase}", "11"))}
      <span>${escapeHtml(t["state.currentExp"])} <strong>0</strong></span>
    </div>
    <dl class="sample-stock" aria-label="${escapeHtml(t["stock.title"])}">${stock.join("")}</dl>
  </div>
</section>`;
  const result = `<section class="guide-panel sample-result">
  <div class="guide-heading"><h2>${escapeHtml(g.example)}</h2><span class="example-phase"><b>R</b> ${escapeHtml(t["common.phase"].replace("{phase}", "11"))}</span></div>
  <div class="guide-body">
    <div class="sample-action">
      <strong>${escapeHtml(t["result.waitForSupply"])}</strong>
      <p>${escapeHtml(t["result.ifUsingNow"])} <span><i class="kit-dot yellow" aria-hidden="true"></i>${escapeHtml(t["kit.yellow"])} × ${g.once}</span></p>
    </div>
    <div class="sample-comparison">
      <div class="comparison-heading"><h3>${escapeHtml(t["detail.compare.supply"])}</h3>
        <time datetime="2026-12-27T05:00:00+09:00">12/27 05:00 ${locale === "ja" ? "JST" : "KST"}</time>
      </div>
      <dl><dt>${escapeHtml(t["detail.compare.current"])}</dt><dd>33.23%</dd>
      <dt>${escapeHtml(t["detail.compare.future"])}</dt><dd>35.86%</dd></dl>
      <p>${escapeHtml(g.result)}</p>
    </div>
  </div>
</section>`;
  return { input, result };
}

export function renderKitGuide(locale: SiteLocale, stylesheet = "/preview/src/styles.css") {
  const copy = KIT_GUIDE[locale];
  const g = guides[locale];
  const title = escapeHtml(g.heading);
  const canonical = siteGuideUrl(locale);
  const alternateLinks = SITE_LOCALE_ORDER.map(
    (other) => `<link rel="alternate" hreflang="${other}" href="${siteGuideUrl(other)}" />`,
  );
  const t = messages[locale];
  const steps = [
    [t["state.current"], g.steps[0]],
    [t["stock.title"], g.steps[1]],
    [t["detail.timing.title"], g.steps[2]],
  ] as const;
  const example = guideExample(locale);
  const questions = [g.confirm, [g.hold, copy.holds] as const, g.saturated];
  const structured = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: g.heading,
    url: canonical,
    inLanguage: locale,
    description: g.description,
    about: {
      "@type": "SoftwareApplication",
      name: SITE_LOCALES[locale].title,
      url: siteLocaleUrl(locale),
    },
  };
  return `<!doctype html>
<html lang="${locale}" data-locale="${locale}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<meta name="description" content="${escapeHtml(g.description)}" />
<meta name="robots" content="noindex,nofollow" />
<link rel="canonical" href="${canonical}" />
${alternateLinks.join("\n")}
<link rel="alternate" hreflang="x-default" href="${siteGuideUrl("ko")}" />
${shareTags(locale, "article", canonical, g.heading, g.description).join("\n")}
<script type="application/ld+json">${JSON.stringify(structured).replaceAll("<", "\\u003c")}</script>
<link rel="icon" type="image/png" sizes="32x32" href="/preview/favicon-32.png" />
<link rel="stylesheet" crossorigin href="${escapeHtml(stylesheet)}" />
<link rel="stylesheet" crossorigin href="${SITE_LOCALES[locale].fontStylesheet}" />
<style>${guideStyle}</style>
</head>
<body id="guide" class="grade-r">
<script>${guideControls}</script>
<main class="guide-shell">
<article>
${guideHeader(locale)}
<div class="guide-grid">
<div class="guide-column">
  <section class="guide-panel guide-order">
    <div class="guide-heading"><h1>${escapeHtml(g.order)}</h1></div>
    <div class="guide-body">
      <p>${escapeHtml(g.answer)}</p>
      <ol>${steps.map(([label, step]) => `<li><strong>${escapeHtml(label)}</strong><p>${escapeHtml(step)}</p></li>`).join("")}</ol>
    </div>
    ${referenceLinks(locale)}
  </section>
  ${example.input}
</div>
<div class="guide-column">
  ${example.result}
  <section class="guide-panel guide-questions">
    <div class="guide-heading"><h2>${escapeHtml(g.questions)}</h2></div>
    ${questions.map(([q, a]) => `<section><h3>${escapeHtml(q)}</h3><p>${escapeHtml(a)}</p></section>`).join("\n")}
  </section>
</div>
</div>
${guideReference(locale, g.exampleDate, {
  blue: t["kit.blue"],
  purple: t["kit.purple"],
  yellow: t["kit.yellow"],
})}
</article>
${guideFooter(locale)}
</main>
</body>
</html>
`;
}
