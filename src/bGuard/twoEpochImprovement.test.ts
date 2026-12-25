import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fromBinary64, q } from '../../shared/certifiedRational.ts';
import { CERTIFIED_SUPPLY_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { MIX_SCALE } from './pairedEnvelope.ts';
import { epochCosts, phaseTables, twoEpochImprovement, twoEpochTable } from './twoEpochImprovement.ts';
import { ForwardSupply, pairedSupply } from './pairedSupply.ts';
import { scoreDepletionGrid } from './depletionBatch.ts';
import { combinedEpochCosts, twoEpochBatchUpper } from './twoEpochBatchUpper.ts';
import { makeEpochJoin, trajectoryShape, triangle, twoEpochSupply } from './twoEpochSupply.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;
const noop = () => {};

test('two-epoch lattice join agrees with exact raw products for every carry, asymmetric stock and clipping', () => {
  let seed = 296582171;
  const pick = (n: number) => {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  };
  for (const [A,B] of [[5,4],[24,10],[10,5]] as const) {
    const join = makeEpochJoin(A,B,noop);
    const width = triangle(0,B);
    const exact = new Float64Array(triangle(0,A)*width);
    for (let t = 0; t < 13; t++) {
      const row = (n: number) => {
        const stride = 300;
        const active = Int32Array.from({length:n},(_,i) =>
          i < 100 ? Math.floor(i/10)*stride + i%10 : pick(10*A+24)*stride + pick(10*B+24));
        const mass = Float64Array.from(active,() => (1+pick(127))/2**16);
        return {active,mass,stride,rawA:pick(20),rawB:pick(20)};
      };
      const a = row(123), b = row(131);
      const da = pick(24), db = pick(24);
      assert.ok(join.add(a,b,da,db,rationalBound(q(1,13)).lower));
      for (let i = 0; i < a.active.length; i++) for (let j = 0; j < b.active.length; j++) {
        const ax = a.rawA + Math.floor(a.active[i]! / a.stride);
        const bx = a.rawB + a.active[i]! % a.stride;
        const ay = ax + da + Math.floor(b.active[j]! / b.stride);
        const by = bx + db + b.active[j]! % b.stride;
        const x = triangle(Math.min(A-1,Math.floor(ax/10)),Math.min(A-1,Math.floor(ay/10)));
        const y = triangle(Math.min(B-1,Math.floor(bx/10)),Math.min(B-1,Math.floor(by/10)));
        const z = x*width + y;
        exact[z] = exact[z]! + a.mass[i]! * b.mass[j]!;
      }
    }
    const lower = join.finish();
    for (let i = 0; i < lower.length; i++) {
      // The oracle uses dyadic integer products, followed by an exact 1/13.
      const lo = fromBinary64(lower[i]!), raw = fromBinary64(exact[i]!);
      assert.ok(lo.n * 13n * raw.d <= raw.n * lo.d);
      assert.ok(lower[i]! >= (1 - 1e-6) * exact[i]! / 13);
    }
  }
});

const sum = (u: Triple) => u[0]+u[1]+u[2];
const plus = (a: Triple,b: Triple): Triple => [a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const minus = (a: Triple,b: Triple): Triple => [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
const powers = Array.from({length:32},(_,i) => 1000n**BigInt(i));
const remove = (u: Triple,j: 0|1|2): Triple => {
  const v: [number,number,number] = [...u];
  v[j]--;
  return v;
};

// Independent integer recursion. Denominators are 1000^|u| and
// 400*1000^(|x|+|w|). All actual withheld kits are modelled in the oracle.
function oracle() {
  const single = new Map<string,bigint>(), paired = new Map<string,bigint>();
  function fail(s: number,u: Triple): bigint {
    if (s === TERMINAL) return 0n;
    const key = [s,...u].join(',');
    if (single.has(key)) return single.get(key)!;
    let best = powers[sum(u)]!;
    for (const j of KIT_INDICES) if (u[j]) {
      const [p,g,f] = EDGES[s as StateId][j], v = remove(u,j);
      const r = BigInt(p)*fail(g,v) + BigInt(1000-p)*fail(f,v);
      if (r < best) best = r;
    }
    single.set(key,best);
    return best;
  }
  function both(s: number,x: Triple,w: Triple): bigint {
    if (s === TERMINAL) return 0n;
    const key = [s,...x,...w].join(',');
    if (paired.has(key)) return paired.get(key)!;
    const y = plus(x,w);
    let best = 13n*powers[sum(y)]! + 400n*fail(s,y);
    for (const j of KIT_INDICES) if (x[j]) {
      const [p,g,f] = EDGES[s as StateId][j], v = remove(x,j);
      const r = BigInt(p)*both(g,v,w) + BigInt(1000-p)*both(f,v,w);
      if (r < best) best = r;
    }
    paired.set(key,best);
    return best;
  }
  return {fail,both};
}

test('every claimed credit is below the exact two-date regret across both R and SR milestone transitions', () => {
  const dims: Triple = [8,5,4], initial: Triple = [1,1,1];
  const [,P,Y] = trajectoryShape(dims);
  let positive = 0, checked = 0;
  for (const s of [0,48,96,148,150,297,300,327,390,448]) {
    const {fail,both} = oracle();
    const table = twoEpochTable(s,initial,dims,noop);
    assert.ok(table);
    const costs = epochCosts(dims,table,noop);
    for (let b = 0; b < dims[0]; b++) for (let p = 0; p < dims[1]; p++) for (let y = 0; y < dims[2]; y++) {
      const all = plus(initial,[b,p,y]);
      for (let a = 0; a <= b; a++) for (let c = 0; c <= p; c++) for (let z = 0; z <= y; z++) {
        const at = (triangle(a,b)*P + triangle(c,p))*Y + triangle(z,y);
        const ticks = -costs[at]!;
        assert.ok(Number.isSafeInteger(ticks) && ticks >= 0);
        checked++;
        if (b === 7 || p === 4 || y === 3 || b-a < 3 || p-c < 1) {
          assert.ok(ticks === 0);
          continue;
        }
        const early = plus(initial,[a,c,z]), late = minus(all,early);
        const exact = both(s,early,late) - 400n*fail(s,all) - 13n*fail(s,early)*powers[sum(late)]!;
        assert.ok(exact >= 0n);
        if (ticks > 0) positive++;
        assert.ok(BigInt(ticks)*400n*powers[sum(all)]! <= exact*BigInt(MIX_SCALE));
      }
    }
  }
  assert.equal(checked,54_000);
  assert.ok(positive > 100);
});

const priors = [q(1,7),q(2,7),q(3,7),q(1,7)];
const asOfMs = Date.parse('2026-12-18T12:08:46.790Z');
const epochs = Array.from({length:14},(_,i) => ({
  day:i+1,at:Date.parse('2026-12-18T20:00:00.000Z') + i*GAME_DAY_MS,
}));
function fixture(sid: number,stock: Triple,shop=4): JointSourcePlan {
  const events = epochs.flatMap(({day}) => [
    { day,refs:[{lawId:'dispatch-board-v1',count:1}] },
    ...(day === shop || day === shop+7 ? [{day,refs:[{lawId:'box-ii-v1',count:5}]}] : []),
    ...(day === 5 || day === 12 ? [{day,refs:[{lawId:'deterministic:10,10,0',count:1}]}] : []),
  ]);
  return {
    sid,stock,cohortCount:4,snapshotVersion:'certified-daily-v4',dates:Array.from({length:15},(_,day)=>({day})),
    descriptor:{ dependence:'independent-days-given-cohort',cohortCount:4,laws:CERTIFIED_SUPPLY_LAWS,events },
  } as unknown as JointSourcePlan;
}
const budget = {check:noop,reserve:noop,release:noop};

test('v4 dated comparison works on both reflected and non-reflected calendars', () => {
  const a = twoEpochImprovement(fixture(50,[395,112,35]),priors,epochs,asOfMs,budget);
  const b = twoEpochImprovement(fixture(330,[241,104,24]),priors,epochs,asOfMs,budget);
  const c = twoEpochImprovement(fixture(50,[395,112,35],2),priors,epochs,asOfMs,budget);
  assert.ok(a !== null && a > .0003 && a <= 13/400);
  assert.ok(b !== null && b > .00025 && b <= 13/400);
  assert.ok(c !== null && c > 0 && c <= 13/400);
});

test('unsupported calendars and large grids yield no credit, cancellation releases memory', () => {
  const plan = fixture(50,[395,112,35]);
  const skew = epochs.map((e,i) => ({...e,at:e.at + Number(i===8)}));
  assert.equal(twoEpochImprovement(plan,priors,skew,asOfMs,budget),null);
  assert.equal(twoEpochImprovement(plan,priors,epochs.slice(1),asOfMs,budget),null);
  assert.equal(twoEpochImprovement(fixture(50,[900,900,900]),priors,epochs,asOfMs,budget),null);
  let bytes = 0, calls = 0;
  assert.throws(() => twoEpochImprovement(plan,priors,epochs,asOfMs,{
    check() { if (++calls === 650) throw Error('cancelled'); },
    reserve(n) { bytes += n; assert.ok(bytes <= 16 * 1024 ** 2); },
    release(n) { bytes -= n; },
  }),/cancelled/);
  assert.equal(bytes,0);
});

test('raw supply reuse is bit-exact on both mirrored and asymmetric calendars and bound to the request', () => {
  for (const shop of [4,2]) {
    const plan = fixture(50,[395,112,35],shop);
    const forward = new ForwardSupply(plan,priors);
    assert.ok(pairedSupply({...plan,stock:[5,2,5]},priors,epochs,asOfMs,[28,11,7],noop,forward));
    assert.ok(forward.read(0,0));
    const dims: Triple = [24,10,5];
    const reference = twoEpochSupply(plan,priors,dims,noop);
    assert.ok(reference);
    assert.deepEqual(twoEpochSupply(plan,priors,dims,noop,forward),reference);
    assert.equal(forward.accepts(plan,priors.slice()),false);
    assert.equal(forward.accepts({...plan,stock:[395,112,36]},priors),false);
    const other = fixture(50,[395,112,35],6-shop);
    assert.equal(forward.accepts(other,priors),false);
    assert.deepEqual(twoEpochSupply(other,priors,dims,noop,forward),twoEpochSupply(other,priors,dims,noop));
    const missing = new ForwardSupply(plan,priors);
    assert.ok(pairedSupply({...plan,stock:[5,2,6]},priors,epochs,asOfMs,[28,11,7],noop,missing));
    assert.equal(missing.read(0,0),undefined);
  }
});

test('combined signed costs dominate the exact two-date comparison, including withholding yellow and overflow', () => {
  const dims: Triple = [6,4,4], initial: Triple = [1,1,1];
  const held: Triple[] = [
    [1,0,0],[1,2,0],[2,1,1],[3,0,1],[0,1,2],[4,2,2],[0,1,0],[1,1,0],
    [2,1,0],[3,1,0],[4,1,0],[4,2,0],[2,2,1],[3,2,1],[4,2,1],[1,0,1],
  ];
  const [B,P,Y] = dims, [,pt,yt] = trajectoryShape(dims), count = B*P*Y;
  const U = 2**52, before = new Float64Array(count), last = new Float64Array(count);
  // Artificial Q52 policy scores test both signs and both rounding directions.
  for (let i = 0; i < count; i++) {
    before[i] = Math.floor((.25 + .5*((i*31 + 2)%101)/101) * U) / U;
    last[i] = Math.floor((.10 + .7*((i*73 + 5)%107)/107) * U) / U;
  }
  let positives = 0, negatives = 0, checked = 0;
  for (const s of [0,48,96,148,150,297,300,327,390,448]) {
    const {fail,both} = oracle();
    const table = phaseTables(s,initial,dims,held,noop);
    assert.ok(table);
    const root = new Float64Array(count);
    for (let b = 0; b < B-1; b++) for (let p = 0; p < P-1; p++) for (let y = 0; y < Y-1; y++) {
      const all = plus(initial,[b,p,y]);
      root[(b*P+p)*Y+y] = Number((fail(s,all)<<30n)/powers[sum(all)]!) / 2**30;
    }
    const costs = combinedEpochCosts(dims,table,{before,last,root,total:1},noop);
    assert.ok(costs);
    for (let b = 0; b < B; b++) for (let p = 0; p < P; p++) for (let y = 0; y < Y; y++) {
      const all = plus(initial,[b,p,y]);
      for (let a = 0; a <= b; a++) for (let c = 0; c <= p; c++) for (let z = 0; z <= y; z++) {
        const at = (triangle(a,b)*pt + triangle(c,p))*yt + triangle(z,y);
        const ticks: number = costs[at]!;
        const early = plus(initial,[a,c,z]), late = minus(all,early);
        const left = BigInt(U*before[(a*P+c)*Y+z]!)*13n + BigInt(U*last[(b*P+p)*Y+y]!)*400n;
        const den = powers[sum(all)]!;
        const exact = left * den - both(s,early,late)*BigInt(U);
        assert.ok(BigInt(ticks)*400n*den*BigInt(U) >= exact*BigInt(MIX_SCALE));
        positives += Number(ticks > 0);
        negatives += Number(ticks < 0);
        checked++;
      }
    }
  }
  assert.equal(checked,21_000);
  assert.ok(positives > 100 && negatives > 100);
});

test('signed comparison uses the displayed D0 batch, adds any required STOP allowance and honors resource limits', () => {
  const plan = fixture(330,[241,104,24]), dims: Triple = [28,11,7];
  const forward = new ForwardSupply(plan,priors);
  const supply = pairedSupply({...plan,stock:[1,4,4]},priors,epochs,asOfMs,dims,noop,forward);
  assert.ok(supply);
  const grid = scoreDepletionGrid(330,[24,10,2],0,1,supply,dims,noop);
  const upper = twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,0);
  assert.ok(upper !== null && upper > .0024 && upper < .00246);
  assert.equal(twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,0,forward),upper);
  const added = twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,.0001,forward);
  assert.ok(added !== null && added >= upper + .000099999 && added > .0025);
  assert.equal(twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,-.1),null);
  assert.equal(twoEpochBatchUpper(plan,priors,epochs,asOfMs,budget,grid,NaN),null);
  assert.equal(twoEpochBatchUpper(fixture(50,[395,112,35]),priors,epochs,asOfMs,budget,grid,0),null);
  let bytes = 0, calls = 0;
  assert.throws(() => twoEpochBatchUpper(plan,priors,epochs,asOfMs,{
    check() { if (++calls === 300) throw Error('cancelled'); },
    reserve(n) { bytes += n; assert.ok(bytes <= 20 * 1024 ** 2); },
    release(n) { bytes -= n; },
  },grid,0),/cancelled/);
  assert.equal(bytes,0);
});
