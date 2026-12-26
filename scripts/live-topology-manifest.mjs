const forecast = "2d58bcc0-a7b5-43f3-8f42-34e1bf1ff853";
const stagingForecast = "49b5dc06-37ae-4245-896c-daea98562ed8";
const guard = "49b7f966-f4e8-4c2d-8453-279415737054";
const stats = "3e18385a-af83-4c67-83a0-ab889149692c";
const stagingStats = "95f4029b-669a-4e1e-a192-5c094e659e33";
const observer = "9f998d5d-06e9-407a-8fbf-748f697ee25f";
const incidents = "9a516350-d7d8-4a77-9cce-45d669fd3502";
const publication = "d1ad6663-c72a-4367-901c-2fc33bd5cb84";
const preview = "b609a55a-17d7-49fa-bd59-07bdf576fcb2";

export const databases = {
	bound: {
		[forecast]: "collection-kit-forecast-collector",
		[stagingForecast]: "collection-kit-forecast-collector-staging",
		[guard]: "collection-kit-usage-guard",
		[stats]: "collection-kit-stats",
		[stagingStats]: "collection-kit-stats-staging",
		[observer]: "collection-kit-stats-observer",
		[incidents]: "collection-kit-production-incidents",
		[publication]: null,
		[preview]: null,
	},
	unboundCount: 0,
};

export const auditPolicy = {
	recoveryProvider: "scripts/ci/incident-provider.mjs",
	publisher: "collection-kit-conditional-production",
	publisherConfig: "production-publication/wrangler.jsonc",
	guardBinding: "USAGE_GUARD_DB",
	stopWorkflow: ".github/workflows/cloudflare-quota-emergency-stop.yml",
};

const production = "production";
const staging = "staging";
const shared = "shared";
const collectorDate = "2026-08-14";
const discordDate = "2026-08-22";
const node = ["nodejs_compat"];
const forecastDb = (id) => ({ FORECAST_DB: id, USAGE_GUARD_DB: guard });
const names = (type, ...keys) =>
	Object.fromEntries(keys.map((key) => [key, type]));
const text = (...keys) => names("plain_text", ...keys);
const rates = (...keys) => names("ratelimit", ...keys);
const adminRates = rates(
	"ADMIN_IDENTITY_RATE_LIMITER",
	"ADMIN_IP_RATE_LIMITER",
);
const discordChannels = text(
	"DISCORD_ACTIVITY_CHANNEL_ID",
	"DISCORD_ALERT_CHANNEL_ID",
	"DISCORD_APPROVAL_CHANNEL_ID",
	"DISCORD_CHANNEL_ID",
	"DISCORD_FALLBACK_CHANNEL_ID",
);

function worker(name, tier, repoConfig, compatibility_date, settings) {
	return {
		name,
		tier,
		repoConfig,
		provenance: repoConfig ? "repo-config" : "unmanaged-pending-parity",
		deployableFromMain: repoConfig !== null,
		settings: {
			compatibility_date,
			compatibility_flags: [],
			cpu_ms: null,
			head_sampling_rate: null,
			crons: [],
			// The settings export does not inventory routes or custom domains.
			routes: null,
			custom_domains: null,
			d1: {},
			services: {},
			secrets: [],
			bindings: {},
			vars: {},
			...settings,
		},
	};
}

function collector(tier, sha, cutoff) {
	const prod = tier === production;
	return worker(
		`collection-kit-forecast-collector${prod ? "" : "-staging"}`,
		tier,
		`forecast-collector/wrangler.toml${prod ? "" : "#staging"}`,
		collectorDate,
		{
			compatibility_flags: node,
			cpu_ms: 300,
			head_sampling_rate: prod ? 0.25 : 0.1,
			crons: ["*/3 * * * *"],
			d1: forecastDb(prod ? forecast : stagingForecast),
			secrets: [
				"ADMIN_TOKEN",
				"DISCORD_APPLICATION_ID",
				"DISCORD_PUBLIC_KEY",
				...(prod ? [] : ["DISCORD_GUILD_ID"]),
			],
			bindings: rates("ADMIN_RATE_LIMITER"),
			vars: {
				ENVIRONMENT: tier,
				DEPLOY_SHA: sha,
				FORECAST_V2_MODE: prod ? "hold" : "on",
				FORECAST_V2_BOOTSTRAP_CUTOFF: cutoff,
				NAVER_BOARD48_PAGE_SIZE: "5",
				COLLECTION_SCHEDULE: "rotation",
				POLL_MODE: "both",
				COLLECT_ENABLED: "true",
				RUNTIME_INGESTION_ENABLED: prod ? "false" : "true",
				RUNTIME_NOTICE_DAILY_LIMIT: "2",
				DISCORD_APPROVAL_MODE: "disabled",
				DISCORD_INTERACTION_OWNER: "router",
				...(prod
					? {
							EVIDENCE_REVIEW_MODE: "off",
							FORECAST_ADMIN_ORIGIN:
								"https://forecast-admin.nikkecollection.com",
						}
					: { COLLECTOR_PROFILE_PHASE: "off" }),
			},
		},
	);
}

