import { add, cmp, div, eq, mul, ONE, q, sub, sum, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import type { ExactSupplyOutcome } from '../../../shared/certifiedSupplyLaws.ts';
import { capUnits, EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import type { Endpoint, Prices } from './endpoint.ts';
import { classifyAdvantage, compareEconomic, utility, type Controls } from './policy.ts';

export type ReceiptEpoch = { elapsed: Q; byCohort: readonly (readonly ExactSupplyOutcome[])[] };
type Action = 'finish-now' | 'wait' | KitIndex;
type Value = { p: Q; b: Q; c: Q; byColor: Prices; delay: Q };
type Choice = Value & { action: Action; score: Q };
type Branch = { pieces: Triple; mass: Q; posterior: readonly Q[] };

function receiptBranches(epoch: ReceiptEpoch, prior: readonly Q[]): Branch[] {
  const observed = new Map<string, { pieces: Triple; joint: Q[] }>();
  for (const [cohort, rows] of epoch.byCohort.entries()) {
    for (const { pieces, mass } of rows) {
      const jointMass = mul(mass, prior[cohort]!);
      if (!jointMass.n) continue;
      const key = pieces.join(',');
      let entry = observed.get(key);
      if (!entry) observed.set(key, entry = { pieces, joint: prior.map(() => ZERO) });
      entry.joint[cohort] = add(entry.joint[cohort]!, jointMass);
    }
  }
  return [...observed.values()].map(({ pieces, joint }) => {
    const mass = sum(joint);
    return { pieces, mass, posterior: joint.map(v => div(v, mass)) };
  });
}

/** Exact for this restricted policy: finish immediately, wait, or use one kit
 * before the next receipt, then replan after observing its roll or raw receipt. */
export function solveRecourse(input: {
  sid: number; stock: Triple; prior: readonly Q[]; epochs: readonly ReceiptEpoch[];
  prices: Prices; controls: Controls; endpoint: (sid: number, raw: Triple) => Endpoint;
}) {
  const { prior, epochs, controls, endpoint, prices } = input;
  if (epochs.length < 1 || epochs.length > 2 || !prior.length ||
      prior.some(p => p.n < 0n) || !eq(sum(prior), ONE) || controls.lambda.n < 0n || controls.epsilon.n < 0n)
    throw new RangeError('invalid recourse model');
  for (const [i, epoch] of epochs.entries()) {
    if (cmp(epoch.elapsed, i ? epochs[i - 1]!.elapsed : ZERO) <= 0 || epoch.byCohort.length !== prior.length ||
        epoch.byCohort.some(rows => !eq(sum(rows.map(r => r.mass)), ONE) || rows.some(r => r.mass.n < 0n ||
          r.pieces.length !== 3 || r.pieces.some(p => !Number.isSafeInteger(p) || p < 0))))
      throw new RangeError('invalid recourse receipt epoch');
  }

  const last = epochs.length;
  const rootBranches = receiptBranches(epochs[0]!, prior);
  const subsequent = new Map<readonly Q[], Branch[]>();
  const memo = new Map<readonly Q[], Map<string, Choice>>();
  let stateCount = 0;
  const choice = (action: Action, value: Value): Choice => ({
    ...value, action, score: utility(value.p, value.delay, controls.lambda),
  });
  const finished = new Map<string, Choice>();
  function finish(sid: number, stock: Triple): Choice {
    const key = `${sid}:${capUnits(sid, stock)}`;
    const cached = finished.get(key);
    if (cached) return cached;
    const { p15: p, b, c, mask } = endpoint(sid, stock);
    // Endpoint masks retain all ties; execute the first tied kit consistently.
    const k = KIT_INDICES.find(i => mask & (1 << i));
    let byColor: Prices = [ZERO, ZERO, ZERO];
    if (k !== undefined) {
      const left: [number, number, number] = [...stock];
      left[k] -= 10;
      const [rate, great, normal] = EDGES[sid as StateId][k];
      const g = finish(great, left).byColor;
      const n = rate === 1000 ? g : finish(normal, left).byColor;
      const cost = (i: KitIndex) => add(q(i === k ? 10 : 0),
        add(mul(q(rate, 1000), g[i]), mul(q(1000 - rate, 1000), n[i])));
      byColor = [cost(0), cost(1), cost(2)];
    }
    const result = choice('finish-now', { p, b, c, byColor, delay: ZERO });
    finished.set(key, result);
    return result;
  }
  function branches(index: number, belief: readonly Q[]) {
    if (!index) return rootBranches;
    let rows = subsequent.get(belief);
    if (!rows) subsequent.set(belief, rows = receiptBranches(epochs[index]!, belief));
    return rows;
  }
  function mix(rows: readonly { mass: Q; value: Value }[]): Value {
    const mean = (get: (v: Value) => Q) => rows.reduce((acc, { mass, value }) => add(acc, mul(mass, get(value))), ZERO);
    return { p: mean(v => v.p), b: mean(v => v.b), c: mean(v => v.c), delay: mean(v => v.delay),
      byColor: [mean(v => v.byColor[0]), mean(v => v.byColor[1]), mean(v => v.byColor[2])] };
  }
  function candidates(sid: number, stock: Triple, index: number, belief: readonly Q[], canRoll: boolean) {
    const now = finish(sid, stock);
    const moves = [now];
    if (sid === TERMINAL || index === last) return moves;
    const afterWait = mix(branches(index, belief).map(({ pieces, mass, posterior }) => ({
      mass, value: visit(sid, [stock[0] + pieces[0], stock[1] + pieces[1], stock[2] + pieces[2]], index + 1, posterior, true),
    })));
    const elapsed = sub(epochs[index]!.elapsed, index ? epochs[index - 1]!.elapsed : ZERO);
    moves.push(choice('wait', { ...afterWait, delay: add(elapsed, afterWait.delay) }));
    if (!canRoll) return moves;
    for (const k of KIT_INDICES) {
      if (stock[k] < 10) continue;
      const left: [number, number, number] = [...stock];
      left[k] -= 10;
      const [p, g, n] = EDGES[sid as StateId][k];
      const rows = [{ mass: q(p, 1000), value: visit(g, left, index, belief, false) }];
      if (p < 1000) rows.push({ mass: q(1000 - p, 1000), value: visit(n, left, index, belief, false) });
      const afterRoll = mix(rows);
      const byColor: [Q, Q, Q] = [...afterRoll.byColor];
      byColor[k] = add(byColor[k], q(10));
      moves.push(choice(k, { ...afterRoll, byColor, b: add(afterRoll.b, mul(q(10), prices[k])), c: add(afterRoll.c, q(10)) }));
    }
    return moves;
  }
  const best = (moves: Choice[]) => moves.reduce((a, b) => compareEconomic(b, a) > 0 ? b : a);
  function visit(sid: number, stock: Triple, index: number, belief: readonly Q[], canRoll: boolean): Choice {
    let bucket = memo.get(belief);
    if (!bucket) memo.set(belief, bucket = new Map());
    const key = `${sid}:${stock.join(',')}:${index}:${canRoll}`;
    const saved = bucket.get(key);
    if (saved) return saved;
    stateCount++;
    const result = best(candidates(sid, stock, index, belief, canRoll));
    bucket.set(key, result);
    return result;
  }

  const alternatives = candidates(input.sid, input.stock, 0, prior, true);
  const now = best(alternatives.filter(move => move.action !== 'wait'));
  const wait = alternatives.find(move => move.action === 'wait');
  const delta = wait ? sub(wait.score, now.score) : ZERO;
  const firstReceipt = wait ? rootBranches.map(({ pieces, mass, posterior }) => ({
    pieces, mass, posterior, next: visit(input.sid,
      [input.stock[0] + pieces[0], input.stock[1] + pieces[1], input.stock[2] + pieces[2]], 1, posterior, true).action,
  })) : [];
  const preferWait = wait !== undefined && compareEconomic(wait, now) > 0;
  const material = controls.epsilon.n === 0n ? preferWait : cmp(delta, controls.epsilon) > 0;
  return { now, wait: wait ?? null, delta, probabilityDelay: classifyAdvantage({ lower: delta, upper: delta }, controls),
    mathematical: preferWait ? 'wait' as const : 'use-now' as const,
    actionable: material ? 'wait' as const : 'no-material-wait' as const,
    alternatives, firstReceipt, stateCount };
}
