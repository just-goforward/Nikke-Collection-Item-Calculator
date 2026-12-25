import { BOX_LAWS, DISPATCH_CLASSES } from '../../shared/certifiedSupplyLaws.ts';
import { stoppingUpper, openingCalendarAtStart } from './timing/stoppingUpper.ts';
import { blueOpeningInterval } from './timing/blueOpening.ts';
import { yellowOpeningInterval } from './timing/yellowOpening.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { ONE, ZERO, add, cmp, fromBinary64, fromWire, mul, q, qInterval, sub, type Q } from '../../shared/certifiedRational.ts';
import { EDGES, TERMINAL, encode, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { certifiedPrefixCount, classifyAdaptiveDelta } from '../serviceH14/adaptiveDecision.ts';
import { exchangeUpper } from '../serviceH14/adaptiveExchange.ts';
import { AdaptiveSourceUnavailable, createAdaptiveSource } from '../serviceH14/adaptiveSource.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { isCertifiedPrefixStop } from '../serviceH14/source.ts';
import type { AdaptiveDecision } from '../serviceH14/types.ts';
import { tailBoundsForEarlyCertification } from './earlyCertification.ts';
import { certifyCurrentTiming, type ShiftedBatchBound } from './shiftedBatch.ts';
import { computeRescueLowerWitness, type ForcedBatchStep, type RescueLowerWitness } from './rescueWitness.ts';
import type { BGuardCurrent, BGuardEarlyCertification, BGuardH14Date, BGuardInput } from './types.ts';

const LAMBDA = q(1, 400);
const KITS = ['blue', 'purple', 'yellow'] as const;
const maxQ = (a: Q, b: Q) => (cmp(a, b) >= 0 ? a : b);
const minQ = (a: Q, b: Q) => (cmp(a, b) <= 0 ? a : b);

// Before SR9 the distribution-independent exchange bound is very loose.
// An exhaustive test checks all 420 × 3 entries against 1/8. This is only a
// work filter. No precomputed value enters a proof. Leaving out an upper
// bound can only widen the interval, even if the game model changes later.
export function exchangeCanTighten(sid: StateId, upper: number): boolean {
  return upper > 0 && (sid >= 420 || upper > 1 / 8);
}

/** With exact success one, today's certified action attains the maximum
 * utility already. All future probabilities are exactly one. Neither a rescue
 * path nor a stronger continuation can improve the lower bound. A rounded
 * percentage or the near-one threshold alone is insufficient. */
export function guaranteedCurrentBatch(
  early: BGuardEarlyCertification | undefined, current: BGuardCurrent, p0: Q,
  curKit: KitIndex | null, steps: number,
): boolean {
  return early?.kind === 'p0_ceiling' && current.status === 'use_certified' && p0.n === p0.d &&
    curKit !== null && steps > 0 && steps === current.uses;
}

type Epoch = { day: number; elapsed: Q };
export type BGuardShiftMemo = { value?: ShiftedBatchBound | null };

export function buildAdaptiveTollSchedule(
  asOfMs: number,
  rawEpochs: readonly { day: number; at: number }[],
  horizon: number,
): { epochs: Epoch[]; firstDay: number; firstDelay: Q; attained: Q[]; tollHiByDay: number[] } {
  const epochs = rawEpochs.map(({ day, at }) => ({ day, elapsed: q(at - asOfMs, GAME_DAY_MS) }));
  const firstDay = epochs[0]!.day;
  const firstDelay = epochs[0]!.elapsed;
  const attained: Q[] = Array(horizon + 1).fill(ZERO);
  for (const epoch of epochs) attained[epoch.day] = epoch.elapsed;
  for (let d = 1; d <= horizon; d++) if (!attained[d]!.n) attained[d] = attained[d - 1]!;
  const tollHiByDay: number[] = Array(horizon + 1).fill(0);
  for (let d = firstDay; d <= horizon; d++) {
    tollHiByDay[d] = qInterval(mul(LAMBDA, attained[d]!)).hi;
  }
  return { epochs, firstDay, firstDelay, attained, tollHiByDay };
}

export function buildForcedBatchPath(
  sid: StateId,
  exp: number,
  stock: Triple,
  current: BGuardCurrent,
  batchLimit: number | undefined,
): { curKitIndex: KitIndex | null; batchPath: ForcedBatchStep[] } {
  const kit = current.kit;
  const batchPath: ForcedBatchStep[] = [];
  if (kit === null) return { curKitIndex: null, batchPath };
  const k = KITS.indexOf(kit) as KitIndex;
  if (stock[k] < 10) return { curKitIndex: null, batchPath };
  let s: StateId = sid;
  const cap = Math.min(current.uses, batchLimit ?? 10, Math.floor(stock[k] / 10));
  const nextLevel = sid - exp / 100 + (sid < 150 ? 10 : 30);
  for (let step = 0; step < cap;) {
    const edge = EDGES[s][k];
    batchPath.push({ state: s, edge });
    step++;
    if (edge[0] === 1000 || edge[2] >= nextLevel) break;
    s = edge[2] as StateId;
  }
  if (batchPath.length < 1) throw new Error('adaptive_invalid_path');
  return { curKitIndex: k, batchPath };
}

function ceiling(rows: Q[], epochs: Epoch[], wait: boolean, budget: CertifiedEvidenceBudget): Q {
  const p = rows.at(-1)!;
  let delay = ZERO;
  let previous = ZERO;
  let upper = rows[0]!;
  for (const [i, epoch] of epochs.entries()) {
    budget.check();
    const crossing = wait && i === 0 ? ONE : maxQ(ZERO, sub(p, upper));
    delay = add(delay, mul(sub(epoch.elapsed, previous), crossing));
    previous = epoch.elapsed;
    upper = rows[epoch.day]!;
  }
  return sub(p, mul(LAMBDA, delay));
}

export function isCertifiedEarlyAdaptive(
  adaptive: AdaptiveDecision | undefined,
  current: BGuardCurrent,
): boolean {
  if (!adaptive) return false;
  if (adaptive.actionable === 'wait' && adaptive.mathematical === 'wait' && adaptive.nextDay !== null) return true;
  if (adaptive.actionable === 'no_material_wait') {
    if (current.status === 'preserve') return true;
    const chosen = (adaptive.mathematical === 'use_now' ? adaptive.firstKit : null) ?? adaptive.practicalFirstKit;
    return chosen !== null && adaptive.practicalBatchUses >= 1;
  }
  return false;
}

export function bGuardAdaptiveDecision(
  input: BGuardInput,
  admission: ServiceH14Admission,
  records: readonly BGuardH14Date[],
  current: BGuardCurrent | null,
  budget: CertifiedEvidenceBudget,
  options: {
    early?: BGuardEarlyCertification | undefined;
    usePortable?: boolean;
    /** Only the early decision test will consume an inconclusive interval. */
    probe?: boolean;
    exchangeCache?: Map<number, number> | undefined;
    rescueCache?: Map<string, RescueLowerWitness | null> | undefined;
    shiftMemo?: BGuardShiftMemo | undefined;
  } = {},
): AdaptiveDecision | undefined {
  const { early, usePortable = false, exchangeCache, rescueCache } = options;
  const fullByEarly = early !== undefined && records.length >= 1 && records.length <= 14 &&
    early.certifiedThrough === records.length - 1;
  if (!fullByEarly && records.length !== 15) return undefined;
  return scoreBGuardWindow(input, admission, records, current, budget, 14, early, usePortable, exchangeCache, rescueCache, options.probe, options.shiftMemo);
}

export function bGuardAdaptivePrefixDecision(
  input: BGuardInput,
  admission: ServiceH14Admission,
  records: readonly BGuardH14Date[],
  current: BGuardCurrent | null,
  reason: string | null,
  budget: CertifiedEvidenceBudget,
  exchangeCache?: Map<number, number>,
  rescueCache?: Map<string, RescueLowerWitness | null>,
): { horizon: number; verdict: AdaptiveDecision } | undefined {
  const horizon = records.length - 1;
  if (!isCertifiedPrefixStop(reason) || horizon < 1 || horizon >= 14) return undefined;
  const verdict = scoreBGuardWindow(input, admission, records, current, budget, horizon, undefined, false, exchangeCache, rescueCache);
  return verdict ? { horizon, verdict } : undefined;
}

function scoreBGuardWindow(
  input: BGuardInput,
  admission: ServiceH14Admission,
  records: readonly BGuardH14Date[],
  current: BGuardCurrent | null,
  budget: CertifiedEvidenceBudget,
  horizon: number,
  early: BGuardEarlyCertification | undefined,
  usePortable: boolean,
  exchangeCache?: Map<number, number>,
  rescueCache?: Map<string, RescueLowerWitness | null>,
  probe = false,
  shiftMemo?: BGuardShiftMemo,
): AdaptiveDecision | undefined {
  const through = records.length - 1;
  if (
    !current ||
    current.status === 'complete' ||
    !input.stock.some(p => p >= 10) ||
    records.some((r, d) => r.day !== d || r.prefixKey !== admission.plan.dates[d]?.prefixKey) ||
    (early !== undefined && (horizon !== 14 || early.certifiedThrough !== through)) ||
    (early === undefined && through !== horizon)
  ) return undefined;

  const kit = current.kit;
  let source: ReturnType<typeof createAdaptiveSource>;
  try {
    source = createAdaptiveSource(input, admission, budget, horizon);
  } catch (error) {
    if (error instanceof AdaptiveSourceUnavailable) return undefined;
    throw error;
  }
  try {
    const first = source.epochs[0];
    if (!first) return undefined;
    const { epochs, firstDay, firstDelay, attained, tollHiByDay } = buildAdaptiveTollSchedule(
      Date.parse(input.asOf), source.epochs, horizon,
    );

    const p0 = fromWire(current.value.successP);
    const lowerP: Q[] = [p0];
    const upperP: Q[] = [p0];
    for (let d = 1; d <= through; d++) {
      const row = records[d]!;
      lowerP.push(fromBinary64(row.p.lower));
      upperP.push(fromBinary64(row.p.upper));
    }
    if (early !== undefined) {
      const tail = tailBoundsForEarlyCertification(early, p0);
      for (const row of tail) {
        lowerP.push(row.exactP ?? fromBinary64(row.lower));
        upperP.push(row.exactP ?? fromBinary64(row.upper));
      }
    }
    if (lowerP.length !== horizon + 1 || upperP.length !== horizon + 1) throw new Error('b_guard_adaptive_horizon');

    const sid = encode(input.grade, input.level, input.exp) as StateId;
    const lastLevel = input.grade === 'SR' && input.level === 14;
    let waitLo = sub(ZERO, mul(firstDelay, LAMBDA));
    let waitHi = ceiling(upperP, epochs, true, budget);
    for (let d = firstDay; d <= horizon; d++) {
      waitLo = maxQ(waitLo, sub(lowerP[d]!, mul(LAMBDA, attained[d]!)));
    }

    // A stopping correction requires every day of this exact admitted
    // calendar. It cannot turn an incomplete result into a recommendation.
    const calendarEvidence = () => ({
      sid, stock: input.stock, plan: admission.plan, records, epochs: source.epochs,
      asOfMs: Date.parse(input.asOf), model: { edges: EDGES, dispatch: DISPATCH_CLASSES, boxes: BOX_LAWS },
      budget, priors: admission.priors,
    });
    const timing = !early && horizon === 14 && GAME_DAY_MS === 86_400_000
      ? stoppingUpper(calendarEvidence()) : undefined;
    if (timing) waitHi = minQ(waitHi, fromBinary64(timing.waitUpper));
    const blue = (sid === 0 || sid === 150) && current.status === 'preserve'
      ? blueOpeningInterval(calendarEvidence(), current, horizon, early) : undefined;
    if (horizon === 14 && early?.kind === 'adaptive_d0_bound' && GAME_DAY_MS === 86_400_000 &&
        (blue || (sid >= 100 && sid < 150 && input.stock[0] < 10 && input.stock[1] < 10))) {
      const schedule = !blue ? openingCalendarAtStart(calendarEvidence()) : undefined;
      const interval = blue ?? (schedule && yellowOpeningInterval(schedule, sid, input.stock, admission.priors, current));
      if (interval !== undefined) {
        const lower = fromBinary64(interval.lower);
        const upper = minQ(fromBinary64(interval.upper), sub(sub(ONE, mul(firstDelay, LAMBDA)), p0));
        if (cmp(lower, upper) > 0) throw new Error('adaptive_invalid_timing_bounds');
        return {
          ...classifyAdaptiveDelta(lower, upper), firstKit: null, practicalFirstKit: null, practicalBatchUses: 0,
          nextDay: first.day, nextAt: new Date(first.at).toISOString(),
          delta: { lower: qInterval(lower).lo, upper: qInterval(upper).hi },
        };
      }
    }

    const { curKitIndex, batchPath } = buildForcedBatchPath(sid, input.exp, input.stock, current, input.batchLimit);

    let rescue: RescueLowerWitness | null = null;
    if (!lastLevel && !guaranteedCurrentBatch(early, current, p0, curKitIndex, batchPath.length)) {
      const rescueKey = `${horizon}:${firstDay}:${curKitIndex ?? 'none'}:${batchPath.length}`;
      if (rescueCache?.has(rescueKey)) {
        rescue = rescueCache.get(rescueKey) ?? null;
      } else {
        rescue = computeRescueLowerWitness(
          sid, input.stock, admission.plan, admission.priors, horizon, firstDay,
          tollHiByDay, curKitIndex, batchPath, budget,
        );
        rescueCache?.set(rescueKey, rescue);
      }
    }

    const candidates = KITS.flatMap((color, k) => {
      if (input.stock[k]! < 10) return [];
      const u = upperP.slice();
      const [rate, g, n] = EDGES[sid][k as 0 | 1 | 2];
      let remain = q(1000 - (g === TERMINAL ? rate : 0) - (n === TERMINAL ? 1000 - rate : 0), 1000);
      let lower = sub(ONE, remain);
      let limit = 1;
      if (color === kit) {
        let normalMass = ONE;
        let earlySuccess = ZERO;
        limit = batchPath.length;
        for (const step of batchPath) {
          const [p, great, normal] = step.edge;
          if (great === TERMINAL) earlySuccess = add(earlySuccess, mul(normalMass, q(p, 1000)));
          normalMass = mul(normalMass, q(1000 - p, 1000));
          if (normal === TERMINAL) earlySuccess = add(earlySuccess, normalMass);
        }
        remain = sub(ONE, earlySuccess);
        lower = maxQ(earlySuccess, p0);
        for (let d = 1; d <= through; d++) {
          const row = records[d]!;
          const b = row.batchEvidence;
          if (!b || b.day !== d || b.kit !== kit || b.uses !== current.uses || b.prefixKey !== row.prefixKey) {
            throw new Error('adaptive_missing_forced_evidence');
          }
          const forced = maxQ(ZERO, sub(fromBinary64(row.p.lower), fromBinary64(b.mean.upper)));
          lower = maxQ(lower, sub(forced, mul(mul(LAMBDA, attained[d]!), remain)));
          if (b.uses === 1) u[d] = sub(u[d]!, fromBinary64(b.mean.lower));
        }
      }
      let hi = ceiling(u, epochs, false, budget);
      if (usePortable && admission.portableToll) {
        const proof = admission.portableToll(sid, input.stock, k, limit, () => budget.check());
        if (proof && 'lower' in proof) {
          lower = maxQ(lower, fromBinary64(proof.lower));
          waitHi = minQ(waitHi, fromBinary64(proof.upper));
        } else if (proof) {
          hi = minQ(hi, fromBinary64(proof.nowUpper));
          waitLo = maxQ(waitLo, fromBinary64(proof.waitLower));
        }
      }
      // Keep whole-batch lower strictly separate from 1-use first-action lower.
      let batchWhole = lower;
      if (rescue) {
        if (color === kit && limit < rescue.batchLower.length) {
          batchWhole = maxQ(batchWhole, fromBinary64(rescue.batchLower[limit]!));
        } else if (limit === 1) {
          batchWhole = maxQ(batchWhole, fromBinary64(rescue.firstLower[k as KitIndex]));
        }
        lower = maxQ(batchWhole, fromBinary64(rescue.firstLower[k as KitIndex]));
      }
      if (cmp(lower, hi) > 0) throw new Error('adaptive_invalid_color_bounds');
      return [{ color, k, lower, batchWhole, hi, limit, certified: 0 }];
    });
    if (!candidates.length) throw new Error('adaptive_no_current_action');

    for (const c of candidates) {
      const initialWait = waitHi;
      const whole = c.batchWhole;
      const shorter = (n: number) => {
        let best: Q | null = null;
        if (rescue && c.color === kit && n < rescue.batchLower.length) {
          best = fromBinary64(rescue.batchLower[n]!);
        }
        if (usePortable && admission.portableToll) {
          const proof = admission.portableToll(sid, input.stock, c.k, n, () => budget.check());
          if (proof && 'lower' in proof) {
            waitHi = minQ(waitHi, fromBinary64(proof.upper));
            const lower = fromBinary64(proof.lower);
            best = best ? maxQ(best, lower) : lower;
          }
        }
        if (best) c.lower = maxQ(c.lower, best);
        return best;
      };
      c.certified = certifiedPrefixCount(c.limit, whole, initialWait, shorter);
      if (cmp(waitHi, initialWait) < 0) c.certified = certifiedPrefixCount(c.limit, whole, waitHi, shorter);
      if (cmp(c.lower, c.hi) > 0) throw new Error('adaptive_invalid_color_bounds');
    }

    const nowLo = candidates.reduce((v, c) => maxQ(v, c.lower), ZERO);
    const colorCeiling = candidates.reduce((v, c) => maxQ(v, c.hi), ZERO);
    const nowHi = timing ? minQ(colorCeiling, fromBinary64(timing.anyUpper)) : colorCeiling;
    if (cmp(waitLo, waitHi) > 0 || cmp(nowLo, nowHi) > 0) throw new Error('adaptive_invalid_stopping_bounds');
    const replay = sub(ZERO, mul(mul(firstDelay, LAMBDA), sub(ONE, maxQ(ZERO, sub(nowLo, p0)))));
    let lo = maxQ(sub(waitLo, nowHi), replay);
    let hi = sub(waitHi, nowLo);
    // A relative comparison against WAIT covers the displayed D0 colour
    // and full quantity. Absolute first-action bounds stay separate.
    const d0 = candidates.find(c => c.color === kit);
    let shifted = false;
    if ((early?.kind === 'adaptive_d0_bound' || !early) && horizon === 14 && d0 &&
        curKitIndex !== null && d0.limit === current.uses && cmp(hi, early ? LAMBDA : ZERO) > 0 && cmp(lo, LAMBDA) <= 0) {
      const proof = shiftMemo?.value !== undefined ? shiftMemo.value : certifyCurrentTiming(
        admission.plan, admission.priors, source.epochs, Date.parse(input.asOf), curKitIndex, d0.limit, budget, p0, records[0],
      );
      if (shiftMemo) shiftMemo.value = proof;
      if (proof) {
        if (proof.lower !== undefined) lo = maxQ(lo, fromBinary64(proof.lower));
        hi = minQ(hi, fromBinary64(proof.upperByUses[1]!));
        if (proof.certifiedUses > 0) {
          d0.certified = Math.max(d0.certified, proof.certifiedUses);
          shifted = true;
        }
      }
    }
    if (lastLevel) {
      hi = minQ(hi, sub(ZERO, mul(mul(LAMBDA, firstDelay), p0)));
      // At SR14 every great finishes. On an all-normal path, the sum of
      // the normal XP decides completion regardless of order. For each
      // colour expose independent rolls in sequence. Prepaying the D0
      // prefix, then skipping those rolls in any waiting policy, cannot
      // postpone completion or add waiting time on any such path.
      if (d0 && d0.limit === current.uses) d0.certified = d0.limit;
    }
    // A tentative upper > 1/8 cannot drop to the 1/400 action threshold
    // through exchange before SR9. A proved WAIT still gets its full interval.
    else if (exchangeCanTighten(sid, qInterval(hi).hi) &&
        !(probe && sid < 420 && cmp(lo, LAMBDA) <= 0 && cmp(hi, LAMBDA) > 0)) {
      for (const k of [0, 1, 2] as const) {
        if (input.stock[k] < 10) continue;
        let bound = exchangeCache?.get(k);
        if (bound === undefined) {
          bound = exchangeUpper(sid, k, budget);
          exchangeCache?.set(k, bound);
        }
        hi = minQ(hi, fromBinary64(bound));
        if (hi.n === 0n) break;
      }
    }

    if (timing) {
      const interval = blue ?? yellowOpeningInterval(timing, sid, input.stock, admission.priors, current);
      if (interval !== undefined) {
        lo = maxQ(lo, fromBinary64(interval.lower));
        hi = minQ(hi, fromBinary64(interval.upper));
      }
    }
    if (cmp(lo, hi) > 0) throw new Error('adaptive_invalid_timing_bounds');
    const decision = classifyAdaptiveDelta(lo, hi);
    const winner = candidates.find(c => candidates.every(b => c === b || cmp(c.lower, b.hi) > 0));
    const firstKit = decision.mathematical === 'use_now' ? (lastLevel ? kit : winner?.color ?? null) : null;
    const qualifies = (c: (typeof candidates)[number]) => (shifted && c === d0) || cmp(sub(waitHi, c.lower), LAMBDA) <= 0;
    const practicalFirstKit = !firstKit && decision.actionable === 'no_material_wait'
      ? (candidates.find(c => c.color === kit && qualifies(c)) ?? candidates.find(qualifies))?.color ?? null
      : null;
    const chosen = candidates.find(c => c.color === (firstKit ?? practicalFirstKit));
    const practicalBatchUses = chosen ? Math.max(1, chosen.certified) : 0;
    return {
      ...decision,
      firstKit,
      practicalFirstKit,
      practicalBatchUses,
      nextDay: first.day,
      nextAt: new Date(first.at).toISOString(),
      delta: { lower: qInterval(lo).lo, upper: qInterval(hi).hi },
    };
  } finally {
    source.release();
  }
}
