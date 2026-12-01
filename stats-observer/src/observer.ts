import { errorCode, persistedErrorCode } from "../../shared/errorCodes";
import { canonicalPublicationJson as canonicalIdentity } from "../../shared/canonicalPublicationJson";
import { sha256Hex } from "../../shared/cryptoHash";
import {
  assertUsageStateAllows,
  readUsageGuardEvidence,
  readUsageGuardState,
  UsageGuardError,
} from "../../shared/usageGuard";
import {
  alertStateStatement,
  beginRun,
  dueAlerts,
  failRun,
  finishRun,
  initializeBaseline,
  isBaselineInitialized,
  markAlertRetry,
  markAlertSent,
  recordDeltaStatement,
  resolveProvenAlertStatement,
  sourceCursorStatement,
  touchPollStatement,
  updateSourceCursorStatement,
} from "./db";
import { DiscordObserverError, deliverAlert } from "./discord";
import {
  deliveryObservation,
  failureObservation,
  observerIntegrityObservation,
  rejectionObservation,
  runtimeObservation,
} from "./policy";
import type {
  DeliveryAggregateRow,
  FailureAggregateRow,
  RejectionAggregateRow,
  SourceObservation,
  StatsObserverEnv,
} from "./types";

const OVERLAP_SECONDS = 35 * 60;
const SOURCE_PAGE_SIZE = 500;

