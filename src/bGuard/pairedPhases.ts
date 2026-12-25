import { KIT_INDICES, type KitIndex } from '../certified/game.ts';
import { down, up } from '../serviceH14/numeric.ts';
import { MIX_SCALE, type PairLayout, type anchorSurvival, type pairedHull } from './pairedEnvelope.ts';
import type { PairMeasure, WindowSupply } from './pairedSupply.ts';
import { costIntegral } from './pairedTransport.ts';

const L = MIX_SCALE;
const XP = [2, 5, 10] as const;
type Hull = NonNullable<ReturnType<typeof pairedHull>>;
type Anchor = ReturnType<typeof anchorSurvival>;

function compact(measure: PairMeasure) {
  const rows: [number, number][] = [];
  const z = measure.weight.estimate;
  for (let i = 0; i < measure.guide.length; i++) {
    const p = measure.guide[i]! / z;
    if (p > 1e-10) rows.push([i, p]);
  }
  return rows;
}

/** Group by the SR level at which the comparator uses its n-th token of k.
 * This label describes the completed path. No player sees a future label.
 * Before that action each prefix can belong to any not-yet-passed level.
 * Afterwards both paths have identical states and future miss factors.
 * One signed constant per group and time window is added to every early
 * cost and subtracted at the terminal date, so the pathwise sum is unchanged.
 * Separately maximizing the adjusted early and late costs is an upper bound. */
