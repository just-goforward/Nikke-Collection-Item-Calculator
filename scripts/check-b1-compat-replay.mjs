import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";
import { conditionalTimeline, SUPPLY_RULE } from "../preview-publication/src/supply.ts";
import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import { toWire } from "../shared/certifiedRational.ts";
import { certifiedCohortWeights } from "../shared/certifiedSupply.ts";
import { buildSnapshot } from "../shared/certifiedSupplyBuild.ts";
import { CERTIFIED_SUPPLY_LAWS } from "../shared/certifiedSupplyLaws.ts";
import { validateSnapshot } from "../shared/certifiedSupplyValidation.ts";
import { forecastVersionsForSnapshot } from "../shared/certifiedVersionPolicy.ts";
import { CONDITIONAL_OMISSIONS, validateConditionalSupplyDocument } from "../shared/conditionalSupplyDocument.ts";
import { deriveExactSoloRaidCadence } from "../shared/soloRaidCadence.ts";

const defaultRef = "origin/release/production-b1";
const boundary = "certified_snapshot_unknown_field:soloBlackoutPeriods";
const git = (...args) => execFileSync("git", args, { cwd: new URL("../", import.meta.url), encoding: "utf8" });

const byteLimits = { conditional_joint: 65_536, legacy_snapshot: 768 * 1024 };

export function assertWireSize(kind, envelope) {
  const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
  assert.ok(bytes <= byteLimits[kind], `${kind}_size: ${bytes} bytes exceeds ${byteLimits[kind]}`);
  return bytes;
}

// Ed25519 signatures always occupy 64 bytes before base64 encoding; replay does not sign publications.
const signedFixture = doc => ({ statement: canonicalPublicationJson(doc), signature: Buffer.alloc(64).toString("base64") });

function legacyEnvelope(snapshot) {
  const candidateId = `forecast-${snapshot.revision}`;
  const candidate = canonicalPublicationJson({
    ...forecastVersionsForSnapshot(snapshot.version), candidateId, sourceStatus: "crosschecked", certifiedSnapshot: snapshot,
  });
  const identity = {
    candidateId, contentHash: createHash("sha256").update(candidate).digest("hex"),
    environment: "production", keyId: "production-v1",
  };
  return {
    pointer: signedFixture({ ...identity, domain: "nikke.forecast.pointer.v1", mode: "active",
      sequence: 11, issuedAt: Date.parse(snapshot.asOf), operationId: "42" }),
    artifact: { authorization: signedFixture({ ...identity, domain: "nikke.forecast.artifact.v1" }), candidate },
    remainingMs: 60_000,
  };
}

function replayVerifiedEmptyJoint(empty, b1, log) {
  // #121's empty calendar still projects fifteen days of recurring supply from the legacy basis.
  const base = buildSnapshot({
    version: empty.version, asOf: empty.asOf, sourceHash: empty.sourceHash, revision: "verified-empty-basis",
    soloPeriods: [], collaborationPeriods: [],
  });
  const legacy = legacyEnvelope(base);
  assertWireSize("legacy_snapshot", legacy);
  const { sequence, candidateId, contentHash } = JSON.parse(legacy.pointer.statement);
  const issuedAt = Date.parse(empty.asOf);
  const timeline = conditionalTimeline(base, empty.events, issuedAt);
  const trust = { domain: "nikke.production.conditional-joint-supply.v2", environment: "production", keyId: "production-conditional-v1" };
  const basis = { sequence, candidateId, contentHash, ruleId: SUPPLY_RULE };
  const envelope = signedFixture({
    ...trust, basis, issuedAt, sequence: issuedAt, expiresAt: issuedAt + 900_000,
    gameDay: base.coverage.currentDay, status: "partial", version: base.version, events: empty.events,
    laws: base.laws, futureLawSemantics: base.futureLawSemantics, omissions: CONDITIONAL_OMISSIONS,
    cohortPriors: certifiedCohortWeights(undefined, base.version).map(toWire), days: [timeline.today(), ...timeline.days],
  });
  const bytes = assertWireSize("conditional_joint", { ...envelope, remainingMs: 60_000 });
  const args = [envelope.statement, base, basis, issuedAt, trust];
  const main = verdict(validateConditionalSupplyDocument, ...args);
  const pinned = b1 ? verdict(b1.validateConditionalSupplyDocument, ...args) : "skipped";
  log(`#121 conditional_joint bytes=${bytes}/${byteLimits.conditional_joint} main=${main} b1=${pinned}`);
  assert.equal(main, "accepted", `#121 conditional_joint main=${main}`);
  if (b1) assert.equal(pinned, "accepted", `#121 conditional_joint b1=${pinned}`);
}

