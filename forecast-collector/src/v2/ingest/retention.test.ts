import { expect, it } from "vitest";
import { at, db, invoke, useRunHarness } from "./test-support/run-harness";
import { count, seedVersion } from "./test-support/v2-db";

useRunHarness();
const old = at("03:57", "2026-09-01");
const boundary = at("03:57", "2026-09-18");

it("keeps each stream's latest generation, unfinished work and metadata for unread rules", async () => {
  const scenarios = [
    ["prunable", "A", 1, "completed", old],
    ["running", "A", 2, "running", null],
    ["unfinished", "A", 3, "held", null],
    ["body", "A", 4, "completed", old],
    ["terminal", "A", 5, "held", old],
    ["rules", "A", 6, "completed", old],
    ["reserved", "A", 7, "completed", old],
    ["boundary", "A", 8, "completed", boundary],
    ["latestA", "A", 9, "held", old],
    ["latestB", "B", 1, "failed", old],
  ] as const;
  for (const [id, stream, generation, status, finished] of scenarios) {
    await db.prepare(`INSERT INTO forecast_v2_monitor_runs
      (run_id,stream_id,generation,kind,status,started_at,finished_at) VALUES(?,?,?,'new',?,?,?)`)
      .bind(id, stream, generation, status, old, finished).run();
    await db.prepare(`INSERT INTO forecast_v2_fetch_attempts
      (attempt_id,run_id,kind,game_day,attempted_at,outcome) VALUES(?,?,'metadata','2026-09-01',?,?)`)
      .bind(id, id, old, id === "reserved" ? "reserved" : "success").run();
    if (id !== "body" && id !== "terminal") await seedVersion(db, id, old, old);
    await db.prepare("INSERT INTO forecast_v2_search_hits VALUES(?,?,?,?,?)")
      .bind(id, id, old, old, id === "terminal" ? '{"bodyDisposition":"deleted"}' : "{}").run();
  }
  await db.prepare("UPDATE forecast_v2_rules_queue SET status='done'").run();
  await db.prepare(`INSERT INTO forecast_v2_rules_queue(version_id,stream_id,created_at)
    VALUES(?,'B',?)`).bind(`seed:rules:${old}`, old).run();
  await invoke(at("03:57"));
  const kept = scenarios.slice(1).map(([id]) => id).sort();
  for (const table of ["monitor_runs", "fetch_attempts", "search_hits"]) {
    const { results } = await db.prepare(`SELECT run_id FROM forecast_v2_${table} ORDER BY run_id`)
      .all<{ run_id: string }>();
    expect(results.map((row) => row.run_id)).toEqual(kept);
  }
  expect(await db.prepare("SELECT status FROM forecast_v2_rules_queue WHERE stream_id='B' AND version_id=?")
    .bind(`seed:rules:${old}`).first("status")).toBe("pending");
  expect(await db.prepare("SELECT status FROM forecast_v2_rules_queue WHERE version_id=?")
    .bind(`seed:prunable:${old}`).first()).toBeNull();
});

it("drains large child and rules backlogs over successive hourly batches", async () => {
  const sequence = "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<101)";
  await db.batch([
    db.prepare(`INSERT INTO forecast_v2_monitor_runs
      (run_id,stream_id,generation,kind,status,started_at,finished_at)
      VALUES('old','A',1,'new','failed',?1,?1),('latest','A',2,'new','completed',?1,?1)`).bind(old),
    db.prepare(`${sequence} INSERT INTO forecast_v2_fetch_attempts
      (attempt_id,run_id,kind,game_day,attempted_at,outcome)
      SELECT n,'old','metadata','2026-09-01',?,'success' FROM seq`).bind(old),
    db.prepare(`${sequence} INSERT INTO forecast_v2_post_versions
      SELECT n,n,?1,?2,11,?1,?1,'body' FROM seq`).bind(old, "0".repeat(64)),
    db.prepare(`${sequence} INSERT INTO forecast_v2_search_hits
      SELECT 'old',n,?1,?1,'{}' FROM seq`).bind(old),
    db.prepare("UPDATE forecast_v2_rules_queue SET status='done'"),
  ]);
  await invoke(at("03:57"));
  expect(await count(db, "forecast_v2_monitor_runs")).toBe(2);
  for (const table of ["fetch_attempts", "search_hits", "rules_queue"])
    expect(await count(db, `forecast_v2_${table}`)).toBe(1);
  await invoke(at("04:57"));
  expect(await count(db, "forecast_v2_monitor_runs")).toBe(1);
  for (const table of ["fetch_attempts", "search_hits", "rules_queue"])
    expect(await count(db, `forecast_v2_${table}`)).toBe(0);
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});
