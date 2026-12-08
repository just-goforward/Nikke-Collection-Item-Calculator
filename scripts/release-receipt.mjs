#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, hash, sign, verify } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import production from "../site-worker/production-root-release-v1.json" with { type: "json" };

const profile = "site-publisher-release-v1";
const sha256 = /^[0-9a-f]{64}$/;
const tracks = new Map([["main", "main"], ["release/production-b1", "production-b1"]]);
const calendarDomain = "nikke.production.collected-calendar.v1";
const drillFreshnessMs = (7 + 1) * 24 * 60 * 60 * 1000;
const usage = `Usage: node scripts/release-receipt.mjs
  generate INPUT.json --asset-dir DIR [--sign-key ED25519_PRIVATE.pem] > receipt.json
  verify receipt.json --asset-dir DIR (--public-key TRUSTED_PUBLIC.pem | --expected-sha256 APPROVED_HEX)

Input JSON contains:
  siteRelease: {branch: "release/production-b1"|"main", commitSha, readerTrack: "production-b1"|"main", assetHashes: {"/index.html": sha256, ...}}
  publisherContract: {keyId, calendarDomain, jointDomain, compatibleReaderTrack}
  b1ReplayCheck: {passed, verifiedEmptyOk, blackoutCompat: "compatible"|"blocked_unknown_field"|"not_applicable"}
  drillReceipts: {restoreDrill: {status, verifiedAt}, azureDiscordDrill?: {status, verifiedAt}}

Use a reviewed asset inventory and replay results for the identified commit. Sign with a release
review key, not the publisher's live signing key. Hash-only verification requires a digest
approved outside the receipt. Verification checks the supplied asset tree and computes policy
at verification time. A passing Azure/Discord drill is current for one week plus 24 hours of grace.`;

function requireCheck(condition, code) {
  if (!condition) throw Error(code);
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkStatement(s) {
  requireCheck(s?.profile === profile, "unknown_receipt_profile");
  const { siteRelease: site, publisherContract: publisher, b1ReplayCheck: replay, drillReceipts } = s;
  requireCheck(object(site) && typeof site.branch === "string" && typeof site.commitSha === "string" &&
    /^[0-9a-f]{40}$/.test(site.commitSha) && ["main", "production-b1"].includes(site.readerTrack), "invalid_site_release");
  requireCheck(object(site.assetHashes) && Object.keys(site.assetHashes).length > 0, "missing_asset_inventory");
  requireCheck(object(publisher) && ["keyId", "calendarDomain", "jointDomain", "compatibleReaderTrack"]
    .every(k => typeof publisher[k] === "string" && publisher[k].length), "invalid_publisher_contract");
  requireCheck(object(replay) && typeof replay.passed === "boolean" && typeof replay.verifiedEmptyOk === "boolean" &&
    ["compatible", "blocked_unknown_field", "not_applicable"].includes(replay.blackoutCompat), "invalid_replay_check");
  requireCheck(object(drillReceipts), "missing_drill_receipts");
}

function validAssetUrl(url) {
  if (typeof url !== "string" || !url.startsWith("/") || url.endsWith("/")) return false;
  return url
    .slice(1)
    .split("/")
    .every(seg => seg.length > 0 && seg !== "." && seg !== ".." && /^[\w.-]+$/.test(seg));
}

async function checkAssets(assetDir, pins) {
  requireCheck(typeof assetDir === "string" && assetDir.length, "missing_asset_directory");
  const root = await realpath(assetDir);
  for (const [url, pin] of Object.entries(pins)) {
    requireCheck(validAssetUrl(url) && typeof pin === "string" && sha256.test(pin), "invalid_asset_pin");
  }
  const missing = new Set(Object.keys(pins));
  async function walk(dir, prefix) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const url = `${prefix}/${entry.name}`, path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path, url);
        continue;
      }
      requireCheck(missing.delete(url), `unexpected_asset: ${url}`);
      requireCheck(entry.isFile() && await realpath(path) === path, `invalid_asset_path: ${url}`);
      const digest = createHash("sha256");
      await pipeline(createReadStream(path), digest);
      requireCheck(digest.digest("hex") === pins[url], `asset_hash_mismatch: ${url}`);
    }
  }
  await walk(root, "");
  if (missing.size) throw Error(`missing_asset: ${missing.values().next().value}`);
}

