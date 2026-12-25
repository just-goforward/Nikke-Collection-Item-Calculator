import { fromBinary64, q, cmp, type Q } from '../../shared/certifiedRational.ts';
import { BOX_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { down, rationalBound, up } from '../serviceH14/numeric.ts';
import type { BGuardH14Date } from './types.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import {
  buildBox1DPowers, buildDispatch1D, buildIntervalPmf, convolve1D, dispatchRawModels, impulse1D,
  plusHi, plusLo, pow1D, timesHi, timesLo, type Pmf1D,
} from './earlyCertification.ts';
import { boundPairedCurrentBatch } from './pairedBatch.ts';
import { boundDepletionBatch } from './depletionBatch.ts';

const XP = [2, 5, 10] as const;
const REMAINDER = 9 * (XP[0] + XP[1] + XP[2]);
const LAMBDA = q(1, 400);
const WORK_BYTES = 4 * 1024 * 1024;
type Epoch = { day: number; at: number };
type Boards = ReturnType<typeof dispatchRawModels>[number];
type Envelope = { peak: number; last: Float64Array; prior: Float64Array; initialMiss: number };
export type ShiftedBatchBound = {
  /** WAIT compared with the best immediate first use, over all colours. */
  lower?: number;
  /** Each entry bounds WAIT minus the best continuation after exactly this prefix. Entry zero is unused. */
  upperByUses: readonly number[];
  /** Maximum prefix proved within one day of toll. A longer witness is feasible after every shorter prefix. */
  certifiedUses: number;
};

function weightedPieces(p: readonly number[]): number {
  return XP[0] * p[0]! + XP[1] * p[1]! + XP[2] * p[2]!;
}

function boxPowers(box: typeof BOX_LAWS.regular | typeof BOX_LAWS.boxII, cap: number) {
  const outcomes = box.map(({ pieces, mass }) => ({ pieces: [weightedPieces(pieces), 0, 0] as const, mass }));
  return buildBox1DPowers(outcomes, 0, 8, cap);
}

/** Weight each joint physical outcome before convolution. No cross-colour independence assumption. */
function weightedDispatch(boards: Boards, regular: ReturnType<typeof boxPowers>,
  boxII: ReturnType<typeof boxPowers>, cap: number, check: () => void): Pmf1D {
  const lo = new Float64Array(cap + 1), hi = new Float64Array(cap + 1);
  for (const board of boards) {
    check();
    const r = regular[board.raw[3]!]!, b = boxII[board.raw[4]!]!, loose = weightedPieces(board.raw);
    for (let i = 0; i < r.hi.length; i++) {
      if (!r.hi[i]) continue;
      for (let j = 0; j < b.hi.length; j++) {
        if (!b.hi[j]) continue;
        const v = Math.min(cap, loose + i + j);
        lo[v] = plusLo(lo[v]!, timesLo(board.lo, timesLo(r.lo[i]!, b.lo[j]!)));
        hi[v] = plusHi(hi[v]!, timesHi(board.hi, timesHi(r.hi[i]!, b.hi[j]!)));
      }
    }
  }
  return buildIntervalPmf(lo, hi);
}

/**
 * If unfinished, the best WAIT policy cannot abandon before the final epoch whenever the
 * next receipt alone offers a strictly positive net continuation in every latent cohort.
 * At SR10 or later one blue roll has at least 12/1000 terminal probability.
 * These checks intentionally decline unfamiliar laws, gaps and intra-day splits.
 */
