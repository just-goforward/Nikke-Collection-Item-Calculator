import { isAppErrorCode } from "../../shared/errorCodes.ts";
import { verifyUsageGuardEvidence } from "../../shared/usageGuard.ts";
import type { StoredGuardState } from "./types";

const REMINDER = 6 * 60 * 60_000;
// Bound the indexed search by run start, but expire receipts from delivery.
const SEARCH = REMINDER + 5 * 60_000;
const iso = (at: number) => new Date(at).toISOString();
const stageAt = (age: number) =>
  age >= 120 * 60_000 ? "stopped" : age >= 45 * 60_000 ? "forecast" : "delayed";
const prefix = (age: number, observedAt: string) => `notice|${stageAt(age)}|${observedAt}|`;

export function telemetryNotice(age: number, code: string, normal: boolean) {
  const reason =
    code === "usage_guard_interval_workers"
      ? "서버 프로그램별 사용 기록을 다시 확인하지 못했습니다."
      : code === "usage_guard_interval_sampled"
        ? "DB 통계 일부가 표본 추정치여서 측정을 보류했습니다."
        : "사용량 측정이 연속으로 실패했거나 유효한 측정이 지연됐습니다.";
  const stage = stageAt(age);
  const impact = {
    delayed: "측정 지연에 따른 서비스 제한 전입니다.",
    forecast: "새 수급 예보 발행을 제한했습니다. 이미 발행된 예보는 유효기간까지 보일 수 있습니다.",
    stopped: "예보와 통계가 보호 중단 상태입니다. 보유 키트 계산은 계속 사용할 수 있습니다.",
  };
  const ageKnown = Number.isFinite(age) && age >= 0;
  return {
    title:
      !normal || !ageKnown
        ? "사용량 측정 및 보호 상태 확인 필요"
        : stage === "delayed"
          ? "사용량 측정 지연"
          : stage === "forecast"
            ? "측정 지연으로 예보 발행 제한"
            : "측정 지연으로 예보·통계 중단",
    description: [
      reason,
      normal && ageKnown ? impact[stage] : "별도 예산 제한 및 마지막 정상 측정을 확인하세요.",
      ageKnown ? `마지막 유효 측정 후 ${Math.floor(age / 60_000)}분 경과` : "측정 시각 확인 불가",
      `\`${code}\``,
    ].join("\n"),
    color: normal && ageKnown && stage === "delayed" ? 0xf1c40f : 0xe74c3c,
  };
}

// Claim one delivery per observation, reason and restriction stage, with a
// six-hour reminder. A failed transport has a shorter retry cooldown and
// never supplies a delivered receipt to other senders.
export async function claimNotice(
  db: D1Database,
  runId: string,
  code: string,
  observedAt: string | null,
  now: number,
) {
  const age = observedAt ? now - Date.parse(observedAt) : NaN;
  const mark = prefix(age, observedAt ?? "none");
  const claim = await db
    .prepare(
      `UPDATE usage_guard_runs SET alert_status='pending'
     WHERE run_id=?1 AND status='failure' AND (alert_status IS NULL OR alert_status='unchanged')
       AND (SELECT observed_at FROM usage_guard_state WHERE singleton_id=1) IS ?2
       AND NOT EXISTS (
         SELECT 1 FROM usage_guard_runs
         WHERE started_at > ?3 AND status='failure' AND started_at >= coalesce(?2,?3)
           AND (
             (error_code=?4 AND substr(alert_status,1,length(?5))=?5
               AND substr(alert_status,length(?5)+1)>?7 AND substr(alert_status,length(?5)+1)<=?8)
             OR (started_at > ?6 AND alert_status IS NOT NULL AND alert_status <> 'unchanged'
                 AND (alert_status IN ('pending','sent') OR
                   (error_code=?4 AND substr(alert_status,1,6+length(?5))='retry|'||?5)))
           )
       )`,
    )
    .bind(
      runId,
      observedAt,
      iso(now - SEARCH),
      code,
      mark,
      iso(now - 30 * 60_000),
      iso(now - REMINDER),
      iso(now),
    )
    .run();
  return claim.meta.changes ? mark : null;
}

// This receipt may only suppress a duplicate Discord message. It never
// authorizes a probe, changes a failed run or affects a quota decision.
export async function deliveredNotice(
  db: D1Database,
  state: StoredGuardState | null,
  run: Record<string, unknown> | null,
  now: number,
) {
  if (
    state?.action !== "normal" ||
    state.release_pending !== 0 ||
    !(
      Date.parse(state.period_start) <= Date.parse(state.observed_at) &&
      Date.parse(state.observed_at) <= now &&
      now < Date.parse(state.period_end)
    ) ||
    run?.["status"] !== "failure" ||
    run["effective_action"] !== null ||
    !isAppErrorCode(run["error_code"])
  )
    return null;
  const age = now - Date.parse(state.observed_at);
  const mark = prefix(age, state.observed_at);
  const code = run["error_code"];
  try {
    const row = await db
      .prepare(
        `SELECT alert_status, finished_at FROM usage_guard_runs
       WHERE started_at>=?1 AND started_at>?2 AND started_at<=?3 AND status='failure'
        AND error_code=?4 AND substr(alert_status,1,length(?5))=?5
       ORDER BY started_at DESC LIMIT 1`,
      )
      .bind(state.observed_at, iso(now - SEARCH), iso(now), code, mark)
      .first<{ alert_status: string; finished_at: string }>();
    if (!row) return null;
    const deliveredAt = row.alert_status.slice(mark.length);
    const time = Date.parse(deliveredAt);
    if (
      !(
        time >= Date.parse(row.finished_at) &&
        time <= now &&
        now - time < REMINDER &&
        iso(time) === deliveredAt &&
        (await verifyUsageGuardEvidence(state)).evidence.action === "normal"
      )
    )
      return null;
    return {
      stage: stageAt(age),
      observedAt: state.observed_at,
      code,
      deliveredAt,
    };
  } catch {
    return null;
  }
}
