import { fromWire, type Q } from '../../shared/certifiedRational.ts';
import type { CohortTuple } from '../../shared/certifiedSupplyLaws.ts';
import { CertifiedLimit, evidenceBudgetView, reserveTargetPayload } from '../certified/budget.ts';
import { encode } from '../certified/game.ts';
import { calculatePricing } from '../certified/pricing.ts';
import { payloadBytes } from '../certifiedRuntime/protocol.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { CurrentBatchContractError } from '../serviceH14/fusedEndpoint.ts';
import type { AdaptiveDecision } from '../serviceH14/types.ts';
import type { ServiceH14WorkBudget } from '../serviceH14/workBudget.ts';
import { bGuardAdaptiveDecision, bGuardAdaptivePrefixDecision, isCertifiedEarlyAdaptive, type BGuardShiftMemo } from './adaptiveDecision.ts';
import { bGuardClaimRequired } from './binding.ts';
import { compute1DMarginalBounds, evaluateZeroDistributionCertification } from './earlyCertification.ts';
import {
  aggregateBGuardH14Probability, assessProbabilityAccuracy, bGuardCurrentDate, classifyProbabilityOnlyH14,
  finalizeBGuardH14Probability, isCertifiedEarlyDecision, parseBGuardWire, type BGuardAdaptiveContext,
} from './h14Probability.ts';
import { loadBGuardModule } from './loader.ts';
import { B_GUARD_PROFILE } from './profile.ts';
import type { RescueLowerWitness } from './rescueWitness.ts';
import {
  B_GUARD_NUMERICAL_CONTRACT, type BGuardEarlyCertification, type BGuardFuturePBound, type BGuardH14Date,
  type BGuardOutput, type BGuardRequest,
} from './types.ts';
import { createBGuardRequestSession } from './wasmBackend.ts';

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
    delete output.adaptive;
    delete output.diagnostics['portableToll'];
    delete output.prefixDecision;
    delete output.earlyCertification;
    if (output.current) {
      const finalized = finalizeBGuardH14Probability({ current: output.current, plan, budget },
        records, output.diagnostics, reason);
      if (finalized.prefixDecision) {
        const prefixAdaptive = bGuardAdaptivePrefixDecision(input, admission, records, output.current, finalized.reason,
          evidenceBudgetView(budget));
        if (prefixAdaptive) finalized.prefixDecision.adaptive = prefixAdaptive.verdict;
      }
      Object.assign(output, finalized);
    } else {
      output.reason = reason;
      output.decision = classifyProbabilityOnlyH14(records, null, reason);
    }
  };
  const diagnostics = () => {
    output.elapsedMs = performance.now() - started;
    Object.assign(output.diagnostics, { managedPayloadPeakBytes: budget.managedPayloadPeakBytes,
      managedPayloadBytes: budget.managedPayloadBytes, exactMemoEntries: budget.memoEntries, exactTransitions: budget.exactTransitions });
  };
  let session: ReturnType<typeof createBGuardRequestSession> | undefined;
  try {
    reserveTargetPayload(budget, payloadBytes(request) + admission.retainedBytes + 6 * 1024 * 1024);
    budget.checkNumerical();
    const { pricing: tsPricing } = calculatePricing(input, admission.priors as CohortTuple<Q>, budget);
    for (const rate of tsPricing.recurringRate) parseBGuardWire(rate, budget.checkNumerical);
    const module = await compiled(B_GUARD_PROFILE.bGuardWasmHash, () => loadBGuardModule(loaders.readBGuardWasmBytes, budget));
    budget.checkNumerical();
    reserveTargetPayload(budget, 65_536);
    session = createBGuardRequestSession(module, budget);
    const { current, wasmLinearBytes, heapPeakBytes, memoEntries, managedPeakBytes } = session.solveCurrent({
      model: 'B-Guard', grade: input.grade, level: input.level, exp: input.exp, stock: input.stock,
      basis: tsPricing.basisStock, rates: tsPricing.recurringRate, batchLimit: input.batchLimit ?? 10,
    });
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
        const portable = request.portableTollReady === true && !!admission.portableToll;
        const exchangeCache = new Map<number, number>();
        const shiftMemo: BGuardShiftMemo = {};
        const rescueCache = new Map<string, RescueLowerWitness | null>();
        const adaptiveCtx: BGuardAdaptiveContext = {
          input, admission, budget: evidenceBudgetView(budget), usePortable: portable, exchangeCache, rescueCache,
        };
        let d0Early: BGuardEarlyCertification | null = evaluateZeroDistributionCertification(current, p0, sid, plan);
        let d0Adaptive: AdaptiveDecision | undefined;
        let marginalBounds: BGuardFuturePBound[] | null = null;
        if (d0Early) {
          d0Adaptive = bGuardAdaptiveDecision(input, admission, records, current, adaptiveCtx.budget, {
            early: d0Early, usePortable: portable, exchangeCache, rescueCache,
          });
          if (d0Early.kind === 'p0_ceiling' && d0Adaptive !== undefined && !isCertifiedEarlyAdaptive(d0Adaptive, current)) {
            d0Early = null;
            d0Adaptive = undefined;
          }
        }
        if (!d0Early) {
          const d0Bound: BGuardEarlyCertification = { kind: 'adaptive_d0_bound', certifiedThrough: 0 };
          const boundAdaptive = bGuardAdaptiveDecision(input, admission, records, current, adaptiveCtx.budget, {
            early: d0Bound, probe: true, usePortable: portable, exchangeCache, rescueCache, shiftMemo,
          });
          const boundCertified = isCertifiedEarlyAdaptive(boundAdaptive, current);
          const boundBatchFull = boundCertified && (
            boundAdaptive!.actionable === 'wait' ||
            current.status === 'preserve' ||
            boundAdaptive!.practicalBatchUses >= current.uses
          );
          if (boundBatchFull) {
            d0Early = d0Bound;
            d0Adaptive = boundAdaptive;
          } else {
            marginalBounds = compute1DMarginalBounds(plan, admission.priors, sid, p0, adaptiveCtx.budget);
            if (marginalBounds) {
              const envelope: BGuardEarlyCertification = {
                kind: 'marginal_1d_envelope', certifiedThrough: 0, futurePBounds: marginalBounds,
              };
              const envAdaptive = bGuardAdaptiveDecision(input, admission, records, current, adaptiveCtx.budget, {
                early: envelope, probe: true, usePortable: portable, exchangeCache, rescueCache,
              });
              if (envAdaptive !== undefined) {
                if (isCertifiedEarlyAdaptive(envAdaptive, current)) {
                  d0Early = envelope;
                  d0Adaptive = envAdaptive;
                }
              } else if (isCertifiedEarlyDecision(classifyProbabilityOnlyH14(records, current, null, envelope))) {
                d0Early = envelope;
              }
            }
            if (!d0Early && boundCertified) {
              d0Early = d0Bound;
              d0Adaptive = boundAdaptive;
            }
          }
        }
        if (d0Early) {
          delete output.prefixDecision;
          const result = finalizeBGuardH14Probability({ current, plan, budget }, records, output.diagnostics, null, d0Early);
          Object.assign(output, result, { diagnostics: { ...output.diagnostics, ...result.diagnostics } });
          if (result.reason === null && result.accuracy.practical && result.earlyCertification !== undefined) {
            output.status = 'complete';
            if (d0Adaptive) {
              output.adaptive = d0Adaptive;
              if (portable) output.diagnostics['portableToll'] = true;
            }
          }
        } else {
          budget.checkNumerical();
          output.diagnostics['h14Loaded'] = true;
          const { endpoints, source } = session.openH14(input, sid, admission.priors, plan, tsPricing.recurringRate);
          try {
            const result = aggregateBGuardH14Probability(
              { sid, current, p0, budget, endpoints, plan }, source, records, marginalBounds, adaptiveCtx,
            );
            Object.assign(output, result, { diagnostics: { ...output.diagnostics, ...result.diagnostics } });
            if (result.reason === null && result.accuracy.practical &&
                (records.length === 15 || result.earlyCertification !== undefined)) {
              output.status = 'complete';
              const finalAdaptive = bGuardAdaptiveDecision(input, admission, records, current, evidenceBudgetView(budget), {
                early: result.earlyCertification, usePortable: portable, exchangeCache, rescueCache, shiftMemo,
              });
              if (finalAdaptive) {
                output.adaptive = finalAdaptive;
                if (portable) output.diagnostics['portableToll'] = true;
              }
            } else if (output.prefixDecision) {
              const prefixAdaptive = bGuardAdaptivePrefixDecision(input, admission, records, current, output.reason,
                evidenceBudgetView(budget), exchangeCache, rescueCache);
              if (prefixAdaptive) output.prefixDecision.adaptive = prefixAdaptive.verdict;
            }
          } finally {
            Object.assign(output.diagnostics, endpoints.diagnostics());
            source.dispose();
            endpoints.dispose();
          }
        }
      }
    }
    budget.beginFinalization();
  } catch (error) {
    if (error instanceof CurrentBatchContractError) throw error;
    if (!(error instanceof CertifiedLimit)) throw error;
    budget.beginFinalization();
    output.status = 'incomplete';
    refresh(error.reason);
  } finally {
    if (session && output.diagnostics['h14Loaded']) output.diagnostics['h14WasmLinearBytes'] = session.memoryBytes;
    session?.dispose();
  }
  diagnostics();
  return output;
}
