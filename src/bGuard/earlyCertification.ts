import { add, cmp, fromWire, ONE, q, ZERO, type Q } from '../../shared/certifiedRational.ts';
import { BOX_LAWS, DISPATCH_CLASSES, type CertifiedSupplyLaw, type Triple } from '../../shared/certifiedSupplyLaws.ts';
import { CAPS, EDGES, KIT_INDICES, minPositiveUses, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget } from '../certified/types.ts';
import { down, rationalBound, up } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { bandSpend, yellowLimit } from './reachableStock.ts';
import type { BGuardCurrent, BGuardEarlyCertification, BGuardFuturePBound } from './types.ts';

const CERTAIN = q(397, 400);
const U = 2 ** -53;
const MAX_DP_GRID_CELLS = 65_536;
const MARGINAL_WORKSPACE_BYTES = 512 * 1024;
const EPS_CANDIDATES = [0, 1e-4, 5e-4, 2e-3, 1e-2] as const;

export type Pmf1D = { pmf: Float64Array; l1: number; sumHi: number };
type RawBoardInterval = { raw: readonly number[]; lo: number; hi: number };
type BoardInterval = { counts: number[]; lo: number; hi: number };

export const plusLo = (a: number, b: number) => (a === 0 ? b : b === 0 ? a : Math.max(0, down(a + b)));
export const plusHi = (a: number, b: number) => (a === 0 ? b : b === 0 ? a : up(a + b));
export const timesLo = (a: number, b: number) => (a === 0 || b === 0 ? 0 : Math.max(0, down(a * b)));
export const timesHi = (a: number, b: number) => (a === 0 || b === 0 ? 0 : up(a * b));

function sumUpper(arr: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i]!;
    if (v > 0) sum = plusHi(sum, v);
  }
  return sum;
}

function impulse1D(index: number, cap: number): Pmf1D {
  const idx = Math.min(cap, index);
  const pmf = new Float64Array(idx + 1);
  pmf[idx] = 1;
  return { pmf, l1: 0, sumHi: 1 };
}

function convolve1D(a: Pmf1D, b: Pmf1D, cap: number, check: () => void): Pmf1D {
  check();
  const aLen = a.pmf.length;
  const bLen = b.pmf.length;
  if (aLen === 1 && a.pmf[0] === 1 && a.l1 === 0) return b;
  if (bLen === 1 && b.pmf[0] === 1 && b.l1 === 0) return a;
  const fullLen = aLen + bLen - 1;
  const clipped = fullLen > cap + 1;
  const outLen = clipped ? cap + 1 : fullLen;
  const out = new Float64Array(outLen);
  let nzA = 0;
  let nzB = 0;
  for (let j = 0; j < bLen; j++) if (b.pmf[j]! > 0) nzB++;
  for (let i = 0; i < aLen; i++) {
    const ai = a.pmf[i]!;
    if (ai === 0) continue;
    nzA++;
    for (let j = 0; j < bLen; j++) {
      const bj = b.pmf[j]!;
      if (bj === 0) continue;
      const idx = i + j;
      out[idx < cap ? idx : cap] = out[idx < cap ? idx : cap]! + ai * bj;
    }
  }
  const maxOps = (clipped ? nzA * nzB : Math.min(nzA, nzB)) + 1;
  const nu = up(maxOps * U);
  const gamma = nu < 1 ? up(nu / down(1 - nu)) : 1;
  const prodSum = timesHi(a.sumHi, b.sumHi);
  const convErr = timesHi(gamma, prodSum);
  const propagated = plusHi(timesHi(a.l1, b.sumHi), b.l1);
  const l1 = Math.min(2, plusHi(propagated, convErr));
  const sumHi = sumUpper(out);
  return { pmf: out, l1, sumHi };
}

function pow1D(base: Pmf1D, count: number, cap: number, check: () => void): Pmf1D {
  if (count === 0) return impulse1D(0, cap);
  if (count === 1) return base;
  let result = impulse1D(0, cap);
  let cur = base;
  let k = count;
  while (k > 0) {
    if (k & 1) result = convolve1D(result, cur, cap, check);
    k = Math.floor(k / 2);
    if (k > 0) cur = convolve1D(cur, cur, cap, check);
  }
  return result;
}

function buildIntervalPmf(lo: Float64Array, hi: Float64Array): Pmf1D {
  let last = 0;
  for (let i = hi.length - 1; i >= 0; i--) {
    if (hi[i]! > 0) {
      last = i;
      break;
    }
  }
  const pmf = new Float64Array(last + 1);
  let l1 = 0;
  for (let i = 0; i <= last; i++) {
    const l = lo[i]!;
    const h = hi[i]!;
    if (h === 0) continue;
    const mid = 0.5 * (l + h);
    pmf[i] = mid;
    // Distance from mid to any point in [l, h] is at most up(h - l).
    if (h > l) l1 = plusHi(l1, up(h - l));
  }
  return { pmf, l1: Math.min(2, l1), sumHi: sumUpper(pmf) };
}

