import type { Triple } from '../certified/types.ts';
import { up } from '../serviceH14/numeric.ts';
import { plusLo, timesLo } from './earlyCertification.ts';
import { MIX_SCALE } from './pairedEnvelope.ts';
import type { PairMeasure } from './pairedSupply.ts';

const L = MIX_SCALE;

/** Try to solve a small transportation problem for each purple count. The proposed
 * column prices may be arbitrary. Only the separately checked dual inequalities
 * affect the certificate, including if the search stops early or its rows differ
 * slightly in total mass. */
function prices(B: number, Y: number, proposalFloor: number) {
  const flow = new Float64Array(B * Y), u = new Float64Array(B), v = new Float64Array(Y);
  const rows = new Float64Array(B), cols = new Float64Array(Y);
  const trail = new Int32Array(B), predecessor = new Int32Array(Y), queue = new Int32Array(B);
  const indexB = new Int32Array(B), indexY = new Int32Array(Y);
  const matrix = new Float64Array(B * Y);
  const all = new Float64Array(Y);
  return (p: number, P: number, m: PairMeasure, cost: Float64Array, range: number) => {
    all.fill(range);
    let h = 0, w = 0, totalB = 0, totalY = 0;
    for (let b = 0; b < B; b++) {
      const r = m.bp[b * P + p]!;
      if (r <= proposalFloor) continue;
      indexB[h] = b;
      totalB += r;
      rows[h++] = r;
    }
    for (let y = 0; y < Y; y++) {
      const s = m.py[p * Y + y]!;
      if (s <= proposalFloor) continue;
      indexY[w] = y;
      totalY += s;
      cols[w++] = s;
    }
    if (!h || !w) return all;
    v.fill(0);
    flow.fill(0);
    for (let j = 0; j < w; j++) cols[j] = cols[j]! * totalB / totalY;
    for (let i = 0; i < h; i++) {
      const base = (indexB[i]! * P + p) * Y;
      let max = -L;
      for (let j = 0; j < w; j++) {
        const c = cost[base + indexY[j]!]!;
        matrix[i * w + j] = c;
        max = Math.max(max, c);
      }
      u[i] = max;
    }
    const eps = 1e-14;
    for (let src = 0; src < h; src++) {
      for (let iter = 0; rows[src]! > eps && iter < 256; iter++) {
        trail.fill(-2);
        predecessor.fill(-1);
        queue[0] = src;
        trail[src] = -1;
        let found = -1, visit = 1;
        for (let t = 0; t < visit && found < 0; t++) {
          const i = queue[t]!;
          for (let j = 0; j < w; j++) {
            if (predecessor[j]! >= 0 || u[i]! + v[j]! > matrix[i * w + j]!) continue;
            predecessor[j] = i;
            if (cols[j]! > eps) { found = j; break; }
            for (let b = 0; b < h; b++) if (trail[b] === -2 && flow[b * w + j]! > eps) {
              trail[b] = j;
              queue[visit++] = b;
            }
          }
        }
        if (found >= 0) {
          let d = Math.min(rows[src]!, cols[found]!);
          for (let j = found; predecessor[j] !== src;) {
            const b = predecessor[j]!;
            j = trail[b]!;
            d = Math.min(d, flow[b * w + j]!);
          }
          rows[src] = rows[src]! - d;
          cols[found] = cols[found]! - d;
          for (let j = found; j >= 0;) {
            const b = predecessor[j]!;
            flow[b * w + j] = flow[b * w + j]! + d;
            j = trail[b]!;
            if (j >= 0) flow[b * w + j] = flow[b * w + j]! - d;
          }
        } else {
          let d = Infinity;
          for (let t = 0; t < visit; t++) {
            const i = queue[t]!;
            for (let j = 0; j < w; j++) if (predecessor[j]! < 0) d = Math.min(d, u[i]! + v[j]! - matrix[i * w + j]!);
          }
          if (!Number.isFinite(d) || d <= 0) break;
          for (let t = 0; t < visit; t++) u[queue[t]!] = u[queue[t]!]! - d;
          for (let j = 0; j < w; j++) if (predecessor[j]! >= 0) v[j] = v[j]! + d;
        }
      }
    }
    for (let j = 0; j < w; j++) {
      if (Number.isSafeInteger(v[j])) all[indexY[j]!] = Math.max(0, Math.min(range, v[j]!));
    }
    return all;
  };
}

/** For each p choose any integer v[p,y] in [0,R], R=max(C)-min(C).
 * C[b,p,y] <= max(C)+R-D[b,p]-E[p,y], E=R-v and D=min_y(max(C)-C+v).
 * Both discounts are nonnegative. Substituting the two marginal lower bounds
 * therefore preserves the upper direction. The floor affects only the price
 * proposal. All rows and columns are included in the certificate. */
export function costIntegral(dims: Triple, m: PairMeasure, cost: Float64Array, check: () => void,
  proposalFloor = 1e-12): number {
  const [B,P,Y] = dims;
  let high = 0, low = 0;
  for (let i = 0; i < cost.length; i++) {
    const c = cost[i]!;
    if (!Number.isSafeInteger(c) || c < -L || c > L) throw Error('paired_integral_range');
    high = Math.max(high, c);
    low = Math.min(low, c);
  }
  const solve = prices(B,Y,proposalFloor), range = high - low;
  let sub = 0;
  for (let p = 0; p < P; p++) {
    check();
    const v = solve(p, P, m, cost, range);
    for (let y = 0; y < Y; y++) sub = plusLo(sub, timesLo(range - v[y]!, m.py[p * Y + y]!));
    for (let b = 0; b < B; b++) {
      const z = b * P + p;
      let d = 4 * L;
      for (let y = 0; y < Y; y++) {
        const c = cost[z * Y + y]!;
        d = Math.min(d, high - c + v[y]!);
      }
      sub = plusLo(sub, timesLo(d, m.bp[z]!));
    }
  }
  return up(up(up((high + range) * m.weight.upper) - sub) / L);
}
