import { type RefObject, useCallback, useRef, useState } from "react";
import { aggregateBStats } from "../lib/statsRuntime";
import { setVolatileOutcomeRecovery as setLegacyOutcomeRecovery } from "../lib/volatileSession";
import type { StatsSubmissionEvent } from "../lib/statsSubmissionQueue";
import type { CollectionState, Kit, Stock } from "../types";
import type {
  DetailView,
  ResultView,
  StateChangeFeedback,
  SuccessAttemptModalState,
  ValidationView,
} from "../ui-types";
import type { PendingStatsEvent, SolverResult, TerminalSuccessContext } from "./calculatorShared";
import { useOutcomeApplication } from "./outcomeApplication";
import { useConvertAction } from "./outcomeConvertAction";
import { useOutcomeRenderer } from "./outcomeRenderer";
import { useTerminalSuccessAttempt } from "./terminalSuccessAttempt";
import { observeDecision, type DecisionLifecycle } from "../analytics/decisionLifecycle";
import { interceptOutcomeSettlement, isOutcomeReportSettlementActive, markOutcomeReportPending, withOutcomeReportSettlement } from "../analytics/acceptedOutcome";

// The forecast may expire while the attempt picker is open. The pinned action
// instance survives that change, but never a new calculation or an input edit.
function attemptReceipt(result: SolverResult | null) {
  return result?.inventory?.action ?? result?.certified ?? result?.inventory;
}

type UseOutcomeFlowOptions = {
  lifecycle?: DecisionLifecycle;
  observerOwner?: unknown;
  latestResultRef: RefObject<SolverResult | null>;
  pendingStatsEventRef: RefObject<PendingStatsEvent | null>;
  setPendingStatsEvent: (event: PendingStatsEvent | null) => void;
  currentStockSnapshot: () => Stock;
  setCollectionState: (
    next: CollectionState,
    options?: { maxLevelRender?: boolean; markChanged?: boolean },
  ) => void;
  setStockCountForKit: (kit: Kit, value: number) => void;
  setManualStockEditRequired: (required: boolean) => void;
  setResultView: React.Dispatch<React.SetStateAction<ResultView>>;
  setDetailView: React.Dispatch<React.SetStateAction<DetailView>>;
  setValidationView: React.Dispatch<React.SetStateAction<ValidationView>>;
  queueStatsEvent: (event: StatsSubmissionEvent) => void;
  currentStateSnapshot: () => CollectionState;
  recordStateFeedback: (from: StateChangeFeedback["from"], to: StateChangeFeedback["to"]) => void;
};