export async function runObserver(
  env: StatsObserverEnv,
  scheduledAtMs: number,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
) {
  const nowMs = options.now?.() ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const scheduledAt = new Date(scheduledAtMs).toISOString();
  const runId = `obs-${env.ENVIRONMENT}-${scheduledAt.replace(/[^0-9]/g, "")}-${normalizedSha(env.DEPLOY_SHA).slice(0, 12)}`;

  if (!(await beginRun(env, runId, scheduledAt, now))) return { duplicate: true };

  try {
    const guardState = await readUsageGuardState(env.GUARD_DB);
    if (nowMs - Date.parse(guardState.observedAt) >= 45 * 60_000) {
      await alertStaleGuard(env, guardState.observedAt, now, options.fetchImpl);
      throw new UsageGuardError("hard_stop");
    }
    assertUsageStateAllows(guardState, "statistics_read", nowMs);
    const guard = await readUsageGuardEvidence(env.GUARD_DB);
    const baseline = await isBaselineInitialized(env);
    const observations = await readObservations(
      env,
      baseline ? Math.floor(nowMs / 1_000) - OVERLAP_SECONDS : 0,
      Math.floor(nowMs / 1_000),
      guard,
    );
    const hashed = await Promise.all(
      observations.map(async (observation) => {
        const identity = canonicalIdentity(observation.identity);
        return {
          observation,
          canonicalIdentity: identity,
          rowHash: await sha256Hex(identity),
          fingerprint: await hashIdentity({ environment: env.ENVIRONMENT, ...observation.fingerprintIdentity }),
        };
      }),
    );

    if (!baseline) {
      await initializeBaseline(
        env,
        hashed.map(({ observation, rowHash }) => ({
          sourceKind: observation.sourceKind,
          rowHash,
          events: validCount(observation.events),
          lastSeen: validTimestamp(observation.lastSeen, nowMs),
        })),
        now,
      );
      await finishRun(env, runId, { rows: hashed.length, deltas: 0, alerts: 0 });
      return { baselineInitialized: true, rows: hashed.length };
    }

    const pending = new Map<
      string,
      { observation: SourceObservation; fingerprint: string; delta: number; contexts: string[] }
    >();
    const provenRecoveries = new Set<string>();
    const cursorStatements: D1PreparedStatement[] = [];
    const collisionKeys = identityCollisionKeys(hashed);
    const handledCollisions = new Set<string>();
    const cursorItems = hashed.filter(
      ({ observation, rowHash }) =>
        !collisionKeys.has(`${observation.sourceKind}:${rowHash}`) &&
        nonnegativeCount(observation.events) !== null,
    );
    const cursorResults =
      cursorItems.length === 0
        ? []
        : await env.OBSERVER_DB.batch<{ last_events?: number }>(
            cursorItems.map(({ observation, rowHash }) =>
              sourceCursorStatement(env, observation.sourceKind, rowHash),
            ),
          );
    const cursors = new Map(
      cursorResults.map((result, index) => [cursorItems[index], result.results[0] ?? null]),
    );
    let deltas = 0;
    for (const item of hashed) {
      const { observation, rowHash, fingerprint } = item;
      const cursorKey = `${observation.sourceKind}:${rowHash}`;
      const lastSeen = validTimestamp(observation.lastSeen, nowMs);
      if (collisionKeys.has(cursorKey)) {
        if (!handledCollisions.has(cursorKey)) {
          await mergeIntegrity(
            pending,
            env.ENVIRONMENT,
            observerIntegrityObservation({
              errorCode: "observer_identity_collision",
              sourceKind: observation.sourceKind,
              rowHash,
              now: Math.floor(nowMs / 1_000),
            }),
          );
          handledCollisions.add(cursorKey);
          deltas += 1;
        }
        cursorStatements.push(
          updateSourceCursorStatement(env, observation.sourceKind, rowHash, 0, lastSeen, now),
        );
        continue;
      }
      const events = nonnegativeCount(observation.events);
      if (events === null) {
        await mergeIntegrity(
          pending,
          env.ENVIRONMENT,
          observerIntegrityObservation({
            errorCode: "observer_invalid_count",
            sourceKind: observation.sourceKind,
            rowHash,
            now: Math.floor(nowMs / 1_000),
          }),
        );
        cursorStatements.push(
          updateSourceCursorStatement(env, observation.sourceKind, rowHash, 0, lastSeen, now),
        );
        deltas += 1;
        continue;
      }
      const cursor = cursors.get(item) ?? null;
      const previous = cursor ? validCount(cursor.last_events) : 0;
      const delta = events - previous;
      if (delta < 0 && observation.sourceKind !== "worker_runtime") {
        await mergeIntegrity(
          pending,
          env.ENVIRONMENT,
          observerIntegrityObservation({
            errorCode: "observer_count_decrease",
            sourceKind: observation.sourceKind,
            rowHash,
            now: Math.floor(nowMs / 1_000),
          }),
        );
        deltas += 1;
      } else if (
        observation.sourceKind === "worker_runtime" &&
        cursor &&
        previous > 0 &&
        events === 0
      ) {
        provenRecoveries.add(fingerprint);
      } else if (delta > 0 && observation.alertable) {
        // Aggregate rows retain their historical first_seen value. Once a baseline exists,
        // attribute a positive delta to the latest observation window instead of pre-baseline time.
        const deltaObservation = cursor ? { ...observation, firstSeen: lastSeen } : observation;
        mergeDelta(pending, fingerprint, deltaObservation, delta);
        deltas += delta;
      }
      cursorStatements.push(
        updateSourceCursorStatement(env, observation.sourceKind, rowHash, events, lastSeen, now),
      );
    }

    const deltaStatements: D1PreparedStatement[] = [];
    const pendingItems = [...pending.values()];
    const alertStates =
      pendingItems.length === 0
        ? []
        : await env.OBSERVER_DB.batch<Record<string, unknown>>(
            pendingItems.map((item) => alertStateStatement(env, item.fingerprint)),
          );
    for (const [index, item] of pendingItems.entries()) {
      const commonContext = Object.fromEntries(
        Object.entries(item.observation.context).filter(
          ([key]) => !["stateBucket", "stockBuckets", "client"].includes(key),
        ),
      );
      item.observation.context = {
        ...commonContext,
        ...Object.fromEntries(
          item.contexts.slice(0, 3).map((context, index) => [`occurrence${index + 1}`, context]),
        ),
      };
      deltaStatements.push(
        recordDeltaStatement(
          env,
          item.observation,
          item.fingerprint,
          item.delta,
          now,
          alertStates[index]?.results[0] ?? null,
        ),
      );
    }
    const recoveryStatements = [...provenRecoveries].map((fingerprint) =>
      resolveProvenAlertStatement(env, fingerprint, now),
    );
    await env.OBSERVER_DB.batch([
      ...deltaStatements,
      ...recoveryStatements,
      ...cursorStatements,
      touchPollStatement(env, now),
    ]);

    const alerts = await flushAlerts(env, now, options.fetchImpl);
    await finishRun(env, runId, { rows: hashed.length, deltas, alerts });
    return { rows: hashed.length, deltas, alerts };
  } catch (error) {
    try {
      await failRun(env, runId, observerPersistedErrorCode(error));
    } catch (failureRecordError) {
      // Keep the original invocation error authoritative, but never lose the fact that
      // the failure record itself could not be written.
      console.error(
        JSON.stringify({
          event: "observer_run_failure_record_failed",
          code: observerErrorCode(error),
          recordCode: observerErrorCode(failureRecordError),
        }),
      );
    }
    throw error;
  }
}

