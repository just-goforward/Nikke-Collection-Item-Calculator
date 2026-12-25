import type { Q } from '../../shared/certifiedRational.ts';
import { CAPS, EDGES, KIT_INDICES, minPositiveUses, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { down, rationalBound } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import {
  bandMilestone, compute1DMarginals, DP_LO_SCALE, DP_TINY_CUTOFF, lowerQuantile,
  plusHi, plusLo, reachableMask, timesLo,
} from './earlyCertification.ts';

import { bandSpend, yellowLimit } from './reachableStock.ts';

const MAX_RESCUE_SUPPLY_CELLS = 32_768;
const MAX_RESCUE_STOCK_CELLS = 32_768;
const MARGINAL_WORKSPACE_BYTES = 512 * 1024;
const RESCUE_EPS_LEVELS = [0, 1e-3, 4e-3, 1e-2, 2e-2, 4e-2, 7e-2, 1.1e-1, 1.6e-1, 2.2e-1, 2.8e-1, 3.2e-1] as const;

export type ForcedBatchStep = {
  state: StateId;
  edge: readonly [number, number, number];
};

export type RescueLowerWitness = {
  firstLower: readonly [number, number, number];
  batchLower: readonly number[];
};

type NestedCorner = {
  u0: number;
  u1: number;
  u2: number;
  q: number;
  idx: number;
};

function edgeLo(pm: number, gl: number, nl: number): number {
  if (pm === 1000) return gl;
  if (gl === 1 && nl === 1) return 1;
  if (gl === 0 && nl === 0) return 0;
  const dLo = (pm * gl + (1000 - pm) * nl) / 1000;
  return dLo < DP_TINY_CUTOFF ? 0 : dLo * DP_LO_SCALE;
}

/**
 * Sound depletion-and-rescue Bellman lower witness for adaptive NOW utility.
 *
 * Feasible non-anticipating policy: spend current kits immediately (zero calendar toll),
 * stopping on SR15 success; only upon non-terminal depletion at state s, pick the best
 * future rescue day d in [firstDay..horizon] using the accumulated supply S_d.
 * All supply expectations use cohort-conditional nested 1D layer-cake lower envelopes
 * with downward IEEE-754 rounding and upward-rounded waiting tolls.
 */
export function computeRescueLowerWitness(
  sid: StateId,
  stock: Triple,
  plan: JointSourcePlan,
  priors: readonly Q[],
  horizon: number,
  firstDay: number,
  tollHiByDay: readonly number[],
  curKit: KitIndex | null,
  batchPath: readonly ForcedBatchStep[],
  budget: CertifiedEvidenceBudget,
): RescueLowerWitness | null {
  if (sid === TERMINAL || horizon < 1 || firstDay < 1 || firstDay > horizon || plan.dates.length <= horizon) {
    return null;
  }
  const caps = CAPS[sid];
  const u0: Triple = [
    Math.min(caps[0], Math.floor(stock[0] / 10)),
    Math.min(caps[1], Math.floor(stock[1] / 10)),
    Math.min(caps[2], Math.floor(stock[2] / 10)),
  ];
  if (u0[0] + u0[1] + u0[2] === 0) return null;
  const stockS2 = u0[2] + 1;
  const stockS1 = (u0[1] + 1) * stockS2;
  const stockTotal = (u0[0] + 1) * stockS1;
  if (stockTotal > MAX_RESCUE_STOCK_CELLS) return null;

  const limit = batchPath.length;
  if (curKit === null ? limit > 0 : limit < 1 || limit > u0[curKit]) return null;

  // Leftover pieces strictly retained after spending u0 kits (always >= 0).
  const rem: Triple = [
    Math.min(10 * caps[0], Math.max(0, stock[0] - 10 * u0[0])),
    Math.min(10 * caps[1], Math.max(0, stock[1] - 10 * u0[1])),
    Math.min(10 * caps[2], Math.max(0, stock[2] - 10 * u0[2])),
  ];
  const pieceCaps: Triple = [
    Math.max(0, 10 * caps[0] - rem[0]),
    Math.max(0, 10 * caps[1] - rem[1]),
    Math.max(0, 10 * caps[2] - rem[2]),
  ];

  const cohortCount = plan.descriptor.cohortCount;
  const priorLower = priors.map((p) => rationalBound(p).lower);
  const reach = reachableMask(sid);

  // Step 1: Build nested increasing supply corners (v_0 <= v_1 <= ... <= v_m) per (cohort, day).
  const corners: NestedCorner[][][] = Array.from({ length: cohortCount }, () =>
    Array.from({ length: horizon + 1 }, () => []),
  );
  const maxSupplyU: [number, number, number] = [0, 0, 0];

  try {
    budget.reserve(MARGINAL_WORKSPACE_BYTES);
    budget.check();
    const marginals = compute1DMarginals(plan, pieceCaps, () => budget.check());
    for (let c = 0; c < cohortCount; c++) {
      for (let d = firstDay; d <= horizon; d++) {
        const cohortPlan = plan.dates[d]!.cohorts[c]!;
        const list = corners[c]![d]!;
        for (const eps of RESCUE_EPS_LEVELS) {
          let tailSum = 0;
          const u: [number, number, number] = [0, 0, 0];
          for (const k of KIT_INDICES) {
            const qLo = lowerQuantile(marginals[c]![d]![k]!, eps, cohortPlan.rawMin[k], pieceCaps[k]);
            u[k] = Math.min(caps[k], Math.floor((rem[k] + qLo.pieces) / 10));
            tailSum = Math.min(1, plusHi(tailSum, qLo.tailHi));
          }
          const q = tailSum >= 1 ? 0 : Math.max(0, down(1 - tailSum));
          if (q <= 0) continue;
          const prev = list.at(-1);
          if (prev) {
            // Componentwise monotonicity holds because lowerQuantile is non-decreasing in eps.
            if (u[0] < prev.u0 || u[1] < prev.u1 || u[2] < prev.u2) continue;
            if (u[0] === prev.u0 && u[1] === prev.u1 && u[2] === prev.u2) {
              if (q > prev.q) prev.q = q;
              continue;
            }
          }
          list.push({ u0: u[0], u1: u[1], u2: u[2], q, idx: 0 });
          if (u[0] > maxSupplyU[0]) maxSupplyU[0] = u[0];
          if (u[1] > maxSupplyU[1]) maxSupplyU[1] = u[1];
          if (u[2] > maxSupplyU[2]) maxSupplyU[2] = u[2];
        }
      }
    }
  } finally {
    budget.release(MARGINAL_WORKSPACE_BYTES);
  }

  const supS2 = maxSupplyU[2] + 1;
  const supS1 = (maxSupplyU[1] + 1) * supS2;
  const supTotal = (maxSupplyU[0] + 1) * supS1;
  if (supTotal > MAX_RESCUE_SUPPLY_CELLS) return null;

  for (let c = 0; c < cohortCount; c++) {
    for (let d = firstDay; d <= horizon; d++) {
      for (const corner of corners[c]![d]!) {
        corner.idx = corner.u0 * supS1 + corner.u1 * supS2 + corner.u2;
      }
    }
  }

  // Step 2: Single rolling sweep over [0..maxSupplyU] to compute rescue boundary R[s].
  const rescueBoundary = new Float64Array(TERMINAL + 1);
  rescueBoundary[TERMINAL] = 1;
  const supWorkBytes = 12 * Float64Array.BYTES_PER_ELEMENT * supTotal;
  try {
    budget.reserve(supWorkBytes);
    budget.check();
    const ringLo = Array.from({ length: 11 }, () => new Float64Array(supTotal));
    let milestoneLo = new Float64Array(supTotal).fill(1);
    let activeMilestone = TERMINAL;
    const u0Max = maxSupplyU[0], u1Max = maxSupplyU[1], u2Max = maxSupplyU[2];

    for (let s = TERMINAL - 1; s >= sid; s--) {
      if (sid < 150 && s >= 150 && s < 300) continue;
      const m = bandMilestone(s);
      if (m !== activeMilestone) {
        milestoneLo = ringLo[m % 11]!.slice();
        activeMilestone = m;
      }
      if (!reach[s]) continue;
      budget.check();
      const outLo = ringLo[s % 11]!;
      outLo.fill(0);
      const edges = EDGES[s as StateId];
      const e0 = edges[0], e1 = edges[1], e2 = edges[2];
      const g0 = e0[1] === activeMilestone ? milestoneLo : ringLo[e0[1] % 11]!;
      const n0 = e0[2] === activeMilestone ? milestoneLo : ringLo[e0[2] % 11]!;
      const g1 = e1[1] === activeMilestone ? milestoneLo : ringLo[e1[1] % 11]!;
      const n1 = e1[2] === activeMilestone ? milestoneLo : ringLo[e1[2] % 11]!;
      const g2 = e2[1] === activeMilestone ? milestoneLo : ringLo[e2[1] % 11]!;
      const n2 = e2[2] === activeMilestone ? milestoneLo : ringLo[e2[2] % 11]!;
      const pm0 = e0[0], pm1 = e1[0], pm2 = e2[0];
      const minUses = minPositiveUses(s);

      for (let i0 = 0; i0 <= u0Max; i0++) {
        const base0 = i0 * supS1;
        for (let i1 = 0; i1 <= u1Max; i1++) {
          const base1 = base0 + i1 * supS2;
          const i2Start = minUses - (i0 + i1);
          for (let i2 = i2Start > 0 ? i2Start : 0; i2 <= u2Max; i2++) {
            const idx = base1 + i2;
            let best = 0;
            if (i0 > 0) {
              const v = edgeLo(pm0, g0[idx - supS1]!, n0[idx - supS1]!);
              if (v > best) best = v;
            }
            if (i1 > 0) {
              const v = edgeLo(pm1, g1[idx - supS2]!, n1[idx - supS2]!);
              if (v > best) best = v;
            }
            if (i2 > 0) {
              const v = edgeLo(pm2, g2[idx - 1]!, n2[idx - 1]!);
              if (v > best) best = v;
            }
            outLo[idx] = best;
          }
        }
      }

      // Layer-cake lower bound for E[P_s(S_d)] minus upward-rounded toll_d.
      let bestR = 0;
      for (let d = firstDay; d <= horizon; d++) {
        const toll = tollHiByDay[d]!;
        let mixLo = 0;
        for (let c = 0; c < cohortCount; c++) {
          const list = corners[c]![d]!;
          let cohortLo = 0;
          let prevP = 0;
          for (let j = 0; j < list.length; j++) {
            const corner = list[j]!;
            const p = outLo[corner.idx]!;
            if (p > prevP) {
              const diff = Math.max(0, down(p - prevP));
              if (diff > 0) cohortLo = plusLo(cohortLo, timesLo(diff, corner.q));
              prevP = p;
            }
          }
          mixLo = plusLo(mixLo, timesLo(priorLower[c]!, cohortLo));
        }
        if (mixLo > toll) {
          const net = Math.max(0, down(mixLo - toll));
          if (net > bestR) bestR = net;
        }
      }
      rescueBoundary[s] = bestR;
    }
  } finally {
    budget.release(supWorkBytes);
  }

  // Step 3: Rolling Bellman sweep over [0..u0] with depletion boundary A(s, 0) = rescueBoundary[s].
  const rootIdx = u0[0] * stockS1 + u0[1] * stockS2 + u0[2];
  const strides: readonly [number, number, number] = [stockS1, stockS2, 1];
  const curStride = curKit !== null ? strides[curKit] : 0;
  const greatVal = new Float64Array(limit);
  const normalVal = new Float64Array(limit);
  for (let i = 0; i < limit; i++) {
    const [, g, n] = batchPath[i]!.edge;
    if (g === TERMINAL) greatVal[i] = 1;
    if (n === TERMINAL) normalVal[i] = 1;
  }
  const firstLower: [number, number, number] = [0, 0, 0];

  const stockWorkBytes = 12 * Float64Array.BYTES_PER_ELEMENT * stockTotal;
  try {
    budget.reserve(stockWorkBytes);
    budget.check();
    const ringLo = Array.from({ length: 11 }, () => new Float64Array(stockTotal));
    let milestoneLo = new Float64Array(stockTotal).fill(1);
    let activeMilestone = TERMINAL;
    const u0Max = u0[0], u1Max = u0[1], u2Max = u0[2];

    for (let s = TERMINAL - 1; s >= sid; s--) {
      if (sid < 150 && s >= 150 && s < 300) continue;
      const m = bandMilestone(s);
      if (m !== activeMilestone) {
        milestoneLo = ringLo[m % 11]!.slice();
        activeMilestone = m;
      }
      if (!reach[s]) continue;
      budget.check();
      const outLo = ringLo[s % 11]!;
      const edges = EDGES[s as StateId];
      const e0 = edges[0], e1 = edges[1], e2 = edges[2];
      const g0 = e0[1] === activeMilestone ? milestoneLo : ringLo[e0[1] % 11]!;
      const n0 = e0[2] === activeMilestone ? milestoneLo : ringLo[e0[2] % 11]!;
      const g1 = e1[1] === activeMilestone ? milestoneLo : ringLo[e1[1] % 11]!;
      const n1 = e1[2] === activeMilestone ? milestoneLo : ringLo[e1[2] % 11]!;
      const g2 = e2[1] === activeMilestone ? milestoneLo : ringLo[e2[1] % 11]!;
      const n2 = e2[2] === activeMilestone ? milestoneLo : ringLo[e2[2] % 11]!;
      const pm0 = e0[0], pm1 = e1[0], pm2 = e2[0];
      const floorR = rescueBoundary[s]!;

      if (s === sid) {
        // Only root forced actions are needed at s = sid.
        if (u0Max > 0) firstLower[0] = edgeLo(pm0, g0[rootIdx - stockS1]!, n0[rootIdx - stockS1]!);
        if (u1Max > 0) firstLower[1] = edgeLo(pm1, g1[rootIdx - stockS2]!, n1[rootIdx - stockS2]!);
        if (u2Max > 0) firstLower[2] = edgeLo(pm2, g2[rootIdx - 1]!, n2[rootIdx - 1]!);
        break;
      }

      // This sweep starts with a fixed balance. The fresh-supply sweep
      // above deliberately keeps every cell, since rescue can start anywhere.
      const { blue, purple, groups } = bandSpend(sid, s);
      const blueLimit = u0Max - blue, purpleLimit = u1Max - purple;
      for (let i0 = 0; i0 <= blueLimit; i0++) {
        const base0 = i0 * stockS1;
        for (let i1 = 0; i1 <= purpleLimit; i1++) {
          const base1 = base0 + i1 * stockS2;
          const last = yellowLimit(groups, blueLimit - i0, purpleLimit - i1, u2Max);
          for (let i2 = 0; i2 <= last; i2++) {
            const idx = base1 + i2;
            let best = floorR;
            if (i0 > 0) {
              const v = edgeLo(pm0, g0[idx - stockS1]!, n0[idx - stockS1]!);
              if (v > best) best = v;
            }
            if (i1 > 0) {
              const v = edgeLo(pm1, g1[idx - stockS2]!, n1[idx - stockS2]!);
              if (v > best) best = v;
            }
            if (i2 > 0) {
              const v = edgeLo(pm2, g2[idx - 1]!, n2[idx - 1]!);
              if (v > best) best = v;
            }
            outLo[idx] = best;
          }
        }
      }

      for (let i = 0; i < limit; i++) {
        const [, g, n] = batchPath[i]!.edge;
        const remIdx = rootIdx - (i + 1) * curStride;
        if (g === s) greatVal[i] = outLo[remIdx]!;
        if (n === s) normalVal[i] = outLo[remIdx]!;
      }
    }
  } finally {
    budget.release(stockWorkBytes);
  }

  const batchLower: number[] = Array(limit + 1).fill(0);
  for (let n = 1; n <= limit; n++) {
    const last = batchPath[n - 1]!.edge;
    let v = edgeLo(last[0], greatVal[n - 1]!, last[0] === 1000 ? greatVal[n - 1]! : normalVal[n - 1]!);
    for (let i = n - 2; i >= 0; i--) {
      v = edgeLo(batchPath[i]!.edge[0], greatVal[i]!, v);
    }
    batchLower[n] = v;
  }

  return { firstLower, batchLower };
}
