import { add, cmp, fromBinary64, fromWire, q, qInterval, sub, toNumber, type Q, type WireQ } from '../../shared/certifiedRational.ts';
import { CertifiedLimit, evidenceBudgetView, reserveTargetPayload } from '../certified/budget.ts';
import { KIT_INDICES } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import { payloadBytes } from '../certifiedRuntime/protocol.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { complementBound, ENDPOINT_PRUNE_BUDGET } from '../serviceH14/aggregate.ts';
import { FUSED_BATCH_SIZE, solveEndpointEvidence, withEndpointBatch } from '../serviceH14/fusedEndpoint.ts';
import { down, rationalBound, up } from '../serviceH14/numeric.ts';
import { isCertifiedPrefixStop, isJointSourceLimitReason } from '../serviceH14/source.ts';
import { deriveJointSourceCertificate } from '../serviceH14/sourcePlan.ts';
import {
  PRACTICAL_TARGETS, STRICT_TARGETS, type ApproxDiagnostics, type BatchEvidence, type Bound, type JointDatePlan,
  type JointSource,
} from '../serviceH14/types.ts';
import { bGuardAdaptiveDecision, isCertifiedEarlyAdaptive } from './adaptiveDecision.ts';
import { tailBoundsForEarlyCertification } from './earlyCertification.ts';
import type { RescueLowerWitness } from './rescueWitness.ts';
import type {
  BGuardAccuracy, BGuardComputation, BGuardCurrent, BGuardEarlyCertification, BGuardFuturePBound, BGuardH14Date,
  BGuardH14Decision, BGuardInput, BGuardPrefixDecision, BGuardRunContext, SignedBound,
} from './types.ts';

export type BGuardAdaptiveContext = {
  input: BGuardInput;
  admission: ServiceH14Admission;
  budget: CertifiedEvidenceBudget;
  usePortable: boolean;
  exchangeCache?: Map<number, number>;
  rescueCache?: Map<string, RescueLowerWitness | null>;
};

const TAU = q(1, 200);
const CERTAIN = q(397, 400);
const CERTAIN_BOUND = rationalBound(CERTAIN);
const DATE_BYTES = 65_536;
const STREAM_BYTES = 8192 + 65_536;

export function parseBGuardWire(wire: WireQ, check: () => void): Q {
  if (!wire || Object.getPrototypeOf(wire) !== Object.prototype || Reflect.ownKeys(wire).length !== 2)
    throw new Error('b_guard_rational_shape');
  for (const key of ['numerator', 'denominator'] as const) {
    const field = Object.getOwnPropertyDescriptor(wire, key);
    if (!field?.enumerable || !('value' in field) || typeof field.value !== 'string' || field.value.length > 4096)
      throw new Error('b_guard_rational_shape');
  }
  check();
  const value = fromWire(wire);
  check();
  if (value.n < 0n || value.n.toString() !== wire.numerator || value.d.toString() !== wire.denominator ||
      !Number.isFinite(toNumber(value))) throw new Error('b_guard_rational_canonical');
  return value;
}

function rationalW(p: Bound, p0: Q, day: number, exactP?: Q) {
  const delay = q(day, 400);
  const score = (value: Q) => sub(sub(value, p0), delay);
  const lo = score(exactP ?? fromBinary64(p.lower));
  return { lo, hi: exactP ? lo : score(fromBinary64(p.upper)) };
}

export function computeWBound(p: Bound, p0: Q, day: number, exactP?: Q): SignedBound {
  const { lo, hi } = rationalW(p, p0, day, exactP);
  const lower = qInterval(lo).lo, upper = qInterval(hi).hi;
  const estimate = exactP ? toNumber(lo) : Math.max(lower, Math.min(upper, p.estimate - toNumber(p0) - day / 400));
  if (!(Number.isFinite(lower) && lower <= estimate && estimate <= upper && Number.isFinite(upper)))
    throw new Error('b_guard_w_enclosure');
  return { estimate, lower, upper };
}

function point(value: number): Bound {
  return { estimate: value, lower: value, upper: value };
}

