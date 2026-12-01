type FetchBinding = { fetch(request: Request): Promise<Response> };
type PriorEnv = { ASSETS: FetchBinding; PREVIEW_PUBLICATION: FetchBinding };
type StatsEnv = PriorEnv & { STATS_STAGING?: FetchBinding };
type Gateway<Env> = { fetch(request: Request, env: Env): Promise<Response> };
export function previewStatsGateway(prior: Gateway<PriorEnv>): Gateway<StatsEnv>;
