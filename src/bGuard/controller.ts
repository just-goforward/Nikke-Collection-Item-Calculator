import { fromWire, type Q } from '../../shared/certifiedRational.ts';
import type { CohortTuple } from '../../shared/certifiedSupplyLaws.ts';
import { CertifiedLimit, evidenceBudgetView, reserveTargetPayload } from '../certified/budget.ts';
import { encode } from '../certified/game.ts';
import { calculatePricing } from '../certified/pricing.ts';
import { WasmKernel } from '../certified/wasmBackend.ts';
import { payloadBytes } from '../certifiedRuntime/protocol.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { createFusedEndpointSolver } from '../serviceH14/fusedEndpoint.ts';
import { loadServiceH14Module } from '../serviceH14/loader.ts';
import { openJointSource } from '../serviceH14/source.ts';
import type { EndpointSolver, JointSource } from '../serviceH14/types.ts';
import type { ServiceH14WorkBudget } from '../serviceH14/workBudget.ts';
import { bGuardClaimRequired } from './binding.ts';
import { compute1DMarginalBounds, evaluateZeroDistributionCertification } from './earlyCertification.ts';
import {
  aggregateBGuardH14Probability, assessProbabilityAccuracy, bGuardCurrentDate, classifyProbabilityOnlyH14,
  finalizeBGuardH14Probability, parseBGuardWire, tryOnlineEarlyCertification,
} from './h14Probability.ts';
import { loadBGuardModule } from './loader.ts';
import { B_GUARD_PROFILE } from './profile.ts';
import {
  B_GUARD_NUMERICAL_CONTRACT, type BGuardFuturePBound, type BGuardH14Date, type BGuardOutput, type BGuardRequest,
} from './types.ts';
import { solveBGuardWasm } from './wasmBackend.ts';

export type BGuardLoaders = {
  readBGuardWasmBytes?: () => Promise<Uint8Array>;
  readH14WasmBytes?: () => Promise<Uint8Array>;
};

const modules = new Map<string, Promise<WebAssembly.Module>>();
function compiled(hash: string, load: () => Promise<WebAssembly.Module>): Promise<WebAssembly.Module> {
  let pending = modules.get(hash);
  if (!pending) {
    pending = load().catch(error => { modules.delete(hash); throw error; });
    modules.set(hash, pending);
  }
  return pending;
}

