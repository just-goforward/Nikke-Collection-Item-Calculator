import { toNumber, type WireQ } from '../../shared/certifiedRational.ts';
import { CertifiedLimit, reserveTargetPayload, type WorkBudget } from '../certified/budget.ts';
import { encode, TERMINAL } from '../certified/game.ts';
import type { ExactTriple, Triple } from '../certified/types.ts';
import { CERTIFIED_RESPONSE_PAYLOAD_CEILING, CERTIFIED_WORKER_MANAGED_CEILING } from '../certifiedRuntime/protocol.ts';
import { parseBGuardWire } from './h14Probability.ts';
import { B_GUARD_ABI_VERSION } from './moduleContract.ts';
import type { BGuardCurrent, BGuardInput } from './types.ts';

export type BGuardWasmExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  b_guard_abi_version(): number;
  b_guard_input(length: number): number;
  b_guard_solve(deadline: number, hostBytes: number): number;
  b_guard_output(): number;
  b_guard_reset(): 0 | 1;
  b_guard_heap_live(): number;
  b_guard_heap_peak(): number;
  b_guard_allocation_denied(): 0 | 1;
  b_guard_heap_limit(bytes: number): void;
  b_guard_reset_heap_peak(): void;
};
export type BGuardWasmRequest = Pick<BGuardInput, 'grade' | 'level' | 'exp' | 'stock' | 'batchLimit'> & {
  model: 'B-Guard';
  rates: ExactTriple;
  basis?: Triple;
};
type Decision = {
  kit: 0 | 1 | 2 | null;
  mask: number;
  uses: number;
  p: WireQ;
  total: WireQ;
  depleted: WireQ;
  consumed: [WireQ, WireQ, WireQ];
  byColor: [WireQ, WireQ, WireQ];
};
type Stats = { memoEntries: number; managedPeakBytes: number };
type Result = Stats & { current: BGuardCurrent; wasmLinearBytes: number; heapPeakBytes: number };
const KITS = ['blue', 'purple', 'yellow'] as const;

function toCurrent(value: Decision, request: BGuardWasmRequest, check: () => void): BGuardCurrent {
  const terminal = encode(request.grade, request.level, request.exp) === TERMINAL;
  const kit = value.kit === null ? null : KITS[value.kit];
  if (kit === undefined || !Array.isArray(value.consumed) || value.consumed.length !== 3 ||
      !Array.isArray(value.byColor) || value.byColor.length !== 3) throw new Error('b_guard_native_decision');
  for (const wire of [...value.consumed, ...value.byColor]) parseBGuardWire(wire, check);
  return {
    status: terminal ? 'complete' : kit === null ? 'preserve' : 'use_certified',
    kit, optimalActionMask: value.mask, uses: value.uses, pieces: value.uses * 10,
    certification: 'b_guard_exact_rational_v1', h7Applied: false,
    value: {
      successP: value.p, expectedTotalConsumptionC: value.total, depletionRiskD: value.depleted,
      expectedConsumed: value.consumed, depletionByColor: value.byColor,
      display: {
        successP: toNumber(parseBGuardWire(value.p, check)),
        expectedTotalConsumptionC: toNumber(parseBGuardWire(value.total, check)),
        depletionRiskD: toNumber(parseBGuardWire(value.depleted, check)),
      },
    },
  };
}

function run(module: WebAssembly.Module, request: BGuardWasmRequest, budget: WorkBudget,
  warm?: { instance: BGuardWasmExports | undefined }): Result {
  let native = warm?.instance;
  if (warm) warm.instance = undefined;
  budget.checkNumerical();
  if (request.model !== 'B-Guard') throw new Error('b_guard_native_model');
  const text = JSON.stringify(request), input = new TextEncoder().encode(text);
  const workspace = text.length * 2 + input.byteLength + 3 * CERTIFIED_RESPONSE_PAYLOAD_CEILING;
  reserveTargetPayload(budget, workspace);
  try {
    const hostBytes = budget.managedPayloadBytes;
    if (hostBytes + input.byteLength > Math.min(CERTIFIED_WORKER_MANAGED_CEILING, budget.maxManagedPayloadBytes) ||
        !budget.canReserve(input.byteLength)) throw new CertifiedLimit('managed_payload_ceiling');
    native ??= new WebAssembly.Instance(module, { b_guard: { now_ms: () => performance.now() } }).exports as BGuardWasmExports;
    if (native.b_guard_abi_version() !== B_GUARD_ABI_VERSION) throw new Error('b_guard_wasm_abi_mismatch');
    const pointer = native.b_guard_input(input.byteLength);
    if (!pointer) throw new CertifiedLimit('managed_payload_ceiling');
    new Uint8Array(native.memory.buffer, pointer, input.byteLength).set(input);
    const length = native.b_guard_solve(budget.deadlineAt, hostBytes);
    if (length === 0) throw new CertifiedLimit('managed_payload_ceiling');
    if (length < 0 || length > CERTIFIED_RESPONSE_PAYLOAD_CEILING) throw new CertifiedLimit('response_payload_ceiling');
    const start = native.b_guard_output();
    if (!start || start + length > native.memory.buffer.byteLength) throw new Error('b_guard_native_output');
    const json = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(native.memory.buffer, start, length));
    const response = JSON.parse(json) as { value: Decision; stats: Stats } | { error: string };
    if ('error' in response) throw new CertifiedLimit(response.error);
    const { memoEntries, managedPeakBytes } = response.stats;
    const heapPeakBytes = native.b_guard_heap_peak(), wasmLinearBytes = native.memory.buffer.byteLength;
    if (![heapPeakBytes, memoEntries, managedPeakBytes].every(n => Number.isSafeInteger(n) && n >= 0))
      throw new Error('b_guard_native_stats');
    if (wasmLinearBytes > 192 * 1024 * 1024) throw new CertifiedLimit('wasm_linear_memory_ceiling');
    try { budget.setWasmPayload(Math.max(heapPeakBytes, managedPeakBytes)); }
    finally { budget.setWasmPayload(0); }
    budget.checkNumerical();
    const current = toCurrent(response.value, request, budget.checkNumerical);
    if (warm) {
      if (native.b_guard_reset() === 0) throw new CertifiedLimit('b_guard_wasm_reset_failed');
      warm.instance = native;
    }
    return { current, wasmLinearBytes, heapPeakBytes, memoEntries, managedPeakBytes };
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    let denied = false;
    try { denied = !!native && native.b_guard_allocation_denied() !== 0; }
    catch { /* Only a successful allocator observation can attribute a trap. */ }
    throw new CertifiedLimit(denied ? 'b_guard_wasm_allocation_trap' : 'b_guard_wasm_trap');
  } finally {
    native = undefined;
    budget.release(workspace);
  }
}

export function solveBGuardWasm(module: WebAssembly.Module, request: BGuardWasmRequest, budget: WorkBudget): Result {
  return run(module, request, budget);
}

export function createBGuardWarmSession(module: WebAssembly.Module) {
  const warm: { instance: BGuardWasmExports | undefined } = { instance: undefined };
  return {
    solve(request: BGuardWasmRequest, budget: WorkBudget) { return run(module, request, budget, warm); },
    dispose() { warm.instance = undefined; },
  };
}