function intervalConvolveBox1D(aLo: Float64Array, aHi: Float64Array, outcomes: readonly { p: number; lo: number; hi: number }[], cap: number) {
  let maxOut = 0;
  for (const o of outcomes) if (o.p > maxOut) maxOut = o.p;
  const len = Math.min(cap + 1, aLo.length + maxOut);
  const outLo = new Float64Array(len);
  const outHi = new Float64Array(len);
  for (let i = 0; i < aLo.length; i++) {
    const al = aLo[i]!;
    const ah = aHi[i]!;
    if (ah === 0) continue;
    for (const o of outcomes) {
      const idx = i + o.p < cap ? i + o.p : cap;
      outLo[idx] = plusLo(outLo[idx]!, timesLo(al, o.lo));
      outHi[idx] = plusHi(outHi[idx]!, timesHi(ah, o.hi));
    }
  }
  return { lo: outLo, hi: outHi };
}

function buildBox1DPowers(box: readonly { pieces: Triple; mass: Q }[], color: KitIndex, maxCount: number, cap: number) {
  const merged = new Map<number, Q>();
  for (const row of box) {
    const p = Math.min(cap, row.pieces[color]);
    const prev = merged.get(p);
    merged.set(p, prev ? add(prev, row.mass) : row.mass);
  }
  const outcomes = [...merged.entries()].map(([p, mass]) => {
    const b = rationalBound(mass);
    return { p, lo: b.lower, hi: b.upper };
  });
  const powers: { lo: Float64Array; hi: Float64Array }[] = [{ lo: Float64Array.from([1]), hi: Float64Array.from([1]) }];
  for (let n = 1; n <= maxCount; n++) {
    const prev = powers[n - 1]!;
    powers.push(intervalConvolveBox1D(prev.lo, prev.hi, outcomes, cap));
  }
  return powers;
}

/** Outward-rounded 4-cohort dispatch raw-board distributions (local, zero BigInt / global cache). */
function dispatchRawModels(cohortCount: number, check: () => void): RawBoardInterval[][] {
  // Four slots imply base-five digits in the class-count key.
  // A raw digit is the sum of at most four one-slot rewards.
  const places = DISPATCH_CLASSES.map((_, i) => 5 ** i);
  const radix = 1 + 4 * Math.max(...DISPATCH_CLASSES.flatMap(cls => [...cls.raw]));
  if (!Number.isSafeInteger(5 ** places.length) || !Number.isSafeInteger(radix ** 5)) {
    throw new Error('b_guard_dispatch_key_width');
  }
  let kept = new Map<number, BoardInterval>();
  kept.set(0, { counts: DISPATCH_CLASSES.map(() => 0), lo: 1, hi: 1 });
  const result: RawBoardInterval[][] = [];
  const merge = (map: Map<number, BoardInterval>, key: number, counts: number[], lo: number, hi: number, addClass = -1) => {
    const old = map.get(key);
    if (old) {
      old.lo = plusLo(old.lo, lo);
      old.hi = plusHi(old.hi, hi);
    } else {
      if (addClass >= 0) {
        counts = counts.slice();
        counts[addClass] = counts[addClass]! + 1;
      }
      map.set(key, { counts, lo, hi });
    }
  };
  for (let c = 0; c < cohortCount; c++) {
    const buckets = Array.from({ length: 5 }, () => new Map<number, BoardInterval>());
    for (const [key, row] of kept) {
      buckets[row.counts.reduce((a, b) => a + b, 0)]!.set(key, row);
    }
    for (let size = 0; size < 4; size++) {
      for (const [key, row] of buckets[size]!) {
        check();
        let total = 0;
        for (let i = 0; i < DISPATCH_CLASSES.length; i++) total += (4 - row.counts[i]!) * DISPATCH_CLASSES[i]!.weight;
        for (let i = 0; i < DISPATCH_CLASSES.length; i++) {
          const available = 4 - row.counts[i]!;
          if (!available) continue;
          const num = available * DISPATCH_CLASSES[i]!.weight;
          const ratio = num / total;
          const pLo = Math.max(0, down(ratio));
          const pHi = Math.min(1, up(ratio));
          merge(buckets[size + 1]!, key + places[i]!, row.counts, timesLo(row.lo, pLo), timesHi(row.hi, pHi), i);
        }
      }
    }
    const rawMap = new Map<number, RawBoardInterval>();
    const nextKept = new Map<number, BoardInterval>();
    for (const row of buckets[4]!.values()) {
      check();
      const raw = [0, 0, 0, 0, 0];
      const rem = row.counts.slice();
      let keptKey = 0;
      for (let i = 0; i < DISPATCH_CLASSES.length; i++) {
        const count = row.counts[i]!;
        if (!count) continue;
        const cls = DISPATCH_CLASSES[i]!;
        for (let j = 0; j < 5; j++) raw[j] = raw[j]! + count * cls.raw[j]!;
        if (!cls.keep) rem[i] = 0;
        else keptKey += count * places[i]!;
      }
      let rawKey = 0;
      for (const amount of raw) rawKey = rawKey * radix + amount;
      const oldRaw = rawMap.get(rawKey);
      if (oldRaw) {
        oldRaw.lo = plusLo(oldRaw.lo, row.lo);
        oldRaw.hi = plusHi(oldRaw.hi, row.hi);
      } else {
        rawMap.set(rawKey, { raw, lo: row.lo, hi: row.hi });
      }
      if (c + 1 < cohortCount) merge(nextKept, keptKey, rem, row.lo, row.hi);
    }
    result.push([...rawMap.values()]);
    kept = nextKept;
  }
  return result;
}

