import { useState } from "react";
import { createRoot } from "react-dom/client";
import { MobileActionBar } from "../src/components/MobileChrome";
import StatePanel from "../src/components/StatePanel";
import StockPanel from "../src/components/StockPanel";
import { useCalculatorState } from "../src/hooks/useCalculatorState";
import { I18nProvider, message } from "../src/i18n/locale";

// Exercise the same input collection boundary as the manual solver, without a network request.
function MobileForm() {
  const state = useCalculatorState({ onInputChanged() {}, onMaxLevelState() {} });
  const [runs, setRuns] = useState<ReturnType<typeof state.collectInput>[]>([]);
  const common = {
    needsStockEdit: false, isStale: false, correction: null,
    calculateDisabled: state.solvePanel.calculateDisabled,
    onCalculate() {
      const input = state.collectInput();
      setRuns((previous) => [...previous, input]);
    },
    onReset: state.resetState,
  };
  return (
    <>
      <StatePanel state={state.statePanel} onExpChange={state.actions.setExp}
        onLevelChange={state.actions.setLevel} onGradeChange={state.actions.setGrade} />
      <StockPanel {...common} stock={state.stock} stockStale={false} onStockChange={state.actions.setStock}
        description={state.solvePanel.description} notice={message("solver.strategySupply")}
        loading={false} disabled={false} />
      <MobileActionBar {...common} view={{ type: "empty", message: message("solver.strategySupply") }}
        loading={{ active: false, text: message("common.calculating") }} pendingOutcome={null}
        onPendingOutcomeChange={() => {}} onConvert={() => {}} onOutcome={() => {}} />
      <output id="runs">{JSON.stringify(runs)}</output>
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing test root");
createRoot(root).render(<I18nProvider><MobileForm /></I18nProvider>);
