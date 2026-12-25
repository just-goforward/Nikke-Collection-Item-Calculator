import { cmp, fromBinary64, q, type Q } from '../../shared/certifiedRational.ts';
import { BOX_LAWS, DISPATCH_CLASSES } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { down, up } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { bandMilestone, plusHi, timesHi } from './earlyCertification.ts';
import { ForwardSupply, pairedSupply, type WindowSupply } from './pairedSupply.ts';
import { failureWeightLimit } from './failureLimit.ts';
import { MIX_SCALE } from './pairedEnvelope.ts';
import { twoEpochBatchUpper } from './twoEpochBatchUpper.ts';
import { twoEpochImprovement } from './twoEpochImprovement.ts';
import { waitingStopAllowanceAtStart } from './timing/stoppingUpper.ts';
import type { BGuardH14Date } from './types.ts';
import { costIntegral } from './pairedTransport.ts';

const RAW = 2 ** 30;
const PACK = 2 ** 15;
const FREE = 254;
const WAIT = 255;
const SPACE = 16 * 1024 * 1024;
const HOLD: Triple = [0,2,2];
const EXTRA = [28,11,7] as const;
const MAX_TOTAL = 38_000;
const MAX_STOCK = 4_096;
const DAY = q(1,400);
type Epoch = { day: number; at: number };
export type DepletionBound = { upper: number; certifiedUses: number };

function axes(dims: Triple) {
  const [B,P,Y] = dims;
  const stride = [P * Y,Y,1] as const, count = B * stride[0];
  const b = new Uint8Array(count), p = new Uint8Array(count), y = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    b[i] = Math.floor(i / stride[0]);
    p[i] = Math.floor(i / stride[1]) % P;
    y[i] = i % Y;
  }
  return { dims, stride, count, b, p, y, qty:[b,p,y] as const };
}
type Axes = ReturnType<typeof axes>;

/** Optimize the static failure probability on all stocks simultaneously.
 * Every floor is a lower bound. At most one extra tick per remaining kit
 * encloses the true optimum from above, even after the minimum over actions.
 * Save upper values only for the small post-depletion rectangle. */
function staticFailure(sid: number, stock: Axes, extra: Axes, check: () => void) {
  const [b0,p0,y0] = stock.dims, [b1,p1,y1] = extra.dims;
  // One unavailable plane at the low end of each axis carries failure 1.
  // This keeps the interior Bellman loop branch-free, including empty stock.
  const B = b0 + b1, P = p0 + p1, Y = y0 + y1;
  const sb = P * Y, sp = Y, m = B * sb;
  const offset = (b0 - 1) * sb + (p0 - 1) * sp + y0 - 1;
  const code = new Uint32Array(extra.count);
  for (let i = 0; i < code.length; i++) code[i] = (extra.b[i]! + 1) * sb + (extra.p[i]! + 1) * sp + extra.y[i]! + 1;
  const future = new Uint16Array(TERMINAL * extra.count);
  const root = new Float64Array(extra.count);
  const next = new Uint32Array(m).fill(RAW);
  for (let b = 1; b < B; b++) for (let p = 1; p < P; p++) {
    const start = b * sb + p * sp;
    next.fill(0,start + 1,start + Y);
  }
  // Guard planes remain at RAW. All skipped interior cells start at
  // zero and stay untouched until the growing weight limit reaches them.
  const ring = Array.from({length:11}, () => next.slice());
  const limit = failureWeightLimit(sid);
  const maxDepth = b1 + p1 + y1;
  let goal = TERMINAL;
  for (let s = TERMINAL - 1; s >= sid; s--) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    check();
    const target = bandMilestone(s);
    if (target !== goal) { goal = target; next.set(ring[goal % 11]!); }
    const [eb,ep,ey] = EDGES[s as StateId];
    const pb = eb[0], pp = ep[0], py = ey[0], fb = 1000 - pb, fp = 1000 - pp, fy = 1000 - py;
    const nb = eb[2] === goal ? next : ring[eb[2] % 11]!;
    const np = ep[2] === goal ? next : ring[ep[2] % 11]!;
    const ny = ey[2] === goal ? next : ring[ey[2] % 11]!;
    const out = ring[s % 11]!;
    const bound = limit[s]!;
    for (let b = 1; b < B; b++) {
      const residual = bound - 2 * (b - 1);
      if (residual < 0) break;
      for (let p = 1; p < P; p++) {
        const rest = residual - 5 * (p - 1);
        if (rest < 0) break;
        const start = b * sb + p * sp;
        const end = start + Math.min(Y,2 + Math.floor(rest/10));
        for (let i = start + 1; i < end; i++) {
          const a = pb * next[i - sb]! + fb * nb[i - sb]!;
          const d = pp * next[i - sp]! + fp * np[i - sp]!;
          const e = py * next[i - 1]! + fy * ny[i - 1]!;
          out[i] = Math.floor(Math.min(a,d,e) / 1000);
        }
      }
    }
    for (let i = 0; i < code.length; i++) {
      const value = out[code[i]!]!;
      future[s * extra.count + i] = Math.min(PACK,Math.ceil((value + maxDepth) / PACK));
    }
    if (s === sid) for (let i = 0; i < code.length; i++) {
      // The comparator may use more than the policy's truncation. On its
      // overflow faces grant a full success probability instead of clipping.
      if (extra.b[i] === b1 - 1 || extra.p[i] === p1 - 1 || extra.y[i] === y1 - 1) continue;
      root[i] = out[offset + code[i]!]! / RAW;
    }
  }
  return { root, future };
}

