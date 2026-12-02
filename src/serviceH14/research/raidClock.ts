import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import productionTrust from '../../../site-worker/production-forecast.proposed.json' with { type: 'json' };
import previewTrust from '../../../preview-gateway/trust.json' with { type: 'json' };
import { add, q, type Q, ZERO } from '../../../shared/certifiedRational.ts';
import { certifiedCohortWeights, expectedCertifiedRefs, isCertifiedEventModeled, type CertifiedSupplyEvent } from '../../../shared/certifiedSupply.ts';
import { CONDITIONAL_OMISSIONS, validateConditionalSupplyDocument } from '../../../shared/conditionalSupplyDocument.ts';
import { decodePublicationBase64, verifyPublicationBytes, verifyPublicationSignature, type PublicationBytes, type SignedPublicationBytes } from '../../../shared/forecastPublicationBytes.ts';
import { GAME_DAY_MS, gameDayStartMs } from '../../../shared/gameDay.ts';

export type DatedEpoch = {
  at: number; elapsed: Q; events: readonly CertifiedSupplyEvent[]; expected: readonly [Q, Q, Q];
};
const fixture = '.artifacts/research-fixtures/live-preview-forecast.json';

/** Replay the captured forecast, not a newly aged or extrapolated publication. */
export async function loadRaidClock(asOf?: string) {
  const bytes = await readFile(new URL(`../../../${fixture}`, import.meta.url));
  const capture = JSON.parse(bytes.toString()) as {
    capturedAt: string; legacy: PublicationBytes; joint: SignedPublicationBytes;
  };
  const { pointer, snapshot } = await verifyPublicationBytes({
    pointer: capture.legacy.pointer, artifact: capture.legacy.artifact,
  }, { environment: 'production', keyId: productionTrust.keyId,
    publicKeyBase64: productionTrust.publicKeyBase64, minimumSequence: 0 });
  if (!snapshot) throw new Error('raid clock requires an active certified snapshot');
  const key = await crypto.subtle.importKey('raw', decodePublicationBase64(previewTrust.publicKeyBase64),
    'Ed25519', false, ['verify']);
  const { statement, signature } = capture.joint;
  await verifyPublicationSignature({ statement, signature }, key);
  const joint = validateConditionalSupplyDocument(statement, snapshot, pointer, Date.parse(capture.capturedAt),
    { ...previewTrust, domain: 'nikke.preview.conditional-joint-supply.v2' });
  const start = asOf === undefined ? joint.doc.issuedAt + 1000 : Date.parse(asOf);
  const until = Date.parse(snapshot.coverage.until);
  if (!(start >= joint.doc.issuedAt && start < until)) throw new RangeError('asOf outside forecast replay');
  const jointUntil = joint.reset + 15 * GAME_DAY_MS;
  const events = [...joint.events, ...snapshot.events.filter(e =>
    Date.parse(e.at) >= jointUntil && isCertifiedEventModeled(snapshot, e))];
  const round = snapshot.soloRounds.map(r => ({ ...r,
    day3: gameDayStartMs(Date.parse(`${r.startGameDate}T05:00:00+09:00`)) + 2 * GAME_DAY_MS,
  })).filter(r => r.day3 > start).sort((a, b) => a.day3 - b.day3)[0];
  if (!round || round.status === 'unverified' || round.day3 >= until || !snapshot.coverage.future.complete)
    throw new RangeError('no covered next raid Day 3');
  const cutoff = round.day3;
  const prior = certifiedCohortWeights(undefined, snapshot.version);
  const byTime = new Map<number, CertifiedSupplyEvent[]>();
  for (const event of events) {
    const at = Date.parse(event.at);
    if (at < start || at >= until || !event.refs.some(ref => ref.count > 0)) continue;
    const group = byTime.get(at);
    if (group) group.push(event);
    else byTime.set(at, [event]);
  }
  const dated: DatedEpoch[] = [...byTime].sort(([a], [b]) => a - b).map(([at, group]) => ({
    at, elapsed: q(at - start, GAME_DAY_MS), events: group,
    expected: expectedCertifiedRefs(group.flatMap(e => e.refs), prior, { laws: snapshot.laws }),
  }));
  const epochs = dated.filter(e => e.at < cutoff);
  const recovery = dated.filter(e => e.at >= cutoff);
  const gRaid: [Q, Q, Q] = [ZERO, ZERO, ZERO];
  for (const epoch of epochs)
    for (const k of [0, 1, 2] as const) gRaid[k] = add(gRaid[k], epoch.expected[k]);
  return { asOf: start, cutoff, round: round.round, epochs, recovery, gRaid, prior, laws: snapshot.laws,
    provenance: { fixture, sha256: createHash('sha256').update(bytes).digest('hex'), capturedAt: capture.capturedAt,
      pointer, joint: joint.doc, jointUntil, jointOmissions: CONDITIONAL_OMISSIONS,
      snapshotAsOf: snapshot.asOf, revision: snapshot.revision, sourceHash: snapshot.sourceHash,
      version: snapshot.version, futureLawSemantics: snapshot.futureLawSemantics,
      sourceStatus: snapshot.sourceStatus, coverage: snapshot.coverage, warnings: snapshot.warnings,
      sources: snapshot.provenance, cadence: snapshot.cadence, roundLedgerEntry: round,
      deadlineStatus: recovery.find(e => e.at === cutoff)?.events.find(e => e.kind === 'solo')?.status ?? round.status,
      recoveryUntil: until } };
}

export type RaidClock = Awaited<ReturnType<typeof loadRaidClock>>;
