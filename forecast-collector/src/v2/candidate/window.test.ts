import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { fromWire } from "../../../../shared/certifiedRational";
import {
  deriveCertifiedDailySupply,
  viewCertifiedSupplySnapshot,
} from "../../../../shared/certifiedSupply";
import { publicationCandidate } from "../../../../shared/forecastPublication";
import { OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS } from "../../../../shared/soloRaidCadence";
import { supplyForecastCandidateSchema } from "../../../../shared/supplyForecastCandidate";
import { executeTestSql } from "../../../../shared/testD1Sql";
import schema from "../../test-schema";
import { collectorTestEnv } from "../ingest/test-support/env";
import { now, seed } from "./fixture";
import { runV2CandidateUnit } from "./index";

const db = env.FORECAST_DB;
const configuration = { ...collectorTestEnv, FORECAST_V2_MODE: "on" as const };
beforeEach(async () => {
  await reset();
  await executeTestSql(db, schema, applyD1Migrations);
  await seed(db);
});

async function collaborations(prefix: string, count: number, start: string, end: string) {
  for (let index = 0; index < count; index += 1) {
    const id = `${prefix}-${index}`;
    await db
      .prepare(`INSERT INTO forecast_v2_calendar_revisions
      (event_id,revision,kind,status,starts_at,ends_at,source_feed_ids_json,created_at)
      VALUES(?,1,'collaboration','confirmed',?,?,'[41]',?)`)
      .bind(id, start, end, start)
      .run();
    await db.prepare("INSERT INTO forecast_v2_calendar_heads VALUES(?,1)").bind(id).run();
  }
}

it("ignores more than forty expired and far-future collaborations before the sentinel", async () => {
  await collaborations("expired", 41, "2024-01-01T00:00:00Z", "2024-01-28T00:00:00Z");
  await collaborations("future", 41, "2030-01-01T00:00:00Z", "2030-01-28T00:00:00Z");
  await collaborations("current", 1, "2026-10-15T03:00:00Z", "2026-10-22T19:59:59Z");
  expect(await runV2CandidateUnit(configuration, now)).toEqual({ outcome: "built" });
  const payload = await db
    .prepare("SELECT payload_json FROM forecast_candidates")
    .first<string>("payload_json");
  expect(JSON.parse(payload!).schedule.collaborationPeriods).toEqual([
    {
      effectiveFrom: "2026-10-15T03:00:00Z",
      effectiveUntil: "2026-10-22T19:59:59Z",
    },
  ]);
  expect(await runV2CandidateUnit(configuration, now)).toEqual({ outcome: "unchanged" });
  // Seeds and builds two full candidates; exceeds the 5 s default under suite load.
}, 30_000);

it("holds without creating a candidate when more than forty relevant events remain", async () => {
  await collaborations("current", 41, "2026-10-15T03:00:00Z", "2026-10-22T19:59:59Z");
  expect(await runV2CandidateUnit(configuration, now)).toEqual({
    outcome: "held",
    reason: "candidate_admission_capacity",
  });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_candidates").first("n")).toBe(0);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM runtime_candidate_cache").first("n")).toBe(0);
  expect(await runV2CandidateUnit(configuration, now + 60000)).toEqual({
    outcome: "held",
    reason: "candidate_admission_capacity",
  });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM forecast_ops_alerts").first("n")).toBe(1);
  expect(
    await db.prepare("SELECT occurrence_count FROM forecast_ops_alerts").first("occurrence_count"),
  ).toBe(1);
});

