import { assertCertifiedForecastIdentity, sameCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import { add, cmp, fromBinary64, mul, ONE, q, sub, toNumber, ZERO, type Q } from '../../shared/certifiedRational.ts';
import { isCertifiedEventClaimable } from '../../shared/certifiedSupply.ts';
import { CAPS, encode, KIT_INDICES, minPositiveUses, TERMINAL, type KitIndex, type StateId } from '../certified/game.ts';
import type { CertifiedEvidenceBudget } from '../certified/types.ts';
import { CERTIFIED_RESPONSE_PAYLOAD_CEILING, CERTIFIED_RUNTIME_PAYLOAD_CEILING } from '../certifiedRuntime/protocol.ts';
import { AdaptiveSourceUnavailable, createAdaptiveSource } from '../serviceH14/adaptiveSource.ts';
import { scanServiceJson, type ServiceH14Admission } from '../serviceH14/admission.ts';
import { complementBound, ENDPOINT_PRUNE_BUDGET } from '../serviceH14/aggregate.ts';
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from '../serviceH14/deadline.ts';
import { down, up } from '../serviceH14/numeric.ts';
import { isCertifiedPrefixStop } from '../serviceH14/source.ts';
import { assertJointSourceCertificate, certifyJointSourcePlan } from '../serviceH14/sourcePlan.ts';
import type { AdaptiveDecision, Bound, JointDatePlan, JointSourcePlan } from '../serviceH14/types.ts';
import {
  bGuardAdaptiveDecision, bGuardAdaptivePrefixDecision, buildAdaptiveTollSchedule, buildForcedBatchPath,
  exchangeCanTighten, guaranteedCurrentBatch, isCertifiedEarlyAdaptive, type BGuardShiftMemo,
} from './adaptiveDecision.ts';
import type { BGuardAuditWorkRequest, BGuardAuditWorkResponse, BGuardCertifiedPlanPatch } from './auditWorkerHandler.ts';
import { compute1DMarginalBounds } from './earlyCertification.ts';
import { depletionCandidate } from './shiftedBatch.ts';
import {
  assessProbabilityAccuracy, bGuardCurrentDate, classifyProbabilityOnlyH14, classifyProbabilityPrefixH14,
  computeWBound, isCertifiedEarlyDecision, parseBGuardWire,
} from './h14Probability.ts';
import { assertBGuardProfile } from './profile.ts';
import type { RescueLowerWitness } from './rescueWitness.ts';
import {
  B_GUARD_NUMERICAL_CONTRACT, type BGuardCurrent, type BGuardEarlyCertification, type BGuardFuturePBound,
  type BGuardH14Date, type BGuardInput, type BGuardOutput, type BGuardRequest,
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

function assertBatchSourceWidth(value: Bound, sourceL1Upper: number): void {
  const slack = Math.min(1, down(sourceL1Upper + ENDPOINT_PRUNE_BUDGET));
  requireThat(slack === 1 ? value.lower === 0 && value.upper === 1 : up(value.upper - value.lower) >= slack, 'batch_source_error');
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

function validateFuture(
  record: BGuardH14Date,
  date: JointDatePlan,
  sid: number,
  p0: Q,
  current: BGuardCurrent,
  check: () => void,
): void {
  keys(record, ['day', 'prefixKey', 'equalityKey', 'p', 'w', 'risk'], ['exactP', 'batchEvidence']);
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
  requireThat((record.batchEvidence !== undefined) === (current.status === 'use_certified'), 'batch_scope');
  if (record.batchEvidence !== undefined) {
    const b = record.batchEvidence;
    keys(b, ['thresholdTicks', 'day', 'prefixKey', 'kit', 'uses', 'mean', 'mass']);
    requireThat(b.thresholdTicks === date.thresholdTicks, 'batch_threshold');
    requireThat(b.day === date.day && b.prefixKey === record.prefixKey, 'batch_date');
    requireThat(b.kit === current.kit && b.uses === current.uses, 'batch_action');
    probability(b.mean);
    probability(b.mass);
    assertBatchSourceWidth(b.mean, date.sourceL1Upper);
    assertBatchSourceWidth(b.mass, date.sourceL1Upper);
    const h = q(b.thresholdTicks, 10000);
    requireThat(
      cmp(fromBinary64(b.mean.lower), sub(fromBinary64(record.p.upper), p0)) <= 0 &&
      cmp(mul(h, fromBinary64(b.mass.lower)), fromBinary64(b.mean.upper)) <= 0 &&
      cmp(fromBinary64(b.mean.lower), add(h, mul(sub(ONE, h), fromBinary64(b.mass.upper)))) <= 0,
      'batch_consistency',
    );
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
  expectedAdaptive: AdaptiveDecision | undefined,
  audit: CertifiedEvidenceBudget,
  precomputedMarginalBounds?: BGuardFuturePBound[] | null,
): void {
  requireThat(early !== null && typeof early === 'object' && Object.getPrototypeOf(early) === Object.prototype, 'early_object');
  const kind = (early as { kind?: unknown }).kind;
  requireThat(
    kind === 'terminal_complete' || kind === 'p0_ceiling' || kind === 'zero_gain_support' ||
    kind === 'unreachable_support' || kind === 'adaptive_d0_bound' || kind === 'online_tail_bound' ||
    kind === 'marginal_1d_envelope',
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
  } else if (early.kind === 'adaptive_d0_bound') {
    requireThat(through === 0 && expectedAdaptive !== undefined, 'early_adaptive_d0');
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
    let expected: BGuardFuturePBound[] | null;
    if (precomputedMarginalBounds !== undefined) {
      expected = precomputedMarginalBounds;
    } else {
      audit.release(VALIDATION_SCRATCH);
      expected = compute1DMarginalBounds(plan, priors, sid, p0, audit);
      audit.reserve(VALIDATION_SCRATCH);
    }
    requireThat(expected !== null && same(early.futurePBounds, expected.slice(through)), 'early_marginal_mismatch');
  }
  requireThat(
    expectedAdaptive !== undefined
      ? isCertifiedEarlyAdaptive(expectedAdaptive, current)
      : isCertifiedEarlyDecision(classifyProbabilityOnlyH14(records, current, null, early)),
    'early_uncertified',
  );
}

function validateScope(output: BGuardOutput, input: BGuardInput, admission: ServiceH14Admission,
  mode: 'current' | 'final', expectedPrefix: BGuardOutput['prefixDecision'], check: () => void): void {
  const conditional = admission.conditionalUntil !== undefined, legacy = admission.legacyLeaseUntil !== undefined;
  requireThat(conditional === (input.previewJoint !== undefined) && legacy === (input.legacyD0 !== undefined), 'admission_scope');
  const claim = bGuardClaimRequired(input, admission, check);
  const healthy = conditional || (input.snapshot.sourceStatus === 'healthy' && input.snapshot.warnings.length === 0);
  const covered = conditional || input.snapshot.coverage.future.complete;
  const { current, status, records, reason, earlyCertification } = output;
  requireThat(mode === 'current' || mode === 'final', 'mode');
  if (mode === 'current') requireThat(records.length === (current ? 1 : 0) && output.prefixDecision === undefined &&
    earlyCertification === undefined && output.adaptive === undefined && !Object.hasOwn(output.diagnostics, 'portableToll') &&
    status === 'incomplete', 'current_mode');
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
      records.length < 15 && expectedPrefix !== undefined && same(output.prefixDecision, expectedPrefix), 'prefix_decision');
  }
}

export type BGuardAuditPrecomputed = {
  certifiedPlan?: BGuardCertifiedPlanPatch;
  rescueCache?: Map<string, RescueLowerWitness | null>;
  exchangeCache?: Map<number, number>;
  marginalBounds?: BGuardFuturePBound[] | null;
  shiftMemo?: BGuardShiftMemo;
};

export type BGuardAuditMathPlan = {
  rescueKey: string | null;
  request: Omit<BGuardAuditWorkRequest, 'id' | 'maxManagedPayloadBytes'>;
};

function createAuditBudget(budget: CertifiedEvidenceBudget, deadlineAt: number) {
  let reserved = 0, refused = 0;
  const check = () => {
    budget.check();
    if (Date.now() >= deadlineAt) throw new ServiceH14DeadlineError('b_guard_binding_original_deadline');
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
      // Spectral, adaptive-source, and certificate helpers release attempted reservations in finally/catch.
      bytes -= refused;
      refused = 0;
      reserved -= bytes;
      if (bytes) budget.release(bytes);
    },
  };
  const cleanup = () => {
    if (reserved) {
      const remaining = reserved;
      reserved = 0;
      budget.release(remaining);
    }
  };
  return { audit, check, cleanup };
}

export function prepareBGuardAuditMath(
  output: BGuardOutput,
  request: BGuardRequest,
  admission: ServiceH14Admission,
  mode: 'current' | 'final',
  budget: CertifiedEvidenceBudget,
): BGuardAuditMathPlan | null {
  if (mode !== 'final' || !output || typeof output !== 'object') return null;
  const { current, records } = output;
  if (!current || typeof current !== 'object' || !Array.isArray(records) || records.length < 1 || records.length > 15) {
    return null;
  }
  const { audit, check, cleanup } = createAuditBudget(budget, request.deadlineAt);
  try {
    const { input } = request;
    const sid = encode(input.grade, input.level, input.exp) as StateId;
    let p0: Q;
    try {
      p0 = validateCurrent(current, input, sid, check);
    } catch {
      return null;
    }
    let accuracy: ReturnType<typeof assessProbabilityAccuracy>;
    try {
      accuracy = assessProbabilityAccuracy(records);
    } catch {
      return null;
    }
    const needCertifyPlan = records.length > 1 && records.length <= admission.plan.dates.length &&
      !input.legacyD0 && !admission.plan.spectralCertified;
    const ready = output.status === 'complete' && output.reason === null && accuracy.practical &&
      (records.length === 15 || (output.earlyCertification !== undefined && records.length >= 1 && records.length <= 14 &&
        output.earlyCertification.certifiedThrough === records.length - 1));
    const prefixHorizon = records.length - 1;
    const prefix = !ready && output.prefixDecision !== undefined && isCertifiedPrefixStop(output.reason) &&
      prefixHorizon >= 1 && prefixHorizon < 14;
    if (!ready && !prefix && !needCertifyPlan) return null;

    const horizon = ready ? 14 : Math.max(1, prefixHorizon);
    const needMarginalBounds = ready && output.earlyCertification?.kind === 'marginal_1d_envelope';
    const lastLevel = input.grade === 'SR' && input.level === 14;
    let firstDay: number | null = null;
    let tollHiByDay: number[] | null = null;
    let curKit: KitIndex | null = null;
    let batchPath: BGuardAuditWorkRequest['batchPath'] = [];
    let rescueKey: string | null = null;
    let needRescue = false;
    let needExchange = false;
    let shiftSchedule: BGuardAuditWorkRequest['shiftSchedule'];

    if ((ready || prefix) && current.status !== 'complete' && input.stock.some(p => p >= 10)) {
      let source: ReturnType<typeof createAdaptiveSource> | undefined;
      try {
        source = createAdaptiveSource(input, admission, audit, horizon);
      } catch (error) {
        if (!(error instanceof AdaptiveSourceUnavailable)) throw error;
      }
      if (source) {
        try {
          if (source.epochs[0]) {
            const schedule = buildAdaptiveTollSchedule(Date.parse(input.asOf), source.epochs, horizon);
            firstDay = schedule.firstDay;
            tollHiByDay = schedule.tollHiByDay;
            const forced = buildForcedBatchPath(sid, input.exp, input.stock, current, input.batchLimit);
            curKit = forced.curKitIndex;
            batchPath = forced.batchPath;
            if (ready && (!output.earlyCertification || output.earlyCertification.kind === 'adaptive_d0_bound') &&
                ((sid >= 450 && sid < 570) || depletionCandidate(sid, p0)) &&
                curKit !== null && batchPath.length === current.uses) {
              shiftSchedule = {
                openingOnly: records.length === 1 && output.earlyCertification?.kind === 'adaptive_d0_bound',
                asOfMs: Date.parse(input.asOf), epochs: source.epochs, opening: records[0]!,
              };
            }
            // The calendar-only proof runs directly in the final validator.
            // This is just a scheduling hint. A bad hint still requires all
            // missing work and cannot authorize any action.
            const maybeCalendar = ready && output.earlyCertification?.kind === 'adaptive_d0_bound' &&
              ((sid >= 100 && sid < 150 && input.stock[0] < 10 && input.stock[1] < 10 &&
                output.adaptive?.actionable === 'wait') ||
               ((sid === 0 || sid === 150) && current.status === 'preserve' &&
                input.stock[0] >= 10 && input.stock[0] < 20 && input.stock[1] < 10 && input.stock[2] < 10 &&
                output.adaptive?.actionable === 'no_material_wait'));
            const guaranteed = ready && guaranteedCurrentBatch(output.earlyCertification, current, p0, curKit, batchPath.length);
            if (!lastLevel && !maybeCalendar && !guaranteed) {
              needRescue = true;
              rescueKey = `${horizon}:${firstDay}:${curKit ?? 'none'}:${batchPath.length}`;
              const adaptiveHint = ready ? output.adaptive : output.prefixDecision?.adaptive;
              const upperHint = adaptiveHint && typeof adaptiveHint === 'object' && adaptiveHint.delta &&
                typeof adaptiveHint.delta.upper === 'number' ? adaptiveHint.delta.upper : null;
              // This hint only schedules work. Final validation recomputes every missing bound.
              needExchange = upperHint === null || exchangeCanTighten(sid, upperHint);
            }
          }
        } finally {
          source.release();
        }
      }
    }

    if (!needCertifyPlan && !needRescue && !needExchange && !needMarginalBounds) return null;
    return {
      rescueKey,
      request: {
        type: 'auditMath',
        deadlineAt: request.deadlineAt,
        sid,
        stock: input.stock,
        plan: admission.plan,
        priors: admission.priors,
        p0,
        horizon,
        firstDay,
        tollHiByDay,
        curKit,
        batchPath,
        needCertifyPlan,
        needRescue,
        needExchange,
        needMarginalBounds,
        ...(shiftSchedule ? { shiftSchedule } : {}),
      },
    };
  } finally {
    cleanup();
  }
}

export function validateBGuardAuditMathResponse(
  plan: BGuardAuditMathPlan,
  expectedId: number,
  response: BGuardAuditWorkResponse,
  maxManagedPayloadBytes: number,
): BGuardAuditPrecomputed {
  if (!response || typeof response !== 'object' || response.id !== expectedId) {
    throw new Error('b_guard_audit_worker_response');
  }
  if (response.type === 'auditMathError') {
    if (response.code === 'deadline') throw new ServiceH14DeadlineError(response.message || 'b_guard_binding_original_deadline');
    if (response.code === 'memory') throw new BGuardAuditBudgetError();
    throw new Error(response.message || 'b_guard_audit_worker_error');
  }
  if (response.type !== 'auditMathResult' || !Number.isSafeInteger(response.peakBytes) || response.peakBytes < 0) {
    throw new Error('b_guard_audit_worker_response');
  }
  if (response.peakBytes > maxManagedPayloadBytes) throw new BGuardAuditBudgetError();

  const out: BGuardAuditPrecomputed = {};
  if (plan.request.needCertifyPlan) {
    const patch = response.certifiedPlan;
    if (!patch || typeof patch !== 'object' || !patch.hostWork || typeof patch.hostWork !== 'object' ||
      !Array.isArray(patch.days) || patch.days.length !== 14) {
      throw new Error('b_guard_audit_worker_plan');
    }
    const { hostScalarOps, hostStateVisits, hostIntegerOps } = patch.hostWork;
    if (!Number.isSafeInteger(hostScalarOps) || hostScalarOps < 0 ||
      !Number.isSafeInteger(hostStateVisits) || hostStateVisits < 0 ||
      !Number.isSafeInteger(hostIntegerOps) || hostIntegerOps < 0 ||
      !Number.isSafeInteger(patch.hostPerformedWork) ||
      patch.hostPerformedWork !== hostScalarOps + hostStateVisits + hostIntegerOps) {
      throw new Error('b_guard_audit_worker_plan');
    }
    const cohortCount = plan.request.plan.cohortCount;
    for (let i = 0; i < 14; i++) {
      const d = patch.days[i];
      if (!d || typeof d !== 'object' || d.day !== i + 1 ||
        !Array.isArray(d.window) || d.window.length !== 3 ||
        !Number.isSafeInteger(d.window[0]) || !Number.isSafeInteger(d.window[1]) || !Number.isSafeInteger(d.window[2]) ||
        typeof d.sourceL1Upper !== 'number' || !Number.isFinite(d.sourceL1Upper) ||
        d.sourceL1Upper < 0 || d.sourceL1Upper > 2 ||
        (d.positiveZeroKitCohort !== null &&
          (!Number.isSafeInteger(d.positiveZeroKitCohort) || d.positiveZeroKitCohort < 0 ||
            d.positiveZeroKitCohort >= cohortCount))) {
        throw new Error('b_guard_audit_worker_plan');
      }
    }
    out.certifiedPlan = patch;
  }
  if (plan.request.needRescue && plan.rescueKey !== null) {
    const rescue = response.rescue;
    if (rescue !== null) {
      if (!rescue || typeof rescue !== 'object' || !Array.isArray(rescue.firstLower) || rescue.firstLower.length !== 3 ||
        !Array.isArray(rescue.batchLower) || rescue.batchLower.length !== plan.request.batchPath.length + 1) {
        throw new Error('b_guard_audit_worker_rescue');
      }
      for (const v of rescue.firstLower) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('b_guard_audit_worker_rescue');
      }
      for (const v of rescue.batchLower) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('b_guard_audit_worker_rescue');
      }
    }
    out.rescueCache = new Map([[plan.rescueKey, rescue]]);
  }
  if (plan.request.needExchange) {
    if (!response.exchange || typeof response.exchange !== 'object') throw new Error('b_guard_audit_worker_exchange');
    const exchangeCache = new Map<number, number>();
    for (const k of KIT_INDICES) {
      if (!Object.hasOwn(response.exchange, k)) continue;
      const v = response.exchange[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('b_guard_audit_worker_exchange');
      exchangeCache.set(k, v);
    }
    out.exchangeCache = exchangeCache;
  }
  // A deferral supplies no memo, including no cached null. The independent
  // validator computes the full comparison itself if it ever needs one.
  if (response.shifted === 'deferred') {
    if (!plan.request.shiftSchedule?.openingOnly) throw new Error('b_guard_audit_worker_shifted');
  } else if (plan.request.shiftSchedule) {
    const shifted = response.shifted;
    if (shifted !== null) {
      const n = plan.request.batchPath.length;
      if (!shifted || !Array.isArray(shifted.upperByUses) || shifted.upperByUses.length !== n + 1 ||
          shifted.upperByUses[0] !== 1) throw new Error('b_guard_audit_worker_shifted');
      let certified = 0;
      for (let i = 1; i <= n; i++) {
        const v = shifted.upperByUses[i]!;
        if (!Number.isFinite(v) || v < -1 || v > 2 || (i > 1 && shifted.upperByUses[i - 1]! > v)) {
          throw new Error('b_guard_audit_worker_shifted');
        }
        if (cmp(fromBinary64(v), q(1, 400)) <= 0) certified = i;
      }
      if (shifted.lower !== undefined && (!Number.isFinite(shifted.lower) ||
          shifted.lower < -2 || shifted.lower > shifted.upperByUses[1]!)) throw new Error('b_guard_audit_worker_shifted');
      if (certified !== shifted.certifiedUses) throw new Error('b_guard_audit_worker_shifted');
    }
    out.shiftMemo = { value: shifted };
  }
  if (plan.request.needMarginalBounds) {
    const bounds = response.marginalBounds;
    if (bounds === undefined) throw new Error('b_guard_audit_worker_marginals');
    if (bounds !== null) {
      if (!Array.isArray(bounds) || bounds.length !== 14) throw new Error('b_guard_audit_worker_marginals');
      for (let i = 0; i < bounds.length; i++) {
        const row = bounds[i];
        if (!row || typeof row !== 'object' || row.day !== i + 1 ||
          typeof row.lower !== 'number' || typeof row.upper !== 'number' ||
          !(0 <= row.lower && row.lower <= row.upper && row.upper <= 1)) {
          throw new Error('b_guard_audit_worker_marginals');
        }
      }
    }
    out.marginalBounds = bounds;
  }
  return out;
}

