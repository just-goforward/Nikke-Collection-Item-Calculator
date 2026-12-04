import { add, div, ONE, q, toWire, ZERO, type Q, type WireQ } from '../../shared/certifiedRational.ts';
import {
  certifiedCohortWeights, certifiedRecurringRate, expectedCertifiedRefs, isCertifiedEventModeled,
  type CertifiedSupplyEvent,
} from '../../shared/certifiedSupply.ts';
import {
  convolveCertifiedDistributions, dispatchLaw, getCertifiedLawDistribution, type CertifiedSupplyLaw,
  type DispatchCohort, type DispatchRaw, type ExactSupplyOutcome, type Triple,
} from '../../shared/certifiedSupplyLaws.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { KIT_INDICES, type Units } from '../certified/game.ts';
import type { PreviewComparisonContext } from './previewComparisonTypes.ts';

export function comparisonForecast(context: PreviewComparisonContext) {
  const { baseSnapshot: base, jointSnapshot: joint } = context;
  const asOf = Date.parse(context.asOf);
  if (!Number.isFinite(asOf)) throw new Error('invalid_comparison_as_of');
  const until = Date.parse(base.coverage.until);
  const next = base.soloRounds.map(round => ({
    round: round.round, status: round.status,
    cutoff: Date.parse(`${round.startGameDate}T05:00:00+09:00`) + 2 * GAME_DAY_MS,
  })).filter(r => r.cutoff > asOf).sort((a, b) => a.cutoff - b.cutoff)[0];
  // viewCertifiedSupplySnapshot flags a 56-day future window with authority_coverage
  // whenever today+57d exceeds authorityUntil, even when the next raid Day 3 cutoff is covered.
  const futureCovered = base.coverage.future.complete || base.coverage.future.missing.every(reason =>
    reason === 'authority_coverage' || (context.mode === 'conditional-joint' && !!joint && reason === 'source_authority_expired'));
  const raid = context.mode !== 'legacy-d0' && next && next.status !== 'unverified' && futureCovered &&
    asOf >= Date.parse(base.coverage.from) && next.cutoff < until ? { ...next, status: next.status } : null;
  const key = JSON.stringify([context.mode, asOf, base.revision, base.sourceHash, joint?.revision,
    joint?.sourceHash, joint?.coverage.from, joint?.coverage.until, raid?.round, raid?.cutoff]);
  return { key, asOf, raid };
}

function receiptEpochs(context: PreviewComparisonContext, asOf: number, cutoff: number | undefined) {
  const base = context.baseSnapshot;
  const joint = context.mode === 'conditional-joint' ? context.jointSnapshot : undefined;
  const groups = new Map<number, CertifiedSupplyEvent[]>();
  if (cutoff !== undefined) {
    const from = joint ? Date.parse(joint.coverage.from) : Infinity;
    const until = joint ? Date.parse(joint.coverage.until) : Infinity;
    const include = (event: CertifiedSupplyEvent, conditional: boolean) => {
      const at = Date.parse(event.at);
      if (at <= asOf || at >= cutoff || (conditional ? at < from || at >= until : joint && at < until) ||
          !event.refs.some(ref => ref.count > 0) || !isCertifiedEventModeled(conditional ? joint! : base, event)) return;
      const existing = groups.get(at);
      if (existing) existing.push(event);
      else groups.set(at, [event]);
    };
    for (const event of joint?.events ?? []) include(event, true);
    for (const event of base.events) include(event, false);
  }
  return [...groups].sort(([a], [b]) => a - b).map(([at, events]) => ({
    at, refs: events.flatMap(e => e.refs),
  }));
}

