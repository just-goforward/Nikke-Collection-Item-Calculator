import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import applyForecastTestSchema from "../../test-schema";
import { requestDecision } from "./decisions";
import { applyPendingDecisions } from "./pending-decisions";

beforeEach(async () => {
  await reset();
  await applyForecastTestSchema(env.FORECAST_DB);
});

it("backs off a malformed decision, processes the next, then dead-letters the poison row", async () => {
  const db = env.FORECAST_DB;
  const now = Date.parse("2026-06-25T08:00:00.000Z");
  const at = new Date(now).toISOString();
  const hash = "a".repeat(64);
  for (const [id, payload] of [["a", "null"], ["b", JSON.stringify({ feedIds: [2], sourceHash: hash })]]) {
    await db.batch([
      db.prepare(`INSERT INTO forecast_v2_decision_requests
        (decision_id,type,payload_json,payload_hash,expected_calendar_revision,expires_at,status,created_at)
        VALUES(?,'solo_review',?,?,0,?,'resolved',?)`).bind(id, payload, hash, at, at),
      db.prepare("INSERT INTO forecast_v2_consumed_interactions VALUES(?,?,?)").bind(id, id, at),
      db.prepare(`INSERT INTO forecast_v2_decision_results VALUES(?,?,'{"action":"bno"}',?)`)
        .bind(id, id, at),
    ]);
  }
  await expect(applyPendingDecisions(db, now)).rejects.toThrow(TypeError);
  expect(await applyPendingDecisions(db, now + 60_000)).toEqual({ applied: false });
  expect(await db.prepare("SELECT decision_id FROM forecast_v2_admin_commands").first("decision_id")).toBe("b");
  await expect(applyPendingDecisions(db, now + 15 * 60_000)).rejects.toThrow(TypeError);
  await expect(applyPendingDecisions(db, now + 75 * 60_000)).rejects.toThrow(TypeError);
  expect(await applyPendingDecisions(db, now + 120 * 60_000)).toEqual({ applied: false });
  expect(await db.prepare("SELECT status FROM forecast_v2_decision_requests WHERE decision_id='a'")
    .first("status")).toBe("stale");
  expect(await db.prepare("SELECT state FROM forecast_ops_alerts").first("state")).toBe("open");
});

it.each([
  ["maintenance", false],
  ["collaboration", false],
  ["maintenance", true],
  ["grant_date", false],
  ["grant_quantity", false],
  ["grant_date", true],
] as const)("removes the failing option for %s (alternative=%s)", async (type, alternative) => {
  const db = env.FORECAST_DB;
  const now = "2026-06-25T08:00:00.000Z";
  await requestDecision(
    db,
    {
      id: "review",
      type,
      environment: "staging",
      eventId: null,
      sourceHash: "a".repeat(64),
      feedIds: [2],
      title: "검토",
      url: "https://game.naver.com/lounge/nikke/board/detail/2",
      options: [
        { id: "bad", label: "실패" },
        ...(alternative ? [{ id: "remaining", label: "2026-06-25" }] : []),
      ],
      extracted: { startAt: now, endAt: now },
    },
    now,
  );
  await db.batch([
    db.prepare("INSERT INTO forecast_v2_consumed_interactions VALUES('i','review',?)").bind(now),
    db
      .prepare("INSERT INTO forecast_v2_decision_results VALUES('review','i',?,?)")
      .bind(JSON.stringify({ action: "opt", optionId: "bad" }), now),
    db.prepare(
      "UPDATE forecast_v2_decision_requests SET status='resolved' WHERE decision_id='review'",
    ),
  ]);
  expect((await applyPendingDecisions(db, Date.parse(now))).failure).toBeDefined();
  expect(await applyPendingDecisions(db, Date.parse(now))).toEqual({ applied: false });
  const requests = (
    await db
      .prepare("SELECT payload_json FROM forecast_v2_decision_requests WHERE status='pending'")
      .all<{ payload_json: string }>()
  ).results;
  const exhaustedGrant = type.startsWith("grant_") && !alternative;
  expect(requests).toHaveLength(exhaustedGrant ? 0 : 1);
  if (!exhaustedGrant) {
    const payload = JSON.parse(requests[0]!.payload_json);
    expect(payload.options).toEqual(alternative ? [{ id: "remaining", label: "2026-06-25" }] : []);
    if (!alternative) expect(payload.extracted).toBeUndefined();
  }
  expect(
    await db
      .prepare(
        "SELECT COUNT(*) n FROM forecast_ops_alerts WHERE error_code='grant_decision_options_exhausted'",
      )
      .first("n"),
  ).toBe(exhaustedGrant ? 1 : 0);
  expect(
    await db
      .prepare("SELECT COUNT(*) n FROM forecast_v2_admin_commands WHERE decision_id='review'")
      .first("n"),
  ).toBe(1);
  expect(
    await db
      .prepare("SELECT status FROM forecast_v2_decision_requests WHERE decision_id='review'")
      .first("status"),
  ).toBe("stale");
});
