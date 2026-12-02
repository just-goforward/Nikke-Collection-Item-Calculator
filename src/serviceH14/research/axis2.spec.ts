import { expect, it } from 'vitest';
import { add, ONE, q, sub, ZERO } from '../../../shared/certifiedRational.ts';
import { encode } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import { createBatchPolicy, evaluateBatchPolicy, legalBatchMax, policyPreservingBatchLength } from './batchPolicy.ts';
import { createEndpointSolver, MILESTONES, rationalOracle, SR15, type Prices } from './endpoint.ts';

const prices: Prices = [q(1, 5), q(1, 3), q(1, 2)];

it.each(['allowed', 'only-when-no-action'] as const)('matches the rational tree exactly with STOP=%s', stop => {
  const stocks: Triple[] = [[9, 8, 7], [10, 0, 0], [11, 21, 19], [20, 20, 20]];
  for (const objective of [SR15, MILESTONES, { kind: 'target', sid: encode('SR', 14, 200) }] as const) {
    const solver = createEndpointSolver(prices, objective, stop);
    for (const sid of [encode('R', 4, 900), encode('R', 14, 900), encode('SR', 9, 2900),
      encode('SR', 14, 0), encode('SR', 14, 2900), encode('SR', 15, 0)]) {
      for (const stock of stocks) expect(solver.solve(sid, stock)).toEqual(rationalOracle(sid, stock, prices, objective, stop));
    }
  }
});

it('requires an affordable roll even when SR15 is unreachable only under mandatory play', () => {
  const sid = encode('R', 14, 0), stock: Triple = [10, 0, 0];
  expect(createEndpointSolver(prices, SR15, 'allowed').solve(sid, stock)).toMatchObject({ p15: ZERO, c: ZERO, mask: 0 });
  expect(createEndpointSolver(prices, SR15, 'only-when-no-action').solve(sid, stock)).toMatchObject({
    p15: ZERO, p5: q(2, 5), c: q(10), consumed: [q(10), ZERO, ZERO], mask: 1,
  });
});

it('does not prune an affordable SR0 roll just because the goal is unreachable', () => {
  const sid = encode('SR', 0, 0), stock: Triple = [10, 0, 0];
  for (const stop of ['allowed', 'only-when-no-action'] as const) {
    const endpoint = createEndpointSolver(prices, SR15, stop).solve(sid, stock);
    expect(endpoint).toEqual(rationalOracle(sid, stock, prices, SR15, stop));
    expect(endpoint).toMatchObject({ p15: ZERO, c: stop === 'allowed' ? ZERO : q(10) });
  }
});

it('removes the second SR14 blue confirmation without changing the truncated geometric spend', () => {
  const sid = encode('SR', 14, 0), stock: Triple = [150, 0, 0];
  const solver = createEndpointSolver(prices, SR15);
  expect(legalBatchMax(sid, stock, 0)).toBe(15);
  const pieces = q(100n * (10n ** 15n - 9n ** 15n), 10n ** 15n);
  for (const cap of [10, 'n_max'] as const) {
    expect(createBatchPolicy(solver, cap)({ sid, stock })).toEqual({ kind: 'batch', kit: 0, uses: cap === 10 ? 10 : 15 });
    expect(evaluateBatchPolicy(solver, sid, stock, cap)).toMatchObject({
      p15: ONE, c: pieces, consumed: [pieces, ZERO, ZERO], wastedExp: ZERO,
      gsAttemptInputs: sub(ONE, q(9n ** 15n, 10n ** 15n)),
      confirmations: cap === 10 ? add(ONE, q(9n ** 10n, 10n ** 10n)) : ONE,
    });
  }
});

it('ends a legal blue batch early when one normal roll makes purple a cheaper guaranteed finish', () => {
  const sid = encode('SR', 14, 2300), stock: Triple = [20, 10, 0];
  const solver = createEndpointSolver([ONE, q(6), ONE], SR15);
  expect(legalBatchMax(sid, stock, 0)).toBe(2);
  expect(policyPreservingBatchLength(solver, sid, stock, 0, 'n_max')).toBe(1);
  const policy = createBatchPolicy(solver, 'n_max');
  expect(policy({ sid, stock })).toEqual({ kind: 'batch', kit: 0, uses: 1 });
  expect(policy({ sid: encode('SR', 14, 2500), stock: [10, 10, 0] })).toEqual({ kind: 'batch', kit: 1, uses: 1 });
  expect(evaluateBatchPolicy(solver, sid, stock, 'n_max')).toMatchObject({
    p15: ONE, consumed: [q(10), q(9), ZERO], confirmations: q(19, 10), gsAttemptInputs: ZERO,
  });
});

it('charges discarded normal EXP only at the five-level boundary', () => {
  const solver = createEndpointSolver(prices, SR15, 'only-when-no-action');
  const stock: Triple = [0, 10, 0];
  for (const [level, expected] of [[4, q(180)], [13, ZERO], [14, q(220)]] as const) {
    const sid = encode('SR', level, 2900);
    expect(solver.solve(sid, stock).wastedExp).toEqual(expected);
    expect(evaluateBatchPolicy(solver, sid, stock, 'n_max').wastedExp).toEqual(expected);
  }
});
