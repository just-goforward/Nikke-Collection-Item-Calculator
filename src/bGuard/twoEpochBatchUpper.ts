import { q, type Q } from '../../shared/certifiedRational.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { rationalBound, up } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { MIX_SCALE } from './pairedEnvelope.ts';
import type { ForwardSupply } from './pairedSupply.ts';
import { costIntegral } from './pairedTransport.ts';
import { EPOCH_UNIT, phaseTables, twoEpochUnits } from './twoEpochImprovement.ts';
import { trajectoryShape, twoEpochSupply } from './twoEpochSupply.ts';

const SPACE = 20 * 1024 ** 2;
const DIMS: Triple = [28,11,7];
// These are alternative relaxations, not predictions. A vector is
// eligible only where every component is still unavailable at the split.
// The first twelve are usable when four extra phases would exceed budget.
const HELD: readonly Triple[] = [
  [6,2,0],[9,3,0],[3,1,0],[14,4,0],
  [8,2,0],[14,5,1],[11,3,1],[1,0,0],
  [4,2,0],[7,3,0],[16,4,1],[16,5,1],
  [7,1,0],[10,2,0],[12,4,1],[16,6,1],
];
type Epoch = { day: number; at: number };
type Witness = { before: Float64Array; last: Float64Array; root: Float64Array; total: number };

/** One row for each pair of clipped future inventories x <= y. If a
 * threshold w <= y-x, moving all but w late kits to the early date is
 * an admissible relaxation. The lower bound on the comparator's cost
 * is the maximum of all such V_w and the independent static bound.
 * Pair it with the actual displayed policy BEFORE transport, so a
 * single coupling has to account for both the policy and the comparator.
 */
export function combinedEpochCosts(dims: Triple, table: NonNullable<ReturnType<typeof phaseTables>>,
  witness: Witness, check: () => void) {
  const [B,P,Y] = dims, [bt,pt,yt] = trajectoryShape(dims);
  const { held,phases } = table;
  const { before,last,root } = witness;
  const count = B*P*Y, Q = EPOCH_UNIT;
  if (before.length !== count || last.length !== count || root.length !== count) return null;
  const mask = new Uint16Array(count);
  const first = new Float64Array(count), second = new Float64Array(count), lower = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const b = Math.floor(i/(P*Y)), p = Math.floor(i/Y)%P, y = i%Y;
    let found = 0;
    for (let k = 0; k < held.length; k++) {
      const w = held[k]!;
      if (b >= w[0] && p >= w[1] && y >= w[2]) found |= 1 << k;
    }
    mask[i] = found;
    first[i] = 13 * Math.ceil(Q * before[i]!);
    second[i] = 400 * Math.ceil(Q * last[i]!);
    lower[i] = Math.floor(Q * root[i]!);
  }
  const cost = new Float64Array(bt*pt*yt);
  let at = 0;
  for (let b = 0; b < B; b++) {
    check();
    for (let a = 0; a <= b; a++) for (let p = 0; p < P; p++) for (let c = 0; c <= p; c++) {
      const early = (a*P+c)*Y, late = (b*P+p)*Y;
      for (let y = 0; y < Y; y++) for (let z = 0; z <= y; z++) {
        const x = early + z, t = late + y;
        let hold = 0;
        // The phase arrays contain zero on all clipped faces.
        for (let bits = mask[t-x]!; bits; bits &= bits-1) {
          const k = 31 - Math.clz32(bits & -bits);
          hold = Math.max(hold,phases[k]![t]!);
        }
        const comparator = Math.max(400 * hold,13 * lower[x]! + 400 * lower[t]!);
        // MIX_SCALE / (400 Q) = 5/64 exactly, |numerator| < 2^40.
        const value = Math.ceil((first[x]! + second[t]! - comparator) * 5 / 64);
        if (value < -MIX_SCALE || value > MIX_SCALE) return null;
        cost[at++] = value;
      }
    }
  }
  return cost;
}

/** Call only with the D0 witness returned by scoreDepletionGrid(...,
 * [28,11,7],...), a valid continuous-policy STOP allowance and the same
 * plan, priors and actual dates. Release the 16 MiB workspace first.
 * The result is an entire alternative upper, NOT a subtractable credit. */
export function twoEpochBatchUpper(plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[],
  asOfMs: number, budget: CertifiedEvidenceBudget, witness: Witness, allowance: number,
  forward?: ForwardSupply): number | null {
  const units = twoEpochUnits(plan,epochs,asOfMs);
  if (!units || !Number.isFinite(allowance) || allowance < 0 || !(witness.total >= 0 && witness.total <= 1)) return null;
  const check = () => budget.check();
  check();
  try {
    budget.reserve(SPACE);
    const table = phaseTables(plan.sid,units,DIMS,HELD,check,120_000,32_000_000) ??
      phaseTables(plan.sid,units,DIMS,HELD.slice(0,12),check,120_000,32_000_000);
    if (!table) return null;
    const supply = twoEpochSupply(plan,priors,DIMS,check,forward);
    if (!supply) return null;
    const cost = combinedEpochCosts(DIMS,table,witness,check);
    if (!cost) return null;
    const charge = rationalBound(q(epochs[0]!.at - asOfMs,400 * GAME_DAY_MS)).lower;
    const first = up(up(witness.total - 1) * charge);
    const integral = costIntegral(trajectoryShape(DIMS),supply,cost,check,1e-8);
    const result = up(up(first + integral) + allowance);
    return Number.isFinite(result) ? result : null;
  } finally {
    budget.release(SPACE);
  }
}
