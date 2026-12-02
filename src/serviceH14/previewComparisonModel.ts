import { add, div, ONE, q, toWire, ZERO, type Q } from '../../shared/certifiedRational.ts';
import {
  certifiedCohortWeights, certifiedRecurringRate, expectedCertifiedRefs, isCertifiedEventModeled,
  type CertifiedSupplyEvent,
} from '../../shared/certifiedSupply.ts';
import {
  convolveCertifiedDistributions, getCertifiedLawDistribution, type DispatchCohort, type ExactSupplyOutcome,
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

export function compileComparisonModel(context: PreviewComparisonContext, forecast = comparisonForecast(context)) {
  const base = context.baseSnapshot;
  const joint = context.mode === 'conditional-joint' ? context.jointSnapshot : undefined;
  const { asOf, raid } = forecast;
  const prior = certifiedCohortWeights(undefined, base.version);
  const laws = { laws: base.laws };
  const groups = new Map<number, CertifiedSupplyEvent[]>();
  if (raid) {
    const from = joint ? Date.parse(joint.coverage.from) : Infinity;
    const until = joint ? Date.parse(joint.coverage.until) : Infinity;
    const include = (event: CertifiedSupplyEvent, conditional: boolean) => {
      const at = Date.parse(event.at);
      if (at <= asOf || at >= raid.cutoff || (conditional ? at < from || at >= until : joint && at < until) ||
          !event.refs.some(ref => ref.count > 0) || !isCertifiedEventModeled(conditional ? joint! : base, event)) return;
      const existing = groups.get(at);
      if (existing) existing.push(event);
      else groups.set(at, [event]);
    };
    for (const event of joint?.events ?? []) include(event, true);
    for (const event of base.events) include(event, false);
  }
  const epochs = [...groups].sort(([a], [b]) => a - b).map(([at, events]) => ({
    at, elapsed: toWire(q(at - asOf, GAME_DAY_MS)), refs: events.flatMap(e => e.refs),
  }));
  const gain = raid ? expectedCertifiedRefs(epochs.flatMap(e => e.refs), prior, laws) : certifiedRecurringRate(base);
  return { ...forecast, gain, epochs, prior: prior.map(toWire),
    wireEpoch(epoch: typeof epochs[number]) {
      const byCohort = prior.map((_, cohort) => {
        let rows: readonly ExactSupplyOutcome[] = [{ pieces: [0, 0, 0], mass: ONE }];
        for (const ref of epoch.refs) {
          const unit = getCertifiedLawDistribution({ lawId: ref.lawId, count: 1 }, cohort as DispatchCohort, laws);
          for (let i = 0; i < ref.count; i++) rows = convolveCertifiedDistributions(rows, unit);
        }
        return rows.map(({ pieces, mass }) => ({ pieces, mass: toWire(mass) }));
      });
      return { at: epoch.at, byCohort };
    },
  };
}

export function comparisonPrices(stock: Units, gain: readonly [Q, Q, Q]) {
  return KIT_INDICES.map(k => {
    const available = add(q(stock[k]), gain[k]);
    return toWire(available.n ? div(ONE, available) : ZERO);
  });
}
