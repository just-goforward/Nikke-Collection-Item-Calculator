import { GAME_DAY_MS, gameDayStartMs } from "../../shared/gameDay";
import { receiptDay } from "../../shared/receiptClock";
import type { ServiceCertifiedResult } from "../hooks/serviceCertifiedTypes";
import type { TimingComparison } from "../ui-types";
import type { BGuardInput, BGuardOutput } from "./types";
import { firstReceiptProbability, type ReceiptTables } from "./receiptProbability";

type Interval = { lower: number; upper: number };
function narrow(p: Interval | undefined): p is Interval {
  return !!p && p.lower >= 0 && p.upper <= 1 && p.lower <= p.upper && p.upper - p.lower < 0.00001;
}

const midpoint = (p: Interval) => (p.lower + p.upper) / 2;

// The current day's rewards are assumed to be in entered stock. Never add them again.
// A partial or overlapping raid calendar cannot establish the day 7 comparison.
function raidDeadline(input: BGuardInput, now: number): number | null | undefined {
  const reset = gameDayStartMs(now);
  const solo = input.snapshot.events.filter(e => e.kind === "solo" &&
    Date.parse(e.at) >= reset && Date.parse(e.at) < reset + 5 * GAME_DAY_MS);
  if (!solo.some(e => e.dayNumber === 3 && Date.parse(e.at) < reset + GAME_DAY_MS)) return;
  const round = solo[0]?.round;
  if (!input.previewJoint || input.snapshot.version !== "certified-daily-v4" ||
      !Number.isSafeInteger(round) || !round || solo.length !== 5) return null;
  for (let i = 0; i < solo.length; i++) {
    const e = solo[i]!;
    if (e.round !== round || e.dayNumber !== 3 + i || e.status !== "confirmed" || e.cancelled ||
        Date.parse(e.at) !== reset + i * GAME_DAY_MS || !e.refs.some(r => r.count > 0) ||
        input.receivedEventIds?.includes(e.id)) return null;
  }
  return reset + 4 * GAME_DAY_MS;
}

/** Run only on the client's validated final result. No forecast, policy or recommendation changes. */
export function compareKitTiming(
  input: BGuardInput,
  output: BGuardOutput,
  result: Pick<ServiceCertifiedResult, "action" | "final" | "interruption" | "previewLegacyD0" | "retainedPhysical" | "previewTimedSupply">,
  tables?: ReceiptTables,
  deadline = 0,
): TimingComparison | undefined {
  const { action, previewTimedSupply: supply } = result;
  const { adaptive, current, records } = output;
  if (!result.final || result.interruption || result.retainedPhysical || result.previewLegacyD0 ||
      input.legacyD0 || !input.computeWaiting || input.forecastSource || !input.forecastPublication?.artifact ||
      !supply || supply.asOf !== input.asOf || input.snapshot.asOf !== input.asOf ||
      !output.forecastIdentity || output.status !== "complete" || output.reason !== null ||
      !output.accuracy.practical || output.decision.horizon !== 14 ||
      !current || current.certification !== "b_guard_exact_rational_v1" || current.status === "complete" ||
      current.value.successP.numerator === current.value.successP.denominator ||
      !adaptive || adaptive.actionable === "no_material_wait" || !adaptive.nextAt || !adaptive.nextDay) return;

  const batch = adaptive.actionable === "unresolved" && adaptive.mathematical === "unresolved";
  if (!batch && adaptive.mathematical !== "wait") return;
  const now = Date.parse(input.asOf);
  const first = supply.arrivals[0];
  if (!Number.isFinite(now) || !first || first.at !== adaptive.nextAt ||
      receiptDay(now, Date.parse(first.at)) !== adaptive.nextDay || adaptive.nextDay < 1 || adaptive.nextDay > 14) return;
  const raid = batch ? raidDeadline(input, now) : undefined;
  if (raid === null) return;
  const day = raid === undefined ? adaptive.nextDay : receiptDay(now, raid);
  // A probability row covers every receipt up to its 24-hour cutoff. The first
  // receipt may prompt a recheck before the last receipt in that same row.
  const arrivals = supply.arrivals.filter(e => receiptDay(now, Date.parse(e.at)) <= day);
  const at = arrivals.at(-1)?.at;
  if (!at || receiptDay(now, Date.parse(at)) !== day) return;
  if (raid !== undefined && (day !== 4 || arrivals.length !== 4 ||
      arrivals.some((e, i) => Date.parse(e.at) !== raid - (3 - i) * GAME_DAY_MS))) return;
  const row = records[day];
  const today = records[0];
  if (!today || today.day !== 0 || !narrow(today.p) || (row && row.day !== day)) return;
  if (!batch) {
    // Never re-label the time-adjusted adaptive delta as a probability change.
    const future = !row && day === 1 && tables && records.length === 1 &&
        output.earlyCertification?.kind === "adaptive_d0_bound" && adaptive.actionable === "wait"
      ? firstReceiptProbability(input, at, today.p, tables, deadline)
      : row?.p;
    if (!narrow(future) || future.lower < today.p.upper) return;
    return { kind: "supply", at, current: midpoint(today.p), saved: midpoint(future),
      tinyGain: future.upper - today.p.lower < 0.0001 };
  }

  if (!row || !narrow(row.p) || row.p.upper < today.p.lower) return;
  const saved = midpoint(row.p);
  const evidence = row.batchEvidence;
  if (!action || current.status !== "use_certified" || !evidence || evidence.day !== day ||
      evidence.prefixKey !== row.prefixKey || current.kit !== action.kit || evidence.kit !== action.kit ||
      evidence.uses !== current.uses || current.uses !== action.run.count || current.pieces !== 10 * current.uses ||
      !narrow(evidence.mean) || evidence.mean.upper > row.p.lower) return;
  const { kit, run } = action;
  const index = (["blue", "purple", "yellow"] as const).indexOf(kit);
  if (index < 0 || !(current.optimalActionMask & (1 << index)) || !Number.isSafeInteger(run.count) ||
      run.count < 1 || run.count > 15 || input.stock[index]! < current.pieces) return;
  const great = run.greatSuccessProbability, normal = run.noGreatSuccessProbability;
  if (great === undefined || normal === undefined || !(great >= 0 && normal >= 0) ||
      Math.abs(great + normal - 1) > 1e-12) return;
  const finished = (s: typeof run.success) => s.grade === "SR" && s.level === 15;
  const immediate = (finished(run.success) ? great : 0) + (finished(run.fail) ? normal : 0);
  // mean is the expected difference for exactly this forced batch with the
  // same remaining supply in both scenarios. The two rates are rounded independently.
  const started = saved - midpoint(evidence.mean);
  if (immediate > today.p.upper + 1e-12 || started + 0.00001 < immediate) return;
  return { kind: "batch", at, solo: raid !== undefined, kit, count: run.count, immediate, saved, started,
    gapUpper: evidence.mean.upper };
}
