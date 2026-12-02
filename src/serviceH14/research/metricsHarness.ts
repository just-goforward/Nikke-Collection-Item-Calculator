import { add, toNumber, ZERO } from '../../../shared/certifiedRational.ts';
import { getCertifiedLawDistribution, type DispatchCohort } from '../../../shared/certifiedSupplyLaws.ts';
import { KIT_EXP, KIT_ORDER, REQUIRED_EXP, nextBoundary, type Kit } from '../../../shared/game.ts';
import { GAME_DAY_MS } from '../../../shared/gameDay.ts';
import { decode, EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../../certified/game.ts';
import type { Triple } from '../../certified/types.ts';
import type { Prices } from './endpoint.ts';
import { priceWeights } from './policy.ts';
import type { RaidClock } from './raidClock.ts';

type Clock = Pick<RaidClock, 'asOf' | 'cutoff' | 'epochs' | 'recovery' | 'prior' | 'laws' | 'gRaid'>;
type MutableTriple = [number, number, number];
const vector = (f: (k: KitIndex) => number): MutableTriple => [f(0), f(1), f(2)];
type Receipt = { readonly at: number; readonly pieces: Triple };
export type Observation = {
  at: number; cutoff: number; sid: number; stock: Triple; nMax: Triple;
  receipts: readonly Receipt[]; lastBatch: { kit: Kit; used: number; great: boolean } | null;
  nextReceiptAt: number | null;
};
export type PolicyAction = { kind: 'use'; kit: Kit | KitIndex; count: number } | { kind: 'wait' } | { kind: 'stop' };
export type ExecutablePolicy = (obs: Observation) => PolicyAction;

function generator(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function scenarios(clock: Clock, samples: number, seed: number) {
  const uniform = generator(seed);
  const lawCache = new Map<string, { pieces: Triple; cumulative: number }[]>();
  const prior = clock.prior.map((_, i) => toNumber(clock.prior.slice(0, i + 1).reduce(add, ZERO)));
  return Array.from({ length: samples }, () => {
    const u = uniform();
    const cohort = prior.findIndex(p => u < p) as DispatchCohort;
    function sample(epoch: Clock['epochs'][number]): Receipt {
      const pieces: MutableTriple = [0, 0, 0];
      for (const event of epoch.events) for (const ref of event.refs) {
        const key = `${cohort}:${ref.lawId}`;
        let rows = lawCache.get(key);
        if (!rows) {
          let cumulative = ZERO;
          rows = getCertifiedLawDistribution({ lawId: ref.lawId, count: 1 }, cohort, { laws: clock.laws })
            .map(row => ({ pieces: row.pieces, cumulative: toNumber(cumulative = add(cumulative, row.mass)) }));
          lawCache.set(key, rows);
        }
        for (let i = 0; i < ref.count; i++) {
          const draw = uniform();
          let lo = 0, hi = rows.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (draw < rows[mid]!.cumulative) hi = mid;
            else lo = mid + 1;
          }
          for (const k of KIT_INDICES) pieces[k] += rows[lo]!.pieces[k];
        }
      }
      return Object.freeze({ at: epoch.at, pieces: Object.freeze(pieces) });
    }
    return { receipts: clock.epochs.map(sample), recovery: clock.recovery.map(sample),
      rollSeed: Math.floor(uniform() * 0x1_0000_0000) };
  });
}

type Scenario = ReturnType<typeof scenarios>[number];
type Start = { sid: number; stock: Triple; referenceStock: Triple; batchLimit: number };

function execute(policy: ExecutablePolicy, clock: Clock, scenario: Scenario, start: Start) {
  let at = clock.asOf, sid = start.sid, epoch = 0;
  let reachedAt = sid === TERMINAL ? at : null;
  const stock: MutableTriple = [...start.stock], spent: MutableTriple = [0, 0, 0];
  let calls = 0, transitions = 0, batches = 0, attempts = 0;
  let lastBatch: Observation['lastBatch'] = null;
  const overflow = { 5: 0, 10: 0, 15: 0, sr15: 0 };
  const clearedOnGreat = { ...overflow };
  const uniform = generator(scenario.rollSeed);
  function receive() {
    const receipt = scenario.receipts[epoch++]!;
    for (const k of KIT_INDICES) stock[k] += receipt.pieces[k];
    at = receipt.at;
  }
  if (scenario.receipts[0]?.at === at) receive();
  while (sid !== TERMINAL) {
    const state = decode(sid), required = REQUIRED_EXP[state.grade ? 'SR' : 'R'];
    const nMax = Object.freeze(vector(k => Math.min(start.batchLimit, Math.floor(stock[k] / 10),
      Math.ceil((required - state.exp) / KIT_EXP[KIT_ORDER[k]]))));
    const nextReceiptAt = scenario.receipts[epoch]?.at ?? null;
    calls++;
    const action = policy({ at, cutoff: clock.cutoff, sid, stock: [...stock], nMax,
      nextReceiptAt, receipts: scenario.receipts.slice(0, epoch), lastBatch });
    if (action.kind === 'stop') break;
    if (action.kind === 'wait') {
      if (nextReceiptAt === null) break;
      receive();
      transitions++;
      continue;
    }
    const k = typeof action.kit === 'number' ? action.kit : KIT_ORDER.indexOf(action.kit) as KitIndex;
    if (action.kind !== 'use' || !KIT_INDICES.includes(k) || !Number.isSafeInteger(action.count) ||
        action.count < 1 || action.count > nMax[k]) throw new RangeError('illegal policy batch');
    batches++;
    for (let i = 1; i <= action.count; i++) {
      const before = decode(sid);
      const [rate, g, n] = EDGES[sid as StateId][k];
      const great = uniform() * 1000 < rate;
      sid = great ? g : n;
      stock[k] -= 10;
      spent[k] += 10;
      transitions++;
      const boundary = nextBoundary(before.level) as 5 | 10 | 15;
      // A normal crossing discards only overflow. A GS jumps directly; it
      // clears the old EXP bar and never awards the kit's normal EXP.
      const normalRemainder = before.exp + KIT_EXP[KIT_ORDER[k]] - (boundary - before.level) * required;
      const waste = great ? before.exp : Math.max(0, normalRemainder);
      const loss = great ? clearedOnGreat : overflow;
      loss[boundary] += waste;
      if (sid === TERMINAL) {
        reachedAt = at;
        loss.sr15 += waste;
      }
      lastBatch = { kit: KIT_ORDER[k], used: i, great };
      if (great && action.count > 1) attempts++;
      if (great || sid === TERMINAL) break;
    }
  }
  // Stopping play does not cancel receipts due before the common cutoff.
  while (epoch < scenario.receipts.length) receive();
  const debt = vector(k => Math.max(0, start.referenceStock[k] - stock[k]));
  const shortfall: MutableTriple = [...debt];
  let recoveryDays: number | null = debt.some(x => x > 0) ? null : 0;
  for (const receipt of scenario.recovery) {
    if (recoveryDays !== null) break;
    for (const k of KIT_INDICES) shortfall[k] = Math.max(0, shortfall[k] - receipt.pieces[k]);
    if (shortfall.every(x => x === 0)) recoveryDays = (receipt.at - clock.cutoff) / GAME_DAY_MS;
  }
  return { reachedAt, spent, remaining: stock, debt, recoveryDays, calls, transitions, batches, attempts,
    overflow, clearedOnGreat };
}

type Path = ReturnType<typeof execute>;
function summarize(paths: Path[], clock: Clock, prices: Triple, ms: number) {
  const mean = (f: (p: Path) => number) => paths.reduce((sum, p) => sum + f(p), 0) / paths.length;
  const trajectory = [...new Set([clock.asOf, ...clock.epochs.map(e => e.at)])].map(at => ({
    at, probability: mean(p => Number(p.reachedAt !== null && p.reachedAt <= at)),
  }));
  const consumption = vector(k => mean(p => p.spent[k]));
  const totalPieces = consumption.reduce((a, b) => a + b, 0);
  function tails(k: KitIndex) {
    const sorted = paths.map(p => p.remaining[k]).sort((a, b) => a - b);
    const quantile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;
    return { min: sorted[0]!, p10: quantile(0.1), p50: quantile(0.5), p90: quantile(0.9) };
  }
  const recovered = paths.flatMap(p => p.recoveryDays === null ? [] : [p.recoveryDays]);
  const recoveredMean = recovered.length ? recovered.reduce((a, b) => a + b, 0) / recovered.length : null;
  function waste(key: keyof Path['overflow']) {
    const normalOverflow = mean(p => p.overflow[key]);
    const clearedOnGreat = mean(p => p.clearedOnGreat[key]);
    return { normalOverflow, clearedOnGreat, total: normalOverflow + clearedOnGreat };
  }
  return {
    success: { deadline: trajectory.at(-1)!.probability, d0: trajectory[0]!.probability, trajectory },
    spending: { totalUses: totalPieces / 10, totalPieces }, consumption,
    inventory: { depletion: vector(k => mean(p => Number(p.remaining[k] < 10))),
      remainingMean: vector(k => mean(p => p.remaining[k])), tails: KIT_INDICES.map(tails) },
    economics: { fixedPrices: prices, burden: consumption.reduce((s, c, k) => s + c * prices[k]!, 0),
      stockDebt: vector(k => mean(p => p.debt[k])), recoveredRate: recovered.length / paths.length,
      recoveryDays: recovered.length === paths.length ? recoveredMean : null, daysAmongRecovered: recoveredMean },
    convenience: { batchConfirmations: mean(p => p.batches), gsAttemptInputs: mean(p => p.attempts) },
    execution: { policyCalls: mean(p => p.calls), stateTransitions: mean(p => p.transitions), ms },
    wastedExp: { at5: waste(5), at10: waste(10), at15: waste(15), sr15: waste('sr15') },
  };
}

/** Paired by array index: one hidden cohort, dated receipt path and roll tape per scenario. */
export function evaluatePolicies(input: {
  clock: Clock; policies: Record<string, ExecutablePolicy>; sid: number; stock: Triple;
  referenceStock?: Triple; prices?: Prices; samples: number; seed: number; batchLimit?: number;
}) {
  const { clock, stock, sid, samples, seed } = input;
  const batchLimit = input.batchLimit ?? 10, referenceStock = input.referenceStock ?? stock;
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(seed) ||
      !Number.isInteger(sid) || sid < 0 || sid > TERMINAL || !Number.isSafeInteger(batchLimit) || batchLimit < 1 ||
      [stock, referenceStock].some(s => s.length !== 3 || KIT_INDICES.some(k => !Number.isSafeInteger(s[k]) || s[k] < 0)))
    throw new RangeError('invalid evaluation input');
  const fixed = input.prices ?? priceWeights(stock, 'full-h14-supply', clock.gRaid, clock.gRaid);
  if (fixed.some(p => p.n < 0n)) throw new RangeError('negative evaluation price');
  const prices = vector(k => toNumber(fixed[k]));
  const paired = scenarios(clock, samples, seed);
  return Object.fromEntries(Object.entries(input.policies).map(([name, policy]) => {
    const t = performance.now();
    const paths = paired.map(s => execute(policy, clock, s, { stock, sid, referenceStock, batchLimit }));
    return [name, { paths, metrics: summarize(paths, clock, prices, performance.now() - t) }] as const;
  }));
}