export function useOutcomeFlow(options: UseOutcomeFlowOptions) {
  const [modal, setModal] = useState<SuccessAttemptModalState>({
    open: false,
    maxAttempt: 1,
    attempt: 1,
  });
  const terminalSuccessContextRef = useRef<TerminalSuccessContext | null>(null);
  const attemptOwners = useRef(new WeakMap<TerminalSuccessContext, unknown>());
  const attemptReceipts = useRef(new WeakMap<TerminalSuccessContext, NonNullable<ReturnType<typeof attemptReceipt>>>());
  const attemptLifecycles = useRef(new WeakMap<TerminalSuccessContext, DecisionLifecycle>());
  const reportContexts = useRef(new WeakSet<TerminalSuccessContext>());
  const queueStatsEvent = useCallback((event: StatsSubmissionEvent) => {
    if (!interceptOutcomeSettlement(event)) options.queueStatsEvent(event);
  }, [options.queueStatsEvent]);
  const setPendingStatsEvent = useCallback((event: PendingStatsEvent | null) => {
    if (event && isOutcomeReportSettlementActive()) markOutcomeReportPending(event);
    options.setPendingStatsEvent(event);
  }, [options.setPendingStatsEvent]);
  const renderOutcomeApplied = useOutcomeRenderer(options);
  const applyTerminalSuccessAttempt = useTerminalSuccessAttempt({
    ...options,
    queueStatsEvent,
    setPendingStatsEvent,
    renderOutcomeApplied,
  });
  const applyKnownSuccessAttempt = useCallback(
    (context: TerminalSuccessContext, successAttempt: number) => {
      const calculation = applyTerminalSuccessAttempt(context, successAttempt, {
        renderIntermediate: false,
      });
      if (!calculation) {
        throw new Error("Known success attempt did not produce the next solver input.");
      }
      return calculation;
    },
    [applyTerminalSuccessAttempt],
  );
  const applyInnerOutcome = useOutcomeApplication({
    ...options,
    queueStatsEvent,
    setPendingStatsEvent,
    applyKnownSuccessAttempt,
    renderOutcomeApplied,
    setModal,
    terminalSuccessContextRef,
  });
  const applyOutcome = useCallback((outcome: "success" | "fail") => {
    const owner = options.observerOwner;
    const receipt = attemptReceipt(options.latestResultRef.current);
    const applied = applyInnerOutcome(outcome);
    const context = terminalSuccessContextRef.current;
    if (applied && context && receipt) attemptReceipts.current.set(context, receipt);
    if (applied && context && owner !== undefined) {
      attemptOwners.current.set(context, owner);
      if (options.lifecycle) attemptLifecycles.current.set(context, options.lifecycle);
      if (isOutcomeReportSettlementActive()) reportContexts.current.add(context);
    }
    return applied;
  }, [applyInnerOutcome, options.latestResultRef, options.observerOwner, options.lifecycle]);
  const applyConvert = useConvertAction(options);

  const submitSuccessAttempt = useCallback(
    (successAttempt: number | null, adaptive = false, confirmUnknown = false) => {
      const context = terminalSuccessContextRef.current;
      terminalSuccessContextRef.current = null;
      setModal((current) => ({ ...current, open: false }));
      if (!context) return;
      const receipt = attemptReceipts.current.get(context);
      if (receipt && receipt !== attemptReceipt(options.latestResultRef.current)) return;
      if (aggregateBStats && adaptive) {
        if (successAttempt === null && !confirmUnknown) {
          setLegacyOutcomeRecovery(null);
          return; // Cancel, Escape, backdrop: no game change or report.
        }
        const owner = attemptOwners.current.get(context), lifecycle = attemptLifecycles.current.get(context);
        const prepared = owner !== undefined && lifecycle?.prepareOutcome
          ? observeDecision(() => lifecycle.prepareOutcome!(owner, {
            stock: context.stockBeforeSnapshot, action: context.best.firstAction, recommendedUses: context.run.count,
          })) : undefined;
        let settlement: StatsSubmissionEvent | undefined;
        try {
          const result = withOutcomeReportSettlement(prepared !== undefined,
            () => applyTerminalSuccessAttempt(context, successAttempt), (event, explicit) => {
              settlement = event;
              if (explicit !== undefined) observeDecision(() => lifecycle?.attemptReported(owner, explicit, event));
              else observeDecision(() => lifecycle?.retainLegacySettlement?.(owner, event));
            });
          if (prepared !== undefined) observeDecision(() => lifecycle!.outcomeConfirmed(owner,
            "success", prepared, settlement, successAttempt ?? undefined));
          setLegacyOutcomeRecovery(result ? { ...result.nextInput.start, stock: result.nextInput.stock } : null);
          return result;
        } finally {
          observeDecision(() => lifecycle?.releaseOutcomePreparation?.(prepared));
        }
      }
      let legacySettlement: StatsSubmissionEvent | undefined;
      const settled = adaptive && successAttempt === null ? null : withOutcomeReportSettlement(reportContexts.current.has(context),
        () => applyTerminalSuccessAttempt(context, successAttempt), event => { legacySettlement = event; });
      const owner = attemptOwners.current.get(context);
      const lifecycle = attemptLifecycles.current.get(context);
      attemptOwners.current.delete(context);
      attemptLifecycles.current.delete(context);
      reportContexts.current.delete(context);
      if (settled && successAttempt !== null && owner !== undefined)
        observeDecision(lifecycle ? () => lifecycle.attemptReported(owner, successAttempt, legacySettlement) : undefined);
      if (successAttempt === null && owner !== undefined && owner === options.observerOwner)
        observeDecision(options.lifecycle ? () => options.lifecycle!.retire(owner, "cancelled") : undefined);
      setLegacyOutcomeRecovery(
        settled ? { ...settled.nextInput.start, stock: settled.nextInput.stock } : null,
      );
      return settled;
    },
    [applyTerminalSuccessAttempt, options.latestResultRef, options.lifecycle, options.observerOwner],
  );

  const resetOutcomeFlow = useCallback(() => {
    setLegacyOutcomeRecovery(null);
    terminalSuccessContextRef.current = null;
    setModal({ open: false, maxAttempt: 1, attempt: 1 });
  }, []);

  return {
    modal,
    applyOutcome,
    applyConvert,
    submitSuccessAttempt,
    resetOutcomeFlow,
  };
}
