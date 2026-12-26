import { certifiedRecurringRate } from "../../shared/certifiedSupply.ts";
import { dateStart, ruleAt } from "../../shared/certifiedSupplyModel.ts";
import type { SolverInput } from "../../shared/game.ts";
import { inputKey } from "../hooks/calculatorShared.ts";
import {
  PreviewCalculationError,
  ServiceCertifiedCancelled,
  type ServiceCertifiedSolveOutcome,
} from "../hooks/serviceCertifiedTypes.ts";
import type { StockParent, StockReceipt, StockSolveOutcome } from "../hooks/stockTypes.ts";
import { forecastHold } from "../lib/forecastBackoff.ts";
import { rootCandidate } from "../lib/rootCandidate";
import { PreviewSourceError } from "../lib/previewSourceError.ts";
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from "../serviceH14/deadline.ts";
import type { StockNotice } from "../ui-types.ts";
import { type Batch, inventoryAction, inventoryViews, nextBasis, pieces } from "./stockPhysical.ts";
import { STOCK_RATES, STOCK_SOURCE, stockRuleActive } from "./stockRules.ts";
import { solveStock } from "./stockRuntime.ts";
import { isBGuardOutput } from "./types.ts";
import type { createBGuardUiAdapter } from "./uiAdapter.ts";

type Admission = NonNullable<NonNullable<Parameters<typeof createBGuardUiAdapter>[1]>["beforeComparison"]>;
type Status = StockNotice["status"];
type Lease = { remaining: () => number };
type Plan = { start: number; wall: number; parentHash?: string };
const ended = () => new PreviewSourceError("admission", "expired");
// Once inventory is ready, a stalled initial read must not keep it off screen
// for the whole solver budget. Admitted computations keep their normal deadline.
const FORECAST_GRACE_MS = 2_500;

/** One calculator instance. Only the regular, fully audited client can promote
 * a timing comparison. A stock receipt is deliberately not a forecast input. */
