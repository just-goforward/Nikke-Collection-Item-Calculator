import { expect, it } from 'vitest';
import { canonicalPublicationJson as json } from './canonicalPublicationJson.ts';
import { buildCertifiedSupplySnapshot, type CertifiedSupplyEvent } from './certifiedSupply.ts';
import { validateConditionalSupplyDocument } from './conditionalSupplyDocument.ts';

const dayMs = 86_400_000;
const reset = Date.parse('2026-12-25T05:00:00+09:00');
const asOf = Date.parse('2026-12-25T05:05:00+09:00');
const iso = (time: number) => new Date(time).toISOString();
const trust = {
  domain: 'nikke.production.conditional-joint-supply.v2',
  environment: 'production',
  keyId: 'production-conditional-v1',
};
const pointer = { sequence: 37, candidateId: 'forecast-conditional-fixture', contentHash: 'a'.repeat(64) };
const base = buildCertifiedSupplySnapshot({
  version: 'certified-daily-v4',
  asOf: iso(asOf),
  revision: 'conditional-fixture',
  sourceHash: pointer.contentHash,
  soloPeriods: [],
  collaborationPeriods: [],
});
const ruleId = 'schedule-kit-v4:documented-physical-supply-v2';
const dispatch = [{ lawId: 'dispatch-board-v1', count: 1 }];
const shop = [{ lawId: 'box-ii-v1', count: 5 }];
const weekly = [{ lawId: 'deterministic:10,10,0', count: 1 }];
const soloRefs = [
  [{ lawId: 'regular-box-v1', count: 12 }],
  [{ lawId: 'regular-box-v1', count: 4 }, { lawId: 'box-ii-v1', count: 8 }],
  [{ lawId: 'box-ii-v1', count: 12 }],
];

const dates = Array.from({ length: 15 }, (_, day) => ({
  day,
  gameDay: iso(Date.UTC(2026, 11, 25 + day)).slice(0, 10),
  at: iso(reset + day * dayMs),
}));
const soloOpening = '2026-12-24T21:00:00.000Z';
const soloUrl = 'https://game.naver.com/lounge/nikke/board/detail/101';
const interval = (kind: 'solo' | 'cooperation', startsAt: string, endsAt: string, sourceUrl = soloUrl) =>
  ({ kind, startsAt, endsAt, sourceUrl, sourceHash: 'b'.repeat(64) });
const soloOccurrences = soloRefs.map((refs, day) => ({
  source: 'solo', at: day === 0 ? soloOpening : dates[day]!.at, refs,
}));

function recurringDocument() {
  return {
    ...trust,
    version: 'certified-daily-v4',
    status: 'partial',
    gameDay: '2026-12-25',
    sequence: asOf,
    issuedAt: asOf,
    expiresAt: asOf + 600_000,
    basis: { ...pointer, ruleId },
    futureLawSemantics: 'independent_given_cohort-v1',
    laws: base.laws,
    cohortPriors: ['1', '2', '3', '1'].map(numerator => ({ numerator, denominator: '7' })),
    omissions: ['claim-history', 'unannounced-solo', 'collaboration-premium', 'mail-and-grants'],
    events: [] as ReturnType<typeof interval>[],
    days: dates.map(({ day, gameDay, at }) => ({
      day,
      gameDay,
      occurrences: [
        { source: 'dispatch', at, refs: dispatch },
        ...([4, 11].includes(day) ? [{ source: 'normal-shop', at, refs: shop }] : []),
        ...([5, 12].includes(day) ? [{ source: 'weekly', at, refs: weekly }] : []),
      ],
    })),
  };
}

const validate = (statement: string) => validateConditionalSupplyDocument(statement, base, pointer, asOf, trust);
const recurringEvent = ({ gameDay, at }: (typeof dates)[number], kind: CertifiedSupplyEvent['kind'],
  refs: CertifiedSupplyEvent['refs']): CertifiedSupplyEvent =>
  ({ id: `${kind}:${gameDay}`, gameDate: gameDay, at, kind, status: 'confirmed', refs, ruleId });