export function bGuardCurrentDate(current: BGuardCurrent, p0: Q, prefixKey: string): BGuardH14Date {
  const p = rationalBound(p0), certified = p0.n * 400n >= 397n * p0.d ? 1 : 0;
  return {
    day: 0, prefixKey, equalityKey: null, p, w: point(0), exactP: current.value.successP,
    risk: { meanSuccessP: p, insufficientGainMass: point(1), noFurtherWaitCertifiedMass: point(certified),
      renewedWaitUpperBound: point(1 - certified) },
  };
}

export function assessProbabilityAccuracy(records: readonly BGuardH14Date[]): BGuardAccuracy {
  let maxProbabilityWidth = 0, maxRiskWidth = 0;
  for (const record of records) {
    maxProbabilityWidth = Math.max(maxProbabilityWidth, record.p.upper - record.p.lower);
    for (const value of Object.values(record.risk)) maxRiskWidth = Math.max(maxRiskWidth, value.upper - value.lower);
  }
  return {
    kind: 'deterministic-bound', confidence: null, maxProbabilityWidth, maxRiskWidth,
    practical: maxProbabilityWidth <= PRACTICAL_TARGETS.probability && maxRiskWidth <= PRACTICAL_TARGETS.risk,
    strict: maxProbabilityWidth <= STRICT_TARGETS.probability && maxRiskWidth <= STRICT_TARGETS.risk,
  };
}

function waitWindow(records: readonly BGuardH14Date[], current: BGuardCurrent, early?: BGuardEarlyCertification) {
  const p0 = parseBGuardWire(current.value.successP, () => {});
  const computed = records.slice(1).map(({ day, p, exactP, w }) => ({
    day, estimate: w.estimate, ...rationalW(p, p0, day, exactP && fromWire(exactP)),
  }));
  const tail = early ? tailBoundsForEarlyCertification(early, p0).map(({ day, lower, upper, exactP }) => {
    const bound: Bound = { estimate: Math.max(lower, Math.min(upper, 0.5 * (lower + upper))), lower, upper };
    const w = computeWBound(bound, p0, day, exactP);
    return { day, estimate: w.estimate, ...rationalW(bound, p0, day, exactP) };
  }) : [];
  const future = [...computed, ...tail];
  const maximum = (a: Q, b: Q) => cmp(a, b) >= 0 ? a : b;
  const bestLower = future.map(row => row.lo).reduce(maximum);
  const bestUpper = future.map(row => row.hi).reduce(maximum);
  const maxW = {
    estimate: Math.max(qInterval(bestLower).lo, Math.min(qInterval(bestUpper).hi, Math.max(...future.map(row => row.estimate)))),
    lower: qInterval(bestLower).lo,
    upper: qInterval(bestUpper).hi,
  };
  const candidates = future.filter(({ hi }) => cmp(hi, bestLower) >= 0 && cmp(hi, TAU) > 0);
  const first = candidates[0];
  const earliest = first && future.every(row => {
    if (row === first) return true;
    const order = cmp(row.hi, first.lo);
    return row.day < first.day ? order < 0 : order <= 0;
  }) ? first.day : null;
  return { maxW, candidateDays: candidates.map(row => row.day), waitCertified: cmp(bestLower, TAU) > 0,
    useNow: cmp(bestUpper, TAU) <= 0, earliest };
}

export function classifyProbabilityOnlyH14(records: readonly BGuardH14Date[], current: BGuardCurrent | null,
  reason: string | null, early?: BGuardEarlyCertification): BGuardH14Decision {
  const fullByEarly = early !== undefined && records.length >= 1 && records.length <= 14 &&
    early.certifiedThrough === records.length - 1;
  const horizon = fullByEarly ? 14 : records.length - 1;
  const empty = { day: null, waitCertified: false, candidateDays: [], maxW: null, horizon, reason };
  if (!current || reason !== null || (!fullByEarly && records.length !== 15) || records.some((r, day) => r.day !== day))
    return { ...empty, status: 'unavailable' };
  if (current.status === 'complete') return { ...empty, status: 'no_action' };
  if (!assessProbabilityAccuracy(records).practical) return { ...empty, status: 'unavailable', reason: 'accuracy_not_met' };
  const { maxW, candidateDays, waitCertified, useNow, earliest } = waitWindow(records, current, early);
  const decision = { ...empty, maxW, candidateDays, waitCertified };
  if (useNow) return { ...decision, status: current.status === 'preserve' ? 'no_action' : 'use_now' };
  if (!waitCertified) return { ...decision, status: 'unresolved', reason: 'threshold_unresolved' };
  return earliest !== null ? { ...decision, status: 'wait', day: earliest, candidateDays: [earliest] }
    : { ...decision, status: 'unresolved', reason: 'argmax_day_unresolved' };
}

