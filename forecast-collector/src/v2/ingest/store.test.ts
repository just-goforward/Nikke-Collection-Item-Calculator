import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeTestSql } from "../../../../shared/testD1Sql";
import { upsertOpsAlert, type OpsEnvironment } from "../../ops";
import schemaSql from "../../test-schema";
import type { Metadata } from "./client";
import { IngestFailure } from "./client";
import { MonitorStore } from "./store";
import {
  alerts,
  attempts,
  boundary,
  budget,
  count,
  hits,
  runs,
  seedBudget,
  state,
} from "./test-support/v2-db";
import { advanceScan, startScan, type Scan } from "./traversal";

const db = env.FORECAST_DB;
const now = Date.parse("2026-10-18T03:00:00.000Z");
const at = (ms: number) => new Date(now + ms).toISOString();
const row = (feedId: number, createdAt: string): Metadata => ({
  feedId: String(feedId),
  title: "t",
  createdAt,
  updatedAt: createdAt,
});

async function insertRun(runId: string, stream = "A", kind: Scan["kind"] = "new", generation = 1) {
  await db
    .prepare(`INSERT INTO forecast_v2_monitor_runs(run_id,stream_id,generation,kind,status,started_at)
    VALUES(?,?,?,?,'running',?)`)
    .bind(runId, stream, generation, kind, at(0))
    .run();
}

async function alertRows() {
  return (
    await db
      .prepare(`SELECT alert_key,state,resolved_at,last_sent_at,recovery_sent_at,next_send_at
        FROM forecast_ops_alerts ORDER BY alert_key`)
      .all<{ alert_key: string; state: string }>()
  ).results;
}

beforeEach(async () => {
  await reset();
  await executeTestSql(db, schemaSql, applyD1Migrations);
});
afterEach(() => vi.restoreAllMocks());

describe("T03 leases", () => {
  it("grants one of two concurrent acquisitions", async () => {
    const store = new MonitorStore(db);
    const leases = await Promise.all([
      store.acquire("A", now),
      store.acquire("A", now),
      store.acquire("A", now),
    ]);
    expect(leases.filter(Boolean)).toHaveLength(1);
    const winner = leases.find(Boolean)!;
    expect((await state(db, "A")).lease_owner).toBe(winner.owner);
    // Other streams are independent.
    expect(await store.acquire("B", now)).not.toBeNull();
  });

  it("lets a new owner take over only at or after expiry (120 s)", async () => {
    const store = new MonitorStore(db);
    const first = await store.acquire("A", now);
    expect(first?.expiresAt).toBe(at(120_000));
    expect(await store.acquire("A", now + 119_999)).toBeNull();
    const second = await store.acquire("A", now + 120_000);
    expect(second).not.toBeNull();
    expect(second!.owner).not.toBe(first!.owner);
    // The previous owner's release is a no-op.
    await store.release(first!);
    expect((await state(db, "A")).lease_owner).toBe(second!.owner);
    await store.release(second!);
    expect((await state(db, "A")).lease_owner).toBeNull();
  });

  it.each(["expired", "taken over"] as const)(
    "fences page and alert writes when the lease is %s",
    async (loss) => {
      const store = new MonitorStore(db, "staging");
      await insertRun("r1");
      const stale = (await store.acquire("A", now))!;
      await store.alert("A", "http_500", now);
      await store.alert("A", "boundary_reseeded", now);
      const before = await alertRows();
      const committingStore =
        loss === "expired"
          ? store
          : new MonitorStore(
              {
                prepare: db.prepare.bind(db),
                async batch(writes: D1PreparedStatement[]) {
                  expect(await store.acquire("A", now + 120_000)).not.toBeNull();
                  return db.batch(writes);
                },
              } as D1Database,
              "staging",
            );
      const scan = advanceScan(
        startScan({ createdAt: at(-86_400_000), feedIds: [] }),
        [row(2, at(-1000)), row(1, at(-90_000_000))],
        "A",
      );
      const commitTime = now + (loss === "expired" ? 120_000 : 1000);
      await expect(committingStore.commitPage(stale, "r1", scan, commitTime)).rejects.toMatchObject({
        code: "lease_lost",
      });
      expect(await hits(db)).toEqual([]);
      expect(await boundary(db, "A")).toEqual({ createdAt: null, feedIds: [] });
      expect(await alertRows()).toEqual(before);
    },
  );

  it("fences budget reservations by lease", async () => {
    const store = new MonitorStore(db);
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    await expect(store.reserve(lease, "r1", "metadata", now + 120_000)).rejects.toMatchObject({
      code: "budget_or_lease",
    });
    expect(await budget(db, "2026-10-18")).toEqual({ metadata_used: 0, detail_used: 0 });
    expect(await attempts(db)).toEqual([]);
  });
});

