import { KIT_ORDER } from '../shared/game';
import { projectServiceCertifiedResult } from '../src/hooks/serviceCertifiedPresentation';
import type { ServiceCertifiedAdapter } from '../src/hooks/serviceCertifiedTypes';
import type { Bound, ServiceH14Output } from '../src/serviceH14/types';
import { assertCertifiedRuntimeSupplySnapshot, type CertifiedSupplySnapshot } from '../shared/certifiedSupply';
import { canonicalPublicationJson } from '../shared/canonicalPublicationJson';
import { encodeBase64 } from '../shared/forecastPublication';
import { verifyPublicationSignature } from '../shared/forecastPublicationBytes';
import { publicationBytesHash } from '../shared/publicationBytesHash';
import { B_CONDITIONAL_PROJECTION_POLICY, type BConditionalSupplyReference } from '../shared/publicSupplyReference';
import candidates from '../forecast-dispatcher/src/fixtures/staging-publication-candidates.json';
import { retainVerifiedConditionalAcquisition } from '../src/analytics/decisionAcquisition';

// Inject only the result boundary. The real B projection, action ownership,
// O/X dialogs, stock transitions, stats queue, and HTTP client run in Chromium.
const waitAt = '2030-01-02T03:00:00.000Z';
const hash = 'a'.repeat(64);
const q = (n: number) => ({ numerator: String(n), denominator: '1' });
const bound = (n: number): Bound => ({ estimate: n, lower: n, upper: n });

type FixtureJoint = {
  snapshot: CertifiedSupplySnapshot;
  supplyReference: BConditionalSupplyReference;
  forecastId: string;
};

// This fixture replaces the solver/forecast adapter, not the analytics bridge.
// Exercise its acquisition binding with a signed local statement's digest and
// public bounds. The production HTTP admission and lease checks are out of scope.
async function fixtureJoint(): Promise<FixtureJoint> {
  const candidate = JSON.parse(candidates[0]!);
  const base = assertCertifiedRuntimeSupplySnapshot(candidate.certifiedSnapshot);
  const domain = 'nikke.production.conditional-joint-supply.v2';
  const publicationContentHash = await publicationBytesHash(canonicalPublicationJson(candidate));
  const issuedAt = Date.parse(base.asOf);
  const expiresAt = issuedAt + 10 * 60_000;
  const document = { domain, basis: { contentHash: publicationContentHash }, sequence: issuedAt,
    issuedAt, expiresAt, gameDay: base.coverage.currentDay };
  const statement = canonicalPublicationJson(document);
  const keys = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  const signature = await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(statement));
  await verifyPublicationSignature({ statement, signature: encodeBase64(new Uint8Array(signature)) }, keys.publicKey);
  const conditionalStatementHash = await publicationBytesHash(statement);
  return {
    forecastId: candidate.forecastId,
    snapshot: { ...base, revision: `production-conditional-${document.sequence}`,
      sourceHash: conditionalStatementHash, provenance: [domain, publicationContentHash] },
    supplyReference: { publicationContentHash, projectionPolicyVersion: B_CONDITIONAL_PROJECTION_POLICY,
      conditionalStatementHash, gameDay: document.gameDay, slotStart: new Date(issuedAt).toISOString(),
      slotEnd: new Date(expiresAt).toISOString() },
  };
}

export function createServiceCertifiedAdapter(): ServiceCertifiedAdapter {
  let id = 0;
  const sessionId = crypto.randomUUID();
  let jointPromise: Promise<FixtureJoint> | undefined;
  return {
    invalidateSolve() {},
    checkForecastBoundary: () => true,
    async dispose() {},
    async solveBestAvailable(input) {
      const joint = await (jointPromise ??= fixtureJoint());
      const { snapshot, forecastId } = joint;
      const { start, stock } = input;
      const wait = start.grade === 'R' && start.level === 14 && stock.yellow >= 10;
      const kit = start.level === 15 ? null : wait ? 'yellow' : KIT_ORDER.find(color => stock[color] >= 10) ?? null;
      const uses = kit ? (kit === 'blue' && start.grade === 'R' && start.level === 0 && start.exp === 0 && stock.blue >= 40 ? 4 : 1) : 0;
      const pieces = uses * 10;
      const p = bound(1), c = bound(pieces), zero = bound(0);
      const output: ServiceH14Output = {
        status: 'complete', reason: null, schemaVersion: 1, numericalContract: 'bounded-error-h14-v1',
        profile: { id: 'service-fused-h14-v1', environment: 'service-candidate', policy: 'adaptive-next-batch-balanced-v1',
          horizon: 14, codeHash: hash, exactWasmHash: hash, numericalContract: 'bounded-error-h14-v1' },
        request: { id: ++id, generation: id, sessionId }, inputSha256: id.toString(16).padStart(64, '0'),
        forecastIdentity: { forecastId, snapshotRevision: snapshot.revision, sourceHash: snapshot.sourceHash, snapshotHash: hash },
        pricingWeights: null, elapsedMs: 1, diagnostics: {},
        current: {
          status: start.level === 15 ? 'complete' : kit ? 'use_certified' : 'preserve',
          kit, uses, pieces, optimalActionMask: kit ? 1 << KIT_ORDER.indexOf(kit) : 0,
          certification: 'exact_rational_finite_inventory_v1',
          value: {
            successP: q(1), expectedTotalConsumptionC: q(pieces), weightedExpectedConsumptionB: q(pieces),
            expectedConsumed: [q(kit === 'blue' ? pieces : 0), q(kit === 'purple' ? pieces : 0), q(kit === 'yellow' ? pieces : 0)],
            display: { successP: 1, expectedTotalConsumptionC: pieces, weightedExpectedConsumptionB: pieces },
          },
        },
        accuracy: { kind: 'deterministic-bound', confidence: null, practical: true, strict: true,
          maxProbabilityWidth: 0, maxPieceWidth: 0, maxRiskWidth: 0 },
        records: Array.from({ length: 15 }, (_, day) => ({ day, prefixKey: `fixture-${day}`, equalityKey: null,
          value: { p, b: c, c, consumed: [kit === 'blue' ? c : zero, kit === 'purple' ? c : zero, kit === 'yellow' ? c : zero] },
          risk: { meanSuccessP: p, insufficientGainMass: zero, noFurtherWaitCertifiedMass: p, renewedWaitUpperBound: zero },
        })),
        decision: wait ? { status: 'wait', day: 1 } : { status: 'no_wait_basis', day: null },
        adaptive: {
          mathematical: wait ? 'wait' : 'use_now', actionable: wait ? 'wait' : 'no_material_wait',
          firstKit: kit, practicalFirstKit: kit, practicalBatchUses: uses, nextDay: 1, nextAt: waitAt,
          delta: wait ? { lower: 1, upper: 1 } : { lower: 0, upper: 0 },
        },
      };
      const solved = projectServiceCertifiedResult(input, output, true);
      solved.result.certified.previewConditional = true;
      solved.result.certified.previewSourceStatus = 'uncertain';
      retainVerifiedConditionalAcquisition(solved.result, input, joint);
      return solved;
    },
  };
}