const expectedRecurring = dates.flatMap(date => {
  const daily = [recurringEvent(date, 'dispatch', dispatch)];
  if (date.gameDay === '2026-12-29' || date.gameDay === '2027-01-05') {
    daily.push(recurringEvent(date, 'shop', shop));
  }
  if (date.gameDay === '2026-12-30' || date.gameDay === '2027-01-06') {
    const expiresAt = date.gameDay === '2026-12-30' ? '2027-01-04T20:00:00.000Z' : '2027-01-11T20:00:00.000Z';
    daily.push({ ...recurringEvent(date, 'weekly-kits', weekly), expiresAt });
  }
  return daily;
});

it('materializes exactly 15 days of recurring supply without official intervals', () => {
  const result = validate(json(recurringDocument()));

  expect(result.events).toEqual(expectedRecurring);
  expect(result.reset).toBe(reset);
  expect(result.phaseUntil).toBe(Date.parse('2026-12-26T05:00:00+09:00'));
  expect(result.publicRows).toBe(3 + 15 + 19 + base.laws.length);
});

it('materializes confirmed solo days from opening through the exclusive end without adding cooperation supply', () => {
  const doc = recurringDocument();
  doc.events.push(
    interval('solo', soloOpening, '2026-12-27T20:00:00.000Z'),
    interval('cooperation', '2026-12-28T19:00:00.000Z', '2026-12-30T20:00:00.000Z',
      'https://game.naver.com/lounge/nikke/board/detail/102'),
  );
  soloOccurrences.forEach((occurrence, day) => doc.days[day]!.occurrences.push(occurrence));

  const result = validate(json(doc));
  const solo = result.events.filter(event => event.kind === 'solo');

  expect(solo).toMatchObject([
    { gameDate: '2026-12-25', at: soloOpening, dayNumber: 1, refs: soloRefs[0], status: 'confirmed', sourceIds: [soloUrl] },
    { gameDate: '2026-12-26', at: '2026-12-25T20:00:00.000Z', dayNumber: 2, refs: soloRefs[1], status: 'confirmed', sourceIds: [soloUrl] },
    { gameDate: '2026-12-27', at: '2026-12-26T20:00:00.000Z', dayNumber: 3, refs: soloRefs[2], status: 'confirmed', sourceIds: [soloUrl] },
  ]);
  expect(result.events.filter(event => event.kind !== 'solo')).toEqual(expectedRecurring);
  expect(result.phaseUntil).toBe(Date.parse(soloOpening));
  expect(result.publicRows).toBe(3 + 2 + 15 + 22 + base.laws.length);
});

it.each<[string, (doc: ReturnType<typeof recurringDocument>) => string]>([
  ['non-array events', doc => json({ ...doc, events: {} })],
  ['more than 64 otherwise valid intervals', doc => json({
    ...doc,
    events: Array.from({ length: 65 }, (_, index) => interval(
      'cooperation', iso(reset + index * 120_000), iso(reset + index * 120_000 + 60_000),
    )),
  })],
  ['a solo occurrence without an official interval', doc => {
    doc.days[0]!.occurrences.push(soloOccurrences[0]!);
    return json(doc);
  }],
  ['a missing Tuesday shop occurrence', doc => {
    doc.days[4]!.occurrences.pop();
    return json(doc);
  }],
  ['a different content hash at the current basis sequence', doc => json({
    ...doc, basis: { ...doc.basis, contentHash: 'c'.repeat(64) },
  })],
  ['an older basis sequence', doc => json({ ...doc, basis: { ...doc.basis, sequence: pointer.sequence - 1 } })],
  ['an expiry at issuance', doc => json({ ...doc, expiresAt: doc.issuedAt })],
  ['an expiry beyond the 15-minute issue window', doc => json({ ...doc, expiresAt: doc.issuedAt + 900_001 })],
  ['an issue time outside the game day', doc => json({
    ...doc, sequence: reset - 1, issuedAt: reset - 1, expiresAt: reset + 600_000,
  })],
  ['non-canonical JSON', doc => `${json(doc)}\n`],
  ['the wrong domain', doc => json({ ...doc, domain: 'nikke.preview.conditional-joint-supply.v2' })],
  ['the wrong key ID', doc => json({ ...doc, keyId: 'production-conditional-unknown' })],
  ['the wrong environment', doc => json({ ...doc, environment: 'preview' })],
])('rejects %s', (_defect, tamper) => {
  expect(() => validate(tamper(recurringDocument()))).toThrow('preview_joint_invalid');
});
