import { KIT_ORDER, REQUIRED_EXP, type SolverInput } from "../../shared/game.ts";
import { EDGES, encode, type StateId, TERMINAL } from "../certified/game.ts";
import type { Triple } from "../certified/types.ts";
import type { StockParent, StockReceipt } from "../hooks/stockTypes.ts";
import { message } from "../i18n/locale.tsx";
import type { ResultView, StockNotice } from "../ui-types.ts";
import { formatReadablePercent } from "../view-models/detailMetrics.ts";
import { makeOutcomePreview } from "../view-models/outcomePresentation.ts";
import { stockProbability } from "../view-models/stockProbability.ts";
import { buildRecommendedRunForKit } from "../wasm/rustProductView.ts";
import type { BGuardCurrent } from "./types.ts";

export const pieces = ({ stock }: SolverInput): Triple => [stock.blue, stock.purple, stock.yellow];
const state = ({ start }: SolverInput) => encode(start.grade, start.level, start.exp);
type Action = StockReceipt["action"];
export type Batch = { input: SolverInput; basis: Triple; action: Action };

/** Only an actual, feasible transition of the displayed batch can inherit initial inventory.
 * A free R15 -> SR5 conversion has the same encoded state, but is not another kit use. */
export function nextBasis(parent: Batch, input: SolverInput, change: StockParent["transition"]): Triple {
  const reject = (): never => {
    throw new Error("b_guard_stock_transition");
  };
  const before = pieces(parent.input),
    after = pieces(input);
  if (change !== "outcome") {
    const from = parent.input.start,
      to = input.start;
    if (!before.every((n, k) => n === after[k])) return reject();
    if (
      change === "conversion"
        ? from.grade === "R" && from.level === 15 && to.grade === "SR" && to.level === 5 && to.exp === 0
        : from.grade === to.grade && from.level === to.level && from.exp === to.exp
    )
      return parent.basis;
    return reject();
  }
  if (!parent.action) return reject();
  const { kit, run } = parent.action;
  const color = ({ blue: 0, purple: 1, yellow: 2 } as const)[kit];
  const used = (before[color] - after[color]) / 10;
  if (
    !Number.isSafeInteger(used) ||
    used < 1 ||
    used > run.count ||
    !before.every((n, k) => k === color || n === after[k])
  )
    return reject();
  const target = state(input);
  let sid: number = state(parent.input);
  for (let i = 1; i <= used; ++i) {
    if (sid === TERMINAL) return reject();
    const [p, great, normal]: readonly [number, number, number] = EDGES[sid as StateId][color];
    if (i === used && p > 0 && target === great && input.start.grade === run.success.grade)
      return parent.basis;
    if (p === 1000) return reject();
    sid = normal;
  }
  if (used !== run.count || target !== sid || input.start.grade !== run.fail.grade) return reject();
  return parent.basis;
}

export function inventoryAction(input: SolverInput, current: BGuardCurrent): Action {
  const { kit, uses } = current;
  if (
    !kit ||
    current.status !== "use_certified" ||
    input.start.level === 15 ||
    current.value.successP.numerator === "0"
  )
    return null;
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
  if (!run || run.count !== uses || uses > stockUses[kit]) throw new Error("b_guard_stock_batch");
  return { kit, run };
}

export function inventoryViews(
  input: SolverInput,
  current: BGuardCurrent,
  action: Action,
  status: StockNotice["status"],
  retry?: () => void,
  selectedBatch = false,
): StockReceipt["views"] {
  if (input.start.level === 15) {
    const done = input.start.grade === "SR";
    return {
      result: done
        ? { type: "callout", reason: "final_target", message: message("result.complete") }
        : { type: "convertRecommendation", reason: "r15_conversion" },
      detail: { type: "empty", message: message(done ? "detail.finalTarget" : "result.convertAvailable") },
    };
  }
  const p = stockProbability(current.value.successP);
  const result: ResultView = action
    ? {
        type: "recommendation",
        kit: action.kit,
        count: action.run.count,
        stockOnlyAction: true,
        conditionalAction: true,
        ...(selectedBatch ? { selectedBatch: true as const } : {}),
        ...(action.run.noGreatSuccessProbability === 0 ? { guaranteedGreatSuccess: true as const } : {}),
        ...(action.run.count > 1 ? { batchAction: true as const } : {}),
        failPreview: makeOutcomePreview(input.start, action.run.fail),
        successPreview: makeOutcomePreview(input.start, action.run.success),
      }
    : {
        type: "callout",
        reason: "certified_preserve",
        message: message(
          !KIT_ORDER.some((k) => input.stock[k] >= 10)
            ? "result.previewNoUsableKit"
            : p === "0%"
              ? "result.stockInsufficient"
              : "result.stockChoiceUnavailable",
        ),
      };
  return {
    result,
    detail: {
      type: "metrics",
      successProbability: p,
      greatSuccessProbability: action ? formatReadablePercent(action.run.greatSuccessProbability!, 1) : null,
      candidates: [],
      monteCarloRuns: 0,
      solverLabel: "Rust/WASM · B-Guard",
      waitingLabel: message(status === "checking" ? "detail.stock.pending" : "detail.stock.noTiming"),
      stockNotice: { status, certain: p === "100%", ...(retry ? { retry } : {}) },
    },
  };
}
