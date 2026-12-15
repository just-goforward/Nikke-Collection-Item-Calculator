import { assertCertifiedForecastIdentity, sameCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import { CertifiedLimit, reserveTargetPayload } from '../certified/budget.ts';
import {
  CERTIFIED_RESPONSE_METADATA_CEILING, CERTIFIED_RESPONSE_PAYLOAD_CEILING, CERTIFIED_RUNTIME_PAYLOAD_CEILING,
  CERTIFIED_WORKER_RESPONSE_RESERVE_MS, payloadBytes,
} from '../certifiedRuntime/protocol.ts';
import { PreviewSourceError } from '../lib/previewSourceError.ts';
import { admitServiceH14Input, INPUT_SCAN_BYTES, scanServiceJson, type ServiceH14Admission } from '../serviceH14/admission.ts';
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from '../serviceH14/deadline.ts';
import { isCertifiedPrefixStop } from '../serviceH14/source.ts';
import { ServiceH14WorkBudget } from '../serviceH14/workBudget.ts';
import { assertBGuardOutput, BGuardAuditBudgetError } from './binding.ts';
import { runBGuardRequest, type BGuardLoaders } from './controller.ts';
import {
  assertBGuardPriceChild, auditedBGuardPriceParent, bGuardPrefixSeal, bGuardPriceSeal, type BGuardPriceParent,
} from './priceLineage.ts';
import { assertBGuardProfile, B_GUARD_PROFILE } from './profile.ts';
import type { BGuardOutput, BGuardProfile, BGuardRequest, BGuardWorkerMessage } from './types.ts';

export type BGuardRuntimeRequest = BGuardRequest | {
  type: 'init'; generation: number; profile: BGuardProfile; priceKey?: string; priceParent?: BGuardPriceParent;
};
type Context = Pick<BGuardRequest, 'id' | 'generation' | 'sessionId' | 'inputSha256' | 'forecastIdentity' | 'profile'>;
type Code = 'protocol' | 'deadline' | 'memory' | 'solver';
export type BGuardRuntimeMessage = BGuardWorkerMessage
  | { type: 'initComplete'; generation: number; profile: BGuardProfile }
  | { type: 'initError'; generation: number; profile: BGuardProfile; message: string }
  | ({ type: 'computeStarted' } & Context)
  | ({ type: 'error'; code: Code; message: string } & Context);

function context({ id, generation, sessionId, inputSha256, forecastIdentity }: BGuardRequest): Context {
  return { id, generation, sessionId, inputSha256, forecastIdentity, profile: B_GUARD_PROFILE };
}

export function createBGuardWorkerHandler(post: (message: BGuardRuntimeMessage) => void, loaders: BGuardLoaders = {}) {
  let priceKey: string | undefined, priceParent: BGuardPriceParent | undefined;
  let generation: number | undefined, busy = false, closed = false, lastId = 0;
  async function handle(request: BGuardRuntimeRequest): Promise<void> {
    if (closed) return;
    let owns = false, scanned = false, code: Code = 'protocol';
    let admission: ServiceH14Admission | undefined;
    try {
      let admissionBytes = INPUT_SCAN_BYTES;
      scanServiceJson(request, () => { if (closed) throw new Error('b_guard_worker_closed'); });
      scanned = true;
      const fields = request.type === 'init' ? ['type', 'generation', 'profile',
        ...(request.priceKey ? ['priceKey'] : []), ...(request.priceParent ? ['priceParent'] : [])]
        : ['type', 'id', 'generation', 'sessionId', 'input', 'inputSha256', 'forecastIdentity', 'profile', 'deadlineAt',
          ...(request.portableTollReady !== undefined ? ['portableTollReady'] : [])];
      if (Object.keys(request).length !== fields.length || fields.some(k => !Object.hasOwn(request, k)))
        throw new Error('b_guard_request_keys');
      assertBGuardProfile(request.profile);
      if (!Number.isSafeInteger(request.generation) || request.generation < 1) throw new Error('b_guard_generation');
      if (request.type === 'init') {
        if (generation !== undefined || busy) throw new Error('b_guard_already_initialized');
        if (request.priceKey !== undefined && (typeof request.priceKey !== 'string' ||
            !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(request.priceKey))) throw new Error('b_guard_price_key');
        if (request.priceParent && (!request.priceKey || request.priceParent.engineProfileId !== B_GUARD_PROFILE.id))
          throw new Error('b_guard_price_lineage');
        priceKey = request.priceKey;
        priceParent = request.priceParent;
        generation = request.generation;
        post({ type: 'initComplete', generation, profile: B_GUARD_PROFILE });
        return;
      }
      if (request.type !== 'calculate' || request.generation !== generation || busy || !Number.isSafeInteger(request.id) ||
          request.id <= lastId || typeof request.sessionId !== 'string' || !request.sessionId || request.sessionId.length > 256 ||
          typeof request.inputSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(request.inputSha256) ||
          (request.portableTollReady !== undefined && request.portableTollReady !== true))
        throw new Error('b_guard_request_protocol');
      const began = performance.now(), remaining = request.deadlineAt - Date.now();
      if (!Number.isFinite(request.deadlineAt) || remaining <= 0 || remaining > serviceH14DeadlineMs(request.input))
        throw new ServiceH14DeadlineError('b_guard_original_deadline');
      const finalDeadlineAt = began + remaining, deadlineAt = finalDeadlineAt - CERTIFIED_WORKER_RESPONSE_RESERVE_MS;
      const check = () => {
        if (closed) throw new Error('b_guard_worker_closed');
        if (Date.now() >= request.deadlineAt || performance.now() >= finalDeadlineAt)
          throw new ServiceH14DeadlineError('b_guard_total_deadline');
      };
      const checkNumerical = () => {
        check();
        if (performance.now() >= deadlineAt) throw new ServiceH14DeadlineError('b_guard_numerical_deadline');
      };
      busy = owns = true;
      lastId = request.id;
      const requestBytes = payloadBytes(request);
      const admitted = await admitServiceH14Input(request.input, bytes => {
        admissionBytes = bytes;
        if (!Number.isSafeInteger(bytes) || bytes < 0 || requestBytes + bytes > CERTIFIED_RUNTIME_PAYLOAD_CEILING) {
          code = 'memory';
          throw new Error('b_guard_admission_capacity');
        }
      }, checkNumerical);
      admission = admitted;
      checkNumerical();
      if (admitted.inputSha256 !== request.inputSha256 ||
          !sameCertifiedForecastIdentity(admitted.forecastIdentity, assertCertifiedForecastIdentity(request.forecastIdentity)))
        throw new Error('b_guard_request_binding');
      assertBGuardPriceChild(request.input, request, priceParent,
        priceParent && priceKey ? await bGuardPriceSeal(priceKey, priceParent) : undefined);
      priceParent = undefined;
      checkNumerical();
      const budget = new ServiceH14WorkBudget(request.input, { deadlineAt, finalDeadlineAt }, began);
      post({ type: 'computeStarted', ...context(request) });
      let currentSent = false, workspace = 0, responseBytes = 0, retainedCurrentBytes = 0;
      const bindingBudget = {
        check,
        reserve(bytes: number) {
          if (!Number.isSafeInteger(bytes) || bytes < 0 ||
              requestBytes + admissionBytes + workspace + bytes + retainedCurrentBytes + 2 * responseBytes > CERTIFIED_RUNTIME_PAYLOAD_CEILING)
            throw new BGuardAuditBudgetError();
          reserveTargetPayload(budget, bytes);
          workspace += bytes;
        },
        release(bytes: number) { workspace -= bytes; budget.release(bytes); },
      };
      const audit = (output: BGuardOutput, mode: 'current' | 'final') => {
        code = 'protocol';
        check();
        responseBytes = payloadBytes(output);
        if (responseBytes > CERTIFIED_RESPONSE_PAYLOAD_CEILING) {
          code = 'memory';
          throw new Error('b_guard_response_ceiling');
        }
        assertBGuardOutput(output, request, admitted, mode, bindingBudget);
        check();
      };
      const publish = (message: BGuardWorkerMessage) => {
        check();
        if (payloadBytes(message) - responseBytes > CERTIFIED_RESPONSE_METADATA_CEILING)
          throw new Error('b_guard_response_metadata');
        post(message);
        if (message.type === 'current') { currentSent = true; retainedCurrentBytes = responseBytes; }
        responseBytes = 0;
      };
      const { id, sessionId } = request;
      const identity = { id, generation: request.generation, sessionId };
      code = 'solver';
      let publicationFailure: unknown;
      const output = await runBGuardRequest(request, admitted, budget, current => {
        try {
          if (currentSent) throw new Error('b_guard_duplicate_current');
          audit(current, 'current');
          publish({ type: 'current', ...identity, output: current });
          code = 'solver';
        } catch (error) { publicationFailure = error; throw error; }
      }, loaders);
      if (publicationFailure) throw publicationFailure;
      audit(output, 'final');
      const prefix = output.status === 'incomplete' && isCertifiedPrefixStop(output.reason);
      const authority = prefix && currentSent && request.input.computeWaiting !== false &&
        (admitted.conditionalUntil !== undefined || request.input.snapshot.coverage.future.complete);
      const message: BGuardWorkerMessage = { type: 'result', ...identity, output };
      if (priceKey && prefix && output.records.length) {
        const bytes = 6 * responseBytes + 1024;
        bindingBudget.reserve(bytes);
        try { message.prefixSeal = await bGuardPrefixSeal(priceKey, output); }
        finally { bindingBudget.release(bytes); }
      }
      const parent = priceKey && auditedBGuardPriceParent(request.input, output, authority);
      if (parent && priceKey) message.priceSeal = await bGuardPriceSeal(priceKey, parent);
      publish(message);
    } catch (error) {
      if (error instanceof ServiceH14DeadlineError || (error instanceof CertifiedLimit && error.reason === 'request_budget_exhausted'))
        code = 'deadline';
      if (error instanceof BGuardAuditBudgetError || (error instanceof CertifiedLimit && error.reason === 'managed_payload_ceiling'))
        code = 'memory';
      if (!closed) {
        closed = true;
        const message = error instanceof PreviewSourceError ? error.at('worker').message
          : (error instanceof Error ? error.message : String(error)).slice(0, 1024);
        if (scanned && request?.type === 'calculate') post({ type: 'error', ...context(request), code, message });
        else post({ type: 'initError', generation: scanned ? request?.generation ?? 0 : generation ?? 0, profile: B_GUARD_PROFILE, message });
      }
    } finally {
      try { admission?.release(); }
      finally { if (owns) busy = false; }
    }
  }
  return { handle, close() { closed = true; } };
}
