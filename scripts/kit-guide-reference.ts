import {
  GREAT_SUCCESS,
  type Grade,
  KIT_EXP,
  KIT_ORDER,
  type Kit,
  REQUIRED_EXP,
} from "../shared/game.ts";
import { SITE_LOCALES, SITE_SOURCE_REPOSITORY, type SiteLocale } from "../shared/siteLocales.ts";
import { escapeHtml } from "./site-sharing.ts";

// Only the page generator imports this file. Never invoke the solver or read a forecast here.
function rate(grade: Grade, phase: number, kit: Kit) {
  const value = GREAT_SUCCESS[grade][kit][phase];
  if (value == null || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`Invalid guide rate at ${grade} ${phase} / ${kit}`);
  }
  return value;
}

const exp = (value: number) => value.toLocaleString("en-US");
const perPhase = `R ${exp(REQUIRED_EXP.R)} / SR ${exp(REQUIRED_EXP.SR)}`;
// At SR 10 with 0 EXP the four normal outcomes cannot reach SR 11.
// Every attempt until the first Super Success therefore uses the same row.
const eliteRate = `${rate("SR", 10, "yellow")}%`;
function completionChance(kits: Kit[]) {
  const miss = kits.reduce((p, kit) => p * (1 - rate("SR", 10, kit) / 100), 1);
  return `${Number(((1 - miss) * 100).toFixed(2))}%`;
}
const phaseNine = exp(REQUIRED_EXP.SR - KIT_EXP.blue);
const ordinary = exp(2 * KIT_EXP.yellow + KIT_EXP.purple + KIT_EXP.blue);

// Dated examples, verified against the released calculator on 2026-12-26.
// These are observations, not a general rule for deciding the first kit.
const examples = [
  { stock: [100, 100, 100], first: "blue" },
  { stock: [10, 280, 10], first: "purple" },
  { stock: [10, 10, 280], first: "yellow" },
] as const;

