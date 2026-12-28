// Edit operating values here, not generated TOMLs or documentation tables.
const db = (binding, key) => ({ binding, database_name: databases[key].name, database_id: databases[key].id });
export const databases = {
  stats: { name: "collection-kit-stats", id: "3e18385a-af83-4c67-83a0-ab889149692c", source: "cloudflare/wrangler.toml" },
  forecast: { name: "collection-kit-forecast-collector", id: "2d58bcc0-a7b5-43f3-8f42-34e1bf1ff853", source: "forecast-collector/wrangler.toml" },
  guard: { name: "collection-kit-usage-guard", id: "49b7f966-f4e8-4c2d-8453-279415737054", source: "usage-guard/wrangler.toml" },
  observer: { name: "collection-kit-stats-observer", id: "9f998d5d-06e9-407a-8fbf-748f697ee25f", source: "stats-observer/wrangler.toml" },
};
const logs = { enabled: true, invocation_logs: true, head_sampling_rate: 0.25 };
const limit = (name, namespace_id, count) => ({ name, namespace_id, simple: { limit: count, period: 60 } });
const base = (name, date, cpu) => ({
  name, main: "src/worker.ts", compatibility_date: date,
  workers_dev: false, preview_urls: false, routes: [], upload_source_maps: false,
  ...(cpu === null ? {} : { limits: { cpu_ms: cpu } }),
  "observability.logs": logs, triggers: { crons: [] },
});
const guardBinding = () => db("USAGE_GUARD_DB", "guard");
export const tokenRoles = [
  ["상시1 운영 배포", "Editor", "명시적으로 지정한 기존 7 Worker만", "부트스트랩 완료 후; 승인된 수동 배포 때만", "GitHub 보호 환경 Secret1 CLOUDFLARE_API_TOKEN", "Static Assets/Custom Domain 및 Wrangler4.151.3 조합 미검증; 자동 권한 확대 금지"],
  ["상시2 기존 Guard 분석", "Account Analytics Read + D1 Read", "자격 증명 범위: 승인된 Account", "승인 작업: 15분 주기(3,18,33,48)와 연속 표본 보류 시 보조 점검(13,28,43,58) Guard 분석·D1 목록 확인", "Guard Secret CLOUDFLARE_D1_ANALYTICS_TOKEN", "D1 Read는 목록 조회뿐 아니라 DB query 권한도 포함한다. 코드의 좁은 사용 범위와 토큰 권한을 혼동하지 않음"],
  ["상시3 기존 Guard 청구", "Account Billing Read", "자격 증명 범위: 동일 Account", "승인 작업: 기존 Guard 요금제/기간 확인", "Guard Secret CLOUDFLARE_BILLING_READ_TOKEN", "invoice·billing profile 등 청구 정보 읽기가 포함될 수 있음; 분석·배포 토큰과 분리"],
  ["상시4 독립 모니터", "Account Analytics Read + D1 Read + Account Billing Read", "자격 증명 범위: 별도 승인된 동일 Account", "향후 승인된 caller만; 현재 CLI/workflow caller는 CODEGAP", "독립 보관소 제안; GitHub 등록·연결 없음", "D1 query·청구 정보 읽기 포함; 앱 /health 인증 아님. 기존 보호 대체 미승인"],
  ["조건부 부트스트랩", "Workers 제품 범위 Admin", "자격 증명 범위: Account 내 Workers 제품 전체; 생성 전용 토큰 아님", "승인 작업 대상: 명시한 새 Worker 생성만; 완료 후 즉시 축소/폐기", "일시적 운영자 비밀 보관소; CI 상시 저장 금지", "실제 권한은 생성 외 기존 Worker 변경·삭제 등에도 미친다. 작업 allowlist가 자격 증명 격리를 제공하지 않음; 없는 Worker에 per-Worker 범위 선부여 불가"],
  ["조건부 D1 변경", "D1 Edit", "자격 증명 범위: Account; 특정 DB 전용 토큰이 아님", "승인 작업 대상: 명시된 기존 DB ID allowlist의 migration/복구만", "일시적 운영자 보관소", "정확한 DB ID는 운영상 allowlist이지 토큰의 DB 격리가 아니다. 일상 배포에 이 권한을 추가하지 않음"],
  ["조건부 경로 변경", "Worker Editor + Zone Workers Routes Write", "자격 증명 범위: 대상 Worker와 영향받는 Zone", "승인 작업 대상: 명시한 hostname/route 전환만", "일시적 운영자 보관소", "같은 Zone의 production/staging hostname을 Route Write 토큰으로 격리할 수 없음. DNS 권한을 포함하지 않으며 Custom Domain 호환성 미검증"],
  ["조건부 Turnstile 관리", "Account → Turnstile → Edit (API schema: Turnstile Sites Write)", "자격 증명 범위: Account 전체 Turnstile; 단일 widget 격리 아님", "API로 widget/호스트를 변경할 때만 발급; 수동 dashboard 작업에는 별도 API 토큰 불필요", "account-owned 토큰 미지원 API에는 user-owned 토큰 사용; 운영자 보관소", "승인된 widget ID는 작업 allowlist일 뿐 권한 격리가 아님. 런타임 TURNSTILE_SECRET_KEY와 다르며 배포/GitHub에 추가하지 않음"],
];
export const externalInputs = [
  ["CLOUDFLARE_API_TOKEN", "GitHub Secret1", "보호된 production 배포 환경", "미등록/실제 값 미확인", "scripts/deploy-site.ts:deploy"],
  ["앱 /health 인증 Secret", "현재 불필요", "현재 없음", "공개 Guard /health에는 불필요; ADMIN_TOKEN 복사 금지", "usage-guard/src/worker.ts:fetch"],
  ["CLOUDFLARE_ACCOUNT_ID", "공개 계정 변수", "배포 환경", "기존 검증 메타데이터의 승인된 32-hex 계정 15be33fd20ea78eb3d60b719be831148과 현재 로컬 Guard 값 일치; 과거 31자리 주장 원문 값·근거 미확인; 이번 작업에서 원격 설정은 재조회하지 않음", "scripts/deploy-site.ts:deploy"],
  ["healthUrl", "실제 라이브러리 함수 인수(공개 URL)", "향후 승인된 caller; 현재 caller 미구현", "실제 HTTPS /health URL 미해결", "scripts/production-watchdog-http.ts:runProductionWatchdogHttp",
    "scripts/production-watchdog-http.ts:WatchdogHttpConfig", "함수 인터페이스 구현됨; CLI/workflow 연결은 CODEGAP"],
  ["CLOUDFLARE_USAGE_GUARD_URL", "공개 GitHub Variable 제안(과거 이름 보존)", "승인 후 GH 환경; 아직 연결·등록 없음",
    "역사적 이름 제안일 뿐 현재 env 소비 없음; 자동으로 작동하지 않음", "소비 함수 없음 — 향후 healthUrl 인수 연결 필요",
    "scripts/production-operating-catalog.mjs:externalInputs (donor의 과거 이름)", "CODEGAP — GH env를 읽는 caller 미구현; 자동 사용 금지"],
  ["expectedAccountId", "공개 계정 확인 입력", "수동 watchdog 호출자", "승인 계정은 15be33fd20ea78eb3d60b719be831148 (32-hex); caller의 명시적 확인 입력은 여전히 필요하며 저장소에서 자동 기본값을 공급하지 않음", "scripts/production-watchdog-http.ts:runProductionWatchdogHttp"],
  ["expectedDeploymentSha", "공개 SHA 입력", "수동 watchdog 호출자", "승인된 40자리 값 미해결", "scripts/production-watchdog-http.ts:runProductionWatchdogHttp"],
  ["managementReadToken", "실제 라이브러리 함수 인수(관리 읽기 Secret)", "향후 승인된 caller의 비밀 보관소", "실제 값 미등록; 앱 health 인증이 아님", "scripts/production-watchdog-http.ts:runProductionWatchdogHttp",
    "scripts/production-watchdog-http.ts:WatchdogHttpConfig", "함수 인수 구현됨; env→인수 연결 caller는 CODEGAP"],
  ["notificationWebhookUrl", "실제 라이브러리 함수 인수(알림 Secret)", "향후 승인된 caller의 비밀 보관소", "실제 값 미등록; 전달 없음", "scripts/production-watchdog-http.ts:runProductionWatchdogHttp",
    "scripts/production-watchdog-http.ts:WatchdogHttpConfig", "함수 인수 구현됨; env→인수 연결 caller는 CODEGAP"],
  ["CLOUDFLARE_WATCHDOG_READ_TOKEN", "향후 GitHub Secret 제안 1/2", "향후 별도 승인된 GH 모니터 환경", "제안 이름만; 생성·등록·사용 없음", "소비 함수 없음 — 향후 managementReadToken 인수 연결 필요",
    "scripts/production-operating-catalog.mjs:externalInputs (사용자 제안)", "CODEGAP — CLI/workflow caller 미구현; 조건부 미래 Secret"],
  ["DISCORD_MONITOR_WEBHOOK_URL", "향후 GitHub Secret 제안 2/2", "향후 별도 승인된 GH 모니터 환경", "제안 이름만; 생성·등록·전달 없음", "소비 함수 없음 — 향후 notificationWebhookUrl 인수 연결 필요",
    "scripts/production-operating-catalog.mjs:externalInputs (사용자 제안)", "CODEGAP — CLI/workflow caller 미구현; 조건부 미래 Secret"],
  ["USAGE_GUARD_HEALTH_URL", "향후 공개 GitHub Variable 제안", "향후 별도 승인된 GH 모니터 환경", "제안 이름만; 실제 URL·등록 없음", "소비 함수 없음 — 향후 healthUrl 인수 연결 필요",
    "scripts/production-operating-catalog.mjs:externalInputs (사용자 제안)", "CODEGAP — CLI/workflow caller 미구현"],
];
export const runtimeConsumers = {
  operator: "stats-admin/src/worker.ts:createOperatorGateway/fetch",
  site: "site-worker/src/worker.ts:fetch",
  stats: "cloudflare/src/worker.ts:createProductionStatsWorker → createStatsWorker; site-worker/src/forecast.ts:createForecastEndpoint",
  collector: "forecast-collector/src/worker.ts:scheduled → runV2Invocation; forecast-collector/src/http.ts:handleHttpRequest",
  dispatcher: "forecast-dispatcher/src/dispatcher.ts:runDispatcher; forecast-dispatcher/src/discord.ts:resolveDiscordChannelId/createMessage",
  interactions: "forecast-interactions/src/worker.ts:fetch/publicationResponse/publicationKeyAvailable",
  guard: "usage-guard/src/worker.ts:runUsageGuard/sendQuotaAlert/fetch",
  observer: "stats-observer/src/observer.ts:runObserver; stats-observer/src/discord.ts:deliverAlert",
};
externalInputs.push(
  ["STATS_CAPABILITY_CUTOVER", "미설정 Worker 입력", "Stats", "실제 승인·전환 검증 미해결; TOML에 통과용 값 없음",
    "cloudflare/src/worker.ts:createStatsWorker; cloudflare/src/decision-analytics-handler.ts:handleDecisionAnalytics"],
  ...[
    "ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ADMIN_ALLOWED_EMAILS", "OPERATOR_ORIGIN",
    "RAW_MAX_RESPONSE_BYTES", "RAW_MAX_IN_FLIGHT", "RAW_MAX_ROWS", "RAW_MAX_QUERY_DAYS",
  ].map(name => [name, "미설정 Worker 입력", "Operator", "실제 Access 정책·identity·origin·운영 예산 미설정",
    "stats-admin/src/worker.ts:createOperatorGateway"]),
);
export const workers = [
  {
    key: "site", path: "site-worker/rebuild.production.wrangler.toml",
    source: "site-worker/rebuild.production.wrangler.toml", consumer: "site-worker/src/worker.ts",
    status: "candidate; route cutover and online trust unresolved",
    config: {
      ...base("collection-kit-site-production", "2026-10-13", null),
      vars: { SITE_ENV: "production", FORECAST_RUNTIME_MODE: "off" },
      assets: { directory: "../dist", binding: "ASSETS", not_found_handling: "404-page",
        run_worker_first: ["/api", "/api/*", "/auth", "/auth/*", "/v1", "/v1/*", "/account", "/account/*", "/admin", "/admin/*", "/robots.txt"] },
      observability: { enabled: false }, "observability.logs": { enabled: false, invocation_logs: false },
      services: [
        { binding: "STATS_INGEST", service: "collection-kit-stats", entrypoint: "Ingest" },
        { binding: "STATS_PUBLIC", service: "collection-kit-stats", entrypoint: "PublicStats" },
      ],
      secrets: { required: ["STATS_HEALTH_PROBE_TOKEN"] },
      ratelimits: [limit("STATS_HEALTH_RATE_LIMITER", "419105", 320)],
    },
  },
  {
    key: "stats", path: "cloudflare/rebuild.production.wrangler.toml",
    source: "cloudflare/rebuild.production.wrangler.toml", consumer: "cloudflare/src/production-worker.ts",
    status: "candidate; production adapter selected; FORECAST_RATE_LIMITER and real policy installation unresolved",
    config: {
      ...base("collection-kit-stats", "2026-08-09", 10),
      workers_dev: true, preview_urls: true, triggers: { crons: ["17 3 * * *"] },
      main: "src/production-worker.ts",
      cache: { enabled: true }, "observability.logs": { enabled: false, invocation_logs: false },
      d1_databases: [db("DB", "stats"), guardBinding(), db("FORECAST_DB", "forecast")],
      ratelimits: [limit("EVENT_RATE_LIMITER", "419101", 120), limit("READ_RATE_LIMITER", "419103", 120)],
      vars: { ALLOWED_ORIGINS: "https://nikkecollection.com",
        TURNSTILE_ALLOWED_HOSTNAMES: "nikkecollection.com,www.nikkecollection.com", DEPLOYMENT_SHA: "local",
        SITE_ENV: "production", FORECAST_RUNTIME_MODE: "off", STATS_CAPABILITY_CUTOVER: "false",
        DECISION_ANALYTICS_ENABLED: "false", DECISION_ANALYTICS_MAINTENANCE_ENABLED: "false" },
      secrets: { required: ["TURNSTILE_SECRET_KEY"] },
    },
  },
  {
    key: "operator", path: "stats-admin/rebuild.production.wrangler.toml",
    source: "scripts/production-operating-catalog.mjs", consumer: "stats-admin/src/worker.ts",
    releaseDeferred: true,
    status: "future proposal excluded from this release; outcome RawReader retired; operator implementation, Access and budgets require separate approval; no DB",
    config: {
      ...base("collection-kit-stats-operator-v2-production", "2026-08-09", 10),
      "observability.logs": { enabled: false, invocation_logs: false },
      vars: { OPERATOR_ENABLED: "false" },
    },
  },
  {
    key: "collector", path: "forecast-collector/rebuild.production.wrangler.toml",
    source: "forecast-collector/rebuild.production.wrangler.toml", consumer: "forecast-collector/src/worker.ts",
    status: "candidate; collection and ingestion OFF; no Cron activation",
    config: {
      ...base("collection-kit-forecast-collector-v2-production", "2026-08-14", 300),
      compatibility_flags: ["nodejs_compat"], d1_databases: [db("FORECAST_DB", "forecast"), guardBinding()],
      ratelimits: [limit("ADMIN_RATE_LIMITER", "419001", 60)],
      vars: { FORECAST_V2_MODE: "off", FORECAST_V2_BOOTSTRAP_CUTOFF: "", NAVER_BOARD48_PAGE_SIZE: "10",
        ENVIRONMENT: "production", COLLECTION_SCHEDULE: "combined", DEPLOY_SHA: "local", POLL_MODE: "both",
        COLLECT_ENABLED: "false", FORECAST_CLEANUP_ENABLED: "false",
        RUNTIME_INGESTION_ENABLED: "false", RUNTIME_NOTICE_DAILY_LIMIT: "20" },
      secrets: { required: ["ADMIN_TOKEN"] },
    },
  },
  {
    key: "dispatcher", path: "forecast-dispatcher/rebuild.production.wrangler.toml",
    source: "forecast-dispatcher/rebuild.production.wrangler.toml", consumer: "forecast-dispatcher/src/worker.ts",
    status: "candidate; dispatch and publication OFF; no Cron activation",
    config: {
      ...base("collection-kit-forecast-dispatcher-v2-production", "2026-08-22", 25),
      compatibility_flags: ["nodejs_compat"], d1_databases: [db("FORECAST_DB", "forecast"), guardBinding()],
      vars: { FORECAST_V2_NOTIFICATIONS_ENABLED: "false", ENVIRONMENT: "production", DEPLOY_SHA: "local",
        PUBLICATION_MODE: "off", DISCORD_APPROVAL_CHANNEL_ID: "unset", DISCORD_CHANNEL_ID: "unset",
        DISCORD_ACTIVITY_CHANNEL_ID: "unset", DISCORD_ALERT_CHANNEL_ID: "unset",
        DISCORD_FALLBACK_CHANNEL_ID: "unset", DISPATCH_ENABLED: "false" },
      secrets: { required: ["DISCORD_BOT_TOKEN"] },
    },
  },
  {
    key: "interactions", path: "forecast-interactions/rebuild.production.wrangler.toml",
    source: "forecast-interactions/wrangler.toml", consumer: "forecast-interactions/src/worker.ts",
    status: "candidate; isolated production profile; Discord identity/key/approval unset; mutation OFF",
    config: {
      ...base("collection-kit-forecast-interactions-v2", "2026-08-22", 10),
      compatibility_flags: ["nodejs_compat"],
      d1_databases: [db("PRODUCTION_FORECAST_DB", "forecast"), guardBinding()],
      vars: { FORECAST_ENVIRONMENT: "production", DEPLOY_SHA: "local", DISCORD_PUBLIC_KEY: "unset",
        DISCORD_APPLICATION_ID: "unset", DISCORD_GUILD_ID: "unset", DISCORD_FORECAST_APPROVER_USER_ID: "unset",
        DISCORD_APPROVAL_CHANNEL_ID: "unset", DISCORD_ALERT_CHANNEL_ID: "unset", DISCORD_ACTIVITY_CHANNEL_ID: "unset",
        PRODUCTION_MUTATIONS_ENABLED: "false", STAGING_PUBLICATION_MODE: "off",
        PRODUCTION_PUBLICATION_MODE: "off" },
    },
  },
];
workers.push(
  {
    key: "guard", retained: true, path: "usage-guard/wrangler.toml",
    source: "usage-guard/wrangler.toml", consumer: "usage-guard/src/worker.ts",
    status: "retained exact local policy; local account matches the approved 32-hex account from previously verified metadata; historical 31-digit claim lacks its original value/evidence; remote configuration not re-queried in this work",
    config: {
      name: "collection-kit-usage-guard", main: "src/worker.ts", compatibility_date: "2026-09-02",
      upload_source_maps: false, compatibility_flags: ["nodejs_compat"], workers_dev: true,
      limits: { cpu_ms: 25 }, "observability.logs": logs, triggers: { crons: ["3,18,33,48 * * * *", "13,28,43,58 * * * *"] },
      d1_databases: [db("GUARD_DB", "guard")],
      vars: { ENVIRONMENT: "production", DEPLOY_SHA: "local",
        CLOUDFLARE_ACCOUNT_ID: "15be33fd20ea78eb3d60b719be831148",
        DISCORD_ALERT_CHANNEL_ID: "1561376052209778769" },
      secrets: { required: ["CLOUDFLARE_D1_ANALYTICS_TOKEN", "CLOUDFLARE_BILLING_READ_TOKEN", "DISCORD_BOT_TOKEN", "ADMIN_TOKEN"] },
    },
  },
  {
    key: "observer", retained: true, preserveUnmanagedStaging: true, path: "stats-observer/wrangler.toml",
    source: "stats-observer/wrangler.toml", consumer: "stats-observer/src/observer.ts",
    releaseDeferred: true,
    status: "future Diagnostics transition excluded from this release; matching implementation is not selected; inherited Observer configuration and staging remain unchanged",
    config: {
      name: "collection-kit-stats-observer", main: "src/worker.ts", compatibility_date: "2026-08-22",
      upload_source_maps: false, workers_dev: false, limits: { cpu_ms: 25 },
      "observability.logs": logs, triggers: { crons: ["7,37 * * * *"] },
      d1_databases: [db("OBSERVER_DB", "observer"), db("GUARD_DB", "guard")],
      services: [
        { binding: "STATS_DIAGNOSTICS", service: "collection-kit-stats", entrypoint: "Diagnostics" },
      ],
      vars: { ENVIRONMENT: "production", DEPLOY_SHA: "local", DISCORD_ALERT_CHANNEL_ID: "" },
    },
  },
);
export const conditionalSecrets = [
  ["DISCORD_BOT_TOKEN", "stats-observer/src/discord.ts", "conditional alert delivery; not added to Wrangler required secrets"],
  ["FORECAST_PUBLICATION_SIGNING_KEY", "forecast-interactions/src/worker.ts", "PKCS8 signing key; approved publication only; absent while disabled; no Bot secret required by Router"],
];
export const publicationActivationInputs = [
  ["FORECAST_PUBLICATION_KEY_ID", "UNCONFIGURED — actual production key ID required", "forecast-interactions/src/worker.ts"],
  ["FORECAST_PUBLICATION_CONSUMER_KEY_ID", "UNCONFIGURED — must equal actual consumer key ID and publisher key ID", "forecast-interactions/src/worker.ts"],
  ["FORECAST_PUBLICATION_CONSUMER_PUBLIC_KEY_BASE64", "UNCONFIGURED — must match installed consumer Ed25519 trust", "forecast-interactions/src/worker.ts"],
];
// Null is unresolved operating input, not a synthetic production identity.
export const decisionPublicConfiguration = {
  enabled: false, producer: null, allowedProducers: [], turnstileSiteKey: null,
};
export const decisionMetadataInstallationContract = {
  generatedPath: "cloudflare/src/generated/decision-production-installation.ts",
  exportName: "decisionMetadataInstallation",
  type: "DecisionMetadataInstallation | undefined",
  typeSource: "cloudflare/src/decision-analytics-publication.ts",
  entrypointConsumer: "cloudflare/src/production-worker.ts",
  currentValue: undefined,
  wiringStatus: "구현됨 — production-worker.ts가 생성 export를 import하고 createProductionStatsWorker에 전달; undefined 상태로 안전 차단",
  acquire: "Authenticated {contentHash,snapshot,signedCandidate} -> exact {contentHash,runtimeSnapshotHash,asOf}, optionally async",
  mapping: "Same approved meaning as Front: ({actual,snapshot,signedCandidate}) -> Bands | undefined",
  policyStatus: "CODEGAP — no approved actual acquisition projection/mapping policy module; not merely a missing scalar input",
};
export const requiredUnconfiguredBindings = [
  ["Stats FORECAST_RATE_LIMITER", "REQUIRED UNRESOLVED — approved production namespace and rate; no staging namespace reused",
    "site-worker/src/forecast.ts via cloudflare/src/decision-analytics-publication.ts"],
];
export const unmanagedProfiles = [
  "site-worker/production.wrangler.toml", "cloudflare/wrangler.toml",
  "forecast-collector/wrangler.toml", "forecast-dispatcher/wrangler.toml",
  "forecast-interactions/wrangler.toml", "forecast-interactions/rebuild.wrangler.toml",
  "site-worker/wrangler.toml", "site-worker/rebuild.staging.wrangler.toml",
  "cloudflare/rebuild.staging.wrangler.toml", "forecast-collector/rebuild.staging.wrangler.toml",
  "forecast-dispatcher/rebuild.staging.wrangler.toml", "forecast-admin/rebuild.staging.wrangler.toml",
  "forecast-interactions/staging.wrangler.toml",
];
export const unresolved = {
  routeIds: null, productionDomainCutover: null, newRateLimitNamespaces: null,
  productionApprovalRef: null, productionKeyId: null, productionPublicKey: null, bootstrapCutoff: null,
  currentEngineOriginalSealedPanelAndReceipt: null,
  m2RuntimeBudgets: null, m2Allowlists: null, m2CleanupActivation: null,
  actualExpectedSupplyMappingUnitsWindow: null,
  dynamicBackendResolverSeamReview: null,
  statsForecastRateLimiterNamespaceAndRate: null,
  cpuSufficiency: null, planCompatibility: null, wrangler41513StaticAssetsCustomDomainScope: null,
  oldActiveCanary: null, watchdogEquivalence: null, remoteWorkersBuildsIntegration: null,
  guardConfiguredAccountIdCorrection: null, watchdogExpectedAccountId: null, watchdogHealthUrl: null,
};
export const publicationEvidenceGate = {
  status: "REQUIRED — UNRESOLVED; actual positive publication/browser gate blocked",
  engineBuildHash: "c817a71495ece25fd4e62b389d25ec9700d82c47c90ca26062f6f75080f6381c",
  wasmHash: "88553a72d8503d2c7c78366e3d85bbee0cd9dfd738ac94d588fb09bd9d5942ae",
  cadenceVersion: "observed-median-v2",
  coverageSource: "shared/certifiedEvidenceCoverage.ts",
  admissionStatus: "awaiting_evidence_panel",
  publicationStatus: "publication_evidence_uncovered",
  requiredEvidence: "Original actual panel plus sealed receipt binding the full engine hash, WASM hash and cadence; no fabricated anchor or approval value",
  searchScope: "Lead-reported bounded original-provenance search did not locate a matching panel; no claim about every other location",
  syntheticCoverage: "Test data only; cannot activate production or satisfy the actual positive browser gate",
};
const primaryRoot = "C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793283804397_e319f9d9f3e14106bc13cca1480f2581/nikke-abc-g51b26mp/minimal-analytics-5odzgh8b";
export const analytics = {
  primaryContract: `${primaryRoot}/contract/decision-analytics-v3.contract.json`,
  primaryIndex: `${primaryRoot}/contract/v3-index.json`,
  source: `${primaryRoot}/candidate/cloudflare/src/decision-analytics-handler.ts`,
  storeSource: `${primaryRoot}/candidate/cloudflare/src/decision-analytics-store.ts`,
  maintenanceSource: `${primaryRoot}/candidate/cloudflare/src/decision-analytics-maintenance.ts`,
  sqlProposal: `${primaryRoot}/candidate/cloudflare/decision-analytics/0001_decision_analytics_v3.proposed.sql`,
  database: "stats",
  tables: ["decision_analytics_episodes", "decision_analytics_dedupe", "decision_analytics_daily",
    "decision_analytics_budget", "decision_analytics_maintenance"],
  environment: [
    ["DECISION_ANALYTICS_ENABLED", "false", "collection gate"],
    ["DECISION_ANALYTICS_SCHEMA_VERSION", "UNCONFIGURED — schema3 attestation requires verified apply", "handler + maintenance"],
    ["DECISION_ANALYTICS_PRODUCERS", "UNCONFIGURED — actual max2 immutable tuples not approved", "handler"],
    ["DECISION_ANALYTICS_DAILY_WRITE_ATTEMPTS", "UNCONFIGURED — approved budget required", "handler"],
    ["DECISION_ANALYTICS_PUBLICATION_CONTENT_HASH", "UNCONFIGURED — exact verified publication.contentHash required", "handler"],
    ["DECISION_ANALYTICS_MAX_MAINTENANCE_AGE_MS", "UNCONFIGURED — approved threshold required", "handler"],
    ["DECISION_ANALYTICS_MAX_OVERDUE_MS", "UNCONFIGURED — approved threshold required", "handler"],
    ["DECISION_ANALYTICS_MAX_BACKLOG_ROWS", "UNCONFIGURED — approved threshold required", "handler"],
    ["DECISION_ANALYTICS_MAINTENANCE_ENABLED", "false", "independent maintenance gate"],
    ["DECISION_ANALYTICS_MAINTENANCE_ROWS_PER_TABLE", "UNCONFIGURED — explicit approved value <= existing cap100", "maintenance"],
  ],
};
export const buildValues = [
  ["VITE_SERVICE_CERTIFIED_SOLVER", "true", "scripts/build-local-service.mjs", "scripts/build-production-service.mjs"],
  ["VITE_FORECAST_RUNTIME", "production (gated)", "scripts/forecast-runtime-build.ts", "scripts/build-production-service.mjs"],
  ["VITE_FORECAST_PUBLIC_KEY_ID", "unresolved", "site-worker/production-forecast.proposed.json", "scripts/forecast-runtime-build.ts"],
  ["VITE_FORECAST_PUBLIC_KEY_BASE64", "unresolved", "site-worker/production-forecast.proposed.json", "scripts/forecast-runtime-build.ts"],
  ["VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID", "production-timed-v1", "site-worker/production-forecast-timed-v1.proposed.json", "scripts/forecast-runtime-build.ts"],
  ["VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64", "unresolved", "site-worker/production-forecast-timed-v1.proposed.json", "scripts/forecast-runtime-build.ts"],
];
const historicalOperatingEvidence = [
  ["A — Targets and protection", [
    "Seven final candidate names are not a certified minimum. Four original production D1 identities are retained; no staging database is substituted.",
    "Historical production and staging TOMLs listed below are unmanaged legacy/retirement profiles, not an alternate candidate deployment list. Five replacement profiles stay route-free and Cron-free; generated retained guard and observer production policies preserve their existing Crons. The observer staging suffix is preserved verbatim, not generated.",
    "Collection OFF does not mean cleanup OFF. Collector FORECAST_CLEANUP_ENABLED is independent of COLLECT_ENABLED, but cleanup requires a scheduled invocation at UTC minute57 and Guard admission. Its existing pass deletes at most10 eligible snapshots older than30 days, preserving active and unsent-referenced snapshots. Current Crons and cleanup are OFF. Emergency removal of collector Cron also stops cleanup; a flag alone never guarantees execution. Backlog/readiness admission must remain fail-closed while cleanup is stopped or blocked.",
    "M2 independent maintenance env/limits are documented from recovered primary v3 below, but actual maintenance activation/schedule and runtime budgets remain unresolved. Emergency removal of collector/dispatcher Crons stops scheduled automation, not HTTP entry points; removing guard/observer Crons damages protection. Never bypass shared guard admission.",
    "Preserve static asset-first handling, alias plus 38 retained URLs and new-hash coexistence. Stage-document retirement applies only to normal locale/query documents, never API/auth/WASM/chunk wildcard redirects.",
    "Configured CPU values are local configuration, not demonstrated sufficiency or account-plan compatibility.",
  ]],
  ["B — Authority, timing and storage", [
    "Routine production token proposal: Editor scoped only to specified existing Workers; no D1 migration, DNS, create or delete authority. Bootstrap cannot use nonexistent-resource scopes and requires separately approved provisioning authority.",
    "Editor deployment authority can affect bound D1 and secrets through deployed code even without D1 API permission. Site and Stats must never receive signing keys or Discord credentials.",
    "Wrangler target is 4.151.3; exact Static Assets/Custom Domain scoped-token compatibility remains UNVERIFIED. Never automatically broaden permissions. Official Workers authorization docs: https://developers.cloudflare.com/workers/authorization/workers/ . Custom Domains currently do not support per-Worker roles.",
    "Proposed GitHub production deploy Secret1: CLOUDFLARE_API_TOKEN; account ID is a nonsecret explicit confirmation. No production publisher workflow is activated. Bootstrap credentials must not become routine CI secrets; provision, narrow/revoke, then admit routine deployment.",
    "Usage Guard GET /health is public and performs D1 reads; no app-health Secret2 is needed for this target. Cloudflare management tokens are not application authentication. Never copy ADMIN_TOKEN to GitHub for monitoring.",
    "Independent monitor management token proposal: Account Analytics Read + D1 Read + Account Billing Read, separate from deployment. A dedicated notification webhook is optional; no duplicate secret is registered here. Store production Worker secrets only with their actual consumers.",
    "scripts/production-watchdog-http.ts provides opt-in bounded HTTP adapters without a CLI, workflow or schedule. Required inputs: expectedAccountId (32 lowercase hex), expectedDeploymentSha (40 lowercase hex), healthUrl (exact HTTPS /health, no userinfo/query), managementReadToken, notificationWebhookUrl (dedicated HTTPS Discord webhook). No values default from repository configuration. Missing configuration fails before network access.",
    "HTTP technical safety caps are not new quota policy: zero redirects/retries, 20s per complete response, 60s read phase, 52 management requests maximum (existing D1 catalog pagination up to 50 plus subscription and GraphQL), one health GET and one notification POST. Management response cap 4 MiB, health 64 KiB, notification 16 KiB. Tokens go only to exact Cloudflare API endpoints; public health gets no Authorization header. Notification failure is surfaced as a fixed error without secret-bearing URL or upstream error.",
    "Watchdog independently fetches account analytics/billing/D1 catalog and reuses shared preflight quota classification, then retains the stricter reported guard action. It does not persist guard state, stop writers, or replace recent-window canary/runtime validation. Preserve the existing monitor until measurement, stricter-action, and old active canary equivalence are resolved.",
  ]],
  ["C — Configuration provenance and pending integrations", [
    "Generated variable and secret tables below describe local required names, not installed remote values. unset/empty inherited values are inactive evidence, never validation substitutes.",
    "M2 source baseline shared/decisionAnalyticsV3.ts: /api/decision-events, decision_episode action/kind, v3; episode TTL 24h from immutable server-first admission; event-ID-only dedupe14d; ID-free UTC admission-day daily aggregates90d; body4096 bytes; state8192 bytes; producers2; daily cells per producer139; contributions24; batch statements27; RAM retry20 events/15min/3 attempts. No permanent cumulative aggregate. These are existing source contracts, not new tuning or measured billing.",
    "Recovered primary v3 requires five decision_analytics_ tables in the original anonymous Stats DB, no new DB. Its maintenance is independently defaultOFF, four expiry-index deletions of at most100 rows/table plus one timestamp in one five-statement batch, under statistics_write guard authority. Budget/maintenance tables are not a new dashboard or user store. Logical expiry does not guarantee physical erasure while the guard blocks writes. Backup/log/export/restore erasure remains separate.",
    "Use only recovered actual DECISION_ANALYTICS_* environment names listed below; no METADATA_JSON or guessed CLEANUP_* variables are configured. Schema version3 attestation, real immutable producer tuples, verified publication mapping, expected-supply units/window/derivation and runtime budget thresholds remain activation gates. Synthetic tuple/mapping values belong only to tests. Backend's completed dynamic resolver requires FORECAST_DB bound to the existing original forecast D1, not a new database.",
    "Stats production main is src/production-worker.ts; src/worker.ts default remains static compatibility only. Stats keeps SITE_ENV=production, FORECAST_RUNTIME_MODE=off, USAGE_GUARD_DB and no signing secret. Additional FORECAST_RATE_LIMITER namespace/rate are required unresolved inputs, deliberately not rendered with a fabricated or staging namespace. This is not a deployment-ready activation configuration.",
    "The catalog generates one typed installation view at cloudflare/src/generated/decision-production-installation.ts, exporting decisionMetadataInstallation: DecisionMetadataInstallation | undefined. Backend owns the production-worker.ts import and createProductionStatsWorker(decisionMetadataInstallation) callback-argument wiring. Current generated value is undefined and fail-closed; wire completion is required before final integration review. Approved actual acquisition projection and shared mapping policy are CODEGAP, not invented scalar values. The unsigned public JSON remains separate solely as a derived browser projection and cannot install backend trust or mapping.",
    "Original v3 allows valid delayed lower ordinals, gaps and canonical retries; conflicting reuse is rejected. The catalog does not change these backend semantics.",
    "FORECAST_PUBLICATION_SIGNING_KEY is consumed only by forecast-interactions/src/worker.ts when approved publication is enabled. No key is generated or installed. Existing rebuild.wrangler.toml is a staging-backed profile and is not selected as production.",
    "Production Router binds only PRODUCTION_FORECAST_DB and USAGE_GUARD_DB. FORECAST_ENVIRONMENT=production makes GET /health return404 without D1 access. No Bot secret is required by the revised Router. Production mutation/publication flags stay disabled; publishing requires PKCS8 signing material and exact publisher/consumer key-ID/public-key agreement.",
    "public/decision-production-catalog.json is the sole generated unsigned public projection, served at /decision-production-catalog.json with DecisionProductionCatalog shape from src/analytics/decisionProduction.ts. Missing real producer, allowlist or approved sitekey keeps enabled=false. Disabled required strings are empty, not valid stand-in identities. This view always has publications=[] and never private keys. Source/bootstrap installation before App mount and runtime mapping remain Front-owned.",
    "Only Front's verified result boundary may supply dynamic expected-supply mapping: ({actual:{contentHash,runtimeSnapshotHash,asOf},snapshot,signedCandidate}) => Bands|undefined. The unsigned catalog cannot authorize publication hashes or supply bands. Synthetic fixtures may inject complete valid local tuples/mapping; they are never copied into production configuration.",
  ]],
  ["D — Evidence and future remote order", [
    "This is a new canonical operating document because no general operating document existed in this worktree. Catalog and generated files are local implementation, not deployment evidence. No remote inspection, installation, migration, registration, publication or deployment was performed.",
    "Future authorized order: settle integration contracts and trust; validate local generated state and exact candidate artifact; inspect authorized account/resource/route/Workers Builds metadata; resolve bootstrap and fixed-Wrangler permission compatibility; provision only approved resources; narrow credentials; install only consumer-specific secrets; deploy inactive backends before Site; verify bindings/guard/canary. First boot requires a real Guard evaluation, controlled candidate creation, human review, publication and consumer validation before separate Cron/route transfer. No unreviewed bootstrap cutoff or signing trust is fabricated.",
    "Do not execute this order under the current local-only authorization. Route/DNS changes, migrations and publication require their own explicit authority.",
    "The required current-engine evidence gate below is unresolved: shared/certifiedEvidenceCoverage.ts currently registers only the 1912bc83… and b233ab52… engine hashes, not the current c817a714… hash. Admission remains awaiting_evidence_panel and publication_evidence_uncovered; do not promise a successful actual publication. Original panel and sealed receipt must bind the full current engine hash, WASM hash and observed-median-v2. The bounded original-provenance search did not find that evidence, not proof it exists nowhere. Synthetic fixture coverage is test data only, never activation evidence. Actual positive browser verification is blocked; independent local tests may continue and old guards remain retained.",
    ".github/workflows/pages.yml remains manual isolated verification with no publication. No duplicate local production trigger was found. Remote Workers Builds integration is unknown, not absent; disable duplicates only after authorized identification.",
    "Deploy scripts require approved full SHA, clean tree, explicit worker/hostname/account confirmations and isolated artifact validation. Authorized focused local verification on Node26.13.0 passed: generated-artifact consistency, eight deployment-wrapper tests, three public-catalog tests and23 synthetic watchdog tests. A timestamp-format comparison defect was fixed before the watchdog pass. These checks do not certify deployed protection, actual D1 execution or positive real publication. Lead owns verification slots (maximum two).",
    "DevOps primary execution evidence: C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954411_1816d3f22886494480f8c9d772ead6c1/owned-verification-9KwLxc (generator/deploy pass; initial npm CLI path failure), owned-verification-gbHJg0 under the same absolute parent (catalog3 pass/watchdog22 pass1 fail), and owned-verification-5MEjB8 under that parent (catalog3/watchdog23 pass after billing-period timestamp normalization). Each contains full command outputs and before/after source=execution identities for70 inputs. Missing CLI was resolved to installed runtime/npm/bin/npm-cli.js without install or network.",
    "Forecast owner evidence: C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954239_21814e14ba9e4d40a2af7a604fde09c2/production-slot2-by987iju . Read primary logs show26 selected passing cases: production-v2=21, production-publication=1, default-publication-gate=1 (54 unselected skipped), retention-snapshots=1, retention-switch=2 (35 unselected skipped). The owner reports four scoped type checks passing; this is not an account CPU/runtime sufficiency measurement. Earlier publication/type failures remain in those logs; successful synthetic publication uses injected TEST_PUBLICATION_COVERAGE only and does not alter the actual c817 default-registry block.",
    "Build-owner primary output C:/Users/PC/.mixdog/data/shell-output/delivered_mvw0dp1s_2f3c872f.stdout records9 passing fake-builder/pure-helper/synthetic HTML and receipt tests, source/execution hash equality and process exit. This is not an actual online production build or publication. Lead reports M2 contract49 and security17 passing after the privacy fix. The earlier main Cloudflare type failure is historical; TestEngineer subsequently reports its focused rerun passing as attributed below. No whole-system type pass is claimed.",
    "Independent TestEngineer evidence: C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/native-connections-fixed.log records8/8 native connection tests passing; C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/browser-connections-output-fixed.log records4/4 actual browser/Worker tests passing with transaction-produced synthetic A/B and compiled synthetic trust; C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/cloudflare-types-fixed.log records the focused cloudflare/tsconfig.json command that TestEngineer reports passing. Owner reports239 source hashes stable and PID0. These are independent local integration observations, not sealed inventory, release approval or actual production admission.",
    "TestEngineer reports earlier native2-pass6-fail and browser configuration rejection evidence preserved; corrections were limited to test boundaries/private output, not product security or weakened assertions. Product evidence coverage is unchanged: actual current-engine c817 admission/publication remains blocked despite synthetic positive tests.",
    "Prior Front history: scoped type command (e2e/operational-tsconfig.json) and analytics-policy browser lane passed according to primary C:/Users/PC/.mixdog/data/scratch/ana-30ekts5c/analytics-types.result.json and C:/Users/PC/.mixdog/data/scratch/ana-30ekts5c/analytics-e2e.result.json (exit0, remaining job processes0). C:/Users/PC/.mixdog/data/scratch/ana-30ekts5c/analytics-policy.json records complete:true for33/33 cases, each attempts1, with no skipped/retried cases. Front reports300 inputs stable. That earlier lane used solver/delivery fixture substitutes; actual verifiers were exercised in a separate lane, not inferred from those33 cases.",
    "Current Front evidence: C:/Users/PC/.mixdog/data/scratch/ana-g16m2s1d/analytics-policy.json records34/34 passing cases once each, including A034. C:/Users/PC/.mixdog/data/scratch/ana-g16m2s1d/analytics-e2e.result.json and C:/Users/PC/.mixdog/data/scratch/ana-g16m2s1d/analytics-types-fixed.result.json record exit0 and remaining job processes0. Initial optional-init type errors are preserved in C:/Users/PC/.mixdog/data/scratch/ana-g16m2s1d/analytics-types.log before the focused type pass. Front reports300 stable inputs, digest c20fbfe6a3071ee5f82c8554e760d06ff5fe0b2d879a5bce8a527da11f1c3802.",
    "A034 exercises real createProductionDecision through M2 transformation and createDecisionTransport with network failure, while shared-App Current and conditional WAIT remain usable unchanged. It covers no ID before security readiness and fresh tokens/credentials omitted/no auth cookie/no-referrer delivery. Solver output is an explicitly controlled fixture; actual Worker and signed-publication verification evidence is reused from the separate integration lane. This closes the scoped production-port delivery-failure evidence gap, not actual production admission or all M2 completion.",
    "Backend dynamic metadata resolver is now implemented and locally tested, but typed catalog-to-production entrypoint wiring remains Backend-owned and required. A resolver seam is not an approved expected-supply definition: actual acquisition projection and mapping policy remain CODEGAP with units/window/derivation unresolved. No arbitrary values or unsigned mapping are introduced to satisfy those gates. Actual c817 sealed evidence remains blocked. Integrated Reviewer review follows stable final sources; changed source pins are not a finalized packaging receipt.",
    "Backend primary evidence: C:/Users/PC/.mixdog/data/scratch/m2-contracts-m9_gxgau/command.log records49 original-contract passes; C:/Users/PC/.mixdog/data/scratch/m2-resolver-y_81s9ao/command.log records5 local-D1 resolver passes; C:/Users/PC/.mixdog/data/scratch/m2-compatibility-g71y4vu6/command.log records42 legacy-compatibility passes. Backend reports focused final Cloudflare type pass at C:/Users/PC/.mixdog/data/scratch/m2-types-x3cku8l0/command.log,251 stable inputs/PID0. Earlier8 obsolete returnedAction expectation failures remain historical at C:/Users/PC/.mixdog/data/scratch/m2-compatibility-gq3dar_y/command.log. These predate final generated-installation wiring and do not certify the future integrated entrypoint or package receipt.",
    "Latest independent native evidence supersedes the earlier8-pass run, not the separately reused4 browser passes: C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/native-connections-retention.log records9/9 passing tests. The added native-D1 case demonstrates collectionOFF maintenance deleting exactly100 of101 expired rows from each of four tables in one five-statement batch, preserving live rows/legacy cumulatives and updating maintenance health without false admission readiness; genuinely evaluated hard-stop Guard state blocks physical deletion. Owner reports242 stable inputs, source digest99218418993521d7afbb66d4830a9d3491b9f325edec14a3d359033c7f868068 and PID0. This is bounded physical-cleanup evidence, not an instantaneous real TTL-erasure claim. Earlier8-pass/initial6-failure history is retained; browser4 was not rerun.",
  ]],
  ["Donor operating evidence — preserved, not current remote proof", [
    "Sole canonical path remains docs/production-operations.md: it had already been generated before donor paths were supplied. No second runbook is created. Donor files remain read-only.",
    "Read-only donor D:/vibe coding/Nikke-Collection-Item-Calculator/docs/forecast-automation-runbook.ko.md preserves separation: Collector produces D1 candidates; Dispatcher owns durable review/result outbox delivery, not artifact publication; Router validates Discord signature/guild/channel/approver and is the only signer/publisher. Historical GitHub pipelines and migration procedures are not automatically active in this worktree.",
    "That donor records canary version 11, policyId forecast-canary-v2-monitor-contract-v1 and fixed_8_hours. Treat this as donor evidence requiring current consumer/active workflow reconciliation, not certification. Preserve quota preflight, Usage Guard fail-closed, environment-specific approval and writer drain. Configured collector cap 300 ms is separate from the historical 100 ms performance target.",
    "Read-only donor D:/vibe coding/Nikke-Collection-Item-Calculator/docs/hosting-cutover-p1-runbook.md records Worker hosting migration and distinct staging-redeploy suppression versus independent quota protection. Suppressed redeployment is not proof persisted guard action changed or writers stopped. Historical Pages/Workers actions and variables are not current local workflow facts. No automatic rollback is assumed.",
    "Read-only donor D:/vibe coding/Nikke-Collection-Item-Calculator/docs/d1-time-travel-recovery-runbook.md requires exact DB/UTC/bookmark identity, blocking and draining all current/legacy writers before restoration, and separately approved recovery. Query cancellation does not cancel external retries or Discord delivery. D1 bindings do not enforce application read-only intent.",
    "Read-only donor D:/vibe coding/Nikke-Collection-Item-Calculator/README.md describes historical anonymous statistics/privacy behavior. Its logging and runtime statements are not reused as deployed or M2 privacy evidence; current owner contracts supersede them.",
  ]],
];
export function productionTarget(key) {
  const entry = workers.find(worker => worker.key === key);
  if (!entry) throw new Error("Unknown candidate production target");
  return { worker: entry.config.name, config: entry.path };
}
export const workerReadiness = {
  operator: "로컬 비활성 후보; outcome RawReader 퇴역 완료; 실제 Access·예산 미설정; DB 없음",
  site: "후보: 경로 전환·온라인 신뢰 미해결", stats: "후보: 운영 진입점 연결됨; limiter·정책 모듈 미해결",
  collector: "후보: 수집·정리·Cron 꺼짐", dispatcher: "후보: 전달·게시·Cron 꺼짐",
  interactions: "후보: 운영 DB만 연결; 변경·게시 꺼짐; 실제 신뢰 미해결",
  guard: "기존 보호 유지; 계정 변수 교정 필요; 원격 상태 미확인",
  observer: "Diagnostics만 Stats 접근; 기존 Guard/Cron/cap 유지; 알림 미설정; staging 미전환",
};
export const outcomeContractRows = [
  ["HTTP capabilities", "STATS_INGEST → Ingest; STATS_PUBLIC → PublicStats",
    "POST /api/events (퇴역 /api/decision-outcomes 404 feature_unavailable); GET /api/stats·/api/health; OPTIONS; query 거부",
    "cloudflare/src/production-worker.ts → stats-capabilities.ts; site-worker/src/worker.ts:fetch",
    "로컬 바인딩 코드 연결; 기존 STATS-only profile 호환은 유지; 새 profile의 v3 route는 410"],
  ["v4 confirmed_outcome (퇴역)", "기본 Worker /api/events?profile=b-outcome-v1 및 named Ingest POST /api/decision-outcomes → 404 feature_unavailable (retryable:false)",
    "봉인 클라이언트 fallback 응답 계약만 유지; 백엔드 outcome-* 저장·요약·RawReader 제거 완료",
    "shared/decisionOutcomeV4.ts; cloudflare/src/worker.ts; cloudflare/src/stats-capabilities.ts",
    "백엔드 수집·D1 표 퇴역 완료; 봉인 클라이언트 일반 kit_result fallback 호환 유지"],
  ["제안 migration 순서", "0002_stats_public_read_models.proposed.sql",
    "기존 Stats D1의 public read models; 0003/0005 outcome 제안 SQL은 퇴역·제거 완료",
    "cloudflare/decision-analytics/0002_stats_public_read_models.proposed.sql",
    "별도 승인 대상 제안만 문서화; 이 로컬 generation/test에서 migration 실행 금지"],
  ["public supply reference", "published-slot-releases-v1",
    "publicationContentHash + gameDay + slotStart/slotEnd; published slot releases, not personal future holdings",
    "shared/decisionSupplyReference.ts:parsePublicSupplyReference",
    "공개 reference 계약과 private confirmed raw를 구분; raw 정확한 시각/해시 공개 금지"],
  ["bounded diagnostics", "STATS_DIAGNOSTICS.readObservations({cutoff})",
    "fixed 3 aggregate queries, LIMIT 501; Observer >500 rejection",
    "cloudflare/src/stats-diagnostic-capability.ts:readDiagnosticObservations → stats-observer/src/diagnostics.ts → observer.ts:readObservations",
    "observer.test.ts capability failure non-downgrade + 기존 overflow/cursor/Guard 테스트; 새 소스 실행 미검증"],
];
export const operationSections = [
  ["A — 운영 대상·DB·바인딩·경로·Cron", [
    "단일 편집 원본은 scripts/production-operating-catalog.mjs이다. 승인된 설계 후보는 기존 7개와 운영자 gateway를 합친 8 Worker / 기존 D1 4개이며 절대 최소 구성 인증이 아니다. 실제 production-worker.ts의 Ingest/PublicStats/Diagnostics export에 로컬 서비스 바인딩을 연결한다. 원래 운영 D1 4개의 이름·ID를 그대로 유지한다. staging 자원을 운영에 재사용하지 않는다. 원격 생성·설치·배포의 증거가 아니다.",
    "아래 A 표는 실제 생성 설정에서 계산한다. Site/Stats/Collector/Dispatcher/Interactions와 새 운영자 gateway의 경로와 Cron은 비어 있으며 아직 활성화하지 않는다. 기존 Usage Guard/Observer 보호 Cron은 유지한다. 과거 설정은 퇴역 검토·비관리 대상으로만 남기며 두 번째 운영 원본으로 쓰지 않는다.",
    "정적 자산 우선 처리와 alias/기존38 URL/새 해시 공존을 보존한다. stage 문서 퇴역은 정상 locale/query 문서에만 적용하며 API/auth/WASM/chunk 와일드카드 리다이렉트를 만들지 않는다.",
    "COLLECT_ENABLED와 FORECAST_CLEANUP_ENABLED는 독립이지만 정리 실행에는 UTC :57 예약 호출과 Guard 허용이 모두 필요하다. 한 번에30일 초과의 정리 가능 snapshot 최대10개를 지우고 active/미전송 참조를 보존한다. 긴급 Cron 제거는 정리도 중단한다. 플래그만으로 실행·삭제를 보장하지 않으며 backlog/readiness 차단을 우회하지 않는다.",
    "M2 수집 OFF와 maintenance OFF는 별개다. maintenance는 기존 cap100/테이블,4개 테이블 삭제+시각 갱신의5문장 배치이며 statistics_write Guard를 따른다. 논리 TTL과 물리 삭제 시각은 다르다. Guard가 막으면 삭제가 지연되며 backup/log/export/restore의 삭제는 별도다. CPU 설정값은 충분성·실제 사용량·계정 요금제 검증이 아니다.",
    "새 영구 raw는 확인 완료된 outcome만 보존한다. 무응답·WAIT 장기 추적은 수집하지 않는다. Stats가 raw와 summary를 같은 기존 Stats D1에 소유하며 기존 raw 24시간/90일 정리가 새 영구 fact를 삭제하면 안 된다. 제한된 운영 receipt/control은 영구 fact와 별도 lifecycle이다. 기존 누적 통계는 유지하고 calendar 30일 eligibility 및 공개 archive가 참조하는 데이터의 영구 보존을 구분한다. 승인된 큐 포화 정책은 전송 전에 새 신고 수락 여부를 확정하고, 수락하지 못하면 기존 통계 경로만 보존하는 것이다. 이미 전송했거나 응답이 불명확한 신고는 기존 통계로 fallback하지 않으며 RAM 한도·재시도 상한을 늘리지 않는다.",
    "전환 gate: Site/Observer capability caller 전환과 검증 후에만 기존 Stats default를 축소한다. 별도 승인된 새 raw 활성화 전 기존 M2 v3 preconfirm을 차단한다. 로컬 실제 설정의 raw는 계속 OFF다. capability 검증 전 기존 default를 끄지 않으며 rollback도 preconfirm/raw를 먼저 되살리면 안 된다. Forecast/Discord/Guard에는 새 raw 바인딩을 추가하지 않는다.",
    "공개 view는 coarse source/slot만 허용하고 정확한 시각·해시를 노출하지 않는다. 로컬 후보 Site는 Ingest/PublicStats만, Observer는 Diagnostics와 자체 Observer/Guard DB만 받는다(outcome RawReader는 퇴역 완료). 이전 STATS-only Site profile의 코드 호환 경로는 남기되 새 후보 설정에는 STATS를 넣지 않는다. Observer의 직접 Stats DB fallback은 없다. staging suffix는 원문 보존·비관리이며 아직 Diagnostics 바인딩으로 전환하지 않았으므로 이 새 Observer source와 함께 사용할 운영 준비 상태가 아니다.",
  ]],
  ["B — 토큰 권한·범위·사용 시점·보관", [
    "운영자 Access는 사람의 접근 정책과 런타임 검증을 모두 요구한다. stats-admin/src/worker.ts:createOperatorGateway는 OPERATOR_ENABLED 및 Access/origin/응답 바이트/동시 실행 입력이 충족되지 않으면 차단한다. 실제 team/aud/허용 identity/origin/namespace/threshold/key는 미설정이며 통과용 placeholder를 넣지 않는다. 로컬 코드 존재는 원격 Access 정책 설치·보호·Worker 생성의 증거가 아니다.",
    "아래 표의 상시4개 CF 토큰 역할과 조건부 운영 역할을 분리한다. 실제 토큰을 생성·등록·사용한 기록이 아니며 권한 확대 승인이 아니다. 없는 Worker의 생성에는 per-Worker 범위를 미리 적용할 수 없다.",
    "일상 배포는 지정된 기존 Worker의 Editor만 사용하며 D1 migration/DNS/생성/삭제 권한을 포함하지 않는다. 단, 배포 권한은 코드와 바인딩을 통해 DB·secret에 영향을 줄 수 있다. Site/Stats에는 signing key나 Discord 자격 증명을 넣지 않는다.",
    "Wrangler4.151.3의 Static Assets/Custom Domain 및 per-Worker Editor 조합은 미검증이다. https://developers.cloudflare.com/workers/authorization/workers/ 의 문서와 실제 계정 상태를 구분한다. 실패를 이유로 자동 확대하지 않는다.",
    "권한 범위와 승인 작업 대상을 구분한다. Account D1 Edit/Turnstile Edit 및 Workers 제품 Admin은 운영 allowlist보다 넓다. DB/widget/hostname allowlist는 운영 절차의 제한일 뿐 자격 증명의 자원 격리가 아니다. D1 Read에는 query가, Billing Read에는 invoice/billing profile 읽기가 포함될 수 있다. 같은 Zone의 route 권한으로 운영/staging hostname을 격리할 수 없다.",
    "공개 Guard GET /health는 D1 읽기를 수행하지만 ADMIN_TOKEN을 요구하지 않는다. 앱 health 인증 Secret은 필요 없다. 향후 GitHub 모니터 Secret 2개(관리 읽기·알림 webhook)는 조건부 미래 제안이며 현재 연결된 Secret이 아니다. 관리 토큰을 앱 인증으로 쓰거나 ADMIN_TOKEN을 복사하지 않는다.",
    "새 watchdog는 배포된 보호가 아니다. 라이브러리 API만 구현되어 있고 이를 호출하는 CLI/workflow 및 GH env→함수 인수 연결은 CODEGAP이다. 제안 변수 이름은 자동 소비되지 않으며 향후 하나의 별도 승인 활성화 단위로 caller를 구현해야 한다. 현재 전체 운영 준비 완료나 기존 보호 대체를 주장하지 않는다. 독립 측정·더 엄격한 조치·기존 canary 동등성 확인 전 기존 보호를 유지한다.",
    "라이브러리 HTTP 제한은 redirect/retry0, 전체 응답20초, 읽기 단계60초, 관리 요청52회 이하, health1회, 알림1회다. 응답 상한은 관리4MiB/health64KiB/알림16KiB이며 새 quota 정책이나 실행 승인이 아니다.",
    "향후 별도 승인으로 GitHub schedule caller를 구현하더라도 예약 실행은 best-effort다. 실행이 지연·누락되거나 비활성화될 수 있으므로 정시 실행 또는 지출의 hard cap으로 취급하지 않는다. 현재는 해당 caller 자체가 CODEGAP이다. Worker의 로컬 rate limit과 개별 요청/CPU 제한도 계정 전체의 합산 비용 상한이 아니다. 기존 독립 측정·Guard·canary를 유지하며 이 제한만으로 비용 보호 대체를 주장하지 않는다.",
  ]],
  ["C — 실제 입력값·유형·보유자·상태·출처·소비 함수", [
    "통합 표는 같은 카탈로그의 실제 Worker vars/secrets, 배포·monitor 입력, build 필드에서 생성한다. 값이 없는 칸은 미해결이며 unset/빈 값은 유효한 대체 승인·키가 아니다. 원격에 설치된 값의 증거로 해석하지 않는다.",
    "Stats main은 src/production-worker.ts이며 생성된 decisionMetadataInstallation을 실제 factory 인수로 전달한다. 현재 undefined이므로 안전 차단된다. FORECAST_DB는 기존 운영 Forecast DB이고 FORECAST_RATE_LIMITER의 승인된 namespace/rate는 미해결이다. staging namespace를 복사하지 않는다. 기존 src/worker.ts의 기본 export는 정적 호환 lane이다.",
    "실제 acquire와 expected-supply mapping 정책 모듈은 CODEGAP이다. 단순 키·숫자 입력 부족과 구별한다. Front 계산 시각 asOf와 서버 publication projection의 동등성은 입증되지 않았다. 허용 client view 전체의 bands 불변성 또는 승인된 공통 projection/계약 변경이 필요하다. 임의 units/window/평균화 값을 만들지 않는다.",
    "공개 decision-production-catalog.json은 같은 원본의 생성 projection 하나뿐이다. publications=[]이며 개인키·게시 hash allowlist를 신뢰원으로 넣지 않는다. 실제 producer/sitekey/mapping 승인이 없으면 disabled다. 인증된 결과 경계만 ({actual,snapshot,signedCandidate}) => Bands|undefined를 공급한다.",
    "원래 v3의 지연 lower ordinal/gap/정규 retry 허용과 충돌 거부를 보존한다. server admission부터24h parent, ID-only dedupe14d, UTC admission-day ID-free daily90d이며 영구 누적 aggregate가 아니다. max body4096/state8192/producer2/cell139/contribution24/batch27/RAM retry20·15분·3회는 원래 계약값이지 새 예산 승인이 아니다.",
    "Router는 운영 Forecast/Guard DB만 사용한다. 운영 /health는 D1 없이404다. Bot secret은 필요 없으며 승인된 게시 활성화 때만 PKCS8 signing key와 consumer key-ID/public-key 일치를 요구한다. Observer Bot secret은 알림 기능의 조건부 런타임 요구이며 Wrangler required 선언이 없다고 알림 자격 증명이 불필요한 것은 아니다.",
    "키 교체는 consumer trust를 먼저 설치·검증한 뒤 publisher signing key/key ID를 바꾸는 순서로 별도 승인한다. 알 수 없는 key ID나 검증 실패는 거부하며 bundled 결과로 조용히 fallback하지 않는다. FORECAST_PUBLICATION_CONSUMER_KEY_ID/PUBLIC_KEY_BASE64 mirror 검사는 publisher 측에 주어진 값과 signing key의 로컬 일치만 증명한다. 실제 원격 consumer에 해당 trust가 설치됐다는 증거가 아니므로 승인된 원격 확인과 consumer 계약 검증을 별도로 수행해야 한다. 전환 중 실패를 승인값·키·fallback으로 우회하지 않는다.",
  ]],
  ["D — 구현·검증 근거와 별도 승인 후 원격 순서", [
    "현재 작업은 로컬 구현이다. 배포·키 등록·게시·migration·삭제·원격 검사를 실행하지 않았다. 원본 운영 문서가 이 worktree에 없어 이 문서 하나를 생성했으며 donor 문서는 읽기 전용 근거다.",
    "별도 승인 후 전체 인계 순서: 계약·정책·신뢰 및 후보 artifact 검증 → 정확한 계정/자원/경로/Workers Builds 확인 → bootstrap 권한과 고정 Wrangler 호환성 해결 → 승인된 자원만 준비 → 권한 축소 → 소비자별 secret 및 consumer trust 우선 설치·검증 → 비활성 backend/Site 배포 → 실제 Guard 평가 → 통제된 후보 생성과 실제 candidate validation/admission → 해당 후보의 hash·환경·승인 대상에 결합된 사람 승인과 서명·게시 → consumer 계약 검증 → Discord interaction endpoint와 route/Cron을 단일 소유자에게 이전 → 정상 refresh와 예정된 전달/동작 확인 → 그 확인 이후에만 기존 경로 퇴역이다. endpoint/route/Cron 인계의 중복 실행·중복 writer를 방치하지 않으며 기존 보호는 계속 유지한다. 각 원격 단계는 별도 승인이 필요하고 이 문서는 실행 승인이 아니다.",
    "실제 c817 엔진의 sealed panel/receipt가 레지스트리에서 확인되지 않아 awaiting_evidence_panel/publication_evidence_uncovered다. bounded 원본 검색의 미발견은 어디에도 없다는 주장이 아니다. 실제 전체 codeHash/WASM88553…/observed-median-v2에 결합된 원본 증거가 필요하다. synthetic coverage는 테스트 데이터일 뿐 실제 양성 게시·운영 브라우저 승인에 사용할 수 없다.",
    ".github/workflows/pages.yml의 수동 격리 검증은 유지한다. 원격 Workers Builds 연동·중복 trigger는 미확인이다. 로컬에서 중복을 찾지 못했다고 원격에서도 없다고 주장하지 않는다.",
    "이전 범위별 통과 기록: 배포 wrapper8, 공개 catalog3, synthetic watchdog23. R1은 기존8이 놓친 production/bundled artifact 검증 선택 결함이었다. 수정된 후보 production 분기는 assertProductionSiteCandidateProfile의 승인 계약을 buildSiteProduction(check=true,target=production)에 전달하며 뒤에서 bundled-default 검증을 호출하지 않는다. 기존 bundled/staging lane은 유지한다.",
    "R1 수정 후 영향받는 wrapper8+profile 계약1+새 composed 회귀1+기존 artifact1=11개가 건너뜀 없이 통과했다. 원시 전체 출력·90개 입력의 전후 source=execution 해시는 C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954411_1816d3f22886494480f8c9d772ead6c1/owned-verification-Op0vE8 에 보존한다. 새 회귀는 실제 assertForecastBuild/receipt/profile/entry SHA 경계를 임시 synthetic 파일과 공개 fixture 계약으로 검증한다. 실제 루트 계약을 승인값으로 조작하지 않았다. 전체 buildSiteProduction packaging/retained 자산 corpus를 통과하는 실제 온라인 artifact 생성·배포는 실행하지 않아 검증되지 않았다. 다른 범위의 유효 결과를 전체 M2 준비 완료로 확대하지 않는다.",
    "최신 확장 operations 타입 검증: 기존 npm run typecheck:operations가 scripts/deploy-site.ts와 scripts/deploy-stats.ts를 모두 포함하는 Lead 수정 tsconfig.operations.json으로 통과했다. scripts/production-operating-catalog.d.mts의 정확한 반환형 선언도 포함되며 any cast·컴파일러 완화 없이 검증했다. 전체 로그와436개 입력의 전후 source=execution 동일성은 C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954411_1816d3f22886494480f8c9d772ead6c1/owned-verification-GZLuVj 에 보존했고 PID0을 확인했다. 처음 노출된 TS7016 실패는 C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954411_1816d3f22886494480f8c9d772ead6c1/owned-verification-Eoo5ZV 에 별도 보존한다. 이전435개 입력 통과 C:/Users/PC/.mixdog/data/scratch/sess_daemon_1793426954411_1816d3f22886494480f8c9d772ead6c1/owned-verification-tUIY6w 는 당시 두 배포 진입점을 포함하지 않았으므로 진입점 타입 검증 근거로 재해석하지 않는다. 이번 기록은 출처 설명만 갱신하며 선언·런타임 함수·타입 가정은 바꾸지 않아 해당 통과 결과를 재사용한다.",
    "최신 독립 native D1은9/9이며 초기8 통과·그 이전6 실패 기록을 보존한다. 정확히4개 테이블 각각101개 중100개 삭제·live/legacy 보존·5문장·실제 평가 hard-stop에 따른 삭제 거부를 검증했다. browser4는 별도 이전 통과를 재사용했고 재실행하지 않았다. Front34/34와 type 통과는 solver 통제 fixture 및 별도 실제 verifier lane의 범위를 명시한다. A034 실제 생산 transport 실패에서도 공유 App Current/조건부 WAIT 사용성을 보존했다.",
    "Backend49 계약/5 resolver/42 호환 및 최종 focused Cloudflare type 통과는 소유자 원시 로그 범위의 근거다. 최종 type252 입력에는 cleanup helper와 typed 연결이 포함된다. 정책 모듈·실제 sealed 증거·키/예산 및 최종 packaging receipt는 별도 미해결이다. 안정된 최종 소스에 대한 통합 Reviewer 판단을 기다린다.",
    "원시 근거: C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/native-connections-retention.log ; C:/Users/PC/.mixdog/data/scratch/pcx-n391s1gg/browser-connections-output-fixed.log ; C:/Users/PC/.mixdog/data/scratch/ana-g16m2s1d/analytics-policy.json ; C:/Users/PC/.mixdog/data/scratch/m2-types-58uhojqw/command.log ; C:/Users/PC/.mixdog/data/scratch/m2-contracts-m9_gxgau/command.log ; C:/Users/PC/.mixdog/data/scratch/m2-resolver-y_81s9ao/command.log ; C:/Users/PC/.mixdog/data/scratch/m2-compatibility-g71y4vu6/command.log .",
    "donor 근거(수정하지 않음): D:/vibe coding/Nikke-Collection-Item-Calculator/docs/forecast-automation-runbook.ko.md ; D:/vibe coding/Nikke-Collection-Item-Calculator/docs/hosting-cutover-p1-runbook.md ; D:/vibe coding/Nikke-Collection-Item-Calculator/docs/d1-time-travel-recovery-runbook.md ; D:/vibe coding/Nikke-Collection-Item-Calculator/README.md . 과거 CI/호스팅/복구 기록은 현재 원격 상태가 아니다. 모든 writer 차단·drain, 환경별 승인, 기존 Guard/canary 유지 원칙은 보존한다.",
  ]],
];
