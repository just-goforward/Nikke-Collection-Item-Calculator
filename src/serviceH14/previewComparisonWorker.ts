import { fromWire, parse, toNumber, toWire, ZERO, type WireQ } from '../../shared/certifiedRational.ts';
import { KIT_ORDER } from '../../shared/game.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { encode, type KitIndex, type Units } from '../certified/game.ts';
import { assertSharedServiceH14Module, loadServiceH14Module } from './loader.ts';
import { comparisonForecast, comparisonPrices, compileComparisonModel, compileHorizonGapSupply, horizonGapSupplyKey } from './previewComparisonModel.ts';
import type {
  PreviewComparisonAction, PreviewComparisonBatchRow, PreviewComparisonContext, PreviewComparisonHorizonGapSummary, PreviewComparisonOptions,
  PreviewComparisonRecourseSummary, PreviewComparisonResult, PreviewComparisonWorkerRequest, PreviewComparisonWorkerResponse,
} from './previewComparisonTypes.ts';

type Exports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  certified_heap_limit(bytes: number): void;
  certified_input(bytes: number): number;
  certified_call(): void;
  certified_output_ptr(): number;
  certified_output_len(): number;
  certified_release(): void;
};

function openHost(module: WebAssembly.Module) {
  const instance = new WebAssembly.Instance(module, { certified: { now_ms: () => performance.now() } });
  const ex = instance.exports as Exports;
  ex.certified_heap_limit(192 * 1024 * 1024);
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  return {
    call<T>(op: string, request?: unknown): T {
      const bytes = encoder.encode(JSON.stringify({ op, request }));
      if (bytes.length > 32 * 1024 * 1024) throw new Error('supply_payload_too_large');
      const ptr = ex.certified_input(bytes.length);
      if (!ptr) throw new Error('preview_comparison_input_refused');
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
      ex.certified_call();
      const reply = JSON.parse(decoder.decode(new Uint8Array(ex.memory.buffer,
        ex.certified_output_ptr(), ex.certified_output_len()))) as { value: T } | { error: string };
      if ('error' in reply) throw new Error(reply.error);
      return reply.value;
    },
    release: () => ex.certified_release(),
  };
}

type BatchReply = {
  action: { kind: 'stop' } | { kind: 'batch'; kit: KitIndex; uses: number };
  outcome: Record<'p15' | 'c' | 'confirmations' | 'wastedExp', WireQ>;
};
type Choice = Record<'p' | 'b' | 'c', WireQ>;
type RecourseReply = Pick<Extract<PreviewComparisonRecourseSummary, { available: true }>, 'mathematical' | 'actionable' | 'stateCount'> & {
  now: Choice; wait: Choice | null; delta: WireQ; firstReceipt: unknown[];
};
type M2Reply = {
  firstKit: KitIndex | null; policyPreservingBatchLen: number; p15: WireQ; expectedLoss: number | 'Infinity';
  pieces: WireQ; depletion: [WireQ, WireQ, WireQ];
};
type AdaptiveWaitReply =
  | { applicable: false; reason: string }
  | {
      applicable: true; method: string;
      delta: { lower: number; upper: number };
      mathematical: 'wait' | 'use_now' | 'unresolved';
      practical: 'wait' | 'use_now' | 'within_tolerance' | 'unresolved';
      actionable: 'wait' | 'no_material_wait' | 'unresolved';
      roundingAllowance: number; omittedMass: number; endpointCells: number; epochsUsed: number;
    };
type ReactiveAction = 'WAIT' | { kit: KitIndex; batchLen: number };
type HorizonSummary = Extract<PreviewComparisonHorizonGapSummary, { available: true }>;
type HorizonProbability = WireQ | number;
type HorizonReply = Pick<HorizonSummary, 'modeUsed' | 'status' | 'clockContract' | 'certifiedFullTree' |
  'bestAction' | 'samples' | 'work' | 'memoRows' | 'omittedMass'> & Partial<Pick<HorizonSummary,
  'actions' | 'gap' | 'evaluationStatus' | 'reason'>> & {
    expectedOptimalReach?: HorizonProbability; meanPlugInReach?: HorizonProbability; certifiedActionMass?: HorizonProbability;
    actionDistribution?: Record<string, HorizonProbability>; endpointActionDistribution?: Record<string, HorizonProbability>;
  };
const value = (w: WireQ) => toNumber(fromWire(w));
const probability = (p: HorizonProbability) => typeof p === 'number' ? p : value(p);
const distribution = (d: Record<string, HorizonProbability>) =>
  Object.fromEntries(Object.entries(d).map(([action, p]) => [action, probability(p)]));
