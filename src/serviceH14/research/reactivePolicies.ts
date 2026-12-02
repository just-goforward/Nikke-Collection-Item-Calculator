import { add, div, eq, mul, ONE, sum, toNumber, ZERO, type Q } from '../../../shared/certifiedRational.ts';
import type { ExactSupplyOutcome, Triple } from '../../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../../shared/gameDay.ts';
import { decode, EDGES, KIT_INDICES, TERMINAL, type KitIndex, type StateId } from '../../certified/game.ts';
import { stepLoss } from './logResidualSolver.ts';

export type DatedEpoch = { at: number; byCohort: readonly (readonly ExactSupplyOutcome[])[] };
export type ReactiveProblem = {
  sid: number; stock: Triple; asOf: number; deadline: number; epochs: readonly DatedEpoch[];
  prior: readonly Q[]; gain?: Triple; batchLimit?: number;
};
export type Observation = {
  sid: number; stock: Triple; received: number; posterior: readonly Q[];
  readonly weights?: readonly number[];
  readonly logWeights?: readonly number[];
};
export type Action = 'WAIT' | { kit: KitIndex; batchLen: number };
type Choose = (observation: Observation) => Action;
type Score = { successes: number; loss: number; pieces: number };
type Counts = { training: number; validation: number; inference: number; planning: number; decisions: number };
type Stream = 'training' | 'validation' | 'planning' | 'heldout' | 'parameters';
const streams = { training: 1, validation: 2, planning: 3, heldout: 4, parameters: 5 };
const triple = (f: (k: KitIndex) => number): Triple => [f(0), f(1), f(2)];
const empty = (): Score => ({ successes: 0, loss: 0, pieces: 0 });
const counts = (): Counts => ({ training: 0, validation: 0, inference: 0, planning: 0, decisions: 0 });
const order = (a: number, b: number) => a < b ? -1 : a > b ? 1 : 0;
const compare = (a: Score, b: Score) => order(a.successes, b.successes) || order(b.loss, a.loss) || order(b.pieces, a.pieces);
const natural = (x: number, min: number) => Number.isSafeInteger(x) && x >= min;

function hash(n: number) {
  n = Math.imul(n ^ n >>> 16, 0x21f0aaad);
  n = Math.imul(n ^ n >>> 15, 0x735a2d97);
  return (n ^ n >>> 15) >>> 0;
}
// A receipt's draw is addressed by epoch, never by the number of rolls or decisions.
function draws(seed: number, stream: Stream, scenario: number) {
  const key = hash(hash(seed) ^ streams[stream]);
  const id = hash(key ^ scenario);
  return (channel: number, index: number) => (hash(hash(id ^ channel) ^ index) + 0.5) / 0x100000000;
}

