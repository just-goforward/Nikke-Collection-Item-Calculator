import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { ONE, q, ZERO } from '../../../shared/certifiedRational.ts';
import { expectedCertifiedRefs } from '../../../shared/certifiedSupply.ts';
import { GAME_DAY_MS } from '../../../shared/gameDay.ts';
import { encode } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import { createEndpointSolver, SR15, type Prices } from './endpoint.ts';
import { evaluatePolicies, type ExecutablePolicy } from './metricsHarness.ts';
import { loadRaidClock, type DatedEpoch, type RaidClock } from './raidClock.ts';
import { solveRecourse } from './recourse.ts';

const prices: Prices = [q(1, 100), q(1, 50), q(1, 10)];
it('prefers waiting for a cheaper certain finish without claiming a probability gain', () => {
  const options = {
    sid: encode('SR', 14, 2900), stock: [0, 0, 10] as Triple, prior: [ONE], prices,
    epochs: [{ elapsed: ONE, byCohort: [[{ mass: ONE, pieces: [10, 0, 0] as Triple }]] }],
    endpoint: createEndpointSolver(prices, SR15).solve,
  };
  const result = solveRecourse({ ...options, controls: { lambda: ZERO, epsilon: ZERO } });
  expect(result).toMatchObject({ mathematical: 'wait', actionable: 'wait', delta: ZERO,
    probabilityDelay: { mathematical: 'use-now', actionable: 'no-material-wait' },
    wait: { p: ONE, b: q(1, 10), byColor: [q(10), ZERO, ZERO] },
    now: { p: ONE, b: ONE, byColor: [ZERO, ZERO, q(10)] } });
  expect(solveRecourse({ ...options, controls: { lambda: q(1, 100), epsilon: ZERO } }).mathematical).toBe('use-now');
});

it('charges a NOW roll on every branch and its followup only on non-great branches', () => {
  const r = solveRecourse({ sid: encode('SR', 14, 0), stock: [10, 0, 0], prior: [ONE], prices,
    epochs: [{ elapsed: ONE, byCohort: [[{ mass: ONE, pieces: [0, 0, 10] }]] }],
    controls: { lambda: q(1, 10), epsilon: ZERO }, endpoint: createEndpointSolver(prices, SR15).solve });
  expect(r.now).toMatchObject({ action: 0, byColor: [q(10), ZERO, q(9)], c: q(19) });
});

const captureUrl = new URL('../../../.artifacts/research-fixtures/live-preview-forecast.json', import.meta.url);
const hasCapture = existsSync(captureUrl);

