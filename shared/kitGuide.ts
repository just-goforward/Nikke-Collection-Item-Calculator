import type { SiteLocale } from "./siteLocales.ts";

export const LANGUAGE_NAMES = { ko: "한국어", en: "English", ja: "日本語" } as const;

// Only the link copy is needed in the interactive calculator.
export const KIT_GUIDE_LINK = {
  ko: { label: "키트 사용법", newTab: "새 탭에서 열기" },
  en: { label: "Kit guide", newTab: "Opens in a new tab" },
  ja: { label: "キットの使い方", newTab: "新しいタブで開く" },
} satisfies Record<SiteLocale, { label: string; newTab: string }>;

type GuidePage = {
  holds: string;
  language: string;
  back: string;
  noScript: string;
};

export const KIT_GUIDE = {
  ko: {
    holds:
      "‘판단 보류’는 비교해도 어느 쪽이 더 유리한지 가리기 어렵다는 뜻입니다. ‘비교 보류’는 예보와 비교하지 못한 상태입니다. 재고 기준 결과를 확인하고 예보를 다시 읽어 보세요.",
    language: "언어 선택",
    back: "계산기로 돌아가기",
    noScript: "보유 키트로 SR 15에 도달할 확률을 계산하려면 자바스크립트를 켜 주세요.",
  },
  en: {
    holds:
      "“Uncertain” means the comparison has no clear winner. “On hold” means the forecast could not be compared. You can still check the inventory result and retry the forecast.",
    language: "Language",
    back: "Back to the calculator",
    noScript: "Enable JavaScript to calculate SR 15 odds.",
  },
  ja: {
    holds:
      "「判定保留」は比較してもどちらが有利か判断しにくい場合です。「比較保留」は予報と比較できなかった場合です。所持分の結果を確認してから予報の取得を再試行してください。",
    language: "言語を選択",
    back: "計算機に戻る",
    noScript: "手持ちでSR15段階に到達する確率を計算するには、JavaScriptを有効にしてください。",
  },
} satisfies Record<SiteLocale, GuidePage>;