function buildDispatch1D(rawBoards: readonly RawBoardInterval[], color: KitIndex, cap: number, check: () => void): Pmf1D {
  let maxReg = 0;
  let maxBoxII = 0;
  let maxLoose = 0;
  for (const board of rawBoards) {
    if (board.raw[3]! > maxReg) maxReg = board.raw[3]!;
    if (board.raw[4]! > maxBoxII) maxBoxII = board.raw[4]!;
    if (board.raw[color]! > maxLoose) maxLoose = board.raw[color]!;
  }
  const regPowers = buildBox1DPowers(BOX_LAWS.regular, color, maxReg, cap);
  const boxIIPowers = buildBox1DPowers(BOX_LAWS.boxII, color, maxBoxII, cap);
  const maxBoxReg = regPowers[maxReg]!.lo.length - 1;
  const maxBoxIIP = boxIIPowers[maxBoxII]!.lo.length - 1;
  const len = Math.min(cap + 1, maxLoose + maxBoxReg + maxBoxIIP + 1);
  const lo = new Float64Array(len);
  const hi = new Float64Array(len);
  for (const board of rawBoards) {
    check();
    const loose = board.raw[color]!;
    const rp = regPowers[board.raw[3]!]!;
    const bp = boxIIPowers[board.raw[4]!]!;
    for (let i = 0; i < rp.lo.length; i++) {
      const rl = rp.lo[i]!;
      const rh = rp.hi[i]!;
      if (rh === 0) continue;
      for (let j = 0; j < bp.lo.length; j++) {
        const bl = bp.lo[j]!;
        const bh = bp.hi[j]!;
        if (bh === 0) continue;
        const pLo = timesLo(board.lo, timesLo(rl, bl));
        const pHi = timesHi(board.hi, timesHi(rh, bh));
        const idx = loose + i + j < cap ? loose + i + j : cap;
        lo[idx] = plusLo(lo[idx]!, pLo);
        hi[idx] = plusHi(hi[idx]!, pHi);
      }
    }
  }
  return buildIntervalPmf(lo, hi);
}

function buildExactOutcome1D(rows: readonly { pieces: Triple; mass: Q }[], color: KitIndex, cap: number): Pmf1D {
  const merged = new Map<number, Q>();
  let maxP = 0;
  for (const row of rows) {
    const p = Math.min(cap, row.pieces[color]);
    if (p > maxP) maxP = p;
    const prev = merged.get(p);
    merged.set(p, prev ? add(prev, row.mass) : row.mass);
  }
  const pmf = new Float64Array(maxP + 1);
  let l1 = 0;
  for (const [p, mass] of merged) {
    const b = rationalBound(mass);
    pmf[p] = b.estimate;
    if (b.upper > b.lower) l1 = plusHi(l1, up(b.upper - b.lower));
  }
  return { pmf, l1: Math.min(2, l1), sumHi: sumUpper(pmf) };
}

