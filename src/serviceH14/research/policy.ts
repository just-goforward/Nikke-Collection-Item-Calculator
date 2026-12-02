import { add, cmp, div, mul, ONE, q, sub, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import type { Triple } from '../../certified/types.ts';
import type { Prices } from './endpoint.ts';

export type Controls = { lambda: Q; epsilon: Q };
export type Interval = { lower: Q; upper: Q };
export type Checkpoint = { day: number; elapsed: Q; probability: Interval };
export type PriceModel = 'one-day-recurring' | 'full-h14-supply';

export function priceWeights(basis: Triple, model: PriceModel, recurring: Prices, h14Supply: Prices): Prices {
  const gain = model === 'one-day-recurring' ? recurring : h14Supply;
  const price = (k: 0 | 1 | 2) => {
    const denominator = add(q(basis[k]), gain[k]);
    // A zero denominator denotes a color with no stock or supply in this price model.
    return denominator.n ? div(ONE, denominator) : ZERO;
  };
  return [price(0), price(1), price(2)];
}

export function utility(probability: Q, elapsed: Q, lambda: Q): Q {
  return sub(probability, mul(lambda, elapsed));
}

type EconomicChoice = { score: Q; b: Q; c: Q; delay: Q };

export function compareEconomic(a: EconomicChoice, b: EconomicChoice) {
  return cmp(a.score, b.score) || cmp(b.b, a.b) || cmp(b.c, a.c) || cmp(b.delay, a.delay);
}

export function classifyAdvantage(delta: Interval, { epsilon }: Controls) {
  return {
    mathematical: cmp(delta.lower, ZERO) > 0 ? 'wait' : cmp(delta.upper, ZERO) <= 0 ? 'use-now' : 'ambiguous',
    actionable: cmp(delta.lower, epsilon) > 0 ? 'wait' : cmp(delta.upper, epsilon) <= 0 ? 'no-material-wait' : 'ambiguous',
  } as const;
}

/** Every WAIT policy incurs delta unconditionally before it can select its next action. */
export function certifyEarly(nowLower: Q, delta: Q, controls: Controls, h14SuccessUpper: Q = ONE) {
  if (controls.lambda.n < 0n || controls.epsilon.n < 0n || delta.n <= 0n ||
      nowLower.n < 0n || cmp(nowLower, ONE) > 0 || h14SuccessUpper.n < 0n || cmp(h14SuccessUpper, ONE) > 0)
    throw new RangeError('invalid early certification evidence');
  const universalUpper = utility(ONE, delta, controls.lambda);
  const waitUpper = utility(h14SuccessUpper, delta, controls.lambda);
  const advantageUpper = sub(waitUpper, nowLower);
  return { universalUpper, waitUpper, advantageUpper,
    mathematicalNow: cmp(advantageUpper, ZERO) <= 0,
    noMaterialWait: cmp(advantageUpper, controls.epsilon) <= 0 };
}

/** Fixed-date witness contract, not a claim about the global best day or adaptive NOW. */
export function firstThresholdCrossing(now: Interval, rows: readonly Checkpoint[], controls: Controls) {
  for (const row of rows) {
    const lower = sub(utility(row.probability.lower, row.elapsed, controls.lambda), now.upper);
    const upper = sub(utility(row.probability.upper, row.elapsed, controls.lambda), now.lower);
    if (cmp(upper, controls.epsilon) <= 0) continue;
    return { status: cmp(lower, controls.epsilon) > 0 ? 'crossed' : 'ambiguous',
      day: row.day, advantage: { lower, upper } } as const;
  }
  return { status: 'not-crossed-in-prefix', day: null } as const;
}
