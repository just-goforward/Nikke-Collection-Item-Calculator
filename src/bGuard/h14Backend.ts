import { DISPATCH_EXPECTED_PIECES } from '../../shared/certifiedDispatchExpectations.ts';
import { toWire, type Q, type WireQ } from '../../shared/certifiedRational.ts';
import { DISPATCH_CLASSES } from '../../shared/certifiedSupplyLaws.ts';
import {
  dateStart, DEFAULT_PERSONAL_COHORT_WEIGHTS, FIXED_DISPATCH_COHORT_WEIGHTS, ruleAt,
} from '../../shared/certifiedSupplyModel.ts';
import { certifiedVersionPolicy } from '../../shared/certifiedVersionPolicy.ts';
import { CertifiedLimit, reserveTargetPayload, type WorkBudget } from '../certified/budget.ts';
import { eventOffset, futureEvents } from '../certified/events.ts';
import { KIT_INDICES } from '../certified/game.ts';
import type { ExactTriple, Triple } from '../certified/types.ts';
import { CurrentBatchContractError, FUSED_BATCH_SIZE, type BatchedEndpoints } from '../serviceH14/fusedEndpoint.ts';
import { down, up } from '../serviceH14/numeric.ts';
import { isCertifiedPrefixStop, openJointSource } from '../serviceH14/source.ts';
import type { ApproxDiagnostics, EndpointResult, JointSource, JointSourcePlan } from '../serviceH14/types.ts';
import { parseBGuardWire } from './h14Probability.ts';
import type { BGuardInput } from './types.ts';
import type { BGuardWasmExports } from './wasmBackend.ts';

type Operation<T> = (native: BGuardWasmExports, deadline: number, hostBytes: number) => T;
export type H14Call = <T>(operation: Operation<T>, ack?: boolean) => T;
type SourceKernel = Parameters<typeof openJointSource>[0];
type SourceStream = Pick<SourceKernel, 'budget' | 'getPreparedSourceInput' | 'ackSourceDate' | 'cleanupSourcePart'> & {
  withBinaryRequest<T>(read: (raw: WebAssembly.Exports) => T): T;
};
const ZERO_WIRE: WireQ = Object.freeze({ numerator: '0', denominator: '1' });
const ZERO = Object.freeze({ estimate: 0, lower: 0, upper: 0 });
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function model(input: BGuardInput, priors: readonly Q[]) {
  const { snapshot } = input;
  const rule = ruleAt(snapshot.rules, dateStart(snapshot.coverage.currentDay));
  if (!rule) throw new Error('certified_current_supply_rule_missing');
  return {
    snapshotVersion: snapshot.version,
    events: futureEvents(input).map(event => ({ id: event.id, day: eventOffset(input, event), refs: event.refs })),
    laws: snapshot.laws,
    priors: priors.map(toWire),
    populationPrior: certifiedVersionPolicy(snapshot.version).fixedDispatch
      ? FIXED_DISPATCH_COHORT_WEIGHTS : DEFAULT_PERSONAL_COHORT_WEIGHTS,
    dispatch: rule.dispatch,
    shop: [...rule.normalShop, ...(rule.weeklyFixed ?? [])],
    solo: rule.soloDays.flat(),
    cadence: { numerator: String(snapshot.cadence.numerator), denominator: String(snapshot.cadence.denominator) },
    dispatchExpected: DISPATCH_EXPECTED_PIECES.slice(0, priors.length).map(row => row.map(toWire)),
    classes: DISPATCH_CLASSES,
  };
}

function openSource(call: H14Call, budget: WorkBudget, input: BGuardInput, plan: JointSourcePlan): JointSource {
  const { forecastPublication: _publication, ...prepared } = input;
  // The frozen JQS2 reader owns model binding, plan certification, packet validation and ACK ordering.
  // Its signature names the concrete kernel, but it borrows only this streaming interface.
  const stream: SourceStream = {
    budget,
    getPreparedSourceInput: () => prepared,
    withBinaryRequest(read) {
      return call((e, deadline, host) => read({
        memory: e.memory,
        certified_input: e.b_guard_input,
        certified_output_ptr: e.b_guard_output,
        certified_output_len: e.b_guard_h14_output_len,
        certified_joint_version: () => 2,
        certified_joint_begin: () => e.b_guard_h14_joint_begin(deadline, host),
        certified_joint_next: () => e.b_guard_h14_joint_next(deadline, host),
      }));
    },
    ackSourceDate: (day: number) => call((e, deadline, host) => e.b_guard_h14_joint_ack(day, deadline, host), true),
    cleanupSourcePart() { /* The session clears both native owners together. */ },
  };
  return openJointSource(stream as SourceKernel, plan);
}