export function compute1DMarginals(
  plan: JointSourcePlan,
  pieceCaps: Triple,
  check: () => void,
): Pmf1D[][][] {
  const { cohortCount, events, laws } = plan.descriptor;
  let dispatchRaws: RawBoardInterval[][] | undefined;
  const lawCache = new Map<string, Pmf1D>();

  const law1D = (lawId: string, cohort: number, color: KitIndex): Pmf1D => {
    const key = `${lawId}\0${cohort}\0${color}`;
    let cached = lawCache.get(key);
    if (cached) return cached;
    const cap = pieceCaps[color];
    const finite = laws.find((law: CertifiedSupplyLaw) => law.id === lawId && law.kind === 'finite');
    if (finite) {
      const rows = finite.outcomesByCohort ? finite.outcomesByCohort[cohort]! : finite.outcomes!;
      cached = buildExactOutcome1D(
        rows.map((r) => ({ pieces: r.pieces, mass: fromWire(r.mass) })),
        color,
        cap,
      );
    } else if (lawId === 'dispatch-board-v1') {
      dispatchRaws ??= dispatchRawModels(cohortCount, check);
      cached = buildDispatch1D(dispatchRaws[cohort]!, color, cap, check);
    } else if (lawId === 'regular-box-v1') {
      cached = buildExactOutcome1D(BOX_LAWS.regular, color, cap);
    } else if (lawId === 'box-ii-v1') {
      cached = buildExactOutcome1D(BOX_LAWS.boxII, color, cap);
    } else {
      const match = /^deterministic:(\d+),(\d+),(\d+)$/.exec(lawId);
      if (!match) throw new Error('b_guard_marginal_law_invalid');
      cached = impulse1D(Number(match[color + 1]), cap);
    }
    lawCache.set(key, cached);
    return cached;
  };

  const marginals: Pmf1D[][][] = Array.from({ length: cohortCount }, () =>
    Array.from({ length: 15 }, () => [] as Pmf1D[]),
  );
  for (let c = 0; c < cohortCount; c++) {
    const cur: [Pmf1D, Pmf1D, Pmf1D] = [
      impulse1D(0, pieceCaps[0]),
      impulse1D(0, pieceCaps[1]),
      impulse1D(0, pieceCaps[2]),
    ];
    marginals[c]![0] = [cur[0], cur[1], cur[2]];
    for (let d = 1; d <= 14; d++) {
      check();
      for (const ev of events) {
        if (ev.day !== d) continue;
        for (const ref of ev.refs) {
          if (!ref.count) continue;
          for (const k of KIT_INDICES) {
            const step = pow1D(law1D(ref.lawId, c, k), ref.count, pieceCaps[k], check);
            cur[k] = convolve1D(cur[k], step, pieceCaps[k], check);
          }
        }
      }
      marginals[c]![d] = [cur[0], cur[1], cur[2]];
    }
  }
  return marginals;
}

function upperQuantile(dist: Pmf1D, eps: number, rawMax: number, cap: number): { pieces: number; tailHi: number } {
  const limit = Math.min(rawMax, cap);
  if (eps === 0 || dist.pmf.length <= 1) return { pieces: Math.min(limit, dist.pmf.length - 1), tailHi: 0 };
  let tailSum = 0;
  for (let t = dist.pmf.length - 1; t >= 0; t--) {
    const nextSum = plusHi(tailSum, dist.pmf[t]!);
    const nextBound = Math.min(1, plusHi(nextSum, dist.l1));
    if (nextBound > eps) {
      const bound = t >= limit ? 0 : Math.min(1, plusHi(tailSum, dist.l1));
      return { pieces: Math.min(limit, t), tailHi: bound };
    }
    tailSum = nextSum;
  }
  return { pieces: 0, tailHi: Math.min(1, plusHi(tailSum, dist.l1)) };
}

export function lowerQuantile(dist: Pmf1D, eps: number, rawMin: number, cap: number): { pieces: number; tailHi: number } {
  const floor = Math.min(rawMin, cap);
  if (eps === 0 || dist.pmf.length <= 1) return { pieces: floor, tailHi: 0 };
  let tailSum = 0;
  for (let l = 0; l < dist.pmf.length; l++) {
    const nextSum = plusHi(tailSum, dist.pmf[l]!);
    const nextBound = Math.min(1, plusHi(nextSum, dist.l1));
    if (nextBound > eps) {
      const bound = l <= floor ? 0 : Math.min(1, plusHi(tailSum, dist.l1));
      return { pieces: Math.max(floor, l), tailHi: bound };
    }
    tailSum = nextSum;
  }
  return { pieces: Math.max(floor, dist.pmf.length - 1), tailHi: Math.min(1, plusHi(tailSum, dist.l1)) };
}

export function bandMilestone(s: number): number {
  if (s >= 450) return TERMINAL;
  if (s >= 300) return 450;
  if (s >= 100) return 300;
  if (s >= 50) return 100;
  return 50;
}

