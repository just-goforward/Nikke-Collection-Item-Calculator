import { readBoundedBytes } from "../../shared/boundedHttp.ts";
import { assertCertifiedRuntimeSupplySnapshot } from "../../shared/certifiedSupply.ts";
import { isPublicationVersionPair } from "../../shared/certifiedVersionPolicy.ts";
import { validateConditionalSupplyDocument } from "../../shared/conditionalSupplyDocument.ts";
import { OutcomeAnalyticsError } from "../../shared/decisionOutcomeV4.ts";
import { publicationHash } from "../../shared/forecastPublication.ts";
import { assertPublicationChannel, ARTIFACT_DOMAIN, decodePublicationBase64, POINTER_DOMAIN,
  publicationBytesHash, verifyPublicationSignature,
  type ArtifactStatement, type PointerStatement, type PublicationBytes, type SignedPublicationBytes,
} from "../../shared/forecastPublicationBytes.ts";
import { B_CONDITIONAL_PROJECTION_POLICY, type BConditionalSupplyReference } from "../../shared/publicSupplyReference.ts";
import legacyKey from "../../site-worker/production-forecast.proposed.json" with { type: "json" };
import conditionalKey from "../../site-worker/production-root-release-v1.json" with { type: "json" };
import type { PreparedBPublication } from "./outcome-public-store.ts";

const B_PUBLICATION_TRUST = {
  legacy: { environment: "production" as const, keyId: legacyKey.keyId, publicKeyBase64: legacyKey.publicKeyBase64 },
  joint: { environment: "production" as const, domain: conditionalKey.domain, keyId: conditionalKey.keyId,
    publicKeyBase64: conditionalKey.publicKeyBase64 },
};
const ORIGIN = "https://nikkecollection.com";
const keys = new Map<string, CryptoKey>();
const documents = new Map<string, {
  copy: PreparedBPublication; bytes: number; rows: number; started: number; monotonicStart: number;
}>();

export function resetBOutcomePublicationCacheForTests() {
  keys.clear();
  documents.clear();
}

function refused(): never { throw new OutcomeAnalyticsError(409, "b_supply_basis_unverified"); }
function unavailable(): never { throw new OutcomeAnalyticsError(503, "b_supply_basis_unavailable", true); }
function workBudgetExceeded(): never { throw new OutcomeAnalyticsError(503, "publication_work_budget_exceeded"); }

async function verificationKey(publicKeyBase64: string): Promise<CryptoKey> {
  const cached = keys.get(publicKeyBase64);
  if (cached) return cached;
  const key = await crypto.subtle.importKey("raw", decodePublicationBase64(publicKeyBase64), "Ed25519", false, ["verify"]);
  keys.set(publicKeyBase64, key);
  return key;
}

function checkLease(remaining: number) {
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 60_000) refused();
}

// The shared wire verifier cannot accept a pre-imported key.
async function verifyBase(wire: PublicationBytes, trust: typeof B_PUBLICATION_TRUST.legacy, asOf: number, contentHash: string) {
  const key = await verificationKey(trust.publicKeyBase64);
  await verifyPublicationSignature(wire.pointer, key);
  const pointer: PointerStatement = JSON.parse(wire.pointer.statement);
  if (Object.keys(pointer).sort().join(",") !== "candidateId,contentHash,domain,environment,issuedAt,keyId,mode,operationId,sequence" ||
      pointer.domain !== POINTER_DOMAIN || pointer.environment !== trust.environment || pointer.keyId !== trust.keyId ||
      !Number.isSafeInteger(pointer.sequence) || pointer.sequence < 10 ||
      !Number.isSafeInteger(pointer.issuedAt) || pointer.issuedAt <= 0 || pointer.issuedAt > asOf ||
      typeof pointer.operationId !== "string" || !/^\d{1,24}$/.test(pointer.operationId) ||
      pointer.mode !== "active" || typeof pointer.candidateId !== "string" ||
      !/^forecast-[a-z0-9-]{8,120}$/.test(pointer.candidateId) ||
      pointer.contentHash !== contentHash || !/^[a-f0-9]{64}$/.test(contentHash) ||
      !wire.artifact || Object.keys(wire.artifact).sort().join(",") !== "authorization,candidate") refused();
  const { authorization, candidate: bytes } = wire.artifact;
  await verifyPublicationSignature(authorization, key);
  const artifact: ArtifactStatement = JSON.parse(authorization.statement);
  if (Object.keys(artifact).sort().join(",") !== "candidateId,contentHash,domain,environment,keyId" ||
      artifact.domain !== ARTIFACT_DOMAIN || artifact.environment !== trust.environment || artifact.keyId !== trust.keyId ||
      artifact.candidateId !== pointer.candidateId || artifact.contentHash !== contentHash ||
      typeof bytes !== "string" || await publicationBytesHash(bytes) !== contentHash) refused();
  const candidate = JSON.parse(bytes);
  assertPublicationChannel(candidate);
  if (!isPublicationVersionPair(candidate.payloadVersion, candidate.rulesVersion) ||
      candidate.candidateId !== pointer.candidateId ||
      !["crosschecked", "x_unavailable"].includes(candidate.sourceStatus)) refused();
  return { pointer, snapshot: assertCertifiedRuntimeSupplySnapshot(candidate.certifiedSnapshot) };
}