/** Shift a signed post-switch consumption into a positive rectangle.
 * If we retain h kits, our future sequence starts at virtual usage H-h.
 * The projected stock at each date is H+U, so the difference equals h+U. */
function reserveLayout(u: Triple,dims: Triple) {
  const hold: Triple = [Math.min(u[0],HOLD[0]),Math.min(u[1],HOLD[1]),Math.min(u[2],HOLD[2])];
  const [b,p,y] = hold;
  const current = axes([u[0]+1,u[1]+1,u[2]+1]);
  const reduced = axes([u[0]-b+1,u[1]-p+1,u[2]-y+1]);
  const future = axes(dims), extra = axes([dims[0]+b,dims[1]+p,dims[2]+y]);
  const retained = axes([b+1,p+1,y+1]);
  const index = (grid: Axes,i: number,dest: Axes) =>
    grid.b[i]! * dest.stride[0] + grid.p[i]! * dest.stride[1] + grid.y[i]!;
  const offset = index(retained,retained.count-1,extra);
  const shift = new Uint16Array(future.count);
  for (let i=0;i<shift.length;i++) shift[i] = offset + index(future,i,extra);
  const start = new Uint16Array(retained.count), units = new Uint16Array(retained.count);
  const code = new Int16Array(current.count).fill(-1);
  for (let i=0;i<retained.count;i++) {
    start[i] = offset - index(retained,i,extra);
    units[i] = index(retained,i,current);
    code[units[i]!] = i;
  }
  return {current,reduced,extra,retained,offset,shift,start,units,code,limit:2*b+5*p+10*y};
}
type Layout = ReturnType<typeof reserveLayout>;

/** Select rescue policies using only rough guide weights. None of these scores
 * are proof inputs. A shared reverse sweep covers every possible depleted state. */
