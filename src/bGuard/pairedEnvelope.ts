import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { PairedSupply } from './pairedSupply.ts';

const XP = [2, 5, 10] as const;
export const SURVIVAL_SCALE = 2 ** 25;
const S = SURVIVAL_SCALE;
const PACK = 2 * S;
export const MIX_SCALE = 1000 * S;
const HULL_CAP = 262_144;

export function pairedLayout(sid: StateId, check: () => void) {
  if (sid < 450 || sid >= 570) throw Error('paired_model_domain');
  const rem = TERMINAL - sid;
  const dims = XP.map(x => 1 + Math.ceil(rem / x)) as [number, number, number];
  const [B, P, Y] = dims, stride = [P * Y, Y, 1] as const, count = B * P * Y;
  const units = KIT_INDICES.map(() => new Uint8Array(count));
  const progress = new Uint16Array(count);
  const miss = KIT_INDICES.map(() => new Uint16Array(rem));
  for (let i = 0; i < count; i++) {
    units[0]![i] = Math.floor(i / stride[0]);
    units[1]![i] = Math.floor(i / stride[1]) % P;
    units[2]![i] = i % Y;
    progress[i] = units[0]![i]! * XP[0] + units[1]![i]! * XP[1] + units[2]![i]! * XP[2];
  }
  for (const j of KIT_INDICES) for (let q = 0; q < rem; q++) {
    miss[j]![q] = q + XP[j] < rem ? 1000 - EDGES[(sid + q) as StateId][j][0] : 0;
  }
  const initial = (s: Triple) => stride[0] * Math.min(B - 1, Math.floor(s[0] / 10)) +
    Y * Math.min(P - 1, Math.floor(s[1] / 10)) + Math.min(Y - 1, Math.floor(s[2] / 10));
  return { rem, dims, stride, count, units, progress, miss, check, initial };
}
export type PairLayout = ReturnType<typeof pairedLayout>;

/** Surviving the all-miss branch of each complete comparator order defines a point
 * (A,C), where A is the prepaid strategy's survival and C is the WAIT survival.
 * Only the supporting values beta*A-C are used. Every transition multiplies both
 * coordinates by nonnegative factors, so discarding points below the supporting
 * envelope remains safe at all future nodes. A rounds up, C down. Coordinates are
 * integers in [0,2^25], so sorting keys, cross-products and permille factors are exact. */
export function pairedHull(grid: PairLayout, k: KitIndex, n: number) {
  const { count, units, stride, miss, progress, rem, check } = grid;
  const lines = new Uint32Array(2 * HULL_CAP), begin = new Uint32Array(count + 1);
  const tmp = new Float64Array(16_384);
  let length = 0, peak = 0;
  let initial = S;
  for (let i = 0; i < n; i++) initial = Math.ceil(initial * (miss[k]![i * XP[k]] ?? 0) / 1000);
  lines[length++] = initial;
  lines[length++] = S;
  for (let i = 1; i < count; i++) {
    if (!(i & 1023)) check();
    begin[i] = length;
    const q = progress[i]!;
    if (q >= rem) continue;
    const ahead = q + Math.max(0, n - units[k]![i]!) * XP[k];
    let end = 0;
    for (const j of KIT_INDICES) {
      if (!units[j]![i]) continue;
      const x = i - stride[j];
      const f = miss[j]![q - XP[j]]!;
      const g = ahead >= rem ? 0 : j === k && units[k]![i]! <= n ? 1000 : miss[j]![ahead - XP[j]]!;
      const next = begin[x + 1]!;
      for (let h = begin[x]!; h < next; h += 2) {
        if (end === tmp.length) return null;
        const a = Math.ceil(lines[h]! * g / 1000);
        const c = Math.floor(lines[h + 1]! * f / 1000);
        tmp[end++] = (S - a) * PACK + c;
      }
    }
    tmp.subarray(0, end).sort();
    for (let z = 0; z < end; z++) {
      const key = tmp[z]!, t = Math.floor(key / PACK);
      const a = S - t, c = key - t * PACK;
      if (length > begin[i]! && c >= lines[length - 1]!) continue;
      while (length - begin[i]! >= 4) {
        const a1 = lines[length - 4]!, c1 = lines[length - 3]!;
        const a2 = lines[length - 2]!, c2 = lines[length - 1]!;
        if ((c1 - c2) * (a2 - a) > (a1 - a2) * (c2 - c)) break;
        length -= 2;
      }
      if (length === lines.length) return null;
      lines[length++] = a;
      lines[length++] = c;
    }
    if (length === begin[i]) throw Error('paired_hull_empty');
    peak = Math.max(peak, (length - begin[i]!) / 2);
  }
  begin[count] = length;
  return { begin, lines, initial, length: length / 2, peak };
}