export function createStockSession() {
  let client: ReturnType<typeof createBGuardUiAdapter> | undefined;
  let admission: Admission | undefined;
  let preferPrepared = false;
  let previous: { receipt: StockReceipt; batch: Batch; restartOnRepeat: boolean; parentHash?: string } | undefined;
  let paused = false;
  let retiredPrices = false;
  let stop: (() => void) | undefined;
  let disposed = false;

  async function solve(
    source: SolverInput,
    parent: StockParent | undefined,
    plan: Plan,
    signal: AbortSignal,
  ): Promise<StockSolveOutcome> {
    if (disposed || signal.aborted) throw new ServiceCertifiedCancelled(disposed);
    stop?.();
    const input = structuredClone(source);
    if (!stockRuleActive(Date.now())) retiredPrices = true;
    const last = previous;
    previous = undefined;
    if (parent && (!last || parent.receipt !== last.receipt))
      throw new PreviewCalculationError("binding", "physical-parent");
    const inherited = parent && last ? nextBasis(last.batch, input, parent.transition) : undefined;
    // Only a manual repeat can start over after an inventory conflict. An
    // outcome or conversion must still follow the batch the player actually used.
    const restart = parent?.transition === "repeat" && last?.restartOnRepeat;
    const basis = inherited && !restart ? inherited : pieces(input);
    let nextParent = plan.parentHash ?? (parent?.transition === "outcome" ? last?.parentHash : undefined);
    const duration = serviceH14DeadlineMs(input.start);
    const left = () => duration - Math.max(performance.now() - plan.start, Date.now() - plan.wall);
    const physical = solveStock(input, basis, signal, left());
    let lease: Lease | undefined;
    let checking = false,
      locked = false,
      stopped = false;
    let epoch = 0;
    let show: Parameters<StockSolveOutcome["observe"]>[0] | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let detachLease: (() => void) | undefined;
    let settled: Promise<void> | undefined;
    let finishAttempt: (() => void) | undefined;
    let selected: StockReceipt["action"] = null;
    let selectedParent: string | undefined;
    // A basis conflict survives both opening and dismissing an outcome.
    let restartOnRepeat = false;
    let status: Status = retiredPrices ? "changed" : "unavailable";
    let online: ServiceCertifiedSolveOutcome | undefined;
    const owns = () => !stopped && !disposed && !signal.aborted;
    const valid = (id: number) => owns() && !locked && id === epoch;
    const cancelComparison = () => {
      ++epoch;
      clearTimeout(expiry);
      detachLease?.();
      detachLease = undefined;
      // Before admission, an outcome retry still needs the original session
      // and its unused parent. Edits and already submitted requests reset both.
      if (checking) {
        if (owns() && nextParent) client?.cancelAttempt();
        else client?.invalidateSolve();
      }
      checking = false;
      admission = undefined;
      finishAttempt?.();
      finishAttempt = undefined;
    };
    function cleanup() {
      if (stopped) return;
      stopped = true;
      cancelComparison();
      show = undefined;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", restore);
      signal.removeEventListener("abort", cleanup);
    }
    stop = cleanup;
    signal.addEventListener("abort", cleanup, { once: true });

    // Only offer a manual retry when Retry-After has elapsed. Never fetch on a timer.
    function deferRetry(): boolean {
      const rest = forecastHold.remaining();
      if (!owns() || retiredPrices || locked || online || rest <= 0) return false;
      status = "delayed";
      paused = true;
      clearTimeout(expiry);
      expiry = setTimeout(
        () => {
          if (!owns() || locked || online || checking || deferRetry()) return;
          status = "unavailable";
          if (show) publish();
        },
        Math.min(Math.ceil(rest), 2_147_483_647),
      );
      return true;
    }

    // Start the read now. The admission gate below serializes expensive WASM work.
    const attempt = (request: Plan) => {
      if (!owns() || locked || checking || retiredPrices || input.start.level === 15 || document.hidden)
        return;
      if (deferRetry()) {
        if (show) publish();
        return;
      }
      // A manual retry has cleared the previous failure. Cancelling this new
      // request must not resurrect it. A new failure below will pause again.
      paused = false;
      checking = true;
      const id = ++epoch;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const remaining = () => duration - Math.max(performance.now() - request.start, Date.now() - request.wall);
      settled = new Promise<void>((resolve) => {
        finishAttempt = () => {
          clearTimeout(watchdog);
          resolve();
        };
      });
      const timeout = () => {
        if (!valid(id) || !checking) return;
        const rest = Math.min(remaining(), lease?.remaining() ?? 0);
        if (rest > 0) {
          watchdog = setTimeout(timeout, Math.ceil(rest));
          return;
        }
        paused = true;
        cancelComparison();
        status = lease && lease.remaining() <= 0 ? "expired" : "unavailable";
        deferRetry();
        if (show) publish();
      };
      clearTimeout(expiry);
      lease = undefined;
      status = "checking";
      online = undefined;
      if (show) publish();
      void physical.then(() => {
        if (valid(id) && checking)
          watchdog = setTimeout(timeout, Math.max(0, Math.ceil(Math.min(remaining(), FORECAST_GRACE_MS))));
      }, () => { /* The owner handles inventory failures below. */ });
      const run = async () => {
        const [{ createBGuardUiAdapter }, { runtimeForecast, previewLegacyForecast }] = await Promise.all([
          import("./uiAdapter"),
          import("../lib/runtimeForecast"),
        ]);
        if (!valid(id)) return;
        client ??= createBGuardUiAdapter(undefined, {
          preferPrepared: () => preferPrepared,
          beforeComparison: (...args) => {
            if (!admission) throw new ServiceCertifiedCancelled();
            return admission(...args);
          },
        });
        admission = async (requestInput, joint, currentSignal) => {
          await physical;
          if (!valid(id) || currentSignal.aborted) throw new ServiceCertifiedCancelled();
          const publication = requestInput.forecastPublication;
          const off = requestInput.previewJoint?.timedOff;
          // Production binds its verified primary directly to the production joint.
          // Preview additionally needs the signed timed OFF pointer and its own lease.
          if (!publication || requestInput.legacyD0 || !joint ||
              (rootCandidate ? off !== null || !joint.supplyReference : !off)) throw ended();
          const first = previewLegacyForecast.currentLease(publication);
          const timed = off ? runtimeForecast.currentLease(off) : undefined;
          if (!first || (off && !timed)) throw ended();
          const until = Math.min(first.until, timed?.until ?? Infinity, joint.until);
          const wallUntil = Math.min(first.wallUntil, timed?.wallUntil ?? Infinity, joint.wallUntil);
          lease = {
            remaining: () =>
              previewLegacyForecast.currentLease(publication) && (!off || runtimeForecast.currentLease(off))
                ? Math.min(until - performance.now(), wallUntil - Date.now())
                : 0,
          };
          if (!(lease.remaining() > 0)) throw ended();
          const { snapshot } = requestInput;
          const rule = ruleAt(snapshot.rules, dateStart(snapshot.coverage.currentDay));
          if (
            snapshot.version !== STOCK_SOURCE.version ||
            rule?.id !== STOCK_SOURCE.id ||
            rule.effectiveFrom !== STOCK_SOURCE.effectiveFrom ||
            rule.effectiveUntil !== STOCK_SOURCE.effectiveUntil ||
            !stockRuleActive(Date.now()) ||
            certifiedRecurringRate(snapshot).some(
              (r, k) =>
                r.n !== BigInt(STOCK_RATES[k]!.numerator) || r.d !== BigInt(STOCK_RATES[k]!.denominator),
            )
          ) {
            retiredPrices = true;
            throw new Error("stock_valuation_changed");
          }
          // The browser client consumes a parent's seal on submission, including
          // an attempt that later times out. Do not send the seal a second time.
          nextParent = undefined;
        };
        // The adapter snapshots its argument synchronously. Keep the original
        // user request identity for the verified acquisition observer.
        if (inputKey(source) !== inputKey(input)) throw new ServiceCertifiedCancelled();
        preferPrepared = request === plan;
        const comparison = await client.solveBestAvailable(
          source,
          undefined,
          request.start,
          nextParent,
          request.wall,
        );
        if (!valid(id)) return;
        const local = await physical;
        const proof = comparison.result.certified;
        const output: unknown = proof.output;
        if (
          !isBGuardOutput(output) ||
          !proof.final ||
          proof.previewLegacyD0 ||
          proof.interruption ||
          output.status !== "complete" ||
          !output.current ||
          !output.accuracy.practical ||
          output.current.value.successP.numerator !== local.value.successP.numerator ||
          output.current.value.successP.denominator !== local.value.successP.denominator
        )
          throw new Error("stock_comparison_unavailable");
        if (!valid(id) || !lease || !(lease.remaining() > 0) || remaining() <= 0) throw ended();
        // A recovered online request may not have an authenticated price parent.
        // Never silently switch the ongoing batch to a different inventory basis.
        if (
          basis.some((v, k) => v !== pieces(input)[k]) &&
          (output.current.kit !== local.kit || output.current.uses !== local.uses)
        ) {
          restartOnRepeat = true;
          status = "basis";
          return;
        }
        online = comparison;
        proof.userRequestedDecision = true;
        const dropTimed = rootCandidate ? undefined : runtimeForecast.observeLease(scheduleExpiry);
        const dropLegacy = previewLegacyForecast.observeLease(scheduleExpiry);
        detachLease = () => {
          dropTimed?.();
          dropLegacy();
        };
        scheduleExpiry();
      };
      void run()
        .catch((error: unknown) => {
          if (!valid(id)) return;
          paused = true;
          status = retiredPrices
            ? "changed"
            : error instanceof PreviewSourceError && error.reason === "expired"
              ? "expired"
              : "unavailable";
        })
        .finally(() => {
          if (!valid(id)) return;
          checking = false;
          admission = undefined;
          finishAttempt?.();
          finishAttempt = undefined;
          if (!online && status !== "basis") deferRetry();
          if (show) publish();
        });
    };

    function scheduleExpiry() {
      clearTimeout(expiry);
      if (!owns() || !online) return;
      const rest = lease?.remaining() ?? 0;
      if (!(rest > 0)) {
        detachLease?.();
        detachLease = undefined;
        online = undefined;
        status = "expired";
        if (show) publish();
        return;
      }
      expiry = setTimeout(scheduleExpiry, Math.ceil(rest));
    }
    const canRetry = () =>
      !checking && !locked && !online && !retiredPrices && status !== "delayed" && status !== "basis";
    const retry = () => {
      // A previously rendered retry can outlive the inventory-only O/X picker.
      if (!owns() || selected || !canRetry() || document.hidden) return;
      forecastHold.resume();
      attempt({ start: performance.now(), wall: Date.now() });
    };
    let resumeAfterHidden = document.hidden && !paused && !forecastHold.blocked();
    function restore() {
      if (document.hidden || !owns()) return;
      if (online) scheduleExpiry();
      if (!resumeAfterHidden || locked) return;
      resumeAfterHidden = false;
      if (!online && !forecastHold.blocked()) retry();
    }
    function visibility() {
      if (document.hidden) {
        if (checking || (online && !show)) {
          resumeAfterHidden = true;
          cancelComparison();
          online = undefined;
          status = "unavailable";
          if (show) publish();
        }
      } else restore();
    }
    // Cover the loading transition before the React observer takes ownership.
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", restore);
    if (!paused && !document.hidden && input.start.level !== 15 && !retiredPrices) forecastHold.resume();
    if (!paused && !forecastHold.blocked()) attempt(plan);
    else deferRetry();

    let current: Awaited<typeof physical>;
    try {
      current = await physical;
    } catch (error) {
      cleanup();
      if (disposed || signal.aborted) throw new ServiceCertifiedCancelled(disposed);
      if (error instanceof ServiceH14DeadlineError)
        throw new Error("certified_total_deadline", { cause: error });
      throw new PreviewCalculationError("worker", "compute");
    }
    // A verdict of "use now" is just as final as "wait". Never publish an
    // interim kit while this solve's comparison can still change the action.
    while (owns() && checking && settled) await settled;
    if (!owns()) throw new ServiceCertifiedCancelled(disposed);
    if (online && !(lease && lease.remaining() > 0)) scheduleExpiry();
    const choice = inventoryAction(input, current);
    function render(): StockSolveOutcome["result"] {
      const action = locked ? selected : online ? online.result.certified.action : retiredPrices ? null : choice;
      const receipt: StockReceipt = {
        action,
        views: inventoryViews(input, current, action, status, canRetry() ? retry : undefined, locked),
        lock() {
          if (!owns() || !receipt.action || previous?.receipt !== receipt) return false;
          if (locked) return true;
          // A delayed timer (e.g. a suspended tab) must not commit an expired choice.
          if (online && !(lease && lease.remaining() > 0)) {
            scheduleExpiry();
            return false;
          }
          // Opening O/X is not a spend. Keep the visible verdict and its expiry
          // observer. A real expiry may withdraw timing, never change this batch.
          resumeAfterHidden = false;
          selected = receipt.action;
          if (!online) {
            if (checking) {
              cancelComparison();
              status = "unavailable";
              if (show) publish();
            }
            return true;
          }
          locked = true;
          selectedParent = online.result.certified.output.inputSha256;
          if (selectedParent) previous.parentHash = selectedParent;
          return true;
        },
        release() {
          if (!owns() || previous?.receipt !== receipt) return;
          selected = null;
          if (!locked) return;
          locked = false;
          selectedParent = undefined;
          delete previous.parentHash;
          // Nothing changes on screen unless the forecast expired in the
          // confirmation dialog. In that case restore the stock action and retry.
          if (!online && show) publish();
        },
      };
      previous = {
        receipt,
        batch: { input, basis, action },
        restartOnRepeat,
        ...(selectedParent ? { parentHash: selectedParent } : {}),
      };
      return { ...(online?.result ?? {}), input, inventory: receipt };
    }
    function publish() {
      if (owns() && show && !show(render(), online)) cleanup();
    }
    const initial = render();
    const initialStatus = status,
      initialLive = online;
    return {
      kind: "stock",
      result: initial,
      observe(update) {
        if (!owns()) return;
        if (document.hidden) visibility();
        show = update;
        if (online && !(lease && lease.remaining() > 0)) scheduleExpiry();
        else if (initialStatus !== status || initialLive !== online) publish();
        else if (online && !show(initial, online)) cleanup();
      },
    };
  }
  return {
    solve,
    invalidateSolve() {
      stop?.();
      previous = undefined;
      client?.invalidateSolve();
    },
    async dispose() {
      disposed = true;
      stop?.();
      previous = undefined;
      await client?.dispose();
    },
  };
}
