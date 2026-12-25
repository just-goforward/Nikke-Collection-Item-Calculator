import type { Q } from '../../shared/certifiedRational.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, TERMINAL, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { bandMilestone } from './earlyCertification.ts';
import { failureWeightLimit } from './failureLimit.ts';
import { MIX_SCALE } from './pairedEnvelope.ts';
import type { ForwardSupply } from './pairedSupply.ts';
import { costIntegral } from './pairedTransport.ts';
import { trajectoryShape, triangle, twoEpochSupply } from './twoEpochSupply.ts';

export const EPOCH_UNIT = 2 ** 30;
const UNIT = EPOCH_UNIT;
const SPACE = 16 * 1024 * 1024;
const MAX_CELLS = 100_000;
const DIMS: Triple = [24,10,5];
type Epoch = { day: number; at: number };

/** All phases use the same full inventory. A withheld vector w shifts
 * the static table by w on the phase switch. Clipped faces never receive
 * any two-date credit, so no Bellman table needs those faces. */
function shape(units: Triple, dims: Triple, w: Triple) {
  const B = units[0] + dims[0] - w[0];
  const P = units[1] + dims[1] - w[1];
  const Y = units[2] + dims[2] - w[2];
  return { B,P,Y,w,sb:P*Y,m:B*P*Y };
}

function grid(g: ReturnType<typeof shape>) {
  const { B,P,Y,sb,m } = g;
  // Invalid actions land on a guard plane of cost 2. Every valid
  // continuation costs <=1+13/400, including the empty-stock boundary.
  const next = new Uint32Array(m).fill(2 * UNIT);
  for (let b = 1; b < B; b++) for (let p = 1; p < P; p++) {
    const offset = b * sb + p * Y;
    next.fill(0,offset + 1,offset + Y);
  }
  // Every interior cell begins at zero. The active range only grows;
  // untouched cells are forced successes on every possible early path.
  const ring = Array.from({length:11}, () => next.slice());
  return { ...g,ring,next };
}

/** R(s,y) is static failure. V_k(s,x) is the minimum of
 *    Pr(failure at T) + (13/400) Pr(failure at the early date).
 * On a phase switch its cost is 13/400 + R(s,x+w_k). Otherwise it
 * continues with any affordable roll. Floor all values to obtain a lower
 * bound on V. R additionally has an upper bound with one tick per kit.
 * Exported separately so the integer result can be tested on tiny grids. */
export function phaseTables(sid: number, units: Triple, dims: Triple, held: readonly Triple[],
  check: () => void, maxCells = MAX_CELLS, maxWork = Infinity) {
  if (!held.length || held.length > 16 || held.some(w =>
    w.some((v,j) => !Number.isSafeInteger(v) || v < 0 || v >= dims[j]! - 1))) return null;
  const shapes = [shape(units,dims,[0,0,0]),...held.map(w => shape(units,dims,w))];
  const cells = shapes.reduce((a,g) => a + g.m,0);
  if (cells > maxCells || cells * (TERMINAL - sid - (sid < 150 ? 150 : 0)) > maxWork) return null;
  const all = shapes.map(grid), base = all[0]!;
  const limit = failureWeightLimit(sid);
  let goal = TERMINAL;
  for (let s = TERMINAL-1; s >= sid; s--) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    check();
    const [eb,ep,ey] = EDGES[s as StateId], pb = eb[0], pp = ep[0], py = ey[0];
    const target = bandMilestone(s), root = base.ring[s % 11]!;
    for (const g of all) {
      const { B,P,Y,sb,ring,next,w } = g;
      if (target !== goal) next.set(ring[target % 11]!);
      const nb = eb[2] === target ? next : ring[eb[2] % 11]!;
      const np = ep[2] === target ? next : ring[ep[2] % 11]!;
      const ny = ey[2] === target ? next : ring[ey[2] % 11]!;
      const out = ring[s % 11]!;
      const shift = w[0]*base.sb + w[1]*base.Y + w[2];
      const bound = limit[s]!;
      for (let b = 1; b < B; b++) {
        const residual = bound - 2 * (b - 1);
        if (residual < 0) break;
        for (let p = 1; p < P; p++) {
          const rest = residual - 5 * (p - 1);
          if (rest < 0) break;
          const start = b * sb + p * Y;
          const end = start + Math.min(Y,2 + Math.floor(rest/10));
          const offset = b * base.sb + p * base.Y + shift - start;
          for (let i = start+1; i < end; i++) {
            const a = pb * next[i-sb]! + (1000-pb) * nb[i-sb]!;
            const c = pp * next[i-Y]! + (1000-pp) * np[i-Y]!;
            const d = py * next[i-1]! + (1000-py) * ny[i-1]!;
            // UNIT is divisible by 400/ gcd(400,1000); (13/400)*1000
            // times UNIT is integer. Every numerator fits under 2^42.
            const stop = g !== base ? 1000 * root[i+offset]! + 32.5 * UNIT : 1000 * UNIT;
            out[i] = Math.floor(Math.min(stop,a,c,d) / 1000);
          }
        }
      }
    }
    goal = target;
  }

  const [B,P,Y] = dims, count = B*P*Y;
  const risk = new Uint32Array(count);
  const phases = held.map(() => new Uint32Array(count));
  for (let i = 0; i < count; i++) {
    const b = Math.floor(i/(P*Y)), p = Math.floor(i/Y)%P, y = i%Y;
    // Overflow on the final date means the actual stock may be larger.
    if (b === B-1 || p === P-1 || y === Y-1) {
      risk[i] = UNIT;
      continue;
    }
    const x = units[0]+b, v = units[1]+p, z = units[2]+y;
    const index = (x+1)*base.sb + (v+1)*base.Y + z+1;
    risk[i] = Math.min(UNIT,base.ring[sid%11]![index]! + x+v+z);
    for (let k = 0; k < held.length; k++) {
      const g = all[k+1]!, w = g.w;
      if (b < w[0] || p < w[1] || y < w[2]) continue;
      const j = (x+1-w[0])*g.sb + (v+1-w[1])*g.Y + z+1-w[2];
      phases[k]![i] = g.ring[sid%11]![j]!;
    }
  }
  return { risk,phases,held };
}