function dispatcher(tier, sha) {
	const prod = tier === production;
	return worker(
		`collection-kit-forecast-dispatcher${prod ? "" : "-staging"}`,
		tier,
		`forecast-dispatcher/wrangler.toml${prod ? "" : "#staging"}`,
		discordDate,
		{
			compatibility_flags: node,
			cpu_ms: 25,
			head_sampling_rate: prod ? 0.25 : 0.1,
			crons: prod ? [] : ["1-59/3 * * * *"],
			d1: forecastDb(prod ? forecast : stagingForecast),
			secrets: prod
				? ["DISCORD_BOT_TOKEN"]
				: ["DISCORD_BOT_TOKEN", "GITHUB_APP_PRIVATE_KEY"],
			bindings: {
				...discordChannels,
				...(prod ? text("DISCORD_NOTIFICATION_CHANNEL_ID") : {}),
			},
			vars: {
				DEPLOY_SHA: sha,
				ENVIRONMENT: tier,
				PUBLICATION_MODE: prod ? "enabled" : "off",
				DISPATCH_ENABLED: "true",
				FORECAST_V2_NOTIFICATIONS_ENABLED: "true",
				...(prod && {
					FORECAST_ADMIN_ORIGIN: "https://forecast-admin.nikkecollection.com",
				}),
			},
		},
	);
}

function statsWorker(tier, sha) {
	const prod = tier === production;
	return worker(
		`collection-kit-stats${prod ? "" : "-staging"}`,
		tier,
		`cloudflare/wrangler.toml${prod ? "" : "#staging"}`,
		"2026-08-09",
		{
			cpu_ms: 10,
			crons: ["17 3 * * *"],
			d1: { DB: prod ? stats : stagingStats, USAGE_GUARD_DB: guard },
			secrets: ["RATE_LIMIT_SECRET", "TURNSTILE_SECRET_KEY"],
			bindings: rates("EVENT_RATE_LIMITER", "READ_RATE_LIMITER"),
			vars: {
				DEPLOYMENT_SHA: sha,
				ALLOWED_ORIGINS: prod
					? "https://nikkecollection.com"
					: "https://nikkecollection.com,https://staging.nikkecollection.com",
				TURNSTILE_ALLOWED_HOSTNAMES: prod
					? "nikkecollection.com,www.nikkecollection.com"
					: "staging.nikkecollection.com,nikkecollection.com",
			},
		},
	);
}

