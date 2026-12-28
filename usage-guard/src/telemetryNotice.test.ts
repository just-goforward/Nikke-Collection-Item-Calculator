import { reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../schema.sql?raw";
import { usageGuardFixtures } from "./guard.test-fixtures";
import type { StoredGuardState } from "./types";
import worker, { runUsageGuard, usageGuardRunId } from "./worker";

const db = env.GUARD_DB;
const base = Date.parse("2026-09-01T02:03:00.000Z");
const at = (minutes: number) => base + minutes * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const workers = "usage_guard_interval_workers";
const timeout = "usage_guard_interval_timeout";
const { storedRun } = usageGuardFixtures(env, base);

type Alert = { title: string; description: string; color: number };
const messages: Alert[] = [];
const diagnostics: unknown[][] = [];
const message = {
  id: "123456789012345679",
  channel_id: env.DISCORD_ALERT_CHANNEL_ID,
  author: { bot: true },
};
const delivered = () => Response.json(message);
let discord = delivered;
let providerFailure: Error;

async function accept(minutes: number, action: "normal" | "warning" = "normal") {
  const now = at(minutes);
  vi.setSystemTime(now);
  const { observation, reserveTestRun, recordSample } = usageGuardFixtures(env, now);
  const id = `accepted-${minutes}`;
  await reserveTestRun(id);
  await recordSample(id, observation(action, now), env);
  return storedRun(id);
}

// Exercise the real guard's rejection, status, alert claim and receipt.
async function fail(minutes: number, code = workers, offsetMs = 0) {
  const now = at(minutes) + offsetMs;
  vi.setSystemTime(now);
  providerFailure = Object.assign(new Error("SENTINEL_provider_detail"), { code });
  await expect(runUsageGuard(env, now)).rejects.toBe(providerFailure);
  const row = await storedRun(await usageGuardRunId(env.DEPLOY_SHA, iso(now)));
  expect(row).toMatchObject({ status: "failure", error_code: code, effective_action: null });
  return row;
}

async function health() {
  const request = new Request("https://guard.test/health") as Parameters<typeof worker.fetch>[0];
  const response = await worker.fetch(request, env);
  return response.json<{ telemetryIncident: unknown }>();
}

const state = () =>
  db.prepare("SELECT * FROM usage_guard_state WHERE singleton_id=1").first<StoredGuardState>();

beforeEach(async () => {
  await reset();
  for (const sql of schema.split(";").filter((part) => part.trim())) await db.prepare(sql).run();
  vi.useFakeTimers({ toFake: ["Date"] });
  messages.length = 0;
  diagnostics.length = 0;
  discord = delivered;
  vi.spyOn(console, "warn").mockImplementation((...args) => {
    diagnostics.push(args);
  });
  vi.spyOn(console, "error").mockImplementation((...args) => {
    diagnostics.push(args);
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).endsWith("/subscriptions")) throw providerFailure;
    if (String(input) !== `https://discord.com/api/v10/channels/${message.channel_id}/messages`)
      throw new Error("unexpected_fetch");
    const body = JSON.parse(String(init?.body)) as { embeds: Alert[]; allowed_mentions: unknown };
    if (
      init?.method !== "POST" ||
      init.redirect !== "manual" ||
      JSON.stringify(body.allowed_mentions) !== '{"parse":[]}' ||
      !body.embeds[0] ||
      body.embeds.length !== 1
    )
      throw new Error("invalid_discord_request");
    messages.push(body.embeds[0]);
    return discord();
  });
  await accept(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(JSON.stringify([messages, diagnostics]).includes("SENTINEL")).toBe(false);
});

