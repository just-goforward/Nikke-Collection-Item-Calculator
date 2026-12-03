import { beforeAll, describe, expect, it } from "vitest";
import { createCertifiedSupplyRule, viewCertifiedSupplySnapshot } from "../../shared/certifiedSupply.ts";
import { GAME_DAY_MS, gameDayStartMs } from "../../shared/gameDay.ts";
import type { SupplyForecastCandidate } from "../../shared/supplyForecastCandidate.ts";
import { comparisonCandidate, COMPARISON_NOW } from "./publication-change.fixtures.ts";
import { comparePublicationChange } from "./publication-change.ts";

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Candidate = Mutable<SupplyForecastCandidate>;
// structuredClone creates writable fixture data even when its source type is readonly.
const copy = <T>(value: T): Mutable<T> => structuredClone(value) as Mutable<T>;
let base: SupplyForecastCandidate;
let rolling: SupplyForecastCandidate;
let short: SupplyForecastCandidate;
let extended: SupplyForecastCandidate;
beforeAll(() => {
  base = comparisonCandidate();
  rolling = comparisonCandidate(COMPARISON_NOW + GAME_DAY_MS);
  short = comparisonCandidate(COMPARISON_NOW, 56);
  extended = comparisonCandidate(COMPARISON_NOW, 57);
});

