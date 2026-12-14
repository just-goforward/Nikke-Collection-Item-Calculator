import { assertCertifiedForecastIdentity, sameCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import { add, cmp, fromBinary64, ONE, q, toNumber, ZERO, type Q } from '../../shared/certifiedRational.ts';
import { isCertifiedEventClaimable } from '../../shared/certifiedSupply.ts';
import { CAPS, encode, KIT_INDICES, minPositiveUses, TERMINAL, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget } from '../certified/types.ts';
import { CERTIFIED_RESPONSE_PAYLOAD_CEILING, CERTIFIED_RUNTIME_PAYLOAD_CEILING } from '../certifiedRuntime/protocol.ts';
import { scanServiceJson, type ServiceH14Admission } from '../serviceH14/admission.ts';
import { complementBound, ENDPOINT_PRUNE_BUDGET } from '../serviceH14/aggregate.ts';
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from '../serviceH14/deadline.ts';
import { down, up } from '../serviceH14/numeric.ts';
import { isCertifiedPrefixStop } from '../serviceH14/source.ts';
import { assertJointSourceCertificate, certifyJointSourcePlan } from '../serviceH14/sourcePlan.ts';
import type { Bound, JointDatePlan, JointSourcePlan } from '../serviceH14/types.ts';
import { compute1DMarginalBounds } from './earlyCertification.ts';
import {
  assessProbabilityAccuracy, bGuardCurrentDate, classifyProbabilityOnlyH14, classifyProbabilityPrefixH14,
  computeWBound, isCertifiedEarlyDecision, parseBGuardWire,
} from './h14Probability.ts';
import { assertBGuardProfile } from './profile.ts';
import {
  B_GUARD_NUMERICAL_CONTRACT, type BGuardCurrent, type BGuardEarlyCertification, type BGuardH14Date,
  type BGuardInput, type BGuardOutput, type BGuardRequest,
} from './types.ts';

const VALIDATION_SCRATCH = 8 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

function requireThat(condition: unknown, part: string): asserts condition {
  if (!condition) throw new Error(`b_guard_binding_${part}`);
}

function keys(value: unknown, required: readonly string[], optional: readonly string[] = []): void {
  requireThat(value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype, 'object');
  const names = Reflect.ownKeys(value);
  requireThat(names.length <= required.length + optional.length && required.every(k => Object.hasOwn(value, k)), 'keys');
  for (const name of names) {
    requireThat(typeof name === 'string' && (required.includes(name) || optional.includes(name)), 'key');
    const property = Object.getOwnPropertyDescriptor(value, name);
    requireThat(property?.enumerable && 'value' in property && property.value !== undefined, 'property');
  }
}

// Both operands are bounded data trees. Compare scalar bits without depending on object insertion order.
function same(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
  const fields = Object.keys(expected);
  return Object.keys(actual).length === fields.length && fields.every(k => Object.hasOwn(actual, k) &&
    same(Reflect.get(actual, k), Reflect.get(expected, k)));
}

function hash(value: unknown): boolean {
  return typeof value === 'string' && HASH.test(value);
}

export class BGuardAuditBudgetError extends Error {
  constructor() { super('b_guard_audit_workspace'); this.name = 'BGuardAuditBudgetError'; }
}

export function sameBGuardCurrent(a: BGuardCurrent | null, b: BGuardCurrent | null): boolean {
  return !!a && !!b && same(a, b);
}

function validateCurrent(current: BGuardCurrent, input: BGuardInput, sid: number, check: () => void): Q {
  keys(current, ['status', 'kit', 'optimalActionMask', 'uses', 'pieces', 'value', 'certification', 'h7Applied']);
  requireThat(current.certification === 'b_guard_exact_rational_v1' && current.h7Applied === false &&
    ['use_certified', 'complete', 'preserve'].includes(current.status), 'current_status');
  const terminal = sid === TERMINAL;
  requireThat((current.status === 'complete') === terminal, 'current_terminal');
  const { optimalActionMask: mask, uses, pieces, value } = current;
  requireThat(Number.isSafeInteger(mask) && mask >= 0 && mask <= 7 && Number.isSafeInteger(uses) && uses >= 0 &&
    uses <= (input.batchLimit ?? 10) && pieces === 10 * uses, 'current_batch');
  keys(value, ['successP', 'expectedTotalConsumptionC', 'depletionRiskD', 'expectedConsumed', 'depletionByColor', 'display']);
  requireThat(Array.isArray(value.expectedConsumed) && value.expectedConsumed.length === 3 &&
    Array.isArray(value.depletionByColor) && value.depletionByColor.length === 3, 'current_colours');
  const p = parseBGuardWire(value.successP, check);
  const c = parseBGuardWire(value.expectedTotalConsumptionC, check);
  const d = parseBGuardWire(value.depletionRiskD, check);
  requireThat(cmp(p, ONE) <= 0 && cmp(d, ONE) <= 0, 'current_probability');
  const kit = ['blue', 'purple', 'yellow'].indexOf(current.kit ?? '');
  if (current.status === 'use_certified') {
    requireThat(kit >= 0 && (mask & (1 << kit)) !== 0 && uses > 0 && pieces <= input.stock[kit]! && p.n > 0n,
      'current_action');
  } else {
    requireThat(current.kit === null && mask === 0 && uses === 0 && c.n === 0n && d.n === 0n &&
      cmp(p, terminal ? ONE : ZERO) === 0, 'current_stopped');
  }
  let total = ZERO, sumRisk = ZERO;
  for (const k of KIT_INDICES) {
    const consumed = parseBGuardWire(value.expectedConsumed[k], check);
    const depletion = parseBGuardWire(value.depletionByColor[k], check);
    const cap = Math.min(CAPS[sid as StateId][k], Math.floor(input.stock[k] / 10));
    requireThat(cmp(consumed, q(10 * cap)) <= 0 && (kit !== k || cmp(consumed, q(10)) >= 0), 'current_consumption');
    requireThat(cmp(depletion, d) <= 0 && (input.stock[k] >= 10 || (depletion.n === 0n && !(mask & (1 << k)))),
      'current_depletion');
    total = add(total, consumed);
    sumRisk = add(sumRisk, depletion);
  }
  requireThat(cmp(total, c) === 0 && cmp(sumRisk, d) >= 0, 'current_algebra');
  requireThat(same(value.display, { successP: toNumber(p), expectedTotalConsumptionC: toNumber(c), depletionRiskD: toNumber(d) }),
    'current_display');
  return p;
}

function probability(value: Bound): void {
  keys(value, ['estimate', 'lower', 'upper']);
  requireThat(typeof value.lower === 'number' && typeof value.estimate === 'number' && typeof value.upper === 'number' &&
    0 <= value.lower && value.lower <= value.estimate && value.estimate <= value.upper && value.upper <= 1, 'probability');
}

function validateFuture(record: BGuardH14Date, date: JointDatePlan, sid: number, p0: Q, check: () => void): void {
  keys(record, ['day', 'prefixKey', 'equalityKey', 'p', 'w', 'risk'], ['exactP']);
  requireThat(record.day === date.day && record.prefixKey === date.prefixKey, 'date');
  probability(record.p);
  let exact: Q | undefined;
  const risk = record.risk;
  keys(risk, ['meanSuccessP', 'insufficientGainMass', 'noFurtherWaitCertifiedMass', 'renewedWaitUpperBound']);
  probability(risk.insufficientGainMass);
  probability(risk.noFurtherWaitCertifiedMass);
  requireThat(same(risk.meanSuccessP, record.p) &&
    same(risk.renewedWaitUpperBound, complementBound(risk.noFurtherWaitCertifiedMass)), 'risk');
  const constant = date.minUnits.every((n, k) => n === date.maxUnits[k]);
  requireThat(record.equalityKey === null || (constant && record.equalityKey === `point:${sid}:${date.minUnits.join(',')}`),
    'equality_key');
  if (constant) {
    requireThat(record.exactP !== undefined, 'exact_missing');
    exact = parseBGuardWire(record.exactP, check);
    requireThat(cmp(fromBinary64(record.p.lower), exact) <= 0 && cmp(fromBinary64(record.p.upper), exact) >= 0,
      'exact_interval');
    const low = cmp(exact, add(p0, q(date.day + 2, 400))) <= 0 ? 1 : 0;
    const high = cmp(exact, q(397, 400)) >= 0 ? 1 : 0;
    requireThat(risk.insufficientGainMass.lower === low && risk.insufficientGainMass.upper === low &&
      risk.noFurtherWaitCertifiedMass.lower === high && risk.noFurtherWaitCertifiedMass.upper === high, 'exact_risk');
  } else {
    requireThat(record.exactP === undefined, 'exact_scope');
    const slack = Math.min(1, down(date.sourceL1Upper + ENDPOINT_PRUNE_BUDGET));
    for (const channel of [record.p, risk.insufficientGainMass, risk.noFurtherWaitCertifiedMass])
      requireThat(up(channel.upper - channel.lower) >= slack, 'source_error_underreported');
  }
  requireThat(same(record.w, computeWBound(record.p, p0, date.day, exact)), 'w');
}

export function bGuardClaimRequired(input: BGuardInput, admission: ServiceH14Admission, check: () => void): boolean {
  if (admission.conditionalUntil !== undefined) return false;
  const claimable = new Set<string>();
  for (const event of input.snapshot.events) {
    check();
    if (isCertifiedEventClaimable(input.snapshot, event, input.asOf)) claimable.add(event.id);
  }
  if (input.receivedEventIds !== undefined) {
    if (!Array.isArray(input.receivedEventIds)) throw new Error('b_guard_invalid_received_event_ids');
    for (const id of input.receivedEventIds) if (!claimable.delete(id)) throw new Error('b_guard_invalid_received_event_ids');
  }
  return claimable.size > 0;
}

function validateEarlyCertification(
  early: BGuardEarlyCertification,
  records: readonly BGuardH14Date[],
  current: BGuardCurrent,
  p0: Q,
  sid: number,
  plan: JointSourcePlan,
  priors: readonly Q[],
  audit: CertifiedEvidenceBudget,
): void {
  requireThat(early !== null && typeof early === 'object' && Object.getPrototypeOf(early) === Object.prototype, 'early_object');
  const kind = (early as { kind?: unknown }).kind;
  requireThat(
    kind === 'terminal_complete' || kind === 'p0_ceiling' || kind === 'zero_gain_support' ||
    kind === 'unreachable_support' || kind === 'online_tail_bound' || kind === 'marginal_1d_envelope',
    'early_kind',
  );
  if (kind === 'marginal_1d_envelope') keys(early, ['kind', 'certifiedThrough', 'futurePBounds']);
  else keys(early, ['kind', 'certifiedThrough']);
  const through = early.certifiedThrough;
  requireThat(Number.isSafeInteger(through) && through >= 0 && through <= 13 && through === records.length - 1, 'early_day');
  if (early.kind === 'terminal_complete') {
    requireThat(through === 0 && sid === TERMINAL && current.status === 'complete', 'early_terminal');
  } else if (early.kind === 'p0_ceiling') {
    requireThat(through === 0 && cmp(p0, q(397, 400)) >= 0, 'early_p0_ceiling');
  } else if (early.kind === 'zero_gain_support') {
    const d0 = plan.dates[0], d14 = plan.dates[14];
    requireThat(through === 0 && !!d0 && !!d14 &&
      KIT_INDICES.every(k => d14.minUnits[k] === d0.minUnits[k] && d14.maxUnits[k] === d0.minUnits[k]), 'early_zero_gain');
  } else if (early.kind === 'unreachable_support') {
    const d14 = plan.dates[14];
    requireThat(through === 0 && sid !== TERMINAL && !!d14 &&
      d14.maxUnits[0] + d14.maxUnits[1] + d14.maxUnits[2] < minPositiveUses(sid), 'early_unreachable');
  } else if (early.kind === 'online_tail_bound') {
    requireThat(through >= 1 && through <= 13, 'early_online_day');
  } else {
    requireThat(Array.isArray(early.futurePBounds) && early.futurePBounds.length === 14 - through, 'early_marginal_length');
    for (let i = 0; i < early.futurePBounds.length; i++) {
      const row = early.futurePBounds[i]!;
      keys(row, ['day', 'lower', 'upper']);
      requireThat(row.day === through + 1 + i && typeof row.lower === 'number' && typeof row.upper === 'number' &&
        0 <= row.lower && row.lower <= row.upper && row.upper <= 1, 'early_marginal_bound');
    }
    audit.release(VALIDATION_SCRATCH);
    const expected = compute1DMarginalBounds(plan, priors, sid, p0, audit);
    audit.reserve(VALIDATION_SCRATCH);
    requireThat(expected !== null && same(early.futurePBounds, expected.slice(through)), 'early_marginal_mismatch');
  }
  requireThat(isCertifiedEarlyDecision(classifyProbabilityOnlyH14(records, current, null, early)), 'early_uncertified');
}

function validateScope(output: BGuardOutput, input: BGuardInput, admission: ServiceH14Admission,
  mode: 'current' | 'final', check: () => void): void {
  const conditional = admission.conditionalUntil !== undefined, legacy = admission.legacyLeaseUntil !== undefined;
  requireThat(conditional === (input.previewJoint !== undefined) && legacy === (input.legacyD0 !== undefined), 'admission_scope');
  const claim = bGuardClaimRequired(input, admission, check);
  const healthy = conditional || (input.snapshot.sourceStatus === 'healthy' && input.snapshot.warnings.length === 0);
  const covered = conditional || input.snapshot.coverage.future.complete;
  const { current, status, records, reason, earlyCertification } = output;
  requireThat(mode === 'current' || mode === 'final', 'mode');
  if (mode === 'current') requireThat(records.length === (current ? 1 : 0) && output.prefixDecision === undefined &&
    earlyCertification === undefined && status === 'incomplete', 'current_mode');
  if (current === null) requireThat(status === 'incomplete' || status === 'error', 'empty_status');
  else if (status !== 'error') {
    if (claim) requireThat(status === 'claim_required', 'claim_gate');
    else if (legacy || !healthy) requireThat(status === 'withheld', 'withheld_gate');
    else requireThat(status !== 'withheld' && status !== 'claim_required', 'unexpected_gate');
  }
  if (legacy) requireThat(mode === 'final' && input.computeWaiting === false && input.computeMinimumWait === false,
    'legacy_scope');
  if (records.length > 1) requireThat(!legacy && !claim && healthy && covered && input.computeWaiting !== false, 'future_scope');
  if (earlyCertification !== undefined) {
    requireThat(mode === 'final' && !legacy && !claim && healthy && covered && input.computeWaiting !== false &&
      status === 'complete' && reason === null && output.prefixDecision === undefined, 'early_scope');
  }
  if (isCertifiedPrefixStop(reason)) requireThat(status === 'incomplete', 'resource_status');
  const fullHorizon = records.length === 15 ||
    (earlyCertification !== undefined && records.length >= 1 && records.length <= 14 &&
      earlyCertification.certifiedThrough === records.length - 1);
  requireThat((status === 'complete') === (mode === 'final' && fullHorizon && output.accuracy.practical &&
    reason === null), 'completion');
  if (output.prefixDecision !== undefined) {
    requireThat(mode === 'final' && status === 'incomplete' && isCertifiedPrefixStop(reason) && records.length >= 2 &&
      records.length < 15 && same(output.prefixDecision, classifyProbabilityPrefixH14(records, current, reason)), 'prefix_decision');
  }
}

export function assertBGuardOutput(output: BGuardOutput, request: BGuardRequest, admission: ServiceH14Admission,
  mode: 'current' | 'final', budget: CertifiedEvidenceBudget): void {
  let reserved = 0, refused = 0;
  const check = () => {
    budget.check();
    if (Date.now() >= request.deadlineAt) throw new ServiceH14DeadlineError('b_guard_binding_original_deadline');
  };
  const audit: CertifiedEvidenceBudget = {
    check,
    reserve(bytes) {
      try { budget.reserve(bytes); }
      catch (error) { refused = bytes; throw error; }
      reserved += bytes;
      if (reserved > CERTIFIED_RUNTIME_PAYLOAD_CEILING) throw new BGuardAuditBudgetError();
    },
    release(bytes) {
      // Spectral and certificate helpers release attempted reservations in finally.
      bytes -= refused;
      refused = 0;
      reserved -= bytes;
      if (bytes) budget.release(bytes);
    },
  };
  try {
    budget.check();
    audit.reserve(VALIDATION_SCRATCH + 512 * 1024);
    keys(request, ['type', 'id', 'generation', 'sessionId', 'input', 'inputSha256', 'forecastIdentity', 'profile', 'deadlineAt']);
    requireThat(request.type === 'calculate' && Number.isSafeInteger(request.id) && request.id > 0 &&
      Number.isSafeInteger(request.generation) && request.generation > 0 && typeof request.sessionId === 'string' &&
      request.sessionId.length > 0 && request.sessionId.length <= 256 && Number.isFinite(request.deadlineAt), 'request');
    check();
    assertBGuardProfile(request.profile);
    keys(request.forecastIdentity, ['forecastId', 'snapshotRevision', 'sourceHash', 'snapshotHash']);
    requireThat(hash(request.inputSha256) && request.inputSha256 === admission.inputSha256 &&
      sameCertifiedForecastIdentity(assertCertifiedForecastIdentity(request.forecastIdentity), admission.forecastIdentity),
      'admitted_request');
    scanServiceJson(output, check, CERTIFIED_RESPONSE_PAYLOAD_CEILING);
    keys(output, ['schemaVersion', 'numericalContract', 'profile', 'inputSha256', 'forecastIdentity', 'request', 'current',
      'status', 'elapsedMs', 'records', 'accuracy', 'decision', 'diagnostics', 'reason'],
    ['certificate', 'sourceCertificate', 'prefixDecision', 'earlyCertification']);
    requireThat(output.schemaVersion === 1 && output.numericalContract === B_GUARD_NUMERICAL_CONTRACT &&
      same(output.profile, request.profile), 'contract');
    requireThat(output.inputSha256 === admission.inputSha256 &&
      sameCertifiedForecastIdentity(assertCertifiedForecastIdentity(output.forecastIdentity), admission.forecastIdentity) &&
      same(output.request, { id: request.id, generation: request.generation, sessionId: request.sessionId }), 'identity');
    requireThat(['complete', 'incomplete', 'withheld', 'claim_required', 'error'].includes(output.status) &&
      (output.reason === null || (typeof output.reason === 'string' && output.reason.length > 0 && output.reason.length <= 1024)) &&
      Number.isFinite(output.elapsedMs) && output.elapsedMs >= 0 && output.elapsedMs <= serviceH14DeadlineMs(request.input), 'status');
    requireThat(output.diagnostics !== null && typeof output.diagnostics === 'object' && !Array.isArray(output.diagnostics) &&
      Object.values(output.diagnostics).every(v => v === null || typeof v === 'string' || typeof v === 'boolean' ||
        Number.isFinite(v)), 'diagnostics');
    const { records, current } = output, { plan } = admission;
    requireThat(Array.isArray(records) && records.length <= 15 && (current === null) === (records.length === 0), 'records');
    if (current === null) {
      requireThat(output.certificate === undefined && output.sourceCertificate === undefined &&
        output.earlyCertification === undefined, 'empty_certificate');
    } else {
      const { input } = request, sid = encode(input.grade, input.level, input.exp);
      requireThat(plan.sid === sid && plan.stock.every((n, k) => n === input.stock[k]), 'plan');
      const p0 = validateCurrent(current, input, sid, check);
      requireThat(same(records[0], bGuardCurrentDate(current, p0, plan.dates[0]!.prefixKey)), 'current_d0');
      if (records.length > 1) {
        requireThat(records.length <= plan.dates.length && !input.legacyD0, 'plan_horizon');
        audit.release(VALIDATION_SCRATCH);
        certifyJointSourcePlan(plan, admission.priors, audit);
        audit.reserve(VALIDATION_SCRATCH);
      }
      for (let day = 1; day < records.length; day++) {
        check();
        requireThat(plan.dates[day]?.day === day, 'plan_sequence');
        validateFuture(records[day]!, plan.dates[day]!, sid, p0, check);
      }
      assertJointSourceCertificate(output.sourceCertificate, plan, records.length - 1, audit);
      if (output.certificate !== undefined) requireThat(same(output.certificate, {
        kind: 'deterministic', sourceL1UpperByDay: records.map(r => plan.dates[r.day]!.sourceL1Upper),
        endpointPruningBudget: ENDPOINT_PRUNE_BUDGET, endpointRelativeBound: 2e-13,
      }), 'certificate');
      if (output.earlyCertification !== undefined) {
        validateEarlyCertification(output.earlyCertification, records, current, p0, sid, plan, admission.priors, audit);
      }
    }
    requireThat(same(output.accuracy, assessProbabilityAccuracy(records)), 'accuracy');
    requireThat(same(output.decision, classifyProbabilityOnlyH14(records, current, output.reason, output.earlyCertification)), 'decision');
    validateScope(output, request.input, admission, mode, check);
    check();
  } finally {
    if (reserved) budget.release(reserved);
  }
}
