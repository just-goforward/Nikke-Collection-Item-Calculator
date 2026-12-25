import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { ONE, ZERO, add, cmp, fromBinary64, mul, q, sub, type Q } from '../../shared/certifiedRational.ts';
import { CERTIFIED_SUPPLY_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { boundPairedCurrentBatch, costIntegral } from './pairedBatch.ts';
import {
  anchorSurvival, bestForcedSurvival, MIX_SCALE, mixedCosts, pairedHull, pairedLayout,
  proposeSequence, SURVIVAL_SCALE, type PairLayout,
} from './pairedEnvelope.ts';
import type { PairMeasure } from './pairedSupply.ts';
import { makePhaseSearch } from './pairedPhases.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;
const noop = () => {};
const S = SURVIVAL_SCALE;
const XP = [2, 5, 10] as const;
const L = MIX_SCALE;
const maxQ = (a: Q, b: Q) => cmp(a,b) >= 0 ? a : b;

function edge(s: number, k: KitIndex) {
  const [p, , to] = EDGES[s as StateId][k];
  return { f: to === TERMINAL ? 0n : BigInt(1000 - p), to };
}

test('integer upper hull encloses exact signed supports incl. impossible misses and skips', () => {
  let checked = 0;
  for (const sid of [450,465,479,502,528,552,568,569] as const) {
    const grid = pairedLayout(sid, noop);
    for (const k of KIT_INDICES) for (const n of [1,2]) {
      const hull = pairedHull(grid,k,n);
      assert.ok(hull);
      let s = sid as number, a = 1n, den = 1n;
      for (let i = 0; i < n; i++) {
        const z = edge(s,k);
        a *= z.f; den *= 1000n; s = z.to;
      }
      const { begin, lines } = hull;
      function visit(index: number, t: number, actual: number, x: bigint, y: bigint,
        scale: bigint, left: number, skip: number) {
        if (t === TERMINAL) { assert.equal(x,0n); return; }
        for (const beta of [0, 207, 675, 775, 1000]) {
          let high = -L;
          for (let z = begin[index]!; z < begin[index + 1]!; z += 2) {
            high = Math.max(high, beta * lines[z]! - 1000 * lines[z + 1]!);
          }
          assert.ok(BigInt(high) * scale >= BigInt(S) * (BigInt(beta) * x - 1000n * y));
          checked++;
        }
        if (!left) return;
        for (const j of KIT_INDICES) {
          const c = edge(t,j), pass = j === k && skip > 0;
          const r = pass ? { f: 1000n, to: actual } : edge(actual,j);
          visit(index + grid.stride[j], c.to, r.to, x * r.f, y * c.f,
            scale * 1000n, left - 1, skip - Number(pass));
        }
      }
      visit(0,sid,s,a,den,den,7,n);
    }
  }
  assert.ok(checked > 300_000);
});

function measure(grid: PairLayout, rows: readonly { idx: number; weight: Q }[]): PairMeasure {
  const [B,P,Y] = grid.dims;
  const bp: Q[] = Array(B * P).fill(ZERO), py: Q[] = Array(P * Y).fill(ZERO);
  const guide = new Float64Array(grid.count);
  let total = ZERO;
  for (const {idx,weight} of rows) {
    const b = grid.units[0]![idx]!, p = grid.units[1]![idx]!, y = grid.units[2]![idx]!;
    total = add(total,weight);
    bp[b * P + p] = add(bp[b * P + p]!,weight);
    py[p * Y + y] = add(py[p * Y + y]!,weight);
    guide[idx] = guide[idx]! + rationalBound(weight).estimate;
  }
  return {
    bp: Float64Array.from(bp, v => rationalBound(v).lower),
    py: Float64Array.from(py, v => rationalBound(v).lower),
    guide, weight: rationalBound(total),
  };
}

test('transport upper remains valid with unequal missing mass, signed costs and tiny rows', () => {
  let v = 639_427_885;
  const rand = (n: number) => {
    v = (Math.imul(1664525,v) + 1013904223) >>> 0;
    return Math.floor(v / 2 ** 32 * n);
  };
  const grid = pairedLayout(569,noop);
  for (let t = 0; t < 140; t++) {
    const rows = Array.from({ length: 31 }, () => ({
      idx: rand(grid.count), weight: q(rand(1000), t % 7 === 0 ? 10 ** 15 : 31000),
    }));
    const m = measure(grid,rows);
    const cost = Float64Array.from({length:grid.count}, () => rand(2 * L + 1) - L);
    for (const pmf of [m.bp,m.py]) for (let i = 0; i < pmf.length; i++) {
      if (rand(3) === 0) pmf[i] = 0;
    }
    const exact = rows.reduce((a,r) => add(a,mul(r.weight,q(cost[r.idx]!,L))),ZERO);
    assert.ok(cmp(fromBinary64(costIntegral(grid.dims,m,cost,noop)),exact) >= 0);
  }
});

// Exact optimal adaptive values on a hidden-scenario tree. Cases with the same
// first receipt are indistinguishable until the second. Every receipt supplies a blue.
// STOP is available at every step. No full-information action uses the hidden label.
function exactTiny(sid: StateId, initial: Triple, k: KitIndex, n: number, offset: number) {
  const grid = pairedLayout(sid,noop);
  const at = (a: Triple) => grid.initial([10 * a[0], 10 * a[1], 10 * a[2]]);
  const start = at(initial);
  const first = q(1 + offset % 4,1600), tolls = [first,q(1,400),q(3,1600),q(1,1600)];
  const horizon = 2 + offset % 3;
  const scenarios = [0,1,2,3].map(s => {
    const a: Triple = [initial[0] + 1,initial[1] + ((s >> 1) ^ (offset % 2)),initial[2] + (s >> 1)];
    const b: Triple = [a[0] + 1 + (s & 1),a[1] + Number(s % 2 === 0),a[2] + Number(s === 3)];
    const c: Triple = [b[0] + 1,b[1] + (s & 1),b[2] + Number(s === 1)];
    const d: Triple = [c[0] + 1,c[1] + Number(s === 3),c[2]];
    return [start,at(a),at(b),at(c),at(d)];
  });
  const full = [0,1,2,3];
  function nextDay(day: number, consumed: number, ids: number[]): Q {
    const groups = new Map<number,number[]>();
    for (const id of ids) {
      const z = scenarios[id]![day + 1]!;
      if (!groups.has(z)) groups.set(z,[]);
      groups.get(z)!.push(id);
    }
    let avg = ZERO;
    for (const g of groups.values()) avg = add(avg,mul(q(g.length,ids.length),value(day + 1,consumed,g)));
    return sub(avg,tolls[day]!);
  }
  const cache = new Map<string,Q>();
  function use(day: number, consumed: number, ids: number[], j: KitIndex, required = 1): Q {
    const s = sid + grid.progress[consumed]!;
    if (s >= TERMINAL) return ONE;
    const [p, , normal] = EDGES[s as StateId][j];
    if (normal === TERMINAL || p === 1000) return ONE;
    const i = consumed + grid.stride[j];
    const continuation = required > 1 ? use(day,i,ids,j,required - 1) : value(day,i,ids);
    return add(q(p,1000),mul(q(1000 - p,1000),continuation));
  }
  function value(day: number, consumed: number, ids: number[]) {
    const key = [day,consumed,...ids].join(',');
    if (cache.has(key)) return cache.get(key)!;
    const u = scenarios[ids[0]!]![day]!;
    let best = day < horizon ? maxQ(ZERO,nextDay(day,consumed,ids)) : ZERO;
    for (const j of KIT_INDICES) {
      if (grid.units[j]![u]! > grid.units[j]![consumed]!) best = maxQ(best,use(day,consumed,ids,j));
    }
    cache.set(key,best);
    return best;
  }
  const wait = nextDay(0,0,full);
  const now = KIT_INDICES.reduce((v,j) => initial[j] ? maxQ(v,use(0,0,full,j)) : v,ZERO);
  const forced = use(0,0,full,k,n);
  const delta = sub(wait,now), deltaBatch = sub(wait,forced);
  const prior = Array.from({length:horizon - 1}, (_,i) => scenarios.map(r => ({
    idx:r[i + 1]!, weight:mul(tolls[i + 1]!,q(1,4)),
  })));
  const terms = scenarios.map(r => ({ idx:r[horizon]!, weight:q(1,4) }));
  const ps = {
    first:rationalBound(first),
    before:measure(grid,prior.flat()), last:measure(grid,terms),
    windows:prior.map(rows => measure(grid,rows)),
    cohorts:[measure(grid,terms.slice(0,2)),measure(grid,terms.slice(2))],
  };
  const before = new Float64Array(grid.count), last = new Float64Array(grid.count);
  function integral(c: number) {
    const b = fromBinary64(costIntegral(grid.dims,ps.before,before,noop));
    const t = fromBinary64(costIntegral(grid.dims,ps.last,last,noop));
    return add(mul(first,q(c,L)),add(b,t));
  }
  const seq = proposeSequence(grid,ps,start,k,n);
  assert.deepEqual(seq.slice(0,n),Array(n).fill(k));
  const fixed = anchorSurvival(grid,seq), hull = pairedHull(grid,k,n);
  assert.ok(hull);
  assert.ok(cmp(delta,deltaBatch) <= 0);
  const phase = makePhaseSearch(grid,ps,start,start,k,n,hull,fixed);
  for (const beta of [0,250,700,775,1000]) {
    const c = mixedCosts(grid,hull,fixed,beta,start,before,last);
    assert.ok(cmp(integral(c),deltaBatch) >= 0);
    assert.ok(cmp(fromBinary64(phase(beta)),deltaBatch) >= 0);
  }
  const waiting = anchorSurvival(grid,proposeSequence(grid,ps,start,0,0));
  let upper = q(-9);
  for (const j of KIT_INDICES) if (initial[j]) {
    const best = bestForcedSurvival(grid,j);
    for (let i = 0; i < grid.count; i++) {
      before[i] = 1000 * (waiting.before[i]! - best[i]!);
      last[i] = 1000 * (waiting.last[i]! - best[i]!);
    }
    upper = maxQ(upper,integral(1000 * (S - best[start]!)));
  }
  assert.ok(cmp(sub(ZERO,upper),delta) <= 0);
}

test('signed mixture and waiting certificates enclose an exact adaptive Bellman recursion', () => {
  for (const sid of [450,465,479,491,514,537,555,568] as const) {
    for (const k of KIT_INDICES) {
      const u: [number, number, number] = [1,0,1];
      const n = 1 + (sid + k) % 2;
      u[k] = n;
      exactTiny(sid,u,k,n,sid + k);
    }
  }
});

test('forced and fallback survival probabilities enclose all exact orderings', () => {
  for (const sid of [450,465,495,545,565] as const) {
    const grid = pairedLayout(sid,noop);
    const R = KIT_INDICES.map(j => bestForcedSurvival(grid,j));
    const A = anchorSurvival(grid,[]);
    const best = new Map<number,Q>();
    function walk(i: number): Q {
      if (!i) return ONE;
      if (best.has(i)) return best.get(i)!;
      const s = sid + grid.progress[i]!;
      if (s >= TERMINAL) return ZERO;
      let m = ONE;
      for (const j of KIT_INDICES) if (grid.units[j]![i]) {
        const z = mul(q(edge(s - XP[j],j).f,1000),walk(i - grid.stride[j]));
        if (cmp(z,m) < 0) m = z;
      }
      best.set(i,m);
      return m;
    }
    for (let i = 0; i < grid.count; i++) {
      const v = walk(i);
      assert.ok(cmp(q(A.last[i]!,S),v) >= 0);
      if (!i || v.n === 0n) continue;
      let bestLo = S;
      for (const j of KIT_INDICES) if (grid.units[j]![i]) bestLo = Math.min(bestLo,R[j]![i]!);
      assert.ok(cmp(q(bestLo,S),v) <= 0);
    }
  }
});

const priors = [q(1,7),q(2,7),q(3,7),q(1,7)];
const asOfMs = Date.parse('2026-12-18T12:08:46.790Z');
const epochs = Array.from({ length: 14 }, (_, i) => ({
  day: i + 1, at: Date.parse('2026-12-18T20:00:00.000Z') + i * GAME_DAY_MS,
}));
function fixture(sid: number, stock: Triple): JointSourcePlan {
  const events = epochs.flatMap(({day}) => [
    { day, refs: [{ lawId: 'dispatch-board-v1', count: 1 }] },
    ...(day === 4 || day === 11 ? [{ day, refs: [{ lawId: 'box-ii-v1', count: 5 }] }] : []),
    ...(day === 5 || day === 12 ? [{ day, refs: [{ lawId: 'deterministic:10,10,0', count: 1 }] }] : []),
  ]);
  return {
    sid,stock,cohortCount:4,
    dates: Array.from({length:15},(_,d) => ({
      minUnits: stock.map((v,k) => Math.floor(v/10) + (k === 2 ? 0 : Number(d >= 5) + Number(d >= 12))),
    })),
    descriptor: { dependence: 'independent-days-given-cohort', cohortCount:4, laws:CERTIFIED_SUPPLY_LAWS, events },
  } as unknown as JointSourcePlan;
}
const budget = { check: noop, reserve: noop, release: noop };

test('both full purple batches and yellow waiting examples are certified without changing the D0 choice', () => {
  const cases: [number,Triple,KitIndex,number,'now'|'wait'|'unknown'][] = [
    [465,[33,25,36],1,2,'now'], [450,[110,50,20],1,2,'now'],
    [450,[7,0,17],2,1,'wait'], [450,[5,9,16],2,1,'wait'], [450,[7,3,19],2,1,'wait'],
    [450,[3,10,8],1,1,'unknown'],
    [505,[3,12,6],1,1,'now'], [480,[8,19,8],1,1,'now'],
    [505,[2,12,3],1,1,'now'], [505,[3,13,2],1,1,'now'],
  ];
  for (const [sid,stock,k,n,status] of cases) {
    const result = boundPairedCurrentBatch(fixture(sid,stock),priors,epochs,asOfMs,k,n,budget);
    assert.ok(result);
    assert.deepEqual(result.sequence.slice(0,n),Array(n).fill(k));
    assert.equal(result.certifiedUses,status === 'now' ? n : 0);
    assert.equal(cmp(fromBinary64(result.lower),q(1,400)) > 0,status === 'wait');
    assert.equal(cmp(fromBinary64(result.upper),q(1,400)) <= 0,status === 'now');
  }
});

test('pair proof declines invalid horizon, unsupported supplies and incomplete batches and frees its charge on cancellation', () => {
  const plan = fixture(465,[33,25,36]);
  const missing = { ...plan, descriptor:{ ...plan.descriptor,events:plan.descriptor.events.slice(1) } };
  assert.equal(boundPairedCurrentBatch(missing,priors,epochs,asOfMs,1,2,budget),null);
  assert.equal(boundPairedCurrentBatch(plan,priors,epochs.slice(1),asOfMs,1,2,budget),null);
  assert.equal(boundPairedCurrentBatch(plan,priors,epochs,asOfMs,1,3,budget),null);
  const delayed = epochs.map((e,i) => ({ ...e, at:e.at + (i ? GAME_DAY_MS : 0) }));
  assert.equal(boundPairedCurrentBatch(plan,priors,delayed,asOfMs,1,2,budget),null);
  let charged = 0, calls = 0;
  assert.throws(() => boundPairedCurrentBatch(plan,priors,epochs,asOfMs,1,2,{
    check() { if (++calls === 1000) throw Error('cancelled'); },
    reserve(bytes) { charged += bytes; assert.ok(charged <= 16 * 1024 ** 2); },
    release(bytes) { charged -= bytes; },
  }),/cancelled/);
  assert.equal(charged,0);
});
