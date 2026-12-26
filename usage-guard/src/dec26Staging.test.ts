import { describe, expect, it } from "vitest";
import type { CloudflarePaidUsageSnapshot as Snapshot } from "../../shared/cloudflarePaidUsage.ts";
import { D1_DATABASE_IDS } from "../../shared/d1QuotaEvidence.ts";
import { parseRows, totals } from "./d1Comparison";
import { incidentParts, inIncidentPeriod, onlyKnownSample, proofFields, verifyProof } from "./dec26Staging";

const stage = D1_DATABASE_IDS.forecastStaging;
const live = D1_DATABASE_IDS.usageGuard;
const catalog = new Map([
  [stage, "collection-kit-forecast-collector-staging"],
  [live, "guard"],
]);
const span = [Date.parse("2026-12-26T00:00:00Z"), Date.parse("2026-12-26T18:33:39Z")] as const;
const t = Date.parse("2026-12-26T16:21:13Z");
const row = (databaseId: string, rowsRead: number, sampleInterval = 1, count = 1) => ({
  dimensions: { databaseId, date: "2026-12-26" },
  sum: { rowsRead, rowsWritten: 0, readQueries: count, writeQueries: 0 },
  avg: { sampleInterval },
  count,
});
const series = <T extends ReturnType<typeof row>[]>(...rows: T) => rows;
const proof = () => ({
  earlier: series(row(stage, 12), row(live, 10)),
  isolated: series(row(stage, 450719, 5.5, 11), row(live, 2)),
  later: series(row(live, 6), row(stage, 10)),
  cross: series(row(stage, 9)),
});
const wrap = (p: unknown) => ({ data: { viewer: { accounts: [p] } } });
const all = totals();
parseRows([row(stage, 450741), row(live, 18)], ...span, catalog, [all]);
const check = (p: unknown) => verifyProof(wrap(p), span, catalog, all);