export function isCertifiedEarlyDecision(decision: BGuardH14Decision): boolean {
  return decision.status === 'use_now' || decision.status === 'wait' || decision.status === 'no_action';
}

function earlyCandidateCertified(
  records: readonly BGuardH14Date[],
  current: BGuardCurrent,
  candidate: BGuardEarlyCertification,
  adaptiveCtx?: BGuardAdaptiveContext,
): boolean {
  if (adaptiveCtx) {
    const adaptive = bGuardAdaptiveDecision(
      adaptiveCtx.input, adaptiveCtx.admission, records, current, adaptiveCtx.budget,
      {
        early: candidate, probe: true, usePortable: adaptiveCtx.usePortable,
        exchangeCache: adaptiveCtx.exchangeCache, rescueCache: adaptiveCtx.rescueCache,
      },
    );
    if (adaptive !== undefined) return isCertifiedEarlyAdaptive(adaptive, current);
  }
  return isCertifiedEarlyDecision(classifyProbabilityOnlyH14(records, current, null, candidate));
}

export function tryOnlineEarlyCertification(
  records: readonly BGuardH14Date[],
  current: BGuardCurrent,
  marginalBounds?: readonly BGuardFuturePBound[] | null,
  adaptiveCtx?: BGuardAdaptiveContext,
): BGuardEarlyCertification | null {
  const certifiedThrough = records.length - 1;
  if (certifiedThrough < 0 || certifiedThrough >= 14) return null;
  if (certifiedThrough >= 1) {
    const universal: BGuardEarlyCertification = { kind: 'online_tail_bound', certifiedThrough };
    if (earlyCandidateCertified(records, current, universal, adaptiveCtx)) return universal;
  }
  if (marginalBounds && marginalBounds.length === 14) {
    const envelope: BGuardEarlyCertification = {
      kind: 'marginal_1d_envelope',
      certifiedThrough,
      futurePBounds: marginalBounds.slice(certifiedThrough).map(({ day, lower, upper }) => ({ day, lower, upper })),
    };
    if (earlyCandidateCertified(records, current, envelope, adaptiveCtx)) return envelope;
  }
  return null;
}

export function classifyProbabilityPrefixH14(records: readonly BGuardH14Date[], current: BGuardCurrent | null,
  reason: string | null): BGuardPrefixDecision | undefined {
  const horizon = records.length - 1;
  if (!current || current.status === 'complete' || !isCertifiedPrefixStop(reason) || horizon < 1 || horizon >= 14 ||
      records.some((r, day) => r.day !== day) || !assessProbabilityAccuracy(records).practical) return;
  const { maxW, candidateDays, waitCertified } = waitWindow(records, current);
  return {
    scope: 'prefix-only', horizon, maxW, candidateDays, waitCertifiedOnPrefix: waitCertified,
    status: waitCertified ? 'wait_witnessed_on_prefix' : 'incomplete_cannot_certify_use_now',
  };
}

