import { errorCode } from "../../shared/errorCodes";
import { publicationWire } from "../../shared/forecast-publication/consumer-wire";
import { ARTIFACT_DOMAIN, type PublicationEnvelope } from "../../shared/forecastPublication";
import { type PublicationBytes, type PublicationEnvironment, publicationBytesHash } from "../../shared/forecastPublicationBytes";
import {
  evaluateUsageGuardStatus,
  readUsageGuardState,
  UsageGuardError,
  usageGuardLeaseDeadlineMs,
  type UsageGuardState,
} from "../../shared/usageGuard";

// Consumer capabilities deliberately exclude run/batch/exec and SQL parameters.
// These bindings are not database-level read-only grants.
type Reader = { prepare(sql: string): { first<T>(): Promise<T | null> } };
type Database = { withSession(constraint: "first-primary"): Reader };
export type ForecastEnv = {
  SITE_ENV?: string;
  FORECAST_RUNTIME_MODE?: string;
  FORECAST_DB?: Database;
  USAGE_GUARD_DB?: Database;
  FORECAST_RATE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
};

// One singleton read joins the immutable approval and sealed candidate consistently.
// No request field (including query parameters) can become SQL.
const ACTIVE_SQL = `SELECT p.environment,p.sequence,p.signed_pointer_json,
  a.candidate_id,a.payload_hash,a.key_id,a.artifact_signature,
  c.payload_json,v.payload_hash AS sealed_hash
  FROM forecast_runtime_active p
  LEFT JOIN forecast_runtime_approvals a
    ON a.candidate_id=p.candidate_id AND a.environment=p.environment
  LEFT JOIN forecast_candidates c ON c.candidate_id=a.candidate_id
  LEFT JOIN forecast_runtime_versions v ON v.candidate_id=a.candidate_id
  WHERE p.singleton=1 LIMIT 1`;
type Active = {
  environment: string;
  sequence: number;
  signed_pointer_json: string | null;
  candidate_id: string | null;
  payload_hash: string | null;
  key_id: string | null;
  artifact_signature: string | null;
  payload_json: string | null;
  sealed_hash: string | null;
};
type Entry = { expiresAt: number } & (
  | { wire: PublicationBytes; guard: UsageGuardState }
  | { wire: null; guard: null }
);
const CACHE_MS = 60_000;
const STALE_TELEMETRY_RECHECK_MS = 5_000;

function forecastOperation(environment: PublicationEnvironment) {
  return environment === "staging" ? "staging_automation" : "production_forecast_automation";
}

function failedLoad(error: unknown, expiresAt: number): Entry {
  console.warn(JSON.stringify({ event: "forecast_load_failed", code: errorCode(error) }));
  return { expiresAt, wire: null, guard: null };
}

/** The rate limiter is fail-closed: a rejected limit() call is recorded under a fixed
 * category and reported as "unavailable", which the caller serves as 503. */
async function checkRateLimit(
  limiter: NonNullable<ForecastEnv["FORECAST_RATE_LIMITER"]>,
  ip: string,
): Promise<"allowed" | "limited" | "unavailable"> {
  try {
    return (await limiter.limit({ key: ip })).success ? "allowed" : "limited";
  } catch (error) {
    // Registered code or fixed category only: a binding error message is arbitrary
    // provider text and must never reach the log.
    console.warn(
      JSON.stringify({ event: "forecast_rate_limiter_unavailable", code: errorCode(error) }),
    );
    return "unavailable";
  }
}

/** One primary read of the guard and the active pointer, validated against the sealed
 * artifact. Every failure is a registered code; the caller serves them all as 503. */