describe("T03 request budget", () => {
  it.each([
    ["metadata", 240],
    ["detail", 48],
  ] as const)("admits exactly %s %s requests per game day", async (kind, limit) => {
    const store = new MonitorStore(db);
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    await seedBudget(db, "2026-10-18", { [kind]: limit - 1 });
    await store.reserve(lease, "r1", kind, now, kind === "detail" ? "1" : null);
    await expect(store.reserve(lease, "r1", kind, now)).rejects.toMatchObject({
      code: "budget_or_lease",
    });
    const used = await budget(db, "2026-10-18");
    expect(kind === "metadata" ? used?.metadata_used : used?.detail_used).toBe(limit);
    expect(await attempts(db)).toHaveLength(1);
  });

  it("rolls over at 05:00 KST and counts failed attempts", async () => {
    const store = new MonitorStore(db);
    await insertRun("r1");
    await seedBudget(db, "2026-10-18", { metadata: 240 });
    const before = Date.parse("2026-10-18T19:59:59.000Z");
    const lease = (await store.acquire("A", before))!;
    await expect(store.reserve(lease, "r1", "metadata", before)).rejects.toMatchObject({
      code: "budget_or_lease",
    });
    const after = Date.parse("2026-10-18T20:00:00.000Z");
    const id = await store.reserve(lease, "r1", "metadata", after);
    await store.finishAttempt(id, new IngestFailure("http_503", true), after);
    await store.reserve(lease, "r1", "metadata", after);
    expect(await budget(db, "2026-10-19")).toEqual({ metadata_used: 2, detail_used: 0 });
    expect(await attempts(db)).toMatchObject([
      {
        game_day: "2026-10-19",
        outcome: "failure",
        error_code: "http_503",
        next_attempt_at: "2026-10-18T20:03:00.000Z",
      },
      { game_day: "2026-10-19", outcome: "reserved" },
    ]);
  });

  it("records non-retryable failures without a retry time and finishes an attempt once", async () => {
    const store = new MonitorStore(db);
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    const id = await store.reserve(lease, "r1", "metadata", now);
    await store.finishAttempt(id, new IngestFailure("identity"), now);
    await store.finishAttempt(id, null, now);
    expect(await attempts(db)).toMatchObject([
      { outcome: "failure", error_code: "identity", next_attempt_at: null },
    ]);
  });
});

