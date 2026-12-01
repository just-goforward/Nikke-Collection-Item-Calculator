import { errorCode } from "../../../../shared/errorCodes";
import { type OpsEnvironment, upsertOpsAlertStatement } from "../../ops";
import { applyScheduleDecision } from "./apply-decisions";
import { applyGrantDecision } from "./apply-grants";
import {
  type DecisionInput, decisionIdentity, hash, type PendingDecision, readPendingDecision, requestDecision,
} from "./decisions";

const terminalErrors = new Set([
  "decision_schedule_missing",
  "grant_correction_target_ambiguous",
  "grant_decision_date_missing",
  "grant_decision_observation_missing",
  "grant_decision_option_invalid",
  "schedule_decision_option_invalid",
  "schedule_decision_option_unsupported",
]);

export async function applyPendingDecisions(
  db: D1Database, clock: number, environment: OpsEnvironment = "staging",
) {
  const now = new Date(clock).toISOString();
  const row = await readPendingDecision(db, now);
  if (!row) return { applied: false };
  try {
    try {
      const applied = row.type.startsWith("grant_")
        ? await applyGrantDecision(db, now, row)
        : await applyScheduleDecision(db, now, row);
      return { applied };
    } catch (error) {
      if (!(error instanceof Error) || !terminalErrors.has(error.message)) throw error;
      await retireFailedOption(db, row, error.message, now);
      return { applied: false, failure: error.message };
    }
  } catch (error) {
    try {
      await recordApplicationFailure(db, row, error, clock, environment);
    } catch (recordError) {
      console.error("forecast_v2_decision_failure_record_error", recordError);
    }
    throw error;
  }
}

async function recordApplicationFailure(
  db: D1Database, row: PendingDecision, error: unknown, clock: number, environment: OpsEnvironment,
) {
  const attempts = row.attempts + 1;
  const dead = attempts === 3;
  const nextAttempt = dead ? null : new Date(clock + (attempts === 1 ? 15 : 60) * 60_000).toISOString();
  const code = errorCode(error);
  const record = db.prepare(`INSERT INTO forecast_v2_decision_application_failures
    (decision_id,attempts,next_attempt_at,error_code)
    SELECT q.decision_id,?,?,? FROM forecast_v2_decision_requests q
    WHERE q.decision_id=? AND q.status='resolved'
      AND NOT EXISTS(SELECT 1 FROM forecast_v2_admin_commands c WHERE c.decision_id=q.decision_id)
    ON CONFLICT(decision_id) DO UPDATE SET attempts=excluded.attempts,
      next_attempt_at=excluded.next_attempt_at,error_code=excluded.error_code
    WHERE forecast_v2_decision_application_failures.attempts=?`)
    .bind(attempts, nextAttempt, code, row.decision_id, row.attempts);
  if (!dead) {
    await record.run();
    return;
  }
  const exhausted = `status='resolved' AND decision_id IN (
    SELECT decision_id FROM forecast_v2_decision_application_failures WHERE decision_id=? AND attempts=3)
    AND NOT EXISTS(SELECT 1 FROM forecast_v2_admin_commands c
      WHERE c.decision_id=forecast_v2_decision_requests.decision_id)`;
  await db.batch([
    record,
    upsertOpsAlertStatement(db, {
      alertKey: `forecast-v2-decision:${row.decision_id}`,
      environment,
      severity: "critical",
      component: "forecast_v2_rules",
      errorCode: "decision_application_exhausted",
      context: { decisionId: row.decision_id, code },
      nowMs: clock,
      guard: {
        sql: `EXISTS(SELECT 1 FROM forecast_v2_decision_requests WHERE ${exhausted})`,
        bindings: [row.decision_id],
      },
    }),
    db.prepare(`UPDATE forecast_v2_decision_requests SET status='stale' WHERE ${exhausted}`)
      .bind(row.decision_id),
  ]);
}

async function retireFailedOption(db: D1Database, row: PendingDecision, failure: string, now: string) {
    const payload = JSON.parse(row.payload_json) as {
      env: DecisionInput["environment"];
      sourceHash: string;
      feedIds: number[];
      sourceVersion?: string;
      title: string;
      url: string;
      options: DecisionInput["options"];
      extracted?: DecisionInput["extracted"];
    };
    const result = JSON.parse(row.result_json) as { optionId?: string };
    const options = payload.options.filter((option) => option.id !== result.optionId);
    const exhaustedGrant = row.type.startsWith("grant_") && options.length === 0;
    if (!exhaustedGrant)
      await requestDecision(
        db,
        {
          id: await decisionIdentity("failed", row.decision_id),
          type: row.type,
          environment: payload.env,
          eventId: row.event_id,
          sourceHash: payload.sourceHash,
          feedIds: payload.feedIds,
          ...(payload.sourceVersion ? { sourceVersion: payload.sourceVersion } : {}),
          title: `${payload.title} (${failure})`,
          url: payload.url,
          options,
          ...(payload.extracted && options.length ? { extracted: payload.extracted } : {}),
        },
        now,
      );
    await db.batch([
      ...(exhaustedGrant
        ? [
            db
              .prepare(`INSERT INTO forecast_ops_alerts
        (alert_key,environment,severity,component,error_code,state,context_json,first_seen_at,last_seen_at,next_send_at)
        VALUES(?,?,'warning','forecast_v2_rules','grant_decision_options_exhausted','open',?,?,?,?)
        ON CONFLICT(alert_key) DO NOTHING`)
              .bind(
                `grant_options_${row.decision_id}`,
                payload.env,
                JSON.stringify({
                  decisionId: row.decision_id,
                  type: row.type,
                  failure,
                  feedIds: payload.feedIds,
                  sourceVersion: payload.sourceVersion,
                }),
                now,
                now,
                now,
              ),
          ]
        : []),
      db
        .prepare(`INSERT INTO forecast_v2_admin_commands
        (command_id,idempotency_key,payload_hash,event_id,decision_id,expected_revision,created_at)
        VALUES(?,?,?,NULL,?,0,?) ON CONFLICT DO NOTHING`)
        .bind(
          `failed_${row.decision_id}`,
          row.decision_id,
          await hash(row.result_json),
          row.decision_id,
          now,
        ),
      db
        .prepare("UPDATE forecast_v2_decision_requests SET status='stale' WHERE decision_id=?")
        .bind(row.decision_id),
    ]);
}
