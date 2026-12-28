import assert from "node:assert/strict";
import test from "node:test";
import monitor, { classify } from "./monitor.ts";

const DAY = 86_400;
const NOW = Date.parse("2026-12-22T02:05:36Z");
const healthy = { raw: true, guard: true };
const failed = { raw: true, guard: false };
const age = (ageSeconds, change = {}) => ({
  version: 1,
  observedAt: new Date(Date.now() - ageSeconds * 1000).toISOString(),
  ageSeconds,
  pulseStale: ageSeconds >= 1800,
  measured: "normal",
  applied: "normal",
  latest: "completed",
  releasePending: false,
  ...change,
});
const quota = (action) => age(115, { applied: action, measured: action });
const reasons = (pulse, info) => classify(pulse, info).map((a) => a.reason);

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const messages = [];
  const data = new Map();
  const inspector = { calls: 0 };
  let pulse = healthy;
  let guard = null;
  const env = {
    PULSE: {
      async status() {
        if (pulse instanceof Error) throw pulse;
        return pulse;
      },
    },
    GUARD: {
      async status() {
        inspector.calls++;
        if (guard instanceof Error) throw guard;
        return guard;
      },
    },
    MAIL: {
      async send(mail) {
        messages.push(mail);
      },
    },
    DESTINATION: "test@example.invalid",
    INCIDENT: {
      async get(key, type) {
        const entry = data.get(key);
        if (!entry || entry.expires <= Date.now()) return null;
        return type === "json" ? JSON.parse(entry.value) : entry.value;
      },
      async put(key, value, { expirationTtl }) {
        assert.equal(expirationTtl, DAY);
        data.set(key, { value, expires: Date.now() + 1000 * expirationTtl });
      },
      async delete(key) {
        data.delete(key);
      },
    },
  };
  return {
    env,
    messages,
    inspector,
    async check(atSeconds, p, report = null) {
      t.mock.timers.setTime(NOW + atSeconds * 1000);
      pulse = p;
      guard = report;
      return monitor.scheduled({}, env);
    },
  };
}

test("sampled delay leaves the marker visible, skips only its mail and never consumes cooldown", async (t) => {
  const { check, messages, env } = fixture(t);
  const held = { latest: "failure", sampledMeasurementDeferred: true };
  await check(0, failed, age(1917, held));
  assert.equal(messages.length, 0);
  assert.equal(await env.INCIDENT.get("active"), "usage-measurement-delayed");
  assert.equal(await env.INCIDENT.get("sent:v2"), null);
  await check(10, { raw: false, guard: false }, age(1927, held));
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /raw-collection-check-failed$/);
  assert.equal((await env.INCIDENT.get("sent:v2", "json")).telemetry, undefined);
  await check(20, failed, age(1937, { latest: "failure" }));
  assert.match(messages[1].subject, /usage-measurement-delayed$/);
  await check(900, failed, age(2700, held));
  assert.match(messages[2].subject, /usage-delay-forecast-paused$/);
  await check(5400, failed, age(7200, held));
  assert.match(messages[3].subject, /usage-delay-hard-stop$/);
  await check(5500, healthy);
  assert.equal(await env.INCIDENT.get("active"), null);
});

test("inconsistent, absent or non-boolean sampling flags cannot hide independent alarms", async (t) => {
  for (const change of [
    { latest: "running", sampledMeasurementDeferred: true },
    { latest: "failure", sampledMeasurementDeferred: "true" },
    { latest: "failure", sampledMeasurementDeferred: true, measured: "warning", applied: "warning" },
    { latest: "failure", sampledMeasurementDeferred: true, applied: "hard_stop" },
  ]) {
    const { check, messages } = fixture(t);
    await check(0, failed, age(1917, change));
    assert.match(messages[0].subject, /usage-measurement-delayed/);
    t.mock.timers.reset();
  }
});

