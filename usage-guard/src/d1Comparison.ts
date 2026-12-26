import {
  type CloudflarePaidUsageSnapshot as Snapshot,
  nearestRankP95,
  type PaidD1Read,
} from "../../shared/cloudflarePaidUsage.ts";
import {
  CLOUDFLARE_PAID_INCLUDED_LIMITS as limits,
  CLOUDFLARE_PAID_THRESHOLDS as thresholds,
  quotaActionForPercent,
} from "../../shared/d1QuotaEvidence.ts";
import { isAppErrorCode } from "../../shared/errorCodes.ts";

const DAY = 86_400_000;
const second = (ms: number) => Math.floor(ms / 1000) * 1000;
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const date = (ms: number) => stamp(ms).slice(0, 10);
const validCount = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
type Catalog = ReadonlyMap<string, string>;
type RecordValue = Record<string, unknown>;
type Counts = { read: number; written: number };
type Totals = ReturnType<typeof totals>;
type Span = { name: string; from: number; to: number };

export class ComparisonError extends Error {
  readonly code: string;

  constructor(reason: string) {
    const code = `usage_guard_interval_${reason}`;
    const known = isAppErrorCode(code);
    super(known ? reason : "invalid");
    this.code = known ? code : "usage_guard_interval_invalid";
  }
}
export function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new ComparisonError(reason);
}

export function object(value: unknown): RecordValue {
  ensure(value !== null && typeof value === "object" && !Array.isArray(value), "shape");
  return value as RecordValue;
}

// Select one slot per six-hour block, independent of the observed usage.
// Step 5 cycles through every quarter-hour in the block over 24 UTC days.
export function isControl(now: number) {
  const d = new Date(now);
  const q = (d.getUTCMinutes() - 3) / 15;
  if (!Number.isInteger(q)) return false;
  const slot = d.getUTCHours() * 4 + q;
  return slot % 24 === (5 * Math.floor(now / DAY) + 7 * Math.floor(slot / 24) + 16) % 24;
}

// The chosen millisecond observations are immutable. Truncate only the
// boundaries sent to GraphQL, which accepts whole-second time filters.
export function splitWindow(p: string, end: string, b: string, l: string, t: string) {
  const [start, finish, base, last, at] = [
    Date.parse(p),
    Date.parse(end),
    Date.parse(b),
    Date.parse(l),
    Date.parse(t),
  ] as const;
  ensure(
    start % DAY === 0 &&
      finish - start <= 31 * DAY &&
      start <= base &&
      base <= last &&
      last < at &&
      at < finish &&
      at - base >= 1_800_000 &&
      at - base <= 21_600_000 &&
      second(last) < second(at),
    "window",
  );
  const B = second(base);
  const L = second(last);
  const T = second(at);
  const points = new Set([start, B, L, T]);
  for (let cursor = start; cursor < T; ) {
    const dt = new Date(cursor);
    cursor = Math.min(T, cursor + 7 * DAY, Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1));
    points.add(cursor);
  }
  const parts: Span[] = [];
  let from = start;
  for (const to of [...points].sort((x, y) => x - y)) {
    if (from < to) parts.push({ name: `part${parts.length}`, from, to });
    from = to;
  }
  ensure(parts.length > 0 && parts.length <= 8, "parts");
  return {
    start,
    finish,
    B,
    L,
    T,
    parts,
    recent: { name: "recent", from: B, to: T },
  };
}

type Window = ReturnType<typeof splitWindow>;
export function shadowFields(window: Window) {
  return [...window.parts, window.recent]
    .map(
      ({ name, from, to }) =>
        `${name}: d1AnalyticsAdaptiveGroups(limit: 10000, filter: { datetime_geq: "${stamp(from)}", datetime_lt: "${stamp(to)}" }) {
      dimensions { date databaseId } sum { rowsRead rowsWritten } avg { sampleInterval }
    }`,
    )
    .join("\n");
}

function zero(): Counts {
  return { read: 0, written: 0 };
}
export function totals() {
  return {
    total: zero(),
    daily: new Map<string, Counts>(),
    db: new Map<string, Counts>(),
    keys: new Map<string, Counts>(),
  };
}

