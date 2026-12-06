import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AppShell } from "../AppLayout";
import { I18nProvider } from "../i18n/locale";
import {
  isMobileOutcomePanelVisible,
  MobileActionBar,
  type MobileTab,
} from "./MobileChrome";
import type { ResultView } from "../ui-types";

const noop = () => {};
const preview = { state: { grade: "R" as const, level: 4, exp: 0 }, movement: "reach" as const, expDelta: 0 };

const recommendationView: ResultView = {
  type: "recommendation",
  kit: "blue",
  count: 1,
  failPreview: preview,
  successPreview: preview,
};

const emptyMessage = { key: "result.emptyLead" as const };
const emptyView: ResultView = { type: "empty", message: emptyMessage };
const idleLoading = { active: false, text: emptyMessage };

function renderShell(mobileTab: MobileTab, view: ResultView) {
  const outcomePanelVisible = isMobileOutcomePanelVisible({
    view,
    loading: idleLoading,
    isStale: false,
    needsStockEdit: false,
  });

  return renderToString(
    createElement(
      I18nProvider,
      null,
      createElement(AppShell, {
        banner: null,
        hasResult: view.type !== "empty",
        inputPanels: {
          state: {
            disabled: false,
            onExpChange: noop,
            onGradeChange: noop,
            onLevelChange: noop,
            state: {
              exp: 0,
              expDisabled: false,
              grade: "R",
              level: 0,
              requiredExp: 1000,
            },
          },
          stock: {
            calculateDisabled: false,
            correction: null,
            description: emptyMessage,
            disabled: false,
            isStale: false,
            loading: false,
            needsStockEdit: false,
            notice: emptyMessage,
            onCalculate: noop,
            onReset: noop,
            onStockChange: noop,
            stock: { blue: 10, purple: 0, yellow: 0 },
            stockStale: false,
          },
        },
        mobileActions: createElement(MobileActionBar, {
          calculateDisabled: false,
          correction: null,
          isStale: false,
          loading: idleLoading,
          needsStockEdit: false,
          onCalculate: noop,
          onConvert: noop,
          onOutcome: noop,
          onPendingOutcomeChange: noop,
          onReset: noop,
          pendingOutcome: null,
          view,
        }),
        mobileOutcomePanelVisible: outcomePanelVisible,
        mobileTab,
        modal: { open: false, maxAttempt: 1, attempt: 1 },
        onSubmitSuccessAttempt: noop,
        onTabChange: noop,
        onThemeModeChange: noop,
        onViewTabChange: noop,
        resetToast: null,
        result: null,
        stateFeedback: null,
        stats: { onRetry: noop, view: { type: "hidden" } },
        themeMode: "light",
        viewTab: mobileTab === "stats" ? "stats" : "calc",
      }),
    ),
  );
}

describe("MobileBottomBar outcome panel visibility across tabs", () => {
  it.each<MobileTab>(["input", "result", "stats"])(
    "renders the outcome selection panel on the %s tab when a recommendation is active",
    (tab) => {
      const html = renderShell(tab, recommendationView);
      expect(html).toContain('data-outcome-panel="visible"');
      expect(html).toContain("mode-outcome");
    },
  );

  it("omits non-outcome action bar on the stats tab while keeping it on input and result tabs", () => {
    const statsHtml = renderShell("stats", emptyView);
    expect(statsHtml).toContain('data-outcome-panel="hidden"');
    expect(statsHtml).not.toContain("mobile-action-bar");

    const inputHtml = renderShell("input", emptyView);
    expect(inputHtml).toContain('data-outcome-panel="hidden"');
    expect(inputHtml).toContain("mode-calculate");
  });
});
