import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { runBackup } from "./backup-d1-to-r2.mjs";

const sql = "CREATE TABLE events(id INTEGER PRIMARY KEY); INSERT INTO events VALUES(1);";
const sha = b => createHash("sha256").update(b).digest("hex");
const offline = { remote: assert.fail, send: assert.fail };

async function fixture(t, contents) {
  const dir = await mkdtemp(join(tmpdir(), "backup-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "fixture.sql.gz");
  await writeFile(path, contents);
  return { dir, path };
}

test("default plan describes D1, R2 manifest and optional Azure upload without contacting providers", async () => {
  const plan = await runBackup(["--db", "events", "--azure-container", "offsite", "--azure-account", "exampleaccount"], offline);
  assert.match(plan, /\[dry-run\]/);
  assert.match(plan, /wrangler d1 export events --remote/);
  assert.match(plan, /wrangler r2 object put collection-kit-backups\/d1\/.*\/manifest\.json/);
  assert.match(plan, /az storage blob upload .*--container-name offsite .*\/events\.sql\.gz/);
});

test("invalid options cannot start an export or escape its working directory", async () => {
  for (const args of [["--db", "../outside"], ["--azure-container", "offsite"], ["--setup", "--retention-days", "0"],
    ["--require-discord"], ["--db"], ["--unknown"], ["--verify-restore", ".", "--expected-sha256", "abc"]]) {
    await assert.rejects(runBackup(["--apply", ...args], offline));
  }
});

test("local file drill checks gzip digest, SQL execution, integrity and table count", async t => {
  const bytes = gzipSync(sql);
  const { path } = await fixture(t, bytes);
  const { status, restoreDrill, discordDrillStatus } = await runBackup(["--verify-restore", path, "--expected-sha256", sha(bytes)], offline);
  assert.equal(status, "passed");
  assert.equal(discordDrillStatus, "not_run");
  assert.ok(Number.isFinite(Date.parse(restoreDrill.verifiedAt)));
  assert.deepEqual(restoreDrill.archives, [{ archive: "fixture.sql.gz", bytes: bytes.length, sha256: sha(bytes), hashVerified: true, integrityCheck: "ok", tableCount: 1 }]);
});

test("restore rejects a checksum mismatch, damaged gzip, broken SQL and a table-less dump", async t => {
  for (const [bytes, extra, reason] of [
    [gzipSync(sql), ["--expected-sha256", "0".repeat(64)], /SHA-256/],
    [gzipSync(sql).subarray(0, -6), [], /unexpected end/i],
    [gzipSync(`${sql} INSERT INTO missing VALUES(2);`), [], /SQLite restore/],
    [gzipSync("SELECT 1;"), [], /No restored user tables/],
  ]) {
    const { path } = await fixture(t, bytes);
    const result = await runBackup(["--verify-restore", path, ...extra], offline);
    assert.equal(result.status, "failed");
    assert.match(result.restoreDrill.error, reason);
  }
});

test("a directory drill cannot silently omit a manifest database", async t => {
  const bytes = gzipSync(sql);
  const { dir } = await fixture(t, bytes);
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ databases: ["fixture", "absent"].map(database => ({
    database, sha256: sha(bytes), bytes: bytes.length,
  })) }));
  const result = await runBackup(["--verify-restore", dir], offline);
  assert.equal(result.status, "failed");
  assert.match(result.restoreDrill.error, /manifest/);
});

