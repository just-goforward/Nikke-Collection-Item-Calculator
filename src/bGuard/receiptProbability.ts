import { receiptDay } from "../../shared/receiptClock";
import { futureEvents } from "../certified/events";
import { encode } from "../certified/game";
import { down, up } from "../serviceH14/numeric";
import { plusLo, solveProbabilityGrid, timesLo } from "./earlyCertification";
import type { BGuardInput } from "./types";

type Reward = readonly [blue: number, purple: number, yellow: number, massTicks: number];
export type ReceiptTables = { dispatch: readonly Reward[]; shop: readonly Reward[] };
const SCALE = 2 ** 40;
const EMPTY: Reward = [0, 0, 0, SCALE];
const WEEKLY: Reward = [10, 10, 0, SCALE];

// The yellow-only shortcut proves WAIT without opening a future probability row.
// Project just the first receipt for display. It cannot affect the solver's decision.
export function firstReceiptProbability(
  input: BGuardInput, at: string, today: { lower: number; upper: number },
  tables: ReceiptTables, deadline: number,
) {
  const { stock: [b, p, y], snapshot } = input;
  if (!input.previewJoint || input.cohortWeights || snapshot.version !== "certified-daily-v4" ||
      snapshot.futureLawSemantics !== "independent_given_cohort-v1" ||
      input.grade !== "R" || input.level < 10 || input.level > 14 || b >= 10 || p >= 10 || y < 10 || y >= 100) return;
  const ids = new Set(["dispatch-board-v1", "regular-box-v1", "box-ii-v1"]);
  for (const law of snapshot.laws) {
    if (!ids.delete(law.id) || law.modelVersion !== "documented-physical-supply-v2" ||
        law.kind !== (law.id === "dispatch-board-v1" ? "dispatch" : "box") ||
        "outcomes" in law || "outcomesByCohort" in law) return;
  }
  if (ids.size) return;
  const now = Date.parse(input.asOf);
  const first = futureEvents(input).filter(e => receiptDay(now, Date.parse(e.at)) === 1);
  let dispatch = false, extra: readonly Reward[] | undefined;
  for (const e of first) {
    if (e.at !== at || e.status !== "confirmed" || e.refs.length !== 1) return;
    const { lawId, count } = e.refs[0]!;
    if (!dispatch && e.kind === "dispatch" && lawId === "dispatch-board-v1" && count === 1) dispatch = true;
    else if (!extra && e.kind === "shop" && lawId === "box-ii-v1" && count === 5) extra = tables.shop;
    else if (!extra && e.kind === "weekly-kits" && lawId === "deterministic:10,10,0" && count === 1) extra = [WEEKLY];
    else return;
  }
  if (!dispatch) return;
  extra ??= [EMPTY];

  const check = () => {
    if (!(performance.now() < deadline)) throw new Error("receipt_estimate_deadline");
  };
  const units = (k: 0 | 1 | 2) => {
    const max = (rows: readonly Reward[]) => rows.reduce((v, r) => Math.max(v, r[k]), 0);
    return Math.floor((input.stock[k] + max(tables.dispatch) + max(extra)) / 10);
  };
  check();
  const grid = solveProbabilityGrid(encode(input.grade, input.level, input.exp), [units(0), units(1), units(2)], {
    check, reserve(bytes) { if (bytes > 96 * 1024) throw new Error("receipt_estimate_budget"); }, release() {},
  });
  const currentIndex = Math.floor(y / 10);
  if (!grid || grid.lo[currentIndex]! > today.upper || grid.hi[currentIndex]! < today.lower) return;
  // Floor only after adding all pieces. Sum lower bounds for success and failure
  // separately so all omitted mass and rounding remain inside the interval.
  let success = 0, failure = 0;
  for (const [x0, x1, x2, ticks] of extra) {
    check();
    for (const [d0, d1, d2, mass] of tables.dispatch) {
      const i = Math.floor((b + x0 + d0) / 10) * grid.s1 +
        Math.floor((p + x1 + d1) / 10) * grid.s2 + Math.floor((y + x2 + d2) / 10);
      const weight = timesLo(ticks / SCALE, mass / SCALE);
      success = plusLo(success, timesLo(weight, grid.lo[i]!));
      failure = plusLo(failure, timesLo(weight, Math.max(0, down(1 - grid.hi[i]!))));
    }
  }
  check();
  return { lower: success, upper: Math.min(1, up(1 - failure)) };
}