export function makePhaseSearch(grid: PairLayout, ps: WindowSupply, initial: number, end: number,
  k: KitIndex, n: number, hull: Hull, anchor: Anchor) {
  const { count, units, progress, stride, miss, rem, check } = grid;
  const levels = Math.ceil(rem / 30);
  const category = (q: number) => levels - Math.ceil((rem - q) / 30);
  const F = Array.from({length: levels}, () => new Float64Array(count));
  const G = Array.from({length: levels}, () => new Float64Array(count));
  const cost = new Float64Array(count);
  const offsets = ps.windows.map(() => new Float64Array(levels));
  const finalOffsets = new Float64Array(levels);
  const priorRows = ps.windows.map(compact), finalRows = compact(ps.last);
  const mid = 2500, resolution = 10000, buckets = new Float64Array(2 * mid + 1);
  function envelope(beta: number) {
    function support(i: number, f: number) {
      let best = -Infinity;
      for (let j = hull.begin[i]!; j < hull.begin[i + 1]!; j += 2) {
        best = Math.max(best,beta * hull.lines[j]! - f * hull.lines[j + 1]!);
      }
      return best;
    }
    for (let i = 0; i < count; i++) {
      if (!(i & 1023)) check();
      const q = progress[i]!, a = units[k]![i]!;
      const pre = a < n && q < rem ? support(i,1000) : -Infinity;
      for (let g = 0; g < levels; g++) {
        const last = F[g]!, before = G[g]!;
        // If ordinary experience already finishes, both survivals are zero.
        // If the comparator never needs an n-th token, use the final level label.
        let value = q >= rem ? 0 : -Infinity;
        if (q < rem && a >= n) for (const j of KIT_INDICES) {
          if (!units[j]![i]) continue;
          const parent = i - stride[j], f = miss[j]![q - XP[j]]!;
          if (j === k && a === n) {
            if (category(q - XP[j]) === g) value = Math.max(value, support(parent,f));
          } else if (Number.isFinite(last[parent]!)) {
            value = Math.max(value, Math.ceil(last[parent]! * f / 1000));
          }
        }
        last[i] = value;
        if (a < n && category(q) <= g) value = Math.max(value,pre);
        for (const j of KIT_INDICES) if (units[j]![i]) value = Math.max(value,before[i - stride[j]]!);
        before[i] = value;
      }
    }
  }
  // Select offsets by approximate weighted medians. Every returned integer
  // offset is checked again by integration. The optimizer is outside the proof.
  function split(t: number, g: number, singleton: boolean) {
    const dt = ps.windows[t]!.weight.estimate;
    buckets.fill(0);
    function enter(rows: [number,number][], scores: Float64Array[], current: Float64Array, final: boolean) {
      for (const [i,w] of rows) {
        let low = -Infinity, high = -Infinity;
        for (let j = 0; j < levels; j++) {
          const v = scores[j]![i]! / L + current[j]!;
          if (singleton ? j === g : j >= g) high = Math.max(high,v); else low = Math.max(low,v);
        }
        const threshold = final ? (high - low) / dt : low - high;
        if (Number.isNaN(threshold)) continue;
        const at = mid + Math.max(-mid,Math.min(mid,Math.round(threshold * resolution)));
        buckets[at] = buckets[at]! + w;
      }
    }
    enter(finalRows,F,finalOffsets,true);
    enter(priorRows[t]!,G,offsets[t]!,false);
    let z = 0, total = 0;
    for (; z < buckets.length; z++) { total += buckets[z]!; if (total >= 1) break; }
    const delta = (z - mid) / resolution;
    for (let j = 0; j < levels; j++) if (singleton ? j === g : j >= g) {
      offsets[t]![j] = offsets[t]![j]! + delta;
      finalOffsets[j] = finalOffsets[j]! - dt * delta;
    }
  }
  function price() {
    finalOffsets.fill(0);
    for (const row of offsets) row.fill(0);
    for (let pass = 0; pass < 4; pass++) {
      for (let t = 0; t < offsets.length; t++) {
        check();
        for (let j = 1; j < levels; j++) split(t,j,false);
      }
      if (pass % 2) for (let t = offsets.length - 1; t >= 0; t--) {
        for (let j = levels - 1; j > 0; j--) split(t,j,true);
      }
    }
    // Round the terminal subtraction toward a larger cost, independently of the guide.
    finalOffsets.fill(0);
    for (let t = 0; t < offsets.length; t++) {
      const weight = ps.windows[t]!.weight;
      for (let j = 0; j < levels; j++) {
        const x = Math.round(L * Math.max(-0.25,Math.min(0.25,offsets[t]![j]!)));
        offsets[t]![j] = x;
        if (x) finalOffsets[j] = finalOffsets[j]! - Math.floor(down(x * (x > 0 ? weight.lower : weight.upper)));
      }
    }
  }
  function fill(beta: number, final: boolean, prices: Float64Array) {
    const rows = final ? F : G;
    const base = final ? anchor.last : anchor.before;
    const minimum = final ? end : initial;
    const [b,p,y] = units;
    for (let i = 0; i < count; i++) {
      if (b![i]! < b![minimum]! || p![i]! < p![minimum]! || y![i]! < y![minimum]! || units[k]![i]! < n) {
        cost[i] = 0;
        continue;
      }
      let best = -Infinity;
      for (let g = 0; g < levels; g++) best = Math.max(best,rows[g]![i]! + prices[g]!);
      // The enlarged price range is represented in half-scale ticks.
      cost[i] = Math.ceil((best + (1000 - beta) * base[i]!) / 2);
    }
  }
  return (beta: number) => {
    if (!Number.isInteger(beta) || beta < 0 || beta > 1000) throw Error('paired_phase_beta');
    envelope(beta);
    price();
    const first = beta * hull.initial - L + (1000 - beta) * anchor.before[initial]!;
    let result = up(up(first * (first > 0 ? ps.first.upper : ps.first.lower)) / L);
    for (let t = 0; t < offsets.length; t++) {
      fill(beta,false,offsets[t]!);
      result = up(result + 2 * costIntegral(grid.dims,ps.windows[t]!,cost,check));
    }
    fill(beta,true,finalOffsets);
    const combined = 2 * costIntegral(grid.dims,ps.last,cost,check);
    let separate = 0;
    for (const c of ps.cohorts) separate = up(separate + 2 * costIntegral(grid.dims,c,cost,check));
    return up(result + Math.min(combined,separate));
  };
}
