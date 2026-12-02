import { add, cmp, mul, ONE, q, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import { KIT_EXP, KIT_ORDER, REQUIRED_EXP, nextBoundary } from '../../../shared/game.ts';
import { EDGES, KIT_INDICES, TERMINAL, decode, encode, type KitIndex, type StateId } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';

export type Prices = readonly [Q, Q, Q];
export type Objective =
  | { kind: 'sr15' }
  | { kind: 'milestones' }
  | { kind: 'target'; sid: number };
export type Endpoint = {
  p15: Q; p10: Q; p5: Q; pTarget: Q; b: Q; c: Q; mask: number;
  consumed: readonly [Q, Q, Q]; wastedExp: Q;
};
export type StopPolicy = 'allowed' | 'only-when-no-action';

export const SR15 = { kind: 'sr15' } as const;
export const MILESTONES = { kind: 'milestones' } as const;
export const ORACLE_MAX_USES = 6;
const sr10 = encode('SR', 10, 0), sr5 = encode('SR', 5, 0);
const probabilityKeys = ['p15', 'p10', 'p5', 'pTarget'] as const;
const axes = KIT_INDICES;

function stateIsValid(sid: number) {
  return Number.isInteger(sid) && sid >= 0 && sid <= TERMINAL;
}

function targets(objective: Objective): readonly number[] {
  if (objective.kind === 'sr15') return [TERMINAL];
  if (objective.kind === 'milestones') return [TERMINAL, sr10, sr5];
  if (!stateIsValid(objective.sid)) throw new RangeError('invalid research target');
  return [objective.sid];
}

function units(sid: number, raw: Triple): [number, number, number] {
  if (!stateIsValid(sid) || raw.length !== 3 || raw.some(x => !Number.isSafeInteger(x) || x < 0))
    throw new RangeError('invalid research endpoint');
  return [Math.floor(raw[0] / 10), Math.floor(raw[1] / 10), Math.floor(raw[2] / 10)];
}

function stop(sid: number, target: number): Endpoint {
  return {
    p15: sid >= TERMINAL ? ONE : ZERO, p10: sid >= sr10 ? ONE : ZERO,
    p5: sid >= sr5 ? ONE : ZERO, pTarget: sid >= target ? ONE : ZERO,
    b: ZERO, c: ZERO, mask: 0, consumed: [ZERO, ZERO, ZERO], wastedExp: ZERO,
  };
}

function validatePrices(prices: Prices) {
  if (prices.some(price => price.n < 0n)) throw new RangeError('negative research price');
}

/** Only normal rolls award kit EXP; excess at a five-level boundary is discarded. */
export function normalBoundaryWaste(sid: number, kit: KitIndex): number {
  const { grade, level, exp } = decode(sid);
  const needed = (nextBoundary(level) - level) * REQUIRED_EXP[grade ? 'SR' : 'R'] - exp;
  return Math.max(0, KIT_EXP[KIT_ORDER[kit]] - needed);
}

/** Unpruned rational Bellman tree. The bound is on raw stock before any caps. */
export function rationalOracle(sid: number, raw: Triple, prices: Prices, objective: Objective,
  stopPolicy: StopPolicy = 'allowed'): Endpoint {
  validatePrices(prices);
  const goals = targets(objective);
  const target = goals[0]!;
  const stock = units(sid, raw);
  if (stock.reduce((total, count) => total + count, 0) > ORACLE_MAX_USES)
    throw new RangeError('research oracle stock exceeds six uses');
  const keys = objective.kind === 'milestones' ? ['p15', 'p10', 'p5'] as const : ['pTarget'] as const;

  function visit(s: number, remaining: Triple): Endpoint {
    let best = stop(s, target);
    if (s >= target) return best;
    for (const k of axes) {
      if (!remaining[k]) continue;
      const left: [number, number, number] = [...remaining];
      left[k]--;
      const [rate, great, normal] = EDGES[s as StateId][k];
      const g = visit(great, left);
      const n = rate < 1000 ? visit(normal, left) : g;
      const mix = (a: Q, b: Q) => add(mul(q(rate, 1000), a), mul(q(1000 - rate, 1000), b));
      const consumption = (j: KitIndex) => add(mix(g.consumed[j], n.consumed[j]), j === k ? q(10) : ZERO);
      const candidate: Endpoint = {
        p15: mix(g.p15, n.p15), p10: mix(g.p10, n.p10),
        p5: mix(g.p5, n.p5), pTarget: mix(g.pTarget, n.pTarget),
        b: add(mix(g.b, n.b), mul(q(10), prices[k])), c: add(mix(g.c, n.c), q(10)), mask: 1 << k,
        consumed: [consumption(0), consumption(1), consumption(2)],
        wastedExp: mix(g.wastedExp, add(n.wastedExp, q(normalBoundaryWaste(s, k)))),
      };
      if (stopPolicy === 'only-when-no-action' && !best.mask) { best = candidate; continue; }
      let order = 0;
      for (const key of keys) {
        order = cmp(candidate[key], best[key]);
        if (order) break;
      }
      order ||= cmp(best.b, candidate.b) || cmp(best.c, candidate.c);
      if (order > 0) best = candidate;
      else if (!order) best = { ...best, mask: best.mask | candidate.mask };
    }
    return best;
  }

  return visit(sid, stock);
}

type Integers = readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];
type Row = { values: Integers; exponent: number; mask: number };
type Geometry = { caps: Triple; minUses: number; stop: Row };

