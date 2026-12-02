import { describe, expect, it } from 'vitest';
import { cmp, mul, ONE, q, sum, toNumber, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import { GAME_DAY_MS as day } from '../../../shared/gameDay.ts';
import { EDGES, encode, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import { createLogResidualSolver, stepLoss, type StopPolicy } from './logResidualSolver.ts';
import { createReactiveModel, createSaaPolicy, evaluateHeldOut, legalActions, trainCemPolicy,
  type Action, type CemOptions, type Observation, type ReactivePolicy, type ReactiveProblem } from './reactivePolicies.ts';

const axes = <T>(fn: (k: KitIndex) => T): [T, T, T] => [fn(0), fn(1), fn(2)];
type Leaf = { sid: number; remaining: Triple; mass: Q };
function summary(leaves: Leaf[], root: Triple, g: Triple) {
  const p = sum(leaves.filter(l => l.sid === TERMINAL).map(l => l.mass));
  const consumed = axes(k => sum(leaves.map(l => mul(l.mass, q(root[k] - l.remaining[k])))));
  const depletion = axes(k => sum(leaves.filter(l => l.remaining[k] < 10).map(l => l.mass)));
  const loss = leaves.reduce((a, l) => a + toNumber(l.mass) * axes(k => root[k] === l.remaining[k] ? 0 :
    Math.log((root[k] + g[k]) / (l.remaining[k] + g[k]))).reduce((s, x) => s + x), 0);
  return { p, consumed, depletion, pieces: sum(consumed), loss };
}
// Compare whole terminal path lists in root coordinates; no step prices, memo,
// stock caps or reachability shortcuts from the Bellman implementation.
function oracle(sid: number, root: Triple, gain: Triple, stop: StopPolicy) {
  function visit(s: number, raw: Triple): Leaf[] {
    const leaf = [{ sid: s, remaining: raw, mass: ONE }];
    if (s === TERMINAL || raw.every(n => n < 10)) return leaf;
    const candidates: Leaf[][] = stop === 'allowed' ? [leaf] : [];
    for (const k of KIT_INDICES) {
      if (raw[k] < 10) continue;
      const left = axes(j => raw[j] - Number(j === k) * 10);
      const [p, g, n] = EDGES[s as StateId][k];
      const branches = [[p, g], [1000 - p, n]] as const;
      candidates.push(branches.flatMap(([weight, child]) => weight ? visit(child, left).map(l =>
        ({ ...l, mass: mul(l.mass, q(weight, 1000)) })) : []));
    }
    return candidates.reduce((a, b) => {
      const x = summary(a, root, gain), y = summary(b, root, gain);
      return (cmp(y.p, x.p) || (Math.abs(x.loss - y.loss) > 1e-13 ? x.loss - y.loss : cmp(x.pieces, y.pieces))) > 0 ? b : a;
    });
  }
  return summary(visit(sid, root), root, gain);
}

describe('direct M2 endpoint', () => {
  it.each(['allowed', 'only-when-no-action'] as const)('matches the unpruned terminal-path oracle with stop=%s', stop => {
    const gain: Triple = [7, 11, 23], solver = createLogResidualSolver(gain, stop);
    for (const sid of [encode('R', 14, 0), encode('SR', 9, 2900), encode('SR', 12, 2800), TERMINAL])
      for (const stock of [[19, 11, 10], [20, 10, 23], [0, 0, 0]] as const) {
        const ref = oracle(sid, stock, gain, stop), dp = solver.solve(sid, stock);
        expect(sum(dp.terminals.map(t => t.mass))).toEqual(ONE);
        expect([dp.p15, dp.expectedConsumed, dp.depletion, dp.pieces]).toEqual([ref.p, ref.consumed, ref.depletion, ref.pieces]);
        expect(dp.expectedLoss).toBeCloseTo(ref.loss, 13);
        expect(summary(dp.terminals, stock, gain).loss).toBeCloseTo(dp.expectedLoss, 13);
      }
  });

  it('charges the random last spend pathwise rather than taking a log of mean consumption', () => {
    const dp = createLogResidualSolver([5, 0, 0]).solve(encode('SR', 14, 0), [21, 0, 0]);
    expect(dp.expectedConsumed).toEqual([q(19), ZERO, ZERO]);
    expect(dp.depletion).toEqual([q(9, 10), ONE, ONE]);
    expect(dp.expectedLoss).toBeCloseTo(0.1 * Math.log(26 / 16) + 0.9 * Math.log(26 / 6), 14);
    expect(dp.expectedLoss).toBeGreaterThan(Math.log(26 / 7));
  });

  it('keeps the infinite last-spend price subordinate to success, and honors forced continuation', () => {
    const g: Triple = [0, 0, 0], stock: Triple = [0, 0, 10];
    expect(stepLoss(10, 0)).toBe(Infinity);
    expect(createLogResidualSolver(g).solve(encode('SR', 14, 0), stock)).toMatchObject({
      p15: ONE, pieces: q(10), expectedLoss: Infinity, depletion: [ONE, ONE, ONE],
    });
    const sid = encode('R', 10, 0);
    expect(createLogResidualSolver(g).solve(sid, stock)).toMatchObject({ pieces: ZERO, expectedLoss: 0 });
    expect(createLogResidualSolver(g, 'only-when-no-action').solve(sid, stock)).toMatchObject({ pieces: q(10), expectedLoss: Infinity });
  });

  it('reproduces the v4 six-order SR10/EXP0 preference reversal, then optimizes outside that menu', () => {
    // Frozen referenceGain and H from v4-sequence-screen-7528e55bca4b.json;
    // independent reference values from v4-model-comparison-88c82dc37978.json.
    const gain: Triple = [473.912, 55.808, 24.736], root: Triple = [30, 180, 100], sid = encode('SR', 10, 0);
    const menu = KIT_INDICES.flatMap(first => KIT_INDICES.filter(k => k !== first).map(second => {
      const priority = [first, second, KIT_INDICES.find(k => k !== first && k !== second)!];
      let s = sid, raw = root, mass = ONE;
      const leaves: Leaf[] = [];
      while (s < TERMINAL && mass.n) {
        const k = priority.find(j => raw[j] >= 10);
        if (k === undefined) break;
        const [p, great, normal] = EDGES[s as StateId][k];
        raw = axes(j => raw[j] - 10 * Number(j === k));
        leaves.push({ sid: great, remaining: raw, mass: mul(mass, q(p, 1000)) });
        s = normal; mass = mul(mass, q(1000 - p, 1000));
      }
      if (mass.n) leaves.push({ sid: s, remaining: raw, mass });
      const ref = summary(leaves, root, gain);
      expect(ref.p).toEqual(ONE);
      const denom = axes(k => root[k] + 0.75 * gain[k]);
      const p3 = leaves.reduce((a, t) => a + toNumber(t.mass) *
        Math.cbrt(axes(k => ((root[k] - t.remaining[k]) / denom[k]) ** 3).reduce((v, w) => v + w)), 0);
      const linear = axes(k => toNumber(ref.consumed[k]) / denom[k]).reduce((v, w) => v + w);
      return { ...ref, priority, p3, linear };
    }));
    const winner = (metric: 'linear' | 'p3' | 'loss') => menu.reduce((a, b) => b[metric] < a[metric] ? b : a);
    const log = winner('loss'), p3 = winner('p3');
    expect(log.priority).toEqual([2, 1, 0]);
    expect(winner('linear')).toBe(log);
    expect(p3.priority).toEqual([0, 2, 1]);
    expect(toNumber(log.pieces)).toBeCloseTo(45.38664724, 8);
    expect(toNumber(p3.pieces)).toBeCloseTo(73.36358194, 8);
    expect(p3.p3).toBeCloseTo(0.36902731, 8);
    expect(log.p3).toBeCloseTo(0.37663472, 8);
    expect(log.loss).toBeCloseTo(0.5140348904226753, 13);
    const direct = createLogResidualSolver(gain).solve(sid, root);
    expect(direct.p15).toEqual(ONE);
    expect(direct.expectedLoss).toBeLessThan(log.loss);
  });
});

const receipt = (pieces: Triple) => [{ mass: ONE, pieces }];
const problem: ReactiveProblem = {
  sid: encode('SR', 14, 0), stock: [0, 0, 0], asOf: 0, deadline: 2 * day, prior: [q(1, 2), q(1, 2)],
  epochs: [
    { at: day, byCohort: [receipt([1, 10, 0]), receipt([0, 10, 0])] },
    { at: 2 * day, byCohort: [receipt([0, 0, 10]), receipt([0, 0, 0])] },
    { at: 3 * day, byCohort: [receipt([0, 0, 1000]), receipt([0, 0, 1000])] },
  ], gain: [1, 10, 100],
};
const cem: CemOptions = { seed: 13, generations: 3, population: 10, eliteCount: 3, trainingScenarios: 12, validationScenarios: 16 };

it('SAA replans on raw receipt evidence rather than a hidden cohort or held-out future', () => {
  const policy = createSaaPolicy(problem, { seed: 17, scenarios: 24 });
  expect(policy.act(policy.model.initial)).toBe('WAIT');
  const yes = policy.model.receive(policy.model.initial, [1, 10, 0]), no = policy.model.receive(policy.model.initial, [0, 10, 0]);
  expect(yes.posterior).toEqual([ONE, ZERO]);
  expect(policy.model.remainingSupply(yes)).toEqual([0, 0, 10]);
  expect(policy.model.remainingSupply(no)).toEqual([0, 0, 0]);
  expect(policy.act(yes)).toBe('WAIT');
  expect(policy.act(no)).toEqual({ kit: 1, batchLen: 1 });
  const seen = new Set<string>();
  evaluateHeldOut(policy, 40, 17, (_, before, action, after) => {
    expect(legalActions(policy.model, before)).toContainEqual(action);
    if (before.received === 0) {
      expect(action).toBe('WAIT');
      seen.add(after.stock.join(','));
    } else if (before.received === 1 && before.stock[1] === 10)
      expect(action).toEqual(before.stock[0] === 1 ? 'WAIT' : { kit: 1, batchLen: 1 });
  });
  expect(seen).toEqual(new Set(['1,10,0', '0,10,0']));
  expect(policy.transitions.planning).toBeGreaterThan(policy.transitions.inference);
  expect(policy.transitions.training + policy.transitions.validation).toBe(0);
});

it('keeps a legal CEM incumbent across budget boundaries and freezes it before fresh evaluation', () => {
  const early = trainCemPolicy(problem, { ...cem, maxTransitions: 0 });
  expect(early.capped).toBe(true);
  expect(early.act(early.model.initial)).toBe('WAIT');
  const controller = new AbortController();
  controller.abort();
  expect(trainCemPolicy(problem, { ...cem, signal: controller.signal }).transitions.training).toBe(0);
  const partial = trainCemPolicy(problem, { ...cem, maxTransitions: 100 });
  expect(partial.capped).toBe(true);
  expect(partial.transitions.training + partial.transitions.validation).toBe(100);

  const p = trainCemPolicy(problem, cem), frozen = [...p.parameters];
  const { training, validation, inference } = p.transitions;
  expect(p.completedGenerations).toBe(cem.generations);
  expect(training).toBeGreaterThan(0);
  expect(validation).toBeGreaterThan(0);
  expect(inference).toBe(0);
  let transitions = 0;
  const observed = new Map<string, Action>();
  for (const seed of [cem.seed, 29]) evaluateHeldOut(p, 20, seed, (_, before, action, after, rolls) => {
    const key = `${before.sid}:${before.received}:${before.stock}`;
    expect(legalActions(p.model, before)).toContainEqual(action);
    if (observed.has(key)) expect(action).toEqual(observed.get(key));
    observed.set(key, action);
    if (action !== 'WAIT') {
      expect(after.stock[action.kit]).toBe(before.stock[action.kit] - 10 * rolls);
      expect(rolls).toBeLessThanOrEqual(action.batchLen);
    }
    transitions += action === 'WAIT' ? 1 : rolls;
  });
  expect(p.parameters).toEqual(frozen);
  expect(p.transitions).toMatchObject({ training, validation, inference: transitions, planning: 0 });
});

it('preserves earlier expenditure across WAIT without double-counting receipts and stops at first great', () => {
  // 10 from the modeled epoch + 10 post-deadline cover => total root cover 20.
  const model = createReactiveModel({
    sid: encode('SR', 9, 0), stock: [0, 0, 20], gain: [0, 0, 20], asOf: 0, deadline: day,
    prior: [ONE], epochs: [{ at: day, byCohort: [receipt([0, 0, 10])] }],
  });
  const policy: ReactivePolicy = {
    model, transitions: { training: 0, validation: 0, planning: 0, inference: 0, decisions: 0 },
    act(o) { return o.sid === model.initial.sid ? { kit: 2, batchLen: 1 } :
      o.received === 0 ? 'WAIT' : o.stock[2] >= 10 ? { kit: 2, batchLen: o.stock[2] / 10 } : 'WAIT'; },
  };
  const result = evaluateHeldOut(policy, 32, 7);
  const single = evaluateHeldOut({ ...policy, act(o) {
    const a = policy.act(o);
    return a === 'WAIT' ? a : { ...a, batchLen: 1 };
  } }, 32, 7);
  expect(result).toEqual(single);
  // Telescopes exactly: roll 1 log(40/30), roll 2 after receipt log(30/20),
  // optional roll 3 log(20/10), so 2-roll path = log(40/20) and 3-roll = log(40/10).
  const p3 = result.meanPieces / 10 - 2;
  expect(result.meanLoss).toBeCloseTo(Math.log(40 / 20) + p3 * Math.log(20 / 10), 13);
  expect(result.meanPieces).toBeGreaterThan(20);
  expect(result.meanPieces).toBeLessThan(30);

  // Reviewer regression: spending the last receipt-covered pieces with zero
  // remaining cover must yield +Infinity, never finite log(20/10).
  const zeroAfter = createReactiveModel({
    sid: encode('R', 14, 0), stock: [0, 0, 0], asOf: 0, deadline: day,
    prior: [ONE], epochs: [{ at: day, byCohort: [receipt([0, 0, 10])] }],
  });
  const exhaust: ReactivePolicy = {
    model: zeroAfter, transitions: { training: 0, validation: 0, planning: 0, inference: 0, decisions: 0 },
    act: o => o.stock[2] >= 10 ? { kit: 2, batchLen: 1 } : 'WAIT',
  };
  expect(evaluateHeldOut(exhaust, 8, 13).meanLoss).toBe(Infinity);
});

it('changing the number of rolls cannot redraw a later receipt or a hidden cohort', () => {
  const model = createReactiveModel({ ...problem, sid: encode('R', 0, 0), stock: [20, 0, 0] });
  function play(spend: boolean) {
    const receipts: Triple[] = [];
    const policy: ReactivePolicy = { model, transitions: { training: 0, validation: 0, planning: 0, inference: 0, decisions: 0 },
      act: (o: Observation) => spend && o.received === 0 && o.stock[0] === 20 ? { kit: 0, batchLen: 2 } : 'WAIT' };
    evaluateHeldOut(policy, 32, 31, (_, before, action, after) => {
      if (action === 'WAIT' && after.received !== before.received)
        receipts.push(axes(k => after.stock[k] - before.stock[k]));
    });
    return receipts;
  }
  const receipts = play(true);
  expect(receipts).toEqual(play(false));
  for (let i = 0; i < receipts.length; i += 2) expect(receipts[i + 1]![2]).toBe(10 * receipts[i]![0]);
});

it('receiveFast matches exact rational Bayesian weights and rejects out-of-support receipts', () => {
  const model = createReactiveModel({
    sid: encode('SR', 14, 0), stock: [0, 0, 0], asOf: 0, deadline: 2 * day,
    prior: [q(1, 3), q(2, 3)],
    epochs: [
      { at: day, byCohort: [
        [{ mass: q(1, 4), pieces: [10, 0, 0] }, { mass: q(3, 4), pieces: [0, 10, 0] }],
        [{ mass: q(3, 4), pieces: [10, 0, 0] }, { mass: q(1, 4), pieces: [0, 10, 0] }],
      ] },
      { at: 2 * day, byCohort: [
        [{ mass: q(2, 5), pieces: [0, 0, 10] }, { mass: q(3, 5), pieces: [0, 0, 0] }],
        [{ mass: q(4, 5), pieces: [0, 0, 10] }, { mass: q(1, 5), pieces: [0, 0, 0] }],
      ] },
    ],
  });
  const ex1 = model.receive(model.initial, [10, 0, 0]);
  const fa1 = model.receiveFast(model.initial, [10, 0, 0]);
  expect(fa1.weights![0]).toBeCloseTo(toNumber(ex1.posterior[0]!), 14);
  expect(fa1.weights![1]).toBeCloseTo(toNumber(ex1.posterior[1]!), 14);
  expect(model.remainingSupply(fa1)[2]).toBeCloseTo(model.remainingSupply(ex1)[2], 14);

  const ex2 = model.receive(ex1, [0, 0, 10]);
  const fa2 = model.receiveFast(fa1, [0, 0, 10]);
  expect(fa2.weights![0]).toBeCloseTo(toNumber(ex2.posterior[0]!), 14);
  expect(fa2.weights![1]).toBeCloseTo(toNumber(ex2.posterior[1]!), 14);
  expect(() => model.receiveFast(model.initial, [99, 0, 0])).toThrow(RangeError);

  // Reviewer P2 regression: float64 underflow must preserve prior weighting and
  // retain cohorts whose float weight underflows to 0 before a discriminating receipt.
  const tenPow = (k: number) => 10n ** BigInt(k);
  const pSmall = q(1n, tenPow(300));
  const pLarge = q(tenPow(300) - 1n, tenPow(300));
  const lTiny = q(1n, tenPow(330));
  const lTinyRest = q(tenPow(330) - 1n, tenPow(330));
  const lMid = q(1n, tenPow(40));
  const lDrop = q(1n, tenPow(100));
  const lOther = q(tenPow(100) - tenPow(60) - 1n, tenPow(100));
  const extreme = createReactiveModel({
    sid: encode('SR', 14, 0), stock: [0, 0, 0], asOf: 0, deadline: 2 * day,
    prior: [pLarge, pSmall],
    epochs: [
      { at: day, byCohort: [
        [{ mass: lTiny, pieces: [10, 0, 0] }, { mass: lTinyRest, pieces: [0, 0, 0] }],
        [{ mass: lMid, pieces: [10, 0, 0] }, { mass: lDrop, pieces: [0, 0, 0] }, { mass: lOther, pieces: [20, 0, 0] }],
      ] },
      { at: 2 * day, byCohort: [
        [{ mass: ONE, pieces: [0, 0, 0] }],
        [{ mass: ONE, pieces: [0, 10, 0] }],
      ] },
    ],
  });
  const exUnder = extreme.receive(extreme.initial, [10, 0, 0]);
  const faUnder = extreme.receiveFast(extreme.initial, [10, 0, 0]);
  expect(faUnder.weights![0]).toBeCloseTo(toNumber(exUnder.posterior[0]!), 12);
  expect(faUnder.weights![1]! / toNumber(exUnder.posterior[1]!)).toBeCloseTo(1, 9);

  // Cohort 1's float weight genuinely underflows to 0 (1e-300 * 1e-100), yet recovers to 1 on [0,10,0].
  const faZero = extreme.receiveFast(extreme.initial, [0, 0, 0]);
  expect(faZero.weights).toEqual([1, 0]);
  const faRecov = extreme.receiveFast(faZero, [0, 10, 0]);
  expect(faRecov.weights).toEqual([0, 1]);
});