it("builds after years of post-bundle solo history and expired collaborations/grants", async () => {
  const base = Date.parse("2026-10-15T12:00:00+09:00");
  const day = 86400000;
  for (let round = 43; round <= 100; round += 1) {
    const start = new Date(base + (round - 42) * 28 * day).toISOString();
    const end = new Date(Date.parse(start) + 6 * day + 17 * 3600000 - 1000).toISOString();
    await db
      .prepare(`INSERT INTO forecast_v2_calendar_revisions
      (event_id,revision,kind,status,starts_at,ends_at,prediction_provenance_json,source_feed_ids_json,created_at)
      VALUES(?,1,'solo','confirmed',?,?,?,'[41]',?)`)
      .bind(`growth${round}`, start, end, JSON.stringify({ round }), start)
      .run();
    await db
      .prepare("INSERT INTO forecast_v2_calendar_heads VALUES(?,1)")
      .bind(`growth${round}`)
      .run();
    await db
      .prepare("INSERT INTO forecast_v2_grant_revisions VALUES(?,1,?,1,0,NULL,?)")
      .bind(`growth${round}`, start.slice(0, 10), start)
      .run();
    await db
      .prepare("INSERT INTO forecast_v2_grant_heads VALUES(?,1,?,1,0)")
      .bind(`growth${round}`, start.slice(0, 10))
      .run();
  }
  await collaborations("old-growth", 60, "2026-01-01T00:00:00Z", "2026-01-28T00:00:00Z");
  const at = base + 58 * 28 * day + 2 * day;
  expect(await runV2CandidateUnit(configuration, at)).toEqual({ outcome: "built" });
  const json = await db
    .prepare("SELECT payload_json FROM forecast_candidates")
    .first<string>("payload_json");
  const candidate = JSON.parse(json!);
  expect(candidate.grants).toHaveLength(1);
  expect(candidate.grants[0].id).toContain("growth100");
  expect(
    candidate.schedule.soloPeriods.find((period: { round: number }) => period.round === 101),
  ).toMatchObject({ effectiveFrom: new Date(base + 59 * 28 * day).toISOString() });
  expect(await runV2CandidateUnit(configuration, at)).toEqual({ outcome: "unchanged" });
  // Seeds ~60 seasons of history plus 60 collaborations; exceeds the 5 s default under suite load.
}, 30_000);