describe("T03 holds", () => {
  it("counts holds, alerts from the third, and resets holds and resolves alerts on completion", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new MonitorStore(db, "staging");
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    await store.hold(lease, "http_500", now);
    await store.hold(lease, "http_500", now);
    expect(error).not.toHaveBeenCalled();
    await store.hold(lease, "page_cap", now);
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      event: "forecast_v2_stale_coverage",
      stream: "A",
      reason: "page_cap",
      holds: 3,
    });
    await store.alert("A", "bootstrap_cutoff", now);
    await store.alert("A", "http_500", now);
    await db
      .prepare("UPDATE forecast_ops_alerts SET last_sent_at=? WHERE alert_key=?")
      .bind(at(0), "forecast-v2:staging:A:page_cap")
      .run();
    const scan = advanceScan(
      startScan({ createdAt: at(-86_400_000), feedIds: [] }),
      [row(1, at(-90_000_000))],
      "A",
    );
    await store.commitPage(lease, "r1", scan, now + 1000);
    expect((await state(db, "A")).consecutive_holds).toBe(0);
    expect(await count(db, "forecast_v2_search_hits")).toBe(0);
    expect(await alertRows()).toEqual(
      ["bootstrap_cutoff", "http_500", "page_cap"].map((reason) => ({
        alert_key: `forecast-v2:staging:A:${reason}`,
        state: "resolved",
        resolved_at: at(1000),
        last_sent_at: reason === "page_cap" ? at(0) : null,
        recovery_sent_at: null,
        next_send_at: at(1000),
      })),
    );
  });

  it.each(["running", "held"] as const)("keeps alerts and hold counts on a %s page", async (status) => {
    const store = new MonitorStore(db, "staging");
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    await store.hold(lease, "missing_boundary", now);
    const scan = startScan({ createdAt: at(-86_400_000), feedIds: ["1"] });
    await store.commitPage(
      lease,
      "r1",
      { ...scan, page: 1, status, reason: status === "held" ? "missing_boundary" : null },
      now + 1000,
    );
    expect((await state(db, "A")).consecutive_holds).toBe(1);
    expect(await alertRows()).toMatchObject([
      { alert_key: "forecast-v2:staging:A:missing_boundary", state: "open", resolved_at: null },
    ]);
  });

  it.each(["new", "edit"] as const)("resolves only eligible alerts on %s completion", async (kind) => {
    const store = new MonitorStore(db, "staging");
    await insertRun("r1", "C-open", kind);
    const lease = (await store.acquire("C-open", now))!;
    const recoverable = [
      "forecast-v2:staging:C-open:budget_unexplained",
      "forecast-v2:staging:C-open:http_507",
      "forecast-v2:staging:C-open:invalid_response",
    ];
    const untouched = [
      "forecast-v2:staging:C-open:rules_failed",
      "forecast-v2:staging:C-open:budget_exhausted",
      "forecast-v2:staging:C-open:detail_body",
      "forecast-v2:staging:C-open:future_reason",
      "forecast-v2:staging:C-open:rules_attempts_exhausted",
      "forecast-v2:staging:C-open:attempts_exhausted",
      "forecast-v2:staging:C-open:metadata_attempts_exhausted",
      "forecast-v2:staging:C-reopen:timeout",
      "forecast-v2:staging:B:timeout",
      "forecast-v2:staging:budget:metadata:2026-10-18",
      "v2-candidate:staging:C-open:timeout",
      "v2-reconciliation:staging:C-open:timeout",
      "grant_options_staging",
    ];
    const fixtures: [string, OpsEnvironment][] = [
      ...[...recoverable, ...untouched].map((key): [string, OpsEnvironment] => [key, "staging"]),
      ["forecast-v2:production:C-open:timeout", "production"],
      ["forecast-v2:staging:C-open:timeout", "production"],
    ];
    for (const [alertKey, environment] of fixtures) {
      await upsertOpsAlert(db, {
        alertKey,
        environment,
        severity: "warning",
        component: "collector",
        errorCode: alertKey.split(":").at(-1)!,
        nowMs: now,
      });
    }
    const scan = advanceScan(
      startScan({ createdAt: at(-86_400_000), feedIds: [] }, kind),
      [],
      "C-open",
    );
    await store.commitPage(lease, "r1", scan, now + 1000);
    expect(Object.fromEntries((await alertRows()).map((row) => [row.alert_key, row.state]))).toEqual(
      Object.fromEntries(
        fixtures.map(([key]) => [key, recoverable.includes(key) ? "resolved" : "open"]),
      ),
    );
  });

  it("keeps boundary alerts open after an edit scan and closes them after a new scan", async () => {
    const store = new MonitorStore(db, "staging");
    await insertRun("edit", "A", "edit");
    await insertRun("new", "A", "new", 2);
    const lease = (await store.acquire("A", now))!;
    await store.alert("A", "boundary_reseeded", now);
    await store.alert("A", "missing_boundary", now);
    await db.prepare("UPDATE forecast_ops_alerts SET last_sent_at=?").bind(at(0)).run();
    const before = await alertRows();

    const editScan = advanceScan(
      startScan({ createdAt: at(-14 * 86_400_000), feedIds: [] }, "edit"),
      [],
      "A",
    );
    await store.commitPage(lease, "edit", editScan, now + 1000);
    expect(await alertRows()).toEqual(before);

    const createdAt = at(-86_400_000);
    const newScan = advanceScan(startScan({ createdAt, feedIds: ["2"] }), [row(2, createdAt)], "A");
    await store.commitPage(lease, "new", newScan, now + 2000);
    expect(await alertRows()).toEqual([
      {
        alert_key: "forecast-v2:staging:A:boundary_reseeded",
        state: "resolved",
        resolved_at: at(2000),
        last_sent_at: at(0),
        recovery_sent_at: at(2000),
        next_send_at: at(2000),
      },
      {
        alert_key: "forecast-v2:staging:A:missing_boundary",
        state: "resolved",
        resolved_at: at(2000),
        last_sent_at: at(0),
        recovery_sent_at: null,
        next_send_at: at(2000),
      },
    ]);
  });

  it.each(["kind", "status"] as const)(
    "keeps a stream alert open if the run's persisted %s does not match completion",
    async (mismatch) => {
      const store = new MonitorStore(db, "staging");
      await insertRun("r1", "A", mismatch === "kind" ? "edit" : "new");
      const lease = (await store.acquire("A", now))!;
      await store.alert("A", "http_500", now);
      const before = await alertRows();
      if (mismatch === "status")
        await db
          .prepare(`CREATE TRIGGER test_hold_run AFTER UPDATE OF status ON forecast_v2_monitor_runs
          WHEN NEW.status = 'completed'
          BEGIN UPDATE forecast_v2_monitor_runs SET status = 'held' WHERE run_id = NEW.run_id; END`)
          .run();

      const scan = advanceScan(startScan({ createdAt: at(-86_400_000), feedIds: [] }), [], "A");
      const commit = store.commitPage(lease, "r1", scan, now + 1000);
      if (mismatch === "status") {
        await expect(commit).rejects.toMatchObject({ code: "page_run_not_written" });
      } else {
        await commit;
      }
      expect(await alertRows()).toEqual(before);
    },
  );

  it("rolls back scan completion if alert resolution fails", async () => {
    const store = new MonitorStore(db, "staging");
    await insertRun("r1");
    const lease = (await store.acquire("A", now))!;
    await store.hold(lease, "missing_boundary", now);
    await db
      .prepare(`CREATE TRIGGER test_fail_alert_resolution BEFORE UPDATE ON forecast_ops_alerts
        WHEN NEW.state = 'resolved' BEGIN SELECT RAISE(ABORT, 'test_alert_resolution_failure'); END`)
      .run();
    const scan = advanceScan(
      startScan({ createdAt: at(-86_400_000), feedIds: [] }),
      [row(2, at(-1000))],
      "A",
    );
    await expect(store.commitPage(lease, "r1", scan, now + 1000)).rejects.toThrow(
      "test_alert_resolution_failure",
    );
    expect((await state(db, "A")).consecutive_holds).toBe(1);
    expect(await runs(db, "A")).toMatchObject([{ status: "running" }]);
    expect(await hits(db)).toEqual([]);
    expect(await alertRows()).toMatchObject([
      { alert_key: "forecast-v2:staging:A:missing_boundary", state: "open" },
    ]);
  });
});

