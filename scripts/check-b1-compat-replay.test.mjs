import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateConditionalSupplyDocument } from "../shared/conditionalSupplyDocument.ts";
import { assertWireSize, loadB1, replay } from "./check-b1-compat-replay.mjs";

function cli(...args) {
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL("./check-b1-compat-replay.mjs", import.meta.url)), ...args,
  ], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

test("both wire ceilings include outer JSON escaping, signature overhead, and UTF-8 bytes", () => {
  const signed = { statement: '{"revision":"replay"}', signature: Buffer.alloc(64).toString("base64") };
  for (const [kind, limit, envelope] of [
    ["conditional_joint", 65_536, text => ({ ...signed, statement: JSON.stringify({ note: text }), remainingMs: 60_000 })],
    ["legacy_snapshot", 768 * 1024, text => ({ pointer: signed, artifact: {
      authorization: signed, candidate: JSON.stringify({ certifiedSnapshot: { revision: text } }),
    }, remainingMs: 60_000 })],
  ]) {
    const space = limit - new TextEncoder().encode(JSON.stringify(envelope(""))).byteLength;
    const atLimit = "한".repeat(Math.floor(space / 3)) + "x".repeat(space % 3);
    assert.equal(assertWireSize(kind, envelope(atLimit)), limit);
    assert.throws(() => assertWireSize(kind, envelope(`${atLimit}x`)), {
      message: `${kind}_size: ${limit + 1} bytes exceeds ${limit}`,
    });
  }
});

test("only the known blackout rejection is audit-only, never promotable", () => {
  const readers = validateSnapshot => ({ validateSnapshot, validateConditionalSupplyDocument });
  const rejectBlackout = snapshot => {
    if (Object.hasOwn(snapshot, "soloBlackoutPeriods"))
      throw Error("certified_snapshot_unknown_field:soloBlackoutPeriods");
    assert.deepEqual(snapshot.events, []);
    assert.equal(snapshot.sourceAuthority.semanticAttestation, "operator_reviewed_complete_source_census");
  };
  for (const [mode, expected] of [["audit", 0], ["promote-gate", 1]]) {
    const lines = [];
    assert.equal(replay(mode, readers(rejectBlackout), line => lines.push(line)), expected);
    assert.ok(lines.includes("b1_promotion_blocked:soloBlackoutPeriods"));
  }
  assert.throws(() => replay("audit", readers(() => { throw Error("empty_not_supported"); }), () => {}), /#121.*empty_not_supported/);
  assert.throws(() => replay("audit", readers(s => {
    if (s.soloBlackoutPeriods) throw Error("different_contract_break");
  }), () => {}), /#119.*different_contract_break/);
});

test("a pinned joint reader rejecting empty calendars blocks promotion even when both snapshots pass", async () => {
  const blobs = {
    "shared/certifiedSupplyValidation.ts": "export function validateSnapshot() {}",
    "shared/conditionalSupplyDocument.ts": "export { validateConditionalSupplyDocument } from './jointPolicy.ts';",
    "shared/jointPolicy.ts": `export function validateConditionalSupplyDocument(statement) {
      if (JSON.parse(statement).events.length === 0) throw Error("empty_joint_unsupported");
    }`,
  };
  const reader = await loadB1("incompatible-joint", path => {
    assert.ok(Object.hasOwn(blobs, path), `unexpected fixture import: ${path}`);
    return blobs[path];
  });
  assert.throws(() => replay("promote-gate", reader, () => {}), /#121 conditional_joint.*b1=.*empty_joint_unsupported/,
    "B-1's rejection of #121 must block promotion");
});

test("a compatible Git reader can be promoted; main rejects stale or unattested authority", () => {
  const { status, stdout, stderr } = cli("--mode", "promote-gate", "--b1-ref", "HEAD");
  assert.equal(status, 0, stderr);
  assert.match(stdout, /#121 conditional_joint .*main=accepted b1=accepted/);
  assert.match(stdout, /#121 verified-empty main=accepted b1=accepted/);
  assert.match(stdout, /#119 solo-blackout main=accepted b1=accepted/);
  assert.match(stdout, /#121 stale-empty main=rejected:certified_snapshot_source_authority_expired/);
  for (const kind of ["unverified", "disputed"])
    assert.ok(stdout.includes(`#121 ${kind}-empty main=rejected:certified_snapshot_source_authority_invalid`));
});

test("a missing ref fails closed; explicit audit skips cannot certify promotion", () => {
  const args = ["--b1-ref", "refs/heads/not a valid ref"];
  const missing = cli(...args);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /b1_ref_missing/);
  const skipped = cli(...args, "--allow-missing-b1-ref");
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /#119 solo-blackout main=accepted b1=skipped/);
  assert.equal(cli(...args, "--allow-missing-b1-ref", "--mode", "promote-gate").status, 1);
});