function projectSchedule(plan: JointSourcePlan, priors: readonly Q[], cap: number,
  maxNextToll: number, check: () => void): Pmf1D[][] | null {
  const { events, laws, cohortCount } = plan.descriptor;
  if (laws.some(law => law.kind === 'finite') || events.length > 128) return null;
  const steps: { lawId: string; count: number }[][] = Array.from({ length: 15 }, () => []);
  let references = 0;
  for (const e of events) for (const ref of e.refs) {
    if (!ref.count) continue;
    if (++references > 128 || ref.count > 64 || !steps[e.day]) return null;
    steps[e.day]!.push(ref);
  }
  if (steps.slice(1).some(day => !day.some(r => r.lawId === 'dispatch-board-v1'))) return null;
  const raw = dispatchRawModels(cohortCount, check);
  const regular = boxPowers(BOX_LAWS.regular, cap), boxII = boxPowers(BOX_LAWS.boxII, cap);
  const regularSingle = buildIntervalPmf(regular[1]!.lo, regular[1]!.hi);
  const boxIISingle = buildIntervalPmf(boxII[1]!.lo, boxII[1]!.hi);
  const rows: Pmf1D[][] = [];
  for (let c = 0; c < cohortCount; c++) {
    if (priors[c]!.n === 0n) continue;
    const boards = raw[c]!;
    const blue = buildDispatch1D(boards, 0, 10, check);
    const ready = Math.max(0, down((blue.pmf[10] ?? 0) - blue.l1));
    if (timesLo(ready, down(12 / 1000)) <= maxNextToll) return null;
    const dispatch = weightedDispatch(boards, regular, boxII, cap, check);
    let pmf = impulse1D(0, cap);
    const dates = [pmf];
    for (let d = 1; d <= 14; d++) {
      for (const ref of steps[d]!) {
        let one: Pmf1D;
        if (ref.lawId === 'dispatch-board-v1') one = dispatch;
        else if (ref.lawId === 'regular-box-v1') one = regularSingle;
        else if (ref.lawId === 'box-ii-v1') one = boxIISingle;
        else {
          const m = /^deterministic:(\d+),(\d+),(\d+)$/.exec(ref.lawId);
          if (!m) return null;
          const w = weightedPieces(m.slice(1).map(v => Math.min(cap, Number(v))));
          if (!Number.isSafeInteger(w)) return null;
          one = impulse1D(w, cap);
        }
        pmf = convolve1D(pmf, pow1D(one, ref.count, cap, check), cap, check);
      }
      dates.push(pmf);
    }
    rows[c] = dates;
  }
  return rows;
}

/**
 * All greats finish in the last SR band. Conditional on supplies, a WAIT policy has one
 * all-miss path. Pre-use n kits, then follow that path skipping its first n uses of k.
 * For a comparator prefix x, actual normal progress exceeds comparator progress by
 * max(n-x[k],0)*XP[k]. Each predecessor fixes both survival factors, including skips.
 * Independent maxima C >= actual survival and R >= actual / comparator survival give
 * actual - comparator <= C * max(0, 1 - 1/R). An impossible comparator miss uses R=∞.
 * Once the comparator reaches SR15 on ordinary XP the prepaid path must also be done.
 */