function add(to: Counts, n: Counts) {
  to.read += n.read;
  to.written += n.written;
  ensure(validCount(to.read) && validCount(to.written), "overflow");
}
function put(map: Map<string, Counts>, key: string, n: Counts) {
  let v = map.get(key);
  if (!v) {
    v = zero();
    map.set(key, v);
  }
  add(v, n);
}
function diff(a: Counts, b: Counts) {
  return { read: a.read - b.read, written: a.written - b.written };
}
function less(a: Counts, b: Counts) {
  return a.read < b.read || a.written < b.written;
}
function different(a: Counts, b: Counts) {
  return a.read !== b.read || a.written !== b.written;
}

// Cloudflare can retain billable rows after a database leaves the active
// list. V2 snapshots only preserve database totals and daily totals. Require
// the same positive per-DB pair at B and L, and no activity on or after
// the UTC day of B. Never add such an ID to the live catalog.
type History = { cutoff: string; retired: ReadonlyMap<string, Counts> };
export function databaseHistory(catalog: Catalog, base: Totals, last: Totals, at: string): History {
  const retired = new Map<string, Counts>();
  for (const id of new Set([...base.db.keys(), ...last.db.keys()])) {
    if (catalog.has(id)) continue;
    const old = base.db.get(id),
      recent = last.db.get(id);
    if (!old?.read && !old?.written && !recent?.read && !recent?.written) continue;
    ensure(old && recent && !different(old, recent), "archive");
    retired.set(id, old);
  }
  return { cutoff: at.slice(0, 10), retired };
}

// Keep aggregate residuals even when a closed database differs. Do not
// impute a zero for missing rows, or let offsetting changes hide a mismatch.
function archivedChanges(m: Totals, history: History) {
  const result = { changed: 0, missing: 0, ...zero() };
  for (const [id, reference] of history.retired) {
    const n = m.db.get(id);
    if (!n) {
      result.missing++;
    } else if (different(n, reference)) {
      result.changed++;
      result.read += n.read - reference.read;
      result.written += n.written - reference.written;
    }
  }
  return result;
}

type Quality = { groups: number; sampled: number; tenfold: number; maxInterval: number };
export function parseRows(
  rows: unknown,
  from: number,
  to: number,
  catalog: Catalog,
  targets: Totals[],
  quality?: Quality,
  history?: History,
) {
  ensure(Array.isArray(rows) && rows.length > 0 && rows.length < 10_000, "size");
  const allowed = new Set<string>();
  for (let day = Math.floor(from / DAY) * DAY; day < to; day += DAY) allowed.add(date(day));
  const seen = new Set<string>();
  for (const row of rows) {
    const item = object(row);
    const dim = object(item["dimensions"]);
    const sum = object(item["sum"]);
    const day = dim["date"];
    const id = dim["databaseId"];
    const read = sum["rowsRead"];
    const written = sum["rowsWritten"];
    ensure(typeof day === "string" && allowed.has(day), "date");
    ensure(
      typeof id === "string" &&
        (catalog.has(id) || (history && history.retired.has(id) && day < history.cutoff)),
      "catalog",
    );
    ensure(validCount(read) && validCount(written), "count");
    const key = day + id;
    ensure(!seen.has(key), "duplicate");
    seen.add(key);
    if (quality) {
      const interval = object(item["avg"])["sampleInterval"];
      ensure(typeof interval === "number" && Number.isFinite(interval) && interval >= 1, "quality");
      quality.groups++;
      ensure(quality.groups < 10_000, "size");
      if (interval > 1) quality.sampled++;
      if (interval === 10) quality.tenfold++;
      quality.maxInterval = Math.max(quality.maxInterval, interval);
    }
    const n = { read, written };
    for (const target of targets) {
      add(target.total, n);
      put(target.daily, day, n);
      put(target.db, id, n);
      put(target.keys, key, n);
    }
  }
}

function days(m: Totals) {
  // Bounded UTC day summaries only. Internal database keys never leave this module.
  return [...m.daily]
    .sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))
    .map(([day, n]) => [day, n.read, n.written] as const);
}