function verifiedEmpty() {
  const from = "2026-12-17T20:00:00.000Z";
  const today = "2026-12-24T20:00:00.000Z";
  const until = "2027-02-19T20:00:00.000Z";
  return {
    version: "certified-daily-v4",
    futureLawSemantics: "independent_given_cohort-v1",
    revision: "verified-empty-121",
    sourceHash: "a".repeat(64),
    asOf: "2026-12-24T20:05:00.000Z",
    sourceStatus: "healthy",
    sourceAuthority: {
      decisionId: "replay-121",
      manifestDigest: "b".repeat(64),
      modelDigest: "c".repeat(64),
      observedAt: today,
      approvedAt: "2026-12-24T20:01:00.000Z",
      freshUntil: "2026-12-24T21:00:00.000Z",
      from, until, historyUntil: today,
      futureProjection: "known_inputs_and_adopted_model_not_future_source_completeness",
      modelPolicy: "declared_model_assumptions_not_official_probabilities",
      semanticAttestation: "operator_reviewed_complete_source_census",
    },
    rules: [], laws: CERTIFIED_SUPPLY_LAWS, events: [], soloRounds: [],
    cadence: deriveExactSoloRaidCadence(),
    delayState: { anchorRound: 40, anchorGameDate: "2026-08-20", offsetDays: 0 },
    coverage: {
      from, until, currentDay: "2026-12-25",
      past: { from, until: today, days: 7, complete: true, missing: [] },
      future: { from: "2026-12-25T20:00:00.000Z", until, days: 56, complete: true, missing: [] },
    },
    warnings: [], provenance: ["replay-121"],
  };
}

function soloBlackout() {
  const periods = [{ id: "raid-rush-2026-12", fromGameDate: "2026-12-31", untilGameDate: "2027-01-27" }];
  const snapshot = buildSnapshot({
    revision: "solo-blackout-119", sourceHash: "d".repeat(64),
    asOf: "2026-12-18T00:00:00.000Z", cadenceVersion: "observed-median-v2",
    confirmedRounds: ["2026-09-24", "2026-10-15", "2026-11-12"].map((startGameDate, i) =>
      ({ round: 41 + i, startGameDate, status: "as_announced", sourceFeedId: 0 })),
    soloPeriods: [{ round: 44, effectiveFrom: "2026-12-10T03:00:00.000Z",
      effectiveUntil: "2026-12-16T19:59:59.000Z", scheduleStatus: "confirmed" }],
    collaborationPeriods: [], soloBlackoutPeriods: periods,
  });
  assert.equal(snapshot.cadence.version, "observed-median-v2");
  assert.deepEqual(snapshot.soloBlackoutPeriods, periods, "producer lost #119 blackout windows");
  return snapshot;
}