export function finalizeBGuardH14Probability(ctx: Pick<BGuardRunContext, 'current' | 'plan' | 'budget'>,
  records: BGuardH14Date[], diagnostics: ApproxDiagnostics, reason: string | null = null,
  earlyCertification?: BGuardEarlyCertification): BGuardComputation {
  ctx.budget.check();
  const accuracy = assessProbabilityAccuracy(records);
  const earlyValid = earlyCertification !== undefined && reason === null && records.length >= 1 && records.length <= 14 &&
    earlyCertification.certifiedThrough === records.length - 1;
  const failure = reason ?? ((!earlyValid && records.length !== 15) ? 'all_dates_not_completed' : !accuracy.practical ? 'accuracy_not_met' : null);
  const effectiveEarly = failure === null && earlyValid ? earlyCertification : undefined;
  const prefixDecision = classifyProbabilityPrefixH14(records, ctx.current, failure);
  return {
    records, accuracy, reason: failure, decision: classifyProbabilityOnlyH14(records, ctx.current, failure, effectiveEarly),
    ...(prefixDecision ? { prefixDecision } : {}),
    ...(effectiveEarly ? { earlyCertification: effectiveEarly } : {}),
    diagnostics: { ...diagnostics, ...ctx.plan.hostWork, hostPerformedWork: ctx.plan.hostPerformedWork,
      hostComplexMacWork: Math.ceil(ctx.plan.hostPerformedWork / 8), sourceWorkUnit: 'complex_mac_200m' },
    certificate: { kind: 'deterministic', sourceL1UpperByDay: records.map(r => ctx.plan.dates[r.day]!.sourceL1Upper),
      endpointPruningBudget: ENDPOINT_PRUNE_BUDGET, endpointRelativeBound: 2e-13 },
    sourceCertificate: deriveJointSourceCertificate(ctx.plan, records.length - 1, evidenceBudgetView(ctx.budget)),
  };
}

function probability(estimate: number, lower: number, upper: number): Bound {
  if (![estimate, lower, upper].every(Number.isFinite) || lower > upper) throw new Error('b_guard_probability_enclosure');
  lower = Math.max(0, lower);
  upper = Math.min(1, upper);
  if (lower > upper) throw new Error('b_guard_probability_range');
  return { estimate: Math.max(lower, Math.min(estimate, upper)), lower, upper };
}

type Channels = {
  p: Bound;
  insufficient: Bound;
  certified: Bound;
  batchEvidence?: BatchEvidence;
};

function futureDate(ctx: BGuardRunContext, date: JointDatePlan, channels: Channels, threshold: Q): BGuardH14Date {
  let { p, insufficient, certified } = channels;
  let equalityKey: string | null = null, exactP: WireQ | undefined, exact: Q | undefined;
  if (date.minUnits.every((n, k) => n === date.maxUnits[k])) {
    const root = solveEndpointEvidence(ctx.endpoints, date.minUnits);
    if (!root.exactObjective) throw new Error('b_guard_root_evidence_required');
    exactP = root.exactObjective.p;
    exact = parseBGuardWire(exactP, ctx.budget.checkNumerical);
    if (exact.n > exact.d || cmp(fromBinary64(root.p.lower), exact) > 0 || cmp(fromBinary64(root.p.upper), exact) < 0)
      throw new Error('b_guard_root_probability');
    p = rationalBound(exact);
    insufficient = point(cmp(exact, threshold) <= 0 ? 1 : 0);
    certified = point(cmp(exact, CERTAIN) >= 0 ? 1 : 0);
    equalityKey = `point:${ctx.sid}:${date.minUnits.join(',')}`;
  }
  return {
    day: date.day, prefixKey: date.prefixKey, equalityKey, p, w: computeWBound(p, ctx.p0, date.day, exact),
    risk: { meanSuccessP: p, insufficientGainMass: insufficient, noFurtherWaitCertifiedMass: certified,
      renewedWaitUpperBound: complementBound(certified) },
    ...(exactP ? { exactP } : {}),
    ...(channels.batchEvidence ? { batchEvidence: channels.batchEvidence } : {}),
  };
}

