export async function retainIngest(db: D1Database, now: number) {
  const cutoff = new Date(now - 30 * 86_400_000).toISOString();
  // A finished metadata scan can still own a body retry, its terminal
  // disposition, or the title needed by another stream's rules queue.
  const victims = `WITH expired AS (
    SELECT r.run_id FROM forecast_v2_monitor_runs r
    WHERE r.finished_at<?1 AND r.status IN ('completed','held','failed')
    AND EXISTS (SELECT 1 FROM forecast_v2_monitor_runs newer
      WHERE newer.stream_id=r.stream_id AND newer.generation>r.generation)
    AND NOT EXISTS (SELECT 1 FROM forecast_v2_fetch_attempts a WHERE a.run_id=r.run_id
      AND (a.outcome='reserved' OR a.attempted_at>=?1))
    AND NOT EXISTS (SELECT 1 FROM forecast_v2_search_hits h
      LEFT JOIN forecast_v2_post_versions v ON v.feed_id=h.feed_id AND v.updated_date=h.updated_date
      LEFT JOIN forecast_v2_rules_queue q ON q.version_id=v.version_id
      WHERE h.run_id=r.run_id AND (v.version_id IS NULL OR q.status<>'done'))
    ORDER BY r.rowid LIMIT 10
  )`;
  const children = (table: string) =>
    db.prepare(`${victims} DELETE FROM ${table} WHERE rowid IN (
      SELECT rowid FROM ${table} WHERE run_id IN (SELECT run_id FROM expired) LIMIT 100
    )`).bind(cutoff);
  await db.batch([
    children("forecast_v2_fetch_attempts"),
    children("forecast_v2_search_hits"),
    db.prepare(`${victims} DELETE FROM forecast_v2_monitor_runs
      WHERE run_id IN (SELECT run_id FROM expired)
      AND NOT EXISTS (SELECT 1 FROM forecast_v2_fetch_attempts a WHERE a.run_id=forecast_v2_monitor_runs.run_id)
      AND NOT EXISTS (SELECT 1 FROM forecast_v2_search_hits h WHERE h.run_id=forecast_v2_monitor_runs.run_id)`)
      .bind(cutoff),
    db.prepare(`DELETE FROM forecast_v2_rules_queue WHERE rowid IN (
      SELECT q.rowid FROM forecast_v2_rules_queue q JOIN forecast_v2_post_versions v ON v.version_id=q.version_id
      WHERE q.status='done' AND q.created_at<?1 AND v.fetched_at<?1
      AND NOT EXISTS (SELECT 1 FROM forecast_v2_search_hits h WHERE h.feed_id=v.feed_id AND h.updated_date=v.updated_date)
      LIMIT 100
    )`).bind(cutoff),
  ]);
}