export function primary(
  reading: PaidD1Read,
  initial: Snapshot,
  catalog: Catalog,
  history?: History,
) {
  const m = totals();
  const lastDay = Math.floor(Date.parse(initial.capturedAt) / DAY) * DAY;
  const start = Date.parse(initial.plan.periodStart);
  ensure(start <= lastDay && lastDay - start < 31 * DAY, "window");
  parseRows(reading.rows, start, lastDay + DAY, catalog, [m], undefined, history);
  // The original two responses can be low. A missing historical source is
  // still an incomplete response, not proof of usage falling to zero.
  const archived = history ? archivedChanges(m, history) : undefined;
  ensure(!archived?.missing, "archive");
  let positiveReadGroups = 0,
    positiveWriteGroups = 0,
    pairedMultiplesOf10 = 0;
  for (const n of m.keys.values()) {
    if (n.read > 0) positiveReadGroups++;
    if (n.written > 0) positiveWriteGroups++;
    if ((n.read || n.written) && n.read % 10 === 0 && n.written % 10 === 0) pairedMultiplesOf10++;
  }
  const daily = days(m);
  const positive = daily.filter((row) => row[2] > 0);
  return {
    m,
    summary: {
      ...m.total,
      groups: m.keys.size,
      ms: reading.ms,
      declaredBytes: reading.declaredBytes,
      positiveReadGroups,
      positiveWriteGroups,
      pairedMultiplesOf10,
      archived,
      positiveWriteDays: positive.length,
      writeDaysMultipleOf10: positive.filter((row) => row[2] % 10 === 0).length,
      daily,
    },
  };
}

export function historical(snapshot: Snapshot) {
  const m = totals();
  for (const db of snapshot.databases) {
    const n = { read: db.rowsReadObserved, written: db.rowsWrittenObserved };
    ensure(validCount(n.read) && validCount(n.written) && !m.db.has(db.databaseId), "history");
    m.db.set(db.databaseId, n);
    add(m.total, n);
  }
  const check = zero();
  for (const day of snapshot.daily) {
    const n = { read: day.d1RowsRead, written: day.d1RowsWritten };
    ensure(
      validCount(n.read) &&
        validCount(n.written) &&
        !m.daily.has(day.date) &&
        typeof day.date === "string" &&
        Number.isFinite(Date.parse(day.date)) &&
        date(Date.parse(day.date)) === day.date,
      "history",
    );
    m.daily.set(day.date, n);
    add(check, n);
  }
  ensure(!different(check, m.total), "margins");
  return m;
}

export function countDifferences(a: Map<string, Counts>, b: Map<string, Counts>) {
  let count = 0;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (!other || different(other, value)) count++;
  }
  for (const key of b.keys()) if (!a.has(key)) count++;
  return count;
}

function declines(a: Map<string, Counts>, before: Map<string, Counts>) {
  let count = 0;
  for (const [key, value] of before) if (less(a.get(key) ?? zero(), value)) count++;
  return count;
}

// Existing v2 snapshots retain the two margins only, never the DB x day
// matrix. Agreement with them cannot be used to approve any measurement.
export function revisions(current: Totals, before: Totals, at: string) {
  const cutoff = at.slice(0, 10);
  let closedChanged = 0;
  let largestRead: [string, number] | null = null;
  let largestWrite: [string, number] | null = null;
  for (const key of new Set([...current.daily.keys(), ...before.daily.keys()])) {
    const delta = diff(current.daily.get(key) ?? zero(), before.daily.get(key) ?? zero());
    if (key < cutoff && (delta.read || delta.written)) closedChanged++;
    if (Math.abs(delta.read) > Math.abs(largestRead?.[1] ?? 0)) largestRead = [key, delta.read];
    if (Math.abs(delta.written) > Math.abs(largestWrite?.[1] ?? 0))
      largestWrite = [key, delta.written];
  }
  return {
    ...diff(current.total, before.total),
    closedChanged,
    largestRead,
    largestWrite,
    dbDown: declines(current.db, before.db),
    daysDown: declines(current.daily, before.daily),
  };
}

