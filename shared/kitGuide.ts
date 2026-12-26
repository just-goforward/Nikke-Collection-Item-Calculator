import type { SiteLocale } from "./siteLocales.ts";

export const LANGUAGE_NAMES = { ko: "한국어", en: "English", ja: "日本語" } as const;

type GuideIntro = {
  summary: string;
  intro: string;
  timing: string;
  holds: string;
  language: string;
  link: string;
  newTab: string;
  back: string;
  noScript: string;
};

// The first document and the interactive calculator show the same guidance.
export const KIT_GUIDE = {
  ko: {
    summary: "관리 키트 사용법과 수급 전후 확률",
    intro:
      "니케 소장품의 등급, 단계, 경험치와 보유한 관리 키트 수를 입력하면 먼저 쓸 키트와 횟수, SR 15 도달 확률을 확인할 수 있습니다.",
    timing:
      "지금 받을 수 있는 보상을 먼저 받으세요. ‘수급 후 재계산’이 나오면 표시된 시각까지 받은 보상을 더해 실제 재고로 다시 계산하세요.",
    holds:
      "‘판단 보류’는 비교해도 어느 쪽이 더 유리한지 가리기 어렵다는 뜻입니다. ‘비교 보류’는 예보와 비교하지 못한 상태입니다. 재고 기준 결과를 확인하고 예보를 다시 읽어 보세요.",
    language: "언어 선택",
    newTab: "새 탭에서 열기",
    link: "예제로 보는 키트 사용 순서와 대성공 입력",
    back: "계산기로 돌아가기",
    noScript: "계산하려면 자바스크립트를 켜 주세요.",
  },
  en: {
    summary: "How to use Maintenance Kits and compare rewards",
    intro:
      "Enter your NIKKE Collection Item rarity, phase, EXP and Maintenance Kit counts to see which kit to use first, how many to use and your chance of reaching SR Phase 15.",
    timing:
      "Claim available rewards first. If you see “Recheck after supply”, collect the rewards available by the time shown and recalculate with your actual inventory.",
    holds:
      "“Uncertain” means the comparison has no clear winner. “On hold” means the forecast could not be compared. You can still check the inventory result and retry the forecast.",
    language: "Language",
    newTab: "Opens in a new tab",
    link: "See an example of kit order and Super Success",
    back: "Back to the calculator",
    noScript: "Enable JavaScript to run the calculator.",
  },
  ja: {
    summary: "お手入れキットの使い方と補給前後の確率",
    intro:
      "NIKKEのコレクションのレア度、段階、経験値、お手入れキットの所持数を入力すると、最初に使うキットと回数、SR15段階への到達率がわかります。",
    timing:
      "今受け取れる報酬を先に受け取ってください。「補給後に再計算」と表示されたら、表示時刻までの報酬を受け取り、実際の所持数で計算し直してください。",
    holds:
      "「判定保留」は比較してもどちらが有利か判断しにくい場合です。「比較保留」は予報と比較できなかった場合です。所持分の結果を確認してから予報の取得を再試行してください。",
    language: "言語を選択",
    newTab: "新しいタブで開く",
    link: "キットの使用順と大成功の入力例を見る",
    back: "計算機に戻る",
    noScript: "計算するにはJavaScriptを有効にしてください。",
  },
} satisfies Record<SiteLocale, GuideIntro>;