export function reachableMask(sid0: number): Uint8Array {
  const mask = new Uint8Array(TERMINAL + 1);
  mask[sid0] = 1;
  for (let s = sid0; s < TERMINAL; s++) {
    if (!mask[s]) continue;
    for (const k of KIT_INDICES) {
      const [pm, g, n] = EDGES[s as StateId][k];
      mask[g] = 1;
      if (pm < 1000) mask[n] = 1;
    }
  }
  return mask;
}

type ProbabilityGrid = {
  lo: Float64Array;
  hi: Float64Array;
  s1: number;
  s2: number;
  maxU: Triple;
};

// IEEE-754 soundness factors for one Bellman convex step (pm * g + qm * n) / 1000:
// pm, qm are exact integers >= 1 so products/sums never underflow; for d >= TINY_PROB
// division is normal, giving at most 3 roundings (1 ± u)^3 where u = EPSILON / 2.
// Multiplying by (1 ± 4 * EPSILON) = (1 ± 8u) strictly encloses v after the 4th rounding.
export const DP_LO_SCALE = 1 - 4 * Number.EPSILON;
const DP_HI_SCALE = 1 + 4 * Number.EPSILON;
export const DP_TINY_CUTOFF = 1e-270;
const DP_TINY_UPPER = 1e-268;

