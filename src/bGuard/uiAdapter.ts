import type { StagingSupplyStatus } from "../../shared/stagingSupplyStatus";
import { isCertifiedEventClaimable, type CertifiedSupplySnapshot } from "../../shared/certifiedSupply";
import type { PublicationBytes } from "../../shared/forecastPublicationBytes";
import { retainVerifiedConditionalAcquisition } from "../analytics/decisionAcquisition";
import { observeDecision } from "../analytics/decisionLifecycle";
import { futureEvents } from "../certified/events";
import { awaitCertifiedRunPreparation, cancelCertifiedRunWhenHidden } from "../certifiedUi/runVisibility";
import { readPreviewJoint } from "../lib/previewJoint";
import { peekStockForecast } from "./stockForecast";
import { PreviewSourceError } from "../lib/previewSourceError";
import { adaptiveShell, rootCandidate } from "../lib/rootCandidate";
import { productionBStats } from "../lib/statsRuntime";
import { serviceH14DeadlineMs } from "../serviceH14/deadline";
import type { SolverInput } from "../types";
import type { SolverResult } from "../hooks/calculatorShared";
import { previewTimedSupply } from "../hooks/previewExpectedSupply";
import { createServiceForecastLifecycle, prepareServiceForecast, verifiedSequence } from "../hooks/serviceCertifiedForecast";
import {
  PreviewCalculationError,
  PreviewSolverResourceError,
  ServiceCertifiedCancelled,
  type ServiceCertifiedAdapter,
  type ServiceCertifiedSolveOutcome,
} from "../hooks/serviceCertifiedTypes";
import { createBGuardClient, isBGuardInterruption, BGuardRuntimeError, type BGuardClient } from "./browserClient";
import type { BGuardInput } from "./types";
import { projectBGuardResult } from "./uiPresentation";
import { compareKitTiming } from "./timingComparison";
import type { ReceiptTables } from "./receiptProbability";

declare const __B_GUARD_COMPARISON__: boolean;
declare const __B_GUARD_RECEIPTS__: ReceiptTables;

type SourceStamp = { timed: number; legacy?: number; joint?: number; requiresJoint?: true };

function advancedSource(previous: SourceStamp, next: SourceStamp) {
  if (!(next.timed >= previous.timed)) return false;
  if (next.legacy === undefined) return next.timed > previous.timed;
  if ((previous.requiresJoint || previous.joint !== undefined) && next.joint === undefined) return false;
  if (previous.legacy !== undefined && next.legacy < previous.legacy) return false;
  return (
    next.timed > previous.timed ||
    (previous.legacy !== undefined && next.legacy > previous.legacy) ||
    (next.joint !== undefined && previous.joint !== undefined && next.joint > previous.joint)
  );
}

export function bGuardUiInput(
  input: SolverInput,
  snapshot: CertifiedSupplySnapshot,
  asOf: string,
  publication?: PublicationBytes,
  forecastSource?: "local",
  legacyD0?: BGuardInput["legacyD0"],
): BGuardInput {
  return {
    ...input.start,
    stock: [input.stock.blue, input.stock.purple, input.stock.yellow],
    snapshot,
    asOf,
    ...(publication ? { forecastPublication: publication } : forecastSource ? { forecastSource } : {}),
    receivedEventIds: snapshot.events
      .filter((event) => isCertifiedEventClaimable(snapshot, event, asOf))
      .map((event) => event.id),
    ...(legacyD0 ? { legacyD0 } : {}),
    computeMinimumWait: false,
    computeWaiting: !legacyD0,
    batchLimit: 15,
    riskSummary: true,
  };
}