function categorical(cdf: readonly number[], u: number) {
  let lo = 0, hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (u < cdf[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
function logQ(r: Q): number {
  if (!r.n) return -Infinity;
  const bn = r.n.toString(2).length;
  const bd = r.d.toString(2).length;
  const shiftN = Math.max(0, bn - 53);
  const shiftD = Math.max(0, bd - 53);
  const sn = shiftN ? Number(r.n >> BigInt(shiftN)) : Number(r.n);
  const sd = shiftD ? Number(r.d >> BigInt(shiftD)) : Number(r.d);
  return Math.log(sn / sd) + (shiftN - shiftD) * Math.LN2;
}
function cumulative(masses: readonly Q[]) {
  let acc = ZERO;
  return masses.map(mass => toNumber(acc = add(acc, mass)));
}
function cumulativeNumbers(weights: readonly number[]) {
  let acc = 0;
  return weights.map(w => (acc += w));
}
function compileLaw(rows: readonly ExactSupplyOutcome[]) {
  if (!eq(sum(rows.map(r => r.mass)), ONE) || rows.some(r => r.mass.n < 0n || r.pieces.some(x => !natural(x, 0))))
    throw new RangeError('invalid receipt law');
  const likelihood = new Map<string, Q>();
  const likelihoodLog = new Map<string, number>();
  const mean = [0, 0, 0] as [number, number, number];
  const positive = rows.filter(r => r.mass.n > 0n);
  for (const { mass, pieces } of positive) {
    const key = pieces.join(',');
    const next = add(likelihood.get(key) ?? ZERO, mass);
    likelihood.set(key, next);
    likelihoodLog.set(key, logQ(next));
    const p = toNumber(mass);
    for (const k of KIT_INDICES) mean[k] += p * pieces[k];
  }
  const cdf = cumulative(positive.map(r => r.mass));
  return { mean, likelihood, likelihoodLog, sample: (u: number) => positive[categorical(cdf, u)]!.pieces };
}

export function createReactiveModel(problem: ReactiveProblem) {
  const { sid, stock, asOf, deadline, prior } = problem, batchLimit = problem.batchLimit ?? 10;
  if (!natural(sid, 0) || sid > TERMINAL || stock.some(x => !natural(x, 0)) ||
      !Number.isSafeInteger(asOf) || !Number.isSafeInteger(deadline) || deadline < asOf ||
      !natural(batchLimit, 1) || batchLimit > 1000 || prior.some(p => p.n < 0n) || !eq(sum(prior), ONE))
    throw new RangeError('invalid reactive root');
  const epochs = problem.epochs.filter(e => e.at > asOf && e.at <= deadline).map((e, i, arr) => {
    if (!Number.isSafeInteger(e.at) || (i > 0 && e.at <= arr[i - 1]!.at) || e.byCohort.length !== prior.length)
      throw new RangeError('expected chronologically grouped receipt epochs');
    return { at: e.at, laws: e.byCohort.map(compileLaw) };
  });
  const suffix: Triple[][] = [prior.map(() => [0, 0, 0] as Triple)];
  for (let i = epochs.length - 1; i >= 0; i--)
    suffix.unshift(epochs[i]!.laws.map((law, c) => triple(k => law.mean[k] + suffix[0]![c]![k])));
  const initial: Observation = {
    sid, stock, received: 0, posterior: prior, weights: prior.map(toNumber), logWeights: prior.map(logQ),
  };
  const remainingSupply = (o: Observation) => {
    const weights = o.weights ?? o.posterior.map(toNumber);
    return triple(k => weights.reduce((a, w, c) => a + w * suffix[o.received]![c]![k], 0));
  };
  const initialRemaining = remainingSupply(initial);
  const gain = problem.gain ?? initialRemaining;
  if (gain.some(g => !Number.isFinite(g) || g < 0)) throw new RangeError('invalid forecast gain');
  const remainingCover = (o: Observation) => {
    const rem = remainingSupply(o);
    return triple(k => Math.max(0, gain[k] - Math.max(0, initialRemaining[k] - rem[k])));
  };
  function receive(o: Observation, pieces: Triple): Observation {
    const key = pieces.join(',');
    const joint = epochs[o.received]!.laws.map((law, c) => mul(o.posterior[c]!, law.likelihood.get(key) ?? ZERO));
    const mass = sum(joint);
    if (!mass.n) throw new RangeError('receipt outside forecast support');
    const posterior = joint.map(p => div(p, mass));
    return {
      sid: o.sid, received: o.received + 1, stock: triple(k => o.stock[k] + pieces[k]),
      posterior, weights: posterior.map(toNumber), logWeights: posterior.map(logQ),
    };
  }
  function receiveFast(o: Observation, pieces: Triple): Observation {
    const key = pieces.join(',');
    const prevLog = o.logWeights ?? o.posterior.map(logQ);
    const laws = epochs[o.received]!.laws;
    const jointLog = new Array<number>(prevLog.length);
    let maxLog = -Infinity;
    for (let c = 0; c < prevLog.length; c++) {
      const lp = prevLog[c]!;
      const ll = laws[c]!.likelihoodLog.get(key) ?? -Infinity;
      const v = lp === -Infinity || ll === -Infinity ? -Infinity : lp + ll;
      jointLog[c] = v;
      if (v > maxLog) maxLog = v;
    }
    if (!Number.isFinite(maxLog)) throw new RangeError('receipt outside forecast support');
    const unnorm = jointLog.map(v => v === -Infinity ? 0 : Math.exp(v - maxLog));
    let norm = 0;
    for (let c = 0; c < unnorm.length; c++) norm += unnorm[c]!;
    const logNorm = maxLog + Math.log(norm);
    const weights = unnorm.map(v => v / norm);
    const logWeights = jointLog.map(v => v === -Infinity ? -Infinity : v - logNorm);
    return {
      sid: o.sid, received: o.received + 1, stock: triple(k => o.stock[k] + pieces[k]),
      posterior: o.posterior, weights, logWeights,
    };
  }
  const daysLeft = (o: Observation) => (deadline - (o.received ? epochs[o.received - 1]!.at : asOf)) / GAME_DAY_MS;
  return { initial, epochs, gain, remainingSupply, remainingCover, receive, receiveFast, daysLeft, batchLimit };
}
type Model = ReturnType<typeof createReactiveModel>;

export function legalActions(model: Model, o: Observation): Action[] {
  const actions: Action[] = ['WAIT'];
  if (o.sid === TERMINAL) return actions;
  const start = decode(o.sid);
  for (const kit of KIT_INDICES) {
    let s = o.sid;
    for (let batchLen = 1; batchLen <= model.batchLimit && batchLen * 10 <= o.stock[kit]; batchLen++) {
      actions.push({ kit, batchLen });
      const [rate, , normal] = EDGES[s as StateId][kit];
      const next = decode(normal);
      if (rate === 1000 || next.grade !== start.grade || next.level !== start.level) break;
      s = normal;
    }
  }
  return actions;
}

type Trace = (scenario: number, before: Observation, action: Action, after: Observation, rolls: number) => void;
type Simulation = {
  model: Model; initial: Observation; choose: Choose; seed: number; stream: Stream;
  scenarios: number; tick: () => void; first?: Action; trace?: Trace; fast?: boolean;
};
function simulate(run: Simulation): Score {
  const { model, initial, scenarios } = run;
  if (!natural(scenarios, 1)) throw new RangeError('empty scenario set');
  const result = empty();
  const cohortCdf = run.fast && initial.weights ? cumulativeNumbers(initial.weights) : cumulative(initial.posterior);
  const stepReceive = run.fast ? model.receiveFast : model.receive;
  for (let i = 0; i < scenarios; i++) {
    const u = draws(run.seed, run.stream, i);
    const cohort = categorical(cohortCdf, u(0, 0));
    let o = initial, roll = 0, first = run.first;
    while (o.sid !== TERMINAL) {
      const before = o, startRoll = roll, action = first ?? run.choose(o);
      first = undefined;
      if (action === 'WAIT') {
        run.tick();
        const epoch = model.epochs[o.received];
        if (epoch) o = stepReceive(o, epoch.laws[cohort]!.sample(u(1, o.received)));
        run.trace?.(i, before, action, o, 0);
        if (!epoch) break;
      } else {
        const { kit, batchLen } = action;
        const cover = model.remainingCover(o);
        for (let count = 0; count < batchLen; count++) {
          run.tick();
          const [rate, great, normal] = EDGES[o.sid as StateId][kit];
          const gs = u(2, roll++) * 1000 < rate;
          result.loss += stepLoss(o.stock[kit], cover[kit]);
          result.pieces += 10;
          o = { ...o, sid: gs ? great : normal, stock: triple(k => o.stock[k] - (k === kit ? 10 : 0)) };
          if (gs) break;
        }
        run.trace?.(i, before, action, o, roll - startRoll);
      }
    }
    result.successes += Number(o.sid === TERMINAL);
  }
  return result;
}

export type ReactivePolicy = {
  model: Model; act: Choose; transitions: Counts;
};
function executable(model: Model, transitions: Counts, choose: Choose): ReactivePolicy {
  return { model, transitions, act(o) { transitions.decisions++; return choose(o); } };
}

/** inference counts executed rolls/WAITs; planning counts SAA's counterfactual
 * transitions at inference time. Neither is an offline training or validation roll. */
export function evaluateHeldOut(policy: ReactivePolicy, scenarios: number, seed: number, trace?: Trace) {
  const result = simulate({ model: policy.model, initial: policy.model.initial, choose: policy.act,
    scenarios, seed, stream: 'heldout', tick: () => { policy.transitions.inference++; }, ...(trace && { trace }) });
  return { scenarios, successRate: result.successes / scenarios, meanLoss: result.loss / scenarios, meanPieces: result.pieces / scenarios };
}

const baseline = [0, 2, 0.1, 0, 0, 0, 0.01, 0, 0];
function parameterized(model: Model, w: readonly number[]): Choose {
  return o => {
    const { level, exp, grade } = decode(o.sid), future = model.remainingSupply(o);
    const days = model.daysLeft(o), time = days / (1 + days);
    let best: Action = 'WAIT', high = w[7]! * time + w[8]! * Math.log1p(future.reduce((a, b) => a + b, 0) / 10);
    for (const a of legalActions(model, o)) {
      if (a === 'WAIT') continue;
      const k = a.kit, rate = EDGES[o.sid as StateId][k][0] / 1000;
      const cover = o.stock[k] / (10 + o.stock[k] + future[k]);
      const score = w[0]! + w[1]! * rate + w[2]! * cover + w[3]! * rate * grade +
        w[4]! * rate * level / 15 + w[5]! * rate * exp / (grade ? 3000 : 1000) + w[6]! * a.batchLen / model.batchLimit;
      if (score > high) { high = score; best = a; }
    }
    return best;
  };
}

export type CemOptions = {
  seed: number; generations: number; population: number; eliteCount: number; trainingScenarios: number;
  validationScenarios: number; maxTransitions?: number; signal?: AbortSignal;
};
export function trainCemPolicy(problem: ReactiveProblem, opts: CemOptions) {
  const model = createReactiveModel(problem), transitions = counts();
  const { seed, generations, population, eliteCount, trainingScenarios, validationScenarios } = opts;
  const cap = opts.maxTransitions ?? Infinity;
  if (![population, eliteCount, trainingScenarios, validationScenarios].every(x => natural(x, 1)) ||
      !natural(generations, 0) || eliteCount > population || (cap !== Infinity && !natural(cap, 0)))
    throw new RangeError('invalid CEM search');
  const interrupted = Symbol('CEM budget');
  function check() {
    if (opts.signal?.aborted || transitions.training + transitions.validation >= cap) throw interrupted;
  }
  const score = (params: number[], phase: 'training' | 'validation') => simulate({
    model, initial: model.initial, choose: parameterized(model, params), seed, stream: phase,
    scenarios: phase === 'training' ? trainingScenarios : validationScenarios, fast: true,
    tick() { check(); transitions[phase]++; },
  });
  let incumbent = [...baseline], validation: Score | undefined;
  let mean = [...incumbent], sd = mean.map(() => 1), completedGenerations = 0, capped = false;
  try {
    check();
    validation = score(incumbent, 'validation');
    for (let g = 0; g < generations; g++) {
      const candidates: { params: number[]; value: Score }[] = [];
      const u = draws(seed, 'parameters', g);
      for (let i = 0; i < population; i++) {
        check();
        const params = mean.map((m, j) => m + sd[j]! * Math.sqrt(-2 * Math.log(u(i, 2 * j))) * Math.cos(2 * Math.PI * u(i, 2 * j + 1)));
        const value = score(params, 'training');
        if (candidates.every(c => compare(value, c.value) > 0)) {
          const v = score(params, 'validation');
          if (compare(v, validation) > 0) { incumbent = params; validation = v; }
        }
        candidates.push({ params, value });
      }
      const elites = candidates.sort((a, b) => compare(b.value, a.value)).slice(0, eliteCount);
      mean = mean.map((_, j) => elites.reduce((a, c) => a + c.params[j]!, 0) / eliteCount);
      sd = sd.map((old, j) => Math.sqrt((old ** 2 + elites.reduce((a, c) => a + (c.params[j]! - mean[j]!) ** 2, 0) / eliteCount) / 2));
      completedGenerations++;
    }
  } catch (e) {
    if (e !== interrupted) throw e;
    capped = true;
  }
  const parameters = Object.freeze([...incumbent]);
  return { ...executable(model, transitions, parameterized(model, parameters)), parameters, completedGenerations, capped };
}

/** One-step sampled policy improvement with observation-based greedy recourse.
 * Common conditional training worlds for all first actions; only the winning
 * first action is executed. The next observed state starts a fresh optimization. */
export function createSaaPolicy(problem: ReactiveProblem, options: { seed: number; scenarios: number }) {
  const model = createReactiveModel(problem), transitions = counts();
  if (!natural(options.scenarios, 1)) throw new RangeError('empty SAA sample');
  const recourse: Choose = o => {
    let best: Action = 'WAIT', high = -Infinity;
    const cover = model.remainingCover(o);
    for (const k of KIT_INDICES) {
      if (o.stock[k] < 10) continue;
      const score = EDGES[o.sid as StateId][k][0] / (1 + stepLoss(o.stock[k], cover[k]));
      if (score > high) { best = { kit: k, batchLen: 1 }; high = score; }
    }
    return best;
  };
  return executable(model, transitions, o => {
    const actions = legalActions(model, o);
    if (actions.length === 1) return actions[0]!;
    let best = actions[0]!, value: Score | undefined;
    for (const first of actions) {
      const v = simulate({ model, initial: o, choose: recourse, first, seed: options.seed, scenarios: options.scenarios,
        stream: 'planning', fast: true, tick() { transitions.planning++; } });
      // On exact ties, act now rather than defer the identical plan.
      if (!value || compare(v, value) > 0 || (compare(v, value) === 0 && best === 'WAIT' && first !== 'WAIT')) {
        best = first; value = v;
      }
    }
    return best;
  });
}