/** Sliding-window flat-array backward DP over [0..maxU] for pure SR15 probability intervals. */
export function solveProbabilityGrid(
  sid0: number,
  maxU: Triple,
  budget: CertifiedEvidenceBudget,
): ProbabilityGrid | null {
  const u0Max = maxU[0];
  const u1Max = maxU[1];
  const u2Max = maxU[2];
  const s2 = u2Max + 1;
  const s1 = (u1Max + 1) * s2;
  const total = (u0Max + 1) * s1;
  if (total > MAX_DP_GRID_CELLS) return null;
  if (sid0 === TERMINAL) {
    const lo = new Float64Array(total).fill(1);
    const hi = new Float64Array(total).fill(1);
    return { lo, hi, s1, s2, maxU };
  }

  // 11 ring-buffer slots + 1 milestone slice, each holding (lo, hi) Float64Arrays.
  const workBytes = 12 * 2 * Float64Array.BYTES_PER_ELEMENT * total;
  try {
    budget.reserve(workBytes);
    budget.check();
    const reach = reachableMask(sid0);
    const ringLo = Array.from({ length: 11 }, () => new Float64Array(total));
    const ringHi = Array.from({ length: 11 }, () => new Float64Array(total));
    let milestoneLo = new Float64Array(total).fill(1);
    let milestoneHi = new Float64Array(total).fill(1);
    let activeMilestone = TERMINAL;

    for (let s = TERMINAL - 1; s >= sid0; s--) {
      if (sid0 < 150 && s >= 150 && s < 300) continue;
      const m = bandMilestone(s);
      if (m !== activeMilestone) {
        // The milestone s = m was just computed before entering the lower band.
        milestoneLo = ringLo[m % 11]!.slice();
        milestoneHi = ringHi[m % 11]!.slice();
        activeMilestone = m;
      }
      if (!reach[s]) continue;
      budget.check();
      const outLo = ringLo[s % 11]!;
      const outHi = ringHi[s % 11]!;
      outLo.fill(0);
      outHi.fill(0);
      const edges = EDGES[s as StateId];
      const e0 = edges[0], e1 = edges[1], e2 = edges[2];
      const gLo0 = e0[1] === activeMilestone ? milestoneLo : ringLo[e0[1] % 11]!;
      const gHi0 = e0[1] === activeMilestone ? milestoneHi : ringHi[e0[1] % 11]!;
      const nLo0 = e0[2] === activeMilestone ? milestoneLo : ringLo[e0[2] % 11]!;
      const nHi0 = e0[2] === activeMilestone ? milestoneHi : ringHi[e0[2] % 11]!;
      const gLo1 = e1[1] === activeMilestone ? milestoneLo : ringLo[e1[1] % 11]!;
      const gHi1 = e1[1] === activeMilestone ? milestoneHi : ringHi[e1[1] % 11]!;
      const nLo1 = e1[2] === activeMilestone ? milestoneLo : ringLo[e1[2] % 11]!;
      const nHi1 = e1[2] === activeMilestone ? milestoneHi : ringHi[e1[2] % 11]!;
      const gLo2 = e2[1] === activeMilestone ? milestoneLo : ringLo[e2[1] % 11]!;
      const gHi2 = e2[1] === activeMilestone ? milestoneHi : ringHi[e2[1] % 11]!;
      const nLo2 = e2[2] === activeMilestone ? milestoneLo : ringLo[e2[2] % 11]!;
      const nHi2 = e2[2] === activeMilestone ? milestoneHi : ringHi[e2[2] % 11]!;
      const pm0 = e0[0], qm0 = 1000 - pm0;
      const pm1 = e1[0], qm1 = 1000 - pm1;
      const pm2 = e2[0], qm2 = 1000 - pm2;
      const minUses = minPositiveUses(s);

      const { blue, purple, groups } = bandSpend(sid0, s);
      const blueLimit = u0Max - blue, purpleLimit = u1Max - purple;
      for (let u0 = 0; u0 <= blueLimit; u0++) {
        const base0 = u0 * s1;
        for (let u1 = 0; u1 <= purpleLimit; u1++) {
          const base1 = base0 + u1 * s2;
          const u2Start = minUses - (u0 + u1);
          const last = yellowLimit(groups, blueLimit - u0, purpleLimit - u1, u2Max);
          for (let u2 = u2Start > 0 ? u2Start : 0; u2 <= last; u2++) {
            const idx = base1 + u2;
            let bestLo = 0;
            let bestHi = 0;
            if (u0 > 0) {
              const ci = idx - s1;
              if (pm0 === 1000) {
                bestLo = gLo0[ci]!;
                bestHi = gHi0[ci]!;
              } else {
                const gl = gLo0[ci]!, nl = nLo0[ci]!;
                const gh = gHi0[ci]!, nh = nHi0[ci]!;
                if (gl === 1 && nl === 1) {
                  bestLo = 1;
                } else if (gl !== 0 || nl !== 0) {
                  const dLo = (pm0 * gl + qm0 * nl) / 1000;
                  bestLo = dLo < DP_TINY_CUTOFF ? 0 : dLo * DP_LO_SCALE;
                }
                if (gh === 1 && nh === 1) {
                  bestHi = 1;
                } else if (gh !== 0 || nh !== 0) {
                  const dHi = (pm0 * gh + qm0 * nh) / 1000;
                  const hi = dHi < DP_TINY_CUTOFF ? DP_TINY_UPPER : dHi * DP_HI_SCALE;
                  bestHi = hi > 1 ? 1 : hi;
                }
              }
            }
            if (u1 > 0) {
              const ci = idx - s2;
              if (pm1 === 1000) {
                const lo = gLo1[ci]!, hi = gHi1[ci]!;
                if (lo > bestLo) bestLo = lo;
                if (hi > bestHi) bestHi = hi;
              } else {
                const gl = gLo1[ci]!, nl = nLo1[ci]!;
                const gh = gHi1[ci]!, nh = nHi1[ci]!;
                if (gl === 1 && nl === 1) {
                  bestLo = 1;
                } else if (gl !== 0 || nl !== 0) {
                  const dLo = (pm1 * gl + qm1 * nl) / 1000;
                  const lo = dLo < DP_TINY_CUTOFF ? 0 : dLo * DP_LO_SCALE;
                  if (lo > bestLo) bestLo = lo;
                }
                if (gh === 1 && nh === 1) {
                  bestHi = 1;
                } else if (gh !== 0 || nh !== 0) {
                  const dHi = (pm1 * gh + qm1 * nh) / 1000;
                  const hi = dHi < DP_TINY_CUTOFF ? DP_TINY_UPPER : dHi * DP_HI_SCALE;
                  if (hi > bestHi) bestHi = hi > 1 ? 1 : hi;
                }
              }
            }
            if (u2 > 0) {
              const ci = idx - 1;
              if (pm2 === 1000) {
                const lo = gLo2[ci]!, hi = gHi2[ci]!;
                if (lo > bestLo) bestLo = lo;
                if (hi > bestHi) bestHi = hi;
              } else {
                const gl = gLo2[ci]!, nl = nLo2[ci]!;
                const gh = gHi2[ci]!, nh = nHi2[ci]!;
                if (gl === 1 && nl === 1) {
                  bestLo = 1;
                } else if (gl !== 0 || nl !== 0) {
                  const dLo = (pm2 * gl + qm2 * nl) / 1000;
                  const lo = dLo < DP_TINY_CUTOFF ? 0 : dLo * DP_LO_SCALE;
                  if (lo > bestLo) bestLo = lo;
                }
                if (gh === 1 && nh === 1) {
                  bestHi = 1;
                } else if (gh !== 0 || nh !== 0) {
                  const dHi = (pm2 * gh + qm2 * nh) / 1000;
                  const hi = dHi < DP_TINY_CUTOFF ? DP_TINY_UPPER : dHi * DP_HI_SCALE;
                  if (hi > bestHi) bestHi = hi > 1 ? 1 : hi;
                }
              }
            }
            outLo[idx] = bestLo;
            outHi[idx] = bestHi;
          }
        }
      }
    }
    return { lo: ringLo[sid0 % 11]!.slice(), hi: ringHi[sid0 % 11]!.slice(), s1, s2, maxU };
  } finally {
    budget.release(workBytes);
  }
}