it("builds and validates a publication candidate when a future confirmed anchor leaves fewer than three solo periods in the horizon", async () => {
  for (const [round, start, end] of [
    [43, "2026-11-12T03:00:00.000Z", "2026-11-18T19:59:59.000Z"],
    [44, "2026-12-10T03:00:00.000Z", "2026-12-16T19:59:59.000Z"],
  ] as const) {
    await db
      .prepare(`INSERT INTO forecast_v2_post_versions VALUES(?,?,?,?,56,?,?,?)`)
      .bind(String(round), String(round), start, "b".repeat(64), start, start, `Season ${round}`)
      .run();
    await db
      .prepare(`INSERT INTO forecast_v2_calendar_revisions
      (event_id,revision,kind,status,starts_at,ends_at,prediction_provenance_json,source_feed_ids_json,created_at)
      VALUES(?,1,'solo','confirmed',?,?,?,?,?)`)
      .bind(`solo${round}`, start, end, JSON.stringify({ round }), JSON.stringify([round]), start)
      .run();
    await db.prepare("INSERT INTO forecast_v2_calendar_heads VALUES(?,1)").bind(`solo${round}`).run();
  }

  // Two periods: S43 ended >7 days ago, S44 is confirmed ahead, S45 is estimated after Raid Rush inside the 57-day window, S46 falls past it.
  const atTwoPeriods = Date.parse("2026-12-08T00:51:00.000Z");
  expect(await runV2CandidateUnit(configuration, atTwoPeriods)).toEqual({ outcome: "built" });
  const twoPeriodPayload = await db
    .prepare("SELECT payload_json FROM forecast_candidates ORDER BY created_at DESC LIMIT 1")
    .first<string>("payload_json");
  if (!twoPeriodPayload) throw new Error("expected persisted two-period candidate");
  const twoPeriodCandidate = publicationCandidate(JSON.parse(twoPeriodPayload));
  expect(twoPeriodCandidate.schedule.soloPeriods).toEqual([
    {
      round: 44,
      segment: 1,
      scheduleStatus: "confirmed",
      effectiveFrom: "2026-12-10T03:00:00.000Z",
      effectiveUntil: "2026-12-16T19:59:59.000Z",
    },
    {
      round: 45,
      segment: 1,
      scheduleStatus: "estimated",
      effectiveFrom: "2027-01-28T03:00:00.000Z",
      effectiveUntil: "2027-02-03T19:59:59.000Z",
    },
  ]);
  expect(await runV2CandidateUnit(configuration, atTwoPeriods)).toEqual({ outcome: "unchanged" });

  // Empty soloPeriods remains rejected, and non-segmented legacy schedule-kit-v2 still requires at least three periods.
  expect(
    supplyForecastCandidateSchema.safeParse({
      ...twoPeriodCandidate,
      schedule: { ...twoPeriodCandidate.schedule, soloPeriods: [] },
    }).success,
  ).toBe(false);
  expect(
    supplyForecastCandidateSchema.safeParse({
      ...twoPeriodCandidate,
      payloadVersion: 3,
      rulesVersion: "schedule-kit-v2",
      grants: undefined,
      certifiedSnapshot: undefined,
      schedule: {
        ...twoPeriodCandidate.schedule,
        soloPeriods: twoPeriodCandidate.schedule.soloPeriods.map(({ round: _r, segment: _s, ...period }) => period),
      },
    }).success,
  ).toBe(false);

  // One period: S44 ended >7 days ago and S45 is confirmed 34 days ahead so S46 starts past the 57-day window.
  await db
    .prepare(`INSERT INTO forecast_v2_post_versions VALUES('45','45','2027-01-28T03:00:00.000Z',?,56,'2027-01-28T03:00:00.000Z','2027-01-28T03:00:00.000Z','Season 45')`)
    .bind("c".repeat(64))
    .run();
  await db
    .prepare(`INSERT INTO forecast_v2_calendar_revisions
    (event_id,revision,kind,status,starts_at,ends_at,prediction_provenance_json,source_feed_ids_json,created_at)
    VALUES('solo45',1,'solo','confirmed','2027-01-28T03:00:00.000Z','2027-02-03T19:59:59.000Z','{"round":45}','[45]','2026-12-24T00:00:00.000Z')`)
    .run();
  await db.prepare("INSERT INTO forecast_v2_calendar_heads VALUES('solo45',1)").run();
  const atOnePeriod = Date.parse("2026-12-25T00:51:00.000Z");
  expect(await runV2CandidateUnit(configuration, atOnePeriod)).toEqual({ outcome: "built" });
  const onePeriodPayload = await db
    .prepare("SELECT payload_json FROM forecast_candidates ORDER BY rowid DESC LIMIT 1")
    .first<string>("payload_json");
  if (!onePeriodPayload) throw new Error("expected persisted one-period candidate");
  const onePeriodCandidate = publicationCandidate(JSON.parse(onePeriodPayload));
  expect(onePeriodCandidate.schedule.soloPeriods).toEqual([
    {
      round: 45,
      segment: 1,
      scheduleStatus: "confirmed",
      effectiveFrom: "2027-01-28T03:00:00.000Z",
      effectiveUntil: "2027-02-03T19:59:59.000Z",
    },
  ]);
}, 30_000);