/** Endpoints with fixed prices; objectives have separate reachability and caches. */
export function createEndpointSolver(prices: Prices, objective: Objective, stopPolicy: StopPolicy = 'allowed') {
  validatePrices(prices);
  const goals = targets(objective);
  const target = goals[0]!;
  const priorities = objective.kind === 'milestones' ? [0, 1, 2] : [3];
  const scale = prices[0].d * prices[1].d * prices[2].d;
  const spend = prices.map(price => 10n * price.n * (scale / price.d));
  const powers = [1n];
  const states: Geometry[] = [];
  const memo = new Map<number, Map<string, Row>>();
  let visited = 0, unreachable = 0;

  for (let s = TERMINAL; s >= 0; s--) {
    const base = stop(s, target);
    const caps: [number, number, number] = [0, 0, 0];
    let minUses = Infinity;
    const next = goals.filter(goal => goal > s).at(-1);
    if (next !== undefined) {
      for (const k of axes) {
        const [p, great, normal] = EDGES[s as StateId][k];
        for (const child of p === 1000 ? [great] : [great, normal]) {
          const future = states[child]!;
          for (const j of axes) caps[j] = Math.max(caps[j], future.caps[j] + Number(j === k));
          // Before the next goal, every child has the same next goal or has crossed it.
          minUses = Math.min(minUses, 1 + (child >= next ? 0 : future.minUses));
        }
      }
    }
    states[s] = { caps, minUses, stop: {
      values: [base.p15.n, base.p10.n, base.p5.n, base.pTarget.n, 0n, 0n, 0n, 0n, 0n, 0n], exponent: 0, mask: 0,
    } };
  }

  function power(exponent: number): bigint {
    while (powers.length <= exponent) powers.push(powers.at(-1)! * 1000n);
    return powers[exponent]!;
  }

  function compare(a: Integers, b: Integers) {
    for (const k of priorities) if (a[k] !== b[k]) return a[k]! > b[k]! ? 1 : -1;
    if (a[4] !== b[4]) return a[4] < b[4] ? 1 : -1;
    return a[5] === b[5] ? 0 : a[5] < b[5] ? 1 : -1;
  }

  function visit(s: number, raw: Triple): Row {
    const { caps, minUses, stop } = states[s]!;
    if (s >= target) return stop;
    const available: [number, number, number] = [
      Math.min(raw[0], caps[0]), Math.min(raw[1], caps[1]), Math.min(raw[2], caps[2]),
    ];
    const exponent = available[0] + available[1] + available[2];
    if (!exponent || (stopPolicy === 'allowed' && exponent < minUses)) {
      unreachable++;
      return stop;
    }
    let bucket = memo.get(s);
    if (!bucket) memo.set(s, bucket = new Map());
    const key = available.join(',');
    const saved = bucket.get(key);
    if (saved) return saved;
    visited++;
    const denominator = power(exponent);
    let best = stop.values.map(v => v * denominator) as unknown as Integers;
    let mask = 0;
    for (const k of axes) {
      if (!available[k]) continue;
      const remaining: [number, number, number] = [...available];
      remaining[k]--;
      const [p, great, normal] = EDGES[s as StateId][k];
      const g = visit(great, remaining), n = p < 1000 ? visit(normal, remaining) : g;
      const wg = BigInt(p) * power(exponent - 1 - g.exponent);
      const wn = BigInt(1000 - p) * power(exponent - 1 - n.exponent);
      const next = (j: number) => wg * g.values[j]! + wn * n.values[j]!;
      const pieces = 10n * denominator;
      const candidate: Integers = [
        next(0), next(1), next(2), next(3), next(4) + spend[k]! * denominator, next(5) + pieces,
        next(6) + (k === 0 ? pieces : 0n), next(7) + (k === 1 ? pieces : 0n), next(8) + (k === 2 ? pieces : 0n),
        next(9) + BigInt((1000 - p) * normalBoundaryWaste(s, k)) * power(exponent - 1),
      ];
      const order = stopPolicy === 'only-when-no-action' && !mask ? 1 : compare(candidate, best);
      if (order > 0) { best = candidate; mask = 1 << k; }
      else if (!order) mask |= 1 << k;
    }
    const result = { values: best, exponent, mask };
    bucket.set(key, result);
    return result;
  }

  return {
    solve(sid: number, raw: Triple): Endpoint {
      const { values, exponent, mask } = visit(sid, units(sid, raw));
      const denominator = power(exponent);
      const probabilities = Object.fromEntries(probabilityKeys.map((key, k) => [key, q(values[k]!, denominator)])) as
        Pick<Endpoint, typeof probabilityKeys[number]>;
      return { ...probabilities, b: q(values[4], denominator * scale), c: q(values[5], denominator), mask,
        consumed: [q(values[6], denominator), q(values[7], denominator), q(values[8], denominator)],
        wastedExp: q(values[9], denominator) };
    },
    diagnostics: () => ({ memoStates: visited, unreachableCalls: unreachable }),
  };
}