function risk(window: Window, full: Totals, growth: Counts) {
  const span = (window.T - window.B) / DAY;
  const elapsed = Math.max(1 / 48, (window.T - window.start) / DAY);
  const remaining = (window.finish - window.T) / DAY;
  function projected(field: keyof Counts) {
    const n = full.total[field];
    const p95 = nearestRankP95([...full.daily.values()].map((row) => row[field]));
    const rate = Math.max(n / elapsed, p95, Math.ceil(growth[field] / span));
    const value = Math.ceil(n + rate * remaining * thresholds.safetyFactor);
    ensure(validCount(value), "projection");
    return value;
  }
  const percent =
    100 *
    Math.max(projected("read") / limits.d1RowsRead, projected("written") / limits.d1RowsWritten);
  return { percent, action: quotaActionForPercent(percent) };
}

export function compare(
  body: unknown,
  window: Window,
  catalog: Catalog,
  base: Totals,
  last: Totals,
  attempts: Totals[],
) {
  const root = object(body);
  const errors = root["errors"];
  ensure(errors == null || (Array.isArray(errors) && errors.length === 0), "graphql");
  const accounts = object(object(root["data"])["viewer"])["accounts"];
  ensure(Array.isArray(accounts) && accounts.length === 1, "accounts");
  const data = object(accounts[0]);
  ensure(Object.keys(data).length === window.parts.length + 1, "aliases");
  const history = databaseHistory(catalog, base, last, stamp(window.B));
  const full = totals(),
    sum = totals(),
    recent = totals();
  const quality = { groups: 0, sampled: 0, tenfold: 0, maxInterval: 0 };
  const byPart: [number, number, number][] = [];
  let recentParts = 0;
  // Intervals are chronological. Capture immutable numeric differences as
  // each boundary is reached instead of rebuilding two more prefix maps.
  let throughB = window.B === window.start ? revisions(full, base, stamp(window.B)) : undefined;
  let throughL = window.L === window.start ? revisions(full, last, stamp(window.L)) : undefined;
  for (const { name, from, to } of window.parts) {
    const targets = [full];
    if (from >= window.B) {
      targets.push(sum);
      recentParts++;
    }
    const { groups, sampled, tenfold } = quality;
    parseRows(data[name], from, to, catalog, targets, quality, history);
    byPart.push([quality.groups - groups, quality.sampled - sampled, quality.tenfold - tenfold]);
    if (to === window.B) throughB = revisions(full, base, stamp(window.B));
    if (to === window.L) throughL = revisions(full, last, stamp(window.L));
  }
  ensure(throughB && throughL, "window");
  // The overlapping alias is a check only. Never include it in the total.
  const { groups: partGroups, sampled: partSampled, tenfold: partTenfold } = quality;
  parseRows(data["recent"], window.B, window.T, catalog, [recent], quality);
  const archived = archivedChanges(full, history);
  const recentDiff = countDifferences(recent.keys, sum.keys);
  const vsPrimary = attempts.map((a) => ({
    ...diff(full.total, a.total),
    changed: countDifferences(full.keys, a.keys),
    missing: [...a.keys.keys()].filter((k) => !full.keys.has(k)).length,
    down: declines(full.keys, a.keys),
  }));
  const diagnostics = {
    archived,
    split: {
      ...full.total,
      ...quality,
      partGroups,
      partSampled,
      partTenfold,
      byPart,
      parts: window.parts.length,
      recentParts,
      daily: days(full),
    },
    recent: recent.total,
    recentDiff,
    recentDelta: diff(recent.total, sum.total),
    throughB,
    throughL,
    vsPrimary,
  };
  // All rows and aliases have been validated. Retain descriptive counts
  // when an archived source disagrees, but never project a budget from it.
  if (archived.missing || archived.changed) {
    return { status: "unavailable", reason: "archive", ...diagnostics };
  }
  const directRisk = risk(window, full, recent.total);
  const deltaRisk = risk(window, full, diff(full.total, base.total));
  const reason = recentDiff
    ? "recent"
    : vsPrimary.some((x) => x.missing || x.down || x.read < 0 || x.written < 0)
      ? "coverage"
      : [throughB, throughL].some((x) => x.closedChanged || x.dbDown || x.daysDown)
        ? "history"
        : directRisk.action !== "normal" || deltaRisk.action !== "normal"
          ? "risk"
          : "consistent";
  return {
    status: reason === "consistent" ? "match" : "mismatch",
    reason,
    ...diagnostics,
    directRisk,
    deltaRisk,
  };
}