function chooseRescue(sid: number, layout: Layout, ps: WindowSupply, future: Uint16Array, check: () => void) {
  const { extra,offset,shift,retained,start,limit } = layout;
  const { count, stride, qty, dims, b, p, y } = extra;
  const sb = stride[0], sp = stride[1];
  const current = new Float64Array(count), last = new Float64Array(count);
  for (let i = 0;i < shift.length;i++) {
    current[shift[i]!] = ps.before.guide[i]!;
    last[shift[i]!] = ps.last.guide[i]!;
  }
  // Systematic rounding of proposal weights never enters the certificate.
  let cdf = 0;
  for (let i = 0; i < count; i++) {
    const next = cdf + last[i]! * 1024;
    last[i] = (Math.round(next) - Math.round(cdf)) / 1024;
    cdf = next;
  }
  const terminal: number[] = [], active: number[] = [];
  for (let i = 0; i < count; i++) {
    if (last[i]! > 1e-10) terminal.push(i);
    if (last[i]! + current[i]! > 1e-10) active.push(i);
  }
  const tail = current.slice();
  for (const j of KIT_INDICES) for (let i = count - 1; i >= 0; i--) {
    if (qty[j][i]! + 1 < dims[j]) tail[i] = tail[i]! + tail[i + stride[j]]!;
  }
  const boundary = new Float64Array(TERMINAL * retained.count).fill(Infinity);
  const choice = new Uint8Array(120 * count).fill(WAIT);
  const ring = Array.from({length:11},() => new Float64Array(count));
  const slots = Array.from({length:4},() => new Float64Array(count));
  const B = slots[0]!, P = slots[1]!, Y = slots[2]!, F = slots[3]!;
  for (let s = TERMINAL - 1; s >= sid; s--) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    check();
    const z = s * count;
    if (s < 450) {
      let v = ps.first.estimate + ps.before.weight.estimate;
      for (const i of terminal) v += last[i]! * future[z + i - offset]! / PACK;
      boundary[s * retained.count] = v;
      continue;
    }
    const out = ring[s % 11]!;
    out.fill(0);
    if (s >= 570) {
      // In SR14 all yellow uses finish and the two miss rates are constant.
      for (const i of active) {
        const mass = (last[i]! + current[i]!) / PACK;
        for (let u = 0; u <= b[i]! && 2 * u + s < 600; u++) {
          for (let v = 0; v <= p[i]! && 2 * u + 5 * v + s < 600; v++) {
            const rem = u * sb + v * sp;
            out[i - rem] = out[i - rem]! + mass * future[z + rem]!;
          }
        }
      }
    } else {
      for (const x of slots) x.fill(0);
      for (const i of terminal) {
        const mass = last[i]! / PACK, nb = b[i]!, np = p[i]!, ny = y[i]!;
        for (let u = 0; u <= nb && 2 * u <= s - 450 + limit; u++) for (let v = 0; v <= np && 2 * u + 5 * v <= s - 450 + limit; v++) {
          const pos = u * sb + v * sp;
          for (let w = 0; w <= ny && 2 * u + 5 * v + 10 * w <= s - 450 + limit; w++) {
            const x = pos + w, a = mass * future[z + i - x]!;
            F[x] = F[x]! + a;
            if (u === nb) B[x] = B[x]! + a;
            if (v === np) P[x] = P[x]! + a;
            if (w === ny) Y[x] = Y[x]! + a;
          }
        }
      }
      const edges = EDGES[s as StateId];
      for (let i = 0; i < count; i++) {
        if (2 * b[i]! + 5 * p[i]! + 10 * y[i]! > s - 450 + limit) continue;
        let best = tail[i]! + F[i]!;
        if (tail[i]! > 1e-12) for (const j of KIT_INDICES) {
          if (qty[j][i]! + 1 === dims[j]) continue;
          const to = i + stride[j], e = edges[j];
          const next = ring[e[2] % 11]![to]!;
          const risk = tail[i]! - tail[to]! + slots[j]![i]! + (1000 - e[0]) / 1000 * next;
          if (risk < best) { best = risk; choice[(s - 450) * count + i] = j; }
        }
        out[i] = best;
      }
    }
    for (let h = 0; h < (s >= 570 ? 1 : retained.count); h++) {
      const x = start[h]!;
      if (s < 570) {
        const j = choice[(s-450)*count+x]!;
        // If the next request is already affordable, spend it in the initial DP.
        if (j < 3 && retained.qty[j as KitIndex][h]) continue;
      }
      boundary[s * retained.count + h] = ps.first.estimate + out[x]!;
    }
  }
  return { boundary, choice };
}

/** Switch to the rescue sequence when empty or when a blocked request
 * justifies retaining a small stock. The forced prefix is always spent first.
 * Unforced selection uses heuristic scores, followed by a separate evaluation. */
