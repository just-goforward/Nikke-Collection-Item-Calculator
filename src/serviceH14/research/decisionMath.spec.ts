import { expect, it } from 'vitest';
import { ONE, q, ZERO } from '../../../shared/certifiedRational.ts';
import { WorkBudget } from '../../certified/budget.ts';
import { encode } from '../../certified/game.ts';
import { FiniteKernel } from '../../certified/kernel.ts';
import type { Triple } from '../../certified/types.ts';
import { createEndpointSolver, MILESTONES, rationalOracle, SR15, type Prices } from './endpoint.ts';
import { certifyEarly, firstThresholdCrossing, priceWeights } from './policy.ts';
import { solveRecourse, type ReceiptEpoch } from './recourse.ts';

const prices: Prices = [q(1, 5), q(1, 3), q(1, 2)];
const exact = (p: ReturnType<typeof q>) => ({ lower: p, upper: p });

it('matches the unpruned rational oracle and the existing SR15 exact kernel on small R10–SR15 states', () => {
  const target = { kind: 'target', sid: encode('SR', 10, 0) } as const;
  const sr15 = createEndpointSolver(prices, SR15);
  const milestones = createEndpointSolver(prices, MILESTONES);
  const intermediate = createEndpointSolver(prices, target);
  const native = new FiniteKernel(prices, new WorkBudget({}, performance.now()));
  const stocks: Triple[] = [[0, 0, 0], [19, 9, 0], [0, 10, 10], [10, 10, 10], [21, 20, 29]];
  for (const grade of ['R', 'SR'] as const) {
    for (let level = grade === 'R' ? 10 : 5; level <= 15; level++) {
      for (const exp of level === 15 ? [0] : [0, grade === 'R' ? 900 : 2900]) {
        const sid = encode(grade, level, exp);
        for (const stock of stocks) {
          const actual = sr15.solve(sid, stock);
          expect(actual).toEqual(rationalOracle(sid, stock, prices, SR15));
          const baseline = native.actualValue(native.solve(sid, stock));
          expect([actual.p15, actual.b, actual.c, actual.mask]).toEqual([baseline.p, baseline.b, baseline.c, baseline.mask]);
          expect(milestones.solve(sid, stock)).toEqual(rationalOracle(sid, stock, prices, MILESTONES));
          expect(intermediate.solve(sid, stock)).toEqual(rationalOracle(sid, stock, prices, target));
        }
      }
    }
  }
  expect(() => rationalOracle(encode('R', 10, 0), [70, 0, 0], prices, SR15)).toThrow(RangeError);
});

it('spends on SR5 when SR15 is impossible without treating R15 as a separate level', () => {
  const sid = encode('R', 14, 0);
  const stock: Triple = [10, 0, 0];
  expect(createEndpointSolver(prices, SR15).solve(sid, stock)).toMatchObject({ p15: ZERO, c: ZERO, mask: 0 });
  expect(createEndpointSolver(prices, MILESTONES).solve(sid, stock)).toMatchObject({
    p15: ZERO, p10: ZERO, p5: q(2, 5), b: q(2), c: q(10), mask: 1,
  });
});

it('stops at an explicit intermediate XP target and keeps all exact first-kit ties', () => {
  const sid = encode('SR', 13, 2900);
  const target = { kind: 'target', sid: encode('SR', 14, 100) } as const;
  const equalPrices: Prices = [ONE, ONE, ONE];
  const solver = createEndpointSolver(equalPrices, target);
  expect(solver.solve(sid, [10, 10, 0])).toMatchObject({ pTarget: ONE, c: q(10), mask: 3 });
  expect(solver.solve(target.sid, [10, 10, 0])).toMatchObject({ pTarget: ONE, p15: ZERO, c: ZERO, mask: 0 });
});