describe("T03 budget incidents", () => {
  const staging = "staging" as const;

  async function holdOnBudget(stream: "A" | "B", atMs: number) {
    const store = new MonitorStore(db, staging);
    const lease = (await store.acquire(stream, atMs))!;
    await store.hold(lease, "budget_exhausted", atMs);
    return store;
  }

  it("keys one incident per kind and game day while accumulating affected streams", async () => {
    await seedBudget(db, "2026-10-18", { metadata: 240 });
    await holdOnBudget("A", now);
    await holdOnBudget("B", now + 1_000);
    const incidents = await alerts(db);
    expect(incidents).toEqual([
      {
        environment: "staging",
        component: "collector",
        error_code: "budget_exhausted",
        state: "open",
        context: {
          gameDay: "2026-10-18",
          kind: "metadata",
          used: 240,
          limit: 240,
          resetAt: "2026-10-18T20:00:00.000Z",
          affectedStreams: "A,B",
        },
      },
    ]);
  });

  it("keys detail exhaustion separately from the metadata kind", async () => {
    await seedBudget(db, "2026-10-18", { detail: 48 });
    await holdOnBudget("A", now);
    expect((await alerts(db))[0]).toMatchObject({
      error_code: "budget_exhausted",
      context: { kind: "detail", used: 48, limit: 48, affectedStreams: "A" },
    });
  });

  it("raises a deliverable per-stream alert when no budget row explains the hold", async () => {
    await holdOnBudget("A", now);
    expect(await alerts(db)).toEqual([
      {
        environment: "staging",
        component: "collector",
        error_code: "budget_unexplained",
        state: "open",
        context: { stream: "A", gameDay: "2026-10-18" },
      },
    ]);
    const key = await db
      .prepare("SELECT alert_key FROM forecast_ops_alerts")
      .first<{ alert_key: string }>();
    expect(key?.alert_key).toBe("forecast-v2:staging:A:budget_unexplained");
  });

  it("unions affected streams when two leases interleave their holds", async () => {
    await seedBudget(db, "2026-10-18", { metadata: 240 });
    const store = new MonitorStore(db, staging);
    const [leaseA, leaseB] = await Promise.all([store.acquire("A", now), store.acquire("B", now)]);
    await Promise.all([
      store.hold(leaseA!, "budget_exhausted", now),
      store.hold(leaseB!, "budget_exhausted", now + 10),
      store.hold(leaseA!, "budget_exhausted", now + 20),
    ]);
    const incidents = await alerts(db);
    expect(incidents).toHaveLength(1);
    const streams = String(incidents[0]?.context.affectedStreams).split(",").sort();
    expect(streams).toEqual(["A", "B"]);
  });

  it("keeps the incident open while the same game day still has budget", async () => {
    await seedBudget(db, "2026-10-18", { metadata: 240 });
    await holdOnBudget("A", now);
    await insertRun("r2");
    const store = new MonitorStore(db, staging);
    const lease = (await store.acquire("B", now + 60_000))!;
    // The detail budget is not the exhausted kind, so this reservation is admitted.
    await store.reserve(lease, "r2", "detail", now + 60_000, "1");
    const row = await db
      .prepare(
        `SELECT state FROM forecast_ops_alerts
         WHERE alert_key = 'forecast-v2:staging:budget:metadata:2026-10-18'`,
      )
      .first();
    expect(row).toEqual({ state: "open" });
  });

  it("closes the ended incident on the first reservation of a later game day", async () => {
    await seedBudget(db, "2026-10-18", { metadata: 240 });
    await holdOnBudget("A", now);
    const next = Date.parse("2026-10-18T20:00:00.000Z"); // 05:00 KST next game day
    await insertRun("r2");
    const store = new MonitorStore(db, staging);
    const lease = (await store.acquire("A", next))!;
    await store.reserve(lease, "r2", "metadata", next);
    const row = await db
      .prepare(
        `SELECT state, resolved_at, recovery_sent_at FROM forecast_ops_alerts
         WHERE alert_key = 'forecast-v2:staging:budget:metadata:2026-10-18'`,
      )
      .first();
    expect(row).toEqual({
      state: "resolved",
      resolved_at: new Date(next).toISOString(),
      recovery_sent_at: new Date(next).toISOString(),
    });
  });
});