test("22 December replay sends one message despite three separate delayed intervals", async (t) => {
  const { check, messages, env, inspector } = fixture(t);
  // KST 11:05, 11:35, 12:05, 12:35, 13:05, 13:35, 14:05, 14:35.
  for (const [step, seconds] of [2817, 0, 1917, 3717, 0, 1917, 0, 0].entries()) {
    await check(
      step * 1800,
      seconds ? failed : healthy,
      seconds ? age(seconds, { latest: "failure" }) : null,
    );
  }
  assert.equal(inspector.calls, 4);
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /usage-delay-forecast-paused/);
  assert.equal(messages[0].to, env.DESTINATION);
  assert.match(messages[0].text, /metadata check passed/);
  assert.doesNotMatch(messages[0].text, /maintenance|deploy|freeze|exceeded|#9/i);
  assert.equal(await env.INCIDENT.get("active"), null);
  assert.ok(await env.INCIDENT.get("sent:v2"));
});

test("a new cause and an escalation bypass cooldown, lower severity and recovery do not", async (t) => {
  const { check, messages } = fixture(t);
  await check(0, failed, age(1800));
  await check(1800, healthy);
  await check(3600, failed, age(1900));
  await check(5400, failed, age(2700));
  await check(7200, failed, age(7200));
  await check(9000, failed, age(1900));
  await check(10800, failed, age(7201, { measured: "warning", applied: "warning" }));
  await check(12600, failed, quota("hard_stop"));
  await check(14400, { raw: false, guard: true });
  assert.deepEqual(
    messages.map((m) => m.subject.split(": ")[1]),
    [
      "usage-measurement-delayed",
      "usage-delay-forecast-paused",
      "usage-delay-hard-stop",
      "usage-limit-warning",
      "usage-limit-hard-stop",
      "raw-collection-check-failed",
    ],
  );
});

test("a notification for another cause does not restart a 24 hour timer", async (t) => {
  const { check, messages } = fixture(t);
  await check(0, failed, quota("warning"));
  await check(60, healthy);
  await check(DAY - 3600, { raw: false, guard: false }, quota("warning"));
  assert.match(messages[1].subject, /raw-collection-check-failed$/);
  assert.doesNotMatch(messages[1].subject, /usage-limit/);
  await check(DAY - 1, failed, quota("warning"));
  assert.equal(messages.length, 2);
  await check(DAY, failed, quota("warning"));
  assert.equal(messages.length, 3);
  await check(DAY + 3000, { raw: false, guard: true });
  assert.equal(messages.length, 3);
});

test("concurrent causes go in one message, a recovered cause does not mask the other", async (t) => {
  const { check, messages, env } = fixture(t);
  await env.INCIDENT.put("active", "usage-guard-not-normal", { expirationTtl: DAY });
  await check(0, { raw: false, guard: false }, quota("disable_staging"));
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /raw-collection-check-failed, usage-limit-disable-staging/);
  assert.match(messages[0].text, /metadata/);
  assert.match(messages[0].text, /Staging automation/);
  await check(1800, failed, quota("disable_staging"));
  assert.equal(await env.INCIDENT.get("active"), "usage-limit-disable-staging");
  await check(3600, { raw: false, guard: true });
  assert.equal(await env.INCIDENT.get("active"), "raw-collection-check-failed");
  assert.equal(messages.length, 1);
});

test("failure to send does not consume the cooldown; the next check retries", async (t) => {
  const { check, env, messages } = fixture(t);
  const send = env.MAIL.send;
  env.MAIL.send = async () => {
    throw new Error("delivery rejected");
  };
  await assert.rejects(check(0, failed, age(1900)), /collector_heartbeat_send_failed/);
  assert.equal(await env.INCIDENT.get("sent:v2"), null);
  env.MAIL.send = send;
  await check(1800, failed, age(1900));
  await check(3600, failed, age(1900));
  assert.equal(messages.length, 1);
});

test("RPC failures preserve independent collector and quota signals", async (t) => {
  const { check, messages } = fixture(t);
  const sentinel = new Error("SENTINEL should never leave this binding");
  await check(0, { raw: false, guard: false }, sentinel);
  await check(1800, sentinel, quota("hard_stop"));
  assert.match(messages[0].subject, /raw-collection-check-failed, usage-guard-unavailable/);
  assert.match(messages[1].subject, /heartbeat-unavailable, usage-limit-hard-stop/);
  assert.doesNotMatch(JSON.stringify(messages), /SENTINEL/);
});

