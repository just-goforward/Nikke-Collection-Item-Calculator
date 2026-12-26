import type { CloudflarePaidUsageSnapshot } from "../../shared/cloudflarePaidUsage.ts";
import { D1_DATABASE_IDS } from "../../shared/d1QuotaEvidence.ts";
import { countDifferences, ensure, object, parseRows, totals } from "./d1Comparison";

// A single historical observation. This must never turn into an allowlist
// for sampled staging databases. Remove after the pinned billing cycle.
const db = D1_DATABASE_IDS.forecastStaging;
const from = Date.parse("2026-12-26T16:21:13Z");
const to = from + 1000;
const day = "2026-12-26";
const iso = (t: number) => new Date(t).toISOString().replace(".000Z", "Z");
type Catalog = ReadonlyMap<string, string>;
type Span = readonly [number, number];

export const incident = {
  at: iso(from),
  source: "forecastStaging",
  interval: 5.5,
  estimatedRead: 450719,
  queryRead: 9,
  reserveRead: 100_000_000,
  reserveWritten: 250_000,
} as const;

export function inIncidentPeriod(snapshot: CloudflarePaidUsageSnapshot) {
  return (
    snapshot.plan.periodStart === "2026-12-02T00:00:00.000Z" &&
    snapshot.plan.periodEnd === "2027-01-02T00:00:00.000Z" &&
    Date.parse(snapshot.capturedAt) >= to &&
    snapshot.capturedAt < snapshot.plan.periodEnd
  );
}

function covers([a, b]: Span) {
  return a <= from && to <= b;
}

// During this incident, the same endpoint in long and short queries
// produced different totals. Keep the exact endpoints and use short
// queries at the non-aligned edges. Each pass uses different inner cuts.
// Never discard a row, round the requested span, or retry a mismatch.
export function incidentParts(span: Span, pass: 0 | 1 | 2): Span[] {
  const [a, b] = span;
  const step = 5 * 60_000;
  if (b - a <= 22 * step) return [span];
  const length = (pass + 2) * step;
  const first = Math.ceil(a / step) * step + length;
  const last = Math.floor(b / step) * step - length;
  const parts: Span[] = [];
  if (a % step !== 0) parts.push([a, first]);
  parts.push([a % step === 0 ? a : first, b % step === 0 ? b : last]);
  if (b % step !== 0) parts.push([last, b]);
  return parts;
}
export function onlyKnownSample(rows: unknown[], span: Span) {
  const sampled = rows.filter((r) => object(object(r)["avg"])["sampleInterval"] !== 1);
  if (!covers(span)) return sampled.length === 0;
  if (sampled.length !== 1) return false;
  const d = object(object(sampled[0])["dimensions"]);
  return d["databaseId"] === db && d["date"] === day;
}

function pieces([a, b]: Span, edges: boolean) {
  ensure(a < from && to < b, "window");
  const spans = [
    ["earlier", a, from],
    ["isolated", from, to],
    ["later", to, b],
  ] as const;
  return spans.flatMap(([key, start, end]) => {
    const split: Span[] = edges ? incidentParts([start, end], 2) : [[start, end]];
    return split.map(([x, y], i) => [split.length === 1 ? key : `${key}_${i}`, x, y] as const);
  });
}
export function proofFields(span: Span, edges = false) {
  const ranges = pieces(span, edges).map(
    ([name, a, b]) =>
      `${name}:d1AnalyticsAdaptiveGroups(limit:1000,filter:{datetime_geq:"${iso(a)}",datetime_lt:"${iso(b)}"}){dimensions{date databaseId} sum{rowsRead rowsWritten${name === "isolated" ? " readQueries writeQueries" : ""}} avg{sampleInterval} count}`,
  );
  ranges.push(
    `cross:d1QueriesAdaptiveGroups(limit:100,filter:{databaseId:"${db}",datetime_geq:"${iso(from)}",datetime_lt:"${iso(to)}"}){dimensions{date databaseId} sum{rowsRead rowsWritten} avg{sampleInterval} count}`,
  );
  return ranges.join("\n");
}

// Both independent full reads must agree with the three disjoint pieces by
// date AND database. Check every other row in the isolated second as well.
export function verifyProof(
  body: unknown,
  span: Span,
  catalog: Catalog,
  whole: ReturnType<typeof totals>,
  edges = false,
) {
  ensure(catalog.get(db) === "collection-kit-forecast-collector-staging", "catalog");
  const packet = object(body);
  const errors = packet["errors"];
  ensure(errors == null || (Array.isArray(errors) && !errors.length), "graphql");
  const accounts = object(object(packet["data"])["viewer"])["accounts"];
  ensure(Array.isArray(accounts) && accounts.length === 1, "account");
  const account = object(accounts[0]);
  const all = totals();
  const q = { groups: 0, sampled: 0, tenfold: 0, maxInterval: 0 };
  for (const [key, a, b] of pieces(span, edges)) {
    const rows = account[key];
    ensure(Array.isArray(rows) && rows.length < 1000, "size");
    const part = totals();
    parseRows(rows, a, b, catalog, [all, part], q);
    for (let t = Math.floor(a / 86400000) * 86400000; t < b; t += 86400000)
      ensure(part.daily.has(iso(t).slice(0, 10)), "gap");
    ensure(onlyKnownSample(rows, [a, b]), "sampled");
    if (key === "isolated") {
      const r = object(rows.find((r) => object(object(r)["dimensions"])["databaseId"] === db));
      const s = object(r["sum"]);
      ensure(
        object(r["avg"])["sampleInterval"] === incident.interval &&
          s["rowsRead"] === incident.estimatedRead &&
          s["rowsWritten"] === 0 &&
          s["readQueries"] === 11 &&
          s["writeQueries"] === 0 &&
          r["count"] === 11,
        "sampled",
      );
    }
  }
  ensure(q.sampled === 1 && !countDifferences(all.keys, whole.keys), "mismatch");
  const cross = account["cross"];
  ensure(Array.isArray(cross) && cross.length === 1, "size");
  const other = totals();
  parseRows(cross, from, to, catalog, [other], q);
  ensure(
    q.sampled === 1 &&
      other.db.get(db)?.read === incident.queryRead &&
      other.total.written === 0 &&
      object(cross[0])["count"] === 1,
    "mismatch",
  );
}