test("applied backup drills its exports and publishes identical archives and timed manifest to both stores", async () => {
  const stored = { wrangler: new Map(), az: new Map() };
  const remote = async (tool, args) => {
    if (args[0] === "d1") return writeFile(args.at(-1), sql);
    const key = tool === "az" ? args[args.indexOf("--name") + 1] : args[3].slice("collection-kit-backups/".length);
    stored[tool].set(key, await readFile(args[args.indexOf("--file") + 1]));
  };
  const result = await runBackup(["--apply", "--db", "one,two", "--azure-account", "exampleaccount", "--azure-container", "offsite"], { remote });
  assert.equal(result.status, "passed");
  assert.deepEqual(stored.az, stored.wrangler);
  assert.equal(stored.az.size, 3);
  const manifest = JSON.parse(stored.az.get(`${result.manifest.prefix}/manifest.json`));
  assert.deepEqual(manifest.databases.map(d => d.database), ["one", "two"]);
  for (const d of manifest.databases) {
    const archive = stored.az.get(`${manifest.prefix}/${d.database}.sql.gz`);
    assert.equal(d.sha256, sha(archive));
    assert.equal(d.bytes, archive.length);
    assert.ok(Number.isSafeInteger(d.exportDurationMs) && d.exportDurationMs >= 0);
  }
  assert.equal(result.restoreDrill.archives.length, 2);
  assert.ok(result.restoreDrill.archives.every(a => a.hashVerified && a.tableCount === 1));
  assert.equal(result.azureDiscordDrill.status, "not_run");
});

const webhook = "https://discord.com/api/webhooks/offline-fixture";
for (const [scenario, url, response, required, delivery, status] of [
  ["rejects a non-Discord origin without sending", "https://example.invalid/api/webhooks/offline-fixture", 204, false, "failed", "passed"],
  ["reports HTTP failure without failing backup", webhook, 403, false, "failed", "passed"],
  ["reports network failure without failing backup", webhook, null, false, "failed", "passed"],
  ["fails backup when delivery is required", webhook, 503, true, "failed", "failed"],
  ["records delivery after successful Azure upload", webhook, 204, false, "passed", "passed"],
]) {
  test(`Discord drill ${scenario}`, async t => {
    t.mock.property(process, "env", { ...process.env, D1_TEST_WEBHOOK: url });
    const send = t.mock.fn(async () => {
      if (response === null) throw Error("offline test network failure");
      return new Response(null, { status: response });
    });
    const remote = async (_tool, args) => {
      if (args[0] === "d1") await writeFile(args.at(-1), sql);
    };
    const result = await runBackup(["--apply", "--db", "drill", "--azure-account", "exampleaccount",
      "--azure-container", "offsite", "--drill-webhook-env", "D1_TEST_WEBHOOK", ...(required ? ["--require-discord"] : [])], { remote, send });
    assert.equal(send.mock.callCount(), url === webhook ? 1 : 0);
    if (url === webhook) {
      const [destination, request] = send.mock.calls[0].arguments;
      assert.equal(destination.href, webhook);
      assert.equal(request.method, "POST");
      assert.match(JSON.parse(request.body).content, /SQLite restore: passed; Azure upload: passed/);
    }
    assert.equal(result.restoreDrill.status, "passed");
    assert.equal(result.discordDrillStatus, delivery);
    assert.equal(result.azureDiscordDrill.status, delivery);
    assert.equal(result.status, status);
  });
}

test("a failed provider CLI reports a bounded diagnostic without exposing raw stderr", async t => {
  const root = await mkdtemp(join(tmpdir(), "backup-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "node_modules/.bin");
  const cli = join(root, "scripts/backup-d1-to-r2.mjs");
  await mkdir(bin, { recursive: true });
  await mkdir(dirname(cli));
  await copyFile(join(import.meta.dirname, "backup-d1-to-r2.mjs"), cli);
  await writeFile(join(bin, "wrangler"), `#!/usr/bin/env node
process.stderr.write("irrelevant ".repeat(10_000) + "\\nAuthentication error [code: 10000]\\n" + process.env.TEST_PRIVATE_TEXT);
process.exitCode = 1;
`, { mode: 0o700 });
  const marker = "not-for-the-job-summary";
  const run = spawnSync(process.execPath, [cli, "--db", "fixture", "--apply"], {
    env: { PATH: dirname(process.execPath), TMPDIR: root, TEST_PRIVATE_TEXT: marker }, encoding: "utf8",
  });
  assert.equal(run.status, 1);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.error, /10000/);
  assert.ok(receipt.error.length <= 512);
  assert.ok(!(run.stdout + run.stderr).includes(marker));
});
