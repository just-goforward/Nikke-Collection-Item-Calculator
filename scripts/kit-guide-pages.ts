import { KIT_GUIDE, KIT_GUIDE_LINK, LANGUAGE_NAMES } from "../shared/kitGuide.ts";
import {
  SITE_LOCALE_ORDER,
  SITE_LOCALES,
  SITE_ORIGIN,
  type SiteLocale,
  siteGuidePath,
  siteGuideUrl,
  siteLocaleUrl,
} from "../shared/siteLocales.ts";
import { PAGE_STYLE, THEME_SCRIPT } from "./legal-pages.ts";

type Guide = {
  heading: string;
  answer: string;
  steps: [string, string, string];
  example: string;
  inputs: string;
  now: string;
  later: string;
  result: string;
  confirm: [string, string];
  hold: string;
  saturated: [string, string];
};

// Build-time only. The dated example is deliberately separate from the live calculator.
const guides = {
  ko: {
    heading: "니케 소장품 관리 키트, 어떤 순서로 써야 할까요?",
    answer:
      "먼저 쓸 키트는 소장품의 현재 단계와 남은 경험치, 키트 재고에 따라 달라집니다. 계산기가 제시한 첫 묶음만 사용하고 대성공하거나 단계가 오르면 멈추세요.",
    steps: [
      "지금 받을 수 있는 보상을 수령한 뒤 소장품 등급과 단계, 현재 경험치를 입력합니다.",
      "초심자용·중급자용·상급자용 관리 키트 수를 각각 입력하고 계산을 누릅니다.",
      "‘지금 사용 가능’이면 추천 키트와 횟수를 확인하세요. ‘수급 후 재계산’이면 표시된 시각까지 받은 보상을 더해 실제 재고로 다시 계산하세요.",
    ],
    example: "R 11단계에서 기다리는 편이 유리했던 예",
    inputs:
      "2026년 12월 26일 한국 시간 기준으로 R 11단계, 경험치 0, 초심자용 6개, 중급자용 5개, 상급자용 71개를 입력했습니다.",
    now: "현재 재고로 강화",
    later: "12월 27일 05시까지 보상 수령 후 강화",
    result:
      "이때는 기다렸다가 다시 계산하는 편이 유리했습니다. 바로 강화한다면 첫 추천은 상급자용 1회였습니다. 두 수치는 SR 15 도달 확률입니다. 실제 보상과 일정이 바뀌면 결과도 달라집니다.",
    confirm: [
      "대성공 O와 X는 언제 누르나요?",
      "게임에서 대성공이 나왔으면 O, 나오지 않았으면 X를 선택하세요. 선택만 하면 기존 결과가 유지됩니다. 실제 강화 결과를 확인하고 확정하면 다음 계산이 시작됩니다.",
    ],
    hold: "‘판단 보류’와 ‘비교 보류’는 어떻게 다른가요?",
    saturated: [
      "두 확률이 모두 100%라면 기다려야 하나요?",
      "표시된 SR 15 도달 확률은 같습니다. 확률만으로는 기다릴 이득을 확인할 수 없습니다. 두 경우에 같은 수의 키트를 쓴다는 뜻도 아닙니다. 추천 횟수를 확인하고 대성공하면 멈추세요.",
    ],
  },
  en: {
    heading: "Which NIKKE Maintenance Kit should I use first?",
    answer:
      "The best first kit depends on your Collection Item’s phase, remaining EXP and available kits. Start with the recommended batch and stop at a Super Success or a phase increase.",
    steps: [
      "Claim available rewards. Enter your Collection Item rarity, phase and current EXP.",
      "Enter the number of Beginner, Intermediate and Elite Maintenance Kits you have, then calculate.",
      "For “Use now”, check the kit and quantity. For “Recheck after supply”, claim rewards through the time shown and recalculate with your actual inventory.",
    ],
    example: "When waiting helped at R Phase 11",
    inputs:
      "On December 26, 2026 (KST), we entered R Phase 11, 0 EXP, 6 Beginner Kits, 5 Intermediate Kits and 71 Elite Kits.",
    now: "Use current kits",
    later: "Claim rewards through Dec 27, 05:00 KST first",
    result:
      "Waiting and recalculating was preferable in this example. The immediate alternative started with one Elite Kit. Both percentages estimate the chance of reaching SR Phase 15. Your rewards and the event schedule may change the result.",
    confirm: [
      "How do I record a Super Success?",
      "Choose “Super Success” or “No Super Success” according to the in-game result. Selecting an outcome keeps the previous result visible. Confirm it to start the next calculation.",
    ],
    hold: "How do “Uncertain” and “On hold” differ?",
    saturated: [
      "Should I wait if both chances show 100%?",
      "The displayed chances of reaching SR Phase 15 are equal. They show no probability gain from waiting. The two paths can still consume different numbers of kits. Follow the suggested quantity and stop at a Super Success.",
    ],
  },
  ja: {
    heading: "ニケのお手入れキットはどの順番で使う？",
    answer:
      "NIKKEのコレクション強化で最初に使うキットは、現在の段階、次の段階までの経験値、キットの所持数によって変わります。まず推奨回数を確認し、大成功するか段階が上がったらそこで止めましょう。",
    steps: [
      "受け取れる報酬を先に受け取り、コレクションのレア度、段階、現在の経験値を入力します。",
      "初心者用・中級者用・上級者用お手入れキットの所持数をそれぞれ入力し、計算します。",
      "「今使えます」と表示されたらキットの種類と回数を確認します。「補給後に再計算」の場合は表示時刻までの報酬を受け取り、実際の所持数で計算し直します。",
    ],
    example: "Rの11段階で補給を待つほうが有利だった例",
    inputs:
      "2026年12月26日（日本時間）に、Rの11段階、経験値0、初心者用6個、中級者用5個、上級者用71個を入力した例です。",
    now: "現在の所持分で強化",
    later: "12月27日午前5時までの報酬を受け取って強化",
    result:
      "この例では補給を待って再計算するほうが有利でした。今すぐ強化する場合は上級者用を1回使うのが最初の候補でした。どちらの数値もSR15段階への到達率です。報酬や日程が変わると結果も変わります。",
    confirm: [
      "大成功のOとXはいつ選ぶ？",
      "ゲーム内で大成功した場合はO、大成功しなかった場合はXを選びます。選択しただけでは前の結果が残ります。実際の結果を確認して確定すると、次の計算が始まります。",
    ],
    hold: "「判定保留」と「比較保留」の違いは？",
    saturated: [
      "両方とも100%なら待つべき？",
      "表示上のSR15段階への到達率は同じで、確率の面で待つ利点は確認できません。使うキットの数は異なる場合があります。推奨回数を確認し、大成功したら止めてください。",
    ],
  },
} satisfies Record<SiteLocale, Guide>;

