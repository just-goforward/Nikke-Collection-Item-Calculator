import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import wrangler from "wrangler";
import { auditPolicy, databases, workers } from "./live-topology-manifest.mjs";

const root = resolve(import.meta.dirname, "..");
const inventory = new Map(workers.map((w) => [w.name, w]));
const privateName = /^(?:ACCESS_|ADMIN_.*EMAIL|DISCORD_.*USER_ID$)/;
const bindingName = /^[A-Z][A-Z0-9_]*$/;
const unexpected = "<redacted_unexpected_value>";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const sha = /^(?:local|[a-f0-9]{40})$/;
const boolean = /^(?:true|false)$/;
const mode = /^(?:enabled|disabled|off|on|hold)$/;
const environment = /^(?:staging|production)$/;
const origin = /^https:\/\/(?:[a-z0-9-]+\.)*nikkecollection\.com$/;
const host = /^(?:[a-z0-9-]+\.)*nikkecollection\.com$/;
const variables = {
	ALLOWED_ORIGINS: (v) => v.split(",").every((s) => origin.test(s)),
	TURNSTILE_ALLOWED_HOSTNAMES: (v) => v.split(",").every((s) => host.test(s)),
	FORECAST_ADMIN_ORIGIN: origin,
	ENVIRONMENT: environment,
	FORECAST_ENVIRONMENT: environment,
	SITE_ENV: environment,
	DEPLOY_SHA: sha,
	DEPLOYMENT_SHA: sha,
	INCIDENT_BUILD: /^[a-f0-9]{64}$/,
	PUBLIC_INGRESS: /^[01]$/,
	COLLECTION_SCHEDULE: /^(?:combined|rotation)$/,
	POLL_MODE: /^(?:both|alternating)$/,
	COLLECTOR_PROFILE_PHASE: mode,
	DISCORD_APPROVAL_MODE: mode,
	DISCORD_INTERACTION_OWNER: /^router$/,
	EVIDENCE_REVIEW_MODE: mode,
	FORECAST_RUNTIME_MODE: mode,
	FORECAST_V2_MODE: mode,
	PUBLICATION_MODE: mode,
	PRODUCTION_PUBLICATION_MODE: mode,
	STAGING_PUBLICATION_MODE: mode,
	FORECAST_V2_BOOTSTRAP_CUTOFF: /^(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)?$/,
	NAVER_BOARD48_PAGE_SIZE: /^\d{1,5}$/,
	RUNTIME_NOTICE_DAILY_LIMIT: /^\d{1,5}$/,
	COLLECT_ENABLED: boolean,
	DISPATCH_ENABLED: boolean,
	FORECAST_V2_NOTIFICATIONS_ENABLED: boolean,
	PRODUCTION_MUTATIONS_ENABLED: boolean,
	PUBLICATION_ENABLED: boolean,
	RUNTIME_INGESTION_ENABLED: boolean,
};

function requireValid(ok) {
	if (!ok) throw new Error("Invalid or incomplete topology input.");
}

function checked(value, rule) {
	requireValid(typeof value === "string" && rule.test(value));
	return value;
}

function list(values, project) {
	requireValid(Array.isArray(values));
	return [...new Set(values.map(project))].sort();
}

