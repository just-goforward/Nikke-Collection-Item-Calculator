import assert from "node:assert/strict";
import test from "node:test";
import { commitSubmission } from "../src/event-commit.ts";
import { kitResultAggregateStatement } from "../src/kit-result-aggregate.ts";
import { handleCompactStats, handleStats } from "../src/stats-read.ts";
import { SQLiteD1 } from "./sqlite-d1.mjs";

function fixture(t) {
  const db = new SQLiteD1();
  t.after(() => db.close());
  db.apply("../schema.sql");
  db.sqlite.exec(`
    INSERT INTO event_aggregates VALUES('2026-10-20','R',1,0,'blue',1,'no_great_success',0,2,2,0,1);
    INSERT INTO event_aggregates_game_day VALUES('2026-10-21','R',1,0,'blue',3,'great_success',2,3,6,3,2);
  `);
  db.apply("../decision-analytics/0002_stats_public_read_models.proposed.sql");
  return db;
}
function row(db, sql) { return { ...db.sqlite.prepare(sql).get() }; }

function statsRequest(t, db) {
  const now = "2026-10-21T12:00:00.000Z";
  t.mock.method(Date, "now", () => Date.parse(now));
  return [new Request("https://nikkecollection.com/api/stats"), {
    DB: db,
    ALLOWED_ORIGINS: "https://nikkecollection.com",
    READ_RATE_LIMITER: { limit: async () => ({ success: true }) },
    USAGE_GUARD_DB: { prepare: () => ({ first: async () => ({
      action: "normal",
      observed_at: now,
      period_start: "2026-10-01T00:00:00.000Z",
      period_end: "2026-11-01T00:00:00.000Z",
      evidence_hash: "a".repeat(64),
    }) }) },
  }];
}

test("compact and raw readers return the same public payload across date bases", async (t) => {
  const db = fixture(t);
  db.sqlite.exec(`
    INSERT INTO event_aggregates_game_day VALUES('2026-10-20','SR',9,0,'purple',2,'no_great_success',0,4,8,0,3);
  `);
  const args = statsRequest(t, db);
  const compact = await handleCompactStats(...args);
  const raw = await handleStats(...args);
  const body = await compact.json();
  assert.equal(compact.headers.get("ETag"), raw.headers.get("ETag"));
  assert.deepEqual(body, await raw.json());
  assert.deepEqual(body.summary, {
    events: 9, attempts: 16, greatSuccesses: 3, greatSuccessRate: 3 / 16,
    todayEvents: 3, todayAttempts: 6, todayGreatSuccesses: 3,
    mostUsedKit: "blue", mostUsedKitPieces: 80,
  });
});

test("a write between D1 round trips cannot split the totals and game-day snapshots", async (t) => {
  const db = fixture(t);
  const args = statsRequest(t, db);
  let settled = false;
  async function settleAfter(result) {
    if (!settled) {
      settled = true;
      db.sqlite.exec(`
        UPDATE event_aggregates_game_day SET events=4, attempts=8, great_successes=4
        WHERE date_key='2026-10-21';
      `);
    }
    return result;
  }
  function interleave(statement) {
    return {
      ...statement,
      bind: (...values) => interleave(statement.bind(...values)),
      all: () => settleAfter(statement.all()),
    };
  }
  const prepare = db.prepare.bind(db);
  const batch = db.batch.bind(db);
  db.prepare = (sql) => interleave(prepare(sql));
  db.batch = (statements) => settleAfter(batch(statements));

  const before = await (await handleCompactStats(...args)).json();
  const after = await (await handleCompactStats(...args)).json();
  assert.deepEqual([before.summary.events, before.summary.todayEvents], [5, 3]);
  assert.deepEqual([after.summary.events, after.summary.todayEvents], [6, 4]);
});

test("compact legacy read models preserve cumulative totals and the separate current game-day basis", (t) => {
  const db = fixture(t);
  assert.deepEqual(row(db, "SELECT * FROM stats_public_totals"), {
    grade: "R", level: 1, kit: "blue", events: 5, attempts: 8, great_successes: 3,
  });
  assert.deepEqual(row(db, "SELECT * FROM stats_public_game_day"), {
    date_key: "2026-10-21", events: 3, attempts: 6, great_successes: 3,
  });
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM event_aggregates").get().n, 1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM event_aggregates_game_day").get().n, 1);
});

test("legacy settlement and compact summaries commit or roll back together without changing attempt-based rates", async (t) => {
  const db = fixture(t);
  const input = {
    dateKey: "2026-10-21", grade: "R", level: 1, expBucket: 0, kit: "blue",
    recommendedUses: 3, outcome: "great_success", successAttempt: 2, nowSeconds: 3,
  };
  await db.batch([kitResultAggregateStatement(db, input)]);
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_totals"), {
    events: 6, attempts: 10, great_successes: 4,
  });
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_game_day"), {
    events: 4, attempts: 8, great_successes: 4,
  });
  await assert.rejects(db.batch([
    kitResultAggregateStatement(db, input),
    db.prepare("INSERT INTO stats_public_totals VALUES('invalid',0,'blue',-1,0,0)"),
  ]));
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM event_aggregates_game_day"), {
    events: 4, attempts: 8, great_successes: 4,
  });
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_totals"), {
    events: 6, attempts: 10, great_successes: 4,
  });
});

test("retried O/X settlements count once in the public stats and ancillary aggregates", async (t) => {
  const db = fixture(t);
  const req = new Request("https://nikkecollection.com/api/events");
  const now = Date.parse("2026-10-22T12:00:00Z") / 1000;
  for (const [eventId, outcome, successAttempt] of [
    ["confirmed-o", "great_success", 2],
    ["confirmed-x", "no_great_success", null],
  ]) {
    const submission = {
      eventId, sourceHost: "direct", deliveryHealth: null,
      event: { kind: "kit_result", start: { grade: "R", level: 1, exp: 0 },
        kit: "blue", recommendedUses: 4, outcome, successAttempt },
    };
    assert.equal(await commitSubmission(req, { DB: db }, submission, now), false);
    assert.equal(await commitSubmission(req, { DB: db }, submission, now), true);
  }
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_game_day WHERE date_key='2026-10-22'"),
    { events: 2, attempts: 6, great_successes: 1 });
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_totals"),
    { events: 7, attempts: 14, great_successes: 4 });
  for (const table of ["referrer_aggregates_game_day", "client_env_aggregates_game_day"]) {
    assert.equal(row(db, `SELECT sum(events) AS n FROM ${table} WHERE date_key='2026-10-22'`).n, 2);
  }
});

test("an unknown success attempt cannot increment the legacy numerator alone", (t) => {
  const db = fixture(t);
  const statement = kitResultAggregateStatement(db, {
    dateKey: "2026-10-21", grade: "R", level: 1, expBucket: 0, kit: "blue",
    recommendedUses: 3, outcome: "great_success", successAttempt: null, nowSeconds: 3,
  });
  assert.equal(statement, null);
  assert.deepEqual(row(db, "SELECT events,attempts,great_successes FROM stats_public_totals"), {
    events: 5, attempts: 8, great_successes: 3,
  });
});
