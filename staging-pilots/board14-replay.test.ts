import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Board14ReplayLedger, replayBoard14Notices, supplyAvailable, synthetic8499185 } from "./board14-replay.ts";

let ledger: Board14ReplayLedger;
beforeEach(() => { ledger = new Board14ReplayLedger("staging"); });
afterEach(() => { ledger.close(); });

it("keeps one version, review and outbox entry per edition across retries and real edits", () => {
  const initial = synthetic8499185;
  const body_text = initial.body_text.replace("2027-01-27", "2027-01-26");
  const edited = { ...initial, body_text, content_hash: createHash("sha256").update(body_text).digest("hex") };
  const reissued = { ...edited, updated_date: "2026-11-24T02:01:04.000Z" };
  expect(replayBoard14Notices(ledger, [initial, initial, { ...initial, updated_date: "2026-11-23T11:01:04+09:00" }])).toBe(1);
  expect(replayBoard14Notices(ledger, [initial, edited, edited, reissued])).toBe(2);
  const entries = ledger.entries();
  expect(entries.versions.map(v => v.blackout?.untilGameDate)).toEqual(["2027-01-27", "2027-01-26", "2027-01-26"]);
  const effects = [1, 2, 3].map(version_id => ({ version_id }));
  expect(entries.reviews).toEqual(effects);
  expect(entries.outbox).toEqual(effects);
  expect(replayBoard14Notices(ledger, [reissued, edited, initial])).toBe(0);
  expect(ledger.entries()).toEqual(entries);
});

it("applies 8499185 inclusively to regular solo raid alone, not S44, dispatch, or shop supply", () => {
  replayBoard14Notices(ledger, [synthetic8499185]);
  const blackout = ledger.entries().versions[0]!.blackout;
  for (const date of ["2026-12-31", "2027-01-15", "2027-01-27"]) {
    expect(supplyAvailable(blackout, "regular-solo", date)).toBe(false);
    for (const supply of ["S44", "dispatch", "shop"] as const)
      expect(supplyAvailable(blackout, supply, date)).toBe(true);
  }
  for (const date of ["2026-12-30", "2027-01-28"]) expect(supplyAvailable(blackout, "regular-solo", date)).toBe(true);
});

it("rejects production, other boards and unbound notice bodies without partial effects", () => {
  expect(() => new Board14ReplayLedger("production")).toThrow("staging_only");
  for (const bad of [{ ...synthetic8499185, board_id: 48 }, { ...synthetic8499185, body_text: "different edition" }]) {
    expect(() => replayBoard14Notices(ledger, [synthetic8499185, bad])).toThrow();
    expect(ledger.entries()).toEqual({ versions: [], reviews: [], outbox: [] });
  }
});
