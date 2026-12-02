import { add, cmp, fromBinary64, mul, ONE, q, toNumber, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import { EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId, type Units } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';

export type StopPolicy = 'allowed' | 'only-when-no-action';

export function stepLoss(remaining: number, gain: number): number {
  if (!Number.isSafeInteger(remaining) || remaining < 10 || !Number.isFinite(gain) || gain < 0)
    throw new RangeError('invalid residual inventory');
  const residual = remaining - 10 + gain;
  // Spending the last ten with no forecast cover has positive infinite loss.
  if (!residual) return Infinity;
  return residual < 1 ? Math.log(10 + residual) - Math.log(residual) : Math.log1p(10 / residual);
}

type Row = { p: Q; loss: Q | null; pieces: Q; kit: KitIndex | null };
type Terminal = { sid: number; remaining: Triple; mass: Q };
const colors = <T>(fn: (k: KitIndex) => T): [T, T, T] => [fn(0), fn(1), fn(2)];
const spent = (raw: Triple, k: KitIndex): Units => colors(j => raw[j] - (j === k ? 10 : 0));
const key = (sid: number, stock: Triple) => `${sid}:${stock.join(',')}`;
const rate = Array.from({ length: 1001 }, (_, p) => q(p, 1000));

/** No unit caps: raw residual stock (including its last 0..9 pieces) sets the price.
 * Probabilities and expectations of binary64 log increments use rational arithmetic. */
export function createLogResidualSolver(gain: Triple, stopPolicy: StopPolicy = 'allowed') {
  if (gain.some(g => !Number.isFinite(g) || g < 0)) throw new RangeError('invalid forecast gain');
  const increments = colors(() => new Map<number, Q | null>());
  const memo = [new Map<string, Row>(), new Map<string, Row>()] as const;

  function solveRow(s: number, raw: Triple, piecesOnly: boolean): Row {
    const cache = memo[piecesOnly ? 1 : 0], id = key(s, raw);
    const hit = cache.get(id);
    if (hit) return hit;
    let best: Row | undefined;
    if (stopPolicy === 'allowed' || s === TERMINAL || raw.every(x => x < 10))
      best = { p: s === TERMINAL ? ONE : ZERO, loss: ZERO, pieces: ZERO, kit: null };
    if (s !== TERMINAL) for (const k of KIT_INDICES) {
      if (raw[k] < 10) continue;
      const left = spent(raw, k);
      const [p, g, n] = EDGES[s as StateId][k];
      const great = solveRow(g, left, piecesOnly), normal = p === 1000 ? great : solveRow(n, left, piecesOnly);
      const mix = (a: Q, b: Q) => p === 1000 ? a : add(mul(rate[p]!, a), mul(rate[1000 - p]!, b));
      let step = increments[k].get(raw[k]);
      if (step === undefined) {
        const cost = stepLoss(raw[k], gain[k]);
        step = cost === Infinity ? null : fromBinary64(cost);
        increments[k].set(raw[k], step);
      }
      const loss = step && great.loss && normal.loss ? add(step, mix(great.loss, normal.loss)) : null;
      const candidate = { p: mix(great.p, normal.p), loss, pieces: add(q(10), mix(great.pieces, normal.pieces)), kit: k };
      if (!best || (cmp(candidate.p, best.p) || (!piecesOnly &&
        (loss && best.loss ? cmp(best.loss, loss) : Number(!!loss) - Number(!!best.loss))) ||
        cmp(best.pieces, candidate.pieces)) > 0) best = candidate;
    }
    // If every P-optimal plan has infinite loss, even its finite-loss siblings
    // should minimize pieces, not sacrifice pieces to improve a lost objective.
    if (!piecesOnly && best!.loss === null) best = solveRow(s, raw, true);
    cache.set(id, best!);
    return best!;
  }

  return {
    solve(sid: number, stock: Triple) {
      if (!Number.isInteger(sid) || sid < 0 || sid > TERMINAL || stock.some(x => !Number.isSafeInteger(x) || x < 0))
        throw new RangeError('invalid research root');
      const root = solveRow(sid, stock, false);
      const piecesOnly = root.loss === null;
      const terminals: Terminal[] = [];
      let layer: Terminal[] = [{ sid, remaining: stock, mass: ONE }];
      while (layer.length) {
        const next = new Map<string, Terminal>();
        for (const node of layer) {
          const k = solveRow(node.sid, node.remaining, piecesOnly).kit;
          if (k === null) { terminals.push(node); continue; }
          const left = spent(node.remaining, k);
          const [p, g, n] = EDGES[node.sid as StateId][k];
          for (const [child, weight] of [[g, p], [n, 1000 - p]] as const) {
            if (!weight) continue;
            const mass = mul(node.mass, rate[weight]!);
            const id = key(child, left), entry = next.get(id);
            if (entry) entry.mass = add(entry.mass, mass);
            else next.set(id, { sid: child, remaining: left, mass });
          }
        }
        layer = [...next.values()];
      }
      const expectedConsumed = colors(k => terminals.reduce((a, t) => add(a, mul(t.mass, q(stock[k] - t.remaining[k]))), ZERO));
      const depletion = colors(k => terminals.reduce((a, t) => t.remaining[k] < 10 ? add(a, t.mass) : a, ZERO));
      return { p15: root.p, expectedLoss: root.loss === null ? Infinity : toNumber(root.loss), firstKit: root.kit,
        pieces: root.pieces, expectedConsumed, depletion, terminals };
    },
  };
}
