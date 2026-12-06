/** Binding capabilities, not authentication headers. */
export type FailureAggregateRow = {
  recovery_version: number;
  policy_version: string;
  app_revision: string;
  ingest_revision: string;
  forecast_id: string;
  forecast_profile_id: string;
  rust_min_ef_solver_version: string;
  rust_phase2_solver_version: string;
  js_phase2_solver_version: string;
  requested_backend: string;
  min_ef_exit: string;
  phase2_exit: string;
  js_exit: string;
  terminal_backend: string;
  grade: string;
  level: number;
  exp_bucket: number;
  stock_bucket_blue: string;
  stock_bucket_purple: string;
  stock_bucket_yellow: string;
  browser: string;
  browser_major: string;
  os: string;
  os_major: string;
  device_type: string;
  events: number;
  first_seen: number;
  last_seen: number;
};

export type RejectionAggregateRow = {
  rejection_code: string;
  event_kind: string;
  recovery_version: string;
  policy_version: string;
  app_revision: string;
  events: number;
  first_seen: number;
  last_seen: number;
};

export type DeliveryAggregateRow = {
  outcome: string;
  event_kind: string;
  attempts_bucket: string;
  age_bucket: string;
  last_failure_class: string;
  app_revision: string;
  events: number;
  first_seen: number;
  last_seen: number;
};

export type DiagnosticObservations = {
  failures: FailureAggregateRow[];
  rejections: RejectionAggregateRow[];
  delivery: DeliveryAggregateRow[];
};

export interface StatsDiagnostics {
  readObservations(input: { cutoff: number }): Promise<DiagnosticObservations>;
}
export interface StatsIngest {
  fetch(request: Request): Promise<Response>;
}
export interface StatsPublic {
  fetch(request: Request): Promise<Response>;
}