export function identityCollisionKeys(
  rows: Array<{
    observation: SourceObservation;
    canonicalIdentity: string;
    rowHash: string;
  }>,
) {
  const canonicalByKey = new Map<string, string>();
  const collisions = new Set<string>();
  for (const row of rows) {
    const key = `${row.observation.sourceKind}:${row.rowHash}`;
    const existing = canonicalByKey.get(key);
    if (existing !== undefined && existing !== row.canonicalIdentity) collisions.add(key);
    else canonicalByKey.set(key, row.canonicalIdentity);
  }
  return collisions;
}

async function mergeIntegrity(
  pending: Map<
    string,
    { observation: SourceObservation; fingerprint: string; delta: number; contexts: string[] }
  >,
  environment: string,
  observation: SourceObservation,
) {
  const fingerprint = await hashIdentity({ environment, ...observation.fingerprintIdentity });
  mergeDelta(pending, fingerprint, observation, 1);
}

async function alertStaleGuard(env: StatsObserverEnv, observedAt: string, now: string, fetchImpl?: typeof fetch) {
  const source = "usage_guard", errorCode = "usage_guard_state_stale";
  const identity = { source, errorCode, environment: env.ENVIRONMENT, observedAt };
  const observation: SourceObservation = {
    sourceKind: source, identity, fingerprintIdentity: identity, errorCode,
    immediateCritical: true, alertable: true, events: 1,
    firstSeen: Math.floor(Date.parse(observedAt) / 1_000), lastSeen: Math.floor(Date.parse(now) / 1_000),
    context: { guardObservedAt: observedAt, ageMinutes: Math.floor((Date.parse(now) - Date.parse(observedAt)) / 60_000) },
  };
  console.error(JSON.stringify({ level: "error", event: errorCode, environment: env.ENVIRONMENT, ...observation.context }));
  const fingerprint = await hashIdentity(identity);
  const current = await alertStateStatement(env, fingerprint).first<Record<string, unknown>>();
  if (!current) await recordDeltaStatement(env, observation, fingerprint, 1, now, null).run();
  await flushAlerts(env, now, fetchImpl, fingerprint);
}

async function readSource<T extends { last_seen: number }>(
  db: D1Database, table: string, cutoff: number, through: number, observe: (row: T) => SourceObservation,
) {
  const observations = new Map<number, SourceObservation>();
  let lastSeen = cutoff - 1, lastId = 0;
  for (;;) {
    const { results } = await db.prepare(
      `SELECT rowid AS page_id, * FROM ${table}
       WHERE last_seen >= ? AND last_seen <= ? AND (last_seen, rowid) > (?, ?)
       ORDER BY last_seen, rowid LIMIT ${SOURCE_PAGE_SIZE + 1}`,
    ).bind(cutoff, through, lastSeen, lastId).all<T & { page_id: number }>();
    for (const { page_id, ...row } of results.slice(0, SOURCE_PAGE_SIZE)) {
      lastSeen = row.last_seen;
      lastId = page_id;
      observations.set(page_id, observe(row as unknown as T));
    }
    if (results.length <= SOURCE_PAGE_SIZE) return observations.values();
  }
}