export function evaluateZeroDistributionCertification(
  current: BGuardCurrent,
  p0: Q,
  sid: number,
  plan: JointSourcePlan,
): BGuardEarlyCertification | null {
  if (sid === TERMINAL && current.status === 'complete') {
    return { kind: 'terminal_complete', certifiedThrough: 0 };
  }
  if (cmp(p0, CERTAIN) >= 0) {
    return { kind: 'p0_ceiling', certifiedThrough: 0 };
  }
  const d0 = plan.dates[0];
  const d14 = plan.dates[14];
  if (!d0 || !d14) return null;
  if (KIT_INDICES.every((k) => d14.minUnits[k] === d0.minUnits[k] && d14.maxUnits[k] === d0.minUnits[k])) {
    return { kind: 'zero_gain_support', certifiedThrough: 0 };
  }
  if (d14.maxUnits[0] + d14.maxUnits[1] + d14.maxUnits[2] < minPositiveUses(sid)) {
    return { kind: 'unreachable_support', certifiedThrough: 0 };
  }
  return null;
}

/** Schedule-aware cohort-stratified 1D marginal + Union Bound envelope for D1..D14. */
export function compute1DMarginalBounds(
  plan: JointSourcePlan,
  priors: readonly Q[],
  sid: number,
  p0: Q,
  budget: CertifiedEvidenceBudget,
): BGuardFuturePBound[] | null {
  if (sid === TERMINAL || plan.dates.length < 15) return null;
  const caps = CAPS[sid as StateId];
  const pieceCaps: Triple = [
    Math.max(0, 10 * caps[0] - plan.stock[0]),
    Math.max(0, 10 * caps[1] - plan.stock[1]),
    Math.max(0, 10 * caps[2] - plan.stock[2]),
  ];
  try {
    budget.reserve(MARGINAL_WORKSPACE_BYTES);
    budget.check();
    const marginals = compute1DMarginals(plan, pieceCaps, () => budget.check());
    const cohortCount = plan.descriptor.cohortCount;
    const u0: [number, number, number] = [
      Math.min(caps[0], Math.floor(plan.stock[0] / 10)),
      Math.min(caps[1], Math.floor(plan.stock[1] / 10)),
      Math.min(caps[2], Math.floor(plan.stock[2] / 10)),
    ];
    const maxU: [number, number, number] = [u0[0], u0[1], u0[2]];
    for (let c = 0; c < cohortCount; c++) {
      for (let d = 1; d <= 14; d++) {
        const cohortPlan = plan.dates[d]!.cohorts[c]!;
        for (const k of KIT_INDICES) {
          const qHi = upperQuantile(marginals[c]![d]![k]!, 1e-4, cohortPlan.rawMax[k], pieceCaps[k]);
          const u = Math.min(caps[k], Math.floor((plan.stock[k] + qHi.pieces) / 10));
          if (u > maxU[k]) maxU[k] = u;
        }
      }
    }
    const grid = solveProbabilityGrid(sid, maxU, budget);
    if (!grid) return null;

    const priorBounds = priors.map(rationalBound);
    const p0Bound = rationalBound(p0);
    const bounds: BGuardFuturePBound[] = [];

    for (let d = 1; d <= 14; d++) {
      budget.check();
      const datePlan = plan.dates[d]!;
      let mixLo = 0;
      let mixHi = 0;
      for (let c = 0; c < cohortCount; c++) {
        const cohortPlan = datePlan.cohorts[c]!;
        let bestCohortHi = 1;
        let bestCohortLo = 0;
        for (const eps of EPS_CANDIDATES) {
          // Upper bound via Union Bound over colors
          let fitsHi = true;
          let tailSumHi = 0;
          const uHi: [number, number, number] = [0, 0, 0];
          for (const k of KIT_INDICES) {
            const qHi = upperQuantile(marginals[c]![d]![k]!, eps, cohortPlan.rawMax[k], pieceCaps[k]);
            const u = Math.min(caps[k], Math.floor((plan.stock[k] + qHi.pieces) / 10));
            if (u > grid.maxU[k]) {
              fitsHi = false;
              break;
            }
            uHi[k] = u;
            tailSumHi = Math.min(1, plusHi(tailSumHi, qHi.tailHi));
          }
          if (fitsHi) {
            const idx = uHi[0] * grid.s1 + uHi[1] * grid.s2 + uHi[2];
            const pCornerHi = grid.hi[idx]!;
            const oneMinus = pCornerHi >= 1 ? 0 : up(1 - pCornerHi);
            const ub = Math.min(1, plusHi(pCornerHi, timesHi(tailSumHi, oneMinus)));
            if (ub < bestCohortHi) bestCohortHi = ub;
          }

          // Lower bound via Union Bound over colors
          let fitsLo = true;
          let tailSumLo = 0;
          const uLo: [number, number, number] = [0, 0, 0];
          for (const k of KIT_INDICES) {
            const qLo = lowerQuantile(marginals[c]![d]![k]!, eps, cohortPlan.rawMin[k], pieceCaps[k]);
            const u = Math.min(caps[k], Math.floor((plan.stock[k] + qLo.pieces) / 10));
            if (u > grid.maxU[k]) {
              fitsLo = false;
              break;
            }
            uLo[k] = u;
            tailSumLo = Math.min(1, plusHi(tailSumLo, qLo.tailHi));
          }
          if (fitsLo) {
            const idx = uLo[0] * grid.s1 + uLo[1] * grid.s2 + uLo[2];
            const pCornerLo = grid.lo[idx]!;
            const retainLo = tailSumLo >= 1 ? 0 : Math.max(0, down(1 - tailSumLo));
            const lb = timesLo(retainLo, pCornerLo);
            if (lb > bestCohortLo) bestCohortLo = lb;
          }
        }
        mixLo = plusLo(mixLo, timesLo(priorBounds[c]!.lower, bestCohortLo));
        mixHi = Math.min(1, plusHi(mixHi, timesHi(priorBounds[c]!.upper, bestCohortHi)));
      }
      const lower = Math.max(p0Bound.lower, Math.min(1, mixLo));
      const upper = Math.max(lower, Math.min(1, mixHi));
      bounds.push({ day: d, lower, upper });
    }

    // Exact day-monotonicity tightening: U_1 <= ... <= U_14 pathwise.
    for (let i = 1; i < bounds.length; i++) {
      if (bounds[i]!.lower < bounds[i - 1]!.lower) bounds[i]!.lower = bounds[i - 1]!.lower;
      if (bounds[i]!.lower > bounds[i]!.upper) throw new Error('b_guard_marginal_enclosure');
    }
    for (let i = bounds.length - 2; i >= 0; i--) {
      if (bounds[i]!.upper > bounds[i + 1]!.upper) bounds[i]!.upper = bounds[i + 1]!.upper;
      if (bounds[i]!.lower > bounds[i]!.upper) throw new Error('b_guard_marginal_enclosure');
    }
    return bounds;
  } finally {
    budget.release(MARGINAL_WORKSPACE_BYTES);
  }
}