const reference = {
  ko: {
    nav: "사용법 바로가기",
    jumps: ["재고별 추천", "확률 비교", "대성공 확률표"],
    colors: { blue: "파랑", purple: "보라", yellow: "노랑" },
    firstTitle: "같은 단계인데 왜 추천 키트가 다른가요?",
    firstIntro: `SR 9단계에서 경험치가 ${phaseNine}이면 SR 10까지 남은 경험치는 ${KIT_EXP.blue}입니다. 어느 색이든 한 번이면 충분하지만, 이후에 쓸 키트가 얼마나 남는지에 따라 첫 추천이 달라집니다.`,
    inventory: "총 300개 보유 시 색상별 개수와 첫 추천",
    first: "먼저 1회",
    stockNote:
      "표의 세 경우 모두 SR 15 도달 확률은 100%로 표시됐습니다. 총 210개(파랑 10개, 보라 190개, 노랑 10개)라면 도달 확률은 95.27%이고, 보라가 가장 많아도 파랑을 먼저 추천합니다.",
    selection:
      "계산기는 현재 재고로 SR 15에 도달할 확률을 우선합니다. 확률이 같으면 남은 재고와 다시 얻기 쉬운 정도, 예상 사용 횟수와 특정 색이 떨어질 위험을 고려합니다.",
    oddsTitle: "대성공 확률과 SR 15 도달 확률은 어떻게 다른가요?",
    oddsIntro: "SR 10단계, 경험치 0에서 파랑 10개, 보라 10개, 노랑 20개를 갖고 있다고 가정합니다.",
    chances: ["노랑 1회 대성공", "노랑 최대 2회 중 대성공", "현재 재고로 SR 15 도달"],
    oddsNote: `계산기에는 27.75%가 27.8%로 반올림되어 표시됩니다. 네 번 모두 일반 강화라면 경험치는 ${ordinary}에 그쳐 SR 10에 머뭅니다. 네 번 중 한 번이라도 대성공하면 SR 15에 도달합니다.`,
    wait: "지금 쓰면 손해인가요?",
    waitNote:
      "노랑을 지금 최대 두 번 쓰거나 모두 아껴 둔 뒤, 12월 27일 오전 5시(한국 시간)에 남은 키트와 보상을 함께 씁니다. 두 경우 모두 SR 15 도달 확률은 32.87%로 표시됐습니다. 예상 차이는 0.01%p 미만이었고 안내는 ‘판단 보류’였습니다. 보상으로 높아진 확률을 기다린 이득으로 볼 수는 없습니다.",
    rates: "단계별 대성공 확률",
    rule: `한 번에 같은 색 관리 키트 10개를 씁니다. SR 10단계에서 상급자용 키트 1회의 대성공 확률은 ${eliteRate}입니다. 아래 경험치는 대성공이 나오지 않았을 때 얻는 양입니다.`,
    level: `한 단계에 필요한 경험치는 ${perPhase}입니다. 대성공하면 현재 구간의 마지막 단계(5·10·15)로 바로 올라갑니다. 이 세 단계에 도달하면 초과 경험치는 남지 않습니다. 계산기는 R 15에서 SR로 교체하면 SR 5, 경험치 0부터 이어서 계산합니다.`,
    rateLabel: "소장품 · 1회 대성공 확률",
    phase: "단계",
    note: "구간이 바뀌면 확률이 낮아질 수 있습니다. 표는 이 계산기에 적용된 수치입니다.",
    basis: "확률과 경험치 원본 보기",
    back: "내 재고로 계산하기",
    top: "맨 위로",
  },
  en: {
    nav: "Guide sections",
    jumps: ["Kit order", "Comparing chances", "Rate tables"],
    colors: { blue: "Blue", purple: "Purple", yellow: "Yellow" },
    firstTitle: "Why does the first kit change at the same phase?",
    firstIntro: `At SR Phase 9 with ${phaseNine} EXP, you need just ${KIT_EXP.blue} EXP to reach Phase 10. Any color will get you there in one use. The best first kit depends on what you’ll have left for later phases.`,
    inventory: "Kits by color and first choice with 300 kits in total",
    first: "Use first",
    stockNote:
      "All three rows showed a 100% chance of reaching SR Phase 15. With 210 kits (10 blue, 190 purple and 10 yellow), the chance was 95.27%. The first choice was blue even though purple was the most plentiful.",
    selection:
      "The calculator prioritizes reaching SR Phase 15 with your current kits. To break ties, it considers the remaining stock, how easily you can replenish it, expected usage and the risk of running out of a color.",
    oddsTitle: "How does Super Success differ from reaching SR Phase 15?",
    oddsIntro: "Start at SR Phase 10 with 0 EXP, 10 blue kits, 10 purple kits and 20 yellow kits.",
    chances: [
      "Super Success in one yellow use",
      "Super Success in up to two yellow uses",
      "Reach SR Phase 15 with this inventory",
    ],
    oddsNote: `The calculator rounds 27.75% to 27.8%. Without a Super Success, all four uses give only ${ordinary} EXP, leaving you at Phase 10. A single Super Success on any of the four takes you to Phase 15.`,
    wait: "Does waiting help?",
    waitNote:
      "Compare using yellow up to twice now with saving all kits. In both cases, spend the remaining kits and rewards together at 05:00 KST on December 27. Both showed 32.87%, with a gap under 0.01 percentage points. The result was “Uncertain”. Getting more kits can help even when waiting offers little extra benefit.",
    rates: "Super Success rates by phase",
    rule: `Each use costs 10 Maintenance Kits of one color. At SR Phase 10, one Elite Kit use has a ${eliteRate} Super Success rate. The EXP below applies to a normal result.`,
    level: `EXP per phase is ${perPhase}. A Super Success jumps to the next milestone at Phase 5, 10 or 15. Excess EXP is lost at these milestones. When replacing R Phase 15 with SR, the calculator continues at SR Phase 5 with 0 EXP.`,
    rateLabel: "Collection Item · Super Success per use",
    phase: "Phase",
    note: "Rates can drop at the start of a new phase group. These tables use the calculator’s values.",
    basis: "View the rates and EXP in the source code",
    back: "Calculate with my kits",
    top: "Back to top",
  },
  ja: {
    nav: "ガイドの目次",
    jumps: ["所持数と順番", "確率の比較", "大成功確率表"],
    colors: { blue: "青", purple: "紫", yellow: "黄" },
    firstTitle: "同じ段階でもおすすめのキットが変わるのはなぜ？",
    firstIntro: `SR9段階で経験値が${phaseNine}なら、あと${KIT_EXP.blue}でSR10段階に上がります。どの色でも1回で届きますが、その後に使えるキットの数によって最初のおすすめが変わります。`,
    inventory: "合計300個のときの色別所持数と最初の1回",
    first: "最初の1回",
    stockNote:
      "表の3例はいずれもSR15段階への到達率が表示上100%でした。合計210個（青10個・紫190個・黄10個）なら到達率は95.27%で、紫が一番多くても最初のおすすめは青です。",
    selection:
      "計算機は手持ちのキットでSR15段階に到達する確率を優先します。確率が同じなら、残りの所持数や補充のしやすさ、予想使用回数、特定の色を使い切るリスクを考慮します。",
    oddsTitle: "大成功確率とSR15段階への到達率はどう違う？",
    oddsIntro: "SR10段階、経験値0で、青10個・紫10個・黄20個を持っている場合を考えます。",
    chances: [
      "黄を1回使ったときの大成功確率",
      "黄を最大2回使う間の大成功確率",
      "手持ちでSR15段階に到達する確率",
    ],
    oddsNote: `計算機では27.75%を四捨五入して27.8%と表示します。4回とも大成功しなければ経験値は${ordinary}で、SR10段階のままです。4回のうち一度でも大成功すればSR15段階に到達します。`,
    wait: "今使うと損をする？",
    waitNote:
      "今すぐ黄を最大2回使う場合とすべて残す場合を比べます。どちらも12月27日午前5時（日本時間）に残りのキットと報酬をまとめて使う想定です。表示上の到達率はともに32.87%で、差は0.01ポイント未満、結果は「判定保留」でした。報酬による上昇分がそのまま待つメリットになるわけではありません。",
    rates: "段階別の大成功確率",
    rule: `1回につき同じ色のお手入れキットを10個使います。SR10段階で上級者用キットを1回使ったときの大成功確率は${eliteRate}です。以下の経験値は大成功しなかった場合の獲得量です。`,
    level: `1段階に必要な経験値は${perPhase}です。大成功すると次の区切り（5・10・15段階）まで上がります。区切りに達すると余った経験値は持ち越されません。計算機ではR15段階からSRに交換した場合、SR5段階の経験値0から計算を続けます。`,
    rateLabel: "コレクション・1回あたりの大成功確率",
    phase: "段階",
    note: "区切りの段階で大成功確率が下がることがあります。表はこの計算機で使っている数値です。",
    basis: "確率と経験値の参照元を見る",
    back: "手持ちで計算する",
    top: "ページ上部へ",
  },
} as const;