describe.skipIf(!hasCapture)('axis1 raid clock & policy evaluation (requires local .artifacts/research-fixtures/live-preview-forecast.json)', () => {
let pre: RaidClock;
beforeAll(async () => { pre = await loadRaidClock('2026-12-01T23:51:06Z'); });

const expected = (clock: RaidClock, dispatch: number, weekly: number, boxes: number, boxII: number) =>
  expectedCertifiedRefs([
    { lawId: 'dispatch-board-v1', count: dispatch }, { lawId: 'deterministic:10,10,0', count: weekly },
    { lawId: 'regular-box-v1', count: boxes }, { lawId: 'box-ii-v1', count: boxII },
  ], clock.prior, { laws: clock.laws });

it('uses real opening time and puts both Day-3 payments on the recovery side', () => {
  expect(pre.round).toBe(44);
  expect(pre.cutoff).toBe(Date.parse('2026-12-11T20:00:00Z'));
  expect(pre.epochs[0]?.at).toBe(Date.parse('2026-12-02T20:00:00Z'));
  expect(pre.epochs.find(epoch => epoch.events.some(e => e.kind === 'solo'))?.at)
    .toBe(Date.parse('2026-12-10T03:00:00Z'));
  expect(pre.gRaid).toEqual(expected(pre, 9, 1, 16, 13));
  expect(pre.recovery[0]?.at).toBe(pre.cutoff);
  expect(pre.recovery[0]?.events.map(e => e.kind)).toEqual(['dispatch', 'solo']);
});

it('counts an entire half-open raid cycle even inside a segmented round', async () => {
  const cycle = await loadRaidClock('2026-12-11T20:00:00Z');
  expect(cycle.epochs[0]?.at).toBe(cycle.asOf);
  expect(cycle.round).toBe(45);
  expect(cycle.cutoff).toBe(Date.parse('2027-01-08T20:00:00Z'));
  expect(cycle.gRaid).toEqual(expected(cycle, 28, 4, 16, 88));
  expect(cycle.provenance.deadlineStatus).toBe('estimated');
});

const play: ExecutablePolicy = ({ nMax }) => nMax[0] ? { kind: 'use', kit: 'blue', count: nMax[0] } : { kind: 'wait' };
it('pairs observed receipts and rolls across policies without letting a STOP lose future income', () => {
  const { a, b, stop } = evaluatePolicies({ clock: pre, policies: { a: play, b: play, stop: () => ({ kind: 'stop' }) },
    samples: 5, seed: 83, stock: [0, 0, 0], sid: encode('SR', 14, 2900) });
  expect(a!.paths).toEqual(b!.paths);
  for (const [i, path] of a!.paths.entries())
    expect(path.remaining.map((v, k) => v + path.spent[k]!)).toEqual(stop!.paths[i]!.remaining);
  expect(a!.metrics.success.d0).toBe(0);
  expect(a!.metrics.success.deadline).toBe(1); // weekly fixed blue alone buys a certain finish
});

function epoch(day: number, pieces: Triple): DatedEpoch {
  const at = pre.asOf + day * GAME_DAY_MS;
  return { at, elapsed: q(day), expected: [q(pieces[0]), q(pieces[1]), q(pieces[2])], events: [{
    at: new Date(at).toISOString(), gameDate: '', kind: 'grant', id: `day-${day}`, ruleId: 'test',
    status: 'confirmed', refs: [{ lawId: `deterministic:${pieces}`, count: 1 }],
  }] };
}
const fixture = () => ({ ...pre, cutoff: pre.asOf + 2 * GAME_DAY_MS, epochs: [epoch(1, [0, 0, 30])],
  recovery: [epoch(2, [10, 0, 0]), epoch(4, [0, 15, 0])] });

it('settles the eight metric families at the deadline and waits for the last indebted color', () => {
  const policy: ExecutablePolicy = obs => obs.nMax[2] ? { kind: 'use', kit: 2, count: 3 } : { kind: 'wait' };
  const run = (referenceStock: Triple) => evaluatePolicies({ clock: fixture(), stock: [0, 0, 0], referenceStock,
    policies: { policy }, sid: encode('SR', 14, 0), samples: 2, seed: 7, prices })['policy']!;
  const { metrics } = run([10, 15, 20]);
  expect(metrics).toMatchObject({
    success: { d0: 0, deadline: 1, trajectory: [{ probability: 0 }, { probability: 1 }] },
    spending: { totalPieces: 10, totalUses: 1 }, consumption: [0, 0, 10],
    inventory: { remainingMean: [0, 0, 20], depletion: [1, 1, 0],
      tails: [{ min: 0, p10: 0, p50: 0, p90: 0 }, { min: 0 }, { min: 20, p10: 20, p50: 20, p90: 20 }] },
    economics: { burden: 1, stockDebt: [10, 15, 0], recoveredRate: 1, recoveryDays: 2 },
    convenience: { batchConfirmations: 1, gsAttemptInputs: 1 },
    execution: { policyCalls: 2, stateTransitions: 2, ms: expect.any(Number) },
    wastedExp: { sr15: { total: 0 } },
  });
  const censored = run([10, 16, 20]);
  expect(censored.metrics.economics).toMatchObject({ recoveredRate: 0, recoveryDays: null, daysAmongRecovered: null });
  expect(censored.paths.map(p => p.recoveryDays)).toEqual([null, null]);
});

it.each([
  [[0, 0, 0], 1], [[10, 0, 0], 0], [[20, 0, 0], 1.5], [[20, 0, 0], 2],
] as const)('rejects unavailable, fractional or over-level batches (%j, %s)', (stock, count) => {
  expect(() => evaluatePolicies({ clock: fixture(), policies: { bad: () => ({ kind: 'use', kit: 0, count }) },
    sid: encode('SR', 14, 2900), stock, seed: 1, samples: 1 })).toThrow(RangeError);
});

it.each([['R', 4, 900, 'at5'], ['R', 9, 900, 'at10'], ['R', 14, 900, 'at15'],
  ['SR', 14, 2900, 'sr15']] as const)('discards overflow, not a whole kit, at %s%s', (grade, level, exp, bucket) => {
  const run = evaluatePolicies({ clock: { ...fixture(), epochs: [], recovery: [] }, stock: [10, 0, 0],
    policies: { play }, sid: encode(grade, level, exp), samples: 48, seed: 21 })['play']!;
  const loss = run.metrics.wastedExp[bucket];
  expect(loss.normalOverflow).toBeGreaterThan(0);
  expect(loss.clearedOnGreat).toBeGreaterThan(0);
  expect(loss.normalOverflow / 100 + loss.clearedOnGreat / exp).toBeCloseTo(1);
  if (grade === 'R') expect(run.metrics.wastedExp.sr15.total).toBe(0);
});
});
