import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SolverResult } from "./calculatorShared";
import { useOutcomeApplication } from "./outcomeApplication";

type Options = Parameters<typeof useOutcomeApplication>[0];
type Apply = ReturnType<typeof useOutcomeApplication>;

function Probe({ capture, options }: { capture: (apply: Apply) => void; options: Options }) {
  capture(useOutcomeApplication(options));
  return null;
}

function captureApply(latest: SolverResult) {
  const options = {
    applyKnownSuccessAttempt: vi.fn(),
    currentStockSnapshot: () => ({ blue: 0, purple: 0, yellow: 10 }),
    latestResultRef: { current: latest },
    queueStatsEvent: vi.fn(),
    recordStateFeedback: vi.fn(),
    renderOutcomeApplied: vi.fn(),
    setCollectionState: vi.fn(),
    setManualStockEditRequired: vi.fn(),
    setModal: vi.fn(),
    setPendingStatsEvent: vi.fn(),
    setStockCountForKit: vi.fn(),
    terminalSuccessContextRef: { current: null },
  };
  let apply: Apply | undefined;
  renderToString(createElement(Probe, { capture: (value) => { apply = value; }, options }));
  if (!apply) throw new Error("hook did not render");
  return { apply, options };
}

// Yellow kits always land a Super Success at R phase 0.
const input = { start: { grade: "R", level: 0, exp: 0 }, stock: { blue: 0, purple: 0, yellow: 10 } };

describe("guaranteed Super Success outcome", () => {
  it("rejects a reported failure on a non-certified 100% recommendation", () => {
    const { apply, options } = captureApply({
      possible: true,
      input,
      best: { firstAction: "yellow", firstProbability: 1, successProbability: 1 },
    } as unknown as SolverResult);
    expect(apply("fail")).toBeNull();
    expect(options.queueStatsEvent).not.toHaveBeenCalled();
    expect(options.setCollectionState).not.toHaveBeenCalled();
  });
});
