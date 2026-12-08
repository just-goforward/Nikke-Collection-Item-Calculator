import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, hash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateReceipt, verifyReceipt } from "./release-receipt.mjs";

const verifiedAt = "2026-02-01T03:15:00.000Z";
const now = Date.parse(verifiedAt);
const text = "reviewed test release";
async function fixture(t, track = "production-b1") {
  const root = await mkdtemp(join(tmpdir(), "release-receipt-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assetDir = join(root, "dist");
  await mkdir(assetDir);
  await writeFile(join(assetDir, "index.html"), text);
  const input = {
    siteRelease: { branch: track === "production-b1" ? "release/production-b1" : "main", commitSha: "1".repeat(40),
      readerTrack: track, assetHashes: { "/index.html": hash("sha256", text) } },
    publisherContract: { keyId: "production-conditional-v1", calendarDomain: "nikke.production.collected-calendar.v1",
      jointDomain: "nikke.production.conditional-joint-supply.v2", compatibleReaderTrack: track },
    b1ReplayCheck: { passed: true, verifiedEmptyOk: true, blackoutCompat: "compatible" },
    drillReceipts: { restoreDrill: { status: "passed", verifiedAt }, azureDiscordDrill: { status: "passed", verifiedAt } },
  };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const issue = () => generateReceipt(input, { assetDir, signingKey: privateKey });
  const verify = (receipt, time = now) => verifyReceipt(receipt, { assetDir, publicKey, now: time });
  return { root, assetDir, input, issue, verify };
}

test("both reader tracks accept matching signed evidence and local asset bytes", async t => {
  for (const track of ["production-b1", "main"]) {
    const f = await fixture(t, track);
    assert.deepEqual(await f.verify(await f.issue()), { promotionAllowed: true, blockers: [], warnings: [] });
  }
});

test("a failed replay, unverified empty result or incompatible blackout is a hard blocker", async t => {
  const f = await fixture(t);
  for (const incompatible of [{ passed: false }, { verifiedEmptyOk: false }, { blackoutCompat: "blocked_unknown_field" }]) {
    f.input.b1ReplayCheck = { passed: true, verifiedEmptyOk: true, blackoutCompat: "not_applicable", ...incompatible };
    const decision = await f.verify(await f.issue());
    assert.equal(decision.promotionAllowed, false);
    assert.deepEqual(decision.blockers, ["b1_replay_incompatible"]);
  }
});

test("mismatched reader track, publisher identity or domain cannot promote", async t => {
  const f = await fixture(t);
  const contract = f.input.publisherContract;
  for (const incompatible of [{ compatibleReaderTrack: "main" }, { keyId: "preview" }, { calendarDomain: "other" }, { jointDomain: "other" }]) {
    f.input.publisherContract = { ...contract, ...incompatible };
    const decision = await f.verify(await f.issue());
    assert.equal(decision.promotionAllowed, false);
    assert.deepEqual(decision.blockers, ["reader_contract_mismatch"]);
  }
});

test("the optional offsite warning cannot authorize a failed local restore", async t => {
  const f = await fixture(t);
  delete f.input.drillReceipts.azureDiscordDrill;
  assert.deepEqual(await f.verify(await f.issue()), { promotionAllowed: true, blockers: [], warnings: ["azure_discord_drill_receipt_missing"] });
  f.input.drillReceipts.restoreDrill.status = "failed";
  assert.deepEqual(await f.verify(await f.issue()), {
    promotionAllowed: false, blockers: ["restore_drill_not_verified"], warnings: ["azure_discord_drill_receipt_missing"],
  });
});

test("a weekly Azure/Discord drill gets 24 hours of grace before warning without blocking", async t => {
  const f = await fixture(t);
  const receipt = await f.issue();
  assert.deepEqual(await f.verify(receipt, Date.parse("2026-02-09T03:15:00.000Z")), {
    promotionAllowed: true, blockers: [], warnings: [],
  });
  assert.deepEqual(await f.verify(receipt, Date.parse("2026-02-09T03:15:00.001Z")), {
    promotionAllowed: true, blockers: [], warnings: ["azure_discord_drill_receipt_missing"],
  });
});

test("editing a statement or replacing its signature with another issuer's blocks promotion", async t => {
  const f = await fixture(t);
  const receipt = await f.issue();
  receipt.statement.siteRelease.commitSha = "2".repeat(40);
  assert.deepEqual((await f.verify(receipt)).blockers, ["receipt_hash_mismatch"]);
  const forged = await generateReceipt(f.input, { assetDir: f.assetDir, signingKey: generateKeyPairSync("ed25519").privateKey });
  assert.deepEqual((await f.verify(forged)).blockers, ["receipt_signature_invalid"]);
});

test("even an authentic receipt cannot promote altered asset bytes", async t => {
  const f = await fixture(t);
  const receipt = await f.issue();
  await writeFile(join(f.assetDir, "index.html"), "different asset");
  const decision = await f.verify(receipt);
  assert.equal(decision.promotionAllowed, false);
  assert.match(decision.blockers[0], /asset_hash_mismatch/);
});

test("hash-only CLI requires the independently approved digest and exits nonzero on mismatch", async t => {
  const f = await fixture(t);
  const input = join(f.root, "input.json"), receipt = join(f.root, "receipt.json");
  await writeFile(input, JSON.stringify(f.input));
  const cli = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, "release-receipt.mjs"), ...args, "--asset-dir", f.assetDir], { encoding: "utf8" });
  const generated = cli("generate", input);
  assert.equal(generated.status, 0, generated.stderr);
  await writeFile(receipt, generated.stdout);
  const canonical = (key, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value;
  const approved = hash("sha256", JSON.stringify({ profile: "site-publisher-release-v1", ...f.input }, canonical));
  const passed = cli("verify", receipt, "--expected-sha256", approved);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(JSON.parse(passed.stdout).promotionAllowed, true);
  for (const flags of [[], ["--expected-sha256", "0".repeat(64)]]) {
    const denied = cli("verify", receipt, ...flags);
    assert.equal(denied.status, 1);
    assert.equal(JSON.parse(denied.stdout).promotionAllowed, false);
  }
});

