#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { createGunzip, createGzip } from "node:zlib";

const databases = ["collection-kit-stats", "collection-kit-forecast-collector", "collection-kit-stats-observer", "collection-kit-usage-guard"];
const maxBytes = 100 * 1024 * 1024;
const dbName = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const digest = /^[a-f0-9]{64}$/;
const string = { type: "string" };
const boolean = { type: "boolean" };
const usage = `Usage: node scripts/backup-d1-to-r2.mjs
  [--apply] [--db a,b] [--bucket NAME] [--azure-account NAME --azure-container NAME]
  --setup [--apply] [--bucket NAME] [--retention-days 1..365]
  --verify-restore ARCHIVE.sql.gz|DIRECTORY [--expected-sha256 HEX]
  [--drill-webhook-env ENV_NAME [--require-discord]] [--apply]

Remote operations require --apply. Applied backups restore all exports locally before upload.
Azure uses AZURE_STORAGE_SAS_TOKEN if set, otherwise the current az login.
Standalone restore is local even without --apply; add --apply to deliver its notification.
Durations measure elapsed Wrangler D1 export time (including CLI/network), not server-only lock time.`;

function options(argv) {
  const { values: v } = parseArgs({ args: argv, options: {
    apply: boolean, setup: boolean, help: { ...boolean, short: "h" }, bucket: string, db: string,
    "retention-days": string, "azure-account": string, "azure-container": string,
    "verify-restore": string, "expected-sha256": string, "drill-webhook-env": string, "require-discord": boolean,
  } });
  if (v.help) return v;
  for (const value of Object.values(v)) if (value === "") throw Error("Empty option value");
  const forbidden = v.setup ? ["db", "azure-account", "azure-container", "verify-restore", "drill-webhook-env"]
    : v["verify-restore"] ? ["db", "bucket", "retention-days", "azure-account", "azure-container"] : ["retention-days", "expected-sha256"];
  for (const key of forbidden) if (key in v) throw Error(`Unexpected --${key} in this mode`);
  if (v["expected-sha256"] && (!v["verify-restore"] || !digest.test(v["expected-sha256"]))) throw Error("Invalid --expected-sha256");
  if (v["require-discord"] && !v["drill-webhook-env"]) throw Error("--require-discord needs --drill-webhook-env");
  if (v["drill-webhook-env"] && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v["drill-webhook-env"])) throw Error("Invalid webhook environment variable name");
  if (!!v["azure-account"] !== !!v["azure-container"]) throw Error("Supply both --azure-account and --azure-container");
  if (v["azure-account"] && !/^[a-z0-9]{3,24}$/.test(v["azure-account"])) throw Error("Invalid --azure-account");
  if (v["azure-container"] && !/^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v["azure-container"])) throw Error("Invalid --azure-container");
  v.bucket ??= "collection-kit-backups";
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v.bucket)) throw Error("Invalid --bucket");
  v.days = Number(v["retention-days"] ?? 30);
  if (!Number.isInteger(v.days) || v.days < 1 || v.days > 365) throw Error("Invalid --retention-days");
  v.databases = v.db?.split(",").map(s => s.trim()) ?? databases;
  if (!v.databases.every(db => dbName.test(db)) || new Set(v.databases).size !== v.databases.length) throw Error("Invalid or duplicate --db name");
  return v;
}

async function withTemp(prefix, work) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try { return await work(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

function runRemote(tool, args) {
  const executable = tool === "wrangler" ? resolve(import.meta.dirname, "../node_modules/.bin/wrangler") : tool;
  const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"] });
  const operation = `${tool} ${args.slice(0, 2).join(" ")}`;
  let tail = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-8192); });
  return new Promise((done, fail) => {
    child.once("error", error => fail(Error(`${operation} failed (${error.code})`)));
    child.once("close", (code, signal) => {
      if (code === 0) return done();
      // Provider stderr can include signed download URLs; only publish diagnostic labels, never arbitrary text.
      const labels = stripVTControlCharacters(tail).match(/\[code: \d{1,8}\]|\bHTTP(?:\/[12](?:\.[01])?)? [45]\d\d\b|\b(?:AuthenticationFailed|AuthorizationPermissionMismatch|AuthorizationFailure|ContainerNotFound|BlobAlreadyExists|ENOTFOUND|ETIMEDOUT|ECONNRESET|EACCES|authentication error|permission denied|too many requests|rate limit exceeded|az login)\b/gi);
      const summary = labels ? [...new Set(labels)].join("; ").slice(0, 240) : "no recognized provider diagnostic";
      fail(Error(`${operation} failed (${signal ?? code}): ${summary}`));
    });
  });
}

