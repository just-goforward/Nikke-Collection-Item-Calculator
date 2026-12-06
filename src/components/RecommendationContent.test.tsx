import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { koMessages } from "../i18n/messages.ko";
import type { RecommendationProps } from "./RecommendationContent";

async function render(view: RecommendationProps["view"]) {
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  const [{ default: RecommendationContent }, { I18nProvider }] = await Promise.all([
    import("./RecommendationContent"), import("../i18n/locale"),
  ]);
  return renderToString(createElement(I18nProvider, null, createElement(RecommendationContent, {
    view, onActionTransitionComplete() {}, onConvert() {}, onOutcome() {}, onPendingOutcomeChange() {},
    outcomeDisabled: false, pendingOutcome: null,
  })));
}

afterEach(() => vi.unstubAllEnvs());

const preview = { state: { grade: "R", level: 4, exp: 0 }, movement: "reach", expDelta: 0 } as const;

describe("RecommendationContent", () => {
  it("renders a checkpoint action without O/X controls", async () => {
    const html = await render({ type: "loading", previousAction: { kit: "blue", count: 2 } });
    expect(html).toContain('data-outcome-locked="true"');
    expect(html).not.toContain("<button");
  });

  it("labels a partial receipt action as current-stock only, apart from the waiting verdict", async () => {
    const html = await render({ type: "recommendation", kit: "blue", count: 1, stockOnlyAction: true,
      conditionalAction: true, failPreview: preview, successPreview: preview });
    expect(html).toContain(koMessages["result.stockOnlyAction"]);
    expect(html).toContain("<button");
  });

  it("leaves a hidden outcome panel's layout untouched on re-render", async () => {
    vi.stubEnv("BASE_URL", "/preview/");
    const { createOutcomeLayoutUpdater } = await import("./RecommendationContent");
    const panel = {
      getBoundingClientRect: () => ({ width: 0 }),
      querySelector: vi.fn(),
      setAttribute: vi.fn(),
    };
    createOutcomeLayoutUpdater(panel as unknown as HTMLElement)(true);
    expect(panel.setAttribute).not.toHaveBeenCalled();
    expect(panel.querySelector).not.toHaveBeenCalled();
  });
});