/** This optimizer only proposes a feasible sequence. Even an arbitrary suboptimal
 * proposal is valid. Every coefficient subsequently used in the proof is rebuilt
 * from the actual sequence and certified marginals, independent of guide quality. */
export function proposeSequence(grid: PairLayout, supply: PairedSupply, initial: number, k: KitIndex, n: number) {
  const { count, stride, units, dims, progress, miss, rem, check } = grid;
  const E = supply.before.guide.slice();
  if (n > 0) E[initial] = E[initial]! + supply.first.estimate;
  for (const j of KIT_INDICES) {
    const shift = stride[j];
    for (let i = count - 1; i >= 0; i--) {
      if (units[j]![i]! + 1 < dims[j]) E[i] = E[i]! + E[i + shift]!;
    }
  }
  const F = Array.from({ length: 4 }, () => new Float64Array(count));
  const R = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    if (!(i & 1023)) check();
    const w = supply.last.guide[i]!;
    if (w < 1e-12 || progress[i]! >= rem) continue;
    const B = units[0]![i]!, P = units[1]![i]!, Y = units[2]![i]!;
    for (let b = B; b >= 0; b--) for (let p = P; p >= 0; p--) for (let y = Y; y >= 0; y--) {
      const z = b * stride[0] + p * stride[1] + y, q = progress[z]!;
      let v = 1;
      if (b < B) v = Math.min(v, R[z + stride[0]]! * miss[0]![q]! / 1000);
      if (p < P) v = Math.min(v, R[z + stride[1]]! * miss[1]![q]! / 1000);
      if (y < Y) v = Math.min(v, R[z + stride[2]]! * miss[2]![q]! / 1000);
      R[z] = v;
      F[3]![z] = F[3]![z]! + w * v;
      if (b === B) F[0]![z] = F[0]![z]! + w * v;
      if (p === P) F[1]![z] = F[1]![z]! + w * v;
      if (y === Y) F[2]![z] = F[2]![z]! + w * v;
    }
  }
  R.fill(0);
  const next = new Int8Array(count).fill(-1);
  for (let i = count - 1; i >= 0; i--) {
    const q = progress[i]!;
    if (q >= rem || E[i]! < 1e-12) continue;
    let best = E[i]! + F[3]![i]!;
    for (const j of KIT_INDICES) {
      const z = i + stride[j];
      const v = E[i]! - E[z]! + F[j]![i]! + miss[j]![q]! / 1000 * R[z]!;
      if (v < best) { best = v; next[i] = j; }
    }
    R[i] = best;
  }
  const seq = new Array<KitIndex>(n).fill(k);
  for (let i = stride[k] * n; next[i]! >= 0;) {
    const j = next[i] as KitIndex;
    seq.push(j);
    i += stride[j];
  }
  return seq;
}

/** Follow the proposed sequence until blocked. At the final epoch optimize all
 * remaining uses. All pre-terminal greats are terminal, so the best ordering
 * of remaining tokens minimizes the product of miss factors on the sole branch. */