export function twoEpochTable(sid: number, units: Triple, dims: Triple, check: () => void) {
  const levels = Math.min(4,Math.floor((dims[0] - 2) / 3),dims[1] - 2);
  const held = Array.from({length:levels},(_,i): Triple => [3*(i+1),i+1,0]);
  const table = phaseTables(sid,units,dims,held,check);
  if (!table) return null;
  const { risk,phases } = table;
  const surcharge = [new Uint32Array(risk.length),...phases];
  for (let k = 1; k <= levels; k++) for (let i = 0; i < risk.length; i++) {
    surcharge[k]![i] = Math.max(surcharge[k-1]![i]!,surcharge[k]![i]! - risk[i]!);
  }
  return { risk,surcharge };
}

/** With total future stock y, if at least w_k remains unavailable at
 * the early date x, V_k is a relaxation of the true two-date policy.
 * V_k - R(y) - (13/400)R(x) is a lower bound on the extra failure cost
 * beyond optimizing both dates independently. Negative credit is ignored. */
export function epochCosts(dims: Triple, table: NonNullable<ReturnType<typeof twoEpochTable>>, check: () => void) {
  const [B,P,Y] = dims, [bt,pt,yt] = trajectoryShape(dims);
  const neg = new Float64Array(bt*pt*yt);
  for (let b = 3; b < B-1; b++) {
    check();
    for (let a = 0; a <= b-3; a++) for (let p = 1; p < P-1; p++) for (let c = 0; c < p; c++) {
      const k = Math.min(table.surcharge.length - 1,Math.floor((b-a)/3),p-c);
      const row = table.surcharge[k]!;
      const offset = (triangle(a,b)*pt + triangle(c,p))*yt;
      for (let y = 0; y < Y-1; y++) {
        const special = row[(b*P+p)*Y+y]!;
        if (!special) continue;
        for (let z = 0; z <= y; z++) {
          const first = table.risk[(a*P+c)*Y+z]!;
          const ticks = Math.max(0,special - Math.ceil(13 * first / 400));
          // MIX_SCALE = 1000 * 2^25. The product is dyadic-exact.
          neg[offset + triangle(z,y)] = -Math.floor(ticks * MIX_SCALE / UNIT);
        }
      }
    }
  }
  return neg;
}

/** Use only with the validated v4 early-stop allowance. Its comparator
 * must have coefficient 1 on the final static success probability.
 * Subtract the returned nonnegative credit with an outward upper rounding.
 * Invoke after releasing the separate D0 witness workspace. */
export function twoEpochImprovement(plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[],
  asOfMs: number, budget: CertifiedEvidenceBudget, forward?: ForwardSupply): number | null {
  const units = twoEpochUnits(plan,epochs,asOfMs);
  if (!units) return null;
  const { sid } = plan;
  const check = () => budget.check();
  check();
  try {
    budget.reserve(SPACE);
    const table = twoEpochTable(sid,units,DIMS,check);
    if (!table) return null;
    const supply = twoEpochSupply(plan,priors,DIMS,check,forward);
    if (!supply) return null;
    const neg = epochCosts(DIMS,table,check);
    const value = -costIntegral(trajectoryShape(DIMS),supply,neg,check);
    return Number.isFinite(value) ? Math.max(0,value) : null;
  } finally {
    budget.release(SPACE);
  }
}

export function twoEpochUnits(plan: JointSourcePlan, epochs: readonly Epoch[], asOfMs: number): Triple | null {
  const { sid,stock } = plan;
  if (!Number.isSafeInteger(sid) || sid < 0 || sid >= 450 || stock.length !== 3 ||
      stock.some(x => !Number.isSafeInteger(x) || x < 0 || x >= 910) ||
      plan.snapshotVersion !== 'certified-daily-v4' || plan.dates.length !== 15 ||
      epochs.length !== 14 || !Number.isSafeInteger(asOfMs)) return null;
  for (let i = 0; i < 14; i++) {
    const e = epochs[i]!, gap = e.at - (epochs[i-1]?.at ?? asOfMs);
    if (!Number.isSafeInteger(e.at) || e.day !== i+1 || gap <= 0 || gap > GAME_DAY_MS ||
        (i && gap !== GAME_DAY_MS)) return null;
  }
  const units: Triple = [Math.floor(stock[0]/10),Math.floor(stock[1]/10),Math.floor(stock[2]/10)];
  return units;
}
