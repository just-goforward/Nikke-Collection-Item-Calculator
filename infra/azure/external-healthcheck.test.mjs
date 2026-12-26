import assert from 'node:assert/strict';
import test from 'node:test';
import { main, runHealthcheck } from './external-healthcheck.mjs';

const now = () => Date.UTC(2026, 8, 1);
const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
const signed = doc => ({ statement: JSON.stringify(doc), signature: 'test-signature' });
const forecast = { pointer: signed({ sequence: 1 }), remainingMs: 60_000 };
const calendar = { ...signed({ sequence: 1, status: 'unavailable', events: [] }), remainingMs: 1 };
const emptyJoint = { sequence: 1, status: 'partial', events: [], expiresAt: now() + 1 };
const joint = { ...signed(emptyJoint), remainingMs: 1 };
const guard = { ok: true, effectiveAction: 'normal', telemetryAgeMinutes: 29.999 };
const waiting = {
  ...guard, ok: false, sampledMeasurementDeferred: true, state: { action: 'normal' },
  latestRun: { status: 'failure', error_code: 'usage_guard_interval_sampled' },
  telemetryOnlyDegraded: false, telemetryWarning: false, degradationReason: 'none',
};

function endpoints(replace = {}) {
  return async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    const { pathname, hostname } = new URL(url);
    const name = pathname === '/health' ? (hostname.includes('usage-guard.') ? 'guard' : 'interactions') : pathname;
    if (Object.hasOwn(replace, name)) return replace[name]();
    switch (name) {
      case '/': case 'interactions': return new Response('OK');
      case '/api/forecast': return json(forecast);
      case '/api/calendar': return json(calendar);
      case '/api/joint-supply/v2': return json(joint);
      case 'guard': return json(guard);
      default: assert.fail('unknown endpoint');
    }
  };
}

test('reports verified-empty only with a healthy empty joint from the same publication', async () => {
  const results = await runHealthcheck({ fetchImpl: endpoints(), now });
  assert.deepEqual(results.map(r => r.name).sort(), ['calendar', 'forecast', 'guard', 'interactions', 'joint', 'site']);
  assert(results.every(r => r.ok));
  assert.equal(results.find(r => r.name === 'calendar').detail, 'verified_empty');
  for (const response of [
    () => json({ error: 'conditional_unavailable' }, 503),
    ...[{ expiresAt: now() }, { events: [{}] }, { sequence: 2 }, { status: 'unavailable' }].map(change =>
      () => json({ ...joint, ...signed({ ...emptyJoint, ...change }) })),
  ]) {
    const checks = await runHealthcheck({ fetchImpl: endpoints({ '/api/joint-supply/v2': response }), now });
    assert.deepEqual(checks.find(r => r.name === 'calendar'),
      { name: 'calendar', ok: false, status: 200, detail: 'calendar_unavailable' });
  }
});

