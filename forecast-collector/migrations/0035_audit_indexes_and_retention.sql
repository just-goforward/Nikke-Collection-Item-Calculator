CREATE INDEX forecast_v2_fetch_attempts_run_kind ON forecast_v2_fetch_attempts(run_id,kind);
CREATE INDEX forecast_v2_notification_snapshot ON forecast_v2_notification_outbox(snapshot_id);
CREATE INDEX forecast_v2_notification_decision ON forecast_v2_notification_outbox(decision_id);
CREATE INDEX forecast_v2_calendar_diffs_previous ON forecast_v2_calendar_diffs(previous_snapshot_id);
CREATE INDEX forecast_v2_calendar_snapshots_created ON forecast_v2_calendar_snapshots(created_at,snapshot_id);
CREATE INDEX forecast_v2_monitor_runs_finished ON forecast_v2_monitor_runs(finished_at,run_id) WHERE status<>'running';
CREATE INDEX forecast_v2_fetch_attempts_retention ON forecast_v2_fetch_attempts(attempted_at,attempt_id);
CREATE INDEX forecast_v2_decision_results_created ON forecast_v2_decision_results(created_at,decision_id);

CREATE TABLE forecast_v2_decision_application_failures (
  decision_id TEXT PRIMARY KEY NOT NULL REFERENCES forecast_v2_decision_results(decision_id),
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 3),
  next_attempt_at TEXT,
  error_code TEXT NOT NULL,
  CHECK((attempts=3)=(next_attempt_at IS NULL))
);

INSERT INTO schema_migrations(version,applied_at) VALUES(35,CURRENT_TIMESTAMP);
