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
const stats = { summary: { events: 0, attempts: 0, greatSuccesses: 0 } };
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
      case '/api/stats': return json(stats);
      case 'guard': return json(guard);
      default: assert.fail('unknown endpoint');
    }
  };
}

test('reports verified-empty only with a healthy empty joint from the same publication', async () => {
  const results = await runHealthcheck({ fetchImpl: endpoints(), now });
  assert.deepEqual(results.map(r => r.name).sort(), ['calendar', 'forecast', 'guard', 'interactions', 'joint', 'site', 'stats']);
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
  ['stats', '/api/stats', [
    [() => json(stats), 'ok', true],
    [() => json({ error: 'telemetry_budget_disabled' }, 503), 'http_503'],
    [() => json({ error: 'rate_limited' }, 429), 'http_429'],
    [() => json({ error: 'statistics_unavailable' }), 'invalid_response'],
    [() => json({ summary: {} }), 'invalid_response'],
    [() => new Response('OK'), 'invalid_content_type'],
    ...[{ events: -1 }, { attempts: 1.5 }, { greatSuccesses: '0' }, { events: 2 ** 53 }]
      .map(change => [() => json({ summary: { ...stats.summary, ...change } }), 'invalid_response']),
  ]],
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

test('one cache-friendly public stats read, without refresh, auth, query or retry even on 503', async () => {
  const calls = [];
  const get = endpoints({ '/api/stats': () => json({}, 503), guard: () => json(waiting) });
  const results = await runHealthcheck({ now, fetchImpl: (url, init) => {
    if (url.includes('/api/stats')) calls.push({ url, init });
    return get(url, init);
  } });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://nikkecollection.com/api/stats');
  assert.equal(init.method, 'GET');
  assert.equal(init.cache, 'default');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.body, undefined);
  assert.deepEqual([...new Headers(init.headers)], []);
  assert.deepEqual(results.filter(r => !r.ok).map(r => r.name), ['stats']);
});

test('bot separates guard causes from independently observed outages without copying upstream text', async () => {
  for (const [body, match, forbidden] of [
    [{ ...waiting, latestRun: { ...waiting.latestRun, error_code: 'usage_guard_interval_workers' } }, /Workers 과거 사용량/, /D1 사용량|한도 기준/],
    [{ ...waiting, telemetryAgeMinutes: 30, degradationReason: 'telemetry_stale_warning' }, /D1 사용량이 표본 추정치/, /Workers 과거|한도 기준/],
    [{ ...guard, effectiveAction: 'hard_stop', degradationReason: 'quota_threshold' }, /사용량 한도 기준/, /측정 지연|Workers 과거/],
    [{ ...guard, ok: false, latestRun: { error_code: '@everyone' }, effectiveAction: 'SENTINEL', degradationReason: 'SENTINEL' },
      /unclassified/, /SENTINEL|@everyone/],
  ]) {
    const bot = { DISCORD_BOT_TOKEN: 'fixture', DISCORD_ALERT_CHANNEL_ID: '100000000000000001' };
    const messages = [];
    const log = [];
    const get = endpoints({ guard: () => json(body), '/api/stats': () => json({ error: 'SENTINEL' }, 503) });
    assert.equal(await main([], { now, env: bot, log: s => log.push(s), fetchImpl: async (url, init) => {
      if (init.method === 'GET') return get(url, init);
      assert.equal(init.headers.authorization, 'Bot fixture');
      messages.push(JSON.parse(init.body));
      return new Response(null, { status: 200 });
    } }), 1);
    assert.equal(messages.length, 1);
    const [{ content, allowed_mentions }] = messages;
    assert.deepEqual(allowed_mentions, { parse: [] });
    assert.match(content, /외부 서비스 점검 실패/);
    assert.match(content, /수급 예보 조회 정상 · 공개 통계 조회 실패/);
    assert.match(content, /공개 통계 · stats: 503 http_503/);
    assert.match(content, /수급 예보 · forecast: 200 ok/);
    assert.match(content, match);
    assert.doesNotMatch(JSON.stringify([messages, log]), forbidden);
    assert.doesNotMatch(JSON.stringify([messages, log]), /SENTINEL|@everyone|fixture/);
  }
});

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

test('partial recovery keeps the comparison forecast failure visible in the bot summary', async () => {
  const get = endpoints({ '/api/joint-supply/v2': () => json({ error: 'conditional_unavailable' }, 503) });
  const notices = [];
  const env = { DISCORD_BOT_TOKEN: 'fixture', DISCORD_ALERT_CHANNEL_ID: '100000000000000001' };
  const exit = await main([], { now, env, log() {}, fetchImpl: async (url, init) => {
    if (init.method === 'GET') return get(url, init);
    notices.push(JSON.parse(init.body).content);
    return new Response(null, { status: 200 });
  } });
  assert.equal(exit, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /비교표용 통합 예보 조회 실패 · 기본 수급 예보 조회 정상 · 공개 통계 조회 정상/);
  assert.doesNotMatch(notices[0], /측정 지연|예산 초과/);
});