test("an unreviewed _redirects or nested asset blocks promotion of a signed release", async t => {
  const f = await fixture(t);
  await mkdir(join(f.assetDir, "assets"));
  await writeFile(join(f.assetDir, "assets/reviewed.txt"), text);
  f.input.siteRelease.assetHashes["/assets/reviewed.txt"] = hash("sha256", text);
  const receipt = await f.issue();
  for (const extra of ["_redirects", "assets/extra.html"]) {
    const path = join(f.assetDir, extra);
    await writeFile(path, "not in the signed inventory");
    const decision = await f.verify(receipt);
    assert.equal(decision.promotionAllowed, false);
    assert.deepEqual(decision.blockers, [`unexpected_asset: /${extra}`]);
    await rm(path);
  }
});

test("real dist dotfiles (.assetsignore, .vite/manifest.json) are accepted when pinned while traversal pins fail", async t => {
  const f = await fixture(t);
  const assetsIgnore = "/.vite/\n";
  const viteManifest = '{"index.html":{"file":"assets/index.js"}}\n';
  await writeFile(join(f.assetDir, ".assetsignore"), assetsIgnore);
  await mkdir(join(f.assetDir, ".vite"));
  await writeFile(join(f.assetDir, ".vite/manifest.json"), viteManifest);
  f.input.siteRelease.assetHashes["/.assetsignore"] = hash("sha256", assetsIgnore);
  f.input.siteRelease.assetHashes["/.vite/manifest.json"] = hash("sha256", viteManifest);
  const receipt = await f.issue();
  assert.deepEqual(await f.verify(receipt), { promotionAllowed: true, blockers: [], warnings: [] });

  for (const bad of ["/..", "/.", "/.vite/../index.html", "//index.html", "index.html"]) {
    f.input.siteRelease.assetHashes[bad] = hash("sha256", text);
    await assert.rejects(() => f.issue(), /invalid_asset_pin/);
    delete f.input.siteRelease.assetHashes[bad];
  }
});
