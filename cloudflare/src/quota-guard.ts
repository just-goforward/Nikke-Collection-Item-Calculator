import {
  assertUsageStateAllows,
  readUsageGuardState,
  UsageGuardError,
  type UsageGuardOperation,
  type UsageGuardState,
} from "../../shared/usageGuard";
import type { WorkerEnv } from "./env";
import { HttpError } from "./http-error";

const GUARD_CACHE_TTL_MS = 60_000;
let guardCache = new WeakMap<D1Database, { state: UsageGuardState; readAt: number }>();

export function resetQuotaGuardCacheForTests() {
  guardCache = new WeakMap();
}

export async function assertQuotaAllows(env: WorkerEnv, operation: UsageGuardOperation) {
  try {
    const db = env.USAGE_GUARD_DB, now = Date.now();
    let cached = guardCache.get(db);
    if (!cached || now < cached.readAt || now - cached.readAt >= GUARD_CACHE_TTL_MS) {
      cached = { state: await readUsageGuardState(db), readAt: now };
      guardCache.set(db, cached);
    }
    return assertUsageStateAllows(cached.state, operation, Date.now());
  } catch (error) {
    if (error instanceof UsageGuardError) {
      throw new HttpError(503, error.code, false);
    }
    throw error;
  }
}
