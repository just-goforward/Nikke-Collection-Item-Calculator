import { describe, expect, it } from "vitest";
import { buildSnapshot } from "../../../../shared/certifiedSupplyBuild";
import {
  activeSoloRaidBlackoutPeriods,
  deferSoloRaidWindowPastBlackouts,
  deriveExactSoloRaidCadence,
  estimateCertifiedSoloRounds,
  OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
  predictMedianSoloRaid,
  SOLO_RAID_ROUND_HISTORY,
  type SoloRaidBlackoutPeriod,
  type SoloRaidRound,
} from "../../../../shared/soloRaidCadence";

const roundsThroughS44: SoloRaidRound[] = [
  ...SOLO_RAID_ROUND_HISTORY,
  { round: 41, startGameDate: "2026-09-24", status: "as_announced", sourceFeedId: 0 },
  { round: 42, startGameDate: "2026-10-15", status: "as_announced", sourceFeedId: 0 },
  { round: 43, startGameDate: "2026-11-12", status: "as_announced", sourceFeedId: 0 },
  { round: 44, startGameDate: "2026-12-10", status: "as_announced", sourceFeedId: 0 },
];

describe("solo raid blackout deferral", () => {
  it("defers median-v2 S45 primary and alternative estimates past the Raid Rush blackout", () => {
    const result = predictMedianSoloRaid({
      confirmedRounds: roundsThroughS44,
      previousStart: "2026-12-10T03:00:00.000Z",
      previousEnd: "2026-12-16T19:59:59.000Z",
      asOf: "2026-12-08T00:51:00.000Z",
      blackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    });
    expect(result.primary.status).toBe("prediction");
    expect(result.primary.offsetDays).toBe(0);
    expect(result.primary.start).toBe("2027-01-28T03:00:00.000Z");
    expect(result.primary.end).toBe("2027-02-03T19:59:59.000Z");
    expect(result.primary.expectedNotice).toBe("2027-01-22T08:00:00.000Z");
    expect(result.secondary?.start).toBe("2027-01-28T03:00:00.000Z");
  });

  it("does not enter overdue waiting status during the blackout, and resumes daily waiting after it ends", () => {
    const midBlackout = predictMedianSoloRaid({
      confirmedRounds: roundsThroughS44,
      previousStart: "2026-12-10T03:00:00.000Z",
      previousEnd: "2026-12-16T19:59:59.000Z",
      asOf: "2027-01-10T03:00:00.000Z",
      blackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    });
    expect(midBlackout.primary.status).toBe("prediction");
    expect(midBlackout.primary.offsetDays).toBe(0);
    expect(midBlackout.primary.start).toBe("2027-01-28T03:00:00.000Z");

    const afterBlackout = predictMedianSoloRaid({
      confirmedRounds: roundsThroughS44,
      previousStart: "2026-12-10T03:00:00.000Z",
      previousEnd: "2026-12-16T19:59:59.000Z",
      asOf: "2027-01-29T03:00:00.000Z",
      blackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    });
    expect(afterBlackout.primary.status).toBe("공지 대기");
    expect(afterBlackout.primary.offsetDays).toBe(2);
    expect(afterBlackout.primary.start).toBe("2027-01-30T03:00:00.000Z");
  });

  it("handles exact boundary dates and consecutive blackouts, and rejects invalid blackout windows", () => {
    // Ends 2026-12-31 04:59:59 KST (just before blackout game day 2026-12-31 starts): must not defer.
    const beforeBoundary = deferSoloRaidWindowPastBlackouts(
      Date.parse("2026-12-24T03:00:00.000Z"),
      Date.parse("2026-12-30T19:59:59.000Z"),
      OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    );
    expect(new Date(beforeBoundary.start).toISOString()).toBe("2026-12-24T03:00:00.000Z");

    // Overlaps 2026-12-31 by one day: must defer to 2027-01-28.
    const crossingBoundary = deferSoloRaidWindowPastBlackouts(
      Date.parse("2026-12-25T03:00:00.000Z"),
      Date.parse("2026-12-31T19:59:59.000Z"),
      OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    );
    expect(new Date(crossingBoundary.start).toISOString()).toBe("2027-01-28T03:00:00.000Z");

    const consecutive: SoloRaidBlackoutPeriod[] = [
      { id: "part-2", fromGameDate: "2027-01-28", untilGameDate: "2027-02-03" },
      ...OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    ];
    const chained = deferSoloRaidWindowPastBlackouts(
      Date.parse("2027-01-07T03:00:00.000Z"),
      Date.parse("2027-01-13T19:59:59.000Z"),
      consecutive,
    );
    expect(new Date(chained.start).toISOString()).toBe("2027-02-04T03:00:00.000Z");

    expect(() =>
      deferSoloRaidWindowPastBlackouts(
        Date.parse("2027-01-07T03:00:00.000Z"),
        Date.parse("2027-01-13T19:59:59.000Z"),
        [{ id: "bad", fromGameDate: "2027-01-27", untilGameDate: "2026-12-31" }],
      ),
    ).toThrow("solo_raid_blackout_invalid");
  });

  it("defers Thursday-snapped v1 cadence estimates past Raid Rush without colliding subsequent rounds", () => {
    const cadence = deriveExactSoloRaidCadence(roundsThroughS44);
    const baseline = estimateCertifiedSoloRounds({
      anchor: { round: 44, startGameDate: "2026-12-10" },
      cadence,
      count: 2,
    });
    expect(baseline).toEqual([
      { round: 45, startGameDate: "2027-01-07" },
      { round: 46, startGameDate: "2027-02-11" },
    ]);
    const estimates = estimateCertifiedSoloRounds({
      anchor: { round: 44, startGameDate: "2026-12-10" },
      cadence,
      count: 2,
      blackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    });
    expect(estimates).toEqual([
      { round: 45, startGameDate: "2027-01-28" },
      { round: 46, startGameDate: "2027-03-04" },
    ]);

    // V1 snapshot built mid-blackout does not trigger overdue delay or unverified S45 warnings.
    const v1MidBlackout = buildSnapshot({
      asOf: "2027-01-10T03:00:00.000Z",
      revision: "v1-mid-blackout",
      sourceHash: "b".repeat(64),
      sourceStatus: "healthy",
      cadenceVersion: "observed-mean-thursday-v1",
      confirmedRounds: roundsThroughS44.slice(SOLO_RAID_ROUND_HISTORY.length),
      soloBlackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
      soloPeriods: [
        {
          round: 44,
          effectiveFrom: "2026-12-10T03:00:00.000Z",
          effectiveUntil: "2026-12-16T19:59:59.000Z",
          scheduleStatus: "confirmed",
        },
      ],
      collaborationPeriods: [],
    });
    expect(v1MidBlackout.delayState.offsetDays).toBe(0);
    expect(v1MidBlackout.soloRounds.find((r) => r.round === 45)).toMatchObject({
      status: "estimated",
      startGameDate: "2027-01-28",
    });
    expect(v1MidBlackout.warnings).not.toContain("healthy_no_announcement_delayed");
    expect(v1MidBlackout.warnings).not.toContain("unverified_solo_round:r45");

    // Once past the deferred 2027-01-28 start without an announcement, v1 delay advances immediately to 2027-02-04.
    const v1AfterBlackout = buildSnapshot({
      asOf: "2027-01-29T03:00:00.000Z",
      revision: "v1-after-blackout",
      sourceHash: "b".repeat(64),
      sourceStatus: "healthy",
      cadenceVersion: "observed-mean-thursday-v1",
      confirmedRounds: roundsThroughS44.slice(SOLO_RAID_ROUND_HISTORY.length),
      soloBlackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
      soloPeriods: [
        {
          round: 44,
          effectiveFrom: "2026-12-10T03:00:00.000Z",
          effectiveUntil: "2026-12-16T19:59:59.000Z",
          scheduleStatus: "confirmed",
        },
      ],
      collaborationPeriods: [],
    });
    expect(v1AfterBlackout.delayState.offsetDays).toBe(7);
    expect(v1AfterBlackout.soloRounds.find((r) => r.round === 45)).toMatchObject({
      status: "estimated",
      startGameDate: "2027-02-04",
    });
  });

  it("activates official blackouts only at or after their announcement timestamp", () => {
    expect(
      activeSoloRaidBlackoutPeriods(
        OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
        "2026-11-22T23:59:59.000Z",
      ),
    ).toEqual([]);
    expect(
      activeSoloRaidBlackoutPeriods(
        OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
        "2026-11-23T02:01:04.000Z",
      ).map((p) => p.id),
    ).toEqual(["raid-rush-2026-12"]);
  });

  it("keeps confirmed solo announcements intact even if they overlap a blackout period", () => {
    const snap = buildSnapshot({
      asOf: "2026-12-08T00:51:00.000Z",
      revision: "confirmed-override-test",
      sourceHash: "a".repeat(64),
      cadenceVersion: "observed-median-v2",
      confirmedRounds: roundsThroughS44.slice(SOLO_RAID_ROUND_HISTORY.length),
      soloBlackoutPeriods: OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
      soloPeriods: [
        {
          round: 44,
          effectiveFrom: "2026-12-10T03:00:00.000Z",
          effectiveUntil: "2026-12-16T19:59:59.000Z",
          scheduleStatus: "confirmed",
        },
        {
          round: 45,
          effectiveFrom: "2027-01-14T03:00:00.000Z",
          effectiveUntil: "2027-01-20T19:59:59.000Z",
          scheduleStatus: "confirmed",
        },
      ],
      collaborationPeriods: [],
    });
    expect(snap.soloRounds.find((r) => r.round === 45)).toMatchObject({
      status: "confirmed",
      startGameDate: "2027-01-14",
    });
    expect(snap.events.filter((e) => e.kind === "solo" && e.round === 45)).toHaveLength(7);
  });
});