function sqlite(dbPath, sql, fd) {
  const result = spawnSync("sqlite3", ["-safe", "-batch", "-bail", "-init", "/dev/null", dbPath, ...sql], {
    cwd: dirname(dbPath), encoding: "utf8", stdio: [fd ?? "ignore", fd === undefined ? "pipe" : "ignore", "ignore"],
  });
  if (result.status !== 0) throw Error(`SQLite ${fd === undefined ? "check" : "restore"} failed (${result.error?.code ?? result.signal ?? result.status})`);
  return result.stdout?.trim();
}

async function restoreArchive(path, expectedSha256, expectedBytes) {
  if (!(await lstat(path)).isFile()) throw Error("Expected a regular archive file");
  return withTemp("d1-restore-", async dir => {
    const hash = createHash("sha256");
    let bytes = 0;
    const sqlPath = join(dir, "restore.sql");
    await pipeline(createReadStream(path), async function* (source) {
      for await (const chunk of source) { hash.update(chunk); bytes += chunk.length; yield chunk; }
    }, createGunzip(), createWriteStream(sqlPath, { flags: "wx", mode: 0o600 }));
    const sha256 = hash.digest("hex");
    if (expectedSha256 && expectedSha256 !== sha256) throw Error("Archive SHA-256 mismatch");
    if (expectedBytes !== undefined && bytes !== expectedBytes) throw Error("Archive byte size mismatch");
    const dbPath = join(dir, "restore.sqlite");
    const input = await open(sqlPath, "r");
    try { sqlite(dbPath, [], input.fd); }
    finally { await input.close(); }
    const integrityCheck = sqlite(dbPath, ["PRAGMA integrity_check;"]);
    if (integrityCheck !== "ok") throw Error("SQLite integrity check failed");
    const tableCount = Number(sqlite(dbPath, ["SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*';"]));
    if (!Number.isSafeInteger(tableCount) || tableCount < 1) throw Error("No restored user tables");
    return { archive: basename(path), sha256, bytes, hashVerified: !!expectedSha256, integrityCheck, tableCount };
  });
}

async function restoreDrill(input, expectedSha256) {
  const archives = [];
  try {
    const directory = (await lstat(input)).isDirectory();
    const dir = directory ? input : dirname(input);
    const names = directory ? (await readdir(dir)).filter(n => n.endsWith(".sql.gz")).sort() : [basename(input)];
    if (!names.length || !names.every(n => n.endsWith(".sql.gz"))) throw Error("Expected .sql.gz archives");
    if (expectedSha256 && names.length !== 1) throw Error("Expected SHA-256 requires one archive");
    const manifest = await readFile(join(dir, "manifest.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const pins = new Map();
    if (manifest !== null) {
      for (const pin of JSON.parse(manifest).databases) {
        const name = `${pin.database}.sql.gz`;
        if (typeof pin.database !== "string" || !dbName.test(pin.database) || pins.has(name) ||
            !digest.test(pin.sha256) || !Number.isSafeInteger(pin.bytes) || pin.bytes <= 0) throw Error("Invalid manifest entry");
        pins.set(name, pin);
      }
      if ((directory && pins.size !== names.length) || names.some(name => !pins.has(name))) throw Error("Archive set does not match manifest");
    }
    for (const name of names) {
      const pin = pins.get(name);
      if (pin && expectedSha256 && pin.sha256 !== expectedSha256) throw Error("Expected SHA-256 conflicts with manifest");
      archives.push(await restoreArchive(join(dir, name), expectedSha256 ?? pin?.sha256, pin?.bytes));
    }
    return { status: "passed", verifiedAt: new Date().toISOString(), archives };
  } catch (error) {
    return { status: "failed", verifiedAt: new Date().toISOString(), archives, error: error.message };
  }
}

function uploads(v, target, prefix, dir, names) {
  return names.map(name => {
    const key = `${prefix}/${name}`, file = join(dir, name);
    return target === "az" ? ["storage", "blob", "upload", "--account-name", v["azure-account"], "--container-name", v["azure-container"],
      "--name", key, "--file", file, "--only-show-errors", "--output", "none", ...(process.env.AZURE_STORAGE_SAS_TOKEN ? [] : ["--auth-mode", "login"])]
      : ["r2", "object", "put", `${v.bucket}/${key}`, "--file", file, "--content-type", name.endsWith(".gz") ? "application/gzip" : "application/json", "--remote"];
  });
}

async function notify(v, receipt, send) {
  if (!v["drill-webhook-env"] || !v.apply) return "not_run";
  try {
    const url = new URL(process.env[v["drill-webhook-env"]]);
    if (url.origin !== "https://discord.com" || url.username || url.password || !url.pathname.startsWith("/api/webhooks/")) return "failed";
    const content = `D1 ${receipt.operation}: ${receipt.status}; SQLite restore: ${receipt.restoreDrill.status}; Azure upload: ${receipt.azureUploadStatus}.`;
    const res = await send(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }), redirect: "error", signal: AbortSignal.timeout(10_000) });
    return res.ok ? "passed" : "failed";
  } catch { return "failed"; }
}

