import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { koMessages } from "../i18n/messages.ko";
import type { RecommendationProps } from "./RecommendationContent";

async function render(
  view: RecommendationProps["view"],
  pendingOutcome: RecommendationProps["pendingOutcome"] = null,
) {
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  const [{ default: RecommendationContent }, { I18nProvider }] = await Promise.all([
    import("./RecommendationContent"), import("../i18n/locale"),
  ]);
  return renderToString(createElement(I18nProvider, null, createElement(RecommendationContent, {
    view, onActionTransitionComplete() {}, onConvert() {}, onOutcome() {}, onPendingOutcomeChange() {},
    outcomeDisabled: false, pendingOutcome,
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

  it("omits the impossible failure choice for a guaranteed Super Success", async () => {
    const view = { type: "recommendation", kit: "yellow", count: 1, guaranteedSuccess: true,
      failPreview: preview, successPreview: preview } as const;
    const idle = await render(view);
    expect(idle).toContain(koMessages["common.superSuccessYes"]);
    expect(idle).not.toContain(koMessages["common.superSuccessNo"]);

    const armed = await render(view, "success");
    expect(armed).toContain(koMessages["common.superSuccessYesConfirm"]);
    expect(armed).toContain(koMessages["common.cancel"]);
    expect(armed).not.toContain(koMessages["common.superSuccessNo"]);

    const staleFail = await render(view, "fail");
    expect(staleFail).not.toContain(koMessages["common.superSuccessNoConfirm"]);
    expect(staleFail).toContain(koMessages["common.superSuccessYes"]);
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