function marker(kit: Kit) {
  return `<i class="kit-dot ${kit}" aria-hidden="true"></i>`;
}

function headers(locale: SiteLocale) {
  const { colors } = reference[locale];
  return KIT_ORDER.map((kit) => `<th scope="col">${marker(kit)}${colors[kit]}</th>`).join("");
}

function rateTable(locale: SiteLocale, grade: Grade) {
  const copy = reference[locale];
  const rows = Array.from({ length: 15 }, (_, phase) => {
    const cells = KIT_ORDER.map((kit) => `<td>${rate(grade, phase, kit)}%</td>`);
    return `<tr><th scope="row">${grade} ${phase}</th>${cells.join("")}</tr>`;
  });
  return `<table class="guide-table" id="rates-${grade.toLowerCase()}">
  <caption>${grade} ${copy.rateLabel}</caption>
  <thead><tr><th scope="col">${copy.phase}</th>${headers(locale)}</tr></thead>
  <tbody>${rows.join("")}</tbody>
</table>`;
}

export function referenceLinks(locale: SiteLocale) {
  const { nav, jumps } = reference[locale];
  const links = ["inventory", "timing", "rates"].map((id, i) => `<a href="#${id}">${jumps[i]}</a>`);
  return `<nav class="guide-jumps" aria-label="${nav}">${links.join("")}</nav>`;
}

export function guideReference(locale: SiteLocale, date: string, names: Record<Kit, string>) {
  const c = reference[locale];
  const when = `<time datetime="2026-12-26">${escapeHtml(date)}</time>`;
  const stocks = examples.map(
    ({ stock, first }) => `<tr>
    ${stock.map((count) => `<td>${count}</td>`).join("")}
    <td><strong>${marker(first)}${c.colors[first]}</strong></td>
  </tr>`,
  );
  const chances = [
    eliteRate,
    completionChance(["yellow", "yellow"]),
    completionChance(["yellow", "yellow", "purple", "blue"]),
  ];
  const odds = c.chances.map((label, i) => `<dt>${label}</dt><dd>${chances[i]}</dd>`);
  const expList = KIT_ORDER.map(
    (kit) =>
      `<div><dt>${marker(kit)}${escapeHtml(names[kit])} (${c.colors[kit]})</dt><dd>+${exp(KIT_EXP[kit])} EXP</dd></div>`,
  );
  return `<div class="guide-pair">
  <section class="guide-panel guide-reference" id="inventory">
    <div class="guide-heading"><h2>${c.firstTitle}</h2>${when}</div>
    <div class="guide-body">
      <p>${c.firstIntro}</p>
      <table class="guide-table">
        <caption>${c.inventory}</caption>
        <thead><tr>${headers(locale)}<th scope="col">${c.first}</th></tr></thead>
        <tbody>${stocks.join("")}</tbody>
      </table>
      <p>${c.stockNote}</p>
      <p>${c.selection}</p>
    </div>
  </section>
  <section class="guide-panel guide-reference" id="timing">
    <div class="guide-heading"><h2>${c.oddsTitle}</h2>${when}</div>
    <div class="guide-body">
      <p>${c.oddsIntro}</p>
      <dl class="guide-odds">${odds.join("")}</dl>
      <p>${c.oddsNote}</p>
      <h3>${c.wait}</h3>
      <p>${c.waitNote}</p>
    </div>
  </section>
</div>
<section class="guide-panel guide-reference" id="rates">
  <div class="guide-heading"><h2>${c.rates}</h2><div class="rate-links"><a href="#rates-r">R</a><a href="#rates-sr">SR</a></div></div>
  <div class="guide-body">
    <p>${c.rule}</p>
    <dl class="guide-exp">${expList.join("")}</dl>
    <p>${c.level}</p>
    <div class="guide-pair">${rateTable(locale, "R")}${rateTable(locale, "SR")}</div>
    <p class="guide-basis">${c.note} <a href="${SITE_SOURCE_REPOSITORY}/blob/main/shared/game.ts">${c.basis}</a></p>
  </div>
</section>
<div class="guide-actions"><a href="#guide">↑ ${c.top}</a><a href="${SITE_LOCALES[locale].path}">${c.back}</a></div>`;
}
