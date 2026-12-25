import { cmp, fromBinary64, q, type Q } from '../../shared/certifiedRational.ts';
import { KIT_INDICES, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget } from '../certified/types.ts';
import { up } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { costIntegral } from './pairedTransport.ts';
import { makePhaseSearch } from './pairedPhases.ts';
export { costIntegral } from './pairedTransport.ts';
import { pairedSupply } from './pairedSupply.ts';
import { anchorSurvival, bestForcedSurvival, mixedCosts, MIX_SCALE, pairedHull, pairedLayout, proposeSequence, SURVIVAL_SCALE } from './pairedEnvelope.ts';

const SPACE = 16 * 1024 * 1024;
const DAY = q(1, 400);
const L = MIX_SCALE;
type Epoch = { day: number; at: number };
export type PairedBatchBound = {
  upper: number;
  lower: number;
  certifiedUses: number;
  betaPermille: number;
  sequence: readonly KitIndex[];
  waitSequence: readonly KitIndex[];
};

/**
 * Both immediate strategies begin with all n requested uses. The first prepays
 * n and then follows the WAIT comparator while skipping the first n uses of k.
 * The second follows a feasible sequence and catches up on the last day.
 * For any beta, optimal immediate utility is at least their convex combination.
 * Survival costs are additive over the final and all earlier waiting epochs.
 * The same law and non-abandonment checks as the one-dimensional proof apply.
 */
export function boundPairedCurrentBatch(plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[],
  asOfMs: number, k: KitIndex, n: number, budget: CertifiedEvidenceBudget): PairedBatchBound | null {
  const { sid, stock } = plan;
  if (sid < 450 || sid >= 570 || !Number.isSafeInteger(n) || n < 1 || n > 15 ||
      stock[k] < n * 10 || plan.dates.length !== 15) return null;
  const check = () => budget.check();
  check();
  try {
    budget.reserve(SPACE);
    const grid = pairedLayout(sid as StateId, check);
    if (n >= grid.dims[k]) return null;
    const ps = pairedSupply(plan, priors, epochs, asOfMs, grid.dims, check);
    if (!ps) return null;
    const initial = grid.initial(stock);
    const min = plan.dates[14]!.minUnits;
    const end = grid.initial([10 * min[0], 10 * min[1], 10 * min[2]]);
    const hull = pairedHull(grid, k, n);
    if (!hull) return null;
    const sequence = proposeSequence(grid, ps, initial, k, n);
    const anchor = anchorSurvival(grid, sequence);
    const before = new Float64Array(grid.count), last = new Float64Array(grid.count);
    function integrate(first: number) {
      // Alter costs only outside the physical support, after the prefix maximum.
      // This tightens the price bound charged on discarded marginal tails.
      const [ub, upu, uy] = grid.units;
      for (let i = 0; i < grid.count; i++) {
        if (ub![i]! < ub![initial]! || upu![i]! < upu![initial]! || uy![i]! < uy![initial]!) before[i] = 0;
        if (ub![i]! < ub![end]! || upu![i]! < upu![end]! || uy![i]! < uy![end]!) last[i] = 0;
      }
      const initialTerm = up(up(first * (first > 0 ? ps!.first.upper : ps!.first.lower)) / L);
      const priorTerm = costIntegral(grid.dims, ps!.before, before, check);
      const finalTerm = costIntegral(grid.dims, ps!.last, last, check);
      return up(up(initialTerm + priorTerm) + finalTerm);
    }
    // A single waiting sequence is a lower witness against *every* eligible
    // immediate first colour. The optimistic immediate strategy may separately
    // reorder each epoch's available kits, while the waiting sequence is fixed.
    const waitSequence = proposeSequence(grid, ps, initial, 0, 0);
    const waiting = anchorSurvival(grid, waitSequence);
    let worst = -Infinity;
    for (const j of KIT_INDICES) {
      if (stock[j] < 10) continue;
      const best = bestForcedSurvival(grid, j);
      for (let i = 0; i < grid.count; i++) {
        before[i] = 1000 * (waiting.before[i]! - best[i]!);
        last[i] = 1000 * (waiting.last[i]! - best[i]!);
      }
      worst = Math.max(worst, integrate(1000 * (SURVIVAL_SCALE - best[initial]!)));
    }
    const lower = -worst;
    const cache = new Map<number,number>();
    let upper = Infinity, betaPermille = 0;
    function assess(beta: number): number {
      if (cache.has(beta)) return cache.get(beta)!;
      const bound = integrate(mixedCosts(grid, hull!, anchor, beta, initial, before, last));
      if (bound < upper) { upper = bound; betaPermille = beta; }
      cache.set(beta, bound);
      return bound;
    }
    // Each tested beta is independently valid. Search quality affects completeness only.
    let a = 0, b = 40;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (assess(mid * 25) <= assess((mid + 1) * 25)) b = mid;
      else a = mid + 1;
    }
    if (upper > 1 / 400 && upper < 1 / 200 && lower <= 1 / 400) {
      const base = betaPermille;
      const phaseBound = makePhaseSearch(grid,ps,initial,end,k,n,hull,anchor);
      for (const delta of [0, 25, -25, 50]) {
        const b = base + delta;
        if (b < 0 || b > 1000) continue;
        const v = phaseBound(b);
        if (v < upper) { upper = v; betaPermille = b; }
      }
    }
    if (!Number.isFinite(upper) || !Number.isFinite(lower) || lower > upper) return null;
    return { upper, lower, betaPermille, sequence, waitSequence, certifiedUses: cmp(fromBinary64(upper), DAY) <= 0 ? n : 0 };
  } finally {
    budget.release(SPACE);
  }
}
