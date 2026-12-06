import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../lib/rootCandidate", () => ({
  adaptiveShell: true,
  rootCandidate: false,
  PREVIEW_N_MAX_BATCH_LIMIT: 15,
  DEFAULT_BATCH_LIMIT: 10,
  admittedBatchLimit: () => 15,
  assertRootCandidateOrigin: () => {},
}));

import { DetailPanelRegion } from "../AppLayout";
import { I18nProvider } from "../i18n/locale";
import type { CalculatorAppModel } from "../hooks/calculatorAppModel";
import type { DetailView, ResultView } from "../ui-types";
import ResultPanel from "./ResultPanel";

const noop = () => {};
const asyncNoop = async () => false;
const previewOutcome = {
  state: { grade: "SR" as const, level: 5, exp: 0 },
  movement: "reach" as const,
  expDelta: 0,
};

const emptyResult: ResultView = { type: "empty", message: { key: "result.initial" } };
const emptyDetail: DetailView = { type: "empty", message: { key: "detail.initial" } };

const finalDetail: DetailView = {
  type: "metrics",
  successProbability: "88.20%",
  greatSuccessProbability: "14.5%",
  recommendedWaitDays: 2,
  recommendedWaitAt: "2026-12-08T20:00:00.000Z",
  waitingLabel: { key: "detail.wait.nextSupply" },
  candidates: [],
  monteCarloRuns: 0,
  solverLabel: "Rust/WASM · exact Current / bounded H14",
  previewEvidence: {
    action: { kit: "blue", count: 2, tied: [], probability: "88.20%", pieces: 20 },
    lastDay: 14,
    complete: true,
    withheld: false,
    source: "test-forecast",
    reason: null,
  },
};

const finalResult: ResultView = {
  type: "recommendation",
  kit: "blue",
  count: 2,
  batchAction: true,
  conditionalAction: true,
  failPreview: previewOutcome,
  successPreview: previewOutcome,
};

function makeCalculator(overrides: {
  resultView?: ResultView;
  detailView?: DetailView;
  inputLocked?: boolean;
  loadingActive?: boolean;
  isStale?: boolean;
  history?: { problem?: { key: "result.solverError" } } | null;
}): CalculatorAppModel {
  return {
    statePanel: { grade: "SR", level: 4, exp: 0, requiredExp: 3000, expDisabled: false },
    stockPanel: {
      stock: { blue: 40, purple: 20, yellow: 10 },
      needsStockEdit: false,
      isStale: overrides.isStale ?? false,
      ...(overrides.history !== undefined ? { history: overrides.history } : {}),
      staleSource: null,
      stockStale: false,
      correction: null,
      notice: { key: "stock.notice" },
    },
    solvePanel: { description: { key: "result.initial" }, calculateDisabled: false },
    resultView: overrides.resultView ?? emptyResult,
    detailView: overrides.detailView ?? emptyDetail,
    validationView: {
      buttonLabel: { key: "validation.idleButton" },
      disabled: true,
      stageReach: null,
      status: "idle",
      message: { key: "validation.idle" },
    },
    statsView: { type: "hidden" },
    loading: {
      active: overrides.loadingActive ?? false,
      text: { key: "result.loadingDefault" },
    },
    inputLocked: overrides.inputLocked ?? false,
    modal: { open: false, maxAttempt: 1, attempt: 1 },
    themeMode: "system",
    stateFeedback: null,
    actions: {
      setThemeMode: noop,
      setGrade: noop,
      setLevel: noop,
      setExp: noop,
      setStock: noop,
      restoreInputSnapshot: noop,
      calculate: asyncNoop,
      reset: noop,
      applyOutcome: async () => null,
      clearActionTransition: noop,
      applyConvert: async () => null,
      runMonteCarloValidation: async () => {},
      retryStats: noop,
      submitSuccessAttempt: noop,
    },
  };
}

function renderPanels(calculator: CalculatorAppModel) {
  return renderToString(
    createElement(
      I18nProvider,
      null,
      createElement(
        "div",
        null,
        createElement(ResultPanel, {
          calculating: calculator.inputLocked,
          feedback: calculator.stateFeedback,
          isStale: calculator.stockPanel.isStale && !calculator.stockPanel.history,
          loading: calculator.loading,
          needsStockEdit: calculator.stockPanel.needsStockEdit,
          onActionTransitionComplete: noop,
          onConvert: noop,
          onOutcome: noop,
          onPendingOutcomeChange: noop,
          onRetryCalculation: noop,
          outcomeDisabled: calculator.loading.active,
          pendingOutcome: null,
          staleSource: calculator.stockPanel.staleSource,
          state: calculator.statePanel,
          stockEditNotice: calculator.stockPanel.notice,
          view: calculator.resultView,
        }),
        createElement(DetailPanelRegion, {
          calculator,
          showSolverBackend: true,
        }),
      ),
    ),
  );
}

