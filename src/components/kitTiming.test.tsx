import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { test, vi } from "vitest";
import { I18nProvider } from "../i18n/locale";
import type { DetailView, KitTiming, StockNotice } from "../ui-types";
import WaitingMetric from "./WaitingMetric";
import { PreviewDetailPanel } from "./DetailPanel";
import RecommendationContent from "./RecommendationContent";
import { withoutRecommendedWait } from "../hooks/serviceCertifiedPresentation";

vi.mock("../lib/rootCandidate", () => ({
  adaptiveShell: true, rootCandidate: false, assertRootCandidateOrigin() {},
}));

const at = "2026-12-31T20:00:00.000Z";
function view(kitTiming: KitTiming): Extract<DetailView, { type: "metrics" }> {
  const dated = kitTiming.kind === "recheck" || kitTiming.kind === "singleDay";
  return {
    type: "metrics", successProbability: "40%", greatSuccessProbability: null,
    candidates: [], monteCarloRuns: 0, solverLabel: "Certified Rust/WASM",
    ...(dated ? { recommendedWaitDays: 1, recommendedWaitAt: at } : {}),
    previewEvidence: { kitTiming, action: null, lastDay: 14, complete: true, withheld: false, source: "", reason: null },
  };
}
const show = (detail: DetailView, loading = false) => renderToStaticMarkup(
  <I18nProvider><WaitingMetric view={detail} loading={loading} /></I18nProvider>,
);

test("a different inventory basis offers a fresh calculation only on the active result", () => {
  const render = (stockNotice: StockNotice, active = true) => renderToStaticMarkup(
    <I18nProvider><PreviewDetailPanel
      view={{ type: "metrics", successProbability: "100%", greatSuccessProbability: null,
        candidates: [], monteCarloRuns: 0, solverLabel: "Certified Rust/WASM", stockNotice }}
      showSolverBackend={false} onRecalculate={active ? vi.fn() : undefined} /></I18nProvider>,
  );
  const basis = { status: "basis", certain: true } as const;
  const active = render(basis);
  assert.match(active, /강화를 시작할 때의 재고.*data-stock-recalculate.*남은 키트로 다시 계산/);
  assert.doesNotMatch(active, /data-stock-retry|예보 다시 확인/);
  assert.doesNotMatch(render(basis, false), /data-stock-recalculate|data-stock-retry/);
  const locked = { status: "locked", certain: true } as const;
  assert.match(render(locked), /data-stock-recalculate.*>다시 계산<\/button>/);
  assert.doesNotMatch(render(locked, false), /data-stock-recalculate|data-stock-retry/);
  const offline = render({ status: "unavailable", certain: true, retry: vi.fn() });
  assert.match(offline, /data-stock-retry.*예보 다시 확인/);
  assert.doesNotMatch(offline, /data-stock-recalculate|남은 키트로 다시 계산/);
});

test("only a confirmed supply time gets a clock, including the KST year boundary", () => {
  const verified = view({ kind: "recheck", arrival: at });
  const text = show(verified);
  assert.match(text, /수급 후 재계산/);
  assert.match(text, /1\/1 05:00 KST/);
  assert.match(text, /<time dateTime="2026-12-31T20:00:00.000Z"/i);
  const dayOnly = show(view({ kind: "singleDay" }));
  assert.match(dayOnly, /일괄 사용 기준/);
  assert.match(dayOnly, /1일째/);
  assert.doesNotMatch(dayOnly, /<time|KST/);
  for (const cleared of [show(verified, true), show(withoutRecommendedWait(verified))]) {
    assert.doesNotMatch(cleared, /<time|KST|수급 후 재계산/);
  }
});

test("an uncertain comparison does not suggest a date or a certified immediate batch", () => {
  const text = show(view({ kind: "uncertain", delta: { lower: -0.001, upper: 0.01 } }));
  assert.match(text, /판단 보류/);
  assert.doesNotMatch(text, /<time|KST|지금 사용 가능|해당 없음/);
  assert.match(show(view({ kind: "now" })), /지금 사용 가능/);
});

test("the optional day 7 comparison is separate from the decision and expires with the forecast", () => {
  const detail = view({ kind: "uncertain", comparison: {
    kind: "batch", at, solo: true, kit: "yellow", count: 1, immediate: 0.15,
    saved: 0.997675, started: 0.996547, gapUpper: 0.00113,
  } });
  const panel = (v: DetailView, waiting = true) => renderToStaticMarkup(
    <I18nProvider><PreviewDetailPanel view={v} showWaiting={waiting} showSolverBackend={false} /></I18nProvider>,
  );
  const text = panel(detail);
  assert.match(text, /판단 보류.*솔로레이드 7일차.*1\/1 05:00 KST/);
  assert.match(text, /상급자용 1회 먼저 사용.*99.65%.*99.77%.*15.00%.*0.12%p 미만/);
  assert.match(text, /3일차 보상.*4~7일차 보상/);
  for (const other of [panel(withoutRecommendedWait(detail)), panel(detail, false), panel(view({ kind: "now", certainStock: true }))]) {
    assert.doesNotMatch(other, /timing-comparison|99.65%|0.12%p/);
  }
});

test("only a certified recheck takes precedence over a conditional use", () => {
  const shown = (waitForSupply: boolean) => renderToStaticMarkup(
    <I18nProvider><RecommendationContent
      view={{ type: "recommendation", kit: "yellow", count: 1, conditionalAction: true,
        ...(waitForSupply ? { waitForSupply: true } : {}),
        successPreview: { movement: "reach", expDelta: 0, state: { grade: "R", level: 15, exp: 0 } },
        failPreview: { movement: "reach", expDelta: 0, state: { grade: "R", level: 11, exp: 0 } } }}
      onActionTransitionComplete={() => {}} onConvert={() => {}} onOutcome={() => {}}
      onPendingOutcomeChange={() => {}} outcomeDisabled={false} pendingOutcome={null} /></I18nProvider>,
  );
  const wait = shown(true), unclear = shown(false);
  assert.match(wait, /다음 수급까지 기다리세요.*지금 쓴다면.*상급자용 관리 키트.*1회/);
  assert.match(wait, /이미 사용했다면 결과를 선택하세요/);
  assert.match(unclear, /지금 쓴다면/);
  assert.doesNotMatch(unclear, /다음 수급까지 기다리세요/);
});
