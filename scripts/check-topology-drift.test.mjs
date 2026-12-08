import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { auditTopology, formatReport } from "./check-topology-drift.mjs";
import { databases, workers } from "./live-topology-manifest.mjs";

const cli = join(import.meta.dirname, "check-topology-drift.mjs");
const publisher = "nikke-preview-auto-publisher";
const collector = "collection-kit-forecast-collector";
const dispatcher = "collection-kit-forecast-dispatcher";

function temp(t) {
	const dir = mkdtempSync(join(tmpdir(), "topology-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	execFileSync("git", ["init", "--quiet", dir]);
	return dir;
}

function fixture(directory, file, data) {
	const path = join(directory, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

function run(...args) {
	return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("the public inventory distinguishes bound databases and blocked deploy targets", () => {
	assert.equal(new Set(workers.map((w) => w.name)).size, 17);
	assert.deepEqual(
		["production", "staging", "shared"].map(
			(tier) => workers.filter((w) => w.tier === tier).length,
		),
		[8, 6, 3],
	);
	const used = new Set(workers.flatMap((w) => Object.values(w.settings.d1)));
	assert.deepEqual(used, new Set(Object.keys(databases.bound)));
	assert.equal(used.size, 9);
	assert.equal(databases.unboundCount, 0);
	assert.deepEqual(
		workers
			.filter((w) => !w.deployableFromMain)
			.map((w) => [w.name, w.provenance]),
		[
			["collection-kit-forecast-admin", "unmanaged-pending-parity"],
			[`${collector}-heartbeat`, "unmanaged-pending-parity"],
			[publisher, "unmanaged-pending-parity"],
		],
	);
});

test("the repo CLI emits a report with worker profiles, drift and control findings", () => {
	const result = run("--json");
	assert.equal(result.status, 0, result.stderr);
	const report = JSON.parse(result.stdout);
	assert.equal(report.reportOnly, true);
	assert.ok(report.profiles.some((p) => p.configs.length > 0));
	assert.ok(Array.isArray(report.drift));
	assert.ok(Array.isArray(report.audit));
});

test("compares schedule and mode overrides including the alternating collector mode", (t) => {
	const directory = temp(t);
	fixture(
		directory,
		"collector/wrangler.toml",
		`
name = "${collector}"
compatibility_date = "2026-08-14"
[vars]
POLL_MODE = "alternating"
FORECAST_V2_MODE = "off"
`,
	);
	fixture(
		directory,
		"dispatcher/wrangler.jsonc",
		JSON.stringify({
			name: dispatcher,
			compatibility_date: "2026-08-22",
			triggers: { crons: ["1-59/3 * * * *"] },
			vars: { DISPATCH_ENABLED: "false" },
		}),
	);
	const snapshot = [
		{
			name: collector,
			compatibility_date: "2026-08-14",
			crons: [],
			bindings: [
				{ name: "POLL_MODE", type: "plain_text", text: "both" },
				{ name: "FORECAST_V2_MODE", type: "plain_text", text: "hold" },
			],
		},
		{
			name: dispatcher,
			compatibility_date: "2026-08-22",
			crons: [],
			bindings: [
				{ name: "DISPATCH_ENABLED", type: "plain_text", text: "true" },
			],
		},
	];
	const { drift } = auditTopology({ directory, snapshot });
	function delta(worker, field) {
		const d = drift.find(
			(d) =>
				d.source !== "manifest" && d.worker === worker && d.field === field,
		);
		return d && [d.configured, d.observed, d.severity];
	}
	assert.deepEqual(delta(collector, "vars.POLL_MODE"), [
		"alternating",
		"both",
		"high",
	]);
	assert.deepEqual(delta(collector, "vars.FORECAST_V2_MODE"), [
		"off",
		"hold",
		"high",
	]);
	assert.deepEqual(delta(dispatcher, "crons"), [
		["1-59/3 * * * *"],
		[],
		"high",
	]);
	assert.deepEqual(delta(dispatcher, "vars.DISPATCH_ENABLED"), [
		"false",
		"true",
		"high",
	]);
});

test("unexpected operational values on either side stay redacted and high even when both are invalid", (t) => {
	const directory = temp(t);
	const marker = ["never", "publish", "this"].join("-");
	fixture(
		directory,
		"wrangler.json",
		JSON.stringify({
			name: collector,
			compatibility_date: "2026-08-14",
			vars: { POLL_MODE: "naver", DEPLOY_SHA: marker, COLLECT_ENABLED: true },
		}),
	);
	const snapshot = [
		{
			name: collector,
			compatibility_date: "2026-08-14",
			crons: [],
			bindings: [
				{ name: "POLL_MODE", type: "plain_text", text: "official" },
				{ name: "DEPLOY_SHA", type: "plain_text", text: marker },
				{ name: "COLLECT_ENABLED", type: "plain_text", text: "true" },
			],
		},
	];
	const report = auditTopology({ directory, snapshot });
	const redacted = "<redacted_unexpected_value>";
	for (const [field, observed] of [
		["POLL_MODE", redacted],
		["DEPLOY_SHA", redacted],
		["COLLECT_ENABLED", "true"],
	]) {
		const delta = report.drift.find(
			(d) => d.source === "wrangler.json" && d.field === `vars.${field}`,
		);
		assert.deepEqual(
			[delta?.configured, delta?.observed, delta?.severity],
			[redacted, observed, "high"],
		);
	}
	const path = join(directory, "snapshot.json");
	writeFileSync(path, JSON.stringify(snapshot));
	const strict = run("--strict", "--live-snapshot", path);
	assert.equal(strict.status, 1, strict.stderr);
	assert.match(strict.stdout, /<redacted_unexpected_value>/);
	assertPrivateDataAbsent(
		[
			JSON.stringify(report),
			formatReport(report),
			strict.stdout,
			strict.stderr,
		],
		marker,
	);
});

test("live-only secret declarations are informational but an absent required secret is high", (t) => {
	const directory = temp(t);
	const snapshot = [
		{
			name: collector,
			compatibility_date: "2026-08-14",
			crons: [],
			bindings: [{ name: "ADMIN_TOKEN", type: "secret_text" }],
		},
	];
	function findings(required) {
		fixture(
			directory,
			"wrangler.json",
			JSON.stringify({
				name: collector,
				compatibility_date: "2026-08-14",
				secrets: { required },
			}),
		);
		return auditTopology({ directory, snapshot }).drift.filter(
			(d) => d.source === "wrangler.json" && d.field === "secrets",
		);
	}
	assert.deepEqual(
		findings([]).map((d) => d.severity),
		["info"],
	);
	assert.deepEqual(findings(["ADMIN_TOKEN"]), []);
	assert.deepEqual(
		findings(["ADMIN_TOKEN", "REQUIRED_TOKEN"]).map((d) => d.severity),
		["high"],
	);
});

test("unlisted repo targets appear in the audit, but ignored configs are never parsed", (t) => {
	const directory = temp(t);
	fixture(
		directory,
		"preview-gateway/stats.wrangler.json",
		JSON.stringify({
			name: "retired-preview",
			compatibility_date: "2026-08-14",
		}),
	);
	fixture(directory, "preview-gateway/.gitignore", "generated/\n");
	fixture(directory, "preview-gateway/generated/wrangler.json", "not JSON");
	const report = auditTopology({ directory });
	assert.ok(
		report.audit.some(
			(f) =>
				f.id === "unlisted-repo-profile" &&
				f.severity === "info" &&
				f.source === "preview-gateway/stats.wrangler.json",
		),
	);
	assert.match(
		formatReport(report),
		/INFO preview-gateway\/stats\.wrangler\.json/,
	);
});

test("a new named environment targeting an unmanaged worker is a high-severity deploy attempt", (t) => {
	const directory = temp(t);
	writeFileSync(
		join(directory, "candidate.wrangler.jsonc"),
		`{
			// An otherwise unrelated config can also target a live worker.
			"name": "local-only",
			"compatibility_date": "2026-11-01",
			"env": {"live": {"name": "${publisher}"}},
		}`,
	);
	const { drift } = auditTopology({ directory });
	assert.ok(
		drift.some(
			(d) =>
				d.worker === publisher &&
				d.source === "candidate.wrangler.jsonc#live" &&
				d.severity === "high" &&
				d.field === "unmanaged-deploy-attempt",
		),
	);
});

test("operators see the recovery baseline and both publisher quota-control gaps", (t) => {
	const directory = temp(t);
	fixture(
		directory,
		"scripts/ci/incident-provider.mjs",
		`
export async function inventory(cf) {
	const rows = await cf();
	requireThat(rows.length >= 20);
	return rows;
}`,
	);
	fixture(
		directory,
		".github/workflows/cloudflare-quota-emergency-stop.yml",
		"scripts=(collection-kit-stats)",
	);
	fixture(
		directory,
		"production-publication/wrangler.jsonc",
		JSON.stringify({
			name: "collection-kit-conditional-production",
			compatibility_date: "2026-08-14",
		}),
	);
	const { audit } = auditTopology({ directory });
	const findings = Object.fromEntries(audit.map((f) => [f.id, f.detail]));
	assert.match(findings["recovery-inventory-gap"], />= 20 workers.*17/);
	assert.match(
		findings["publisher-guard-gap"],
		/collection-kit-conditional-production.*USAGE_GUARD_DB/,
	);
	assert.match(
		findings["publisher-stop-gap"],
		/hard_stop omits collection-kit-conditional-production/,
	);
});

test("snapshot comparison detects a changed D1 target and route without disclosing private values", (t) => {
	const directory = temp(t);
	const name = "collection-kit-conditional-production";
	const file = join(directory, "wrangler.jsonc");
	const id = "00000000-0000-4000-8000-000000000001";
	const local = JSON.stringify({
		name,
		compatibility_date: "2026-08-14",
		triggers: { crons: ["*/5 * * * *"] },
		d1_databases: [{ binding: "PUBLICATION_DB", database_id: id }],
	});
	writeFileSync(file, local);
	const marker = ["not", "for", "output"].join("-");
	const address = [marker, "example.invalid"].join("@");
	const snapshot = {
		workers: [
			{
				name,
				compatibility_date: "2026-08-14",
				crons: ["*/5 * * * *"],
				custom_domains: [{ hostname: "publication.example.invalid" }],
				bindings: [
					{ type: "d1", name: "PUBLICATION_DB", id },
					{
						type: "secret_text",
						name: "CONDITIONAL_SIGNING_KEY",
						text: marker,
					},
					{
						type: "plain_text",
						name: ["ADMIN", "ALLOWED", "EMAILS"].join("_"),
						text: address,
					},
					{
						type: "plain_text",
						name: "DISCORD_GUILD_ID",
						text: "1".repeat(18),
					},
					{ type: "plain_text", name: "UNRECOGNIZED_VAR", text: marker },
				],
			},
		],
	};
	const report = auditTopology({ directory, snapshot });
	assert.ok(
		report.drift.some(
			(d) =>
				d.source === "manifest" &&
				d.field === "d1.PUBLICATION_DB" &&
				d.observed === id &&
				d.severity === "high",
		),
	);
	assert.ok(
		!report.drift.some(
			(d) => d.source === "wrangler.jsonc" && d.field === "d1.PUBLICATION_DB",
		),
	);
	assert.ok(
		report.drift.some(
			(d) =>
				d.source === "wrangler.jsonc" &&
				d.field === "custom_domains" &&
				d.observed[0] === "publication.example.invalid",
		),
	);
	assert.ok(report.drift.some((d) => d.field === "missing-worker"));
	assert.equal(readFileSync(file, "utf8"), local);
	const snapshotFile = join(directory, "snapshot.json");
	writeFileSync(snapshotFile, JSON.stringify(snapshot));
	const result = run("--json", "--live-snapshot", snapshotFile);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(
		JSON.parse(result.stdout).drift.some((d) => d.against === "snapshot"),
	);
	assertPrivateDataAbsent(
		[
			JSON.stringify(workers),
			JSON.stringify(report),
			formatReport(report),
			result.stdout,
			result.stderr,
			...[
				"live-topology-manifest.mjs",
				"check-topology-drift.mjs",
				"check-topology-drift.test.mjs",
			].map((path) => readFileSync(join(import.meta.dirname, path), "utf8")),
		],
		marker,
	);
	writeFileSync(snapshotFile, `{"workers":${address}`);
	const invalid = run("--live-snapshot", snapshotFile);
	assert.equal(invalid.status, 2);
	assertPrivateDataAbsent([invalid.stdout, invalid.stderr], marker);
});

function assertPrivateDataAbsent(outputs, marker) {
	const leaks = [
		/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i,
		/\b\d{17,20}\b/,
		/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
		/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|(?:cfat|cfut)_[\w-]{20,})/,
		new RegExp(marker),
	];
	for (const output of outputs) {
		for (const leak of leaks)
			assert.equal(leak.test(output), false, "private data in public output");
	}
}