export function tailBoundsForEarlyCertification(
  early: BGuardEarlyCertification,
  p0: Q,
): { day: number; lower: number; upper: number; exactP?: Q }[] {
  const start = early.certifiedThrough + 1;
  if (early.kind === 'terminal_complete') {
    return Array.from({ length: 14 - early.certifiedThrough }, (_, i) => ({
      day: start + i, lower: 1, upper: 1, exactP: ONE,
    }));
  }
  if (early.kind === 'p0_ceiling') {
    const exactOne = cmp(p0, ONE) === 0;
    const p0Lo = rationalBound(p0).lower;
    return Array.from({ length: 14 - early.certifiedThrough }, (_, i) => ({
      day: start + i, lower: exactOne ? 1 : p0Lo, upper: 1, ...(exactOne ? { exactP: ONE } : {}),
    }));
  }
  if (early.kind === 'zero_gain_support') {
    const p0Bound = rationalBound(p0);
    return Array.from({ length: 14 - early.certifiedThrough }, (_, i) => ({
      day: start + i, lower: p0Bound.lower, upper: p0Bound.upper, exactP: p0,
    }));
  }
  if (early.kind === 'unreachable_support') {
    return Array.from({ length: 14 - early.certifiedThrough }, (_, i) => ({
      day: start + i, lower: 0, upper: 0, exactP: ZERO,
    }));
  }
  if (early.kind === 'online_tail_bound' || early.kind === 'adaptive_d0_bound') {
    const exactOne = cmp(p0, ONE) === 0;
    const p0Lo = rationalBound(p0).lower;
    return Array.from({ length: 14 - early.certifiedThrough }, (_, i) => ({
      day: start + i, lower: exactOne ? 1 : p0Lo, upper: 1, ...(exactOne ? { exactP: ONE } : {}),
    }));
  }
  return early.futurePBounds.map((row) => ({ day: row.day, lower: row.lower, upper: row.upper }));
}

// The adaptive first-batch comparison reuses the certified scalar convolution and dispatch model.
export { buildBox1DPowers, buildDispatch1D, buildIntervalPmf, convolve1D, dispatchRawModels, impulse1D, pow1D };