it("zeros regular solo raid rewards during the Raid Rush blackout while keeping S44, dispatch, shop, and weekly kits intact", async () => {
  for (const [round, start, end] of [
    [43, "2026-11-12T03:00:00.000Z", "2026-11-18T19:59:59.000Z"],
    [44, "2026-12-10T03:00:00.000Z", "2026-12-16T19:59:59.000Z"],
  ] as const) {
    await db
      .prepare(`INSERT INTO forecast_v2_post_versions VALUES(?,?,?,?,56,?,?,?)`)
      .bind(String(round), String(round), start, "d".repeat(64), start, start, `Season ${round}`)
      .run();
    await db
      .prepare(`INSERT INTO forecast_v2_calendar_revisions
      (event_id,revision,kind,status,starts_at,ends_at,prediction_provenance_json,source_feed_ids_json,created_at)
      VALUES(?,1,'solo','confirmed',?,?,?,?,?)`)
      .bind(`solo${round}`, start, end, JSON.stringify({ round }), JSON.stringify([round]), start)
      .run();
    await db.prepare("INSERT INTO forecast_v2_calendar_heads VALUES(?,1)").bind(`solo${round}`).run();
  }

  const at = Date.parse("2026-12-08T00:51:00.000Z");
  expect(await runV2CandidateUnit(configuration, at, { soloBlackoutPeriods: [] })).toEqual({
    outcome: "built",
  });
  const unblockedPayload = await db
    .prepare("SELECT payload_json FROM forecast_candidates ORDER BY rowid DESC LIMIT 1")
    .first<string>("payload_json");
  if (!unblockedPayload) throw new Error("expected baseline candidate");
  const unblocked = publicationCandidate(JSON.parse(unblockedPayload));

  expect(
    await runV2CandidateUnit(configuration, at, {
      soloBlackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    }),
  ).toEqual({ outcome: "built" });
  const blackoutPayload = await db
    .prepare("SELECT payload_json FROM forecast_candidates ORDER BY rowid DESC LIMIT 1")
    .first<string>("payload_json");
  if (!blackoutPayload) throw new Error("expected blackout candidate");
  const blackout = publicationCandidate(JSON.parse(blackoutPayload));
  expect(blackout.candidateId).not.toBe(unblocked.candidateId);

  const inBlackout = (date: string) => date >= "2026-12-31" && date <= "2027-01-27";
  const unblockedSnap = unblocked.certifiedSnapshot;
  const blackoutSnap = blackout.certifiedSnapshot;
  if (!unblockedSnap || !blackoutSnap) throw new Error("expected certified snapshots");

  // Without blackout, phantom S45 rewards land inside 2027-01-07..01-13; with blackout, regular solo rewards are 0.
  expect(
    unblockedSnap.events.filter((e) => e.kind === "solo" && inBlackout(e.gameDate)),
  ).toHaveLength(7);
  expect(
    blackoutSnap.events.filter((e) => e.kind === "solo" && inBlackout(e.gameDate)),
  ).toHaveLength(0);

  // S44 confirmed rewards and recurring dispatch/shop/weekly-kits across the blackout stay identical.
  expect(blackoutSnap.events.filter((e) => e.kind === "solo" && e.round === 44)).toEqual(
    unblockedSnap.events.filter((e) => e.kind === "solo" && e.round === 44),
  );
  for (const kind of ["dispatch", "shop", "weekly-kits"] as const) {
    expect(blackoutSnap.events.filter((e) => e.kind === kind && inBlackout(e.gameDate))).toEqual(
      unblockedSnap.events.filter((e) => e.kind === kind && inBlackout(e.gameDate)),
    );
  }

  // Over the 14-day window starting 2026-12-25, removing phantom S45 strictly reduces expected gain.
  const sum14Days = (snap: typeof blackoutSnap, asOfIso: string) => {
    const viewed = viewCertifiedSupplySnapshot(snap, asOfIso);
    const days = deriveCertifiedDailySupply(viewed).filter((d) => d.offset >= 0 && d.offset <= 14);
    const total: [number, number, number] = [0, 0, 0];
    for (const day of days) {
      for (const k of [0, 1, 2] as const) {
        const rat = fromWire(day.expectedGain[k]);
        total[k] += Number(rat.n) / Number(rat.d);
      }
    }
    return { viewed, days, total };
  };

  const dec25Unblocked = sum14Days(unblockedSnap, "2026-12-25T03:00:00.000Z");
  const dec25Blackout = sum14Days(blackoutSnap, "2026-12-25T03:00:00.000Z");
  expect(dec25Blackout.total[0]).toBeLessThan(dec25Unblocked.total[0]);
  expect(dec25Blackout.total[1]).toBeLessThan(dec25Unblocked.total[1]);
  expect(dec25Blackout.total[2]).toBeLessThan(dec25Unblocked.total[2]);

  // Mid-blackout aging (2027-01-10): S45 stays at 2027-01-28 without entering overdue waiting status,
  // and all 15 days in the H14 horizon (2027-01-10..01-24) contain zero solo events.
  const jan10Blackout = sum14Days(blackoutSnap, "2027-01-10T03:00:00.000Z");
  expect(jan10Blackout.viewed.delayState.offsetDays).toBe(0);
  expect(jan10Blackout.viewed.soloRounds.find((r) => r.round === 45)).toMatchObject({
    startGameDate: "2027-01-28",
    status: "estimated",
  });
  expect(
    jan10Blackout.days.flatMap((d) => d.events).filter((e) => e.kind === "solo"),
  ).toHaveLength(0);
}, 30_000);
