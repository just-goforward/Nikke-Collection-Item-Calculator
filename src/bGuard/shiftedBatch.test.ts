import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fromBinary64, q } from '../../shared/certifiedRational.ts';
import { CERTIFIED_SUPPLY_LAWS } from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, KIT_INDICES, TERMINAL, encode, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { boundShiftedCurrentBatch, shiftedSurvivalEnvelope } from './shiftedBatch.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;
const xp = [2, 5, 10] as const;
const noop = () => {};
const colours = KIT_INDICES;
const priors = [q(1, 7), q(2, 7), q(3, 7), q(1, 7)];
const asOf = Date.parse('2026-12-18T12:08:46.790Z');
const epochs = Array.from({ length: 14 }, (_, i) => ({
  day: i + 1, at: Date.parse('2026-12-18T20:00:00.000Z') + i * GAME_DAY_MS,
}));

// Numerical model only. No fixture claims to be a signed public feed or a service admission.
function fixture(sid: number, stock: Triple): JointSourcePlan {
  const events = epochs.flatMap(({ day }) => [
    { day, refs: [{ lawId: 'dispatch-board-v1', count: 1 }] },
    ...(day === 4 || day === 11 ? [{ day, refs: [{ lawId: 'box-ii-v1', count: 5 }] }] : []),
    ...(day === 5 || day === 12 ? [{ day, refs: [{ lawId: 'deterministic:10,10,0', count: 1 }] }] : []),
  ]);
  return {
    sid, stock, cohortCount: 4,
    dates: Array.from({ length: 15 }, (_, day) => ({
      day, minUnits: stock.map((v, k) => Math.floor(v / 10) + (k === 2 ? 0 : Number(day >= 5) + Number(day >= 12))),
    })),
    descriptor: { dependence: 'independent-days-given-cohort', cohortCount: 4, laws: CERTIFIED_SUPPLY_LAWS, events },
  } as unknown as JointSourcePlan;
}

function trackBudget() {
  let retained = 0;
  const budget = {
    check() {},
    reserve(bytes: number) { retained += bytes; assert.ok(retained <= 4 * 1024 ** 2); },
    release(bytes: number) { retained -= bytes; assert.ok(retained >= 0); },
  };
  return { budget, clean: () => assert.equal(retained, 0) };
}

function exactCheck(sid: StateId, k: KitIndex, n: number, depth: number): number {
  const { prior, last } = shiftedSurvivalEnvelope(sid, k, n, [0, 0, 0], noop);
  const upper = last.map(v => v);
  const bounds = Array.from(upper, fromBinary64);
  let checks = 0;
  function advance(s: number, j: KitIndex) {
    const [p, , normal] = EDGES[s as StateId][j];
    return { next: normal, factor: normal === TERMINAL ? 0n : BigInt(1000 - p) };
  }
  let start = sid as number, mass = 1n, scale = 1n;
  for (let t = 0; t < n; t++) {
    const r = advance(start, k);
    start = r.next;
    mass *= r.factor;
    scale *= 1000n;
  }
  function enumerate(s: number, a: number, skips: number, prob: bigint, paid: bigint, den: bigint, left: number) {
    if (s === TERMINAL) {
      assert.equal(paid, 0n);
      return;
    }
    const bound = bounds[s - sid]!;
    if ((paid - prob) * bound.d > den * bound.n) {
      assert.fail(`unsafe shift at state ${sid}, kit ${k}, batch ${n}, comparator ${s}`);
    }
    assert.ok(prior[s - sid]! >= upper[s - sid]!);
    checks++;
    if (!left) return;
    for (const j of colours) {
      const comparator = advance(s, j);
      const skip = j === k && skips > 0;
      const actual = skip ? { next: a, factor: 1000n } : advance(a, j);
      enumerate(comparator.next, actual.next, skips - Number(skip), prob * comparator.factor,
        paid * actual.factor, den * 1000n, left - 1);
    }
  }
  enumerate(sid, start, n, scale, mass, scale, depth);
  return checks;
}