function fail(reason: string): never {
  if (reason.startsWith('batch_regret_')) throw new CurrentBatchContractError(reason);
  if (isCertifiedPrefixStop(reason) || reason === 'fused_response_limit') throw new CertifiedLimit(reason);
  throw new Error(reason);
}

export function openBGuardH14(call: H14Call, budget: WorkBudget, input: BGuardInput, sid: number,
  priors: readonly Q[], plan: JointSourcePlan, expectedRecurringRate: ExactTriple,
): { endpoints: BatchedEndpoints; source: JointSource } {
  let disposed = false;
  let stats: ApproxDiagnostics = {};
  const batchLimit = input.batchLimit ?? 10;

  function request<T>(payload: string | Uint8Array, run: Operation<number>, consume: (view: DataView) => T): T {
    if (disposed) throw new Error('approx_endpoint_disposed');
    const bytes = typeof payload === 'string' ? encoder.encode(payload) : payload;
    const charge = bytes.byteLength + (typeof payload === 'string' ? payload.length * 2 : 0);
    reserveTargetPayload(budget, charge);
    try {
      const { status, view } = call((e, deadline, host) => {
        const ptr = e.b_guard_input(bytes.byteLength);
        if (!ptr || ptr + bytes.byteLength > e.memory.buffer.byteLength) throw new CertifiedLimit('managed_payload_ceiling');
        new Uint8Array(e.memory.buffer, ptr, bytes.byteLength).set(bytes);
        const status = run(e, deadline, host);
        const length = e.b_guard_h14_output_len(), start = e.b_guard_output();
        if (!start || length < 0 || start + length > e.memory.buffer.byteLength) throw new Error('b_guard_native_output');
        return { status, view: new DataView(e.memory.buffer, start, length) };
      });
      const workspace = 65_536 + view.byteLength * 16;
      reserveTargetPayload(budget, workspace);
      try {
        if (status === 1) fail(decoder.decode(view));
        if (status !== 0) throw new Error('b_guard_h14_status');
        return consume(view);
      } finally { budget.release(workspace); }
    } finally { budget.release(charge); }
  }

  budget.checkNumerical();
  if (sid !== plan.sid) throw new Error('joint_source_model_binding_mismatch');
  request(JSON.stringify({
    model: model(input, priors), sid, stock: input.stock, maxUnits: plan.maxUnits,
    batchLimit, maxSupportPoints: budget.maxSupportPoints,
  }), (e, deadline, host) => e.b_guard_h14_prepare(deadline, host), view => {
    const { recurringRate } = JSON.parse(decoder.decode(view)) as { recurringRate: ExactTriple };
    if (!Array.isArray(recurringRate) || recurringRate.length !== 3 || !expectedRecurringRate.every((rate, k) =>
      rate.numerator === recurringRate[k]?.numerator && rate.denominator === recurringRate[k]?.denominator))
      throw new Error('b_guard_rate_parity_mismatch');
  });
  const source = openSource(call, budget, input, plan);

  function valid(row: Triple): boolean {
    return row.length === 3 && KIT_INDICES.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0 && row[k] <= plan.maxUnits[k]);
  }
  function triples(units: readonly Triple[], regret: boolean): Uint8Array {
    if (!units.length || units.length > FUSED_BATCH_SIZE) fail(regret ? 'batch_regret_input' : 'b_guard_batch_limit');
    const bytes = new Uint8Array(units.length * 12), data = new DataView(bytes.buffer);
    units.forEach((row, i) => {
      if (!valid(row)) fail(regret ? 'batch_regret_units' : 'b_guard_invalid_units');
      for (const k of KIT_INDICES) data.setUint32(i * 12 + k * 4, row[k], true);
    });
    return bytes;
  }

  const endpoints: BatchedEndpoints = {
    withBatch<T>(units: readonly Triple[], consume: (results: readonly EndpointResult[]) => T, evidence: boolean | 'required' = false): T {
      const mode = evidence === 'required' ? 2 : evidence ? 1 : 0;
      return request(triples(units, false), (e, deadline, host) => e.b_guard_h14_prob_batch(units.length, mode, deadline, host), view => {
        const tailAt = 8 + units.length * 24;
        if (view.byteLength < tailAt || view.getUint32(0, true) !== units.length ||
            tailAt + view.getUint32(4, true) !== view.byteLength) throw new Error('b_guard_batch_length');
        const tail = new Uint8Array(view.buffer, view.byteOffset + tailAt, view.byteLength - tailAt);
        const { exactP, stats: diagnostics } = JSON.parse(decoder.decode(tail)) as {
          exactP: (WireQ | null)[]; stats: ApproxDiagnostics;
        };
        if (!Array.isArray(exactP) || exactP.length !== units.length) throw new Error('b_guard_evidence_count');
        // Nested threshold and regret calls can overwrite OUTPUT or grow linear memory.
        const results = units.map((row, i): EndpointResult => {
          const at = 8 + i * 24;
          const estimate = view.getFloat64(at, true), lower = view.getFloat64(at + 8, true), upper = view.getFloat64(at + 16, true);
          if (!(0 <= lower && lower <= estimate && estimate <= upper && upper <= 1)) throw new Error('b_guard_endpoint_probability');
          const exact = exactP[i];
          if (evidence === 'required' && !exact) throw new Error('b_guard_root_evidence_required');
          if (exact) parseBGuardWire(exact, budget.checkNumerical);
          return {
            p: { estimate, lower, upper }, consumed: [ZERO, ZERO, ZERO], mask: 0,
            equalityKey: exact ? `point:${sid}:${row.join(',')}` : null,
            ...(exact ? { exactObjective: { p: exact, b: ZERO_WIRE, c: ZERO_WIRE } } : {}),
          };
        });
        stats = diagnostics;
        if (typeof stats['exactMemoEntries'] === 'number') budget.memoEntries = stats['exactMemoEntries'];
        if (typeof stats['exactTransitions'] === 'number') budget.exactTransitions = stats['exactTransitions'];
        budget.checkNumerical();
        return consume(results);
      });
    },
    solve(units) { return endpoints.withBatch([units], rows => rows[0]!, true); },
    compareProbability(units, threshold) {
      if (!valid(units)) throw new Error('b_guard_invalid_units');
      return request(JSON.stringify({ units, threshold: toWire(threshold) }),
        (e, deadline, host) => e.b_guard_h14_prob_threshold(deadline, host), view => {
          if (view.byteLength !== 4) throw new Error('b_guard_threshold_length');
          const value = view.getInt32(0, true);
          if (value < -1 || value > 1) throw new Error('b_guard_threshold_order');
          return value;
        });
    },
    batchRegrets(units, day, kit, uses, thresholdTicks) {
      if (!Number.isInteger(day) || day < 1 || day > 14 || !Number.isInteger(kit) || kit < 0 || kit > 2 ||
          !Number.isInteger(uses) || uses < 1 || uses > batchLimit ||
          !Number.isInteger(thresholdTicks) || thresholdTicks < 50 || thresholdTicks > 400)
        throw new CurrentBatchContractError('batch_regret_input');
      return request(triples(units, true), (e, deadline, host) =>
        e.b_guard_h14_batch_regret(units.length, day, kit, uses, thresholdTicks, deadline, host), view => {
          if (view.byteLength !== units.length * 20) throw new CurrentBatchContractError('batch_regret_length');
          return units.map((_, i) => {
            const at = i * 20, lower = view.getFloat64(at, true), upper = view.getFloat64(at + 8, true);
            const flag = view.getInt32(at + 16, true);
            if (!(0 <= lower && lower <= upper && upper <= 1) || flag < -1 || flag > 1 ||
                (flag !== 0 && upper < down(thresholdTicks / 10000)) || (flag !== 1 && lower > up(thresholdTicks / 10000)))
              throw new CurrentBatchContractError('batch_regret_row');
            return { lower, upper, above: flag === -1 ? null : flag === 1 };
          });
        });
    },
    diagnostics() { return { ...stats, endpointDisposed: disposed }; },
    dispose() { disposed = true; },
  };
  return { endpoints, source };
}
