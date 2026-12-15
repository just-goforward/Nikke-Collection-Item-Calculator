import { assertCertifiedForecastIdentity, sameCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import {
  CERTIFIED_RESPONSE_METADATA_CEILING, CERTIFIED_RESPONSE_PAYLOAD_CEILING, CERTIFIED_RUNTIME_PAYLOAD_CEILING, payloadBytes,
} from '../certifiedRuntime/protocol.ts';
import { PreviewSourceError } from '../lib/previewSourceError.ts';
import {
  admitServiceH14Input, INPUT_SCAN_BYTES, scanServiceJson, serviceH14AdmissionWorkspaceBound, type ServiceH14Admission,
} from '../serviceH14/admission.ts';
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from '../serviceH14/deadline.ts';
import { assertPhysicalChild } from '../serviceH14/priceChain.ts';
import { isCertifiedPrefixStop } from '../serviceH14/source.ts';
import type { BGuardAuditWorkerPort, BGuardAuditWorkResponse } from './auditWorkerHandler.ts';
import {
  assertBGuardOutput, BGuardAuditBudgetError, prepareBGuardAuditMath, sameBGuardCurrent,
  validateBGuardAuditMathResponse, type BGuardAuditMathPlan, type BGuardAuditPrecomputed,
} from './binding.ts';
import {
  auditedBGuardPriceParent, bGuardPrefixSeal, bGuardPriceSeal, sameBGuardPriceScope, type BGuardPriceParent,
} from './priceLineage.ts';
import { assertBGuardProfile, B_GUARD_PROFILE } from './profile.ts';
import type { BGuardClientResult, BGuardInput, BGuardOutput, BGuardReceipt, BGuardRequest, BGuardRequestOptions } from './types.ts';
import type { BGuardRuntimeMessage, BGuardRuntimeRequest } from './workerHandler.ts';

export { BGuardAuditBudgetError };
export type BGuardWorkerPort = {
  runtime: 'browser' | 'node';
  postMessage(message: BGuardRuntimeRequest): void;
  listen(message: (value: BGuardRuntimeMessage) => void, error: (error: unknown) => void): () => void;
  terminate(): unknown;
};
type Interruption = BGuardReceipt['interruption'];
export class BGuardRuntimeError extends Error {
  constructor(readonly code: NonNullable<Interruption> | 'superseded' | 'disposed' | 'binding' | 'source_advanced',
    message: string, readonly stage: 'client-admission' | 'worker-admission' | 'client-audit' | 'compute' | 'worker-channel' = 'worker-channel') {
    super(message);
    this.name = 'BGuardRuntimeError';
  }
}

export function isBGuardInterruption(error: unknown): boolean {
  return error instanceof BGuardRuntimeError && ['aborted', 'deadline', 'memory', 'resource', 'worker'].includes(error.code);
}

export function preserveBGuardCurrentOnAuditRefusal(error: unknown, validatedCurrent: BGuardOutput | undefined) {
  if (error instanceof BGuardAuditBudgetError && validatedCurrent)
    return { output: validatedCurrent, interruption: 'memory' as const };
  return undefined;
}

function interruptionFor(reason: string | null): Interruption {
  if (!reason) return null;
  if (reason === 'request_budget_exhausted') return 'deadline';
  if (reason === 'b_guard_wasm_allocation_trap' || reason === 'certified_wasm_allocation_trap') return 'memory';
  if (reason === 'b_guard_wasm_trap' || reason === 'certified_wasm_trap' || reason === 'certified_wasm_instance_failed') return 'worker';
  if (isCertifiedPrefixStop(reason)) return /memory|payload|memo/.test(reason) ? 'memory' : 'resource';
  return null;
}

type PendingRequest = Omit<BGuardRequest, 'inputSha256' | 'forecastIdentity'> &
  Partial<Pick<BGuardRequest, 'inputSha256' | 'forecastIdentity'>>;
type Task = {
  request: PendingRequest;
  priceParent: BGuardPriceParent | undefined;
  admission?: ServiceH14Admission;
  bytes: number;
  submitted: number;
  deadlineMs: number;
  started?: number;
  computeStarted?: number;
  phase: 'queued' | 'init' | 'binding' | 'compute' | 'audit';
  settled: boolean;
  acknowledged: boolean;
  partial?: BGuardOutput;
  onCurrent?: (output: BGuardOutput) => void;
  observerFailures: number;
  timer?: ReturnType<typeof setTimeout>;
  removeAbort?: () => void;
  resolve: (result: BGuardClientResult) => void;
  reject: (error: unknown) => void;
};
type Live = { port: BGuardWorkerPort; generation: number; ready: boolean; unlisten: () => void };
type AuditLive = { port: BGuardAuditWorkerPort; unlisten: () => void };
type PendingAudit = { id: number; resolve: (res: BGuardAuditWorkResponse) => void; reject: (error: unknown) => void };
const RESPONSE_BYTES = CERTIFIED_RESPONSE_PAYLOAD_CEILING + CERTIFIED_RESPONSE_METADATA_CEILING;

export class BGuardClient {
  readonly #priceKey = crypto.randomUUID();
  #priceParent: (BGuardPriceParent & { seal: string }) | undefined;
  #live: Live | undefined;
  #auditLive: AuditLive | undefined;
  #pendingAudit: PendingAudit | undefined;
  #auditSeq = 0;
  #active: Task | undefined;
  #auditing: Task | undefined;
  #queue: Task[] = [];
  #nextId = 0;
  #generation = 0;
  #disposed = false;
  #pumping = false;
  #barrier: Promise<void> = Promise.resolve();
  #terminationFailure: unknown;
  #workerBytes = 0;
  #workerBindingBytes = 0;
  #retiredBytes = 0;
  #workerResponseBytes = 0;
  #responseBytes = 0;
  #observerBytes = 0;
  #transientBytes = 0;
  #reservedResponseBytes = 0;
  #retiredCapacity = 0;
  #bindings = new Map<Task, number>();
  #pendingBindings = new Set<Promise<ServiceH14Admission>>();
  constructor(private readonly options: {
    createWorker: () => BGuardWorkerPort;
    createAuditWorker?: () => BGuardAuditWorkerPort;
    idleTimeoutMs?: number;
  }) {}

  memory = (): BGuardReceipt['memory'] => {
    const queuedPayloadBytes = this.#queue.reduce((sum, task) => sum + task.bytes, 0);
    const auditing = this.#auditing !== this.#active ? this.#auditing : undefined;
    const activePayloadBytes = (this.#active?.bytes ?? 0) + (auditing && !this.#bindings.has(auditing) ? auditing.bytes : 0);
    const partialPayloadBytes = payloadBytes(this.#active?.partial) + payloadBytes(auditing?.partial);
    let bindingPayloadBytes = 0;
    for (const [task, bytes] of this.#bindings)
      bindingPayloadBytes += bytes + (this.#active === task || this.#queue.includes(task) ? 0 : task.bytes);
    return {
      queuedPayloadBytes, activePayloadBytes, partialPayloadBytes, bindingPayloadBytes,
      workerPayloadBytes: this.#workerBytes, workerBindingPayloadBytes: this.#workerBindingBytes,
      retiredPayloadBytes: this.#retiredBytes, workerResponsePayloadBytes: this.#workerResponseBytes,
      responsePayloadBytes: this.#responseBytes, observerPayloadBytes: this.#observerBytes,
      transientPayloadBytes: this.#transientBytes, reservedResponseCapacityBytes: this.#reservedResponseBytes + this.#retiredCapacity,
      totalPayloadBytes: queuedPayloadBytes + activePayloadBytes + partialPayloadBytes + bindingPayloadBytes +
        this.#workerBytes + this.#workerBindingBytes + this.#retiredBytes + this.#workerResponseBytes +
        this.#responseBytes + this.#observerBytes + this.#transientBytes,
    };
  };
  #admits(bytes: number) {
    return Number.isSafeInteger(bytes) && this.memory().totalPayloadBytes +
      this.#reservedResponseBytes + this.#retiredCapacity + bytes <= CERTIFIED_RUNTIME_PAYLOAD_CEILING;
  }
  #owns(task: Task, live: Live) {
    return this.#active === task && this.#live === live && !task.settled;
  }
  #check(task: Task) {
    if (Date.now() >= task.request.deadlineAt || performance.now() - task.submitted >= task.deadlineMs)
      throw new BGuardRuntimeError('deadline', 'b_guard_total_deadline');
  }
  #finish(task: Task, error?: unknown, output?: BGuardOutput, interruption: Interruption = null,
    interruptionReason?: string, outputMode: BGuardReceipt['outputMode'] = interruption ? 'current' : 'result') {
    if (task.settled) return;
    task.settled = true;
    clearTimeout(task.timer);
    task.removeAbort?.();
    delete task.removeAbort;
    delete task.onCurrent;
    task.admission?.release();
    delete task.admission;
    if (error !== undefined) { task.reject(error); return; }
    const now = performance.now(), start = task.started ?? now, compute = task.computeStarted ?? now;
    task.resolve({ output: output!, receipt: {
      outputMode, interruption, ...(interruptionReason ? { interruptionReason } : {}), requestId: task.request.id,
      generation: task.request.generation, sessionId: task.request.sessionId, deadlineAt: task.request.deadlineAt,
      timing: { totalMs: now - task.submitted, queuedMs: start - task.submitted,
        initAndBindingMs: compute - start, computeAndValidationMs: now - compute },
      memory: this.memory(), observerCallbackFailureCount: task.observerFailures,
    } });
  }
  #retire(finalReceived = false): Promise<void> {
    const old = this.#live;
    if (!old) return this.#barrier;
    this.#live = undefined;
    const bytes = this.#workerBytes + this.#workerBindingBytes + this.#workerResponseBytes;
    const capacity = this.#reservedResponseBytes;
    this.#workerBytes = this.#workerBindingBytes = this.#workerResponseBytes = this.#reservedResponseBytes = 0;
    this.#retiredBytes += bytes;
    this.#retiredCapacity += capacity;
    let completion: unknown;
    try {
      try { old.unlisten(); } finally { completion = old.port.terminate(); }
    } catch (error) { this.#terminationFailure = error; }
    this.#barrier = this.#barrier.then(async () => {
      try {
        await completion;
        if (this.#terminationFailure !== undefined) return;
        // Browser termination does not attest to heap reclamation; retain the charge until replacement init.
        if (old.port.runtime === 'node' || finalReceived) this.#retiredCapacity -= capacity;
        if (old.port.runtime === 'node') this.#retiredBytes -= bytes;
      } catch (error) { this.#terminationFailure = error; }
    });
    return this.#barrier;
  }
  #retireAuditWorker(reason?: unknown): Promise<void> {
    const pending = this.#pendingAudit;
    this.#pendingAudit = undefined;
    const old = this.#auditLive;
    this.#auditLive = undefined;
    let completion: unknown;
    if (old) {
      try {
        try { old.unlisten(); } finally { completion = old.port.terminate(); }
      } catch {}
    }
    if (pending) pending.reject(reason ?? new BGuardRuntimeError('aborted', 'b_guard_audit_aborted', 'client-audit'));
    return Promise.resolve(completion).then(() => undefined, () => undefined);
  }
  #ensureAuditWorker(): AuditLive {
    if (this.#auditLive) return this.#auditLive;
    const port = this.options.createAuditWorker!();
    const live: AuditLive = { port, unlisten: () => {} };
    live.unlisten = port.listen(
      message => {
        if (this.#auditLive !== live) return;
        const pending = this.#pendingAudit;
        if (!pending) return;
        if (!message || typeof message !== 'object' || message.id !== pending.id) {
          void this.#retireAuditWorker(new Error('b_guard_audit_worker_response'));
          return;
        }
        this.#pendingAudit = undefined;
        pending.resolve(message);
      },
      error => {
        if (this.#auditLive !== live) return;
        void this.#retireAuditWorker(error instanceof Error ? error : new Error(String(error)));
      },
    );
    this.#auditLive = live;
    return live;
  }
  async #runAuditMath(task: Task, plan: BGuardAuditMathPlan): Promise<BGuardAuditPrecomputed> {
    this.#check(task);
    const cloneBytes = (task.admission?.retainedBytes ?? 0) + 16_384;
    this.#reserve(cloneBytes);
    try {
      const mem = this.memory();
      const maxManagedPayloadBytes = Math.max(
        0,
        CERTIFIED_RUNTIME_PAYLOAD_CEILING - mem.totalPayloadBytes - mem.reservedResponseCapacityBytes,
      );
      const live = this.#ensureAuditWorker();
      const id = ++this.#auditSeq;
      const response = await new Promise<BGuardAuditWorkResponse>((resolve, reject) => {
        this.#pendingAudit = { id, resolve, reject };
        try {
          live.port.postMessage({ ...plan.request, id, maxManagedPayloadBytes });
        } catch (error) {
          void this.#retireAuditWorker(error);
        }
      });
      if (task.settled || this.#active !== task || this.#disposed) {
        throw new BGuardRuntimeError('aborted', 'b_guard_audit_aborted', 'client-audit');
      }
      this.#check(task);
      try {
        return validateBGuardAuditMathResponse(plan, id, response, maxManagedPayloadBytes);
      } catch (error) {
        if (!(error instanceof ServiceH14DeadlineError) && !(error instanceof BGuardAuditBudgetError)) {
          void this.#retireAuditWorker();
        }
        throw error;
      }
    } finally {
      this.#transientBytes -= cloneBytes;
    }
  }
  #cancel(task: Task, code: 'aborted' | 'superseded' | 'deadline') {
    if (task.settled) return;
    if (this.#active === task) this.#retire();
    else this.#queue = this.#queue.filter(queued => queued !== task);
    const reason = `b_guard_${code}_${task.phase}`;
    if (this.#auditing === task || (this.#active === task && this.#pendingAudit)) {
      void this.#retireAuditWorker(new BGuardRuntimeError(code, reason, 'client-audit'));
    }
    if (code !== 'superseded' && task.partial) this.#finish(task, undefined, task.partial, code, reason);
    else this.#finish(task, new BGuardRuntimeError(code, reason));
    if (this.#active === task) this.#active = undefined;
    void this.#pump();
  }
  #fail(live: Live, error: unknown, preserve?: 'worker' | 'deadline' | 'memory') {
    if (this.#live !== live) return;
    const task = this.#active;
    this.#retire();
    if (task?.partial && preserve) this.#finish(task, undefined, task.partial, preserve, error instanceof Error ? error.message : undefined);
    else if (task) this.#finish(task, error instanceof BGuardRuntimeError || error instanceof PreviewSourceError ? error
      : new BGuardRuntimeError('worker', String(error)));
    this.#active = undefined;
    void this.#pump();
  }
  async #bindAndStart(task: Task, live: Live) {
    task.phase = 'binding';
    const check = () => {
      if (!this.#owns(task, live)) throw new BGuardRuntimeError('aborted', 'b_guard_binding_owner_lost');
      this.#check(task);
    };
    let admission: ServiceH14Admission | undefined;
    try {
      check();
      if (!this.#admits(INPUT_SCAN_BYTES)) throw new BGuardRuntimeError('memory', 'b_guard_scan_capacity');
      this.#bindings.set(task, INPUT_SCAN_BYTES);
      const bound = serviceH14AdmissionWorkspaceBound(task.request.input, check);
      const binding = admitServiceH14Input(task.request.input, bytes => {
        if (bytes === 0) { this.#bindings.delete(task); return; }
        const old = this.#bindings.get(task) ?? 0;
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > bound || !this.#admits(bytes - old))
          throw new BGuardRuntimeError('memory', 'b_guard_admission_workspace');
        this.#bindings.set(task, bytes);
      }, check);
      this.#pendingBindings.add(binding);
      try { admission = await binding; }
      finally { this.#pendingBindings.delete(binding); }
      check();
      task.admission = admission;
      task.request.inputSha256 = admission.inputSha256;
      task.request.forecastIdentity = admission.forecastIdentity;
      if (admission.portableToll) task.request.portableTollReady = true;
      const capacity = 6 * RESPONSE_BYTES;
      if (!this.#admits(task.bytes + capacity + bound)) throw new BGuardRuntimeError('memory', 'b_guard_worker_clone_capacity');
      this.#reservedResponseBytes = capacity;
      this.#workerBytes = task.bytes;
      this.#workerBindingBytes = bound;
      task.phase = 'compute';
      task.computeStarted = performance.now();
      live.port.postMessage(task.request as BGuardRequest);
    } catch (error) {
      const advanced = task.phase === 'binding' && error instanceof Error && error.message === 'preview_source_advanced';
      if (this.#owns(task, live)) this.#fail(live, error instanceof PreviewSourceError ? error.at('client') :
        error instanceof BGuardRuntimeError ? error : new BGuardRuntimeError(advanced ? 'source_advanced' : 'binding', String(error), 'client-admission'));
    } finally {
      if (!this.#owns(task, live) && !task.admission) { admission?.release(); this.#bindings.delete(task); }
    }
  }
  #reserve(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !this.#admits(bytes)) throw new BGuardAuditBudgetError();
    this.#transientBytes += bytes;
  }
  #validateOutput(task: Task, output: BGuardOutput, mode: 'current' | 'final', precomputed?: BGuardAuditPrecomputed) {
    if (!task.admission) throw new Error('b_guard_missing_admission');
    assertBGuardOutput(output, task.request as BGuardRequest, task.admission, mode, {
      check: () => this.#check(task),
      reserve: bytes => this.#reserve(bytes),
      release: bytes => { this.#transientBytes -= bytes; },
    }, precomputed);
    this.#check(task);
  }
  #auditFinal(task: Task, output: BGuardOutput, seal?: string, prefixProof?: string) {
    task.phase = 'audit';
    this.#auditing = task;
    const retirement = this.#retire(true);
    const owns = () => !task.settled && this.#active === task && !this.#disposed;
    this.#barrier = retirement.then(async () => {
      if (!owns()) return;
      if (this.#terminationFailure !== undefined) throw new BGuardRuntimeError('worker', 'b_guard_termination_failed');
      let precomputed: BGuardAuditPrecomputed | undefined;
      if (this.options.createAuditWorker && task.admission) {
        const plan = prepareBGuardAuditMath(output, task.request as BGuardRequest, task.admission, 'final', {
          check: () => this.#check(task),
          reserve: bytes => this.#reserve(bytes),
          release: bytes => { this.#transientBytes -= bytes; },
        });
        if (plan) {
          precomputed = await this.#runAuditMath(task, plan);
          if (!owns()) return;
        }
      }
      this.#validateOutput(task, output, 'final', precomputed);
      if (task.partial && !sameBGuardCurrent(task.partial.current, output.current)) throw new Error('b_guard_final_current_binding');
      const reason = output.status === 'incomplete' ? output.reason : null;
      const interruption = interruptionFor(reason);
      const prefix = isCertifiedPrefixStop(reason);
      if (!task.partial && output.records.length > 1) throw new Error('b_guard_missing_current_checkpoint');
      if (prefix && output.records.length) {
        if (!prefixProof) throw new Error('b_guard_missing_prefix_seal');
        const bytes = 6 * payloadBytes(output) + 1024;
        this.#reserve(bytes);
        try {
          if (prefixProof !== await bGuardPrefixSeal(this.#priceKey, output)) throw new Error('b_guard_prefix_seal');
        } finally { this.#transientBytes -= bytes; }
        if (!owns()) return;
        this.#check(task);
      } else if (prefixProof !== undefined) throw new Error('b_guard_unexpected_prefix_seal');
      const authority = prefix && !!task.partial && task.request.input.computeWaiting !== false &&
        (task.admission?.conditionalUntil !== undefined || task.request.input.snapshot.coverage.future.complete);
      const parent = auditedBGuardPriceParent(task.request.input, output, authority);
      if (parent) {
        if (!seal || seal !== await bGuardPriceSeal(this.#priceKey, parent)) throw new Error('b_guard_price_seal');
        if (!owns()) return;
        this.#check(task);
        this.#priceParent = { ...parent, seal };
      } else if (seal !== undefined) throw new Error('b_guard_unexpected_price_seal');
      if (interruption && reason && (!output.current || !prefix)) {
        if (task.partial) this.#finish(task, undefined, task.partial, interruption, reason);
        else this.#finish(task, new BGuardRuntimeError(interruption, reason, 'compute'));
      } else this.#finish(task, undefined, output, interruption, interruption ? reason ?? undefined : undefined,
        prefix && !authority ? 'current' : 'result');
    }).catch(error => {
      if (!owns()) return;
      if (error instanceof ServiceH14DeadlineError || (error instanceof BGuardRuntimeError && error.code === 'deadline')) {
        this.#cancel(task, 'deadline');
        return;
      }
      const checkpoint = preserveBGuardCurrentOnAuditRefusal(error, task.partial);
      if (checkpoint) this.#finish(task, undefined, checkpoint.output, checkpoint.interruption, error.message);
      else this.#finish(task, error instanceof BGuardRuntimeError ? error :
        new BGuardRuntimeError(error instanceof BGuardAuditBudgetError ? 'memory' : 'binding',
          error instanceof Error ? error.message : String(error), 'client-audit'));
    }).finally(() => {
      this.#responseBytes = 0;
      this.#auditing = undefined;
      if (this.#active === task) this.#active = undefined;
      void this.#pump();
    });
  }
  #onMessage(live: Live, message: BGuardRuntimeMessage) {
    if (this.#live !== live) return;
    const task = this.#active;
    if (!task || task.settled) return;
    try {
      this.#reserve(INPUT_SCAN_BYTES);
      try { scanServiceJson(message, () => this.#check(task), RESPONSE_BYTES); }
      finally { this.#transientBytes -= INPUT_SCAN_BYTES; }
      if (!message || typeof message !== 'object') throw new Error('b_guard_message_shape');
      if (message.generation !== live.generation) return;
      if ('id' in message && (message.id !== task.request.id || message.sessionId !== task.request.sessionId)) return;
      const keys = message.type === 'initComplete' ? ['type', 'generation', 'profile']
        : message.type === 'initError' ? ['type', 'generation', 'profile', 'message']
        : message.type === 'computeStarted' ? ['type', 'id', 'generation', 'sessionId', 'inputSha256', 'forecastIdentity', 'profile']
        : message.type === 'error' ? ['type', 'id', 'generation', 'sessionId', 'inputSha256', 'forecastIdentity', 'profile', 'code', 'message']
        : ['type', 'id', 'generation', 'sessionId', 'output', ...(['priceSeal', 'prefixSeal'] as const)
          .filter(k => message.type === 'result' && typeof message[k] === 'string' && /^[a-f0-9]{64}$/.test(message[k]!))];
      if (Object.keys(message).length !== keys.length || keys.some(key => !Object.hasOwn(message, key)))
        throw new Error('b_guard_response_keys');
      if (message.type === 'initComplete' || message.type === 'initError') {
        assertBGuardProfile(message.profile);
        if (payloadBytes(message) > CERTIFIED_RESPONSE_METADATA_CEILING || live.ready || task.phase !== 'init')
          throw new Error('b_guard_init_protocol');
        if (message.type === 'initError') {
          if (typeof message.message !== 'string' || message.message.length > 1024) throw new Error('b_guard_error_shape');
          throw new Error(message.message);
        }
        live.ready = true;
        this.#retiredBytes = this.#retiredCapacity = 0;
        void this.#bindAndStart(task, live);
        return;
      }
      if (!live.ready || task.phase !== 'compute') throw new Error('b_guard_response_phase');
      this.#check(task);
      if (message.type === 'computeStarted' || message.type === 'error') {
        assertBGuardProfile(message.profile);
        if (payloadBytes(message) > CERTIFIED_RESPONSE_METADATA_CEILING || message.inputSha256 !== task.request.inputSha256 ||
            !sameCertifiedForecastIdentity(assertCertifiedForecastIdentity(message.forecastIdentity), task.request.forecastIdentity!))
          throw new Error('b_guard_response_context');
        if (message.type === 'computeStarted') {
          if (task.acknowledged || !task.admission) throw new Error('b_guard_compute_started');
          task.acknowledged = true;
          this.#workerBindingBytes = task.admission.retainedBytes;
          return;
        }
        if (!['protocol', 'deadline', 'memory', 'solver'].includes(message.code) ||
            typeof message.message !== 'string' || message.message.length > 1024) throw new Error('b_guard_error_shape');
        if (!task.acknowledged && message.code === 'protocol') {
          const source = PreviewSourceError.fromWire(message.message);
          if (source?.boundary === 'worker') { this.#fail(live, source); return; }
          if (message.message === 'preview_source_advanced') {
            this.#fail(live, new BGuardRuntimeError('source_advanced', message.message)); return;
          }
        }
        if (message.code === 'memory' && !['b_guard_admission_capacity', 'b_guard_response_ceiling', 'b_guard_audit_workspace',
          'managed_payload_ceiling', 'b_guard_wasm_allocation_trap', 'certified_wasm_allocation_trap'].includes(message.message))
          throw new Error('b_guard_memory_error_shape');
        const preserve = message.code === 'protocol' ? undefined : message.code === 'solver' ? 'worker' : message.code;
        this.#fail(live, new BGuardRuntimeError(preserve ?? 'binding', message.message,
          task.acknowledged ? 'compute' : 'worker-admission'), preserve);
        return;
      }
      if (message.type !== 'current' && message.type !== 'result') throw new Error('b_guard_message_type');
      if (!task.acknowledged) throw new Error('b_guard_output_before_admission');
      const outputBytes = payloadBytes(message.output), messageBytes = payloadBytes(message);
      if (messageBytes - outputBytes > CERTIFIED_RESPONSE_METADATA_CEILING) throw new Error('b_guard_response_metadata');
      if (outputBytes > CERTIFIED_RESPONSE_PAYLOAD_CEILING) throw new BGuardRuntimeError('memory', 'b_guard_response_ceiling');
      if (message.type === 'current' && task.partial) throw new Error('b_guard_duplicate_current');
      this.#responseBytes = messageBytes;
      this.#workerResponseBytes += 2 * messageBytes;
      if (message.type === 'result') {
        this.#auditFinal(task, message.output, message.priceSeal, message.prefixSeal);
        return;
      }
      this.#validateOutput(task, message.output, 'current');
      task.partial = structuredClone(message.output);
      if (task.onCurrent) {
        this.#observerBytes = outputBytes;
        try {
          const observed = task.onCurrent(structuredClone(message.output));
          void Promise.resolve(observed).catch(() => { task.observerFailures++; });
        } catch { task.observerFailures++; }
        finally { this.#observerBytes = 0; }
        if (!this.#owns(task, live)) return;
        this.#check(task);
      }
    } catch (error) {
      if (error instanceof ServiceH14DeadlineError || (error instanceof BGuardRuntimeError && error.code === 'deadline'))
        this.#cancel(task, 'deadline');
      else if (error instanceof BGuardAuditBudgetError || (error instanceof BGuardRuntimeError && error.code === 'memory'))
        this.#fail(live, new BGuardRuntimeError('memory', error.message), 'memory');
      else this.#fail(live, error instanceof BGuardRuntimeError ? error : new BGuardRuntimeError('binding', String(error)));
    } finally { if (!this.#auditing) this.#responseBytes = 0; }
  }
  async #pump() {
    if (this.#pumping || this.#disposed || this.#active) return;
    this.#pumping = true;
    try {
      let barrier: Promise<void>;
      do { barrier = this.#barrier; await barrier; } while (barrier !== this.#barrier);
      if (this.#disposed || this.#active) return;
      if (this.#terminationFailure !== undefined) {
        for (const task of this.#queue.splice(0)) this.#finish(task, new BGuardRuntimeError('worker', 'b_guard_termination_failed'));
        return;
      }
      const task = this.#queue.shift();
      if (!task) return;
      this.#active = task;
      task.phase = 'init';
      task.started = performance.now();
      this.#check(task);
      const live: Live = { port: this.options.createWorker(), generation: ++this.#generation, ready: false, unlisten: () => {} };
      this.#live = live;
      task.request.generation = live.generation;
      live.unlisten = live.port.listen(message => this.#onMessage(live, message), error => this.#fail(live, error, 'worker'));
      live.port.postMessage({ type: 'init', generation: live.generation, profile: task.request.profile,
        priceKey: this.#priceKey, ...(task.priceParent ? { priceParent: task.priceParent } : {}) });
    } catch (error) {
      const task = this.#active;
      this.#active = undefined;
      this.#retire();
      if (task) this.#finish(task, error);
    } finally {
      this.#pumping = false;
      if (this.#queue.length && !this.#active && !this.#disposed) void this.#pump();
    }
  }
  request(input: BGuardInput, options: BGuardRequestOptions): Promise<BGuardClientResult> {
    const parent = this.#priceParent;
    this.#priceParent = undefined;
    const submitted = performance.now(), epoch = Date.now();
    if (this.#disposed) return Promise.reject(new BGuardRuntimeError('disposed', 'b_guard_client_disposed'));
    if (options.signal?.aborted) return Promise.reject(new BGuardRuntimeError('aborted', 'b_guard_aborted'));
    let request: PendingRequest, bytes: number, deadlineMs: number, priceParent: BGuardPriceParent | undefined;
    try {
      if (!Number.isFinite(submitted) || !Number.isFinite(epoch) || submitted > performance.now() || epoch > Date.now())
        throw new BGuardRuntimeError('deadline', 'b_guard_start_clock');
      if (typeof options.sessionId !== 'string' || !options.sessionId || options.sessionId.length > 256)
        throw new Error('b_guard_request_context');
      this.#reserve(INPUT_SCAN_BYTES);
      try {
        scanServiceJson(input, () => {
          if (performance.now() - submitted >= Math.min(options.totalDeadlineMs ?? 20_000, 20_000))
            throw new BGuardRuntimeError('deadline', 'b_guard_snapshot_deadline');
        });
        const maximum = serviceH14DeadlineMs(input);
        deadlineMs = options.totalDeadlineMs ?? maximum;
        if (!Number.isFinite(deadlineMs) || deadlineMs <= 0 || deadlineMs > maximum)
          throw new BGuardRuntimeError('deadline', 'b_guard_deadline_range');
        if (Object.hasOwn(input, 'priceParent') || Object.hasOwn(input, 'priceBasisStock'))
          throw new Error('b_guard_injected_price_basis');
        if (options.parentInputHash !== undefined) {
          if (!parent || options.parentInputHash !== parent.hash) throw new Error('b_guard_price_parent_mismatch');
          try {
            assertPhysicalChild(input, { id: this.#nextId + 1, generation: this.#generation + 1, sessionId: options.sessionId }, parent);
          } catch { throw new Error('b_guard_price_lineage'); }
          if (sameBGuardPriceScope(input, parent)) {
            const { seal, ...receipt } = parent;
            priceParent = receipt;
            input = { ...input, priceParent: seal, priceBasisStock: parent.basis };
          }
        }
        const pending: PendingRequest = { type: 'calculate', id: ++this.#nextId, generation: 0, sessionId: options.sessionId,
          input, profile: B_GUARD_PROFILE, deadlineAt: epoch + deadlineMs };
        bytes = payloadBytes(pending) + 1024;
        if (!this.#admits(2 * bytes)) throw new BGuardRuntimeError('memory', 'b_guard_input_snapshot_capacity');
        request = structuredClone(pending);
        if (performance.now() - submitted >= deadlineMs) throw new BGuardRuntimeError('deadline', 'b_guard_snapshot_deadline');
      } finally { this.#transientBytes -= INPUT_SCAN_BYTES; }
    } catch (error) {
      return Promise.reject(error instanceof BGuardAuditBudgetError ? new BGuardRuntimeError('memory', error.message) : error);
    }
    for (const old of [...this.#queue]) if (old.request.sessionId === options.sessionId) this.#cancel(old, 'superseded');
    if (this.#active?.request.sessionId === options.sessionId) this.#cancel(this.#active, 'superseded');
    return new Promise<BGuardClientResult>((resolve, reject) => {
      const task: Task = {
        priceParent, request, bytes, submitted, deadlineMs, phase: 'queued', settled: false, acknowledged: false,
        observerFailures: 0, resolve, reject, ...(options.onCurrent ? { onCurrent: options.onCurrent } : {}),
      };
      task.timer = setTimeout(() => this.#cancel(task, 'deadline'), Math.max(0, deadlineMs - (performance.now() - submitted)));
      if (options.signal) {
        const signal = options.signal, abort = () => this.#cancel(task, 'aborted');
        signal.addEventListener('abort', abort, { once: true });
        task.removeAbort = () => signal.removeEventListener('abort', abort);
      }
      this.#queue.push(task);
      void this.#pump();
    });
  }
  async dispose() {
    this.#disposed = true;
    this.#priceParent = undefined;
    for (const task of this.#queue.splice(0)) this.#finish(task, new BGuardRuntimeError('disposed', 'b_guard_client_disposed'));
    if (this.#active) {
      this.#finish(this.#active, new BGuardRuntimeError('disposed', 'b_guard_client_disposed'));
      this.#active = undefined;
    }
    this.#retire();
    const auditStop = this.#retireAuditWorker(new BGuardRuntimeError('disposed', 'b_guard_client_disposed'));
    await this.#barrier;
    await Promise.allSettled([...this.#pendingBindings, auditStop]);
  }
}
