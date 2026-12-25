import { q, type Q } from '../../shared/certifiedRational.ts';
import type { Triple } from '../certified/types.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { dispatchRawModels } from './earlyCertification.ts';
import { pairedProjector, pairedSchedule, type PairMeasure, ForwardSupply, type ProjectionRow } from './pairedSupply.ts';

type Raw = ProjectionRow;
const MAX_SAVED = ForwardSupply.maxPerCohort;
const MAX_PRODUCTS = 64_000_000;
const SHRINK = 1 - 2 ** -24;
export const triangle = (x: number, y: number) => y * (y + 1) / 2 + x;
export const trajectoryShape = (dims: Triple): Triple =>
  [triangle(0, dims[0]), triangle(0, dims[1]), triangle(0, dims[2])];

/** Join two independent raw-piece distributions, conditional on one cohort.
 * Prefix pieces include the current remainders and fixed prefix payments.
 * Suffix pieces include only the remaining payments. There is one floor per
 * cumulative inventory, so fractional kits carry across the split exactly. */
export function makeEpochJoin(A: number, B: number, check: () => void) {
  const width = triangle(0,B), size = A * B;
  const joint = new Float64Array(triangle(0,A) * width);
  const raw = new Float64Array(100 * size), temp = new Float64Array(raw.length);
  const delta = new Float64Array(raw.length), code = new Int32Array(raw.length);
  const length = new Int32Array(100);
  const left = Int32Array.from({length:A * size}, (_,i) => {
    const a = Math.floor(i / size);
    return triangle(a,Math.min(A - 1,a + Math.floor(i / B) % A)) * width;
  });
  const right = Int32Array.from({length:B * size}, (_,i) => {
    const b = Math.floor(i / size);
    return triangle(b,Math.min(B - 1,b + i % B));
  });
  let products = 0;

  function add(prefix: Raw, suffix: Raw, fixedA: number, fixedB: number, scale: number) {
    check();
    raw.fill(0);
    temp.fill(0);
    delta.fill(0);
    for (let z = 0; z < suffix.active.length; z++) {
      const key = suffix.active[z]!, a = Math.floor(key / suffix.stride);
      const x = Math.min(10 * A - 1,a + fixedA);
      const y = Math.min(10 * B - 1,key - a * suffix.stride + fixedB);
      const i = x * 10 * B + y;
      raw[i] = raw[i]! + suffix.mass[z]!;
    }
    // For a carry r, values 0..9-r stay in this quotient, 10-r..9
    // move to the next. Both prefix and suffix sums use positive terms.
    for (let a = 0; a < 10 * A; a++) for (let b = 0; b < B; b++) {
      const at = (a * B + b) * 10, bt = (a * B + Math.min(B - 1,b + 1)) * 10;
      let low = 0, high = 0;
      for (let i = 0; i < 10; i++) {
        low += raw[at + i]!;
        temp[at + 9 - i] = temp[at + 9 - i]! + low;
        if (i) {
          high += raw[at + 10 - i]!;
          temp[bt + i] = temp[bt + i]! + high;
        }
      }
    }
    for (let a = 0; a < A; a++) for (let bi = 0; bi < B * 10; bi++) {
      const b = Math.floor(bi / 10), r = bi % 10;
      const base = a * 100 * B + bi;
      const ia = r * size + a * B + b, ib = r * size + Math.min(A - 1,a + 1) * B + b;
      let low = 0, high = 0;
      for (let i = 0; i < 10; i++) {
        low += temp[base + i * 10 * B]!;
        const l = ia + (9 - i) * 10 * size;
        delta[l] = delta[l]! + low;
        if (i) {
          high += temp[base + (10 - i) * 10 * B]!;
          const h = ib + i * 10 * size;
          delta[h] = delta[h]! + high;
        }
      }
    }
    for (let r = 0; r < 100; r++) {
      const start = r * size;
      let n = 0;
      for (let j = 0; j < size; j++) if (delta[start + j]) code[start + n++] = j;
      length[r] = n;
    }
    for (let z = 0; z < prefix.active.length; z++) {
      if (!(z & 511)) check();
      const key = prefix.active[z]!, x = Math.floor(key / prefix.stride);
      const a = x + prefix.rawA, b = key - x * prefix.stride + prefix.rawB;
      const r = (a % 10) * 10 + b % 10, offset = r * size;
      const ia = Math.min(A - 1,Math.floor(a / 10)) * size;
      const ib = Math.min(B - 1,Math.floor(b / 10)) * size;
      const mass = prefix.mass[z]! * scale, end = offset + length[r]!;
      products += length[r]!;
      if (products > MAX_PRODUCTS) return false;
      for (let k = offset; k < end; k++) {
        const w = code[k]!;
        const i = left[ia + w]! + right[ib + w]!;
        joint[i] = joint[i]! + mass * delta[offset + w]!;
      }
    }
    return true;
  }

  function finish() {
    // At most 41,409 raw entries in a suffix, two ten-piece cumulative
    // passes and <=64M products/additions into this entire marginal. Terms
    // are normal (raw lower mass >=1e-10, scale >=1e-20).
    // (1+2^-53)^65,000,000 * (1-2^-24) < 1, including the final multiply.
    for (let i = 0; i < joint.length; i++) joint[i] = joint[i]! * SHRINK;
    return joint;
  }
  return { add,finish };
}