describe("publication input equivalence", () => {
  it("requires content review for first publication or an unavailable snapshot", () => {
    expect(comparePublicationChange(null, base, COMPARISON_NOW).kind).toBe("content");
    const unknown = copy(base);
    delete unknown.certifiedSnapshot;
    expect(comparePublicationChange(unknown, base, COMPARISON_NOW).kind).toBe("content");
  });

  it("proves a rolling built-in rule, ledger edges and derived profiles routine with enough authority", () => {
    expect(base.certifiedSnapshot!.events).not.toEqual(rolling.certifiedSnapshot!.events);
    expect(base.profiles).not.toEqual(rolling.profiles);
    const result = comparePublicationChange(base, rolling, COMPARISON_NOW + GAME_DAY_MS);
    expect(result.kind).toBe("routine");
    expect(result.coverage.active!.current.future.missing).not.toContain("authority_coverage");
    expect(result.coverage.active!.next.future.missing).not.toContain("authority_coverage");
  });

  it("ignores only generated identity, timestamps and revision, not input hashes", () => {
    const next = copy(base);
    next.candidateId = "forecast-new-generation";
    next.generatedAt = new Date(COMPARISON_NOW + 1).toISOString();
    next.certifiedSnapshot!.revision = "new-generation";
    expect(comparePublicationChange(base, next, COMPARISON_NOW).kind).toBe("routine");
    next.certifiedSnapshot!.sourceHash = "c".repeat(64);
    const result = comparePublicationChange(base, next, COMPARISON_NOW);
    expect(result.kind).toBe("content");
    expect(result.reasons.join(" ")).toContain("원본 자료 변경");
  });

  it.each<[string, (candidate: Candidate) => void]>([
    ["schedule", (value) => { value.schedule.soloEnd = "2026-08-26T18:00:00.000Z"; }],
    ["dispatch", (value) => { Reflect.set(value, "dispatchPolicyId", "unknown-dispatch"); }],
    ["source status", (value) => { value.sourceStatus = "crosschecked"; }],
    ["source identity", (value) => { value.sourceEvidence[0]!.itemId = "other"; }],
    ["source content", (value) => { value.sourceEvidence[0]!.contentHash = "d".repeat(64); }],
    ["source excerpt", (value) => { value.sourceEvidence[0]!.excerpt = "다른 지급 근거"; }],
    ["warnings", (value) => { value.warnings.push("Official sources report conflicting schedules."); }],
    ["snapshot warnings", (value) => { value.certifiedSnapshot!.warnings.push("new-warning"); }],
    ["provenance", (value) => { value.certifiedSnapshot!.provenance.push("changed-source"); }],
    ["cadence", (value) => { value.certifiedSnapshot!.cadence.medianDays = 29; }],
    ["delay", (value) => { value.certifiedSnapshot!.delayState.offsetDays += 7; }],
    ["round status", (value) => { value.certifiedSnapshot!.soloRounds.at(-1)!.status = "unverified"; }],
    ["segment source", (value) => { value.certifiedSnapshot!.soloRounds.at(-1)!.segments![0]!.sourceIds.push("other"); }],
    ["rule provenance", (value) => { value.certifiedSnapshot!.rules[0]!.provenance.push("other"); }],
    ["rule reward", (value) => { value.certifiedSnapshot!.rules[0]!.dispatch[0]!.count += 1; }],
    ["rule end", (value) => { value.certifiedSnapshot!.rules[0]!.effectiveUntil = value.certifiedSnapshot!.coverage.until; }],
    ["law", (value) => { value.certifiedSnapshot!.laws[0]!.modelVersion = "unknown"; }],
    ["event reward", (value) => { value.certifiedSnapshot!.events[0]!.refs[0]!.count += 1; }],
    ["grant reward", (value) => { value.grants![0]!.refs[0]!.count += 1; }],
    ["grant deadline", (value) => { value.grants![0]!.claimUntil = "2026-09-11T20:00:00.000Z"; }],
    ["grant assumed", (value) => { value.grants![0]!.claimWindowAssumed = true; }],
    ["grant source", (value) => { value.grants![0]!.sourceIds.push("other"); }],
    ["grant restatement", (value) => { value.grants![0]!.restatementOf.push("other"); }],
    ["event source", (value) => { value.certifiedSnapshot!.events[0]!.sourceIds!.push("other"); }],
    ["event status", (value) => { value.certifiedSnapshot!.events[0]!.status = "estimated"; }],
    ["event cancellation", (value) => { value.certifiedSnapshot!.events[0]!.cancelled = true; }],
    ["event claim deadline", (value) => { value.certifiedSnapshot!.events[0]!.expiresAt = "2026-08-31T20:00:00.000Z"; }],
    ["event assumed claim", (value) => { value.certifiedSnapshot!.events[0]!.claimWindowAssumed = true; }],
    ["event restatement", (value) => { value.certifiedSnapshot!.events[0]!.restatementOf = ["other"]; }],
    ["missing reasons", (value) => { value.certifiedSnapshot!.coverage.future.complete = false; value.certifiedSnapshot!.coverage.future.missing.push("reward_rules"); }],
    ["profile gain", (value) => { value.profiles[0]!.expectedGain.blue += 1; }],
  ])("never suppresses changed %s", (_name, mutate) => {
    const next = copy(base);
    mutate(next);
    const result = comparePublicationChange(base, next, COMPARISON_NOW);
    expect(result.kind).toBe("content");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it.each(["candidate", "schedule", "source", "profile", "snapshot", "rule", "event", "segment", "coverage"])(
    "fails closed even when both candidates contain the same unknown %s field",
    (location) => {
      const next = copy(base);
      const objects: Record<string, object> = {
        candidate: next, schedule: next.schedule, source: next.sourceEvidence[0]!,
        profile: next.profiles[0]!, snapshot: next.certifiedSnapshot!,
        rule: next.certifiedSnapshot!.rules[0]!, event: next.certifiedSnapshot!.events[0]!,
        segment: next.certifiedSnapshot!.soloRounds.at(-1)!.segments![0]!,
        coverage: next.certifiedSnapshot!.coverage,
      };
      Reflect.set(objects[location]!, "futureMeaning", true);
      expect(comparePublicationChange(next, copy(next), COMPARISON_NOW).kind).toBe("content");
    },
  );

  it("does not normalize a custom rule just because its start follows coverage", () => {
    const before = copy(base);
    const after = copy(rolling);
    for (const value of [before, after]) value.certifiedSnapshot!.rules[0]!.provenance.push("custom-policy");
    expect(comparePublicationChange(before, after, COMPARISON_NOW).kind).toBe("content");
  });

  it("proves boundary event contents and presence instead of dropping their entire field", () => {
    const next = copy(rolling);
    const edge = next.certifiedSnapshot!.events.find((event) => Date.parse(event.at) >= Date.parse(base.certifiedSnapshot!.coverage.until))!;
    edge.cancelled = true;
    expect(comparePublicationChange(base, next, COMPARISON_NOW).kind).toBe("content");
    const missing = copy(rolling);
    missing.certifiedSnapshot!.events = missing.certifiedSnapshot!.events.filter((event) => event.id !== edge.id);
    expect(comparePublicationChange(base, missing, COMPARISON_NOW).kind).toBe("content");
  });

  it("fails closed on versions and nonoverlapping authority", () => {
    const next = copy(base);
    next.payloadVersion = 5;
    expect(comparePublicationChange(base, next, COMPARISON_NOW).kind).toBe("content");
    const remote = copy(base);
    remote.certifiedSnapshot!.coverage.from = base.certifiedSnapshot!.coverage.until;
    remote.certifiedSnapshot!.coverage.until = "2027-03-01T20:00:00.000Z";
    remote.certifiedSnapshot!.rules = [copy(createCertifiedSupplyRule(remote.certifiedSnapshot!.coverage.from))];
    expect(comparePublicationChange(base, remote, COMPARISON_NOW).kind).toBe("content");
  });
});

describe("authority and completeness at current/next game day", () => {
  it("treats the until bound as exclusive and requests renewal for next-day deficiency", () => {
    const result = comparePublicationChange(short, extended, COMPARISON_NOW);
    expect(result.kind).toBe("renewal");
    expect(result.coverage.active!.current.future.missing).not.toContain("authority_coverage");
    expect(result.coverage.active!.next.future.missing).toContain("authority_coverage");
    expect(result.coverage.candidate!.next.future.missing).not.toContain("authority_coverage");
    expect(result.reasons.join(" ")).toContain("다음 게임일");
  });

  it("reports real improvement without promising that remaining deficits disappear", () => {
    const before = copy(short);
    const after = copy(extended);
    for (const value of [before, after]) {
      value.certifiedSnapshot!.coverage.future.complete = false;
      value.certifiedSnapshot!.coverage.future.missing.push("reward_rules");
    }
    const result = comparePublicationChange(before, after, COMPARISON_NOW + 3 * GAME_DAY_MS);
    expect(result.kind).toBe("renewal");
    expect(result.coverage.candidate!.current.future.missing).toEqual(expect.arrayContaining(["reward_rules", "authority_coverage"]));
    expect(result.coverage.candidate!.current.future.complete).toBe(false);
    expect(comparePublicationChange(before, before, COMPARISON_NOW + 3 * GAME_DAY_MS).kind).toBe("routine");
  });

  it("does not call a coverage-only extension renewal when no required window lacks authority", () => {
    expect(comparePublicationChange(base, rolling, COMPARISON_NOW + GAME_DAY_MS).kind).toBe("routine");
  });

  it("uses 05:00 KST rather than UTC midnight for the next view", () => {
    const reset = gameDayStartMs(COMPARISON_NOW) + GAME_DAY_MS;
    const before = comparePublicationChange(short, short, reset - 1);
    const after = comparePublicationChange(short, short, reset);
    expect(before.coverage.active!.next.asOf).toBe(new Date(reset).toISOString());
    expect(after.coverage.active!.next.asOf).toBe(new Date(reset + GAME_DAY_MS).toISOString());
    expect(after.coverage.active!.current.gameDay).not.toBe(before.coverage.active!.current.gameDay);
  });

  it("reports the actual median-aged view and does not mutate either sealed input", () => {
    const bytes = JSON.stringify(base);
    const firstEstimate = base.certifiedSnapshot!.soloRounds.find((round) => round.status === "estimated")!;
    const at = Date.parse(firstEstimate.segments![0]!.effectiveFrom) + 70 * GAME_DAY_MS;
    const view = viewCertifiedSupplySnapshot(base.certifiedSnapshot!, new Date(at).toISOString());
    expect(view.delayState.offsetDays).toBeGreaterThan(base.certifiedSnapshot!.delayState.offsetDays);
    const result = comparePublicationChange(base, base, at);
    expect(result.coverage.active!.current.future).toEqual(view.coverage.future);
    expect(result.coverage.active!.current.warnings).toEqual(view.warnings);
    expect(result.coverage.active!.current.future.missing).toContain("authority_coverage");
    expect(JSON.stringify(base)).toBe(bytes);
  });
});