export async function generateReceipt(input, { assetDir, signingKey } = {}) {
  const { siteRelease, publisherContract, b1ReplayCheck, drillReceipts } = input;
  const statement = { profile, siteRelease, publisherContract, b1ReplayCheck, drillReceipts: {
    ...drillReceipts, azureDiscordDrill: drillReceipts?.azureDiscordDrill ?? { status: "missing", verifiedAt: null },
  } };
  checkStatement(statement);
  await checkAssets(assetDir, siteRelease.assetHashes);
  const bytes = Buffer.from(canonicalPublicationJson(statement));
  const receipt = { statement, sha256: hash("sha256", bytes) };
  if (signingKey) {
    requireCheck(signingKey.type === "private" && signingKey.asymmetricKeyType === "ed25519", "expected_ed25519_signing_key");
    receipt.signature = sign(null, bytes, signingKey).toString("base64");
  }
  return receipt;
}

function drillAge(drill, now) {
  if (drill?.status !== "passed" || typeof drill.verifiedAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(drill.verifiedAt)) return Infinity;
  const age = now - Date.parse(drill.verifiedAt);
  return Number.isFinite(age) && age >= 0 ? age : Infinity;
}

export async function verifyReceipt(receipt, { assetDir, expectedSha256, publicKey, now = Date.now() } = {}) {
  const blockers = [], warnings = [];
  try {
    const s = receipt.statement;
    const bytes = Buffer.from(canonicalPublicationJson(s));
    const actual = hash("sha256", bytes);
    requireCheck(receipt.sha256 === actual, "receipt_hash_mismatch");
    requireCheck(publicKey || expectedSha256, "trusted_key_or_digest_required");
    if (expectedSha256 !== undefined) requireCheck(expectedSha256 === actual, "approved_digest_mismatch");
    if (publicKey || Object.hasOwn(receipt, "signature")) {
      requireCheck(publicKey?.type === "public" && publicKey.asymmetricKeyType === "ed25519", "trusted_ed25519_key_required");
      const signature = Buffer.from(receipt.signature ?? "", "base64");
      requireCheck(signature.length === 64 && signature.toString("base64") === receipt.signature &&
        verify(null, bytes, publicKey, signature), "receipt_signature_invalid");
    }
    checkStatement(s);
    await checkAssets(assetDir, s.siteRelease.assetHashes);
    const { siteRelease: site, publisherContract: p, b1ReplayCheck: replay, drillReceipts: drills } = s;
    if (tracks.get(site.branch) !== site.readerTrack || p.compatibleReaderTrack !== site.readerTrack ||
        p.keyId !== production.keyId || p.jointDomain !== production.domain || p.calendarDomain !== calendarDomain) blockers.push("reader_contract_mismatch");
    if (!replay.passed || !replay.verifiedEmptyOk || replay.blackoutCompat === "blocked_unknown_field") blockers.push("b1_replay_incompatible");
    if (!Number.isFinite(drillAge(drills.restoreDrill, now))) blockers.push("restore_drill_not_verified");
    if (drillAge(drills.azureDiscordDrill, now) > drillFreshnessMs) warnings.push("azure_discord_drill_receipt_missing");
  } catch (error) {
    blockers.push(error.message);
  }
  return { promotionAllowed: blockers.length === 0, blockers, warnings };
}

if (import.meta.main) {
  try {
    const string = { type: "string" };
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      help: { type: "boolean", short: "h" }, "asset-dir": string, "sign-key": string, "public-key": string, "expected-sha256": string,
    } });
    if (values.help) console.log(usage);
    else {
      const [command, file] = positionals;
      requireCheck(positionals.length === 2 && values["asset-dir"] && ["generate", "verify"].includes(command), usage);
      const body = JSON.parse(await readFile(file, "utf8"));
      const opts = { assetDir: values["asset-dir"] };
      let output;
      if (command === "generate") {
        requireCheck(!("public-key" in values || "expected-sha256" in values), "Unexpected verification option");
        if ("sign-key" in values) opts.signingKey = createPrivateKey(await readFile(values["sign-key"]));
        output = await generateReceipt(body, opts);
      } else {
        requireCheck(!("sign-key" in values), "Unexpected signing option");
        if ("public-key" in values) opts.publicKey = createPublicKey(await readFile(values["public-key"]));
        output = await verifyReceipt(body, { ...opts, expectedSha256: values["expected-sha256"] });
        if (!output.promotionAllowed) process.exitCode = 1;
      }
      console.log(JSON.stringify(output, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