/** Marginals of the same uniformly chosen middle date and final date.
 * Reuse the forward convolution for the suffix if all reversed random
 * payment counts coincide. Otherwise build suffixes in reverse order. */
export function twoEpochSupply(plan: JointSourcePlan, priors: readonly Q[], dims: Triple,
  check: () => void, forward?: ForwardSupply): PairMeasure | null {
  const steps = pairedSchedule(plan);
  if (!steps || priors.length !== 4 || plan.cohortCount !== priors.length) return null;
  if (forward && !forward.accepts(plan,priors)) forward = undefined;
  const mirror = steps.slice(1).every((s,i) =>
    s.regular === steps[14-i]!.regular && s.boxII === steps[14-i]!.boxII);
  let boards: ReturnType<typeof dispatchRawModels> | undefined;
  const stock: Triple = [plan.stock[0] % 10,plan.stock[1] % 10,plan.stock[2] % 10];
  const keys = new Int32Array(MAX_SAVED), weights = new Float64Array(MAX_SAVED);
  function pair(j: 0 | 1) {
    const join = makeEpochJoin(dims[j],dims[j+1]!,check);
    let projection: ReturnType<typeof pairedProjector> | undefined;
    const fullA = steps!.reduce((a,s) => a + (j === 0 ? s.b : s.p),stock[j]);
    const fullB = steps!.reduce((a,s) => a + (j === 0 ? s.p : s.y),stock[j+1]!);
    for (let c = 0; c < priors.length; c++) {
      const prior = priors[c]!;
      const scale = rationalBound(q(prior.n,13n * prior.d)).lower;
      if (scale < 1e-20) continue;
      const saved = forward?.read(j,c);
      if (saved && mirror) {
        for (let t = 13; t >= 1; t--) {
          const prefix = saved[t-1]!;
          if (!join.add(prefix,saved[13-t]!,fullA-prefix.rawA,fullB-prefix.rawB,scale)) return null;
        }
        continue;
      }
      boards ??= dispatchRawModels(priors.length,check);
      projection ??= pairedProjector(j,dims,stock,check);
      projection.reset(boards[c]!);
      const rows: Raw[] = [];
      let used = 0;
      if (!saved) for (let t = 1; t < 14; t++) {
        projection.advance(steps![t]!);
        const r = projection.rawView(), end = used + r.active.length;
        if (end > MAX_SAVED) return null;
        keys.set(r.active,used);
        weights.set(r.mass,used);
        rows[t] = { ...r,active:keys.subarray(used,end),mass:weights.subarray(used,end) };
        used = end;
      }
      if (!saved && !mirror) projection.reset(boards[c]!);
      for (let t = 13; t >= 1; t--) {
        if (!mirror) projection.advance(steps![t+1]!);
        const prefix = saved ? saved[t-1]! : rows[t]!, suffix = mirror ? rows[14-t]! : projection.rawView();
        if (!join.add(prefix,suffix,fullA - prefix.rawA,fullB - prefix.rawB,scale)) return null;
      }
    }
    return join.finish();
  }
  const bp = pair(0);
  if (!bp) return null;
  const py = pair(1);
  return py ? { bp,py,guide:new Float64Array(0),weight:rationalBound(q(1)) } : null;
}
