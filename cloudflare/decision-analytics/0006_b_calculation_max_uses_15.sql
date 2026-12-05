-- Forward migration for existing Stats D1 after 0004: raise recommended_uses cap from 10 to 15.
-- Rebuilds b_calculation_aggregates_game_day while preserving all rows, PK, CHECKs, and STRICT/WITHOUT ROWID.
CREATE TABLE b_calculation_aggregates_game_day_next (
  date_key TEXT NOT NULL,
  locale TEXT NOT NULL CHECK (locale IN ('ko', 'en', 'ja')),
  grade TEXT NOT NULL CHECK (grade IN ('R', 'SR')),
  level INTEGER NOT NULL CHECK (level BETWEEN 0 AND 15),
  recommended_kit TEXT NOT NULL CHECK (recommended_kit IN ('none', 'blue', 'purple', 'yellow')),
  recommended_uses INTEGER NOT NULL CHECK (recommended_uses BETWEEN 0 AND 15),
  engine_profile TEXT NOT NULL CHECK (engine_profile = 'service-fused-h14-v1'),
  forecast_status TEXT NOT NULL CHECK (forecast_status IN ('healthy', 'uncertain')),
  solve_ms_bucket TEXT NOT NULL CHECK (solve_ms_bucket IN
    ('unknown', '0_50', '50_100', '100_250', '250_500', '500_1000', '1000_2500', '2500_5000', '5000_plus')),
  events INTEGER NOT NULL CHECK (events > 0),
  last_seen INTEGER NOT NULL,
  CHECK ((recommended_kit = 'none') = (recommended_uses = 0)),
  CHECK (level < 15 OR recommended_kit = 'none'),
  PRIMARY KEY (date_key, locale, grade, level, recommended_kit, recommended_uses,
    engine_profile, forecast_status, solve_ms_bucket)
) STRICT, WITHOUT ROWID;

INSERT INTO b_calculation_aggregates_game_day_next (
  date_key, locale, grade, level, recommended_kit, recommended_uses,
  engine_profile, forecast_status, solve_ms_bucket, events, last_seen
)
SELECT
  date_key, locale, grade, level, recommended_kit, recommended_uses,
  engine_profile, forecast_status, solve_ms_bucket, events, last_seen
FROM b_calculation_aggregates_game_day;

DROP TABLE b_calculation_aggregates_game_day;

ALTER TABLE b_calculation_aggregates_game_day_next RENAME TO b_calculation_aggregates_game_day;