function spend(sid: number, layout: Layout, boundary: Float64Array, k: KitIndex, n: number, check: () => void) {
  const {current:stock,retained,units:held,code} = layout;
  const { count, stride, qty } = stock;
  const decisions = new Uint8Array(TERMINAL * count).fill(WAIT);
  const ring = Array.from({length:11},() => new Float64Array(count));
  const atGoal = new Float64Array(count);
  let goal = TERMINAL;
  for (let s = TERMINAL - 1; s >= sid; s--) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    check();
    const m = bandMilestone(s);
    if (m !== goal) { goal = m; atGoal.set(ring[m % 11]!); }
    const row = ring[s % 11]!;
    row.fill(Infinity);
    for (let h=0;h<retained.count;h++) row[held[h]!] = boundary[s*retained.count+h]!;
    for (const j of KIT_INDICES) {
      const [p,,normal] = EDGES[s as StateId][j];
      const next = normal === goal ? atGoal : ring[normal % 11]!;
      for (let i = stride[j]; i < count; i++) if (qty[j][i]) {
        const x = i - stride[j];
        const risk = (p * atGoal[x]! + (1000 - p) * next[x]!) / 1000;
        if (risk < row[i]!) { row[i] = risk; decisions[s * count + i] = j; }
      }
    }
  }
  let start = sid, units = count - 1;
  for (let i = 0; i < n; i++) {
    if (!qty[k][units] || start >= TERMINAL) throw Error('depletion_forced_batch');
    decisions[start * count + units] = k;
    start = EDGES[start as StateId][k][2];
    units -= stride[k];
  }
  // Evaluate the chosen policy independently with outward-rounded masses.
  for (const row of ring) row.fill(0);
  atGoal.fill(0);
  goal = bandMilestone(sid);
  ring[sid % 11]![count - 1] = 1;
  const ended = new Float64Array(TERMINAL*retained.count);
  for (let s = sid; s < TERMINAL; s++) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    check();
    const row = ring[s % 11]!;
    if (s === goal) {
      goal = bandMilestone(s);
      row.set(atGoal);
      atGoal.fill(0);
    }
    for (let i = 0; i < count; i++) {
      const mass = row[i]!;
      if (!mass) continue;
      if (decisions[s * count + i] === WAIT) {
        const h = code[i]!;
        if (h < 0 || !Number.isFinite(boundary[s*retained.count+h]!)) throw Error('depletion_hold');
        ended[s*retained.count+h] = mass;
        continue;
      }
      const j = decisions[s * count + i] as KitIndex;
      if (!qty[j][i]) throw Error('depletion_policy_stock');
      const [p,g,f] = EDGES[s as StateId][j], z = i - stride[j];
      if (g !== goal) throw Error('depletion_milestone');
      if (p && g < TERMINAL) atGoal[z] = plusHi(atGoal[z]!,timesHi(mass,up(p / 1000)));
      if (p < 1000 && f < TERMINAL) {
        const dest = f === goal ? atGoal : ring[f % 11]!;
        dest[z] = plusHi(dest[z]!,timesHi(mass,up((1000 - p) / 1000)));
      }
    }
    row.fill(0);
  }
  return ended;
}

/** Failure upper bounds for each cumulative supply, weighted by the probability
 * of switching in each (state, retained inventory) pair before observing supply. */
