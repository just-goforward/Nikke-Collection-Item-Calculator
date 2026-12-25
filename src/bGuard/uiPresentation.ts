import { REQUIRED_EXP } from "../../shared/game";
import { GAME_DAY_MS, gameDayStartMs } from "../../shared/gameDay";
import { receiptDay } from "../../shared/receiptClock";
import { message } from "../i18n/locale";
import { adaptiveShell } from "../lib/rootCandidate";
import type { SolverInput } from "../types";
import type { DetailView, KitTiming, ResultView } from "../ui-types";
import { formatReadablePercent } from "../view-models/detailMetrics";
import { makeOutcomePreview } from "../view-models/outcomePresentation";
import { buildRecommendedRunForKit } from "../wasm/rustProductView";
import type { ServiceCertifiedResult, ServiceCertifiedSolveOutcome } from "../hooks/serviceCertifiedTypes";
import { B_GUARD_POLICY, bGuardConditionalAction, type BGuardOutput } from "./types";

const B_GUARD_UI_BATCH_LIMIT = 15;

export type BGuardCertifiedResult = Omit<ServiceCertifiedResult, "output"> & {
  output: BGuardOutput;
  waitAsOf?: string;
  waitArrivalAt?: string;
};

function lastWaitArrivalAt(
  asOfMs: number,
  waitDay: number,
  arrivalAts?: readonly string[],
): string | undefined {
  if (!Number.isFinite(asOfMs) || !arrivalAts?.length) return undefined;
  let latest = -Infinity;
  for (const at of arrivalAts) {
    const atMs = Date.parse(at);
    if (!Number.isFinite(atMs) || atMs <= asOfMs) continue;
    if (receiptDay(asOfMs, atMs) === waitDay && atMs > latest) latest = atMs;
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : undefined;
}

export function projectBGuardResult(
  input: SolverInput,
  output: BGuardOutput,
  final: boolean,
  asOf?: string,
  arrivalAts?: readonly string[],
): ServiceCertifiedSolveOutcome {
  let action: ServiceCertifiedResult["action"] = null;
  const stock: [number, number, number] = [input.stock.blue, input.stock.purple, input.stock.yellow];
  const choice = bGuardConditionalAction(output, input.start, stock, { final, batchLimit: B_GUARD_UI_BATCH_LIMIT });
  if (choice) {
    const { kit, uses } = choice;
    const stockUses = {
      blue: Math.floor(input.stock.blue / 10),
      purple: Math.floor(input.stock.purple / 10),
      yellow: Math.floor(input.stock.yellow / 10),
    };
    const run = buildRecommendedRunForKit(
      { ...input, stockUses, actualStockUses: stockUses, requiredExp: REQUIRED_EXP },
      () => kit,
      kit,
      uses,
    );
    if (!run || run.count !== uses) throw new Error("b_guard_ui_run_count_mismatch");
    action = { kit, run };
  }
  const baseCertified: BGuardCertifiedResult = { output, final, action, ...(asOf ? { waitAsOf: asOf } : {}) };
  const waitDay = bGuardWaitDays(baseCertified, output);
  const waitArrivalAt =
    waitDay !== undefined && typeof asOf === "string"
      ? lastWaitArrivalAt(Date.parse(asOf), waitDay, arrivalAts)
      : undefined;
  const certified: BGuardCertifiedResult = waitArrivalAt ? { ...baseCertified, waitArrivalAt } : baseCertified;
  return {
    kind: "service-certified",
    result: { input, certified: certified as unknown as ServiceCertifiedResult },
  };
}

function hasCompleteBGuardHorizon(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput): boolean {
  const completeRecords =
    output.records.length === 15 ||
    (output.earlyCertification !== undefined &&
      output.records.length >= 1 &&
      output.records.length <= 14 &&
      output.earlyCertification.certifiedThrough === output.records.length - 1 &&
      output.decision.horizon === 14);
  return (
    value.final &&
    output.status === "complete" &&
    output.reason === null &&
    output.accuracy.practical &&
    output.profile.policy === B_GUARD_POLICY &&
    completeRecords &&
    output.records.every((record, day) => record.day === day)
  );
}

function certifiedBGuardAdaptive(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput) {
  return !value.previewLegacyD0 && !value.interruption && hasCompleteBGuardHorizon(value, output)
    ? output.adaptive
    : undefined;
}

function adaptiveNonDateStatus(adaptive: BGuardOutput["adaptive"]) {
  const delta = adaptive?.delta;
  if (!adaptive || !delta || !Number.isFinite(delta.lower) || !Number.isFinite(delta.upper) || delta.lower > delta.upper) {
    return "comparisonUnavailable";
  }
  if (adaptive.actionable === "unresolved") return "benefitUncertain";
  if (adaptive.actionable === "no_material_wait") {
    if (adaptive.mathematical === "use_now") return "noBenefit";
    if (adaptive.mathematical === "wait") return "smallBenefit";
    return "noMaterialBenefit";
  }
  return "comparisonUnavailable";
}

/** Full-horizon certified WAIT only (adaptive when present, else probability-only H14). Prefix never promotes. */
export function bGuardWaitDays(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput): number | undefined {
  if (value.previewLegacyD0 || value.interruption || !hasCompleteBGuardHorizon(value, output)) {
    return undefined;
  }
  const adaptive = output.adaptive;
  if (adaptive !== undefined) {
    return adaptive.actionable === "wait" &&
      adaptive.mathematical === "wait" &&
      adaptive.nextDay !== null &&
      Number.isInteger(adaptive.nextDay) &&
      adaptive.nextDay >= 1 &&
      adaptive.nextDay <= 14
      ? adaptive.nextDay
      : undefined;
  }
  const decision = output.decision;
  return decision.status === "wait" &&
    decision.waitCertified &&
    decision.day !== null &&
    Number.isInteger(decision.day) &&
    decision.day >= 1 &&
    decision.day <= 14
    ? decision.day
    : undefined;
}

export function bGuardWaitAt(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput): string | undefined {
  const waitDay = bGuardWaitDays(value, output);
  if (waitDay === undefined) return undefined;
  const adaptiveNextAt = output.adaptive?.nextAt;
  if (typeof adaptiveNextAt === "string") {
    const parsedAdaptive = Date.parse(adaptiveNextAt);
    if (Number.isFinite(parsedAdaptive) && new Date(parsedAdaptive).toISOString() === adaptiveNextAt) {
      return adaptiveNextAt;
    }
  }
  const arrivalAt = "waitArrivalAt" in value ? value.waitArrivalAt : undefined;
  if (typeof arrivalAt === "string") {
    const parsedArrival = Date.parse(arrivalAt);
    if (Number.isFinite(parsedArrival)) return new Date(parsedArrival).toISOString();
  }
  const asOf = "waitAsOf" in value ? value.waitAsOf : undefined;
  if (typeof asOf !== "string") return undefined;
  const parsed = Date.parse(asOf);
  if (!Number.isFinite(parsed)) return undefined;
  return new Date(gameDayStartMs(parsed) + waitDay * GAME_DAY_MS).toISOString();
}

/** Preserve the difference between a usable batch, an uncertain comparison
 * and the next decision after receiving supplies. No new wait receipt is issued. */
function kitTiming(
  value: BGuardCertifiedResult | ServiceCertifiedResult,
  output: BGuardOutput,
  waitDay: number | undefined,
): KitTiming | undefined {
  if (!hasCompleteBGuardHorizon(value, output) || value.interruption || value.previewLegacyD0 ||
      !output.forecastIdentity || output.decision.horizon !== 14) return;
  const a = output.adaptive;
  // Legacy views may fall back to a game-day boundary. It is not a receipt.
  const at = a ? a.nextAt : "waitArrivalAt" in value ? value.waitArrivalAt : undefined;
  const asOf = "waitAsOf" in value ? value.waitAsOf : undefined;
  const clock = waitDay !== undefined && at && asOf && Number.isFinite(Date.parse(at)) &&
      receiptDay(Date.parse(asOf), Date.parse(at)) === waitDay && bGuardWaitAt(value, output) === at
    ? { arrival: at } : {};
  if (!a) return waitDay === undefined ? undefined : { kind: "singleDay", ...clock };
  const delta = a.delta;
  if (!delta || !Number.isFinite(delta.lower) || !Number.isFinite(delta.upper) || delta.lower > delta.upper) return;
  if (waitDay !== undefined) return { kind: "recheck", delta, ...clock };
  if (a.actionable === "unresolved") {
    return { kind: a.mathematical === "wait" ? "positive" : "uncertain", delta };
  }
  if (a.actionable !== "no_material_wait") return;
  const color = (a.mathematical === "use_now" ? a.firstKit : null) ?? a.practicalFirstKit;
  if (value.action && color === value.action.kit && a.practicalBatchUses === value.action.run.count) {
    const current = output.current;
    const p = current?.value.successP;
    const certainStock = current?.status === "use_certified" && current.kit === color &&
      current.uses === value.action.run.count && current.certification === "b_guard_exact_rational_v1" &&
      p?.numerator === "1" && p.denominator === "1" && delta.upper <= 0;
    return { kind: "now", delta, ...(certainStock ? { certainStock: true as const } : {}) };
  }
  return { kind: a.mathematical === "use_now" ? "noGain" : "small", delta };
}

function bGuardStopMessage(stop: string | undefined, followUp = false) {
  if (stop === "resource" || stop === "memory")
    return message(followUp ? "result.previewFollowUpResourceLimit" : "result.previewResourceLimit");
  if (stop === "deadline") return message(followUp ? "result.previewFollowUpDeadline" : "result.previewDeadline");
  return message(stop === "worker" ? "result.solverError" : "result.previewInterrupted");
}

function bGuardBaseViews(
  input: SolverInput,
  value: BGuardCertifiedResult | ServiceCertifiedResult,
  output: BGuardOutput,
): { result: ResultView; detail: DetailView } {
  const { action } = value;
  const solverLabel = value.previewLegacyD0
    ? "Rust/WASM · B-Guard D0"
    : value.interruption && output.records.length
      ? `Rust/WASM · B-Guard ${output.records.length === 1 ? "D0" : `D0–D${output.records.length - 1}`}`
      : output.adaptive !== undefined
        ? "Rust/WASM · B-Guard exact Current / adaptive H14"
        : "Rust/WASM · B-Guard exact Current / prob-only H14";
  if (output.status === "claim_required" || (output.status === "withheld" && !value.final)) {
    const explanation = message(
      output.status === "claim_required" ? "result.certifiedClaimRequired" : "result.certifiedForecastWithheld",
    );
    return {
      result: {
        type: "error",
        reason: output.status === "claim_required" ? "certified_claim_required" : "solver_failure",
        message: explanation,
      },
      detail: { type: "empty", message: explanation },
    };
  }
  if (output.status === "error" || !output.current) {
    const explanation = message("result.solverError");
    return {
      result: { type: "error", reason: "solver_failure", message: explanation },
      detail: { type: "empty", message: explanation },
    };
  }
  if (input.start.grade === "SR" && input.start.level === 15) {
    return {
      result: { type: "callout", reason: "final_target", message: message("result.complete") },
      detail: { type: "empty", message: message("result.complete") },
    };
  }
  if (!value.interruption && input.start.grade === "R" && input.start.level === 15) {
    return {
      result: { type: "convertRecommendation", reason: "r15_conversion" },
      detail: { type: "empty", message: message("result.convertAvailable") },
    };
  }
  if (!action) {
    const preserve = output.current.status === "preserve";
    const explanation = value.interruption
      ? bGuardStopMessage(value.interruption, value.followUp)
      : preserve
        ? message("result.certifiedPreserve")
        : message(
            Object.values(input.stock).some((pieces) => pieces >= 10)
              ? "result.previewActionUnavailable"
              : "result.previewNoUsableKit",
          );
    return {
      result: {
        type: "callout",
        reason: preserve ? "certified_preserve" : "adaptive_no_first_kit",
        message: explanation,
      },
      detail: {
        type: "metrics",
        successProbability: formatReadablePercent(output.current.value.display.successP, 2),
        greatSuccessProbability: null,
        candidates: [],
        monteCarloRuns: 0,
        solverLabel,
      },
    };
  }
  const adaptive = certifiedBGuardAdaptive(value, output);
  const provenKit =
    adaptive?.actionable === "no_material_wait"
      ? (adaptive.mathematical === "use_now" ? adaptive.firstKit : null) ?? adaptive.practicalFirstKit
      : null;
  const isCertifiedImmediate = adaptive
    ? provenKit === action.kit && adaptive.practicalBatchUses === action.run.count
    : output.decision.status === "use_now";
  return {
    result: {
      type: "recommendation",
      kit: action.kit,
      count: action.run.count,
      ...(value.final && output.status === "incomplete" && value.interruption
        ? { stockOnlyAction: true as const }
        : {}),
      ...(action.run.count > 1 ? { batchAction: true as const } : {}),
      ...(!isCertifiedImmediate ? { conditionalAction: true as const } : {}),
      failPreview: makeOutcomePreview(input.start, action.run.fail),
      successPreview: makeOutcomePreview(input.start, action.run.success),
    },
    detail: {
      type: "metrics",
      successProbability: formatReadablePercent(output.current.value.display.successP, 2),
      greatSuccessProbability: formatReadablePercent(action.run.greatSuccessProbability!, 1),
      candidates: [],
      monteCarloRuns: 0,
      solverLabel,
    },
  };
}

export function bGuardViews(
  input: SolverInput,
  value: BGuardCertifiedResult | ServiceCertifiedResult,
  output: BGuardOutput,
): { result: ResultView; detail: DetailView } {
  const views = bGuardBaseViews(input, value, output);
  const adaptive = certifiedBGuardAdaptive(value, output);
  const waitDay = bGuardWaitDays(value, output);
  const waitAt = bGuardWaitAt(value, output);
  const legacyD0 = value.previewLegacyD0 === true;
  const partial =
    !!output.current &&
    output.status === "incomplete" &&
    (value.interruption === "resource" || value.interruption === "memory" || value.interruption === "deadline") &&
    output.records.length > 0 &&
    output.records.every((row, day) => row.day === day);

  const status =
    output.status === "error"
      ? "error"
      : output.status === "claim_required"
        ? "claim"
        : legacyD0
          ? "d0Only"
          : output.status === "withheld"
            ? "withheld"
            : !output.current
              ? "error"
              : output.current.status === "complete"
                ? "complete"
                : partial || !value.final || output.status === "incomplete"
                  ? "incomplete"
                  : waitDay !== undefined
                    ? "date"
                    : adaptive !== undefined
                      ? adaptiveNonDateStatus(adaptive)
                      : output.decision.status === "use_now"
                        ? "noMaterialBenefit"
                        : output.decision.status === "no_action"
                          ? output.current.status === "preserve"
                            ? "preserve"
                            : "unavailable"
                          : output.decision.status === "unresolved"
                            ? "unresolved"
                            : "comparisonUnavailable";

  if (views.detail.type === "metrics" && status === "date" && waitDay !== undefined) {
    views.detail.waitingLabel = message("detail.wait.nextSupply");
    views.detail.recommendedWaitDays = waitDay;
    if (waitAt !== undefined) views.detail.recommendedWaitAt = waitAt;
  } else if (views.detail.type !== "loading" && status !== "date") {
    views.detail = { ...views.detail, waitingLabel: message(`detail.wait.${status}`) };
  }

  if (
    adaptiveShell &&
    (value.final || partial) &&
    (!legacyD0 || (output.status === "withheld" && output.reason === "legacy_current_only"))
  ) {
    const current = output.current;
    const records = output.records;
    const ordered = records.length <= 15 && records.every((record, day) => record.day === day);
    const timing = views.detail.type === "metrics" ? kitTiming(value, output, waitDay) : undefined;
    const comparison = value.timingComparison;
    if (timing && comparison && !value.retainedPhysical &&
        (comparison.kind === "supply" ? timing.kind === "positive" || timing.kind === "recheck"
          : timing.kind === "uncertain" && value.action?.kit === comparison.kit && value.action.run.count === comparison.count)) {
      timing.comparison = comparison;
    }
    views.detail.previewEvidence = {
      ...(timing ? { kitTiming: timing } : {}),
      ...(partial
        ? {
            prefixMetrics: records.map(({ day, p }) => ({
              day,
              probability: [p.lower, p.upper] as [number, number],
              pieces: [0, 0] as [number, number],
            })),
          }
        : {}),
      ...(value.previewConditional ? { conditional: true as const } : {}),
      ...(legacyD0 ? { legacyD0: true as const } : {}),
      ...(legacyD0 && value.supplyStatus ? { supplyStatus: value.supplyStatus } : {}),
      action:
        (!partial || value.final) && current?.status === "use_certified" && current.kit
          ? {
              kit: current.kit,
              count: current.uses,
              tied: (["blue", "purple", "yellow"] as const).filter(
                (kit, index) => kit !== current.kit && (current.optimalActionMask & (1 << index)) !== 0,
              ),
              probability: formatReadablePercent(current.value.display.successP, 2),
              pieces: current.value.display.expectedTotalConsumptionC,
            }
          : null,
      lastDay:
        ordered && records.length
          ? output.status === "complete" && output.earlyCertification
            ? output.decision.horizon
            : records[records.length - 1]!.day
          : null,
      complete:
        !partial &&
        (status === "date" ||
          status === "noBenefit" ||
          status === "smallBenefit" ||
          status === "noMaterialBenefit" ||
          status === "preserve" ||
          status === "complete"),
      ...(partial && output.prefixDecision?.scope === "prefix-only" ? { prefixComparison: true as const } : {}),
      ...(status === "comparisonUnavailable"
        ? { comparison: "unavailable" as const }
        : status === "unresolved" || status === "benefitUncertain"
          ? { comparison: "bounded" as const }
          : {}),
      withheld: output.status === "withheld" || output.status === "claim_required",
      source: [
        output.forecastIdentity?.forecastId,
        output.forecastIdentity?.snapshotRevision,
        value.previewSourceStatus,
      ]
        .filter(Boolean)
        .join(" · "),
      reason: value.interruption ?? output.reason,
    };
    if (!legacyD0) views.detail.previewTimedSupply = value.previewTimedSupply ?? null;
  }

  return views;
}
