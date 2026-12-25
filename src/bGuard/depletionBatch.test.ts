import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { ONE, ZERO, add, cmp, fromBinary64, mul, q, sub, type Q } from '../../shared/certifiedRational.ts';
import { CERTIFIED_SUPPLY_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { failureWeightLimit } from './failureLimit.ts';
import { boundDepletionBatch, scoreDepletionGrid } from './depletionBatch.ts';
import type { BGuardH14Date } from './types.ts';
import type { PairMeasure } from './pairedSupply.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;
const noop = () => {};
const stockAdd = (a: Triple,b: Triple): Triple => [a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const use = (u: Triple,j: KitIndex): Triple => {
  assert.ok(u[j] > 0);
  const v: [number,number,number] = [...u];
  v[j]--;
  return v;
};
const zero: Triple = [0,0,0];
const maxQ = (a: Q,b: Q) => cmp(a,b) >= 0 ? a : b;

// Independent exact recursion. All orderings have the same denominator after
// padding early successes with unused draws. A great success ends the batch.
function oracle(k: KitIndex) {
  const cache = new Map<string,bigint>();
  function fail(s: number,u: Triple,n: number): bigint {
    if (s === TERMINAL) return 0n;
    if (!u[0] && !u[1] && !u[2]) return 1n;
    const key = [s,...u,n].join(',');
    if (cache.has(key)) return cache.get(key)!;
    let best: bigint | undefined;
    for (const j of KIT_INDICES) {
      if (!u[j] || (n && j !== k)) continue;
      const x = use(u,j), [p,g,f] = EDGES[s as StateId][j];
      const value = BigInt(p) * fail(g,x,0) + BigInt(1000 - p) * fail(f,x,Math.max(0,n - 1));
      if (best === undefined || best > value) best = value;
    }
    assert.notEqual(best,undefined);
    cache.set(key,best!);
    return best!;
  }
  return (s: number,u: Triple,n=0) => q(fail(s,u,n),1000n ** BigInt(u[0]+u[1]+u[2]));
}

const dims: Triple = [4,4,4];
function measure(rows: Triple[],weight: Q,perturb: boolean): PairMeasure {
  const bp: Q[] = Array(16).fill(ZERO), py: Q[] = Array(16).fill(ZERO);
  const guide = new Float64Array(64);
  for (const row of rows) {
    const [b,p,y] = row.map(v => Math.min(3,v)) as [number,number,number];
    const a = b * 4 + p, z = p * 4 + y;
    const w = mul(weight,q(1,rows.length));
    bp[a] = add(bp[a]!,w);
    py[z] = add(py[z]!,w);
    guide[a*4+y] = guide[a*4+y]! + rationalBound(w).estimate;
  }
  // Intentionally unrelated policy advice. Only the marginal lower bounds are evidence.
  if (perturb) { guide.reverse(); bp[0] = ZERO; }
  return {
    bp:Float64Array.from(bp,x => rationalBound(x).lower),
    py:Float64Array.from(py,x => rationalBound(x).lower),
    guide,weight:rationalBound(weight),
  };
}

test('D0 depletion encloses exact static failure and a two-receipt hidden-scenario Bellman tree with STOP', () => {
  let checked = 0;
  for (const sid of [0,45,97,148,150,291,300,329,389,421,448]) for (const k of KIT_INDICES) {
    const n = 1 + (sid + k) % 2;
    const initial: [number,number,number] = [1,1,0];
    initial[k] = n;
    const failure = oracle(k);
    const first = q(1,800), later = q(1,400);
    // Two indistinguishable labels in each first-receipt group.
    const r: Triple[] = [zero,zero,[1,0,0],[1,0,0]];
    const d: Triple[] = [zero,[1,0,1],[0,1,0],[0,0,(sid + k) % 4 === 0 ? 4 : 1]];
    if (sid === 0 || sid === 448) { d[1] = zero; d[2] = zero; d[3] = zero; }
    const finish = r.map((v,i) => stockAdd(v,d[i]!));
    const ps = {
      first:rationalBound(first), before:measure(r,later,k===2),last:measure(finish,ONE,k===2),
      windows:[measure(r.slice(0,2),mul(later,q(1,2)),false),measure(r.slice(2),mul(later,q(1,2)),true)],
      cohorts:[measure(finish.slice(0,2),q(1,2),true),measure(finish.slice(2),q(1,2),false)],
    };
    const proof = scoreDepletionGrid(sid,initial,k,n,ps,dims,noop,true);
    assert.ok(cmp(fromBinary64(proof.total),failure(sid,initial,n)) >= 0);
    assert.ok(Math.abs(proof.before[0]! - proof.total) <= 2 ** -14);
    for (let i = 0; i < 64; i++) {
      const v: Triple = [Math.floor(i/16),Math.floor(i/4)%4,i%4];
      const u = stockAdd(initial,v);
      const optimal = failure(sid,u), forced = failure(sid,u,n);
      const low = fromBinary64(proof.root[i]!);
      assert.ok(cmp(low,optimal) <= 0);
      if (!v.includes(3)) assert.ok(cmp(sub(optimal,low),q(u[0]+u[1]+u[2],2 ** 30)) <= 0);
      assert.ok(cmp(fromBinary64(proof.last[i]!),forced) >= 0);
      assert.ok(proof.before[i]! >= proof.last[i]!);
      checked++;
    }

    let allowStop = true;
    const memo = new Map<string,Q>();
    function wait(s: number,u: Triple,day: number,group: number): Q {
      if (day === 0) return sub(mul(q(1,2),add(value(s,stockAdd(u,r[0]!),1,0),value(s,stockAdd(u,r[2]!),1,2))),first);
      const a = failure(s,stockAdd(u,d[group]!)), b = failure(s,stockAdd(u,d[group+1]!));
      return sub(sub(ONE,mul(q(1,2),add(a,b))),later);
    }
    function value(s: number,u: Triple,day: number,group: number,force=0): Q {
      if (s === TERMINAL) return ONE;
      const key = [s,...u,day,group,force].join(',');
      if (memo.has(key)) return memo.get(key)!;
      let best = force ? q(-2) : maxQ(allowStop ? ZERO : q(-2),wait(s,u,day,group));
      for (const j of KIT_INDICES) if (u[j] && (!force || j === k)) {
        const v = use(u,j), [p,g,f] = EDGES[s as StateId][j];
        const great = mul(q(p,1000),value(g,v,day,group));
        const normal = mul(q(1000-p,1000),value(f,v,day,group,Math.max(0,force-1)));
        best = maxQ(best,add(great,normal));
      }
      memo.set(key,best);
      return best;
    }
    const gap = sub(wait(sid,initial,0,0),value(sid,initial,0,0,n));
    assert.ok(cmp(fromBinary64(proof.upper),gap) >= 0);
    const forcedNow = value(sid,initial,0,0,n);
    allowStop = false;
    memo.clear();
    const continuous = sub(wait(sid,initial,0,0),forcedNow);
    assert.ok(cmp(continuous,gap) <= 0);
    assert.ok(cmp(fromBinary64(proof.continuousUpper!),continuous) >= 0);
  }
  assert.equal(checked,2112);
});

const priors = [q(1,7),q(2,7),q(3,7),q(1,7)];
const asOfMs = Date.parse('2026-12-18T12:08:46.790Z');
const epochs = Array.from({length:14},(_,i) => ({
  day:i+1,at:Date.parse('2026-12-18T20:00:00.000Z') + i*GAME_DAY_MS,
}));
function fixture(sid: number,stock: Triple): JointSourcePlan {
  const events = epochs.flatMap(({day}) => [
    { day,refs:[{lawId:'dispatch-board-v1',count:1}] },
    ...(day === 4 || day === 11 ? [{day,refs:[{lawId:'box-ii-v1',count:5}]}] : []),
    ...(day === 5 || day === 12 ? [{day,refs:[{lawId:'deterministic:10,10,0',count:1}]}] : []),
  ]);
  return {
    sid,stock,cohortCount:4,dates:Array.from({length:15},(_,day)=>({day})),
    descriptor:{ dependence:'independent-days-given-cohort',cohortCount:4,laws:CERTIFIED_SUPPLY_LAWS,events },
  } as unknown as JointSourcePlan;
}
const budget = {check:noop,reserve:noop,release:noop};

test('original purple batches pass D0, while a late clock or weaker stocks stay unresolved', () => {
  for (const stock of [[155,115,86],[452,110,42]] as const) {
    const plan = fixture(0,stock);
    const current = boundDepletionBatch(plan,priors,epochs,asOfMs,1,2,budget);
    assert.ok(current && current.upper <= 0.0025);
    assert.equal(current.certifiedUses,2);
    const lastMinute = boundDepletionBatch(plan,priors,epochs,epochs[0]!.at-60_000,1,2,budget);
    assert.ok(lastMinute && lastMinute.upper > current.upper);
    if (stock[0] === 155) {
      assert.ok(lastMinute.upper > 0.0025);
      assert.equal(lastMinute.certifiedUses,0);
    }
  }
  const six = boundDepletionBatch(fixture(300,[58,142,59]),priors,epochs,asOfMs,1,6,budget);
  assert.ok(six && six.upper <= 0.0025);
  assert.equal(six.certifiedUses,6);
  const weaker = boundDepletionBatch(fixture(50,[395,112,35]),priors,epochs,asOfMs,0,5,budget);
  assert.ok(weaker && weaker.upper > 0.0025);
  assert.equal(weaker.certifiedUses,0);
});

test('only a matched opening and a complete v4 calendar can apply the joint two-date correction', () => {
  const demo = fixture(50,[395,112,35]), snapshotVersion = 'certified-daily-v4';
  const plan = {
    ...demo, algorithm:'joint-spectral-mixture-v3',streamKind:'prior-mixture',spectralCertified:false,
    sourceIdentity:'example-without-external-forecast', snapshotVersion,
    dates:demo.dates.map((d,i) => ({...d,prefixKey:'day-'+i})),
    descriptor:{ ...demo.descriptor, snapshotVersion },
  } as JointSourcePlan;
  // The allowance does not use this estimate as a future probability.
  const opening = {day:0,prefixKey:'day-0',p:{upper:0.835}} as BGuardH14Date;
  const expected = boundDepletionBatch(plan,priors,epochs,asOfMs,0,5,budget);
  assert.ok(expected && !expected.certifiedUses && expected.upper > 0.0025);
  const wrong = {...opening,prefixKey:'other'};
  assert.deepEqual(boundDepletionBatch(plan,priors,epochs,asOfMs,0,5,budget,wrong), expected);
  const proven = boundDepletionBatch(plan,priors,epochs,asOfMs,0,5,budget,opening);
  assert.ok(proven && proven.certifiedUses === 5 && proven.upper <= 0.0025);
  const almost = boundDepletionBatch(plan,priors,epochs,epochs[0]!.at-1,0,5,budget,opening);
  assert.ok(almost && !almost.certifiedUses && almost.upper > 0.0025);
});

test('unsupported supply, oversized grids and inconsistent batches are declined, cancellation releases all charges', () => {
  const plan = fixture(0,[155,115,86]);
  const missing = {...plan,descriptor:{...plan.descriptor,events:plan.descriptor.events.slice(1)}};
  assert.equal(boundDepletionBatch(missing,priors,epochs,asOfMs,1,2,budget),null);
  assert.equal(boundDepletionBatch(plan,priors,epochs.slice(1),asOfMs,1,2,budget),null);
  assert.equal(boundDepletionBatch(plan,priors,epochs,asOfMs,1,12,budget),null);
  assert.equal(boundDepletionBatch(plan,priors,epochs,asOfMs,1,3,budget),null);
  assert.equal(boundDepletionBatch(fixture(0,[900,900,900]),priors,epochs,asOfMs,1,2,budget),null);
  assert.equal(boundDepletionBatch(fixture(450,plan.stock),priors,epochs,asOfMs,1,2,budget),null);
  let charged = 0, calls = 0;
  assert.throws(() => boundDepletionBatch(plan,priors,epochs,asOfMs,1,2,{
    check() { if (++calls === 1000) throw Error('cancelled'); },
    reserve(bytes) { charged += bytes; assert.ok(charged <= 16 * 1024 ** 2); },
    release(bytes) { charged -= bytes; },
  }),/cancelled/);
  assert.equal(charged,0);
});

test('every possible nonterminal roll fits the stock cutoff and ring interiors only grow', () => {
  for (const start of [0,150]) {
    const limit = failureWeightLimit(start);
    const weights = [2,5,10];
    let previous = 0;
    let seen = 0;
    for (let s = TERMINAL-1; s >= start; s--) {
      if (start === 0 && s >= 150 && s < 300) continue;
      assert.ok(limit[s]! >= previous);
      previous = limit[s]!;
      for (const k of KIT_INDICES) {
        const [p,g,n] = EDGES[s as StateId][k];
        for (const [child,chance] of [[g,p],[n,1000-p]] as const) {
          if (!chance || child === TERMINAL) continue;
          assert.ok(child > s && (start !== 0 || child < 150 || child >= 300));
          assert.ok(limit[s]! >= limit[child]! + weights[k]!);
          seen++;
        }
      }
    }
    assert.ok(seen > 1500);
    assert.equal(limit[TERMINAL-1],0);
  }
});
