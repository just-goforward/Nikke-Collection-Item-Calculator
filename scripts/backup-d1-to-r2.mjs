#!/usr/bin/env node
// Exports production D1 databases to gzipped SQL and uploads them to Cloudflare R2
// within the 10 GB/month R2 free tier (30-day object expiration lifecycle).
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const DEFAULT_BUCKET = "collection-kit-backups";
const DEFAULT_RETENTION_DAYS = 30;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB safety ceiling per run

const DEFAULT_DATABASES = [
  "collection-kit-stats",
  "collection-kit-forecast-collector",
  "collection-kit-stats-observer",
  "collection-kit-usage-guard",
];

function parseArgs(argv) {
  const opts = {
    apply: false,
    setup: false,
    bucket: DEFAULT_BUCKET,
    retentionDays: DEFAULT_RETENTION_DAYS,
    databases: [...DEFAULT_DATABASES],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = () => {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      return value;
    };
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--setup") opts.setup = true;
    else if (arg === "--bucket") opts.bucket = nextValue();
    else if (arg === "--retention-days") {
      const days = Number(nextValue());
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new Error(`Invalid --retention-days value: ${days}`);
      }
      opts.retentionDays = days;
    } else if (arg === "--db") {
      const list = nextValue().split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) throw new Error("--db requires at least one database name");
      opts.databases = list;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/backup-d1-to-r2.mjs [--setup] [--apply] [--bucket <name>] [--retention-days <N>] [--db a,b]",
          "",
          "Defaults to dry-run. Enable R2 once in Cloudflare Dashboard before running --setup or --apply.",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const wranglerBin = resolve(import.meta.dirname, "../node_modules/.bin/wrangler");

function runWrangler(args) {
  execFileSync(wranglerBin, args, { stdio: "inherit" });
}

async function gzipFile(inputPath, outputPath) {
  await pipeline(createReadStream(inputPath), createGzip({ level: 9 }), createWriteStream(outputPath));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().slice(0, 10);

  if (opts.setup) {
    const createCmd = ["r2", "bucket", "create", opts.bucket];
    const lifecycleCmd = [
      "r2",
      "bucket",
      "lifecycle",
      "add",
      opts.bucket,
      "expire-d1-backups",
      "d1/",
      "--expire-days",
      String(opts.retentionDays),
    ];
    if (!opts.apply) {
      console.log("[dry-run] Enable R2 in Cloudflare Dashboard first, then run with --setup --apply:");
      console.log(`  wrangler ${createCmd.join(" ")}`);
      console.log(`  wrangler ${lifecycleCmd.join(" ")}`);
      return;
    }
    runWrangler(createCmd);
    runWrangler(lifecycleCmd);
    console.log(`Configured R2 bucket '${opts.bucket}' with ${opts.retentionDays}-day expiration on prefix 'd1/'.`);
    return;
  }

  if (!opts.apply) {
    console.log(`[dry-run] Backup plan for ${stamp} -> r2://${opts.bucket}/d1/${stamp}/`);
    for (const db of opts.databases) {
      console.log(`  - export remote D1 '${db}' -> gzip -> r2://${opts.bucket}/d1/${stamp}/${db}.sql.gz`);
    }
    console.log("Pass --apply to execute remote export and R2 upload.");
    return;
  }

  const workDir = mkdtempSync(join(tmpdir(), "nikke-d1-r2-backup-"));
  let totalBytes = 0;
  try {
    for (const db of opts.databases) {
      const sqlPath = join(workDir, `${db}.sql`);
      const gzPath = `${sqlPath}.gz`;
      runWrangler(["d1", "export", db, "--remote", "--output", sqlPath]);
      await gzipFile(sqlPath, gzPath);
      const size = statSync(gzPath).size;
      totalBytes += size;
      if (totalBytes > MAX_UPLOAD_BYTES) {
        throw new Error(`Aborted: cumulative compressed backup size (${totalBytes} B) exceeded ${MAX_UPLOAD_BYTES} B safety cap.`);
      }
      const objectKey = `${opts.bucket}/d1/${stamp}/${db}.sql.gz`;
      runWrangler(["r2", "object", "put", objectKey, "--file", gzPath, "--content-type", "application/gzip", "--remote"]);
      console.log(`Uploaded r2://${objectKey} (${size} bytes)`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