export async function loadB1(commit, readBlob = path => git("show", `${commit}:${path}`)) {
  // Resolve the entire reader graph at one commit, never against working-tree helpers.
  const root = `b1://${commit}/`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(root)) return { url: specifier, shortCircuit: true };
      if (!context.parentURL?.startsWith(root)) return next(specifier, context);
      if (!specifier.startsWith(".")) throw Error(`unexpected B-1 import: ${specifier}`);
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    },
    load(url, context, next) {
      if (!url.startsWith(root)) return next(url, context);
      return { format: "module-typescript", source: readBlob(url.slice(root.length)), shortCircuit: true };
    },
  });
  try {
    const { validateSnapshot } = await import(`${root}shared/certifiedSupplyValidation.ts`);
    const { validateConditionalSupplyDocument } = await import(`${root}shared/conditionalSupplyDocument.ts`);
    assert.equal(typeof validateSnapshot, "function", "B-1 snapshot validator missing");
    assert.equal(typeof validateConditionalSupplyDocument, "function", "B-1 joint validator missing");
    return { validateSnapshot, validateConditionalSupplyDocument };
  } finally {
    hooks.deregister();
  }
}

function verdict(reader, ...args) {
  try {
    reader(...args);
    return "accepted";
  } catch (error) {
    return `rejected:${error.message}`;
  }
}

export function replay(mode, b1, log = console.log) {
  assert.ok(["audit", "promote-gate"].includes(mode), `unknown mode: ${mode}`);
  const empty = verifiedEmpty();
  replayVerifiedEmptyJoint(empty, b1, log);
  const cases = [["#121 verified-empty", empty], ["#119 solo-blackout", soloBlackout()]];
  let blocked = false;
  for (const [name, snapshot] of cases) {
    const legacyBytes = assertWireSize("legacy_snapshot", legacyEnvelope(snapshot));
    log(`${name} legacy_snapshot bytes=${legacyBytes}/${byteLimits.legacy_snapshot}`);
    const wire = JSON.stringify(snapshot);
    const main = verdict(validateSnapshot, JSON.parse(wire));
    const pinned = b1 ? verdict(b1.validateSnapshot, JSON.parse(wire)) : "skipped";
    log(`${name} main=${main} b1=${pinned}`);
    assert.equal(main, "accepted", `${name} main=${main}`);
    if (b1 && pinned !== "accepted") {
      if (name !== "#119 solo-blackout" || pinned !== `rejected:${boundary}`)
        throw Error(`${name} unexpected_b1_rejection:${pinned}`);
      log("b1_promotion_blocked:soloBlackoutPeriods");
      blocked = true;
    }
  }
  // Publication resolves disputes; the wire carries the resulting census attestation.
  for (const [name, changes, reason] of [
    ["stale", { freshUntil: empty.asOf }, "source_authority_expired"],
    ["disputed", { semanticAttestation: "disputed" }, "source_authority_invalid"],
    ["unverified", { semanticAttestation: undefined }, "source_authority_invalid"],
  ]) {
    const wire = JSON.stringify({ ...empty, sourceAuthority: { ...empty.sourceAuthority, ...changes } });
    const main = verdict(validateSnapshot, JSON.parse(wire));
    log(`#121 ${name}-empty main=${main}`);
    assert.equal(main, `rejected:certified_snapshot_${reason}`, `${name}-empty main=${main}`);
  }
  const { sourceAuthority, ...legacyEmpty } = empty;
  log(`#121 absent-authority-empty main=${verdict(validateSnapshot, legacyEmpty)} (wire only; not verified empty)`);
  return mode === "promote-gate" && (blocked || !b1) ? 1 : 0;
}

async function run() {
  const { values } = parseArgs({ options: {
    mode: { type: "string", default: "audit" },
    "b1-ref": { type: "string", default: defaultRef },
    "allow-missing-b1-ref": { type: "boolean", default: false },
  } });
  const ref = values["b1-ref"];
  let commit;
  try {
    commit = git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).trim();
  } catch (error) {
    if (error.status !== 1) throw error;
    if (!values["allow-missing-b1-ref"]) throw Error(`b1_ref_missing:${ref}`);
    console.log(`b1_ref_missing:${ref} (B-1 skipped; promotion not verified)`);
  }
  console.log(`mode=${values.mode} b1_ref=${ref} commit=${commit ?? "missing"}`);
  return replay(values.mode, commit ? await loadB1(commit) : null);
}

if (import.meta.main) {
  try {
    process.exitCode = await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