describe("staging unified Result and Detail loading", () => {
  it("hides Detail panel before the first calculation", () => {
    const html = renderPanels(makeCalculator({}));
    expect(html).toContain("아직 계산 결과가 없습니다.");
    expect(html).not.toContain('id="detailBox"');
    expect(html).not.toContain("계산 중...");
  });

  it("mounts Result and Detail immediately at 0ms with dimmed panel overlays instead of per-box spinners", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: true,
        loadingActive: false,
        resultView: { type: "loading" },
        detailView: { type: "loading" },
      }),
    );
    expect(html).toContain('data-testid="unified-result-loading-overlay"');
    expect(html).toContain('data-testid="unified-action-placeholder"');
    expect(html).toContain("추천 행동");
    expect(html).toContain('id="detailBox"');
    expect(html).toContain('data-testid="unified-detail-loading-overlay"');
    expect(html).toContain("SR 15 도달 확률");
    expect(html).toContain("구간 대성공 확률");
    expect(html).toContain("권장 대기");
    expect(html.match(/계산 중\.\.\./g)).toHaveLength(2);
    expect(html.match(/\srole="status"/g)).toHaveLength(1);
    expect(html).not.toContain("보유 키트 상태를 MDP로 평가하고 있습니다.");
    expect(html).not.toContain("비교 중");
  });

  it("keeps dimmed panel overlays through mid-solve D0 checkpoints without splitting panels", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: true,
        loadingActive: true,
        resultView: { type: "loading", previousAction: { kit: "blue", count: 2 } },
        detailView: {
          type: "metrics",
          successProbability: "88.20%",
          greatSuccessProbability: null,
          waitingLabel: { key: "detail.wait.running" },
          candidates: [],
          monteCarloRuns: 0,
          solverLabel: "Rust/WASM",
        },
      }),
    );
    expect(html).toContain('data-testid="unified-result-loading-overlay"');
    expect(html).toContain('data-testid="unified-detail-loading-overlay"');
    expect(html.match(/계산 중\.\.\./g)).toHaveLength(2);
    expect(html).not.toContain("read-only-current");
    expect(html).not.toContain("preview-follow-up-status");
  });

  it("immediately shows dimmed panel overlays when recalculating over a retained previous result", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: true,
        loadingActive: false,
        resultView: finalResult,
        detailView: finalDetail,
        isStale: true,
        history: {},
      }),
    );
    expect(html).toContain('data-testid="unified-result-loading-overlay"');
    expect(html).toContain('data-testid="unified-detail-loading-overlay"');
    expect(html.match(/계산 중\.\.\./g)).toHaveLength(2);
    expect(html).not.toContain("88.20%");
    expect(html).not.toContain("14.5%");
    expect(html).not.toContain("2일 권장");
  });

  it("shows dimmed overlay with status when RecommendationContent suspends after solve unlocks", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: false,
        loadingActive: false,
        resultView: finalResult,
        detailView: finalDetail,
      }),
    );
    const resultHtml = html.slice(0, html.indexOf('id="detailBox"'));
    expect(resultHtml).toContain('data-testid="unified-recommendation-fallback-overlay"');
    expect(resultHtml).toContain("추천 행동");
    expect(resultHtml).toContain("계산 중...");
    expect(resultHtml.match(/\srole="status"/g)).toHaveLength(1);
  });

  it("syncs Result and Detail dimmed overlays when only loading.active is set", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: false,
        loadingActive: true,
        resultView: finalResult,
        detailView: finalDetail,
      }),
    );
    expect(html).toContain('data-testid="unified-result-loading-overlay"');
    expect(html).toContain('data-testid="unified-detail-loading-overlay"');
    expect(html.match(/계산 중\.\.\./g)).toHaveLength(2);
    expect(html.match(/\srole="status"/g)).toHaveLength(1);
  });

  it("reveals all 3 Detail metrics together once calculation completes", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: false,
        loadingActive: false,
        resultView: finalResult,
        detailView: finalDetail,
      }),
    );
    const detailHtml = html.slice(html.indexOf('id="detailBox"'));
    expect(detailHtml).toContain("88.20%");
    expect(detailHtml).toContain("14.5%");
    expect(detailHtml).toContain("2일 권장");
    expect(detailHtml).not.toContain("계산 중...");
  });

  it("hides preview-current-candidate and preview-verification sections on production root site", async () => {
    vi.stubGlobal("__PRODUCTION_ROOT_SITE__", true);
    vi.resetModules();
    try {
      const { DetailPanelRegion: ProductionDetailPanelRegion } = await import("../AppLayout");
      const { I18nProvider: FreshI18nProvider } = await import("../i18n/locale");
      const html = renderToString(
        createElement(
          FreshI18nProvider,
          null,
          createElement(ProductionDetailPanelRegion, {
            calculator: makeCalculator({
              inputLocked: false,
              loadingActive: false,
              resultView: finalResult,
              detailView: finalDetail,
            }),
            showSolverBackend: false,
          }),
        ),
      );
      expect(html).toContain("88.20%");
      expect(html).toContain("14.5%");
      expect(html).toContain("2일 권장");
      expect(html).not.toContain('data-testid="preview-current-candidate"');
      expect(html).not.toContain('data-testid="preview-verification"');
      expect(html).not.toContain("현재 재고 기준 최적 행동");
      expect(html).not.toContain("조건부 모델 검증");
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("hides Detail panel and shows manual retry on follow-up calculation failure", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: false,
        loadingActive: false,
        resultView: {
          type: "error",
          reason: "follow_up_outcome_failure",
          message: { key: "result.followUpOutcomeError" },
        },
        detailView: emptyDetail,
      }),
    );
    expect(html).toContain("다시 계산");
    expect(html).not.toContain('id="detailBox"');
    expect(html).not.toContain("계산 중...");
  });

  it("preserves retained Detail receipt if recalculation fails after unlocking", () => {
    const html = renderPanels(
      makeCalculator({
        inputLocked: false,
        loadingActive: false,
        resultView: finalResult,
        detailView: finalDetail,
        isStale: true,
        history: { problem: { key: "result.solverError" } },
      }),
    );
    const detailHtml = html.slice(html.indexOf('id="detailBox"'));
    expect(detailHtml).toContain("88.20%");
    expect(detailHtml).toContain("14.5%");
    expect(detailHtml).not.toContain("계산 중...");
  });
});