test("the held warning on 10 December does not become a new threshold warning", () => {
  for (const releasePending of [false, true]) {
    const held = age(114, { applied: "warning", releasePending });
    assert.deepEqual(reasons(failed, held), []);
    assert.deepEqual(reasons({ raw: false, guard: false }, held), ["raw-collection-check-failed"]);
    assert.deepEqual(reasons(failed, { ...held, latest: "failure" }), ["usage-guard-unavailable"]);
  }
  assert.deepEqual(reasons(failed, age(114, { applied: "disable_forecast_production" })), [
    "retained-limit-disable-forecast-production",
  ]);
});

test("delay, production pause and hard stop have distinct boundaries", () => {
  for (const [seconds, reason] of [
    [1799, "usage-guard-unavailable"],
    [1800, "usage-measurement-delayed"],
    [2699, "usage-measurement-delayed"],
    [2700, "usage-delay-forecast-paused"],
    [7199, "usage-delay-forecast-paused"],
    [7200, "usage-delay-hard-stop"],
  ])
    assert.deepEqual(reasons(failed, age(seconds)), [reason]);
  assert.deepEqual(reasons(failed, age(1799, { pulseStale: true })), ["usage-measurement-delayed"]);
  assert.deepEqual(reasons(healthy, null), []);
});

test("missing, incompatible and inconsistent readings fail visibly", () => {
  for (const data of [
    null,
    {},
    age(-1),
    age(1),
    age(0, { measured: "warning" }),
    age(1, { latest: "nope" }),
    age(1900, { version: 0 }),
    age(1900, { pulseStale: false }),
    age(1798, { pulseStale: true }),
    age(2000, { pulseStale: undefined }),
    age(2, { applied: "SENTINEL" }),
    age(2, { observedAt: "bogus" }),
    age(2, { releasePending: true }),
  ])
    assert.deepEqual(reasons(failed, data), ["usage-guard-unavailable"]);
  assert.deepEqual(reasons({}, null), ["heartbeat-unavailable"]);
  assert.deepEqual(reasons({ raw: false }, null), [
    "raw-collection-check-failed",
    "heartbeat-unavailable",
  ]);
});

test("pending or held state never claims full recovery, corrupted history cannot hide a real stop", async (t) => {
  const { check, env, messages } = fixture(t);
  await check(0, failed, age(61, { applied: "warning", releasePending: true }));
  assert.equal(await env.INCIDENT.get("active"), "usage-release-pending");
  await check(1800, failed, age(61, { applied: "warning" }));
  assert.equal(await env.INCIDENT.get("active"), "usage-warning-held");
  assert.equal(messages.length, 0);
  await env.INCIDENT.put("sent:v2", "bad JSON", { expirationTtl: DAY });
  await check(3600, failed, quota("hard_stop"));
  assert.match(messages[0].subject, /usage-limit-hard-stop/);
});

test("a confirmed billing-period stop bypasses a prior status failure", async (t) => {
  const { check, messages } = fixture(t);
  await check(0, failed, null);
  await check(1800, failed, { version: 1, timeBlocked: true });
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /usage-period-hard-stop/);
});

test("a held restriction cannot silence an actual breach of the same rank", async (t) => {
  const { check, messages } = fixture(t);
  const held = age(100, { applied: "hard_stop", releasePending: true });
  await check(0, failed, held);
  await check(1800, healthy);
  await check(3600, failed, quota("hard_stop"));
  await check(5400, failed, held);
  assert.deepEqual(
    messages.map((m) => m.subject.split(": ")[1]),
    ["retained-limit-hard-stop", "usage-limit-hard-stop"],
  );
});

test("retained restrictions do not hide worsening observations or cause extra messages", async (t) => {
  const { check, messages } = fixture(t);
  await check(0, failed, age(100, { measured: "warning", applied: "hard_stop" }));
  await check(1800, failed, quota("hard_stop"));
  await check(3600, failed, age(100, { applied: "hard_stop" }));
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /usage-limit-hard-stop/);
});