describe("Discord telemetry incident delivery", () => {
  it("announces the second early failure and each escalation once without advancing the guard", async () => {
    const initial = await state();
    await fail(10);
    expect(messages).toHaveLength(0);
    expect((await health()).telemetryIncident).toBeNull();
    for (const [minute, stage, alertAt, effectiveAction, count] of [
      [20, "delayed", 20, "normal", 1],
      [30, "delayed", 20, "normal", 1],
      [44, "delayed", 20, "normal", 1],
      [45, "forecast", 45, "disable_forecast_production", 2],
      [105, "forecast", 45, "disable_forecast_production", 2],
      [120, "stopped", 120, "hard_stop", 3],
      [150, "stopped", 120, "hard_stop", 3],
    ] as const) {
      vi.setSystemTime(at(minute));
      if (minute === alertAt) expect((await health()).telemetryIncident).toBeNull();
      await fail(minute);
      expect(messages).toHaveLength(count);
      const h = await health();
      expect(h).toMatchObject({ ok: false, effectiveAction, state: { observedAt: iso(base) } });
      expect(h.telemetryIncident).toEqual({
        stage,
        code: workers,
        observedAt: iso(base),
        deliveredAt: iso(at(alertAt)),
      });
    }
    expect(messages.map((m) => m.title)).toEqual([
      "사용량 측정 지연",
      "측정 지연으로 예보 발행 제한",
      "측정 지연으로 예보·통계 중단",
    ]);
    expect(await state()).toEqual(initial);
  });

  it("keeps distinct causes separate and only reuses the matching receipt", async () => {
    await fail(45);
    await fail(46, timeout);
    expect((await health()).telemetryIncident).toMatchObject({
      code: timeout,
      deliveredAt: iso(at(46)),
    });
    await fail(47);
    expect((await health()).telemetryIncident).toMatchObject({
      code: workers,
      deliveredAt: iso(at(45)),
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.description).toContain(workers);
    expect(messages[1]?.description).toContain(timeout);
  });

  it("claims just one message when two distinct invocations fail together", async () => {
    const now = at(120);
    vi.setSystemTime(now);
    providerFailure = Object.assign(new Error("SENTINEL_provider_detail"), { code: workers });
    const runs = await Promise.allSettled([runUsageGuard(env, now), runUsageGuard(env, now + 1)]);
    expect(runs.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(messages).toHaveLength(1);
    expect(await health()).toMatchObject({
      consecutiveFailures: 2,
      telemetryIncident: { stage: "stopped", code: workers },
    });
  });

  it("expires and renews a stopped incident exactly six hours after delivery", async () => {
    await fail(120);
    await fail(480, workers, -1);
    expect(messages).toHaveLength(1);
    expect((await health()).telemetryIncident).toMatchObject({ deliveredAt: iso(at(120)) });
    vi.setSystemTime(at(480));
    expect((await health()).telemetryIncident).toBeNull();
    await fail(480);
    expect(messages).toHaveLength(2);
    expect((await health()).telemetryIncident).toMatchObject({
      stage: "stopped",
      deliveredAt: iso(at(480)),
    });
  });

  it("starts the six-hour reminder when Discord confirms, even if the request took time", async () => {
    discord = () => {
      vi.setSystemTime(at(120) + 5000);
      return delivered();
    };
    await fail(120);
    discord = delivered;
    await fail(480, workers, 4999);
    expect(messages).toHaveLength(1);
    expect((await health()).telemetryIncident).toMatchObject({ deliveredAt: iso(at(120) + 5000) });
    vi.setSystemTime(at(480) + 5000);
    expect((await health()).telemetryIncident).toBeNull();
    await fail(480, workers, 5000);
    expect(messages).toHaveLength(2);
    expect((await health()).telemetryIncident).toMatchObject({ deliveredAt: iso(at(480) + 5000) });
  });

  it("does not reuse a fresh stopped receipt across the billing period boundary", async () => {
    const end = Date.parse("2026-09-15T00:00:00.000Z");
    const boundary = (end - base) / 60_000;
    await accept(boundary - 150);
    await fail(boundary - 30);
    vi.setSystemTime(end - 1);
    expect((await health()).telemetryIncident).toMatchObject({ stage: "stopped" });
    vi.setSystemTime(end);
    expect(await health()).toMatchObject({
      effectiveAction: "hard_stop",
      degradationReason: "time_contract_invalid",
      telemetryIncident: null,
    });
  });

  it("retries a failed transport only after 30 minutes without silencing another failure code", async () => {
    discord = () => {
      throw new TypeError("SENTINEL_discord_detail");
    };
    expect(await fail(120)).toMatchObject({
      alert_status: expect.stringMatching(/discord_network$/),
    });
    expect((await health()).telemetryIncident).toBeNull();
    discord = delivered;
    await fail(121, timeout);
    expect((await health()).telemetryIncident).toMatchObject({ code: timeout });
    await fail(150, workers, -1);
    expect(messages).toHaveLength(2);
    expect((await health()).telemetryIncident).toBeNull();
    await fail(150);
    expect(messages).toHaveLength(3);
    expect((await health()).telemetryIncident).toMatchObject({
      code: workers,
      deliveredAt: iso(at(150)),
    });
  });

  it("allows an escalation to bypass the retry cooldown without manufacturing a recovery", async () => {
    discord = () => new Response(null, { status: 429 });
    await fail(35);
    await fail(40);
    await fail(45);
    expect(messages).toHaveLength(2);
    expect((await health()).telemetryIncident).toBeNull();
    discord = delivered;
    expect(await accept(60)).toMatchObject({ status: "completed", alert_status: "unchanged" });
    expect(messages).toHaveLength(2);
  });

  it.each([
    ["no content", () => new Response(null, { status: 204 })],
    ["invalid JSON", () => new Response("SENTINEL_response")],
    ["missing id", () => Response.json({ ...message, id: undefined })],
    ["non-string id", () => Response.json({ ...message, id: 123 })],
    ["short id", () => Response.json({ ...message, id: "1".repeat(16) })],
    ["long id", () => Response.json({ ...message, id: "1".repeat(21) })],
    ["zero id", () => Response.json({ ...message, id: "0".repeat(18) })],
    ["wrong destination", () => Response.json({ ...message, channel_id: "999999999999999999" })],
    ["non-bot author", () => Response.json({ ...message, author: { bot: false } })],
    ["oversize envelope", () => Response.json({ ...message, excess: "x".repeat(32 * 1024) })],
    ["redirect", () => new Response(null, { status: 307 })],
  ] as const)("does not expose a receipt on %s", async (_name, response) => {
    discord = response;
    await fail(45);
    expect(messages).toHaveLength(1);
    expect((await health()).telemetryIncident).toBeNull();
  });

  it("does not advertise a damaged, backdated or future delivery time", async () => {
    await fail(45);
    const prefix = `notice|forecast|${iso(base)}|`;
    for (const stamp of [
      "invalid",
      iso(at(45) - 1),
      iso(at(45) + 1),
      iso(at(45)).replace(".000Z", "Z"),
    ]) {
      await db
        .prepare("UPDATE usage_guard_runs SET alert_status=? WHERE status='failure'")
        .bind(prefix + stamp)
        .run();
      expect((await health()).telemetryIncident).toBeNull();
    }
  });

  it("keeps provider identifiers private and hides a prior receipt while the next run is incomplete", async () => {
    discord = () => Response.json({ ...message, content: "SENTINEL_discord_content" });
    const row = await fail(45);
    const publicHealth = await health();
    expect(publicHealth.telemetryIncident).toMatchObject({ stage: "forecast", code: workers });
    const retained = JSON.stringify([row, publicHealth, diagnostics]);
    for (const marker of [message.id, message.channel_id, "SENTINEL"]) {
      expect(retained.includes(marker)).toBe(false);
    }
    vi.setSystemTime(at(60));
    await usageGuardFixtures(env, at(60)).reserveTestRun("in-progress");
    expect(await health()).toMatchObject({
      ok: false,
      latestRun: { status: "running" },
      telemetryIncident: null,
    });
  });

  it("withdraws the receipt if the accepted state, release flag or evidence no longer verifies", async () => {
    await fail(45);
    expect((await health()).telemetryIncident).not.toBeNull();
    for (const mutation of [
      "action='warning'",
      "action='normal', release_pending=1",
      "release_pending=0, evidence_hash=lower(hex(zeroblob(32)))",
    ]) {
      await db.prepare(`UPDATE usage_guard_state SET ${mutation}`).run();
      expect((await health()).telemetryIncident).toBeNull();
    }
  });
});

describe("independent telemetry and quota recovery", () => {
  it("does not announce recovery when a concurrent older observation was merely rejected", async () => {
    vi.setSystemTime(at(45));
    const { reserveTestRun, observation, recordSample } = usageGuardFixtures(env, at(45));
    await reserveTestRun("late");
    await recordSample("late", observation("normal", base - 1000), env);
    expect(await storedRun("late")).toMatchObject({
      status: "failure",
      error_code: "usage_guard_evidence_rejected",
      alert_status: "sent",
    });
    expect((await health()).telemetryIncident).toBeNull();
    expect(await accept(60)).toMatchObject({ status: "completed", alert_status: "unchanged" });
    expect(messages).toHaveLength(1);
  });

  it("stays quiet on normal observations and recovers once per notified incident", async () => {
    await accept(15);
    expect(messages).toHaveLength(0);
    await fail(60);
    expect(await accept(75)).toMatchObject({
      status: "completed",
      alert_status: "measurement_sent",
    });
    expect((await health()).telemetryIncident).toBeNull();
    expect(messages[1]?.title).toBe("사용량 측정 복구");
    expect(messages[1]?.description).toContain("별도로 확인");
    expect(await state()).toMatchObject({ last_alert_action: null, action: "normal" });
    await accept(90);
    expect(messages).toHaveLength(2);
    await fail(135);
    expect(messages).toHaveLength(3);
    expect((await health()).telemetryIncident).toMatchObject({ observedAt: iso(at(90)) });
  });

  it("retries an undelivered recovery on the next accepted observation and then stops", async () => {
    await fail(45);
    discord = () => new Response(null, { status: 503 });
    expect(await accept(60)).toMatchObject({
      status: "completed",
      alert_status: "measurement_retry",
    });
    discord = delivered;
    expect(await accept(75)).toMatchObject({
      status: "completed",
      alert_status: "measurement_sent",
    });
    await accept(90);
    expect(messages.map((m) => m.title)).toEqual([
      "측정 지연으로 예보 발행 제한",
      "사용량 측정 복구",
      "사용량 측정 복구",
    ]);
    expect(await state()).toMatchObject({ last_alert_action: null, observed_at: iso(at(90)) });
  });

  it("gives a real quota warning precedence and never clears a quota latch on measurement alone", async () => {
    await fail(45);
    await accept(60, "warning");
    expect(messages[1]?.title).toBe("Cloudflare quota guard 단계 변경");
    await accept(75);
    expect(messages).toHaveLength(2);
    await fail(120);
    expect((await health()).telemetryIncident).toBeNull();
    await accept(135);
    expect(messages).toHaveLength(3);
    expect(await state()).toMatchObject({ action: "warning", last_alert_action: "warning" });
  });

  it.each(["delivery", "marker"] as const)(
    "keeps the accepted run intact on quota %s failure",
    async (fault) => {
      if (fault === "delivery") {
        discord = () => new Response(null, { status: 503 });
      } else {
        await db
          .prepare(`CREATE TRIGGER reject_marker BEFORE UPDATE OF last_alert_action ON usage_guard_state
        BEGIN SELECT RAISE(ABORT, 'test_marker_failed'); END`)
          .run();
      }
      expect(await accept(15, "warning")).toMatchObject({
        status: "completed",
        error_code: null,
        effective_action: "warning",
        alert_status: fault === "delivery" ? "discord_http_503" : "sent",
      });
      expect(await state()).toMatchObject({
        action: "warning",
        last_alert_action: null,
        observed_at: iso(at(15)),
      });
      if (fault === "marker") await db.prepare("DROP TRIGGER reject_marker").run();
      discord = delivered;
      await accept(30, "warning");
      expect(messages).toHaveLength(2);
      expect(await state()).toMatchObject({ action: "warning", last_alert_action: "warning" });
    },
  );
});