/** Loaded lazily on the explicit Calculate action when VITE_B_GUARD_SOLVER is enabled. */
export function createBGuardUiAdapter(
  onForecastInvalidated?: () => void,
  bindings: {
    prepareForecast?: typeof prepareServiceForecast;
    preferPrepared?: () => boolean;
    readJoint?: typeof readPreviewJoint;
    createClient?: () => Pick<BGuardClient, "request" | "dispose">;
    projectResult?: typeof projectBGuardResult;
    projectInput?: typeof bGuardUiInput;
    asOf?: () => string;
    beforeComparison?: (input: BGuardInput, joint: Awaited<ReturnType<typeof readPreviewJoint>>,
      signal: AbortSignal) => Promise<void>;
  } = {},
): ServiceCertifiedAdapter & { cancelAttempt(): void } {
  let client: Pick<BGuardClient, "request" | "dispose"> | undefined;
  let controller: AbortController | undefined;
  let generation = 0;
  let sessionId = crypto.randomUUID();
  let disposed = false;
  let forecast: Awaited<ReturnType<typeof createServiceForecastLifecycle>> = null;
  let forecastReady: ReturnType<typeof createServiceForecastLifecycle> | undefined;
  const preview = adaptiveShell;

  const cancelAttempt = () => {
    ++generation;
    controller?.abort("service_input_changed");
    forecast?.forget();
  };
  const invalidateSolve = () => {
    cancelAttempt();
    sessionId = crypto.randomUUID();
  };
  const checkForecastBoundary = () => forecast?.check() ?? true;

  return {
    cancelAttempt,
    invalidateSolve,
    checkForecastBoundary,
    async dispose() {
      disposed = true;
      invalidateSolve();
      forecast?.dispose();
      await client?.dispose();
    },
    solveBestAvailable: async function solve(
      source: SolverInput,
      onCurrent?: (result: SolverResult) => void,
      submitted = performance.now(),
      parentInputHash?: string,
      submittedEpoch = Date.now(),
      retryOf?: { stamp?: SourceStamp; requireAdvance: boolean; input: SolverInput },
    ): Promise<ServiceCertifiedSolveOutcome> {
      if (disposed) throw new ServiceCertifiedCancelled(true);
      const ticket = ++generation;
      controller?.abort("service_new_request");
      const active = new AbortController();
      controller = active;
      const input = retryOf?.input ?? structuredClone(source);
      const deadline = submitted + serviceH14DeadlineMs(input.start);
      const wallDeadline = submittedEpoch + serviceH14DeadlineMs(input.start);
      const remainingMs = () => Math.min(deadline - performance.now(), wallDeadline - Date.now());
      const owns = () => ticket === generation && !disposed;
      const visibility = preview || typeof document === "undefined" ? undefined : cancelCertifiedRunWhenHidden(active, ticket, owns);
      let checkpoint: ServiceCertifiedSolveOutcome | undefined;
      let projectionFailure: unknown;
      let acceptingCurrent = true;
      let acquired: SourceStamp | undefined;
      let submittedToClient = false;
      try {
        if (remainingMs() <= 0) throw new Error("certified_total_deadline");
        active.signal.throwIfAborted();
        const asOf = bindings.asOf ? bindings.asOf() : new Date().toISOString();
        if (!preview && onForecastInvalidated) {
          forecastReady ??= createServiceForecastLifecycle(() => {
            invalidateSolve();
            onForecastInvalidated();
          }, () => !disposed).then((value) => {
            if (disposed) value?.dispose();
            else forecast = value;
            return value;
          });
          await awaitCertifiedRunPreparation(forecastReady, active.signal, remainingMs());
          if (!owns()) throw new ServiceCertifiedCancelled(disposed);
          forecast?.forget();
        }
        // A retry or a changed source must acquire a new head. A normal click
        // may reuse page preparation, never the solver's independent reads.
        const prepared = !retryOf && bindings.preferPrepared?.() ? peekStockForecast(asOf) : undefined;
        const { snapshot, publication, forecastSource, legacyD0, rootConditional } = prepared ?? await awaitCertifiedRunPreparation(
          (bindings.prepareForecast ?? prepareServiceForecast)(asOf, active.signal),
          active.signal,
          remainingMs(),
        );
        if (!owns()) throw new ServiceCertifiedCancelled(disposed);
        active.signal.throwIfAborted();
        if (preview && (!publication || forecastSource)) throw new Error("forecast_unavailable");
        if (legacyD0 && !preview) throw new Error("forecast_unavailable");
        if (preview && publication) {
          acquired = {
            timed: verifiedSequence(legacyD0?.timedOff ?? publication),
            ...(legacyD0 ? { legacy: verifiedSequence(publication) } : {}),
          };
        }
        if (forecast && publication) {
          const bound = await awaitCertifiedRunPreparation(
            forecast.bind({ snapshot, publication }),
            active.signal,
            remainingMs(),
          );
          if (!owns() || !bound) throw new ServiceCertifiedCancelled(disposed);
        }
        let joint = null;
        let supplyStatus: StagingSupplyStatus | undefined;
        if ((legacyD0 || rootConditional) && publication && preview) {
          if (acquired) acquired.requiresJoint = true;
          joint = await awaitCertifiedRunPreparation(
            (bindings.readJoint ?? readPreviewJoint)(
              snapshot, publication, active.signal, legacyD0?.timedOff ?? null,
              (reason) => { supplyStatus = reason; },
              prepared ? "consume" : undefined,
            ),
            active.signal,
            remainingMs(),
          );
          if ((rootCandidate || bindings.beforeComparison) && !joint) throw new PreviewSourceError("joint", "missing");
          if (acquired && !joint) delete acquired.requiresJoint;
        }
        if (!owns()) throw new ServiceCertifiedCancelled(disposed);
        if (acquired && joint) acquired.joint = joint.sequence;
        if (retryOf?.stamp) {
          const before = retryOf.stamp;
          if (
            !acquired ||
            (retryOf.requireAdvance && !advancedSource(before, acquired)) ||
            (before.requiresJoint && acquired.legacy !== undefined && acquired.joint === undefined)
          ) {
            throw new PreviewSourceError("admission", "changed");
          }
        }
        client ??= (bindings.createClient ?? createBGuardClient)();
        const requestInput = (bindings.projectInput ?? bGuardUiInput)(
          input,
          joint?.snapshot ?? snapshot,
          asOf,
          publication,
          forecastSource,
          joint ? undefined : legacyD0,
        );
        if (joint && (legacyD0 || rootConditional)) {
          requestInput.previewJoint = legacyD0 ?? { timedOff: null };
          requestInput.receivedEventIds = [];
          requestInput.computeMinimumWait = false;
          requestInput.computeWaiting = true;
        }
        if (bindings.beforeComparison) {
          await awaitCertifiedRunPreparation(bindings.beforeComparison(requestInput, joint, active.signal),
            active.signal, remainingMs());
          if (!owns() || active.signal.aborted) throw new ServiceCertifiedCancelled(disposed);
        }
        const remaining = remainingMs();
        if (remaining <= 0) throw new Error("certified_total_deadline");
        submittedToClient = true;
        const run = await client.request(requestInput, {
          sessionId,
          ...(parentInputHash ? { parentInputHash } : {}),
          signal: active.signal,
          totalDeadlineMs: remaining,
          onCurrent: (output) => {
            if ((legacyD0 && !joint) || !acceptingCurrent || !owns() || active.signal.aborted || !checkForecastBoundary()) return;
            try {
              checkpoint = (bindings.projectResult ?? projectBGuardResult)(input, output, false, asOf);
              if (joint) checkpoint.result.certified.previewConditional = true;
              if (adaptiveShell) checkpoint.result.certified.previewSourceStatus = (joint?.snapshot ?? snapshot).sourceStatus;
              onCurrent?.(checkpoint.result);
            } catch (failure) {
              checkpoint = undefined;
              projectionFailure = failure;
            }
          },
        });
        if (!owns() || !checkForecastBoundary()) throw new ServiceCertifiedCancelled(disposed);
        if (projectionFailure) throw projectionFailure;
        if (active.signal.aborted) {
          if (checkpoint && visibility?.cause) {
            checkpoint.result.certified.interruption = String(visibility.cause);
            return checkpoint;
          }
          throw new ServiceCertifiedCancelled();
        }
        if (legacyD0 && !joint && (run.receipt.outputMode !== "result" || run.receipt.interruption !== null)) {
          throw new BGuardRuntimeError(
            run.receipt.interruption ?? "binding",
            run.receipt.interruptionReason ?? "b_guard_interrupted_legacy",
          );
        }
        const { outputMode, interruption, interruptionReason } = run.receipt;
        const prefix =
          outputMode === "result" &&
          (interruption === "resource" || interruption === "memory" || interruption === "deadline") &&
          run.output.status === "incomplete" &&
          !!run.output.reason &&
          run.output.reason === interruptionReason &&
          !!run.output.current &&
          run.output.records.length > 0 &&
          run.output.decision.status === "unavailable" &&
          run.output.sourceCertificate?.completedThrough === run.output.records.length - 1;
        if (outputMode === "result" && interruption && run.output.status === "incomplete" && !prefix) {
          throw new BGuardRuntimeError("binding", "b_guard_partial_receipt_mismatch");
        }
        const finalComplete = outputMode === "result" && (interruption === null || prefix);
        const arrivalAts = (!legacyD0 || joint) && finalComplete ? futureEvents(requestInput).map((event) => event.at) : undefined;
        const final = (bindings.projectResult ?? projectBGuardResult)(
          input,
          run.output,
          finalComplete,
          asOf,
          arrivalAts,
        );
        if (joint) final.result.certified.previewConditional = true;
        else if (legacyD0) {
          final.result.certified.previewLegacyD0 = true;
          if (supplyStatus) final.result.certified.supplyStatus = supplyStatus;
        }
        if (interruption) {
          final.result.certified.interruption = interruption;
          if (interruptionReason) final.result.certified.interruptionReason = interruptionReason;
        }
        if (adaptiveShell) final.result.certified.previewSourceStatus = (joint?.snapshot ?? snapshot).sourceStatus;
        if ((!legacyD0 || joint) && (!rootCandidate || (rootConditional && joint?.supplyReference)) &&
            adaptiveShell && final.result.certified.final && run.output.status === "complete") {
          const certified = final.result.certified;
          // Only staging displays the full table. Production projects arrivals
          // for the comparison without retaining them in the displayed result.
          if (!rootCandidate) certified.previewTimedSupply = previewTimedSupply(requestInput);
          if (typeof __B_GUARD_COMPARISON__ !== "undefined" && __B_GUARD_COMPARISON__) {
            const valid = () => remainingMs() > 0 && (!joint || (performance.now() < joint.until && Date.now() < joint.wallUntil));
            if (valid()) {
              try {
                const timing = rootCandidate
                  ? { ...certified, previewTimedSupply: previewTimedSupply(requestInput) }
                  : certified;
                const comparison = compareKitTiming(requestInput, run.output, timing, __B_GUARD_RECEIPTS__,
                  Math.min(performance.now() + Math.min(24, remainingMs()), joint?.until ?? Infinity));
                if (comparison && valid()) certified.timingComparison = comparison;
              } catch {
                // An optional estimate must never replace a verified recommendation.
              }
            }
          }
        }
        if (productionBStats && rootConditional && joint) {
          observeDecision(() => retainVerifiedConditionalAcquisition(final.result, source, joint));
        }
        return final;
      } catch (failure) {
        if (!owns()) throw new ServiceCertifiedCancelled(disposed);
        checkForecastBoundary();
        if (!owns()) throw new ServiceCertifiedCancelled(disposed);
        const rotated = submittedToClient
          ? failure instanceof BGuardRuntimeError && failure.code === "source_advanced"
          : failure instanceof Error && failure.message === "preview_source_advanced";
        const reacquire =
          !submittedToClient && failure instanceof PreviewSourceError &&
          ((!bindings.beforeComparison && failure.renewable) || failure.reason === "changed");
        if (preview && !retryOf && ((acquired && rotated) || reacquire) && !active.signal.aborted) {
          if (remainingMs() <= 0) throw new Error("certified_total_deadline");
          return solve(
            source,
            onCurrent,
            submitted,
            submittedToClient ? undefined : parentInputHash,
            submittedEpoch,
            { ...(acquired ? { stamp: acquired } : {}), requireAdvance: rotated, input },
          );
        }
        if (preview && rotated) throw new PreviewSourceError("admission", "changed");
        if (projectionFailure) throw projectionFailure;
        if (checkpoint && (isBGuardInterruption(failure) || (visibility?.cause && failure === active.signal.reason))) {
          if (failure instanceof BGuardRuntimeError) checkpoint.result.certified.interruptionReason = failure.message;
          checkpoint.result.certified.interruption =
            failure instanceof BGuardRuntimeError ? failure.code : String(failure);
          return checkpoint;
        }
        if (active.signal.aborted && (isBGuardInterruption(failure) || failure === active.signal.reason)) {
          throw new ServiceCertifiedCancelled();
        }
        if (preview && failure instanceof BGuardRuntimeError && (failure.code === "resource" || failure.code === "memory")) {
          throw new PreviewSolverResourceError(failure.code, failure.message);
        }
        if (preview && failure instanceof BGuardRuntimeError && failure.code === "deadline") {
          throw new Error("certified_total_deadline", { cause: failure });
        }
        if (preview && failure instanceof BGuardRuntimeError && (failure.code === "worker" || failure.code === "binding")) {
          throw new PreviewCalculationError(failure.code, failure.stage);
        }
        if (preview && failure instanceof Error && (failure.message === "b_guard_price_parent_mismatch" || failure.message === "b_guard_price_lineage")) {
          throw new PreviewCalculationError("binding", failure.message === "b_guard_price_parent_mismatch" ? "physical-parent" : "physical-child");
        }
        if (failure instanceof PreviewSourceError) throw failure;
        throw failure;
      } finally {
        if (controller === active) controller = undefined;
        if (preview) active.abort();
        acceptingCurrent = false;
        visibility?.dispose();
      }
    },
  };
}
