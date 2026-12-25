import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build, stop } from "esbuild";
import { handleOptions } from "../cloudflare/src/http.ts";

mock.method(globalThis, "fetch", async () => assert.fail("External fetch is forbidden"));
after(async () => {
  mock.restoreAll();
  await stop();
});

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../site-worker/src/worker.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  write: false,
  logLevel: "silent",
});
const gatewayModule = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`;
const { default: gateway } = await import(gatewayModule);
const config = readFileSync(new URL("../cloudflare/wrangler.toml", import.meta.url), "utf8");
const productionOrigins = JSON.parse(config.match(/^\[vars\]\s*\r?\nALLOWED_ORIGINS = ("[^"]*")/m)[1]);
const stagingOrigins = JSON.parse(config.match(/^\[env\.staging\.vars\]\s*\r?\nALLOWED_ORIGINS = ("[^"]*")/m)[1]);
const production = "https://nikkecollection.com";
const staging = "https://staging.nikkecollection.com";
const target = `${staging}/api/events`;
const ASSETS = { fetch: async () => assert.fail("API requests must not reach assets") };

test("only successful versioned assets keep immutable caching across releases", async () => {
  const path = "/assets/browserWorker-bg-Zx23f4eA.js";
  const policy = "public, max-age=31536000, immutable";
  for (const status of [200, 404, 503]) {
    const response = await gateway.fetch(new Request(production + path), {
      SITE_ENV: "production",
      ASSETS: { fetch: async () => new Response("body", { status, headers: { "Cache-Control": policy } }) },
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Cache-Control"), status === 200 ? policy : "no-store");
    assert.equal(await response.text(), "body");
  }
});

const credentials = {
  Cookie: "private-cookie=fixture",
  Authorization: "Bearer private-fixture",
  "Proxy-Authorization": "Basic private-fixture",
};

function preflight(url = target, headers = {}) {
  return new Request(url, {
    method: "OPTIONS",
    headers: {
      Origin: production,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
      ...headers,
    },
  });
}

function assertForwarded(request, original) {
  assert.equal(request.url, original.url);
  assert.equal(request.method, original.method);
  assert.equal(request.redirect, "manual");
  assert.equal(request.headers.get("Origin"), original.headers.get("Origin"));
  for (const header of Object.keys(credentials)) assert.equal(request.headers.has(header), false);
}

test("events preflight uses backend CORS without expanding gateway write authority", async (t) => {
  await t.test("production selector preflights staging with unchanged Origin and no credentials", async () => {
    const original = preflight(target, credentials);
    let calls = 0;
    const response = await gateway.fetch(original, {
      ASSETS,
      STATS: {
        async fetch(request) {
          calls++;
          assertForwarded(request, original);
          assert.equal(request.headers.get("Access-Control-Request-Method"), "POST");
          assert.equal(request.headers.get("Access-Control-Request-Headers"), "content-type");
          // Use the pure backend CORS handler, not its D1/provider-backed event handler.
          return handleOptions(request, {
            ALLOWED_ORIGINS: stagingOrigins,
            get DB() { assert.fail("Preflight must not access D1"); },
          });
        },
      },
    });
    assert.equal(response.status, 204);
    assert.equal(calls, 1);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), production);
    assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, POST, OPTIONS");
    assert.equal(response.headers.get("Access-Control-Allow-Headers"), "Content-Type");
    assert.equal(response.headers.has("Access-Control-Allow-Credentials"), false);
    assert.equal(response.headers.get("Vary"), "Origin");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(await response.text(), "");
  });

  await t.test("backend environment allowlists alone decide origin authority", async () => {
    for (const [allowed, origin, expectedStatus, expectedOrigin] of [
      [stagingOrigins, staging, 204, staging],
      [productionOrigins, production, 204, production],
      [productionOrigins, staging, 403, null],
      [stagingOrigins, "https://untrusted.example", 403, null],
      [stagingOrigins, "null", 403, null],
    ]) {
      const original = preflight(target, { Origin: origin });
      let calls = 0;
      const response = await gateway.fetch(original, {
        ASSETS,
        STATS: { async fetch(request) {
          calls++;
          assertForwarded(request, original);
          return handleOptions(request, { ALLOWED_ORIGINS: allowed });
        } },
      });
      assert.equal(response.status, expectedStatus, origin);
      assert.equal(calls, 1);
      assert.equal(response.headers.get("Access-Control-Allow-Origin"), expectedOrigin);
      assert.equal(response.headers.has("Access-Control-Allow-Credentials"), false);
    }
  });

  await t.test("requested headers cannot create backend CORS authority", async () => {
    const original = preflight(target, {
      "Access-Control-Request-Headers": "content-type, authorization",
    });
    const response = await gateway.fetch(original, {
      ASSETS,
      STATS: { async fetch(request) {
        assertForwarded(request, original);
        assert.equal(request.headers.get("Access-Control-Request-Headers"), "content-type, authorization");
        return handleOptions(request, { ALLOWED_ORIGINS: stagingOrigins });
      } },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Access-Control-Allow-Headers"), "Content-Type");
    assert.equal(response.headers.has("Access-Control-Allow-Credentials"), false);
  });

  await t.test("missing preflight headers and unsupported requested methods never reach STATS", async () => {
    const requests = [
      new Request(target, { method: "OPTIONS" }),
      new Request(target, { method: "OPTIONS", headers: { Origin: production } }),
      new Request(target, { method: "OPTIONS", headers: { "Access-Control-Request-Method": "POST" } }),
      preflight(target, { Origin: "" }),
      ...["", "GET", "PUT", "DELETE", "OPTIONS", "post", "POST, DELETE"].map(method =>
        preflight(target, { "Access-Control-Request-Method": method })),
    ];
    for (const request of requests) {
      const response = await gateway.fetch(request, {
        ASSETS,
        STATS: { fetch: async () => assert.fail("Invalid preflight reached STATS") },
      });
      assert.equal(response.status, 405);
      assert.deepEqual(await response.json(), { error: "method_not_allowed" });
      assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
    }
  });

  await t.test("no other API or reserved route gains an OPTIONS path", async () => {
    for (const [path, status] of [
      ["/api/stats", 405],
      ["/api/_ci/stats-health", 404], ["/api/unknown", 404],
      ["/api/events/extra", 404], ["/auth", 404], ["/auth/callback", 404],
      ["/account", 404], ["/account/workspace", 404],
      ["/admin", 404], ["/v1", 404], ["/v1/events", 404],
    ]) {
      const response = await gateway.fetch(preflight(staging + path), {
        ASSETS,
        STATS: { fetch: async () => assert.fail("Reserved preflight reached STATS") },
      });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
    }
    for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) {
      const response = await gateway.fetch(new Request(target, { method }), {
        ASSETS,
        STATS: { fetch: async () => assert.fail("Unsupported event method reached STATS") },
      });
      assert.equal(response.status, 405, method);
    }
  });

  await t.test("existing JSON POST still forwards its body and strips credentials and response cookies", async () => {
    const body = JSON.stringify({ version: 1, eventId: "synthetic-event-0001" });
    const original = new Request(target, {
      method: "POST",
      headers: { Origin: production, "Content-Type": "application/json", ...credentials },
      body,
    });
    let calls = 0;
    const response = await gateway.fetch(original, {
      ASSETS,
      STATS: { async fetch(request) {
        calls++;
        assertForwarded(request, original);
        assert.equal(request.headers.get("Content-Type"), "application/json");
        assert.equal(await request.text(), body);
        return Response.json({ ok: true }, { headers: { "Set-Cookie": "must-not-leak=1" } });
      } },
    });
    assert.equal(calls, 1);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.has("Set-Cookie"), false);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  });

  await t.test("preflight retains manual redirects and missing or failed service responses", async () => {
    const original = preflight();
    const redirect = await gateway.fetch(original, {
      ASSETS,
      STATS: { async fetch(request) {
        assertForwarded(request, original);
        return new Response(null, {
          status: 302,
          headers: { Location: "https://untrusted.example/no-follow", "Set-Cookie": "must-not-leak=1" },
        });
      } },
    });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("Location"), "https://untrusted.example/no-follow");
    assert.equal(redirect.headers.has("Set-Cookie"), false);
    const missing = await gateway.fetch(preflight(), { ASSETS });
    assert.equal(missing.status, 503);
    assert.deepEqual(await missing.json(), { error: "service_not_configured" });
    const warnings = [];
    const warn = t.mock.method(console, "warn", line => warnings.push(line));
    try {
      const failed = await gateway.fetch(preflight(), {
        ASSETS,
        STATS: { fetch: async () => { throw new Error("private-upstream-detail"); } },
      });
      assert.equal(failed.status, 502);
      assert.deepEqual(await failed.json(), { error: "service_unavailable" });
      assert.equal(failed.headers.get("Cache-Control"), "no-store");
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes("private-upstream-detail"), false);
    } finally {
      warn.mock.restore();
    }
  });
});

test("v3 decision preflight preserves legacy CORS but retires without fallback in the named profile", async () => {
  const original = preflight(`${staging}/api/decision-events`, credentials);
  let legacyCalls = 0;
  const legacy = await gateway.fetch(original, {
    ASSETS,
    STATS: {
      async fetch(request) {
        legacyCalls++;
        assertForwarded(request, original);
        assert.equal(request.headers.get("Access-Control-Request-Method"), "POST");
        assert.equal(request.headers.get("Access-Control-Request-Headers"), "content-type");
        return handleOptions(request, {
          ALLOWED_ORIGINS: stagingOrigins,
          get DB() { assert.fail("Legacy CORS must not access D1"); },
        });
      },
    },
  });
  assert.equal(legacyCalls, 1);
  assert.equal(legacy.status, 204);
  assert.equal(legacy.headers.get("Access-Control-Allow-Origin"), production);
  assert.equal(legacy.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  assert.equal(legacy.headers.has("Access-Control-Allow-Credentials"), false);
  assert.equal(await legacy.text(), "");

  let namedCalls = 0, fallbackCalls = 0;
  const named = await gateway.fetch(preflight(`${staging}/api/decision-events`, credentials), {
    ASSETS,
    STATS_INGEST: {
      async fetch() { namedCalls++; assert.fail("Retired v3 must not invoke Ingest"); },
    },
    STATS: {
      async fetch() { fallbackCalls++; assert.fail("Retired v3 must not use legacy fallback"); },
    },
  });
  assert.equal(named.status, 410);
  assert.deepEqual(await named.json(), { error: "decision_v3_retired" });
  assert.equal(namedCalls, 0);
  assert.equal(fallbackCalls, 0);
});

test("forecast and version share a bounded, guarded primary read", async t => {
  const cutoff = Date.parse("2026-12-25T00:18:39.434+09:00");
  let now = cutoff;
  t.mock.method(Date, "now", () => now);
  const warnings = [];
  t.mock.method(console, "warn", line => warnings.push(JSON.parse(line)));
  // The endpoint captures Date.now on module initialization.
  const { default: site } = await import(`${gatewayModule}#forecast`);
  const forecast = "/api/forecast", version = "/api/forecast/version";
  const iso = ms => new Date(ms).toISOString();
  const guard = (ageMinutes, action = "normal") => ({
    action, observed_at: iso(cutoff - ageMinutes * 60_000),
    period_start: "2026-12-01T00:00:00Z", period_end: "2027-01-01T00:00:00Z",
    evidence_hash: "a".repeat(64),
  });
  function active(sequence, environment = "production") {
    const candidateId = `forecast-fixture-${sequence}`;
    const payload = JSON.stringify({ candidateId });
    const contentHash = createHash("sha256").update(payload).digest("hex");
    const statement = { sequence, environment, mode: "active", candidateId, contentHash };
    return {
      sequence, environment, signed_pointer_json: JSON.stringify({ statement, signature: "fixture" }),
      candidate_id: candidateId, payload_hash: contentHash, sealed_hash: contentHash,
      key_id: "fixture", artifact_signature: "fixture", payload_json: payload,
    };
  }
  function fixture(guardRow, environment = "production") {
    const rows = { guard: guardRow, active: active(1, environment) };
    const reads = { guard: 0, active: 0 };
    function database(key, table) {
      return { withSession(constraint) {
        assert.equal(constraint, "first-primary");
        return { prepare(sql) {
          assert.match(sql, /^SELECT /);
          assert.match(sql, table);
          return { async first() {
            reads[key]++;
            return typeof rows[key] === "function" ? rows[key]() : rows[key];
          } };
        } };
      } };
    }
    const env = {
      ASSETS, SITE_ENV: environment, FORECAST_RUNTIME_MODE: "enabled",
      USAGE_GUARD_DB: database("guard", /FROM usage_guard_state/),
      FORECAST_DB: database("active", /FROM forecast_runtime_active/),
      FORECAST_RATE_LIMITER: { limit: async () => ({ success: true }) },
    };
    async function get(path = forecast, status = 200) {
      const response = await site.fetch(new Request(production + path, {
        headers: { "CF-Connecting-IP": "192.0.2.1" },
      }), env);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      const body = await response.json();
      if (status === 200) {
        assert.equal(Object.hasOwn(body, "artifact"), path === forecast);
        assert(body.remainingMs > 0 && body.remainingMs <= 60_000);
      } else {
        assert.deepEqual(body, { error: status === 429 ? "forecast_rate_limited" : "forecast_unavailable" });
      }
      return body;
    }
    const burst = status => Promise.all(Array.from({ length: 32 }, (_, i) => get(i % 2 ? version : forecast, status)));
    return { get, burst, rows, reads, env };
  }

  await t.test("at the exclusive guard cutoff a burst observes a new approval and revalidated payload", async () => {
    const { get, burst, rows, reads } = fixture(guard(45));
    now = cutoff - 10_000;
    assert.equal((await get()).remainingMs, 10_000);
    rows.guard = guard(0);
    rows.active = active(2);
    now = cutoff - 1;
    assert.equal((await get(version)).remainingMs, 1);
    assert.deepEqual(reads, { guard: 1, active: 1 });
    now = cutoff;
    for (const body of await burst(200)) {
      assert.equal(JSON.parse(body.pointer.statement).sequence, 2);
      if (body.artifact) assert.equal(body.artifact.candidate, rows.active.payload_json);
      assert.equal(body.remainingMs, 60_000);
    }
    now += 59_999;
    assert.equal((await get()).remainingMs, 1);
    assert.deepEqual(reads, { guard: 2, active: 2 });
    rows.guard = guard(0, "hard_stop");
    now++;
    await get(version, 503);
    assert.deepEqual(reads, { guard: 3, active: 2 });
  });

  await t.test("only stale telemetry retries after five seconds, including on a cold cache", async () => {
    for (const action of ["normal", "warning"]) {
      const { get, burst, rows, reads } = fixture(guard(45, action));
      if (action === "normal") {
        now = cutoff - 1;
        await get(version);
      }
      const initial = { ...reads };
      now = cutoff;
      await burst(503);
      now += 4_999;
      await get(forecast, 503);
      assert.deepEqual(reads, { guard: initial.guard + 1, active: initial.active });
      now++;
      await burst(503);
      rows.guard = guard(0);
      now += 4_999;
      await get(version, 503);
      assert.deepEqual(reads, { guard: initial.guard + 2, active: initial.active });
      now++;
      await burst(200);
      assert.deepEqual(reads, { guard: initial.guard + 3, active: initial.active + 1 });
    }
  });

  await t.test("quota, hard stop, invalid telemetry and database failures stay closed for a minute", async () => {
    for (const [row, environment = "production"] of [
      [guard(0, "disable_forecast_production")], [guard(45, "disable_statistics_writes")],
      [guard(45, "hard_stop")], [guard(120)], [guard(45, "disable_staging")],
      [guard(0, "disable_staging"), "staging"], [guard(45, "unknown")],
      [null], [{ ...guard(45), evidence_hash: "invalid" }],
      [{ ...guard(45), observed_at: "invalid" }], [guard(-2)],
      [{ ...guard(45), period_end: iso(cutoff) }],
      [() => { throw new Error("private-provider-message"); }],
    ]) {
      now = cutoff;
      const { get, rows, reads } = fixture(row, environment);
      await get(version, 503);
      rows.guard = guard(0);
      now += 59_999;
      await get(forecast, 503);
      assert.deepEqual(reads, { guard: 1, active: 0 });
      now++;
      await get();
      assert.deepEqual(reads, { guard: 2, active: 1 });
    }
    assert(!JSON.stringify(warnings).includes("private-provider-message"));
  });

  await t.test("renewal cannot prolong an old payload or retry a corrupt replacement early", async () => {
    const { get, rows, reads } = fixture(guard(45));
    now = cutoff - 1;
    await get();
    now++;
    rows.guard = guard(0);
    rows.active = { ...active(2), payload_json: "{}" };
    await get(version, 503);
    assert.equal(warnings.at(-1).code, "forecast_hash_mismatch");
    rows.active = active(2);
    now += 59_999;
    await get(forecast, 503);
    assert.deepEqual(reads, { guard: 2, active: 2 });
    now++;
    assert.equal((await get()).artifact.candidate, rows.active.payload_json);
  });

  await t.test("an expiring period or slow primary read cannot yield stale bytes", async () => {
    const { get, reads } = fixture({ ...guard(1), period_end: iso(cutoff) });
    now = cutoff - 1;
    assert.equal((await get()).remainingMs, 1);
    now++;
    await get(version, 503);
    assert.deepEqual(reads, { guard: 2, active: 1 });
    for (const offset of [1, 60_000]) {
      now = cutoff - offset;
      const slow = fixture(offset === 1 ? guard(45) : guard(1));
      slow.rows.active = () => { now = cutoff; return active(1); };
      await slow.get(forecast, 503);
      slow.rows.guard = guard(0);
      slow.rows.active = active(2);
      assert.equal((await slow.get()).artifact.candidate, slow.rows.active.payload_json);
      assert.deepEqual(slow.reads, { guard: 2, active: 2 });
    }
    now = cutoff - 1;
    const delayed = fixture(() => { now = cutoff; return guard(45); });
    await delayed.get(version, 503);
    assert.deepEqual(delayed.reads, { guard: 1, active: 0 });
  });

  await t.test("limiter rejection or failure cannot drive a guard refresh", async () => {
    const { get, env, reads } = fixture(guard(45));
    now = cutoff - 1;
    await get();
    now++;
    env.FORECAST_RATE_LIMITER.limit = async () => ({ success: false });
    await get(version, 429);
    env.FORECAST_RATE_LIMITER.limit = async () => { throw new Error("private-limiter-message"); };
    await get(forecast, 503);
    assert.deepEqual(reads, { guard: 1, active: 1 });
    assert(!JSON.stringify(warnings).includes("private-limiter-message"));
  });
});
