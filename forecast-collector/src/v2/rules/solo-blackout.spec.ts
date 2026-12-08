import { hash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCertifiedForecastIdentity } from "../../../../shared/certifiedForecastIdentity";
import {
  assertCertifiedSupplySnapshot,
  type CertifiedSupplyBuildInput,
  createCertifiedSupplyRule,
  viewCertifiedSupplySnapshot,
} from "../../../../shared/certifiedSupply";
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
  const s43: CertifiedSupplyBuildInput = {
    cadenceVersion: "observed-median-v2",
    asOf: "2026-11-25T00:00:00Z",
    revision: "blackout-aging",
    sourceHash: "a".repeat(64),
    confirmedRounds: roundsThroughS44.slice(SOLO_RAID_ROUND_HISTORY.length, -1),
    soloPeriods: [{
      round: 43,
      effectiveFrom: "2026-11-12T03:00:00.000Z",
      effectiveUntil: "2026-11-18T19:59:59.000Z",
      scheduleStatus: "confirmed",
    }],
    collaborationPeriods: [],
    horizonDays: 160,
  };

  it("ages the persisted median predictions and rewards like a rebuild within adopted coverage", () => {
    const soloBlackoutPeriods = [
      { id: "custom", fromGameDate: "2027-03-01", untilGameDate: "2027-03-03" },
      ...OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    ];
    const change = "2027-01-01T05:00:00+09:00";
    const input = {
      ...s43, soloBlackoutPeriods,
      rules: [
        createCertifiedSupplyRule("2026-11-01T05:00:00+09:00", change),
        { ...createCertifiedSupplyRule(change), id: "new-year" },
      ],
    };
    const adopted = assertCertifiedSupplySnapshot(JSON.parse(JSON.stringify(buildSnapshot(input))));
    const asOf = "2026-12-26T00:00:00Z";
    const view = viewCertifiedSupplySnapshot(adopted, asOf);
    const rebuilt = buildSnapshot({ ...input, asOf });
    const estimates = view.soloRounds.filter((r) => r.status === "estimated");
    expect(estimates.slice(0, 3).map((r) => r.startGameDate)).toEqual([
      "2027-01-28", "2027-03-04", "2027-04-01",
    ]);
    expect(view.delayState.offsetDays).toBe(49);
    expect(view.delayState).toEqual(rebuilt.delayState);
    const adoptedEstimates = adopted.soloRounds.filter((r) => r.status === "estimated");
    expect(estimates).toEqual(rebuilt.soloRounds.filter((r) => adoptedEstimates.some((old) => old.round === r.round)));
    expect(view.events.filter((e) => e.kind === "solo" && e.status === "estimated")).toEqual(
      rebuilt.events.filter((e) => e.kind === "solo" && e.status === "estimated" && e.at < adopted.coverage.until),
    );
  });

  it("retains pre-blackout wire bytes and identities for omitted and empty windows", async () => {
    for (const input of [s43, { ...s43, soloBlackoutPeriods: [] }]) {
      const snapshot = buildSnapshot(input);
      expect(hash("sha256", JSON.stringify(snapshot))).toBe("7e74c2b9b576f081cd1457c3e9c3c35d6fddc65d4229cf60460c1be055528fa7");
      expect((await createCertifiedForecastIdentity(snapshot)).snapshotHash).toBe("11b09b5039f43caab1210af35e7aa0a4238c8eacb20b0a4bd89f7b6f73a6fc0f");
      const view = viewCertifiedSupplySnapshot(snapshot, "2026-12-26T00:00:00Z");
      expect(view.soloRounds.find((r) => r.round === 44)?.startGameDate).toBe("2026-12-27");
    }
  });

  it("rejects malformed blackout metadata on the snapshot wire", () => {
    const snapshot = buildSnapshot(s43);
    const [period] = OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS;
    for (const soloBlackoutPeriods of [
      null, {}, Array(1), [null], [Object.create(period)], [{ ...period, extra: true }], [{ ...period, id: " " }],
      [{ ...period, fromGameDate: "2026-02-30" }], [{ ...period, untilGameDate: "2026-01-01" }],
      [{ ...period, sourceFeedId: -1 }], [{ ...period, announcedAt: "2026-11-23" }],
    ]) {
      expect(() => assertCertifiedSupplySnapshot({ ...snapshot, soloBlackoutPeriods })).toThrow();
    }
  });

  it("advances an already delayed Thursday after blackout and cascades later deferrals", () => {
    const snapshot = buildSnapshot({
      ...s43,
      cadenceVersion: "observed-mean-thursday-v1",
      delayState: { anchorRound: 43, anchorGameDate: "2026-11-12", offsetDays: 21 },
      asOf: "2027-01-29T03:00:00.000Z",
      sourceStatus: "healthy",
      soloBlackoutPeriods: [
        ...OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
        { id: "spring", fromGameDate: "2027-03-10", untilGameDate: "2027-04-28" },
      ],
    });
    expect(snapshot.soloRounds.find((r) => r.round === 44)).toMatchObject({
      status: "estimated", startGameDate: "2027-02-04",
    });
    expect(snapshot.delayState.offsetDays).toBe(56);
    const estimates = snapshot.soloRounds.filter((r) => r.status === "estimated");
    expect(estimates[1]?.startGameDate).toBe("2027-04-29");
    for (const [i, round] of estimates.entries()) {
      if (i) expect(round.startGameDate > estimates[i - 1]!.startGameDate).toBe(true);
    }
  });

  it("links unnumbered confirmations inside and after a blackout without accepting duplicates", () => {
    const confirmed = (date: string, end: string) => ({
      effectiveFrom: `${date}T03:00:00Z`,
      effectiveUntil: `${end}T19:59:59Z`,
      scheduleStatus: "confirmed" as const,
    });
    const build = (
      period: ReturnType<typeof confirmed>,
      soloBlackoutPeriods: readonly SoloRaidBlackoutPeriod[] = OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
    ) => buildSnapshot({
      ...s43,
      soloBlackoutPeriods,
      soloPeriods: [{ ...confirmed("2026-12-10", "2026-12-16"), round: 44 }, period],
    });
    for (const [date, end] of [["2026-12-31", "2027-01-06"], ["2027-01-28", "2027-02-03"]] as const) {
      const snapshot = build(confirmed(date, end));
      expect(snapshot.soloRounds.find((r) => r.round === 45)).toMatchObject({
        status: "confirmed", startGameDate: date,
      });
      expect(snapshot.events.filter((e) => e.kind === "solo" && e.round === 45 && e.status === "confirmed")).toHaveLength(7);
    }
    expect(() => build(confirmed("2026-12-11", "2026-12-17"))).toThrow("certified_solo_round_duplicate");
    const lastDay = confirmed("2027-01-27", "2027-02-02");
    for (const periods of [
      OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS,
      [
        { id: "part-1", fromGameDate: "2026-12-31", untilGameDate: "2027-01-20" },
        { id: "part-2", fromGameDate: "2027-01-21", untilGameDate: "2027-01-27" },
      ],
    ]) {
      const snapshot = build(lastDay, periods);
      expect(snapshot.soloRounds.find((r) => r.round === 45)).toMatchObject({
        status: "confirmed", startGameDate: "2027-01-27",
      });
      expect(snapshot.events.filter((e) => e.kind === "solo" && e.round === 45 && e.status === "confirmed")).toHaveLength(7);
    }
  });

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