export function aggregateBGuardH14Probability(
  ctx: BGuardRunContext,
  source: JointSource,
  records: BGuardH14Date[],
  marginalBounds?: readonly BGuardFuturePBound[] | null,
  adaptiveCtx?: BGuardAdaptiveContext,
): BGuardComputation {
  const { budget, endpoints, plan } = ctx;
  if (records.length !== 1 || records[0]?.day !== 0 || records[0].prefixKey !== plan.dates[0]?.prefixKey)
    throw new Error('b_guard_source_d0');
  const kit = ctx.current.status === 'use_certified' ? ctx.current.kit : null;
  const axis = ['blue', 'purple', 'yellow'].indexOf(kit ?? '');
  reserveTargetPayload(budget, STREAM_BYTES);
  let date: JointDatePlan | undefined, initialized = false, done = false, mixtureOpen = false;
  let channels: Channels | undefined, expectedRows = 0, seenRows = 0, mass = 0, datePrunedMass = 0;
  let prunedRows = 0, prunedMass = 0, reason: string | null = null;
  let earlyCertification: BGuardEarlyCertification | undefined;
  const sums = new Float64Array(5), lo = new Float64Array(5), hi = new Float64Array(5);
  let threshold: Q, thresholdBound: Bound;
  try {
    while (!done) {
      budget.checkNumerical();
      const read = source.read(event => {
        budget.checkNumerical();
        if (event.kind === 'init') {
          if (initialized || event.streamKind !== 'prior-mixture') throw new Error('b_guard_source_init');
          initialized = true;
          return;
        }
        if (event.kind === 'error') {
          if (event.lastAckedDay !== records.length - 1) throw new Error('b_guard_source_ack_binding');
          if (!isJointSourceLimitReason(event.reason)) throw new Error(event.reason);
          throw new CertifiedLimit(event.reason);
        }
        if (!initialized) throw new Error('b_guard_source_before_init');
        if (event.kind === 'done') {
          if (date || records.length !== 15) throw new Error('b_guard_source_early_done');
          done = true;
          return;
        }
        if (event.kind === 'date_begin') {
          const next = plan.dates[event.day];
          if (date || event.day !== records.length || event.day > 14 || !next || next.day !== event.day)
            throw new Error('b_guard_date_sequence');
          reserveTargetPayload(budget, DATE_BYTES);
          date = next;
          threshold = add(ctx.p0, q(date.day + 2, 400));
          thresholdBound = rationalBound(threshold);
          channels = undefined;
          return;
        }
        if (!date || event.day !== date.day) throw new Error('b_guard_date_binding');
        if (event.kind === 'mixture_begin') {
          if (mixtureOpen || channels) throw new Error('b_guard_mixture_sequence');
          expectedRows = event.rowCount;
          if (!Number.isSafeInteger(expectedRows) || expectedRows < 0 || expectedRows > 1_000_000)
            throw new Error('b_guard_row_count');
          mixtureOpen = true;
          seenRows = mass = datePrunedMass = 0;
          sums.fill(0); lo.fill(0); hi.fill(0);
          return;
        }
        if (event.kind === 'rows') {
          if (!mixtureOpen || event.rows.length < 1 || event.rows.length > FUSED_BATCH_SIZE)
            throw new Error('b_guard_chunk_sequence');
          const units: Triple[] = [], masses: number[] = [], envelope = date;
          for (const row of event.rows) {
            if (++seenRows > expectedRows || !Number.isFinite(row.mass) || row.mass <= 0 || row.mass > 1 ||
                row.units.length !== 3 || KIT_INDICES.some(k => !Number.isSafeInteger(row.units[k]) ||
                  row.units[k] < envelope.minUnits[k] || row.units[k] > envelope.maxUnits[k]))
              throw new Error('b_guard_source_row');
            mass += row.mass;
            const nextPrunedMass = up(datePrunedMass + row.mass);
            if (nextPrunedMass <= ENDPOINT_PRUNE_BUDGET) {
              datePrunedMass = nextPrunedMass;
              prunedRows++;
              prunedMass = up(prunedMass + row.mass);
            } else {
              units.push(row.units);
              masses.push(row.mass);
            }
          }
          if (units.length) withEndpointBatch(endpoints, units, rows => {
            if (rows.length !== units.length) throw new Error('b_guard_endpoint_count');
            const regrets = kit ? endpoints.batchRegrets(units, date!.day, axis, ctx.current.uses, date!.thresholdTicks) : null;
            for (let i = 0; i < rows.length; i++) {
              const { p } = rows[i]!, weight = masses[i]!, root = units[i]!;
              if (!(0 <= p.lower && p.lower <= p.estimate && p.estimate <= p.upper && p.upper <= 1))
                throw new Error('b_guard_endpoint_probability');
              const insufficient = p.upper <= thresholdBound.lower ? 1 : p.lower > thresholdBound.upper ? 0
                : endpoints.compareProbability(root, threshold) <= 0 ? 1 : 0;
              const certified = p.lower >= CERTAIN_BOUND.upper ? 1 : p.upper < CERTAIN_BOUND.lower ? 0
                : endpoints.compareProbability(root, CERTAIN) >= 0 ? 1 : 0;
              const values: Bound[] = [p, point(insufficient), point(certified)];
              if (regrets) {
                const r = regrets[i]!, rMass = r.above === null ? 0.5 : r.above ? 1 : 0;
                values.push(
                  { lower: r.lower, upper: r.upper, estimate: (r.lower + r.upper) / 2 },
                  { lower: r.above === true ? 1 : 0, upper: r.above === false ? 0 : 1, estimate: rMass },
                );
              }
              for (let k = 0; k < values.length; k++) {
                const v = values[k]!;
                sums[k] = sums[k]! + weight * v.estimate;
                lo[k] = down(lo[k]! + down(weight * v.lower));
                hi[k] = up(hi[k]! + up(weight * v.upper));
              }
            }
          });
          return;
        }
        if (event.kind === 'mixture_end') {
          if (!mixtureOpen || seenRows !== expectedRows) throw new Error('b_guard_mixture_end');
          const nu = up((8 * expectedRows + 64) * 2 ** -53), gamma = up(nu / down(1 - nu));
          const l1 = date.sourceL1Upper;
          if (!Number.isFinite(gamma) || gamma < 0 || !Number.isFinite(l1) || l1 < 0 ||
              mass > up(1 + gamma) || Math.abs(mass - 1) > up(l1 + gamma)) throw new Error('b_guard_source_mass');
          const error = up(up(l1 + ENDPOINT_PRUNE_BUDGET) + gamma), slack = up(error);
          const channel = (k: number) => probability(sums[k]!, down(lo[k]! - slack), up(hi[k]! + slack));
          channels = {
            p: channel(0),
            insufficient: channel(1),
            certified: channel(2),
            ...(kit ? {
              batchEvidence: {
                thresholdTicks: date.thresholdTicks,
                day: date.day,
                prefixKey: date.prefixKey,
                kit,
                uses: ctx.current.uses,
                mean: channel(3),
                mass: channel(4),
              },
            } : {}),
          };
          mixtureOpen = false;
          return;
        }
        if (event.kind !== 'date_end' || mixtureOpen || !channels) throw new Error('b_guard_date_end');
        const record = futureDate(ctx, date, channels, threshold);
        if (payloadBytes(record) > DATE_BYTES / 2) throw new CertifiedLimit('response_payload_ceiling');
        budget.checkNumerical();
        records.push(record);
        try { source.ackDate(date.day); }
        catch (error) { records.pop(); throw error; }
        date = undefined;
        if (records.length < 15) {
          const certified = tryOnlineEarlyCertification(records, ctx.current, marginalBounds, adaptiveCtx);
          if (certified) {
            earlyCertification = certified;
            done = true;
          }
        }
      });
      if (read === 'done' && !done) throw new Error('b_guard_source_missing_done');
    }
  } catch (error) {
    if (!(error instanceof CertifiedLimit)) throw error;
    reason = error.reason;
  } finally {
    if (date) budget.release(DATE_BYTES);
    budget.release(STREAM_BYTES);
  }
  budget.beginFinalization();
  return finalizeBGuardH14Probability(ctx, records, {
    sourcePrunedRows: prunedRows, sourcePrunedMassUpperSum: prunedMass, endpointPruningBudget: ENDPOINT_PRUNE_BUDGET,
  }, reason, earlyCertification);
}
