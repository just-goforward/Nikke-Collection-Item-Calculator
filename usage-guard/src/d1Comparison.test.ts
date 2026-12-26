import { describe, expect, it } from "vitest";
import type { CloudflarePaidUsageSnapshot as Snapshot } from "../../shared/cloudflarePaidUsage.ts";
import {
  compare,
  databaseHistory,
  historical,
  isControl,
  primary,
  shadowFields,
  splitWindow,
} from "./d1Comparison";

const P = "2026-12-02T00:00:00.000Z";
const E = "2027-01-02T00:00:00.000Z";
const T = "2026-12-04T14:48:39.501Z";
const iso = (ms: number) => new Date(ms).toISOString();
const earlierAt = (ago: number) => iso(Date.parse(T) - ago);
const B = earlierAt(21_600_000);
const L = earlierAt(900_000);
const window = splitWindow(P, E, B, L, T);
const id = "NEVER_LOG_DB";
const catalog = new Map([
  [id, "NEVER_LOG_NAME"],
  ["other", "hidden"],
]);
const snapshot = { capturedAt: T, plan: { periodStart: P } } as Snapshot;
function row(read = 100, written = 10, day = T.slice(0, 10), db = id) {
  return {
    dimensions: { date: day, databaseId: db },
    sum: { rowsRead: read, rowsWritten: written },
    avg: { sampleInterval: 1 },
  };
}
const read = (rows: unknown[]) => primary({ rows, ms: 1, declaredBytes: null }, snapshot, catalog);
const body = (data: unknown) => ({ data: { viewer: { accounts: [data] } } });
const fixture = () => ({
  part0: [row()],
  part1: [row(50, 5)],
  part2: [row(30, 3)],
  recent: [row(80, 8)],
});
function run(data: unknown, attempt = [row(180, 18)]) {
  return compare(body(data), window, catalog, read([row()]).m, read([row(150, 15)]).m, [
    read(attempt).m,
  ]);
}

describe("scheduled sampling and UTC boundaries", () => {
  it("visits each slot once per 24 UTC days, four controls per day", () => {
    const slots = Array<number>(96).fill(0);
    for (let day = 0; day < 24; day++) {
      let selected = 0;
      for (let i = 0; i < 96; i++) {
        const when = Date.UTC(2026, 11, day + 1, 0, i * 15 + 3, 39, 999);
        if (isControl(when)) {
          selected++;
          slots[i] = (slots[i] ?? 0) + 1;
        }
        expect(isControl(when + 60_000)).toBe(false);
      }
      expect(selected).toBe(4);
    }
    expect(slots.every((v) => v === 1)).toBe(true);
    expect(isControl(Date.parse("2026-12-22T14:48:39.000Z"))).toBe(true);
  });
  it("chooses B before rounding, preserves distinct cuts, shares coincident ones", () => {
    for (const ms of [1_800_000, 21_600_000]) {
      const w = splitWindow(P, E, earlierAt(ms), earlierAt(ms), T);
      expect(w.B).toBe(w.L);
      expect(w.parts).toHaveLength(2);
    }
    for (const ms of [1_799_999, 21_600_001]) {
      expect(() => splitWindow(P, E, earlierAt(ms), L, T)).toThrow("window");
    }
    expect(() => splitWindow(P, E, B, earlierAt(1), T)).toThrow("window");
    expect(() => splitWindow(P, E, L, B, T)).toThrow("window");
    expect(() => splitWindow(P, E, B, L, E)).toThrow("window");
    expect(() => splitWindow(P, "2027-01-02T00:00:00.001Z", B, L, T)).toThrow("window");
    expect(() => splitWindow("invalid", E, B, L, T)).toThrow("window");
  });
  it("never has a gap, overlap or month crossing, even over leap day", () => {
    for (let month = 0; month < 12; month++) {
      for (let offset = 0; offset < 28; offset++) {
        const p = Date.UTC(2028, month, 1 + offset);
        const e = Date.UTC(2028, month + 1, 1 + offset);
        for (const t of [e - 1, p + 21_600_000, p + 604_800_000, p + 623_000_000]) {
          const w = splitWindow(iso(p), iso(e), iso(t - 21_600_000), iso(t - 900_000), iso(t));
          let cursor = p;
          for (const part of w.parts) {
            expect(part.from).toBe(cursor);
            expect(part.to > cursor && part.to - cursor <= 604_800_000).toBe(true);
            expect(iso(part.to - 1).slice(0, 7)).toBe(iso(cursor).slice(0, 7));
            cursor = part.to;
          }
          expect(cursor).toBe(Math.floor(t / 1000) * 1000);
          expect(w.parts.length).toBeLessThanOrEqual(8);
          expect(w.recent.from).toBe(w.B);
          expect(w.recent.to).toBe(w.T);
        }
      }
    }
    const fields = shadowFields(window);
    expect(fields.match(/datetime_lt:/g)).toHaveLength(4);
    expect(fields).not.toMatch(/datetime_leq|date_geq|NEVER|workerRuntime/);
  });
});