export async function runBackup(argv, { remote = runRemote, send = fetch } = {}) {
  const v = options(argv);
  if (v.help) return usage;
  if (v.setup) {
    const commands = [["r2", "bucket", "create", v.bucket], ["r2", "bucket", "lifecycle", "add", v.bucket, "expire-d1-backups", "d1/", "--expire-days", String(v.days)]];
    if (!v.apply) return ["[dry-run] R2 setup:", ...commands.map(args => `wrangler ${args.join(" ")}`)].join("\n");
    for (const args of commands) await remote("wrangler", args);
    return `Configured ${v.bucket} (${v.days}-day expiration on d1/)`;
  }
  const prefix = `d1/${new Date().toISOString().slice(0, 10)}/${randomUUID()}`;
  const names = [...v.databases.map(db => `${db}.sql.gz`), "manifest.json"];
  const targets = v["azure-container"] ? ["wrangler", "az"] : ["wrangler"];
  const exportArgs = (db, dir) => ["d1", "export", db, "--remote", "--output", join(dir, `${db}.sql`)];
  if (!v.apply && !v["verify-restore"]) return [
    "[dry-run] D1 export, gzip, checksum and isolated SQLite restore; no remote operations.",
    ...v.databases.map(db => `wrangler ${exportArgs(db, "<temp>").join(" ")}`),
    ...targets.flatMap(tool => uploads(v, tool, prefix, "<temp>", names).map(args => `${tool} ${args.join(" ")}`)),
    "Pass --apply to execute.",
  ].join("\n");

  const receipt = { operation: v["verify-restore"] ? "restore" : "backup", status: "passed",
    restoreDrill: { status: "not_run", verifiedAt: null }, azureUploadStatus: "not_run" };
  try {
    if (v["verify-restore"]) receipt.restoreDrill = await restoreDrill(resolve(v["verify-restore"]), v["expected-sha256"]);
    else await withTemp("d1-backup-", async dir => {
      const manifest = { prefix, databases: [] };
      let total = 0;
      for (const database of v.databases) {
        const sql = join(dir, `${database}.sql`), gz = `${sql}.gz`;
        const start = performance.now();
        await remote("wrangler", exportArgs(database, dir));
        const exportDurationMs = Math.ceil(performance.now() - start);
        await pipeline(createReadStream(sql), createGzip({ level: 9 }), createWriteStream(gz, { flags: "wx", mode: 0o600 }));
        await rm(sql);
        const { size: bytes } = await stat(gz);
        total += bytes;
        if (total > maxBytes) throw Error("Compressed backups exceeded the 100 MiB run limit");
        const hash = createHash("sha256");
        await pipeline(createReadStream(gz), hash);
        manifest.databases.push({ database, bytes, sha256: hash.digest("hex"), exportDurationMs });
      }
      await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
      receipt.manifest = manifest;
      receipt.restoreDrill = await restoreDrill(dir);
      if (receipt.restoreDrill.status !== "passed") return;
      for (const tool of targets) {
        if (tool === "az") receipt.azureUploadStatus = "failed";
        for (const args of uploads(v, tool, prefix, dir, names)) await remote(tool, args);
        if (tool === "az") receipt.azureUploadStatus = "passed";
      }
    });
    receipt.status = receipt.restoreDrill.status;
  } catch (error) {
    receipt.status = "failed";
    receipt.error = error.message;
  }
  receipt.discordDrillStatus = await notify(v, receipt, send);
  const offsiteStatus = receipt.azureUploadStatus === "not_run" || receipt.discordDrillStatus === "not_run" ? "not_run"
    : receipt.azureUploadStatus === "passed" && receipt.discordDrillStatus === "passed" ? "passed" : "failed";
  receipt.azureDiscordDrill = { status: offsiteStatus, verifiedAt: offsiteStatus === "not_run" ? null : new Date().toISOString() };
  if (v["require-discord"] && receipt.discordDrillStatus !== "passed") receipt.status = "failed";
  return receipt;
}

if (import.meta.main) {
  try {
    const result = await runBackup(process.argv.slice(2));
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    if (result.status === "failed") process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