export function assertBGuardOutput(output: BGuardOutput, request: BGuardRequest, admission: ServiceH14Admission,
  mode: 'current' | 'final', budget: CertifiedEvidenceBudget, precomputed?: BGuardAuditPrecomputed): void {
  const { audit, check, cleanup } = createAuditBudget(budget, request.deadlineAt);
  try {
    budget.check();
    audit.reserve(VALIDATION_SCRATCH + 512 * 1024);
    keys(request, ['type', 'id', 'generation', 'sessionId', 'input', 'inputSha256', 'forecastIdentity', 'profile', 'deadlineAt'], ['portableTollReady']);
    requireThat(!Object.hasOwn(request, 'portableTollReady') || request.portableTollReady === true, 'portable_offer');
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
    ['certificate', 'sourceCertificate', 'prefixDecision', 'earlyCertification', 'adaptive']);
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
    let expectedAdaptive: AdaptiveDecision | undefined;
    let expectedPrefix: BGuardOutput['prefixDecision'];
    if (current === null) {
      requireThat(output.certificate === undefined && output.sourceCertificate === undefined &&
        output.earlyCertification === undefined && output.adaptive === undefined &&
        !Object.hasOwn(output.diagnostics, 'portableToll'), 'empty_certificate');
    } else {
      const { input } = request, sid = encode(input.grade, input.level, input.exp);
      requireThat(plan.sid === sid && plan.stock.every((n, k) => n === input.stock[k]), 'plan');
      const p0 = validateCurrent(current, input, sid, check);
      requireThat(same(records[0], bGuardCurrentDate(current, p0, plan.dates[0]!.prefixKey)), 'current_d0');
      if (records.length > 1) {
        requireThat(records.length <= plan.dates.length && !input.legacyD0, 'plan_horizon');
        if (!plan.spectralCertified && precomputed?.certifiedPlan) {
          const patch = precomputed.certifiedPlan;
          plan.hostWork.hostScalarOps = patch.hostWork.hostScalarOps;
          plan.hostWork.hostStateVisits = patch.hostWork.hostStateVisits;
          plan.hostWork.hostIntegerOps = patch.hostWork.hostIntegerOps;
          plan.hostPerformedWork = patch.hostPerformedWork;
          for (let day = 1; day <= 14; day++) {
            const dst = plan.dates[day]!, src = patch.days[day - 1]!;
            dst.window = [src.window[0], src.window[1], src.window[2]];
            dst.sourceL1Upper = src.sourceL1Upper;
            dst.positiveZeroKitCohort = src.positiveZeroKitCohort;
          }
          plan.spectralCertified = true;
        } else {
          audit.release(VALIDATION_SCRATCH);
          certifyJointSourcePlan(plan, admission.priors, audit);
          audit.reserve(VALIDATION_SCRATCH);
        }
      }
      for (let day = 1; day < records.length; day++) {
        check();
        requireThat(plan.dates[day]?.day === day, 'plan_sequence');
        validateFuture(records[day]!, plan.dates[day]!, sid, p0, current, check);
      }
      assertJointSourceCertificate(output.sourceCertificate, plan, records.length - 1, audit);
      if (output.certificate !== undefined) requireThat(same(output.certificate, {
        kind: 'deterministic', sourceL1UpperByDay: records.map(r => plan.dates[r.day]!.sourceL1Upper),
        endpointPruningBudget: ENDPOINT_PRUNE_BUDGET, endpointRelativeBound: 2e-13,
      }), 'certificate');
      const accuracy = assessProbabilityAccuracy(records);
      const ready = mode === 'final' && output.status === 'complete' && output.reason === null && accuracy.practical &&
        (records.length === 15 || (output.earlyCertification !== undefined && records.length >= 1 && records.length <= 14 &&
          output.earlyCertification.certifiedThrough === records.length - 1));
      const portable = output.diagnostics['portableToll'] === true;
      requireThat(!Object.hasOwn(output.diagnostics, 'portableToll') ||
        (portable && ready && request.portableTollReady === true && !!admission.portableToll), 'portable_scope');
      if (ready) {
        audit.release(VALIDATION_SCRATCH);
        expectedAdaptive = bGuardAdaptiveDecision(input, admission, records, current, audit, {
          early: output.earlyCertification, usePortable: portable,
          exchangeCache: precomputed?.exchangeCache, rescueCache: precomputed?.rescueCache, shiftMemo: precomputed?.shiftMemo,
        });
        audit.reserve(VALIDATION_SCRATCH);
      }
      requireThat(Object.hasOwn(output, 'adaptive') === (expectedAdaptive !== undefined), 'adaptive_scope');
      if (expectedAdaptive !== undefined) {
        const actual = output.adaptive;
        keys(actual, ['mathematical', 'actionable', 'firstKit', 'practicalFirstKit', 'practicalBatchUses', 'nextDay', 'nextAt', 'delta']);
        keys(actual!.delta, ['lower', 'upper']);
        requireThat(same(actual, expectedAdaptive), 'adaptive_decision');
      }
      if (output.earlyCertification !== undefined) {
        validateEarlyCertification(output.earlyCertification, records, current, p0, sid, plan, admission.priors,
          expectedAdaptive, audit, precomputed?.marginalBounds);
      }
      if (output.prefixDecision !== undefined) {
        const basePrefix = classifyProbabilityPrefixH14(records, current, output.reason);
        if (basePrefix) {
          audit.release(VALIDATION_SCRATCH);
          const prefixAdaptive = bGuardAdaptivePrefixDecision(input, admission, records, current, output.reason, audit,
            precomputed?.exchangeCache, precomputed?.rescueCache);
          audit.reserve(VALIDATION_SCRATCH);
          expectedPrefix = prefixAdaptive ? { ...basePrefix, adaptive: prefixAdaptive.verdict } : basePrefix;
        }
      }
    }
    requireThat(same(output.accuracy, assessProbabilityAccuracy(records)), 'accuracy');
    requireThat(same(output.decision, classifyProbabilityOnlyH14(records, current, output.reason, output.earlyCertification)), 'decision');
    validateScope(output, request.input, admission, mode, expectedPrefix, check);
    check();
  } finally {
    cleanup();
  }
}