export const workers = [
	worker(
		"collection-kit-conditional-production",
		production,
		"production-publication/wrangler.jsonc",
		collectorDate,
		{
			crons: ["*/5 * * * *"],
			d1: {
				PRODUCTION_SOURCE_DB: forecast,
				PUBLICATION_DB: publication,
				USAGE_GUARD_DB: guard,
			},
			secrets: ["CONDITIONAL_SIGNING_KEY"],
			bindings: text("CONDITIONAL_PUBLIC_KEY"),
			vars: { PUBLICATION_ENABLED: "true" },
		},
	),
	worker("collection-kit-forecast-admin", production, null, discordDate, {
		cpu_ms: 50,
		head_sampling_rate: 1,
		d1: forecastDb(forecast),
		bindings: { ...adminRates, ...text("DISCORD_GUILD_ID") },
		vars: { FORECAST_ENVIRONMENT: production },
	}),
	worker(
		"collection-kit-forecast-admin-staging",
		staging,
		"forecast-admin/wrangler.toml",
		discordDate,
		{
			cpu_ms: 50,
			head_sampling_rate: 1,
			d1: forecastDb(stagingForecast),
			bindings: { ...adminRates, ...text("DISCORD_GUILD_ID") },
		},
	),
	collector(
		production,
		"51f7d9f701cffe8496c0a3b52add89c45b5210df",
		"2026-10-26T08:26:48.000Z",
	),
	worker(
		"collection-kit-forecast-collector-heartbeat",
		production,
		null,
		collectorDate,
		{
			cpu_ms: 50,
			head_sampling_rate: 1,
			crons: ["5,35 * * * *"],
			secrets: ["DESTINATION"],
			services: {
				PULSE: "collection-kit-forecast-collector#CollectorHeartbeat",
				GUARD: "collection-kit-usage-guard#UsageGuardHeartbeat",
			},
			bindings: {
				INCIDENT: "kv_namespace:3797f82d400049568870105bd5c4c9c3",
				MAIL: "send_email",
			},
		},
	),
	collector(
		staging,
		"8c156ded5c77391eff4b82731ce590eb214bb09e",
		"2026-08-31T15:00:00.000Z",
	),
	dispatcher(production, "2d5d75e0eb7ebd63e6a019b16b70aab523a28da7"),
	dispatcher(staging, "f147d5775913e23805b00ea610f8276ea6392647"),
	worker(
		"collection-kit-forecast-interactions",
		shared,
		"forecast-interactions/wrangler.toml",
		discordDate,
		{
			compatibility_flags: node,
			cpu_ms: 10,
			head_sampling_rate: 0.25,
			d1: {
				PRODUCTION_FORECAST_DB: forecast,
				STAGING_FORECAST_DB: stagingForecast,
				USAGE_GUARD_DB: guard,
			},
			secrets: ["DISCORD_BOT_TOKEN", "FORECAST_PUBLICATION_SIGNING_KEY"],
			bindings: text(
				"DISCORD_ACTIVITY_CHANNEL_ID",
				"DISCORD_ALERT_CHANNEL_ID",
				"DISCORD_APPLICATION_ID",
				"DISCORD_APPROVAL_CHANNEL_ID",
				"DISCORD_GUILD_ID",
				"DISCORD_PUBLIC_KEY",
				"FORECAST_PUBLICATION_KEY_ID",
			),
			vars: {
				DEPLOY_SHA: "ae5ee7ec4df1a0c6d433a43d64d87393b2025426",
				FORECAST_ENVIRONMENT: production,
				PRODUCTION_MUTATIONS_ENABLED: "false",
				PRODUCTION_PUBLICATION_MODE: "enabled",
				STAGING_PUBLICATION_MODE: "off",
			},
		},
	),
	worker(
		"collection-kit-production-incidents",
		production,
		"production-incidents/config.mjs",
		collectorDate,
		{
			crons: ["*/5 * * * *"],
			d1: { INCIDENT_DB: incidents },
			secrets: ["ADMIN_ID", "BOT_TOKEN"],
			bindings: rates("INGRESS"),
			vars: {
				INCIDENT_BUILD:
					"670227ca951c6390ec4bfc94705f645378720de51edab254bafa3e5ec3a5f951",
				PUBLIC_INGRESS: "1",
			},
		},
	),
	worker(
		"collection-kit-site-production",
		production,
		"site-worker/production.wrangler.toml",
		"2026-10-13",
		{
			d1: forecastDb(forecast),
			services: { STATS: "collection-kit-stats" },
			secrets: ["STATS_HEALTH_PROBE_TOKEN"],
			bindings: {
				ASSETS: "assets",
				...rates("FORECAST_RATE_LIMITER", "STATS_HEALTH_RATE_LIMITER"),
			},
			vars: { SITE_ENV: production, FORECAST_RUNTIME_MODE: "enabled" },
		},
	),
	worker(
		"collection-kit-site-staging",
		staging,
		"site-worker/wrangler.toml",
		"2026-10-13",
		{
			services: {
				STATS: "collection-kit-stats-staging",
				PREVIEW_PUBLICATION: "nikke-preview-auto-publisher",
			},
			bindings: { ASSETS: "assets" },
			vars: { SITE_ENV: staging, FORECAST_RUNTIME_MODE: "enabled" },
		},
	),
	statsWorker(production, "fd84cdfcaf2be660566d1b24a38b26effb336fbe"),
	worker(
		"collection-kit-stats-observer",
		shared,
		"stats-observer/wrangler.toml",
		discordDate,
		{
			cpu_ms: 25,
			head_sampling_rate: 0.25,
			crons: ["5 0 * * *", "7,37 * * * *"],
			d1: {
				FORECAST_DB: forecast,
				GUARD_DB: guard,
				OBSERVER_DB: observer,
				STATS_DB: stats,
			},
			secrets: ["DISCORD_BOT_TOKEN"],
			bindings: text(
				"DISCORD_ALERT_CHANNEL_ID",
				"DISCORD_DAILY_REPORT_CHANNEL_ID",
			),
			vars: {
				DEPLOY_SHA: "7a814add1392f7ae1f26f6da8b69afbe215bfc3c",
				ENVIRONMENT: production,
			},
		},
	),
	statsWorker(staging, "aae40c3893d3af50853fd0ca5e5155fb89c1e817"),
	worker(
		"collection-kit-usage-guard",
		shared,
		"usage-guard/wrangler.toml",
		"2026-09-02",
		{
			compatibility_flags: node,
			cpu_ms: 25,
			head_sampling_rate: 0.25,
			crons: ["3,18,33,48 * * * *", "13,28,43,58 * * * *"],
			d1: { GUARD_DB: guard },
			secrets: [
				"ADMIN_TOKEN",
				"CLOUDFLARE_BILLING_READ_TOKEN",
				"CLOUDFLARE_D1_ANALYTICS_TOKEN",
				"DISCORD_BOT_TOKEN",
			],
			bindings: text("CLOUDFLARE_ACCOUNT_ID", "DISCORD_ALERT_CHANNEL_ID"),
			vars: {
				DEPLOY_SHA: "ba453de7a1f32f24418ad84baf47d97baf18d9b8",
				ENVIRONMENT: production,
			},
		},
	),
	worker("nikke-preview-auto-publisher", staging, null, "2026-11-01", {
		cpu_ms: 300,
		crons: ["*/3 * * * *"],
		d1: { PREVIEW_DB: preview, STAGING_SOURCE_DB: stagingForecast },
		secrets: ["PREVIEW_SIGNING_KEY"],
	}),
];