test('SR10–13 survival envelope encloses exact all-miss prefix differences', () => {
  let count = 0;
  for (const sid of [450, 459, 479, 480, 495, 505, 509, 510, 530, 539, 540, 560, 568, 569] as const) {
    for (const k of colours) {
      const full = Math.ceil((30 - ((sid - 450) % 30)) / xp[k]);
      for (const n of new Set([1, full])) count += exactCheck(sid, k, n, 7);
    }
  }
  assert.ok(count > 100_000);
});

test('an impossible comparator miss can leave a prepaid path unfinished', () => {
  const env = shiftedSurvivalEnvelope(568, 2, 1, [1, 0, 1], noop);
  // Rolling blue, then yellow, guarantees success. Yellow first can leave 0.4*0.9 failure.
  const q36 = fromBinary64(env.last[12]!);
  assert.ok(q36.n * 25n >= 9n * q36.d);
});

test('only the exact current batch is counted, and an unresolved batch stays unresolved', () => {
  const { budget, clean } = trackBudget();
  const cases: [number, Triple, KitIndex, number, number][] = [
    [encode('SR', 11, 1500), [41, 39, 34], 1, 2, 2],
    [encode('SR', 11, 2500), [54, 16, 19], 0, 3, 3],
    [encode('SR', 10, 1500), [33, 25, 36], 1, 2, 0],
  ];
  for (const [sid, stock, k, n, certified] of cases) {
    const result = boundShiftedCurrentBatch(fixture(sid, stock), priors, epochs, asOf, k, n, budget);
    assert.ok(result);
    assert.equal(result.certifiedUses, certified);
    for (let i = 1; i <= n; i++) {
      const b = fromBinary64(result.upperByUses[i]!);
      assert.equal(b.n * 400n <= b.d, i <= certified);
    }
    clean();
  }
});

test('no schedule proof for missing daily dispatch, split days, insufficient stock or excessive delay', () => {
  const { budget, clean } = trackBudget();
  const plan = fixture(495, [41, 39, 34]);
  const missing = { ...plan, descriptor: { ...plan.descriptor, events: plan.descriptor.events.slice(1) } };
  assert.equal(boundShiftedCurrentBatch(missing, priors, epochs, asOf, 1, 2, budget), null);
  assert.equal(boundShiftedCurrentBatch(plan, priors, [epochs[0]!, ...epochs], asOf, 1, 2, budget), null);
  assert.equal(boundShiftedCurrentBatch(plan, priors, epochs, asOf, 1, 4, budget), null);
  const delayed = epochs.map((e, i) => ({ ...e, at: e.at + (i > 0 ? GAME_DAY_MS : 0) }));
  assert.equal(boundShiftedCurrentBatch(plan, priors, delayed, asOf, 1, 2, budget), null);
  let calls = 0;
  assert.throws(() => boundShiftedCurrentBatch(plan, priors, epochs, asOf, 1, 2, {
    ...budget, check() { if (++calls === 10) throw Error('deadline'); },
  }), /deadline/);
  clean();
});

test('deterministic blue crossing only applies to the matching one-use action', () => {
  const { budget, clean } = trackBudget();
  for (const sid of [48, 49, 98, 99, 148, 149, 298, 299, 448, 449]) {
    const plan = fixture(sid, [20, 10, 0]);
    assert.deepEqual(boundShiftedCurrentBatch(plan, priors, epochs, asOf, 0, 1, budget),
      { upperByUses: [1, 0], certifiedUses: 1 });
    assert.equal(boundShiftedCurrentBatch(plan, priors, epochs, asOf, 0, 2, budget), null);
    assert.equal(boundShiftedCurrentBatch(plan, priors, epochs, asOf, 1, 1, budget), null);
  }
  for (const sid of [47, 97, 147, 297, 447]) {
    assert.equal(boundShiftedCurrentBatch(fixture(sid, [20, 10, 0]), priors, epochs, asOf, 0, 1, budget), null);
  }
  clean();
});
