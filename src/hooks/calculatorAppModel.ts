import type { LocalizedMessage } from "../i18n/messages.ko";
import type { LegacyRecoveryNotice } from "../lib/legacyInputRecovery";
import type { Grade, Stock } from "../types";
import type {
  DetailView,
  LoadingView,
  ResultView,
  StateChangeFeedback,
  StatePanelModel,
  StatsView,
  StockCorrectionView,
  SuccessAttemptModalState,
  ThemeMode,
  ValidationView,
} from "../ui-types";
import { DEFAULT_STOCK_NOTICE } from "./calculatorShared";
import type { ConvertApplyResult, OutcomeApplyResult } from "./outcomeFlowTypes";
import type { useCalculatorState } from "./useCalculatorState";
import type { useOutcomeFlow } from "./useOutcomeFlow";
import type { useStats } from "./useStats";
import type { useTheme } from "./useTheme";

type CalculatorState = ReturnType<typeof useCalculatorState>;
type OutcomeFlow = ReturnType<typeof useOutcomeFlow>;
type StatsState = ReturnType<typeof useStats>;
type ThemeState = ReturnType<typeof useTheme>;

export type CalculatorAppModel = {
  statePanel: StatePanelModel;
  stockPanel: {
    stock: Stock;
    needsStockEdit: boolean;
    isStale: boolean;
    history?: { problem?: LocalizedMessage } | null;
    staleSource: "state" | "stock" | null;
    stockStale: boolean;
    correction: StockCorrectionView | null;
    notice: LocalizedMessage | LegacyRecoveryNotice;
  };
  solvePanel: { description: LocalizedMessage; calculateDisabled: boolean };
  resultView: ResultView;
  detailView: DetailView;
  validationView: ValidationView;
  statsView: StatsView;
  loading: LoadingView;
  inputLocked: boolean;
  modal: SuccessAttemptModalState;
  themeMode: ThemeMode;
  stateFeedback: StateChangeFeedback | null;
  actions: {
    setThemeMode: (mode: ThemeMode) => void;
    setGrade: (grade: Grade) => void;
    setLevel: (level: number) => void;
    setExp: (exp: number) => void;
    setStock: (stock: Stock) => void;
    restoreInputSnapshot: CalculatorState["restoreInputSnapshot"];
    calculate: () => Promise<boolean>;
    reset: () => void;
    applyOutcome: (outcome: "success" | "fail") => Promise<OutcomeApplyResult>;
    clearActionTransition: (transitionId: number) => void;
    applyConvert: () => Promise<ConvertApplyResult | null>;
    runMonteCarloValidation: () => Promise<void>;
    retryStats: () => void;
    submitSuccessAttempt: (attempt: number | null, confirmUnknown?: boolean) => void;
  };
};

type CalculatorAppModelOptions = {
  applyConvertAndCalculate: () => Promise<ConvertApplyResult | null>;
  calculatorState: CalculatorState;
  detailView: DetailView;
  loading: LoadingView;
  isResultStale: boolean;
  history?: { problem?: LocalizedMessage } | null;
  staleSource: "state" | "stock" | null;
  outcomeFlow: OutcomeFlow;
  resultView: ResultView;
  runCalculation: () => Promise<boolean>;
  runMonteCarloValidation: () => Promise<void>;
  retryStats: StatsState["retryStats"];
  setStock: (stock: Stock) => void;
  stockCorrection: StockCorrectionView | null;
  statsView: StatsState["statsView"];
  stateFeedback: StateChangeFeedback | null;
  theme: ThemeState;
  validationView: ValidationView;
  applyOutcomeAndMaybeCalculate: (outcome: "success" | "fail") => Promise<OutcomeApplyResult>;
  clearActionTransition: (transitionId: number) => void;
  resetInputs: () => void;
};

function canRecalculateStaleStockAtMaxLevel(
  calculatorState: CalculatorState,
  isResultStale: boolean,
  staleSource: "state" | "stock" | null,
) {
  if (!isResultStale || staleSource !== "stock") return false;
  if (calculatorState.manualStockEditRequired || calculatorState.calculateBusy) return false;
  const { stock } = calculatorState;
  return stock.blue >= 10 || stock.purple >= 10 || stock.yellow >= 10;
}

export function makeCalculatorAppModel({
  applyConvertAndCalculate,
  applyOutcomeAndMaybeCalculate,
  calculatorState,
  clearActionTransition,
  detailView,
  isResultStale,
  history,
  loading,
  outcomeFlow,
  resetInputs,
  resultView,
  runCalculation,
  runMonteCarloValidation,
  retryStats,
  setStock,
  stockCorrection,
  stateFeedback,
  statsView,
  staleSource,
  theme,
  validationView,
}: CalculatorAppModelOptions): CalculatorAppModel {
  const calculateDisabled =
    calculatorState.calculateBusy ||
    (calculatorState.solvePanel.calculateDisabled &&
      !stockCorrection?.canCalculate &&
      !canRecalculateStaleStockAtMaxLevel(calculatorState, isResultStale, staleSource));

  return {
    statePanel: calculatorState.statePanel,
    stockPanel: {
      stock: calculatorState.stock,
      needsStockEdit: calculatorState.manualStockEditRequired,
      isStale: isResultStale,
      ...(history ? {history} : {}),
      staleSource,
      stockStale: isResultStale && staleSource === "stock",
      correction: stockCorrection,
      notice: calculatorState.reloadRecoveryNotice ?? DEFAULT_STOCK_NOTICE,
    },
    solvePanel: {
      ...calculatorState.solvePanel,
      calculateDisabled,
    },
    resultView,
    detailView,
    validationView,
    statsView,
    loading,
    inputLocked: calculatorState.calculateBusy,
    modal: outcomeFlow.modal,
    themeMode: theme.themeMode,
    stateFeedback,
    actions: {
      setThemeMode: theme.setThemeMode,
      setGrade: calculatorState.actions.setGrade,
      setLevel: calculatorState.actions.setLevel,
      setExp: calculatorState.actions.setExp,
      setStock,
      restoreInputSnapshot: calculatorState.restoreInputSnapshot,
      calculate: runCalculation,
      reset: resetInputs,
      applyOutcome: applyOutcomeAndMaybeCalculate,
      clearActionTransition,
      applyConvert: applyConvertAndCalculate,
      runMonteCarloValidation,
      retryStats,
      submitSuccessAttempt: outcomeFlow.submitSuccessAttempt,
    },
  };
}