const use = (kit: KitIndex, count: number): PreviewComparisonAction => ({ kind: 'use', kit: KIT_ORDER[kit], count });
const reactive = (a: ReactiveAction): PreviewComparisonAction => a === 'WAIT' ? { kind: 'wait' } : use(a.kit, a.batchLen);
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);
function isolate<T>(run: () => T) {
  try { return run(); } catch (error) { return { available: false, reason: reason(error) } as const; }
}

type PolicyResults = Pick<Required<PreviewComparisonResult>,
  'batch' | 'recourse' | 'horizonGap' | 'm2' | 'adaptiveWait' | 'saa' | 'saaRb' | 'cem' | 'cemFixed'>;
type PolicyCache = { [P in keyof PolicyResults]?: { options: string; result: PolicyResults[P] } };

export function createPreviewComparisonWorkerHandler(post: (message: PreviewComparisonWorkerResponse) => void) {
  let host: ReturnType<typeof openHost> | undefined;
  let model: ReturnType<typeof compileComparisonModel> | undefined;
  let recourseReady = false, v4Ready = false;
  let horizonKey: string | undefined;
  let queue = Promise.resolve();
  let stateKey: string | undefined;
  let policies: PolicyCache = {};

  function cached<P extends keyof PolicyResults>(policy: P, options: string, compute: () => PolicyResults[P]): PolicyResults[P] {
    const entry = policies[policy];
    if (entry?.options === options) return entry.result;
    const result = compute();
    policies[policy] = { options, result } as PolicyCache[P];
    return result;
  }

  async function compare(context: PreviewComparisonContext, options: PreviewComparisonOptions, wasmModule?: WebAssembly.Module): Promise<PreviewComparisonResult> {
    const began = performance.now();
    if (!host) {
      if (wasmModule !== undefined) assertSharedServiceH14Module(wasmModule);
      host = openHost(wasmModule ?? await loadServiceH14Module());
    }
    const wasm = host;
    const forecast = comparisonForecast(context);
    if (model?.key !== forecast.key) {
      if (model) wasm.call('researchRecourseClear');
      recourseReady = v4Ready = false;
      model = compileComparisonModel(context, forecast);
    }
    const { key, raid, asOf, gain, prior, epochs, wireEpoch } = model;
    const numericGain = [toNumber(gain[0]), toNumber(gain[1]), toNumber(gain[2])] as const;
    const { grade, level, exp } = context.start;
    const sid = encode(grade, level, exp);
    const stock: Units = [context.stock.blue, context.stock.purple, context.stock.yellow];
    const nextState = JSON.stringify([key, sid, stock]);
    if (nextState !== stateKey) {
      stateKey = nextState;
      policies = {};
    }
    const prices = comparisonPrices(stock, gain);
    const { stopPolicy, recourseEpsilon } = options;
    const batchRow = (cap: PreviewComparisonBatchRow['cap']): PreviewComparisonBatchRow => {
      const { action, outcome } = wasm.call<BatchReply>('researchBatch', {
        sid, stock, prices, objective: { kind: 'sr15' }, stopPolicy, cap,
      });
      return { cap, action: action.kind === 'stop' ? { kind: 'stop' } : use(action.kit, action.uses),
        p15: value(outcome.p15), expectedPieces: value(outcome.c),
        confirmations: value(outcome.confirmations), wastedExp: value(outcome.wastedExp) };
    };
    const batch = cached('batch', stopPolicy, () => {
      const start = performance.now();
      const cap10 = batchRow(10);
      const nMax = stock.every(pieces => Math.floor(pieces / 10) <= 10) ?
        { ...cap10, cap: 'n_max' as const } : batchRow('n_max');
      return { scope: 'current-stock-exact', cap10, nMax, elapsedMs: performance.now() - start };
    });
    const cache = { recourseHit: recourseReady, v4SupplyHit: v4Ready };
    const common = { contextKey: key, forecastRevision: (context.jointSnapshot ?? context.baseSnapshot).revision,
      mode: context.mode, asOf: context.asOf, stopPolicy, recourseEpsilon, batch, cache };
    if (context.mode === 'legacy-d0') {
      const unavailable = { available: false, reason: 'legacy_d0_only' } as const;
      return { ...common, raidClock: null, recourse: unavailable, adaptiveWait: unavailable,
        m2: unavailable, saa: unavailable, saaRb: unavailable, cem: unavailable, cemFixed: unavailable,
        ...(options.horizonGap?.enabled && { horizonGap: unavailable }), totalElapsedMs: performance.now() - began };
    }
    const first = epochs[0];
    const recourseResult = cached('recourse', recourseEpsilon, () => isolate(() => {
      const start = performance.now();
      if (!first) throw new Error(raid ? 'no_pre_cutoff_receipt' : 'no_covered_raid_cutoff');
      if (!recourseReady) {
        wasm.call('researchRecourseConfigure', { prior, epochs: [{ elapsed: first.elapsed, byCohort: wireEpoch(first).byCohort }] });
        recourseReady = true;
      }
      const r = wasm.call<RecourseReply>('researchRecourse', { sid, stock, useCachedEpochs: true,
        prices, controls: { lambda: toWire(ZERO), epsilon: toWire(parse(recourseEpsilon)) }, maxStates: 200_000 });
      return { available: true, scope: 'first-epoch-exact', certifiedFullTree: false,
        nextReceiptAt: new Date(first.at).toISOString(), firstReceiptCount: r.firstReceipt.length,
        mathematical: r.mathematical, actionable: r.actionable, nowP: value(r.now.p), waitP: r.wait && value(r.wait.p),
        nowB: value(r.now.b), waitB: r.wait && value(r.wait.b), nowC: value(r.now.c), waitC: r.wait && value(r.wait.c),
        economicOnlyWait: r.mathematical === 'wait' && fromWire(r.delta).n === 0n,
        stateCount: r.stateCount, cacheHit: cache.recourseHit, elapsedMs: performance.now() - start } as const;
    }));
    const recourse = recourseResult.available ? { ...recourseResult, cacheHit: cache.recourseHit } : recourseResult;
    const v4 = <T>(request: unknown) => wasm.call<T>('researchV4', request);
    const horizon = options.horizonGap;
    let horizonGap: PreviewComparisonResult['horizonGap'];
    if (horizon?.enabled) {
      const cutoff = asOf + (horizon.horizonDays ?? 14) * GAME_DAY_MS;
      const supplyKey = horizonGapSupplyKey(context, cutoff);
      const { mode = 'auto', sampleBudget = 512, seed, evaluateIfOpened } = horizon;
      const { heldBoxes } = options;
      const controls = JSON.stringify([supplyKey, mode, sampleBudget, seed, evaluateIfOpened, heldBoxes?.regular, heldBoxes?.boxII]);
      horizonGap = cached('horizonGap', controls, () => isolate((): HorizonSummary => {
        const start = performance.now();
        if (horizonKey !== supplyKey) {
          if (horizonKey !== undefined) v4({ op: 'clearHorizonSupply' });
          horizonKey = undefined;
          const compiled = compileHorizonGapSupply(context, cutoff);
          v4({ op: 'configureHorizonSupply', supply: compiled.supply });
          horizonKey = compiled.key;
        }
        const r = v4<HorizonReply>({ op: 'horizonGapSolve', sid, stock, asOf, cutoff, useCachedSupply: true,
          clockContract: 'fixedFailureClockV1', mode, sampleBudget, heldBoxes, seed, evaluateIfOpened });
        return { available: true, certifiedFullTree: r.certifiedFullTree, clockContract: r.clockContract,
          modeUsed: r.modeUsed, status: r.status, bestAction: r.bestAction, actions: r.actions ?? {}, gap: r.gap ?? null,
          samples: r.samples, work: r.work, memoRows: r.memoRows, omittedMass: r.omittedMass, elapsedMs: performance.now() - start,
          ...(r.expectedOptimalReach !== undefined && { expectedOptimalReach: probability(r.expectedOptimalReach) }),
          ...(r.meanPlugInReach !== undefined && { meanPlugInReach: probability(r.meanPlugInReach) }),
          ...(r.certifiedActionMass !== undefined && { certifiedActionMass: probability(r.certifiedActionMass) }),
          ...(r.actionDistribution && { actionDistribution: distribution(r.actionDistribution) }),
          ...(r.endpointActionDistribution && { endpointActionDistribution: distribution(r.endpointActionDistribution) }),
          ...(r.evaluationStatus && { evaluationStatus: r.evaluationStatus }), ...(r.reason && { reason: r.reason }) };
      }));
    }
    const m2 = cached('m2', stopPolicy, () => isolate(() => {
      const start = performance.now();
      const r = v4<M2Reply>({ op: 'm2Solve', sid, stock, gain: numericGain, stopPolicy, firstActionOnly: false });
      return { available: true, scope: 'single-stage-log-residual', certifiedFullTree: false,
        action: r.firstKit === null ? { kind: 'stop' as const } : use(r.firstKit, r.policyPreservingBatchLen),
        p15: value(r.p15), expectedLoss: r.expectedLoss === 'Infinity' ? null : r.expectedLoss,
        expectedPieces: value(r.pieces), yellowDepletion: value(r.depletion[2]), elapsedMs: performance.now() - start } as const;
    }));
    const problem = isolate(() => {
      if (!raid) throw new Error('no_covered_raid_cutoff');
      if (!v4Ready) {
        v4({ op: 'configureSupply', prior, epochs: epochs.map(wireEpoch) });
        v4Ready = true;
      }
      return { available: true, sid, stock, asOf, deadline: raid.cutoff, gain: numericGain, useCachedSupply: true, batchLimit: 15 } as const;
    });
    const adaptiveWait = !problem.available ? problem : cached('adaptiveWait', '', () => isolate(() => {
      const start = performance.now();
      const r = v4<AdaptiveWaitReply>({ op: 'adaptiveWaitBound', problem });
      if (!r.applicable) return { available: false, reason: r.reason } as const;
      return { available: true, scope: 'multi-epoch-outer-bound', certifiedFullTree: false,
        method: r.method, deltaLower: r.delta.lower, deltaUpper: r.delta.upper,
        mathematical: r.mathematical, practical: r.practical, actionable: r.actionable,
        roundingAllowance: r.roundingAllowance, omittedMass: r.omittedMass,
        endpointCells: r.endpointCells, epochsUsed: r.epochsUsed,
        elapsedMs: performance.now() - start } as const;
    }));
    const saa = !problem.available ? problem : cached('saa', '', () => isolate(() => {
      const start = performance.now();
      const r = v4<{ action: ReactiveAction; planningTransitions: number }>({ op: 'saaAct', problem,
        options: { scenarios: 16, seed: 20261203 } });
      return { available: true, scope: 'sampled-saa', certifiedFullTree: false,
        action: reactive(r.action), transitions: r.planningTransitions, elapsedMs: performance.now() - start } as const;
    }));
    const saaRb = !problem.available ? problem : cached('saaRb', '', () => isolate(() => {
      const start = performance.now();
      const r = v4<{ action: ReactiveAction; endpointCells: number; prefixEvaluations: number; selectedFollowUpEpoch: number }>({
        op: 'saaAct', problem, options: { mode: 'rbEndpointV1', scenarios: 16, seed: 20261203 } });
      return { available: true, scope: 'sampled-saa', certifiedFullTree: false,
        action: reactive(r.action), transitions: r.prefixEvaluations,
        endpointCells: r.endpointCells, selectedFollowUpEpoch: r.selectedFollowUpEpoch,
        elapsedMs: performance.now() - start } as const;
    }));
    const cem = !problem.available ? problem : cached('cem', '', () => isolate(() => {
      const start = performance.now();
      const r = v4<{ action: ReactiveAction; capped: boolean; completedGenerations: number;
        transitions: { training: number; validation: number } }>({ op: 'cemTrain', problem,
        options: { seed: 20261202, generations: 2, population: 6, eliteCount: 2,
          trainingScenarios: 8, validationScenarios: 8, maxTransitions: 12_000 } });
      return { available: true, scope: 'parameterized-cem', certifiedFullTree: false,
        action: reactive(r.action), transitions: r.transitions.training + r.transitions.validation,
        capped: r.capped, completedGenerations: r.completedGenerations,
        elapsedMs: performance.now() - start } as const;
    }));
    const cemFixed = !problem.available ? problem : cached('cemFixed', '', () => isolate(() => {
      const start = performance.now();
      const r = v4<{ action: ReactiveAction; capped: boolean; completedGenerations: number; endpointCells: number;
        transitions: { training: number; validation: number } }>({ op: 'cemTrain', problem,
        options: { mode: 'fixedInteriorJ1', seed: 20261202, generations: 2, population: 6, eliteCount: 2,
          trainingScenarios: 8, validationScenarios: 8, maxTransitions: 12_000 } });
      return { available: true, scope: 'parameterized-cem', certifiedFullTree: false,
        action: reactive(r.action), transitions: r.transitions.training + r.transitions.validation,
        capped: r.capped, completedGenerations: r.completedGenerations, endpointCells: r.endpointCells,
        elapsedMs: performance.now() - start } as const;
    }));
    return { ...common, raidClock: raid ? { round: raid.round, cutoffAt: new Date(raid.cutoff).toISOString(),
        cutoffStatus: raid.status, scopedConditional: context.mode === 'conditional-joint',
        preCutoffEpochs: epochs.length, gRaid: numericGain } : null,
      recourse, adaptiveWait, m2, saa, saaRb, cem, cemFixed, ...(horizonGap && { horizonGap }), totalElapsedMs: performance.now() - began };
  }

  async function handle(request: PreviewComparisonWorkerRequest) {
    const { id } = request;
    try {
      if (request.type === 'previewComparisonClear') {
        if (horizonKey !== undefined) host?.call('researchV4', { op: 'clearHorizonSupply' });
        horizonKey = undefined;
        host?.release();
        host = model = undefined;
        recourseReady = v4Ready = false;
        stateKey = undefined;
        policies = {};
        post({ type: 'previewComparisonCleared', id });
      } else {
        post({ type: 'previewComparisonResult', id, result: await compare(request.context, request.options, request.wasmModule) });
      }
    } catch (error) { post({ type: 'previewComparisonError', id, message: reason(error) }); }
  }
  return { handle: (request: PreviewComparisonWorkerRequest) => queue = queue.then(() => handle(request)) };
}
