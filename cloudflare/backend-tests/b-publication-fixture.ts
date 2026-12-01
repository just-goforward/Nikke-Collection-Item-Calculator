import candidates from "../../forecast-dispatcher/src/fixtures/staging-publication-candidates.json" with { type: "json" };
import { assertCertifiedRuntimeSupplySnapshot, certifiedCohortWeights } from "../../shared/certifiedSupply.ts";
import { toWire } from "../../shared/certifiedRational.ts";
import { GAME_DAY_MS as DAY, gameDayKey, gameDayStartMs } from "../../shared/gameDay.ts";
import { canonicalPublicationJson, encodeBase64, publicationHash, signPublication,
  POINTER_DOMAIN, ARTIFACT_DOMAIN } from "../../shared/forecastPublication.ts";
import { publicationWire } from "../../shared/forecast-publication/consumer-wire.ts";
import { publicationBytesHash } from "../../shared/publicationBytesHash.ts";
import { B_CONDITIONAL_PROJECTION_POLICY } from "../../shared/publicSupplyReference.ts";

export const B_TEST_PRODUCER = { producerVersion: "service-fused-h14-v1", producerCodeHash: "b".repeat(64) };
export const B_TEST_CONFIG = {
  SITE_ENV: "production", B_OUTCOME_PROFILE: "b-outcome-v1", B_OUTCOME_PRODUCERS: JSON.stringify([B_TEST_PRODUCER]),
  OUTCOME_FACTS_SCHEMA_VERSION: "4", OUTCOME_FACTS_DAILY_WRITE_ATTEMPTS: "100", OUTCOME_FACTS_MAX_PUBLIC_ROWS: "1000",
  OUTCOME_FACTS_MAX_PUBLIC_BYTES: "1000000", OUTCOME_FACTS_MAX_MAINTENANCE_AGE_MS: "60000",
  OUTCOME_FACTS_MAX_OVERDUE_MS: "0", OUTCOME_FACTS_MAX_BACKLOG_ROWS: "0",
  OUTCOME_FACTS_MAINTENANCE_ENABLED: "true", OUTCOME_FACTS_MAINTENANCE_ROWS: "10",
};

/** Two ephemeral test-only keys, real legacy fixture and independent expected
 * public occurrences. No production calls, key material or historical reports. */
export async function signedBPrimaries(now: number) {
  const candidate = JSON.parse(candidates[0]!);
  const snapshot = assertCertifiedRuntimeSupplySnapshot(candidate.certifiedSnapshot), rule = snapshot.rules[0]!;
  const legacyKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const jointKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKey = async (key: CryptoKey) => encodeBase64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
  const trust = {
    legacy: { environment: "production" as const, keyId: "test-legacy", publicKeyBase64: await publicKey(legacyKeys.publicKey) },
    joint: { environment: "production" as const, domain: "nikke.production.conditional-joint-supply.v2",
      keyId: "test-conditional", publicKeyBase64: await publicKey(jointKeys.publicKey) },
  };
  const common = { environment: "production" as const, keyId: trust.legacy.keyId, candidateId: candidate.candidateId,
    contentHash: await publicationHash(candidate) };
  const pointer = await signPublication({ ...common, domain: POINTER_DOMAIN, mode: "active", sequence: 11,
    operationId: "12345", issuedAt: now - 1000 }, legacyKeys.privateKey);
  const authorization = await signPublication({ ...common, domain: ARTIFACT_DOMAIN }, legacyKeys.privateKey);
  const base = { ...publicationWire({ pointer, artifact: { authorization, candidate } }), remainingMs: 60000 };
  const reset = gameDayStartMs(now), iso = (ms: number) => new Date(ms).toISOString();
  const issuedAt = Math.max(reset, now - 1000), expiresAt = Math.min(reset + DAY, issuedAt + 900000);
  const doc = { domain: trust.joint.domain, environment: "production", keyId: trust.joint.keyId,
    status: "partial", sequence: issuedAt, issuedAt, expiresAt, gameDay: gameDayKey(now),
    version: snapshot.version, futureLawSemantics: snapshot.futureLawSemantics, laws: snapshot.laws,
    cohortPriors: certifiedCohortWeights(undefined, snapshot.version).map(toWire),
    omissions: ["claim-history", "unannounced-solo", "collaboration-premium", "mail-and-grants"],
    basis: { contentHash: common.contentHash, candidateId: candidate.candidateId, sequence: 11, ruleId: rule.id },
    events: [{ kind: "cooperation", startsAt: iso(reset), endsAt: iso(reset + DAY), sourceHash: "a".repeat(64),
      sourceUrl: "https://game.naver.com/lounge/nikke/board/detail/12345" }],
    days: Array.from({ length: 15 }, (_, day) => {
      const t = reset + day * DAY, weekday = new Date(t + 9 * 3600000).getUTCDay(), at = iso(t);
      return { day, gameDay: gameDayKey(t), occurrences: [{ source: "dispatch", at, refs: rule.dispatch },
        ...(weekday === 2 ? [{ source: "normal-shop", at, refs: rule.normalShop }] : []),
        ...(weekday === 3 ? [{ source: "weekly", at, refs: rule.weeklyFixed! }] : [])] };
    }),
  };
  const signDoc = async (value: unknown) => {
    const statement = canonicalPublicationJson(value);
    const sig = await crypto.subtle.sign("Ed25519", jointKeys.privateKey, new TextEncoder().encode(statement));
    return { statement, signature: encodeBase64(new Uint8Array(sig)), remainingMs: 60000 };
  };
  const joint = await signDoc(doc);
  const reference = { publicationContentHash: common.contentHash, projectionPolicyVersion: B_CONDITIONAL_PROJECTION_POLICY,
    conditionalStatementHash: await publicationBytesHash(joint.statement), gameDay: doc.gameDay,
    slotStart: iso(issuedAt), slotEnd: iso(expiresAt) } as const;
  return { base, joint, reference, trust, doc, signDoc };
}
