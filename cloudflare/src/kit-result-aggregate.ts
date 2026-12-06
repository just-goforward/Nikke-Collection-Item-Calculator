import type { Kit } from "../../shared/game";
import type { ClientEnvironment } from "./client-environment.ts";

export type LegacyKitContext = { grade: string; level: number; expBucket: number };
export type KitAggregateInput = LegacyKitContext & {
  dateKey: string; kit: Kit; recommendedUses: number;
  outcome: "great_success" | "no_great_success"; successAttempt: number | null;
  nowSeconds: number;
};
export type KitAudience = { sourceHost: string; environment: ClientEnvironment };

export function kitAudienceStatements(db: Pick<D1Database, "prepare">, dateKey: string,
  now: number, { sourceHost, environment: e }: KitAudience): D1PreparedStatement[] {
  return [
    db.prepare(`INSERT INTO referrer_aggregates_game_day(date_key,source_host,events,last_seen)
      VALUES(?,?,1,?)
      ON CONFLICT(date_key,source_host) DO UPDATE SET events=events+1,last_seen=excluded.last_seen`)
      .bind(dateKey, sourceHost, now),
    db.prepare(`INSERT INTO client_env_aggregates_game_day(date_key,browser,browser_major,os,os_major,device_type,events,last_seen)
      VALUES(?,?,?,?,?,?,1,?)
      ON CONFLICT(date_key,browser,browser_major,os,os_major,device_type)
      DO UPDATE SET events=events+1,last_seen=excluded.last_seen`)
      .bind(dateKey, e.browser, e.browserMajor, e.os, e.osMajor, e.deviceType, now),
  ];
}

/** Unknown success attempts cannot contribute a numerator without its denominator.
 * The legacy input validation already guarantees positive attempts for old clients.
 */
export function kitResultAggregateStatement(
  db: Pick<D1Database, "prepare">,
  input: KitAggregateInput,
): D1PreparedStatement | null {
  const attempts = input.outcome === "great_success" ? input.successAttempt : input.recommendedUses;
  if (attempts === null) return null;
  const successAttempt = input.successAttempt ?? 0;
  return db.prepare(
    `INSERT INTO event_aggregates_game_day
     (date_key,grade,level,exp_bucket,kit,recommended_uses,outcome,success_attempt,events,attempts,great_successes,last_seen)
     VALUES(?,?,?,?,?,?,?,?,1,?,?,?)
     ON CONFLICT(date_key,grade,level,exp_bucket,kit,recommended_uses,outcome,success_attempt)
     DO UPDATE SET events=events+1,attempts=attempts+excluded.attempts,
       great_successes=great_successes+excluded.great_successes,last_seen=excluded.last_seen`,
  ).bind(
    input.dateKey, input.grade, input.level, input.expBucket, input.kit, input.recommendedUses,
    input.outcome, successAttempt, attempts, input.outcome === "great_success" ? 1 : 0, input.nowSeconds,
  );
}