/** Independently fetch only the two public primaries. No request-supplied URL,
 * keys, signature, candidate bytes, auth headers or freshness attestations. */
export async function resolveBOutcomePublication(ref: BConditionalSupplyReference,
  limits: { maxPublicRows: number; maxPublicBytes: number },
  trust = B_PUBLICATION_TRUST, read: typeof fetch = fetch, now = Date.now): Promise<PreparedBPublication> {
  try {
    const started = now(), monotonicStart = performance.now();
    const cacheKey = JSON.stringify([ref.publicationContentHash, ref.conditionalStatementHash,
      trust.legacy.environment, trust.legacy.keyId, trust.legacy.publicKeyBase64,
      trust.joint.environment, trust.joint.domain, trust.joint.keyId, trust.joint.publicKeyBase64]);
    const cached = documents.get(cacheKey);
    if (cached && started >= cached.started && started < cached.copy.validUntil &&
        monotonicStart - cached.monotonicStart < cached.copy.validUntil - cached.started) {
      const expected = cached.copy.reference;
      if (ref.projectionPolicyVersion !== expected.projectionPolicyVersion || ref.gameDay !== expected.gameDay ||
          Date.parse(ref.slotStart) !== Date.parse(expected.slotStart) ||
          Date.parse(ref.slotEnd) !== Date.parse(expected.slotEnd)) refused();
      if (cached.bytes > limits.maxPublicBytes || cached.rows > limits.maxPublicRows) workBudgetExceeded();
      return cached.copy;
    }
    const signal = AbortSignal.timeout(5000);
    const readPublic = async (path: string, max: number) => {
      let response: Response;
      try {
        response = await read(ORIGIN + path, { method: "GET", cache: "no-store", redirect: "manual", signal });
      } catch {
        unavailable();
      }
      if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") {
        try { await response.body?.cancel(); } finally {
          if (response.status === 429 || response.status >= 500 || signal.aborted) unavailable();
          refused();
        }
      }
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedBytes(response, max, "publication_work_budget_exceeded");
      } catch (error) {
        if (error instanceof Error && error.message === "publication_work_budget_exceeded") workBudgetExceeded();
        unavailable();
      }
      if (signal.aborted) unavailable();
      return { size: bytes.length, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
    };
    // Charge both responses to ONE ceiling before decoding the second body.
    const joint = await readPublic("/api/joint-supply/v2", Math.min(limits.maxPublicBytes, 65_536));
    const j = joint.value as SignedPublicationBytes & { remainingMs: number };
    if (!j || Object.keys(j).sort().join(",") !== "remainingMs,signature,statement") refused();
    checkLease(j.remainingMs);
    if (await publicationBytesHash(j.statement) !== ref.conditionalStatementHash) refused();
    const key = await verificationKey(trust.joint.publicKeyBase64);
    await verifyPublicationSignature({ statement: j.statement, signature: j.signature }, key);
    const base = await readPublic("/api/forecast", limits.maxPublicBytes - joint.size);
    const b = base.value as PublicationBytes & { remainingMs: number };
    if (!b || Object.keys(b).sort().join(",") !== "artifact,pointer,remainingMs" || !b.artifact) refused();
    checkLease(b.remainingMs);
    const wire = { pointer: b.pointer, artifact: b.artifact };
    const { pointer: p, snapshot } = await verifyBase(wire, trust.legacy, started, ref.publicationContentHash);
    const { doc, publicRows, phaseUntil } = validateConditionalSupplyDocument(j.statement, snapshot, p, started, trust.joint);
    if (publicRows > limits.maxPublicRows) workBudgetExceeded();
    if (doc.basis.sequence !== p.sequence || doc.basis.contentHash !== p.contentHash || doc.basis.candidateId !== p.candidateId ||
        ref.projectionPolicyVersion !== B_CONDITIONAL_PROJECTION_POLICY ||
        doc.gameDay !== ref.gameDay || doc.issuedAt !== Date.parse(ref.slotStart) || doc.expiresAt !== Date.parse(ref.slotEnd) ||
        doc.issuedAt > started) refused();
    const validUntil = Math.min(started + b.remainingMs, started + j.remainingMs, doc.expiresAt, phaseUntil);
    const slotId = await publicationHash(ref);
    const completed = now();
    if (signal.aborted) unavailable();
    if (completed < started || completed >= validUntil ||
        performance.now() - monotonicStart >= validUntil - started) refused();
    const copy = { publication: { contentHash: ref.publicationContentHash, wire }, reference: { ...ref }, slotId,
      normalizedDigest: ref.conditionalStatementHash, statement: j.statement, signature: j.signature, validUntil };
    for (const [key, entry] of documents) if (entry.copy.validUntil <= completed) documents.delete(key);
    documents.set(cacheKey, { copy, bytes: base.size + joint.size, rows: publicRows, started, monotonicStart });
    return copy;
  } catch (error) {
    if (error instanceof OutcomeAnalyticsError) throw error;
    refused();
  }
}
