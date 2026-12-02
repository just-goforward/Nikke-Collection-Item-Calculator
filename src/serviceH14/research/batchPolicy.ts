import { add, mul, ONE, q, sum, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import { KIT_EXP, KIT_ORDER, REQUIRED_EXP } from '../../../shared/game.ts';
import { decode, EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import { normalBoundaryWaste, type Endpoint } from './endpoint.ts';

type Solver = { solve: (sid: number, stock: Triple) => Endpoint };
export type BatchCap = 10 | 'n_max';
export type BatchObservation = { sid: number; stock: Triple };
export type BatchAction = { kind: 'stop' } | { kind: 'batch'; kit: KitIndex; uses: number };

export function legalBatchMax(sid: number, stock: Triple, kit: KitIndex): number {
  if (sid === TERMINAL) return 0;
  const { grade, exp } = decode(sid);
  const needed = REQUIRED_EXP[grade ? 'SR' : 'R'] - exp;
  return Math.min(Math.floor(stock[kit] / 10), Math.ceil(needed / KIT_EXP[KIT_ORDER[kit]]));
}

export function policyPreservingBatchLength(solver: Solver, sid: number, stock: Triple, kit: KitIndex,
  cap: BatchCap): number {
  const legal = legalBatchMax(sid, stock, kit);
  const limit = cap === 'n_max' ? legal : Math.min(cap, legal);
  const left: [number, number, number] = [...stock];
  let uses = 0;
  while (uses < limit && (solver.solve(sid, left).mask & (1 << kit))) {
    uses++;
    const [p, , normal] = EDGES[sid as StateId][kit];
    if (p === 1000) break;
    sid = normal;
    left[kit] -= 10;
  }
  return uses;
}

export function createBatchPolicy(solver: Solver, cap: BatchCap): (obs: BatchObservation) => BatchAction {
  return ({ sid, stock }) => {
    const { mask } = solver.solve(sid, stock);
    const kit = KIT_INDICES.find(k => mask & (1 << k));
    return kit === undefined ? { kind: 'stop' }
      : { kind: 'batch', kit, uses: policyPreservingBatchLength(solver, sid, stock, kit, cap) };
  };
}

type Outcome = Pick<Endpoint, 'p15' | 'p10' | 'p5' | 'pTarget' | 'consumed' | 'wastedExp'> &
  { confirmations: Q; gsAttemptInputs: Q };

/** A GS needs an attempt-number input only when the confirmed batch has multiple uses. */
export function evaluateBatchPolicy(solver: Solver, sid: number, stock: Triple, cap: BatchCap) {
  const policy = createBatchPolicy(solver, cap);
  const memo = new Map<string, Outcome>();

  function visit(s: number, raw: Triple): Outcome {
    const key = `${s}:${raw.join(',')}`;
    const saved = memo.get(key);
    if (saved) return saved;
    const action = policy({ sid: s, stock: raw });
    let value: Outcome;
    if (action.kind === 'stop') {
      const { p15, p10, p5, pTarget } = solver.solve(s, raw);
      value = { p15, p10, p5, pTarget, consumed: [ZERO, ZERO, ZERO], wastedExp: ZERO,
        confirmations: ZERO, gsAttemptInputs: ZERO };
    } else {
      const { kit, uses } = action;
      const roll = (state: number, pieces: Triple, remaining: number): Outcome => {
        const left: [number, number, number] = [...pieces];
        left[kit] -= 10;
        const [p, great, normal] = EDGES[state as StateId][kit];
        const g = visit(great, left);
        const n = p === 1000 ? g : remaining === 1 ? visit(normal, left) : roll(normal, left, remaining - 1);
        const mix = (a: Q, b: Q) => add(mul(q(p, 1000), a), mul(q(1000 - p, 1000), b));
        const consume = (j: KitIndex) => add(j === kit ? q(10) : ZERO, mix(g.consumed[j], n.consumed[j]));
        return {
          p15: mix(g.p15, n.p15), p10: mix(g.p10, n.p10), p5: mix(g.p5, n.p5), pTarget: mix(g.pTarget, n.pTarget),
          consumed: [consume(0), consume(1), consume(2)],
          wastedExp: mix(g.wastedExp, add(n.wastedExp, q(normalBoundaryWaste(state, kit)))),
          confirmations: mix(g.confirmations, n.confirmations),
          gsAttemptInputs: mix(add(uses > 1 ? ONE : ZERO, g.gsAttemptInputs), n.gsAttemptInputs),
        };
      };
      const result = roll(s, raw, uses);
      value = { ...result, confirmations: add(ONE, result.confirmations) };
    }
    memo.set(key, value);
    return value;
  }
  const outcome = visit(sid, stock);
  return { ...outcome, c: sum(outcome.consumed) };
}