it('couples only the full-H14 burden weights to the full forecast', () => {
  const basis: Triple = [10, 20, 0];
  const recurring: Prices = [q(2), q(3), ZERO];
  const supply: Prices = [q(20), q(3), q(10)];
  expect(priceWeights(basis, 'one-day-recurring', recurring, supply)).toEqual([q(1, 12), q(1, 23), ZERO]);
  expect(priceWeights(basis, 'full-h14-supply', recurring, supply)).toEqual([q(1, 30), q(1, 23), q(1, 10)]);
});

it('certifies the mandatory time toll independently of the materiality margin', () => {
  const now = q(99, 100);
  expect(certifyEarly(now, ONE, { lambda: q(1, 100), epsilon: ZERO })).toMatchObject({
    universalUpper: now, mathematicalNow: true, noMaterialWait: true,
  });
  expect(certifyEarly(now, ONE, { lambda: ZERO, epsilon: q(1, 100) })).toMatchObject({
    universalUpper: ONE, mathematicalNow: false, noMaterialWait: true,
  });
  expect(certifyEarly(now, ONE, { lambda: ZERO, epsilon: ZERO }, now)).toMatchObject({
    universalUpper: ONE, waitUpper: now, mathematicalNow: true,
  });
});

it('returns the first strict crossing, and does not skip an earlier ambiguous checkpoint', () => {
  const controls = { lambda: q(1, 100), epsilon: q(1, 50) };
  const now = exact(q(1, 2));
  const rows = [
    { day: 1, elapsed: ONE, probability: exact(q(53, 100)) },
    { day: 2, elapsed: q(2), probability: exact(q(11, 20)) },
    { day: 3, elapsed: q(3), probability: exact(q(4, 5)) },
  ];
  expect(firstThresholdCrossing(now, rows, controls)).toMatchObject({ status: 'crossed', day: 2 });
  const uncertain = [{ ...rows[0]!, probability: { lower: q(52, 100), upper: q(54, 100) } }, ...rows.slice(1)];
  expect(firstThresholdCrossing(now, uncertain, controls)).toMatchObject({ status: 'ambiguous', day: 1 });
});

const receipt = (pieces: Triple) => [{ pieces, mass: ONE }];

it('updates the shared cohort from a raw receipt and changes the next decision with the observation', () => {
  const epochs: ReceiptEpoch[] = [
    { elapsed: ONE, byCohort: [receipt([10, 0, 0]), receipt([0, 0, 0])] },
    { elapsed: q(2), byCohort: [receipt([0, 0, 0]), receipt([0, 0, 10])] },
  ];
  const common = {
    sid: encode('SR', 14, 0), stock: [0, 0, 0] as const, prior: [q(1, 2), q(1, 2)],
    prices, controls: { lambda: q(1, 10), epsilon: ZERO },
    endpoint: createEndpointSolver(prices, SR15).solve,
  };
  const one = solveRecourse({ ...common, epochs: epochs.slice(0, 1) });
  const two = solveRecourse({ ...common, epochs });
  expect(one.mathematical).toBe('use-now');
  expect(two.mathematical).toBe('wait');
  expect(two.wait).toMatchObject({ p: q(11, 20), delay: q(3, 2), score: q(2, 5) });
  expect(two.firstReceipt).toEqual([
    { pieces: [10, 0, 0], mass: q(1, 2), posterior: [ONE, ZERO], next: 'finish-now' },
    { pieces: [0, 0, 0], mass: q(1, 2), posterior: [ZERO, ONE], next: 'wait' },
  ]);
});

it('pays the wait toll after a NOW roll only on branches that actually wait', () => {
  const result = solveRecourse({
    sid: encode('SR', 14, 0), stock: [10, 0, 0], prior: [ONE],
    epochs: [{ elapsed: ONE, byCohort: [receipt([0, 0, 10])] }],
    prices, controls: { lambda: q(1, 10), epsilon: ZERO },
    endpoint: createEndpointSolver(prices, SR15).solve,
  });
  expect(result.now).toMatchObject({ action: 0, p: ONE, delay: q(9, 10), score: q(91, 100) });
  expect(result.wait).toMatchObject({ score: q(9, 10) });
  expect(result.delta).toEqual(q(-1, 100));
});