describe("one isolated, historical staging estimate", () => {
  it("preserves both edges, including at midnight and on either side of the threshold", () => {
    const minute = 60_000;
    for (const offset of [0, 1, 13, 39, 59, 61, 299]) {
      const a = span[0] + offset * 1000;
      for (const len of [1, 110 * 60, 110 * 60 + 1, 12 * 3600, 86400 - offset, 86401, 172800]) {
        const b = a + len * 1000;
        for (const pass of [0, 1, 2] as const) {
          const pieces = incidentParts([a, b], pass);
          expect(pieces.length).toBeLessThanOrEqual(3);
          let pos = a;
          for (const [left, right] of pieces) {
            expect(left).toBe(pos);
            expect(right).toBeGreaterThan(left);
            if (right !== b) expect(right % (5 * minute)).toBe(0);
            pos = right;
          }
          expect(pos).toBe(b);
          if (len <= 6600) expect(pieces).toEqual([[a, b]]);
        }
      }
    }
    expect(incidentParts([t, t + 1000], 2)).toEqual([[t, t + 1000]]);
    const ranges = ([0, 1, 2] as const).map((pass) => incidentParts(span, pass)[0]?.[1]);
    expect(new Set(ranges).size).toBe(3);
  });
  it("requires every subrange and exactly the same known observation on the third check", () => {
    const split = () => ({
      earlier_0: series(row(stage, 5), row(live, 4)),
      earlier_1: series(row(stage, 7), row(live, 6)),
      isolated: proof().isolated,
      later_0: series(row(live, 1), row(stage, 3)),
      later_1: series(row(live, 2), row(stage, 3)),
      later_2: series(row(live, 3), row(stage, 4)),
      cross: proof().cross,
    });
    const validate = (p: unknown) => verifyProof(wrap(p), span, catalog, all, true);
    expect(() => validate(split())).not.toThrow();
    expect(() => validate(proof())).toThrow();
    expect(() => check(split())).toThrow();
    for (const key of Object.keys(split())) {
      const test = { ...split(), [key]: [] };
      expect(() => validate(test)).toThrow();
    }
    const extra = split();
    extra.later_0[0].avg.sampleInterval = 1.0001;
    expect(() => validate(extra)).toThrow();
    const mismatch = split();
    mismatch.later_1[0].sum.rowsRead++;
    mismatch.later_2[1].sum.rowsRead--;
    expect(() => validate(mismatch)).toThrow();
    const unknown = split();
    unknown.isolated[0].sum.rowsRead++;
    unknown.earlier_1[0].sum.rowsRead--;
    expect(() => validate(unknown)).toThrow();
    expect(proofFields(span, true)).toContain(
      'datetime_geq:"2026-12-26T16:21:13Z",datetime_lt:"2026-12-26T16:21:14Z"',
    );
  });
  it("pins both sources, every adjacent second and the correct DB", () => {
    expect(() => check(proof())).not.toThrow();
    expect(proofFields(span)).toContain(
      'datetime_geq:"2026-12-26T16:21:13Z",datetime_lt:"2026-12-26T16:21:14Z"',
    );
    expect(onlyKnownSample(proof().isolated, span)).toBe(true);
    expect(onlyKnownSample(proof().isolated, [span[0], t])).toBe(false);
    expect(onlyKnownSample(proof().isolated, [t + 1000, span[1]])).toBe(false);
    expect(onlyKnownSample([row(live, 450719, 5.5, 11)], span)).toBe(false);
    expect(() => verifyProof(wrap(proof()), span, new Map([[stage, "different"]]), all)).toThrow();
    expect(() =>
      verifyProof({ ...wrap(proof()), errors: [{ message: "partial" }] }, span, catalog, all),
    ).toThrow();
    expect(() => check({ ...proof(), later: [] })).toThrow();
    expect(() => check({ ...proof(), cross: [] })).toThrow();
    expect(() => check({ ...proof(), cross: [row(stage, 9), row(stage, 9)] })).toThrow();
  });
  it("rejects sampling on another DB or second, any changed pin or a shifted total", () => {
    const cases: ((p: ReturnType<typeof proof>) => void)[] = [
      (p) => {
        p.earlier[0].avg.sampleInterval = 1.00001;
      },
      (p) => {
        p.later[1].avg.sampleInterval = 10;
      },
      (p) => {
        p.isolated[1].avg.sampleInterval = 5.5;
      },
      (p) => {
        p.isolated[0].avg.sampleInterval = 5;
      },
      (p) => {
        p.isolated[0].sum.rowsRead--;
        p.earlier[0].sum.rowsRead++;
      },
      (p) => {
        p.isolated[0].sum.rowsWritten++;
      },
      (p) => {
        p.isolated[0].sum.writeQueries++;
      },
      (p) => {
        p.isolated[0].sum.readQueries--;
      },
      (p) => {
        p.isolated[0].count++;
      },
      (p) => {
        p.cross[0].count++;
      },
      (p) => {
        p.cross[0].avg.sampleInterval = 1.001;
      },
      (p) => {
        p.cross[0].sum.rowsRead = 8;
      },
      (p) => {
        p.cross[0].dimensions.databaseId = live;
      },
      (p) => {
        p.later[0].sum.rowsRead++;
        p.later[1].sum.rowsRead--;
      },
      (p) => {
        p.later.push(row(live, 1));
      },
      (p) => {
        p.later[0].dimensions.date = "2026-12-27";
      },
    ];
    for (const change of cases) {
      const p = proof();
      change(p);
      expect(() => check(p)).toThrow();
    }
  });
  it("expires at the billing boundary and cannot be reused for other cycles", () => {
    const plan = {
      periodStart: "2026-12-02T00:00:00.000Z",
      periodEnd: "2027-01-02T00:00:00.000Z",
    };
    const allowed = (at: string, override = {}) =>
      inIncidentPeriod({
        capturedAt: at,
        plan: { ...plan, ...override },
      } as Snapshot);
    expect(allowed("2026-12-26T16:21:13.999Z")).toBe(false);
    expect(allowed("2026-12-26T18:33:39.000Z")).toBe(true);
    expect(
      allowed("2026-12-27T00:00:00.000Z", {
        periodStart: "2026-12-01T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(allowed(plan.periodEnd)).toBe(false);
  });
});