for (const [name, path, cases] of [
  ['forecast', '/api/forecast', [
    [() => json({ ...forecast, pointer: {} }), 'invalid_envelope'],
    [() => json({ ...forecast, pointer: { statement: '{}', signature: ' ' } }), 'invalid_envelope'],
    [() => json({ ...forecast, remainingMs: 0 }), 'invalid_remaining_ms'],
    [() => json({ ...forecast, remainingMs: 60001 }), 'invalid_remaining_ms'],
    [() => Response.json(forecast), 'missing_no_store'],
    [() => new Response(JSON.stringify(forecast)), 'invalid_content_type'],
    [() => new Response('Not JSON', { headers: { 'content-type': 'application/json' } }), 'invalid_json'],
    [() => json({}, 429), 'http_429'],
  ]],
  ['calendar', '/api/calendar', [
    [() => json({ ...calendar, ...signed({ status: 'partial', events: [{}] }) }), 'partial', true],
    [() => json({ ...calendar, ...signed({ status: 'unavailable', events: [{}] }) }), 'invalid_events'],
    [() => json({ ...calendar, ...signed({ status: 'partial', events: [] }) }), 'invalid_events'],
    [() => json({ ...calendar, ...signed({ status: 'unknown', events: [] }) }), 'invalid_calendar_status'],
    [() => json({ ...calendar, ...signed({ status: 'partial', events: {} }) }), 'invalid_events'],
    [() => json({ ...calendar, statement: 'invalid' }), 'invalid_statement'],
    [() => json({}, 503), 'http_503'],
  ]],
  ['joint', '/api/joint-supply/v2', [
    [() => json({ ...joint, ...signed({ expiresAt: now() }) }), 'joint_expired'],
    [() => json({ ...joint, ...signed({}) }), 'invalid_expiry'],
    [() => json({ ...joint, signature: null }), 'invalid_envelope'],
    [() => json({ error: 'conditional_unavailable' }, 503), 'conditional_unavailable'],
    [() => json({ error: 'other' }, 503), 'http_503'],
  ]],
  ['guard', 'guard', [
    [() => json(waiting), 'sampled_pending', true],
    [() => json({ ...waiting, telemetryAgeMinutes: 30 }), 'telemetry_stale'],
    [() => json({ ...waiting, telemetryAgeMinutes: 45, effectiveAction: 'disable_forecast_production' }), 'telemetry_stale'],
    [() => json({ ...waiting, telemetryAgeMinutes: -1 }), 'telemetry_age_invalid'],
    [() => json(waiting, 503), 'http_503'],
    ...[
      { sampledMeasurementDeferred: undefined }, { sampledMeasurementDeferred: false },
      { sampledMeasurementDeferred: 'true' }, { latestRun: null }, { state: null },
      { latestRun: { ...waiting.latestRun, status: 'running' } },
      { latestRun: { ...waiting.latestRun, error_code: 'usage_guard_interval_http' } },
      { effectiveAction: 'hard_stop' }, { state: { action: 'warning' } }, { telemetryWarning: true },
      { telemetryOnlyDegraded: true }, { degradationReason: 'time_contract_invalid' }, { ok: null },
    ].map(change => [() => json({ ...waiting, ...change }), 'guard_unhealthy']),
    [() => json({ ...guard, telemetryAgeMinutes: 30 }), 'telemetry_stale'],
    [() => json({ ...guard, telemetryAgeMinutes: null }), 'telemetry_age_invalid'],
    [() => json({ ...guard, telemetryAgeMinutes: '15' }), 'telemetry_age_invalid'],
    [() => json({ ...guard, effectiveAction: 'hard_stop' }), 'guard_action'],
    [() => json({ ...guard, ok: false }), 'guard_unhealthy'],
  ]],
]) {
  test(`${name}: distinguishes semantic failures from HTTP failures`, async () => {
    for (const [response, detail, ok = false] of cases) {
      const { status } = response();
      const results = await runHealthcheck({ fetchImpl: endpoints({ [path]: response }), now });
      assert.deepEqual(results.find(r => r.name === name), { name, ok, status, detail });
    }
  });
}

const env = { DISCORD_ALERT_WEBHOOK_URL: new URL('/api/webhooks/1/fixture', 'https://discord.com').href };

test('one fixed-vocabulary failure summary; dry-run cannot deliver even with credentials', async () => {
  const messages = [];
  const log = [];
  const get = endpoints({ '/': () => { throw Error('private upstream text'); }, guard: () => json(guard, 503) });
  const options = { env, now, log: s => log.push(s), fetchImpl: async (url, init) => {
    if (init.method === 'GET') return get(url, init);
    assert.equal(url, env.DISCORD_ALERT_WEBHOOK_URL);
    messages.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  } };
  assert.equal(await main(['--dry-run'], options), 1);
  assert.equal(messages.length, 0);
  assert.equal(await main([], options), 1);
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].allowed_mentions, { parse: [] });
  assert.match(messages[0].content, /site: ERR request_failed/);
  assert.match(messages[0].content, /guard: 503 http_503/);
  assert(!JSON.stringify([messages, log]).includes('private upstream text'));
});

test('an explicit webhook-only drill reports delivery failure and makes no probes', async () => {
  let calls = 0;
  const options = { env, log: () => {}, fetchImpl: async (url, init) => {
    assert.equal(url, env.DISCORD_ALERT_WEBHOOK_URL);
    assert.equal(init.method, 'POST');
    assert.match(JSON.parse(init.body).content, /DRILL/);
    return new Response(null, { status: ++calls === 1 ? 429 : 204 });
  } };
  assert.equal(await main(['--drill-alert'], { ...options, env: {} }), 1);
  assert.equal(await main(['--dry-run', '--drill-alert'], options), 2);
  assert.equal(calls, 0);
  assert.equal(await main(['--drill-alert'], options), 1);
  assert.equal(await main(['--drill-alert'], options), 0);
  assert.equal(calls, 2);
});
