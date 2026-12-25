import { q, type Q } from '../../shared/certifiedRational.ts';
import { BOX_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import type { Triple } from '../certified/types.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { Bound, JointSourcePlan } from '../serviceH14/types.ts';
import { dispatchRawModels, plusLo, timesLo } from './earlyCertification.ts';

type Boards = ReturnType<typeof dispatchRawModels>[number];
type Pair = 0 | 1;  // Adjacent axes (blue,purple) or (purple,yellow).
type Step = { b: number; p: number; y: number; regular: number; boxII: number };
type Kernel = { offsets: Int32Array; mass: Float64Array; ready: number };
type Epoch = { day: number; at: number };
export type PairMeasure = { bp: Float64Array; py: Float64Array; guide: Float64Array; weight: Bound };
export type PairedSupply = { first: Bound; before: PairMeasure; last: PairMeasure };
export type WindowSupply = PairedSupply & { windows: PairMeasure[]; cohorts: PairMeasure[] };

// Both cut-offs discard probability. No renormalization is used in the proof.
const KEEP = 1e-7;
const ONE_STEP_KEEP = 1e-6;
const SHRINK = 1 - 2 ** -36;
const LIMIT = [320, 128, 88] as const;
const PAD = [40, 16, 16] as const;

function schedule(plan: JointSourcePlan): Step[] | null {
  const { laws, events, dependence } = plan.descriptor;
  if (dependence !== 'independent-days-given-cohort' || laws.some(l => l.kind === 'finite') || events.length > 128) return null;
  const byDay = Array.from({ length: 15 }, () => ({ b: 0, p: 0, y: 0, regular: 0, boxII: 0, dispatch: 0 }));
  let count = 0;
  for (const e of events) for (const r of e.refs) {
    if (!r.count) continue;
    if (++count > 128 || r.count > 64 || !byDay[e.day] || !e.day) return null;
    const day = byDay[e.day]!;
    if (r.lawId === 'dispatch-board-v1') day.dispatch += r.count;
    else if (r.lawId === 'regular-box-v1') day.regular += r.count;
    else if (r.lawId === 'box-ii-v1') day.boxII += r.count;
    else {
      const m = /^deterministic:(\d+),(\d+),(\d+)$/.exec(r.lawId);
      if (!m) return null;
      day.b += Math.min(1000, Number(m[1])) * r.count;
      day.p += Math.min(1000, Number(m[2])) * r.count;
      day.y += Math.min(1000, Number(m[3])) * r.count;
    }
  }
  if (byDay.slice(1).some(s => s.dispatch !== 1) || byDay.reduce((v,s) => v + s.regular + s.boxII, 0) > 32) return null;
  return byDay;
}

type Boxes = { code: number; mass: number }[];
function powers(box: typeof BOX_LAWS.regular | typeof BOX_LAWS.boxII, pair: Pair, stride: number): Boxes[] {
  const outcomes = box.map(x => ({
    code: x.pieces[pair] * stride + x.pieces[pair + 1]! , mass: rationalBound(x.mass).lower,
  }));
  const p = [[{ code: 0, mass: 1 }]];
  for (let n = 1; n <= 8; n++) {
    const map = new Map<number, number>();
    for (const a of p[n - 1]!) for (const b of outcomes) {
      const code = a.code + b.code;
      map.set(code, plusLo(map.get(code) ?? 0, timesLo(a.mass, b.mass)));
    }
    p.push(Array.from(map, ([code, mass]) => ({ code, mass })));
  }
  return p;
}

function kernel(outcomes: Boxes, stride: number): Kernel {
  let ready = 0;
  const offsets: number[] = [], mass: number[] = [];
  for (const x of outcomes) if (x.mass >= ONE_STEP_KEEP) {
    offsets.push(x.code);
    mass.push(x.mass);
    if (x.code >= 10 * stride) ready = plusLo(ready, x.mass);
  }
  return { offsets: Int32Array.from(offsets), mass: Float64Array.from(mass), ready };
}

function dispatch(boards: Boards, pair: Pair, stride: number, regular: Boxes[], boxII: Boxes[]): Kernel {
  const map = new Map<number, number>();
  for (const { raw, lo } of boards) {
    const base = raw[pair]! * stride + raw[pair + 1]!;
    for (const a of regular[raw[3]!]!) for (const b of boxII[raw[4]!]!) {
      const code = base + a.code + b.code;
      const lower = timesLo(lo, timesLo(a.mass, b.mass));
      map.set(code, plusLo(map.get(code) ?? 0, lower));
    }
  }
  return kernel(Array.from(map, ([code, mass]) => ({ code, mass })), stride);
}

/**
 * Every retained entry is a lower bound on one distinct raw-piece probability.
 * For a fixed output there is at most one source per kernel offset. Nonzero
 * inputs are >=1e-10, so products and sums are normal binary64. Even 4096
 * terms and the final multiply satisfy (1+2^-53)^4098 * SHRINK < 1.
 * The padded stripe keeps raw offsets injective, including discarded tails.
 */
function projector(pair: Pair, dims: Triple, stock: Triple, check: () => void) {
  const hiA = LIMIT[pair], hiB = LIMIT[pair + 1]!;
  const padA = PAD[pair], padB = PAD[pair + 1]!;
  const stride = hiB + padB + 1;
  const regular = powers(BOX_LAWS.regular, pair, stride), boxII = powers(BOX_LAWS.boxII, pair, stride);
  const small = kernel(regular[1]!, stride), big = kernel(boxII[1]!, stride);
  const scratch = new Float64Array((hiA + padA + 1) * stride);
  const active = new Int32Array((hiA + 1) * (hiB + 1));
  const mass = new Float64Array(active.length);
  const rows = new Float64Array(dims[pair] * dims[pair + 1]!);
  let length = 0, rawA = 0, rawB = 0;
  let board: Kernel;
  function reset(boards: Boards) {
    board = dispatch(boards, pair, stride, regular, boxII);
    length = 1;
    rawA = stock[pair]; rawB = stock[pair + 1]!;
    active[0] = 0; mass[0] = 1;
    return board.ready;
  }
  function step({ offsets, mass: weight }: Kernel) {
    check();
    const n = weight.length;
    if (n > 4096) throw Error('paired_dispatch_support');
    scratch.fill(0);
    for (let i = 0; i < length; i++) {
      if (!(i & 2047)) check();
      const base = active[i]!, p = mass[i]!;
      for (let j = 0; j < n; j++) {
        const at = base + offsets[j]!;
        scratch[at] = scratch[at]! + p * weight[j]!;
      }
    }
    length = 0;
    for (let x = 0; x <= hiA; x++) {
      const end = x * stride + hiB;
      for (let at = x * stride; at <= end; at++) {
        if (scratch[at]! < KEEP) continue;
        active[length] = at;
        mass[length++] = scratch[at]! * SHRINK;
      }
    }
  }
  function advance(s: Step) {
    rawA += pair === 0 ? s.b : s.p;
    rawB += pair === 0 ? s.p : s.y;
    step(board);
    for (let i = 0; i < s.regular; i++) step(small);
    for (let i = 0; i < s.boxII; i++) step(big);
  }
  function next(s: Step) {
    advance(s);
    rows.fill(0);
    const m = dims[pair + 1]!, n = dims[pair];
    for (let i = 0; i < length; i++) {
      const x = Math.floor(active[i]! / stride), y = active[i]! - x * stride;
      const a = Math.min(n - 1, Math.floor((x + rawA) / 10));
      const b = Math.min(m - 1, Math.floor((y + rawB) / 10));
      const z = a * m + b;
      rows[z] = plusLo(rows[z]!, mass[i]!);
    }
    return rows;
  }
  // Raw views expire on the next reset/advance. Consumers retain a copy.
  function rawView() {
    return { active: active.subarray(0, length), mass: mass.subarray(0, length), stride, rawA, rawB };
  }
  return { reset, next, advance, rawView };
}

export type ProjectionRow = ReturnType<ReturnType<typeof projector>['rawView']>;

/** Request-local, unrounded copies of the raw lower masses. The destination
 * grid never enters projector.step, so both proof grids use the same rows.
 * Missing cohorts and oversized histories take the original convolution path. */
export class ForwardSupply {
  static readonly bytes = 4 * 1024 * 1024;
  static readonly maxPerCohort = 96_000;
  private readonly plan: JointSourcePlan;
  private readonly priors: readonly Q[];

  constructor(plan: JointSourcePlan, priors: readonly Q[]) {
    this.plan = plan;
    this.priors = priors;
  }

  accepts(plan: JointSourcePlan, priors: readonly Q[]) {
    return plan.descriptor === this.plan.descriptor && plan.cohortCount === this.plan.cohortCount &&
      priors === this.priors && plan.stock.every((x,i) => x % 10 === this.plan.stock[i]! % 10);
  }

  private readonly data: ProjectionRow[][][] = [[],[]];
  private used = 0;

  remember(pair: Pair, cohort: number, day: number, row: ProjectionRow) {
    if (day >= 14 || this.used + row.active.length > 320_000) return;
    const cohorts = this.data[pair]!;
    cohorts[cohort] ??= [];
    const dest = cohorts[cohort];
    if (dest.length + 1 !== day ||
        dest.reduce((n,r) => n + r.active.length,row.active.length) > ForwardSupply.maxPerCohort) return;
    dest.push({ ...row, active: row.active.slice(), mass: row.mass.slice() });
    this.used += row.active.length;
  }

  read(pair: Pair, cohort: number) {
    const rows = this.data[pair]![cohort];
    return rows?.length === 13 ? rows : undefined;
  }
}

function measure(dims: Triple, weight: Bound): PairMeasure {
  const [b,p,y] = dims;
  return { bp: new Float64Array(b * p), py: new Float64Array(p * y), guide: new Float64Array(b * p * y), weight };
}

function extend(dest: PairMeasure, bp: Float64Array, py: Float64Array, dims: Triple, scale: number) {
  for (let i = 0; i < bp.length; i++) dest.bp[i] = plusLo(dest.bp[i]!, timesLo(scale, bp[i]!));
  for (let i = 0; i < py.length; i++) dest.py[i] = plusLo(dest.py[i]!, timesLo(scale, py[i]!));
  if (!dest.guide.length) return;
  // Only guides policy selection. The proof never uses this conditional-independence guess.
  const [B,P,Y] = dims;
  for (let p = 0; p < P; p++) {
    let den = 0;
    for (let y = 0; y < Y; y++) den += py[p * Y + y]!;
    if (!den) continue;
    for (let b = 0; b < B; b++) {
      const w = bp[b * P + p]! * scale / den;
      if (!w) continue;
      const start = (b * P + p) * Y;
      for (let y = 0; y < Y; y++) dest.guide[start + y] = dest.guide[start + y]! + w * py[p * Y + y]!;
    }
  }
}

export function pairedSupply(plan: JointSourcePlan, priors: readonly Q[], epochs: readonly Epoch[],
  asOfMs: number, dims: Triple, check: () => void, forward?: ForwardSupply): WindowSupply | null {
  const steps = schedule(plan);
  if (!steps || epochs.length !== 14 || plan.cohortCount !== priors.length) return null;
  if (forward && (!forward.accepts(plan,priors) || plan.stock.some(x => x >= 10))) forward = undefined;
  const toll = (ms: number) => rationalBound(q(ms, 400 * GAME_DAY_MS));
  const intervals: Bound[] = [];
  for (let i = 0; i < epochs.length; i++) {
    const ms = epochs[i]!.at - (epochs[i - 1]?.at ?? asOfMs);
    if (!Number.isSafeInteger(ms) || ms <= 0 || epochs[i]!.day !== i + 1) return null;
    intervals.push(toll(ms));
  }
  const before = measure(dims, toll(epochs[13]!.at - epochs[0]!.at));
  const last = measure(dims, rationalBound(q(1)));
  const ends = [3, 6, 9, 13];
  const windows = ends.map((end, z) => measure(dims, toll(epochs[end]!.at - epochs[ends[z - 1] ?? 0]!.at)));
  const cohorts: PairMeasure[] = [];
  const bluePurple = projector(0, dims, plan.stock, check), purpleYellow = projector(1, dims, plan.stock, check);
  const boards = dispatchRawModels(priors.length, check);
  const maxCharge = Math.max(...intervals.slice(1).map(t => t.upper));
  for (let c = 0; c < priors.length; c++) {
    if (priors[c]!.n === 0n) continue;
    const weight = rationalBound(priors[c]!).lower;
    const cohort = { bp: new Float64Array(last.bp.length), py: new Float64Array(last.py.length),
      guide: new Float64Array(0), weight: rationalBound(priors[c]!) };
    cohorts.push(cohort);
    const blue = bluePurple.reset(boards[c]!);
    if (timesLo(blue, rationalBound(q(12,1000)).lower) <= maxCharge) return null;
    purpleYellow.reset(boards[c]!);
    for (let d = 1; d <= 14; d++) {
      const bp = bluePurple.next(steps[d]!), py = purpleYellow.next(steps[d]!);
      if (forward && d < 14) {
        forward.remember(0,c,d,bluePurple.rawView());
        forward.remember(1,c,d,purpleYellow.rawView());
      }
      const scale = d === 14 ? weight : timesLo(weight, intervals[d]!.lower);
      extend(d === 14 ? last : before, bp, py, dims, scale);
      extend(d === 14 ? cohort : windows[ends.findIndex(z => z >= d)]!, bp, py, dims, scale);
    }
  }
  return { first: intervals[0]!, before, last, windows, cohorts };
}

export { schedule as pairedSchedule, projector as pairedProjector };