export async function runBGuardRequest(request: BGuardRequest, admission: ServiceH14Admission, budget: ServiceH14WorkBudget,
  onCurrent?: (output: BGuardOutput) => void, loaders: BGuardLoaders = {}): Promise<BGuardOutput> {
  const started = performance.now(), { input } = request, { plan } = admission;
  const claim = bGuardClaimRequired(input, admission, budget.checkNumerical);
  const conditional = admission.conditionalUntil !== undefined;
  const unhealthy = input.snapshot.sourceStatus !== 'healthy' || input.snapshot.warnings.length > 0;
  const gate = claim ? 'current_claimable_unreceived' : admission.legacyLeaseUntil !== undefined ? 'legacy_current_only'
    : !conditional && unhealthy ? 'forecast_source_withheld' : null;
  const records: BGuardH14Date[] = [];
  const output: BGuardOutput = {
    schemaVersion: 1, numericalContract: B_GUARD_NUMERICAL_CONTRACT, profile: B_GUARD_PROFILE,
    request: { id: request.id, generation: request.generation, sessionId: request.sessionId },
    inputSha256: admission.inputSha256, forecastIdentity: admission.forecastIdentity,
    current: null, records, accuracy: assessProbabilityAccuracy(records),
    decision: classifyProbabilityOnlyH14(records, null, 'calculation_in_progress'),
    reason: 'calculation_in_progress', status: 'incomplete', elapsedMs: 0,
    diagnostics: { h7Applied: false, h14Loaded: false, bGuardLinearBytes: 0, bGuardManagedPeakBytes: 0,
      bGuardMemoEntries: 0, h14WasmLinearBytes: 0, physicalAggregateRam: 'UNKNOWN', numericalPayloadCeiling: budget.maxManagedPayloadBytes },
  };
  const refresh = (reason: string) => {
    delete output.prefixDecision;
    delete output.earlyCertification;
    if (output.current) Object.assign(output, finalizeBGuardH14Probability({ current: output.current, plan, budget },
      records, output.diagnostics, reason));
    else {
      output.reason = reason;
      output.decision = classifyProbabilityOnlyH14(records, null, reason);
    }
  };
  const diagnostics = () => {
    output.elapsedMs = performance.now() - started;
    Object.assign(output.diagnostics, { managedPayloadPeakBytes: budget.managedPayloadPeakBytes,
      managedPayloadBytes: budget.managedPayloadBytes, exactMemoEntries: budget.memoEntries, exactTransitions: budget.exactTransitions });
  };
  try {
    reserveTargetPayload(budget, payloadBytes(request) + admission.retainedBytes + 6 * 1024 * 1024);
    budget.checkNumerical();
    const { pricing: tsPricing } = calculatePricing(input, admission.priors as CohortTuple<Q>, budget);
    for (const rate of tsPricing.recurringRate) parseBGuardWire(rate, budget.checkNumerical);
    // Rust accepts one host debit, including the pricing law cache.
    const external = budget.hostPayloadBytes - budget.managedPayloadBytes;
    budget.setExternalPayload(0);
    reserveTargetPayload(budget, external);
    const module = await compiled(B_GUARD_PROFILE.bGuardWasmHash, () => loadBGuardModule(loaders.readBGuardWasmBytes, budget));
    budget.checkNumerical();
    reserveTargetPayload(budget, 65_536);
    const { current, wasmLinearBytes, heapPeakBytes, memoEntries, managedPeakBytes } = solveBGuardWasm(module, {
      model: 'B-Guard', grade: input.grade, level: input.level, exp: input.exp, stock: input.stock,
      basis: tsPricing.basisStock, rates: tsPricing.recurringRate, batchLimit: input.batchLimit ?? 10,
    }, budget);
    Object.assign(output.diagnostics, { bGuardLinearBytes: wasmLinearBytes, bGuardHeapPeakBytes: heapPeakBytes,
      bGuardMemoEntries: memoEntries, bGuardManagedPeakBytes: managedPeakBytes });
    const p0 = fromWire(current.value.successP);
    records.push(bGuardCurrentDate(current, p0, plan.dates[0]!.prefixKey));
    output.current = current;
    if (gate) {
      output.status = claim ? 'claim_required' : 'withheld';
      refresh(gate);
    } else {
      if (onCurrent) {
        refresh('calculation_in_progress');
        diagnostics();
        onCurrent(structuredClone(output));
      }
      const stop = input.computeWaiting === false ? 'waiting_not_requested'
        : !conditional && !input.snapshot.coverage.future.complete ? 'future_coverage_incomplete' : null;
      if (stop) refresh(stop);
      else {
        const sid = encode(input.grade, input.level, input.exp);
        let d0Early = evaluateZeroDistributionCertification(current, p0, sid, plan);
        let marginalBounds: BGuardFuturePBound[] | null = null;
        if (!d0Early) {
          marginalBounds = compute1DMarginalBounds(plan, admission.priors, sid, p0, evidenceBudgetView(budget));
          if (marginalBounds) d0Early = tryOnlineEarlyCertification(records, current, marginalBounds);
        }
        if (d0Early) {
          delete output.prefixDecision;
          const result = finalizeBGuardH14Probability({ current, plan, budget }, records, output.diagnostics, null, d0Early);
          Object.assign(output, result, { diagnostics: { ...output.diagnostics, ...result.diagnostics } });
          if (result.reason === null && result.accuracy.practical && result.earlyCertification !== undefined) output.status = 'complete';
        } else {
          // Dropping the first instance does not guarantee reclamation of its linear memory.
          reserveTargetPayload(budget, wasmLinearBytes);
          budget.checkNumerical();
          const h14 = await compiled(B_GUARD_PROFILE.h14WasmHash, () => loadServiceH14Module(loaders.readH14WasmBytes, budget));
          budget.checkNumerical();
          output.diagnostics['h14Loaded'] = true;
          const kernel = new WasmKernel(h14, budget);
          let endpoints: EndpointSolver | undefined, source: JointSource | undefined;
          try {
            const pricing = kernel.prepare(input, sid, admission.priors);
            if (!tsPricing.recurringRate.every((rate, k) => rate.numerator === pricing.recurringRate[k]?.numerator &&
                rate.denominator === pricing.recurringRate[k]?.denominator)) throw new Error('b_guard_rate_parity_mismatch');
            kernel.initialize(pricing.weights.map(fromWire) as [Q, Q, Q]);
            // The joint source requires the fused Engine's own Current request.
            const primary = kernel.current(sid, input).value.successP;
            if (primary.numerator !== current.value.successP.numerator || primary.denominator !== current.value.successP.denominator)
              throw new Error('b_guard_primary_p_mismatch');
            endpoints = createFusedEndpointSolver(kernel, sid, plan.maxUnits);
            source = openJointSource(kernel, plan);
            const result = aggregateBGuardH14Probability({ sid, current, p0, budget, endpoints, plan }, source, records, marginalBounds);
            Object.assign(output, result, { diagnostics: { ...output.diagnostics, ...result.diagnostics } });
            if (result.reason === null && result.accuracy.practical &&
                (records.length === 15 || result.earlyCertification !== undefined)) output.status = 'complete';
          } finally {
            try {
              output.diagnostics['h14WasmLinearBytes'] = kernel.memoryBytes;
              Object.assign(output.diagnostics, endpoints?.diagnostics());
            } finally {
              try { source?.dispose(); }
              finally {
                try { endpoints?.dispose(); }
                finally { try { kernel.finishSourceRequest(); } finally { kernel.dispose(); } }
              }
            }
          }
        }
      }
    }
    budget.beginFinalization();
  } catch (error) {
    if (!(error instanceof CertifiedLimit)) throw error;
    budget.beginFinalization();
    output.status = 'incomplete';
    refresh(error.reason);
  }
  diagnostics();
  return output;
}
