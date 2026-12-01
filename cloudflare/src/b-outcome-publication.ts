import { readBoundedBytes } from "../../shared/boundedHttp.ts";
import { validateConditionalSupplyDocument } from "../../shared/conditionalSupplyDocument.ts";
import { OutcomeAnalyticsError } from "../../shared/decisionOutcomeV4.ts";
import { publicationHash } from "../../shared/forecastPublication.ts";
import { decodePublicationBase64, publicationBytesHash, verifyPublicationBytes, verifyPublicationSignature,
  type PublicationBytes, type SignedPublicationBytes } from "../../shared/forecastPublicationBytes.ts";
import type { BConditionalSupplyReference } from "../../shared/publicSupplyReference.ts";
import legacyKey from "../../site-worker/production-forecast.proposed.json" with { type: "json" };
import conditionalKey from "../../site-worker/production-root-release-v1.json" with { type: "json" };
import type { PreparedBPublication } from "./outcome-public-store.ts";

const B_PUBLICATION_TRUST = {
  legacy: { environment: "production" as const, keyId: legacyKey.keyId, publicKeyBase64: legacyKey.publicKeyBase64 },
  joint: { environment: "production" as const, domain: conditionalKey.domain, keyId: conditionalKey.keyId,
    publicKeyBase64: conditionalKey.publicKeyBase64 },
};
const ORIGIN = "https://nikkecollection.com";
function refused(): never { throw new OutcomeAnalyticsError(409, "b_supply_basis_unverified"); }
function checkLease(remaining: number) {
  if (!Number.isSafeInteger(remaining) || remaining <= 0 || remaining > 60_000) refused();
}

/** Independently fetch only the two public primaries. No request-supplied URL,
 * keys, signature, candidate bytes, auth headers or freshness attestations. */
export async function resolveBOutcomePublication(ref: BConditionalSupplyReference,
  limits: { maxPublicRows: number; maxPublicBytes: number },
  trust = B_PUBLICATION_TRUST, read: typeof fetch = fetch, now = Date.now): Promise<PreparedBPublication> {
  try {
    const started = now(), monotonicStart = performance.now(), signal = AbortSignal.timeout(5000);
    const readPublic = async (path: string, max: number) => {
      const response = await read(ORIGIN + path, { method: "GET", cache: "no-store", redirect: "manual", signal });
      if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "application/json") {
        await response.body?.cancel(); refused();
      }
      const bytes = await readBoundedBytes(response, max, "publication_work_budget_exceeded");
      return { size: bytes.length, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
    };
    // Charge both responses to ONE ceiling before decoding the second body.
    const joint = await readPublic("/api/joint-supply/v2", Math.min(limits.maxPublicBytes, 65_536));
    const j = joint.value as SignedPublicationBytes & { remainingMs: number };
    if (!j || Object.keys(j).sort().join(",") !== "remainingMs,signature,statement") refused();
    checkLease(j.remainingMs);
    if (await publicationBytesHash(j.statement) !== ref.conditionalStatementHash) refused();
    const key = await crypto.subtle.importKey("raw", decodePublicationBase64(trust.joint.publicKeyBase64), "Ed25519", false, ["verify"]);
    await verifyPublicationSignature({ statement: j.statement, signature: j.signature }, key);
    const base = await readPublic("/api/forecast", limits.maxPublicBytes - joint.size);
    const b = base.value as PublicationBytes & { remainingMs: number };
    if (!b || Object.keys(b).sort().join(",") !== "artifact,pointer,remainingMs" || !b.artifact) refused();
    checkLease(b.remainingMs);
    const wire = { pointer: b.pointer, artifact: b.artifact };
    const verified = await verifyPublicationBytes(wire, { ...trust.legacy, minimumSequence: 10 });
    const p = verified.pointer;
    if (!verified.snapshot || p.mode !== "active" || p.issuedAt > started || p.contentHash !== ref.publicationContentHash) refused();
    const { doc, publicRows, phaseUntil } = validateConditionalSupplyDocument(j.statement, verified.snapshot, p, started, trust.joint);
    if (publicRows > limits.maxPublicRows) throw new OutcomeAnalyticsError(503, "publication_work_budget_exceeded");
    if (doc.basis.sequence !== p.sequence || doc.basis.contentHash !== p.contentHash || doc.basis.candidateId !== p.candidateId ||
        doc.gameDay !== ref.gameDay || doc.issuedAt !== Date.parse(ref.slotStart) || doc.expiresAt !== Date.parse(ref.slotEnd) ||
        doc.issuedAt > started) refused();
    const validUntil = Math.min(started + b.remainingMs, started + j.remainingMs, doc.expiresAt, phaseUntil);
    const slotId = await publicationHash(ref);
    const completed = now();
    if (signal.aborted || completed < started || completed >= validUntil ||
        performance.now() - monotonicStart >= validUntil - started) refused();
    return { publication: { contentHash: p.contentHash, wire }, reference: ref, slotId,
      normalizedDigest: ref.conditionalStatementHash, statement: j.statement, signature: j.signature, validUntil };
  } catch (error) {
    if (error instanceof OutcomeAnalyticsError) throw error;
    if (error instanceof Error && error.message === "publication_work_budget_exceeded")
      throw new OutcomeAnalyticsError(503, "publication_work_budget_exceeded");
    refused();
  }
}