describe("independent diagnostics only", () => {
  it("counts the recent check exactly once outside the total, without exporting identifiers", () => {
    const result = run(fixture());
    expect(result).toMatchObject({
      status: "match",
      split: { read: 180, written: 18, parts: 3, recentParts: 2 },
      recent: { read: 80, written: 8 },
      recentDiff: 0,
      throughB: { read: 0 },
      throughL: { written: 0 },
    });
    expect(JSON.stringify(result)).not.toMatch(/NEVER|databaseId|snapshot|observedAt/);
    expect(read([row()]).summary).toMatchObject({ writeDaysMultipleOf10: 1, positiveWriteDays: 1 });
  });
  it("detects even one row and detects equal totals with different keys", () => {
    expect(run({ ...fixture(), recent: [row(81, 8)] })).toMatchObject({
      status: "mismatch",
      reason: "recent",
      recentDiff: 1,
      recentDelta: { read: 1, written: 0 },
    });
    expect(run({ ...fixture(), recent: [row(80, 8, undefined, "other")] })).toMatchObject({
      reason: "recent",
      recentDiff: 2,
      recentDelta: { read: 0, written: 0 },
    });
  });
  it("detects loss under a later spike and compensating loss between groups", () => {
    expect(run({ ...fixture(), part0: [row(99, 10)] }, [row(170, 17)])).toMatchObject({
      reason: "history",
      throughB: { read: -1, daysDown: 1 },
    });
    expect(run(fixture(), [row(120, 12), row(10, 1, undefined, "other")])).toMatchObject({
      reason: "coverage",
      vsPrimary: [{ missing: 1 }],
    });
    expect(
      run({ ...fixture(), part0: [row(), row(0, 0, undefined, "other")] }, [
        row(120, 12),
        row(10, 1, undefined, "other"),
      ]),
    ).toMatchObject({
      reason: "coverage",
      vsPrimary: [{ missing: 0, down: 1 }],
    });
  });
  it("retains the direction and date of a closed-day correction", () => {
    const data = { ...fixture(), part0: [row(), row(1, 2, "2026-12-02")] };
    expect(run(data)).toMatchObject({
      reason: "history",
      throughB: {
        closedChanged: 1,
        largestRead: ["2026-12-02", 1],
        largestWrite: ["2026-12-02", 2],
      },
    });
  });
  it("does not turn a high growth rate into a match", () => {
    const result = run({ ...fixture(), part2: [row(30, 1_000_000)], recent: [row(80, 1_000_005)] });
    expect(result).toMatchObject({
      status: "mismatch",
      reason: "risk",
      directRisk: { action: "hard_stop" },
    });
  });
  it("keeps the sampling metadata local to the partitioned query", () => {
    const result = run({ ...fixture(), part0: [{ ...row(), avg: { sampleInterval: 3.5 } }] });
    expect(result.split).toMatchObject({
      sampled: 1,
      maxInterval: 3.5,
      partSampled: 1,
      partGroups: 3,
    });
    expect(read([row()]).summary).not.toHaveProperty("maxInterval");
  });
  it.each([
    ["empty", []],
    ["duplicate", [row(), row()]],
    ["wrong db", [row(1, 1, undefined, "invalid")]],
    ["bad day", [row(1, 1, "2026-12-05")]],
    ["impossible day", [row(1, 1, "2026-11-31")]],
    ["negative", [row(-1)]],
    ["fractional", [row(1.1)]],
    ["string", [row("1" as unknown as number)]],
    ["unsafe", [row(Number.MAX_SAFE_INTEGER + 1)]],
    ["overflow", [row(Number.MAX_SAFE_INTEGER)]],
    ["missing average", [{ ...row(), avg: null }]],
    ["bad interval", [{ ...row(), avg: { sampleInterval: 0 } }]],
    ["capped", Array(10_000).fill(row())],
  ] as const)("rejects %s", (_, rows) => {
    expect(() => run({ ...fixture(), part0: rows })).toThrow();
  });
  it("rejects partial payloads and invalid accounts", () => {
    const a = read([row()]).m;
    const account = fixture();
    for (const bad of [
      null,
      {},
      { errors: [{}], ...body(account) },
      { errors: "failed", ...body(account) },
      { data: { viewer: { accounts: [account, account] } } },
      body({ ...account, extra: [] }),
      body({ part0: [] }),
      body({ ...account, recent: null }),
    ]) {
      expect(() => compare(bad, window, catalog, a, a, [a])).toThrow();
    }
  });
  it("rejects inconsistent stored margins", () => {
    expect(() =>
      historical({
        ...snapshot,
        databases: [],
        daily: [
          {
            date: "2026-12-02",
            d1RowsRead: 0,
            d1RowsWritten: 1,
            workerCpuMs: 0,
            workerRequests: 0,
          },
        ],
      }),
    ).toThrow("margins");
  });
});
describe("inactive databases within the billing period", () => {
  const previous = row(11, 2, "2026-12-02", "other");
  const active = new Map([[id, "active"]]);
  const base = read([row(), previous]).m;
  const last = read([row(150, 15), previous]).m;
  const known = databaseHistory(active, base, last, B);
  const readKnown = (rows: unknown[]) =>
    primary({ rows, ms: 5, declaredBytes: 12 }, snapshot, active, known);
  const check = (part0: unknown[]) =>
    compare(body({ ...fixture(), part0 }), window, active, base, last, [
      readKnown([row(170, 17), previous]).m,
    ]);
  it("recognizes a historical pair without changing the current list", () => {
    expect(known.retired.size).toBe(1);
    const value = check([row(), previous]);
    expect(value).toMatchObject({ status: "match", split: { read: 191, written: 20 } });
    expect(active.has("other")).toBe(false);
    expect(JSON.stringify(value)).not.toContain("other");
  });
  it("requires both anchors and identical positive history", () => {
    const missing = read([row()]).m;
    const other = read([row(), row(12, 2, "2026-12-02", "other")]).m;
    const zero = read([row(), row(0, 0, "2026-12-02", "other")]).m;
    expect(databaseHistory(active, zero, zero, B).retired.size).toBe(0);
    for (const [a, b] of [
      [base, missing],
      [missing, last],
      [other, last],
      [base, other],
    ] as const) {
      expect(() => databaseHistory(active, a, b, B)).toThrow("archive");
    }
  });
  it("rejects a new ID even on an old date and rejects old IDs active today", () => {
    expect(() => readKnown([row(), previous, row(3, 3, "2026-12-02", "unknown")])).toThrow(
      "catalog",
    );
    expect(() => readKnown([row(), row(11, 2, undefined, "other")])).toThrow("catalog");
    expect(() => check([row(), row(11, 2, undefined, "other")])).toThrow("catalog");
  });
  it("rejects a missing source and a change to an old counter in the split response", () => {
    expect(() => readKnown([row()])).toThrow("archive");
    expect(check([row(111, 12)])).toMatchObject({
      status: "unavailable",
      reason: "archive",
      archived: { missing: 1, changed: 0, read: 0, written: 0 },
    });
    const drift = check([row(99, 10), row(12, 2, "2026-12-02", "other")]);
    expect(drift).toMatchObject({
      status: "unavailable",
      reason: "archive",
      archived: { missing: 0, changed: 1, read: 1, written: 0 },
      recentDiff: 0,
      split: { read: 191, written: 20 },
    });
    expect(drift).not.toHaveProperty("directRisk");
    expect(drift).not.toHaveProperty("deltaRisk");
  });
  it("keeps the direct recent query limited to the active catalog", () => {
    const data = {
      ...fixture(),
      part0: [row(), previous],
      recent: [row(80, 8, undefined, "other")],
    };
    expect(() =>
      compare(body(data), window, active, base, last, [readKnown([row(), previous]).m]),
    ).toThrow("catalog");
  });
});
describe("sampling diagnostics and prefix boundaries", () => {
  it("separates actual sampling information from a numeric pattern in the first response", () => {
    const data = fixture();
    for (const rows of Object.values(data)) for (const value of rows) value.avg.sampleInterval = 10;
    const result = run(data);
    expect(result.split).toMatchObject({
      sampled: 4,
      tenfold: 4,
      partGroups: 3,
      partSampled: 3,
      partTenfold: 3,
      byPart: [
        [1, 1, 1],
        [1, 1, 1],
        [1, 1, 1],
      ],
      maxInterval: 10,
    });
    const first = read([row(20, 10), row(1, 0, undefined, "other")]).summary;
    expect(first.pairedMultiplesOf10).toBe(1);
    expect(first).not.toHaveProperty("tenfold");
  });
  it("captures B and L individually when their API boundaries coincide", () => {
    const w = splitWindow(P, E, B, B, T);
    const data = { part0: [row()], part1: [row(80, 8)], recent: [row(80, 8)] };
    const b = read([row(99, 10)]).m;
    const l = read([row()]).m;
    expect(compare(body(data), w, catalog, b, l, [read([row(180, 18)]).m])).toMatchObject({
      throughB: { read: 1, written: 0 },
      throughL: { read: 0, written: 0 },
      split: { recentParts: 1 },
    });
  });
  it("does not count first-period activity in an empty prefix", () => {
    const at = "2026-12-02T06:00:00.000Z";
    const w = splitWindow(P, E, P, P, at);
    const first = row(100, 10, "2026-12-02");
    const empty = historical({ ...snapshot, daily: [], databases: [] });
    expect(
      compare(body({ part0: [first], recent: [first] }), w, catalog, empty, empty, [
        read([first]).m,
      ]),
    ).toMatchObject({
      throughB: { read: 0, written: 0 },
      throughL: { read: 0, written: 0 },
      split: { parts: 1 },
    });
  });
  it("separates cancellation between old DBs from an exact historical match", () => {
    const date = "2026-12-02";
    const historyRows = [row(100, 9, date, id), row(200, 12, date, "other")];
    const b = read(historyRows).m;
    const current = new Map([["active", "active"]]);
    const a = row(50, 5, undefined, "active");
    const data = {
      part0: [row(90, 10, date, id), row(210, 11, date, "other")],
      part1: [a],
      part2: [a],
      recent: [row(100, 10, undefined, "active")],
    };
    const result = compare(body(data), window, current, b, b, [b]);
    expect(result).toMatchObject({
      status: "unavailable",
      reason: "archive",
      recentDiff: 0,
      archived: { changed: 2, missing: 0, read: 0, written: 0 },
    });
    expect(result).not.toHaveProperty("directRisk");
    expect(JSON.stringify(result)).not.toContain(id);
  });
});