export function anchorSurvival(grid: PairLayout, seq: readonly KitIndex[]) {
  const { count, stride, units, progress, miss, rem, check } = grid;
  const paths = [{ start: 0, prob: S }];
  for (const j of seq) {
    const { start, prob } = paths.at(-1)!;
    const q = progress[start]!;
    if (q >= rem) throw Error('paired_sequence_past_terminal');
    paths.push({ start: start + stride[j], prob: Math.ceil(prob * miss[j]![q]! / 1000) });
  }
  const before = new Uint32Array(count).fill(S), last = new Uint32Array(count), residual = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    if (!(i & 2047)) check();
    for (let h = paths.length - 1; h > 0; h--) {
      const t = paths[h]!;
      if (units[0]![i]! >= units[0]![t.start]! && units[1]![i]! >= units[1]![t.start]! && units[2]![i]! >= units[2]![t.start]!) {
        before[i] = t.prob;
        break;
      }
    }
  }
  for (let h = 0; h < paths.length; h++) {
    check();
    const { start, prob } = paths[h]!;
    const blocked = seq[h];
    if (!prob) continue;
    for (let i = 0; i < count; i++) {
      if (blocked !== undefined && units[blocked]![i] !== 0) continue;
      const q = progress[start]! + progress[i]!;
      if (q >= rem) continue;
      let a = S;
      for (const j of KIT_INDICES) {
        if (!units[j]![i]) continue;
        const f = miss[j]![q - XP[j]]!;
        a = Math.min(a, Math.ceil(residual[i - stride[j]]! * f / 1000));
      }
      residual[i] = a;
      last[start + i] = Math.ceil(a * prob / S);
    }
  }
  return { before, last };
}

type Hull = NonNullable<ReturnType<typeof pairedHull>>;
type Anchor = ReturnType<typeof anchorSurvival>;
/** beta is on the integer 0..1000 grid. Final costs are in 1000*2^25 ticks. */
export function mixedCosts(grid: PairLayout, hull: Hull, anchor: Anchor, beta: number, initial: number,
  before: Float64Array, last: Float64Array) {
  const { count, stride, units, progress, rem, check } = grid;
  if (!Number.isInteger(beta) || beta < 0 || beta > 1000) throw Error('paired_beta');
  const alt = 1000 - beta, { lines, begin } = hull;
  for (let i = 0; i < count; i++) {
    if (!(i & 4095)) check();
    let cost = progress[i]! >= rem ? 0 : -MIX_SCALE;
    for (let h = begin[i]!; h < begin[i + 1]!; h += 2) cost = Math.max(cost, beta * lines[h]! - 1000 * lines[h + 1]!);
    last[i] = cost + alt * anchor.last[i]!;
    for (const j of KIT_INDICES) if (units[j]![i]) cost = Math.max(cost, before[i - stride[j]]!);
    before[i] = cost;
  }
  for (let i = 0; i < count; i++) before[i] = before[i]! + alt * anchor.before[i]!;
  return beta * hull.initial - MIX_SCALE + alt * anchor.before[initial]!;
}


/** Lower bound on survival (upper bound on success) with known cumulative
 * inventory and one compulsory first token. Reordering the rest independently
 * at each epoch grants immediate-use strategies information they need not have. */
export function bestForcedSurvival(grid: PairLayout, k: KitIndex) {
  const { count, units, stride, progress, miss, rem, check } = grid;
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    if (!(i & 4095)) check();
    const q = progress[i]!;
    if (!units[k]![i] || q >= rem) continue;
    if (i === stride[k]) { out[i] = Math.floor(S * miss[k]![0]! / 1000); continue; }
    let a = S;
    for (const j of KIT_INDICES) {
      if (units[j]![i]! <= Number(j === k)) continue;
      const f = miss[j]![q - XP[j]]!;
      a = Math.min(a, Math.floor(out[i - stride[j]]! * f / 1000));
    }
    out[i] = a;
  }
  return out;
}