export function shiftedSurvivalEnvelope(sid: StateId, k: KitIndex, n: number, minUnits: Triple,
  check: () => void): Envelope {
  if (sid < 450 || sid >= 570 || !Number.isSafeInteger(n) || n < 1 || n > 15) throw Error('shifted_batch_domain');
  const rem = TERMINAL - sid;
  const sizes = XP.map(e => Math.ceil(rem / e));
  const step = [sizes[1]! * sizes[2]!, sizes[2]!, 1] as const;
  const cells = sizes[0]! * step[0];
  const actual = new Float64Array(cells), ratio = new Float64Array(cells);
  const last = new Float64Array(rem), prior = new Float64Array(rem);
  let initialMiss = 1;
  for (let i = 0; i < n; i++) {
    const s = sid + i * XP[k];
    if (s + XP[k] >= TERMINAL) { initialMiss = 0; break; }
    initialMiss = timesHi(initialMiss, up((1000 - EDGES[s as StateId][k][0]) / 1000));
  }
  actual[0] = ratio[0] = initialMiss;
  const x = [0, 0, 0];
  for (let i = 1; i < cells; i++) {
    if ((i & 1023) === 0) check();
    x[0] = Math.floor(i / step[0]);
    x[1] = Math.floor(i / step[1]) % sizes[1]!;
    x[2] = i % sizes[2]!;
    const progress = weightedPieces(x);
    const ahead = progress + Math.max(0, n - x[k]!) * XP[k];
    if (ahead >= rem) continue;
    let c = 0, r = 0;
    for (const j of KIT_INDICES) {
      if (!x[j]) continue;
      const parent = i - step[j];
      if (!actual[parent]) continue;
      const skip = j === k && x[k]! <= n;
      const f = 1000 - EDGES[(sid + progress - XP[j]) as StateId][j][0];
      const g = skip ? 1000 : 1000 - EDGES[(sid + ahead - XP[j]) as StateId][j][0];
      if (!g) continue;
      c = Math.max(c, skip ? actual[parent]! : timesHi(actual[parent]!, up(g / 1000)));
      r = Math.max(r, f ? timesHi(ratio[parent]!, up(g / f)) : Infinity);
    }
    actual[i] = c;
    ratio[i] = r;
    if (!(r > 1)) continue;
    const gap = r === Infinity ? c : timesHi(c, up(1 - down(1 / r)));
    prior[progress] = Math.max(prior[progress]!, gap);
    if (x[0]! >= minUnits[0] && x[1]! >= minUnits[1] && x[2]! >= minUnits[2]) {
      last[progress] = Math.max(last[progress]!, gap);
    }
  }
  for (let i = 1; i < rem; i++) prior[i] = Math.max(prior[i]!, prior[i - 1]!);
  return { peak: prior[rem - 1]!, last, prior, initialMiss };
}

/** Given raw weighted pieces Y, usable normal XP lies in [ceil((Y-153)/10), floor(Y/10)].
 * Earlier waits may have spent any prefix. Final nonterminal paths have spent all kits. */
function costUpper(env: Envelope, initial: number, cap: number, rows: Pmf1D[][],
  priors: readonly Q[], tolls: readonly { lower: number; upper: number }[], check: () => void): number {
  const last = new Float64Array(cap + 1), prior = new Float64Array(cap + 1);
  for (let v = 0; v <= cap; v++) {
    const raw = initial + v;
    const high = Math.floor(raw / 10);
    const low = Math.max(0, Math.ceil((raw - REMAINDER) / 10));
    prior[v] = env.prior[Math.min(high, env.prior.length - 1)]!;
    for (let t = low; t <= high && t < env.last.length; t++) last[v] = Math.max(last[v]!, env.last[t]!);
  }
  let total = 0;
  for (let c = 0; c < rows.length; c++) {
    const days = rows[c];
    if (!days) continue;
    let score = 0;
    for (let d = 1; d <= 14; d++) {
      check();
      const { pmf, l1 } = days[d]!, bound = d === 14 ? last : prior;
      let mean = timesHi(env.peak, l1);
      for (let v = 0; v < pmf.length; v++) mean = plusHi(mean, timesHi(bound[v]!, pmf[v]!));
      score = plusHi(score, d === 14 ? mean : timesHi(tolls[d]!.upper, mean));
    }
    total = plusHi(total, timesHi(rationalBound(priors[c]!).upper, score));
  }
  const saved = timesLo(tolls[0]!.lower, Math.max(0, down(1 - env.initialMiss)));
  return up(total - saved);
}

/** Input and schedule must already be admitted by createAdaptiveSource. This proof is independent
 * of streamed endpoint estimates. It only certifies the supplied D0 colour and valid batch. */