async function load(
  db: Database, guardDb: Database, environment: PublicationEnvironment,
  now: () => number, expiresAt: number,
): Promise<Entry> {
  const guard = await readUsageGuardState(guardDb.withSession("first-primary"));
  const checkedAt = now();
  if (checkedAt >= expiresAt) throw new Error("forecast_expired");
  const guardDeadline = usageGuardLeaseDeadlineMs(guard, forecastOperation(environment), checkedAt);
  if (guardDeadline === 0) {
    // Only a validated, telemetry-only denial merits a shorter negative cache.
    // Explicit stops, invalid periods and read failures retain the full window.
    const status = evaluateUsageGuardStatus(guard, checkedAt);
    const retryAt = status.telemetryOnlyDegraded
      ? Math.min(expiresAt, checkedAt + STALE_TELEMETRY_RECHECK_MS)
      : expiresAt;
    return failedLoad(new UsageGuardError(status.effectiveAction), retryAt);
  }
  const row = await db.withSession("first-primary").prepare(ACTIVE_SQL).first<Active>();
  if (!row || row.environment !== environment || !row.sequence || !row.signed_pointer_json)
    throw new Error("forecast_pointer_missing");
  const pointer: PublicationEnvelope["pointer"] = JSON.parse(row.signed_pointer_json);
  if (pointer.statement.environment !== environment || pointer.statement.sequence !== row.sequence)
    throw new Error("forecast_pointer_mismatch");
  let artifact: PublicationEnvelope["artifact"] = null;
  if (pointer.statement.mode === "active") {
    if (
      !row.payload_json ||
      !row.candidate_id ||
      !row.key_id ||
      !row.artifact_signature ||
      !row.payload_hash ||
      row.payload_hash !== row.sealed_hash ||
      row.payload_hash !== pointer.statement.contentHash ||
      row.candidate_id !== pointer.statement.candidateId
    )
      throw new Error("forecast_artifact_missing");
    artifact = {
      candidate: JSON.parse(row.payload_json),
      authorization: {
        statement: {
          domain: ARTIFACT_DOMAIN,
          environment,
          keyId: row.key_id,
          candidateId: row.candidate_id,
          contentHash: row.payload_hash,
        },
        signature: row.artifact_signature,
      },
    };
  } else if (
    pointer.statement.mode !== "off" ||
    pointer.statement.candidateId !== null ||
    pointer.statement.contentHash !== null
  )
    throw new Error("forecast_invalid_off");
  const wire = publicationWire({ pointer, artifact });
  if (wire.artifact && (await publicationBytesHash(wire.artifact.candidate)) !== row.payload_hash)
    throw new Error("forecast_hash_mismatch");
  // Discard a result that crossed either cutoff in flight. The next request
  // must check the primary again, even if the original minute has time left.
  const deadline = Math.min(expiresAt, guardDeadline);
  if (now() >= deadline) return failedLoad(new Error("forecast_expired"), deadline);
  return { expiresAt: deadline, wire, guard };
}

/** At most one publication per binding/isolate; no stale-while-revalidate.
 * A guard lease ending before the non-sliding 60s deadline invalidates both
 * reads together. Only a new guarded primary load can renew the publication.
 * New stops/approvals/rollbacks become observable within that deadline; no browser
 * or CDN cache is allowed to extend it. Guard age/period are rechecked on cache hits.
 */
export function createForecastEndpoint(now = Date.now) {
  const cache = new WeakMap<
    Database,
    { guardDb: Database; environment: PublicationEnvironment; value?: Entry; pending?: Promise<Entry> }
  >();

  return async (request: Request, env: ForecastEnv): Promise<Response> => {
    const respond = (body: unknown, status = 200) =>
      Response.json(body, {
        status,
        headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    if (request.method !== "GET") return respond({ error: "method_not_allowed" }, 405);
    const db = env.FORECAST_DB;
    const guardDb = env.USAGE_GUARD_DB;
    const environment = env.SITE_ENV;
    if (
      (environment !== "staging" && environment !== "production") ||
      env.FORECAST_RUNTIME_MODE !== "enabled" ||
      !db ||
      !guardDb ||
      !env.FORECAST_RATE_LIMITER
    )
      return respond({ error: "forecast_disabled" }, 503);
    try {
      const ip = request.headers.get("CF-Connecting-IP");
      if (!ip) return respond({ error: "forecast_rate_limited" }, 429);
      // A limiter failure is not a client limit: it stays the fail-closed 503 answer.
      const limit = await checkRateLimit(env.FORECAST_RATE_LIMITER, ip);
      if (limit === "limited") return respond({ error: "forecast_rate_limited" }, 429);
      if (limit === "unavailable") return respond({ error: "forecast_unavailable" }, 503);
      let cell = cache.get(db);
      if (!cell || cell.guardDb !== guardDb || cell.environment !== environment) {
        cell = { guardDb, environment };
        cache.set(db, cell);
      }
      if (!cell.value || now() >= cell.value.expiresAt) {
        delete cell.value;
        const target = cell;
        const expiresAt = now() + CACHE_MS;
        target.pending ??= load(db, guardDb, environment, now, expiresAt)
          .catch((error: unknown) => failedLoad(error, expiresAt))
          .then((entry) => {
            target.value = entry;
            return entry;
          })
          .finally(() => {
            delete target.pending;
          });
        await target.pending;
      }
      const entry = cell.value;
      const currentNow = now();
      const guardDeadline = entry?.guard
        ? usageGuardLeaseDeadlineMs(entry.guard, forecastOperation(environment), currentNow)
        : 0;
      const remainingMs = entry ? Math.min(entry.expiresAt, guardDeadline) - currentNow : 0;
      if (!entry || entry.guard === null || !(remainingMs > 0 && remainingMs <= CACHE_MS))
        // A failed load was already recorded at the load site; an expired or guarded
        // entry is an expected unavailable state.
        return respond({ error: "forecast_unavailable" }, 503);
      return respond({
        pointer: entry.wire.pointer,
        ...(new URL(request.url).pathname === "/api/forecast"
          ? { artifact: entry.wire.artifact }
          : {}),
        remainingMs,
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "forecast_request_failed", code: errorCode(error) }));
      return respond({ error: "forecast_unavailable" }, 503);
    }
  };
}