async function readObservations(
  env: StatsObserverEnv,
  cutoff: number,
  through: number,
  guard: Awaited<ReturnType<typeof readUsageGuardEvidence>>,
) {
  const [failures, rejections, delivery] = await Promise.all([
    readSource<FailureAggregateRow>(env.STATS_DB, "solver_failure_aggregates_game_day", cutoff, through, failureObservation),
    readSource<RejectionAggregateRow>(env.STATS_DB, "stats_submission_rejection_aggregates_game_day", cutoff, through, rejectionObservation),
    readSource<DeliveryAggregateRow>(env.STATS_DB, "stats_delivery_health_aggregates_game_day", cutoff, through, deliveryObservation),
  ]);
  const observations = [...failures, ...rejections, ...delivery];

  const scriptName =
    env.ENVIRONMENT === "production" ? "collection-kit-stats" : "collection-kit-stats-staging";
  const runtime = guard.evidence.workerRuntime.workers.find(
    (worker) => worker.scriptName === scriptName,
  );
  if (runtime) {
    const firstSeen = Math.floor(Date.parse(guard.evidence.workerRuntime.startedAt) / 1_000);
    const lastSeen = Math.floor(Date.parse(guard.evidence.workerRuntime.endedAt) / 1_000);
    const deploymentWindow = `${guard.evidence.workerRuntime.startedAt}/${guard.evidence.workerRuntime.endedAt}`;
    observations.push(
      runtimeObservation({
        environment: env.ENVIRONMENT,
        deploymentWindow,
        errorCode: "worker_runtime_error",
        events: runtime.errorsObserved,
        firstSeen,
        lastSeen,
      }),
      runtimeObservation({
        environment: env.ENVIRONMENT,
        deploymentWindow,
        errorCode: "worker_exceeded_cpu",
        events: runtime.exceededCpuObserved,
        firstSeen,
        lastSeen,
      }),
    );
  }
  return observations;
}

function mergeDelta(
  pending: Map<
    string,
    { observation: SourceObservation; fingerprint: string; delta: number; contexts: string[] }
  >,
  fingerprint: string,
  observation: SourceObservation,
  delta: number,
) {
  const context = [
    observation.context["stateBucket"] ? `state=${observation.context["stateBucket"]}` : "",
    observation.context["stockBuckets"] ? `stock=${observation.context["stockBuckets"]}` : "",
    observation.context["client"] ? `client=${observation.context["client"]}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const current = pending.get(fingerprint);
  if (!current) {
    pending.set(fingerprint, {
      observation: { ...observation },
      fingerprint,
      delta,
      contexts: [context],
    });
    return;
  }
  current.delta += delta;
  current.observation.immediateCritical ||= observation.immediateCritical;
  current.observation.firstSeen = Math.min(current.observation.firstSeen, observation.firstSeen);
  current.observation.lastSeen = Math.max(current.observation.lastSeen, observation.lastSeen);
  if (!current.contexts.includes(context)) current.contexts.push(context);
}

async function flushAlerts(env: StatsObserverEnv, now: string, fetchImpl?: typeof fetch, fingerprint?: string) {
  const alerts = await dueAlerts(env, now, fingerprint);
  for (const alert of alerts) {
    try {
      const messageId = await deliverAlert(env, alert, fetchImpl, Date.parse(now));
      await markAlertSent(env, alert, messageId, now);
    } catch (error) {
      const retryAfterMs = error instanceof DiscordObserverError ? error.retryAfterMs : null;
      const retryable = error instanceof DiscordObserverError && error.retryable;
      const nextSendAt = retryable
        ? new Date(Date.parse(now) + (retryAfterMs ?? 5 * 60_000)).toISOString()
        : null;
      await markAlertRetry(env, alert.fingerprint, observerPersistedErrorCode(error), nextSendAt);
    }
  }
  return alerts.length;
}

function hashIdentity(identity: Record<string, string | number>) {
  return sha256Hex(canonicalIdentity(identity));
}

function nonnegativeCount(value: unknown) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function validCount(value: unknown) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("observer_invalid_count");
  return count;
}

function validTimestamp(value: unknown, fallbackMs: number) {
  const timestamp = Number(value);
  return Number.isSafeInteger(timestamp) && timestamp >= 0
    ? timestamp
    : Math.floor(fallbackMs / 1_000);
}

function normalizedSha(value: string) {
  return /^[0-9a-f]{40}$/.test(value) || value === "local" ? value : "unknown";
}

/** Every Observer log line uses the shared registry with the Observer fallback: our own
 * codes are kept, everything else is a fixed category or runtime error name. */
export function observerErrorCode(error: unknown) {
  return errorCode(error, "stats_observer");
}

/** The run's and the alert's durable error columns: as above, but a runtime error name
 * becomes the Observer fallback so the column only holds a registered code or `D1_ERROR`. */
function observerPersistedErrorCode(error: unknown) {
  return persistedErrorCode(error, "stats_observer");
}