export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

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

export function renderKitGuide(locale: SiteLocale) {
  const copy = KIT_GUIDE[locale];
  const g = guides[locale];
  const title = escapeHtml(g.heading);
  const canonical = siteGuideUrl(locale);
  const alternateLinks = SITE_LOCALE_ORDER.map(
    (other) => `<link rel="alternate" hreflang="${other}" href="${siteGuideUrl(other)}" />`,
  );
  const back = `<a href="${SITE_LOCALES[locale].path}">${escapeHtml(copy.back)}</a>`;
  const questions = [g.confirm, [g.hold, copy.holds] as const, g.saturated];
  const structured = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: g.heading,
    url: canonical,
    inLanguage: locale,
    description: g.answer,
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
<meta name="description" content="${escapeHtml(g.answer)}" />
<meta name="robots" content="noindex,nofollow" />
<link rel="canonical" href="${canonical}" />
${alternateLinks.join("\n")}
<link rel="alternate" hreflang="x-default" href="${siteGuideUrl("ko")}" />
<meta property="og:type" content="article" />
<meta property="og:locale" content="${SITE_LOCALES[locale].ogLocale}" />
<meta property="og:title" content="${title}" />
<meta property="og:description" content="${escapeHtml(g.answer)}" />
<meta property="og:url" content="${canonical}" />
<meta property="og:image" content="${SITE_ORIGIN}${SITE_LOCALES[locale].ogImagePath}" />
<script type="application/ld+json">${JSON.stringify(structured).replaceAll("<", "\\u003c")}</script>
<link rel="icon" type="image/png" sizes="32x32" href="/preview/favicon-32.png" />
<script>${THEME_SCRIPT}</script>
<style>:root{--font:system-ui}
${PAGE_STYLE}
header,nav{display:flex;align-items:center;flex-wrap:wrap;gap:8px 18px}
header{justify-content:space-between;margin-bottom:1rem}
nav a{padding:8px 0}
[aria-current]{font-weight:700;color:var(--ink);text-decoration:none}
ol{padding-inline-start:1.5em}
li+li{margin-top:.5em}
li::marker{font-weight:700;color:var(--link)}
dl{display:grid;grid-template-columns:1fr 1fr;gap:.5em}
dl div{display:flex;flex-direction:column;justify-content:space-between;padding:.8em;background:var(--surface-strong);border-radius:8px}
dt{font-size:.9rem}
dd{font-variant-numeric:tabular-nums;font-size:1.6rem;font-weight:700;color:var(--link);margin:0}
footer{margin-top:2em;padding-top:1em;border-top:1px solid var(--line)}
:lang(ko){word-break:keep-all}
@media(max-width:345px){dl{grid-template-columns:1fr}}
</style>
</head>
<body>
<main>
<header>${back}${languages(locale, true)}</header>
<article>
<h1>${title}</h1>
<p>${escapeHtml(g.answer)}</p>
<ol>${g.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
<h2>${escapeHtml(g.example)}</h2>
<p>${escapeHtml(g.inputs)}</p>
<dl>
<div><dt>${escapeHtml(g.now)}</dt><dd>33.23%</dd></div>
<div><dt>${escapeHtml(g.later)}</dt><dd>35.86%</dd></div>
</dl>
<p>${escapeHtml(g.result)}</p>
${questions.map(([q, a]) => `<h2>${escapeHtml(q)}</h2><p>${escapeHtml(a)}</p>`).join("\n")}
<footer>${back}</footer>
</article>
</main>
</body>
</html>
`;
}
