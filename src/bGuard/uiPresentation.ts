import { KIT_ORDER, REQUIRED_EXP } from "../../shared/game";
import { message } from "../i18n/locale";
import { adaptiveShell } from "../lib/rootCandidate";
import type { SolverInput } from "../types";
import type { DetailView, ResultView } from "../ui-types";
import { formatReadablePercent } from "../view-models/detailMetrics";
import { makeOutcomePreview } from "../view-models/outcomePresentation";
import { buildRecommendedRunForKit } from "../wasm/rustProductView";
import type { ServiceCertifiedResult, ServiceCertifiedSolveOutcome } from "../hooks/serviceCertifiedTypes";
import { B_GUARD_POLICY, type BGuardOutput } from "./types";

const B_GUARD_UI_BATCH_LIMIT = 15;

export type BGuardCertifiedResult = Omit<ServiceCertifiedResult, "output"> & { output: BGuardOutput };

export function projectBGuardResult(
  input: SolverInput,
  output: BGuardOutput,
  final: boolean,
): ServiceCertifiedSolveOutcome {
  let action: ServiceCertifiedResult["action"] = null;
  const current = output.current;
  if (
    final &&
    output.profile.policy === B_GUARD_POLICY &&
    current?.status === "use_certified" &&
    current.kit &&
    input.start.level < 15
  ) {
    const kit = current.kit;
    const uses = current.uses;
    const index = KIT_ORDER.indexOf(kit);
    const stock = [input.stock.blue, input.stock.purple, input.stock.yellow];
    if (
      !Number.isSafeInteger(uses) ||
      uses < 1 ||
      uses > B_GUARD_UI_BATCH_LIMIT ||
      current.pieces !== 10 * uses ||
      index < 0 ||
      !(current.optimalActionMask & (1 << index)) ||
      stock[index]! < 10 * uses
    ) {
      throw new Error("b_guard_ui_action_contract");
    }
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
  const certified: BGuardCertifiedResult = { output, final, action };
  return {
    kind: "service-certified",
    result: { input, certified: certified as unknown as ServiceCertifiedResult },
  };
}

function hasCompleteBGuardHorizon(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput): boolean {
  return (
    value.final &&
    output.status === "complete" &&
    output.reason === null &&
    output.accuracy.practical &&
    output.profile.policy === B_GUARD_POLICY &&
    output.records.length === 15 &&
    output.records.every((record, day) => record.day === day)
  );
}

/** Full-horizon certified probability-only H14 WAIT only. Prefix evidence never promotes. */
export function bGuardWaitDays(value: BGuardCertifiedResult | ServiceCertifiedResult, output: BGuardOutput): number | undefined {
  if (value.previewLegacyD0 || value.interruption || !hasCompleteBGuardHorizon(value, output)) {
    return undefined;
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
  return {
    result: {
      type: "recommendation",
      kit: action.kit,
      count: action.run.count,
      ...(value.final && output.status === "incomplete" && value.interruption
        ? { stockOnlyAction: true as const }
        : {}),
      ...(action.run.count > 1 ? { batchAction: true as const } : {}),
      ...(output.decision.status !== "use_now" ? { conditionalAction: true as const } : {}),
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
  const waitDay = bGuardWaitDays(value, output);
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
    views.detail.previewEvidence = {
      ...(partial
        ? {
            prefixMetrics: records.map(({ day, p }) => ({
              day,
              probability: [p.lower, p.upper] as [number, number],
              pieces: [0, 0] as [number, number],
            })),
          }
        : {}),
      ...(legacyD0 ? { legacyD0: true as const } : {}),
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
      lastDay: ordered && records.length ? records[records.length - 1]!.day : null,
      complete:
        !partial &&
        (status === "date" || status === "noMaterialBenefit" || status === "preserve" || status === "complete"),
      ...(partial && output.prefixDecision?.scope === "prefix-only" ? { prefixComparison: true as const } : {}),
      ...(status === "comparisonUnavailable"
        ? { comparison: "unavailable" as const }
        : status === "unresolved"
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