function routing(values, key) {
	if (values == null) return null;
	return list(values, (item) =>
		checked(
			typeof item === "string" ? item : item[key],
			/^(?:\*\.)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[a-zA-Z0-9/*._-]*)?$/,
		),
	);
}

function project(w) {
	const cpu = w.limits?.cpu_ms ?? null;
	const sampling = w.observability?.logs?.head_sampling_rate ?? null;
	requireValid(cpu === null || (Number.isInteger(cpu) && cpu > 0));
	requireValid(
		sampling === null ||
			(Number.isFinite(sampling) && sampling >= 0 && sampling <= 1),
	);
	const result = {
		compatibility_date: checked(w.compatibility_date, /^\d{4}-\d\d-\d\d$/),
		compatibility_flags: list(w.compatibility_flags ?? [], (v) =>
			checked(v, /^[a-z][a-z0-9_]+$/),
		),
		cpu_ms: cpu,
		head_sampling_rate: sampling,
		crons: list(w.crons, (v) =>
			checked(v, /^(?:[0-9A-Z*/?,#-]+ ){4}[0-9A-Z*/?,#-]+$/),
		),
		routes: routing(w.routes, "pattern"),
		custom_domains: routing(w.custom_domains, "hostname"),
		d1: {},
		services: {},
		secrets: [],
		bindings: {},
		vars: {},
	};
	requireValid(Array.isArray(w.bindings));
	const seen = new Set();
	for (const b of w.bindings) {
		const name = checked(b.name, bindingName);
		if (privateName.test(name)) continue;
		requireValid(!seen.has(name));
		seen.add(name);
		switch (b.type) {
			case "plain_text":
			case "json": {
				if (!Object.hasOwn(variables, name)) {
					result.bindings[name] = b.type;
					break;
				}
				const rule = variables[name];
				const v = b.text;
				const valid =
					b.type === "plain_text" &&
					typeof v === "string" &&
					(typeof rule === "function" ? rule(v) : rule.test(v));
				result.vars[name] = valid ? v : unexpected;
				break;
			}
			case "secret_text":
				result.secrets.push(name);
				break;
			case "d1":
				result.d1[name] = checked(b.id, uuid).toLowerCase();
				break;
			case "service": {
				const target = checked(b.service, /^[a-z][a-z0-9-]+$/);
				const env = b.environment
					? `@${checked(b.environment, /^[a-z][a-z0-9-]*$/)}`
					: "";
				const entry = b.entrypoint
					? `#${checked(b.entrypoint, /^[A-Za-z][A-Za-z0-9_]*$/)}`
					: "";
				result.services[name] = target + env + entry;
				break;
			}
			case "kv_namespace":
				result.bindings[name] =
					`kv_namespace:${checked(b.namespace_id, /^[\da-f]{32}$/)}`;
				break;
			default:
				result.bindings[name] = checked(b.type, /^[a-z][a-z0-9_]*$/);
		}
	}
	result.secrets.sort();
	return result;
}

function configSettings(config) {
	const bindings = Object.entries(
		wrangler.unstable_convertConfigBindingsToStartWorkerBindings(config),
	).map(([name, b]) => {
		if (b.type === "plain_text") return { name, type: b.type, text: b.value };
		// The dev binding adapter prefers preview IDs; compare deployment IDs.
		if (b.type === "d1") {
			const db = config.d1_databases.find((d) => d.binding === name);
			const id =
				db.database_id ??
				Object.keys(databases.bound).find(
					(id) => databases.bound[id] === db.database_name,
				);
			return { name, type: b.type, id };
		}
		if (b.type === "kv_namespace") {
			return {
				name,
				type: b.type,
				namespace_id: config.kv_namespaces.find((ns) => ns.binding === name).id,
			};
		}
		return { ...b, name };
	});
	for (const name of config.secrets?.required ?? []) {
		bindings.push({ name, type: "secret_text" });
	}
	const routes = config.routes ?? (config.route ? [config.route] : []);
	return project({
		...config,
		crons: config.triggers?.crons ?? [],
		bindings,
		routes: routes.filter((r) => !r.custom_domain),
		custom_domains: routes.filter((r) => r.custom_domain).map((r) => r.pattern),
	});
}

function severity(field, configured, observed, source) {
	if (configured === unexpected || observed === unexpected) return "high";
	if (
		field === "secrets" &&
		source !== "manifest" &&
		configured.every((name) => observed.includes(name))
	)
		return "info";
	return /^(?:cpu_ms|head_sampling_rate|vars\.DEPLOY(?:MENT)?_SHA)$/.test(field)
		? "warning"
		: "high";
}

function compare(drift, worker, source, against, candidate, live) {
	function diff(field, a, b) {
		if (a !== unexpected && JSON.stringify(a) === JSON.stringify(b)) return;
		drift.push({
			worker,
			source,
			against,
			severity: severity(field, a, b, source),
			field,
			configured: a ?? null,
			observed: b ?? null,
		});
	}
	for (const [field, value] of Object.entries(live)) {
		const a = candidate[field];
		if (field === "routes" || field === "custom_domains") {
			if (value === null || a === null) continue;
		}
		if (Array.isArray(value)) {
			diff(field, [...a].sort(), [...value].sort());
		} else if (value !== null && typeof value === "object") {
			for (const key of [
				...new Set([...Object.keys(a), ...Object.keys(value)]),
			].sort()) {
				diff(`${field}.${key}`, a[key], value[key]);
			}
		} else {
			diff(field, a, value);
		}
	}
}

const readOptions = { hideWarnings: true, useRedirectIfAvailable: false };

function auditControls(directory, count, publisher) {
	const policy = auditPolicy;
	const findings = [];
	function add(id, source, detail) {
		findings.push({ id, source, severity: "high", detail });
	}
	function source(file) {
		const path = resolve(directory, file);
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	}
	const inventoryBody = source(policy.recoveryProvider).match(
		/^export async function inventory\(cf\) \{(.*?)^\}/ms,
	)?.[1];
	const minimum = inventoryBody?.match(
		/requireThat\(rows\.length\s*>=\s*(\d+)\b/,
	);
	if (!minimum) {
		add(
			"recovery-baseline-unverified",
			policy.recoveryProvider,
			"Unable to verify the recovery inventory minimum.",
		);
	} else if (count < Number(minimum[1])) {
		add(
			"recovery-inventory-gap",
			policy.recoveryProvider,
			`Recovery requires >= ${Number(minimum[1])} workers; the live inventory contains ${count}. Review the recovery baseline explicitly; do not lower it automatically.`,
		);
	}
	if (!publisher?.d1[policy.guardBinding]) {
		add(
			"publisher-guard-gap",
			policy.publisherConfig,
			`${policy.publisher} has no verified ${policy.guardBinding} D1 binding in this config.`,
		);
	}
	const arrays = [
		...source(policy.stopWorkflow).matchAll(/^\s*scripts(\+?)=\(([^)]*)\)/gm),
	];
	const targets = arrays.flatMap((match) => match[2].trim().split(/\s+/));
	if (!arrays.length || !targets.every((s) => /^[a-z0-9-]+$/.test(s))) {
		add(
			"quota-stop-unverified",
			policy.stopWorkflow,
			"Unable to verify the emergency-stop worker list.",
		);
	} else if (!targets.includes(policy.publisher)) {
		add(
			"publisher-stop-gap",
			policy.stopWorkflow,
			`Even hard_stop omits ${policy.publisher}; its cron is not removed by this workflow.`,
		);
	}
	return findings;
}

export function auditTopology({ directory = root, snapshot } = {}) {
	const drift = [];
	const unlisted = [];
	const latest = new Map();
	const profiles = [];
	const sources = new Map(workers.map((w) => [w.name, []]));
	let count = workers.length;
	let publisher;
	if (snapshot !== undefined) {
		const records = Array.isArray(snapshot) ? snapshot : snapshot.workers;
		requireValid(Array.isArray(records));
		requireValid(
			snapshot.count === undefined || snapshot.count === records.length,
		);
		count = records.length;
		for (const record of records) {
			const profile = inventory.get(record.name);
			if (!profile) {
				drift.push({
					worker: "(unlisted worker)",
					source: "snapshot",
					field: "unlisted-worker",
					severity: "high",
				});
				continue;
			}
			requireValid(!latest.has(profile.name));
			const settings = project(record);
			latest.set(profile.name, settings);
			compare(
				drift,
				profile.name,
				"manifest",
				"snapshot",
				profile.settings,
				settings,
			);
		}
	}
	const paths = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			...["toml", "jsonc", "json"].map((ext) => `:(glob)**/*wrangler*.${ext}`),
		],
		{ cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	)
		.split("\0")
		.filter(Boolean)
		.sort();
	for (const file of paths) {
		const config = resolve(directory, file);
		// The index can still list a tracked config deleted in the working tree.
		if (!existsSync(config)) continue;
		const { rawConfig } = wrangler.experimental_readRawConfig(
			{ config },
			readOptions,
		);
		for (const env of [undefined, ...Object.keys(rawConfig.env ?? {})]) {
			const resolved = wrangler.unstable_readConfig(
				{ config, env },
				readOptions,
			);
			const profile = inventory.get(resolved.name);
			const path = file.replaceAll("\\", "/");
			const source = checked(env ? `${path}#${env}` : path, /^[\w./#-]+$/);
			if (!profile) {
				unlisted.push({
					id: "unlisted-repo-profile",
					source,
					severity: "info",
					detail:
						"This config targets a worker outside the live manifest. Review whether the target is retired before deploying.",
				});
				continue;
			}
			sources.get(profile.name).push(source);
			if (!profile.deployableFromMain) {
				drift.push({
					worker: profile.name,
					source,
					field: "unmanaged-deploy-attempt",
					severity: "high",
				});
				continue;
			}
			const configured = configSettings(resolved);
			if (
				source === auditPolicy.publisherConfig &&
				profile.name === auditPolicy.publisher
			) {
				publisher = configured;
			}
			compare(
				drift,
				profile.name,
				source,
				latest.has(profile.name) ? "snapshot" : "manifest",
				configured,
				latest.get(profile.name) ?? profile.settings,
			);
		}
	}
	for (const {
		name,
		repoConfig,
		deployableFromMain,
		provenance,
		tier,
	} of workers) {
		const configs = sources.get(name);
		const generated = repoConfig?.endsWith(".mjs");
		if (
			repoConfig &&
			!(generated
				? existsSync(resolve(directory, repoConfig))
				: configs.includes(repoConfig))
		) {
			drift.push({
				worker: name,
				source: repoConfig,
				field: "missing-repo-profile",
				severity: "high",
			});
		}
		if (snapshot !== undefined && !latest.has(name)) {
			drift.push({
				worker: name,
				source: "snapshot",
				field: "missing-worker",
				severity: "high",
			});
		}
		profiles.push({
			name,
			tier,
			provenance,
			deployableFromMain,
			configs,
			...(generated && { generatorNotEvaluated: repoConfig }),
		});
	}
	return {
		reportOnly: true,
		...(snapshot !== undefined && { snapshotCount: count }),
		databaseInventory: {
			bound: Object.keys(databases.bound).length,
			unbound: databases.unboundCount,
		},
		coverage:
			"Routes/custom domains require explicit snapshot inventories. Secret declarations compare names only; undeclared does not imply deletion. Private identity fields and opaque text values are excluded.",
		profiles,
		drift,
		audit: [...auditControls(directory, count, publisher), ...unlisted],
	};
}

export function formatReport(report) {
	const lines = [
		`Report only | Manifest: ${report.profiles.length} live workers | D1: ${report.databaseInventory.bound} bound, ${report.databaseInventory.unbound} unbound`,
		...(report.snapshotCount === undefined
			? []
			: [`Live snapshot: ${report.snapshotCount} workers`]),
		report.coverage,
	];
	for (const profile of report.profiles) {
		lines.push(`\n${profile.name} (${profile.tier})`);
		if (!profile.deployableFromMain) {
			lines.push(`  BLOCKED from main: ${profile.provenance}`);
		} else if (profile.generatorNotEvaluated) {
			lines.push(
				`  Generated config not evaluated: ${profile.generatorNotEvaluated}`,
			);
		} else {
			lines.push(`  Config: ${profile.configs.join(", ") || "(missing)"}`);
		}
		for (const d of report.drift.filter((d) => d.worker === profile.name)) {
			const values = d.against
				? `: ${JSON.stringify(d.configured)} -> ${d.against} ${JSON.stringify(d.observed)}`
				: "";
			lines.push(
				`  ${d.severity.toUpperCase()} ${d.source} ${d.field}${values}`,
			);
		}
	}
	for (const d of report.drift.filter((d) => d.field === "unlisted-worker")) {
		lines.push(`  HIGH ${d.source} ${d.field}`);
	}
	lines.push("\nRead-only control audit:");
	for (const finding of report.audit) {
		lines.push(
			`  ${finding.severity.toUpperCase()} ${finding.source}: ${finding.detail}`,
		);
	}
	lines.push(
		`\n${report.drift.length} differences (${report.drift.filter((d) => d.severity === "high").length} high); ${report.audit.length} audit findings`,
	);
	return lines.join("\n");
}

if (import.meta.main) {
	try {
		const { values } = parseArgs({
			options: {
				json: { type: "boolean" },
				strict: { type: "boolean" },
				"live-snapshot": { type: "string" },
			},
		});
		const path = values["live-snapshot"];
		const report = auditTopology({
			snapshot:
				path === undefined ? undefined : JSON.parse(readFileSync(path, "utf8")),
		});
		console.log(
			values.json ? JSON.stringify(report, null, 2) : formatReport(report),
		);
		if (
			values.strict &&
			[...report.drift, ...report.audit].some((d) => d.severity === "high")
		)
			process.exitCode = 1;
	} catch {
		// Parser errors can contain a raw source line, a private path or a binding value.
		console.error(
			"Unable to read or validate topology. Usage: node scripts/check-topology-drift.mjs [--json] [--strict] [--live-snapshot FILE]",
		);
		process.exitCode = 2;
	}
}