export function boundShiftedCurrentBatch(
  plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[], asOfMs: number,
  k: KitIndex, limit: number, budget: CertifiedEvidenceBudget,
): ShiftedBatchBound | null {
  const { stock, sid } = plan;
  if (sid < 0 || sid >= 570 || !Number.isSafeInteger(limit) || limit < 1 || limit > 15 ||
      stock[k] < 10 * limit || plan.dates.length !== 15 || priors.length !== plan.cohortCount) return null;
  // Blue deterministically crosses a milestone. If WAIT first uses a different colour,
  // our state is at least as advanced and we retained that (stronger) colour in place of blue.
  // Substitute it for the first shadow blue. Thereafter common rolls preserve state order.
  const blue = EDGES[sid as StateId][0];
  if (k === 0 && limit === 1 && blue[1] === blue[2]) return { upperByUses: [1, 0], certifiedUses: 1 };
  if (sid < 450 || epochs.length !== 14 || plan.descriptor.dependence !== 'independent-days-given-cohort') return null;
  const tolls = [];
  for (let i = 0; i < epochs.length; i++) {
    const epoch = epochs[i]!;
    const dt = epoch.at - (epochs[i - 1]?.at ?? asOfMs);
    if (epoch.day !== i + 1 || !Number.isSafeInteger(dt) || dt <= 0) return null;
    tolls.push(rationalBound(q(dt, 400 * GAME_DAY_MS)));
  }
  const initial = weightedPieces(stock);
  if (!Number.isSafeInteger(initial) || initial < 0) return null;
  const cap = Math.max(0, 10 * (TERMINAL - sid) + REMAINDER - initial);
  const check = () => budget.check();
  check();
  try {
    budget.reserve(WORK_BYTES);
    const rows = projectSchedule(plan, priors, cap, Math.max(...tolls.slice(1).map(t => t.upper)), check);
    if (!rows) return null;
    const upperByUses = [1];
    let certifiedUses = 0;
    for (let n = 1; n <= limit; n++) {
      const env = shiftedSurvivalEnvelope(sid as StateId, k, n, plan.dates[14]!.minUnits, check);
      const upper = costUpper(env, initial, cap, rows, priors, tolls, check);
      upperByUses.push(upper);
      if (cmp(fromBinary64(upper), LAMBDA) <= 0) certifiedUses = n;
    }
    for (let n = limit - 1; n >= 1; n--) upperByUses[n] = Math.min(upperByUses[n]!, upperByUses[n + 1]!);
    return { upperByUses, certifiedUses };
  } finally {
    budget.release(WORK_BYTES);
  }
}

/** Reserve the expensive pairwise comparison for inconclusive last-band
 * batches. Every bound has the same schedule, initial inventory and priors.
 * A strategy that commits to n uses is also legal after a shorter prefix. */
export function certifyCurrentTiming(
  plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[], asOfMs: number,
  k: KitIndex, n: number, budget: CertifiedEvidenceBudget, p0: Q, opening?: BGuardH14Date,
): ShiftedBatchBound | null {
  const simple = boundShiftedCurrentBatch(plan, priors, epochs, asOfMs, k, n, budget);
  if (simple?.certifiedUses === n) return simple;
  if (plan.sid < 450) {
    // A search gate only. A promising starting probability never proves
    // a timing decision, with or without a fully observed calendar.
    if (!depletionCandidate(plan.sid, p0)) return simple;
    const proof = boundDepletionBatch(plan, priors, epochs, asOfMs, k, n, budget, opening);
    if (!proof) return simple;
    // Following all n uses is feasible after every shorter prefix.
    return { upperByUses: [1, ...Array<number>(n).fill(proof.upper)], certifiedUses: proof.certifiedUses };
  }
  if (!simple) return null;
  const paired = boundPairedCurrentBatch(plan, priors, epochs, asOfMs, k, n, budget);
  if (!paired) return simple;
  const upperByUses = simple.upperByUses.map((upper, i) => i ? Math.min(upper, paired.upper) : 1);
  if (paired.lower > upperByUses[1]!) throw Error('b_guard_invalid_timing_interval');
  return {
    upperByUses, lower: paired.lower,
    certifiedUses: Math.max(simple.certifiedUses, paired.certifiedUses),
  };
}

/** Spend the extra work only when finishing before later receipts is likely.
 * SR5–9 need fewer successful rolls to reach the final segment. */
export function depletionCandidate(sid: number, p0: Q) {
  return sid >= 0 && sid < 450 && cmp(p0, sid >= 300 ? q(3, 4) : q(4, 5)) >= 0;
}