export function compileComparisonModel(context: PreviewComparisonContext, forecast = comparisonForecast(context)) {
  const base = context.baseSnapshot;
  const { asOf, raid } = forecast;
  const prior = certifiedCohortWeights(undefined, base.version);
  const laws = { laws: base.laws };
  const epochs = receiptEpochs(context, asOf, raid?.cutoff).map(({ at, refs }) => ({
    at, elapsed: toWire(q(at - asOf, GAME_DAY_MS)), refs,
  }));
  const gain = raid ? expectedCertifiedRefs(epochs.flatMap(e => e.refs), prior, laws) : certifiedRecurringRate(base);
  const byRefs = new Map<string, { pieces: Triple; mass: WireQ }[][]>();
  return { ...forecast, gain, epochs, prior: prior.map(toWire),
    wireEpoch(epoch: typeof epochs[number]) {
      const key = JSON.stringify(epoch.refs.map(({ lawId, count }) => [lawId, count]));
      const cached = byRefs.get(key);
      if (cached) return { at: epoch.at, byCohort: cached };
      const byCohort = prior.map((_, cohort) => {
        let rows: readonly ExactSupplyOutcome[] = [{ pieces: [0, 0, 0], mass: ONE }];
        for (const ref of epoch.refs) {
          const unit = getCertifiedLawDistribution({ lawId: ref.lawId, count: 1 }, cohort as DispatchCohort, laws);
          for (let i = 0; i < ref.count; i++) rows = convolveCertifiedDistributions(rows, unit);
        }
        return rows.map(({ pieces, mass }) => ({ pieces, mass: toWire(mass) }));
      });
      byRefs.set(key, byCohort);
      return { at: epoch.at, byCohort };
    },
  };
}

export function horizonGapSupplyKey(context: PreviewComparisonContext, cutoffMs: number) {
  const base = context.baseSnapshot, joint = context.mode === 'conditional-joint' && context.jointSnapshot;
  return JSON.stringify(['net-receipt-by-timestamp:no-observations-v1', context.mode, Date.parse(context.asOf),
    cutoffMs, base.version, base.revision, base.sourceHash, base.futureLawSemantics, base.laws,
    joint && [joint.revision, joint.sourceHash, joint.coverage.from, joint.coverage.until, joint.futureLawSemantics]]);
}

type HorizonLaw =
  | { kind: 'builtin' }
  | { kind: 'rawDispatch'; outcomesByCohort: { raw: DispatchRaw['raw']; mass: WireQ }[][] }
  | { kind: 'finite'; outcomes?: CertifiedSupplyLaw['outcomes']; outcomesByCohort?: CertifiedSupplyLaw['outcomesByCohort'] }
  | { kind: 'deterministic'; pieces: Triple };

export function compileHorizonGapSupply(context: PreviewComparisonContext, cutoffMs: number) {
  const base = context.baseSnapshot, asOf = Date.parse(context.asOf);
  if (!Number.isSafeInteger(asOf) || !Number.isSafeInteger(cutoffMs) || cutoffMs <= asOf)
    throw new Error('invalid_horizon_window');
  if (asOf < Date.parse(base.coverage.from) || cutoffMs > Date.parse(base.coverage.until))
    throw new Error('horizon_outside_forecast_coverage');
  const epochs = receiptEpochs(context, asOf, cutoffMs);
  const prior = certifiedCohortWeights(undefined, base.version).map(toWire);
  const ids = new Set(['regular-box-v1', 'box-ii-v1', ...epochs.flatMap(e => e.refs.map(r => r.lawId))]);
  const laws: Record<string, HorizonLaw> = Object.create(null);
  for (const id of ids) {
    const finite = base.laws.find(l => l.id === id && l.kind === 'finite');
    if (finite) laws[id] = finite.outcomesByCohort ? { kind: 'finite', outcomesByCohort: finite.outcomesByCohort }
      : { kind: 'finite', outcomes: finite.outcomes };
    else if (id === 'dispatch-board-v1') laws[id] = { kind: 'rawDispatch', outcomesByCohort: prior.map((_, c) =>
      dispatchLaw(c as DispatchCohort).map(({ raw, mass }) => ({ raw, mass: toWire(mass) }))) };
    else if (id === 'regular-box-v1' || id === 'box-ii-v1') laws[id] = { kind: 'builtin' };
    else {
      const [row] = getCertifiedLawDistribution({ lawId: id, count: 1 }, 0);
      laws[id] = { kind: 'deterministic', pieces: row!.pieces };
    }
  }
  return { key: horizonGapSupplyKey(context, cutoffMs), supply: { prior, laws, epochs } };
}

export function comparisonPrices(stock: Units, gain: readonly [Q, Q, Q]) {
  return KIT_INDICES.map(k => {
    const available = add(q(stock[k]), gain[k]);
    return toWire(available.n ? div(ONE, available) : ZERO);
  });
}