function evaluate(layout: Layout, ended: Float64Array, choice: Uint8Array, future: Uint16Array, check: () => void) {
  const { extra,retained,shift,start } = layout;
  const { count, stride, qty, dims, b, p, y } = extra;
  const before = new Float64Array(shift.length), last = new Float64Array(shift.length);
  let total = 0;
  for (let v = 0; v < ended.length; v++) {
    const mass = ended[v]!;
    const s = Math.floor(v / retained.count);
    if (!mass) continue;
    check();
    total = plusHi(total,mass);
    const weight = Math.ceil(mass * 2 ** 32);
    const path = [];
    let state = s, x = start[v % retained.count]!, risk = RAW;
    while (state < TERMINAL && risk) {
      const j = state < 450 ? WAIT : state >= 570 ? FREE : choice[(state - 450) * count + x]!;
      path.push({ state,x,risk,j });
      if (j === WAIT || j === FREE) break;
      const kit = j as KitIndex;
      if (qty[kit][x]! + 1 >= dims[kit]) throw Error('depletion_policy_cap');
      const e = EDGES[state as StateId][kit];
      if (e[0] === 1000 || e[1] !== TERMINAL || e[2] >= TERMINAL) throw Error('depletion_rescue_edge');
      risk = Math.ceil(risk * (1000 - e[0]) / 1000);
      state = e[2];
      x += stride[kit];
    }
    for (let u = 0; u < shift.length; u++) {
      const i = shift[u]!;
      for (let h = path.length - 1; h >= 0; h--) {
        const t = path[h]!, z = t.x;
        if (b[i]! < b[z]! || p[i]! < p[z]! || y[i]! < y[z]!) continue;
        // The next request is blocked, or this is the final WAIT/FREE node.
        // Q32 switch mass times Q20 survival. Even after rounding at most
        // 600*9 masses upwards their sum is <2 when total <=1.5.
        const terminal = Math.ceil(t.risk * future[t.state * count + i - z]! / 2 ** 25);
        before[u] = before[u]! + weight * (t.j === FREE ? terminal : Math.ceil(t.risk / 1024));
        last[u] = last[u]! + weight * terminal;
        break;
      }
    }
  }
  if (total > 1.5) throw Error('depletion_mass');
  for (let i = 0; i < shift.length; i++) {
    before[i] = Math.min(1,before[i]! / 2 ** 52);
    last[i] = Math.min(1,last[i]! / 2 ** 52);
  }
  return { before,last,total:Math.min(1,total) };
}

/** Internal numerical core on *whole* initial kits and clipped future kits.
 * Both measures must be certified against the same residual supply process.
 * The separate witness arrays allow exact small-grid tests of both directions.
 *
 * Every WAIT policy with success p still has at least p-P_t future successes
 * waiting at time t. Thus WAIT <= (1-tau)P_T + sum_t delta_t P_t - delta_0
 * for tau=sum_{t>=1}delta_t<=1, even with an option to stop early.
 * Compare expected costs on the same supply cell before taking a dual bound.
 */
export function scoreDepletionGrid(sid: number, units: Triple, k: KitIndex, n: number,
  ps: WindowSupply, dims: Triple, check: () => void, continuous = false) {
  const layout = reserveLayout(units,dims);
  const { root: raw, future } = staticFailure(sid,layout.reduced,layout.extra,check);
  const root = Float64Array.from(layout.shift,i => raw[i]!);
  const { boundary, choice } = chooseRescue(sid,layout,ps,future,check);
  const ended = spend(sid,layout,boundary,k,n,check);
  const { before,last,total } = evaluate(layout,ended,choice,future,check);
  const first = up(up(total - 1) * ps.first.lower);
  const keep = Math.max(0,down(1 - ps.before.weight.upper));
  const cost = new Float64Array(root.length);
  function integrate(final: boolean, coefficient = keep) {
    for (let i = 0; i < root.length; i++) {
      const x = final ? last[i]! : before[i]!;
      const y = final ? Math.max(0,down(coefficient * root[i]!)) : root[i]!;
      cost[i] = Math.min(MIX_SCALE,Math.ceil(up(up(x - y) * MIX_SCALE)));
    }
    const pooled = costIntegral(dims,final ? ps.last : ps.before,cost,check);
    const parts = final ? ps.cohorts : ps.windows;
    if (!parts.length) return pooled;
    let split = 0;
    for (const part of parts) split = up(split + costIntegral(dims,part,cost,check));
    return Math.min(pooled,split);
  }
  const prior = up(first + integrate(false));
  const upper = up(prior + integrate(true));
  // If the comparator always continues, the final success has weight 1.
  // This conditional upper must be corrected for STOP before comparing.
  const continuousUpper = continuous ? up(prior + integrate(true,1)) : undefined;
  return { upper,root,before,last,total,continuousUpper };
}

/** Require an admitted and bound plan, priors and date sequence.
 * Uses only D0, never the remaining H14 evidence or a cached audit answer. */
