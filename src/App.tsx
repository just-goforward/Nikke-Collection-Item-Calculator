import { adaptiveShell } from "./lib/rootCandidate";
import { useEffect, useState } from "react";
import { type AppHandlers, AppLayout, preloadDetailPanel } from "./AppLayout";
import type { MobileTab } from "./components/MobileChrome";
import { prepareRecommendation } from "./components/ResultPanel";
import type { CalculatorAppModel } from "./hooks/calculatorAppModel";
import { useAppShellNavigation } from "./hooks/useAppShellNavigation";
import { useCalculatorApp } from "./hooks/useCalculatorApp";
import { productionBStats, statsRuntimeMode } from "./lib/statsRuntime";
import { useStats } from "./hooks/useStats";
import { useBOutcomePort } from "./analytics/useBOutcomePort";
import type { Grade, Stock } from "./types";
import { useDecisionPort } from "./analytics/useDecisionPort";
import { DecisionPresentation } from "./analytics/DecisionPresentation";
import { useMobileLayout } from "./hooks/useMobileLayout";

type InputSnapshot = { grade: Grade; level: number; exp: number; stock: Stock };
type AppHandlerOptions = {
  calculator: CalculatorAppModel;
  openResultOnCalculate: boolean;
  resetWithUndo: () => void;
  setMobileViewTab: (next: MobileTab, focus?: boolean) => void;
  setPendingOutcome: (outcome: "success" | "fail" | null) => void;
};
function makeAppHandlers({
  calculator, openResultOnCalculate, resetWithUndo, setMobileViewTab, setPendingOutcome,
}: AppHandlerOptions): AppHandlers {
  const { actions } = calculator;
  const handlers: AppHandlers = {
    onCalculate: async () => {
      preloadDetailPanel();
      if (adaptiveShell) prepareRecommendation();
      setPendingOutcome(null);
      const started = await actions.calculate();
      if (!started || openResultOnCalculate) return;
      setMobileViewTab("result", true);
    },
    onReset: () => { if (!calculator.inputLocked) resetWithUndo(); },
    onConvert: async () => {
      preloadDetailPanel();
      setPendingOutcome(null);
      const applied = await actions.applyConvert();
      if (!applied) return;
      if (applied?.needsStockEdit) { setMobileViewTab("input", true); return; }
      setMobileViewTab("result", true);
    },
    onOutcome: async (outcome) => {
      preloadDetailPanel();
      const applied = await actions.applyOutcome(outcome);
      if (!applied) return;
      setPendingOutcome(null);
      setMobileViewTab(applied?.needsStockEdit ? "input" : "result", true);
    },
  };
  return handlers;
}
export default function App({ decision }: { decision?: Parameters<typeof useDecisionPort>[0] } = {}) {
  const [pendingOutcome, setPendingOutcome] = useState<"success" | "fail" | null>(null);
  const shell = useAppShellNavigation<InputSnapshot>();
  const { mobileTab, setMobileViewTab, viewTab } = shell;
  const stats = useStats(shell.statsVisible);
  const detail = useBOutcomePort(stats);
  const binding = useDecisionPort(productionBStats ? detail.port : decision);
  const isMobile = useMobileLayout();
  const openResultOnCalculate = adaptiveShell && isMobile;
  const model = useCalculatorApp(
    stats,
    binding.lifecycle,
    openResultOnCalculate ? () => setMobileViewTab("result", true) : undefined,
  );
  const calculator = model;
  const { actions } = calculator;
  // Both confirmation and dismissal clear pendingOutcome. Wait for the
  // resulting UI state so a success attempt picker keeps the same batch.
  const choosing = !!pendingOutcome || calculator.modal.open || calculator.inputLocked;
  useEffect(() => {
    if (!choosing) calculator.releaseStockChoice();
  }, [choosing, calculator.releaseStockChoice]);
  const statsMode = statsRuntimeMode();
  const eligible = (isMobile ? mobileTab === "result" : viewTab !== "stats") &&
    !calculator.stockPanel.isStale && !calculator.stockPanel.needsStockEdit &&
    !calculator.inputLocked;
  const rememberInputSnapshot = (): InputSnapshot => ({
    grade: calculator.statePanel.grade, level: calculator.statePanel.level,
    exp: calculator.statePanel.exp, stock: { ...calculator.stockPanel.stock },
  });
  const restoreInputSnapshot = (snapshot: InputSnapshot) => {
    actions.restoreInputSnapshot(snapshot);
    setMobileViewTab("input", true);
    shell.clearResetToast();
  };
  const resetWithUndo = () => {
    const snapshot = rememberInputSnapshot();
    binding.explicitAction("reset");
    setPendingOutcome(null);
    actions.reset();
    setMobileViewTab("input", true);
    shell.showResetToast(snapshot);
  };
  const resetToast = shell.resetToast;
  const handlers = makeAppHandlers({
    calculator, openResultOnCalculate, resetWithUndo, setMobileViewTab, setPendingOutcome,
  });
  const observedHandlers = {
    ...handlers,
    onCalculate: async () => {
      if (!calculator.inputLocked) binding.explicitAction("recalculate");
      return handlers.onCalculate();
    },
  };
  return <DecisionPresentation.Provider value={{ lifecycle: binding.lifecycle, owner: binding.owner, eligible }}><AppLayout
    accountControl={null}
    {...(detail.port?.providerReady() ? { detailConsent: detail } : {})}
    {...(detail.checked && calculator.correctionReport ? { correctionReport: calculator.correctionReport } : {})}
    calculator={calculator} handlers={observedHandlers} mobileTab={mobileTab}
    pendingOutcome={pendingOutcome} onTabChange={(tab) => setMobileViewTab(tab)}
    onPendingOutcomeChange={(value) => {
      if (value !== null && !calculator.lockStockChoice()) return;
      binding.explicitAction(value === null ? "dismiss" : "outcome_open");
      setPendingOutcome(value);
    }}
    onViewTabChange={shell.setViewTab}
    resetToast={resetToast ? { secondsLeft: resetToast.secondsLeft, onUndo: () => restoreInputSnapshot(resetToast.payload) } : null}
    statsMode={statsMode} viewTab={viewTab}
  /></DecisionPresentation.Provider>;
}