export function boundDepletionBatch(plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[],
  asOfMs: number, k: KitIndex, n: number, budget: CertifiedEvidenceBudget, opening?: BGuardH14Date): DepletionBound | null {
  const { sid,stock } = plan;
  if (!Number.isSafeInteger(sid) || sid < 0 || sid >= 450 || !KIT_INDICES.includes(k) || !Number.isSafeInteger(n) || n < 1 || n > 15 ||
      stock.length !== 3 || stock.some(x => !Number.isSafeInteger(x) || x < 0) ||
      stock[k] < 10 * n || plan.dates.length !== 15) return null;
  const width = sid < 150 ? 10 : 30;
  const nextLevel = sid - sid % width + width;
  let state = sid;
  for (let step = 1; step < n; step++) {
    const [rate,,normal] = EDGES[state as StateId][k];
    if (rate === 1000 || normal >= nextLevel) return null;
    state = normal;
  }
  const u: Triple = [Math.floor(stock[0] / 10),Math.floor(stock[1] / 10),Math.floor(stock[2] / 10)];
  if (u.some(x => !Number.isSafeInteger(x) || x < 0 || x > 90) ||
      (u[0]! + 1) * (u[1]! + 1) * (u[2]! + 1) > MAX_STOCK ||
      (u[0]! + EXTRA[0]) * (u[1]! + EXTRA[1]) * (u[2]! + EXTRA[2]) > MAX_TOTAL) return null;
  const check = () => budget.check();
  check();
  const allowance = opening && GAME_DAY_MS === 86_400_000
    ? waitingStopAllowanceAtStart({
      sid, stock, plan, epochs, asOfMs, budget, priors, records: [opening],
      model: { edges: EDGES, dispatch: DISPATCH_CLASSES, boxes: BOX_LAWS },
    }) : undefined;
  // Lifetime is exactly one certification in one worker. Only raw supply
  // masses are retained, never a decision or a value from another request.
  const capture = allowance !== undefined;
  try {
    if (capture) budget.reserve(ForwardSupply.bytes);
    const forward = capture ? new ForwardSupply(plan,priors) : undefined;
    let upper: number;
    let adjusted: number | undefined;
    let grid: ReturnType<typeof scoreDepletionGrid>;
    try {
      budget.reserve(SPACE);
      const residual: Triple = [stock[0] % 10,stock[1] % 10,stock[2] % 10];
      const ps = pairedSupply({...plan,stock:residual},priors,epochs,asOfMs,EXTRA,check,forward);
      if (!ps || ps.before.weight.upper >= 1) return null;
      grid = scoreDepletionGrid(sid,u,k,n,ps,EXTRA,check,allowance !== undefined);
      adjusted = allowance === undefined || grid.continuousUpper === undefined
        ? undefined : up(grid.continuousUpper + allowance);
      upper = adjusted === undefined ? grid.upper : Math.min(grid.upper, adjusted);
    } finally {
      budget.release(SPACE);
    }
    // A second pass can help near the decision threshold. It accounts for
    // incompatible choices at two dates, so its credit applies exclusively
    // to the continuous-policy comparison corrected for early STOP.
    if (adjusted !== undefined && allowance !== undefined && adjusted < 0.0035 && upper > 0.0025) {
      // Prefer a single, coupled comparison when its size limits permit.
      // This alternative upper already includes the STOP allowance.
      const joint = twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,allowance,forward);
      if (joint !== null) {
        upper = Math.min(upper,joint);
      } else if (adjusted < 0.0031) {
        // Larger inventories may fit only the cheaper four-phase relaxation.
        const gain = twoEpochImprovement(plan,priors,epochs,asOfMs,budget,forward);
        if (gain !== null) upper = Math.min(upper,up(adjusted - gain));
      }
    }
    if (!Number.isFinite(upper)) return null;
    return { upper, certifiedUses: cmp(fromBinary64(upper),DAY) <= 0 ? n : 0 };
  } finally {
    if (capture) budget.release(ForwardSupply.bytes);
  }
}
