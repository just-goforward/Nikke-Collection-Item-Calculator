import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createReplay, fault, flow } from './test-support/replay.mjs';

test('healthy startup creates one empty receipt, including both accepted calendar pairs', () => {
  const run = createReplay();
  const first = run();
  assert.deepEqual(first.writes, ['create_receipt']);
  assert.deepEqual(first.blob, { v: 1, sent: [], pending: [], until: 0 });
  assert.equal(first.failed, false);
  assert.equal(first.notice, null);
  const next = run({ verdicts: { calendar: 'verified_empty', joint: 'partial_empty' } });
  assert.equal(next.failed, false);
  assert.deepEqual(next.writes, []);
  assert.equal(next.notice, null);
});

test('one incident for two observations of one failed run and exactly one acknowledged recovery', () => {
  const run = createReplay();
  const bad = fault();
  const initial = run(bad);
  assert.equal(initial.notice, 'incident');
  assert.equal(initial.failed, true);
  assert.deepEqual(initial.writes, ['create_receipt', 'save_delivery']);
  assert.deepEqual(initial.blob.sent, initial.faults);
  const repeated = run(bad);
  assert.equal(repeated.notice, null);
  assert.equal(repeated.failed, true);
  assert.deepEqual(repeated.writes, []);
  const recovered = run();
  assert.equal(recovered.failed, false);
  assert.equal(recovered.notice, 'recovery');
  assert.deepEqual(recovered.blob.sent, []);
  assert.equal(run().notice, null);
  assert.equal(run(bad).notice, 'incident');
});

test('a verified sampling delay has one stale incident and one recovery and never masks another endpoint', () => {
  const pending = { ...fault(), verdicts: { guard: 'sampled_pending' } };
  const stale = { ...fault(), verdicts: { guard: 'telemetry_stale' } };
  const run = createReplay();
  assert.equal(run(pending).failed, false);
  assert.equal(run(pending).notice, null);
  assert.equal(run(stale).notice, 'incident');
  assert.equal(run(stale).notice, null);
  assert.equal(run({ ...stale, action: 'disable_forecast_production' }).notice, 'incident');
  assert.equal(run().notice, 'recovery');
  assert.equal(run().notice, null);
  const other = createReplay();
  assert.equal(other(pending).notice, null);
  assert.equal(other({ ...pending, verdicts: { ...pending.verdicts, forecast: 'http_failure' } }).notice, 'incident');
  assert.equal(other({ verdicts: { calendar: 'sampled_pending' } }).notice, 'incident');
  assert.equal(other(fault('http')).notice, 'incident');
});

test('one incident across rolling failure times, with a new alert for a changed cause', () => {
  const run = createReplay();
  const workers = run(fault('workers'));
  assert.equal(workers.notice, 'incident');
  assert.match(workers.message, /사용량 점검 이상 · 외부 서비스 응답 정상/);
  assert.match(workers.message, /Workers 과거 사용량 집계 누락 또는 불일치/);
  assert.doesNotMatch(workers.message, /한도 기준|D1 사용량/);
  const repeat = run({ ...fault('workers'), date: '2026-12-24T11:18:39Z', age: 29 });
  assert.equal(repeat.notice, null);
  assert.equal(repeat.failed, true);
  assert.deepEqual(repeat.writes, []);
  assert.equal(run(fault('mismatch')).notice, 'incident');
  assert.equal(run({ ...fault('mismatch'), date: '2026-12-24T11:18:39Z' }).notice, null);
});

test('eleven hours of one fault, HTTP 503s and one recovery after stats also passes', () => {
  const run = createReplay();
  const outage = {
    ...fault('workers'), age: 120, action: 'hard_stop', degradation: 'telemetry_stale_hard_stop',
    verdicts: { guard: 'telemetry_stale', forecast: 'http_failure', stats: 'http_failure' },
  };
  const first = run(outage);
  assert.equal(first.notice, 'incident');
  assert.match(first.message, /120분 이상.*측정 지연으로 긴급 중단/);
  assert.match(first.message, /경고 · 외부 서비스 점검 실패/);
  assert.match(first.message, /수급 예보 조회 실패 · 공개 통계 조회 실패/);
  assert.match(first.message, /Workers 과거 사용량/);
  assert.doesNotMatch(first.message, /사용량 한도 기준|D1 사용량/);
  assert.ok(first.faults.includes('forecast/503/http_failure'));
  assert.ok(first.faults.includes('stats/503/http_failure'));
  for (let i = 1; i <= 66; i++) {
    const date = new Date(Date.parse(outage.date) + i * 600_000).toISOString();
    const repeat = run({ ...outage, age: 120 + i * 10, date });
    assert.equal(repeat.notice, null);
    assert.equal(repeat.failed, true);
    assert.deepEqual(repeat.writes, []);
  }
  const partial = run({ verdicts: { stats: 'http_failure' } });
  assert.equal(partial.failed, true);
  assert.equal(partial.notice, null);
  assert.deepEqual(partial.blob.sent, ['stats/503/http_failure']);
  const recovered = run();
  assert.equal(recovered.notice, 'recovery');
  assert.match(recovered.message, /복구 · 외부 조회 정상/);
  assert.match(recovered.message, /수급 예보 조회 정상 · 공개 통계 조회 정상/);
  assert.match(recovered.message, /통계 기록은 점검 대상에서 제외/);
  assert.equal(run().notice, null);
});

test('a quota restriction is a fresh incident even with the same action and HTTP results', () => {
  const run = createReplay();
  const stale = { verdicts: { guard: 'telemetry_stale' }, age: 120, action: 'hard_stop' };
  const first = run({ ...stale, degradation: 'telemetry_stale_hard_stop' });
  assert.match(first.message, /측정 지연으로 긴급 중단/);
  const quota = run({ ...stale, degradation: 'quota_threshold' });
  assert.equal(quota.notice, 'incident');
  assert.match(quota.message, /사용량 한도 기준에 따른 보호/);
  assert.doesNotMatch(quota.message, /측정 지연으로 긴급 중단|D1 사용량|Workers 과거/);
  assert.equal(run({ ...stale, degradation: 'quota_threshold' }).notice, null);
});

test('a native Discord receipt cannot acknowledge the independent Azure destination', () => {
  const run = createReplay();
  const incident = {
    ...fault('workers'),
    observed: '2026-12-24T10:48:39.408Z',
    telemetryIncident: {
      stage: 'delayed', observedAt: '2026-12-24T10:48:39.408Z',
      code: 'usage_guard_interval_workers', deliveredAt: '2026-12-24T11:04:00.000Z',
    },
  };
  const first = run(incident);
  assert.equal(first.notice, 'incident');
  assert.equal(first.failed, true);
  assert.equal(run(incident).notice, null);
  const external = run({ ...incident, verdicts: { ...incident.verdicts, stats: 'http_failure' } });
  assert.equal(external.notice, 'incident');
  assert.match(external.message, /공개 통계 조회 실패/);
  assert.equal(run().notice, 'recovery');
  assert.equal(run().notice, null);
});

test('sampling can defer only the guard, and the receipt can represent seven concurrent failures', () => {
  const run = createReplay();
  const pending = { ...fault(), verdicts: { guard: 'sampled_pending', stats: 'http_failure' } };
  const failedStats = run(pending);
  assert.equal(failedStats.notice, 'incident');
  assert.match(failedStats.message, /D1 사용량이 표본 추정치/);
  assert.match(failedStats.message, /수급 예보 조회 정상 · 공개 통계 조회 실패/);
  assert.deepEqual(failedStats.faults, ['stats/503/http_failure']);
  const recovered = run({ ...pending, verdicts: { guard: 'sampled_pending' } });
  assert.equal(recovered.notice, 'recovery');
  assert.match(recovered.message, /표본 추정치여서 측정 승인 보류/);
  assert.doesNotMatch(recovered.message, /측정 복구|기록 복구/);
  const probes = ['calendar', 'forecast', 'guard', 'interactions', 'joint', 'site', 'stats'];
  const allDown = { verdicts: Object.fromEntries(probes.map(k => [k, 'http_failure'])) };
  const all = run(allDown);
  assert.equal(all.faults.length, 7);
  assert.equal(all.recorded, true);
  for (const key of ['pending', 'sent']) {
    const schema = flow.check_receipt.inputs.schema.properties[key];
    assert.equal(schema.maxItems, all.faults.length);
    assert.ok(all.faults.every(x => x.length <= schema.items.maxLength));
  }
  assert.equal(run(allDown).notice, null);
});

test('staleness escalates once, and stricter enforcement still escalates', () => {
  const run = createReplay();
  const stale = { ...fault(), age: 30, degradation: 'telemetry_stale_warning', verdicts: { guard: 'telemetry_stale' } };
  assert.equal(run(fault()).notice, 'incident');
  assert.equal(run(stale).notice, 'incident');
  assert.equal(run({ ...stale, date: '2026-12-24T11:33:39Z' }).notice, null);
  const reasonChanged = { ...stale, code: 'usage_guard_interval_http' };
  assert.equal(run(reasonChanged).notice, 'incident');
  assert.equal(run(reasonChanged).notice, null);
  assert.equal(run(stale).notice, 'incident');
  const cutoff = run({ ...stale, age: 45, action: 'disable_forecast_production' });
  assert.equal(cutoff.notice, 'incident');
  assert.match(cutoff.message, /45분 이상.*수급 예보 발행 중단/);
  assert.match(cutoff.message, /수급 예보 조회 정상 · 공개 통계 조회 정상/);
  const stopped = { ...stale, age: 120, action: 'hard_stop', degradation: 'telemetry_stale_hard_stop' };
  assert.equal(run(stopped).notice, 'incident');
  assert.equal(run(stopped).notice, null);
  assert.equal(run().notice, 'recovery');
});

for (const key of ['forecast', 'site', 'interactions', 'joint', 'calendar', 'stats']) {
  test(`${key} failure breaks through, its resolution alone does not re-page the guard`, () => {
    const run = createReplay();
    const bad = fault();
    const both = { ...bad, verdicts: { ...bad.verdicts, [key]: 'http_failure' } };
    assert.equal(run(bad).notice, 'incident');
    assert.equal(run(both).notice, 'incident');
    assert.equal(run(both).notice, null);
    assert.equal(run({ ...both, http: { [key]: 502 } }).notice, 'incident');
    const partial = run(bad);
    assert.equal(partial.notice, null);
    assert.equal(partial.failed, true);
    assert.deepEqual(partial.blob.sent, partial.faults);
    assert.equal(run(both).notice, 'incident');
    assert.equal(run().notice, 'recovery');
  });
}

test('a non-200 response overrides even a contradictory successful verdict', () => {
  for (const name of ['calendar', 'forecast', 'guard', 'interactions', 'joint', 'site', 'stats']) {
    const result = createReplay()({ http: { [name]: 503 }, verdicts: { guard: 'sampled_pending' } });
    assert.equal(result.notice, 'incident');
    assert.equal(result.failed, true);
    assert.equal(result.faults.length, 1);
    assert.ok(result.faults[0].startsWith(`${name}/503/`));
    if (name === 'stats') assert.match(result.message, /공개 통계 조회 실패/);
    if (name === 'forecast') assert.match(result.message, /수급 예보 조회 실패/);
  }
});

test('broken service results, missing verdicts, and unpaired empty data cannot be healthy', () => {
  for (const verdicts of [
    { guard: 'guard_action' }, { guard: 'invalid_response' }, { calendar: 'calendar_unavailable' },
    { forecast: null }, { forecast: 'missing_no_store' }, { joint: 'conditional_unavailable' },
    { stats: null }, { stats: 'invalid_response' }, { stats: 'invalid_content_type' }, { stats: 'partial' },
    { forecast: 'sampled_pending' }, { guard: 'verified_empty' },
  ]) {
    const r = createReplay()({ verdicts, guardMalformed: true });
    assert.equal(r.notice, 'incident');
    assert.equal(r.failed, true);
  }
});

test('no upstream strings in receipts or notification fields, including malformed timestamps', () => {
  for (const fields of [
    { action: 'SENTINEL', code: 'usage_guard_interval_http_SENTINEL', degradation: 'SENTINEL' },
    { date: 'SENTINEL', code: '@everyone' },
    { observed: 'SENTINEL', action: 'SENTINEL' },
    { guardMalformed: true, code: 'SENTINEL' },
  ]) {
    const r = createReplay()({ ...fault(), ...fields });
    assert.equal(r.notice, 'incident');
    assert.doesNotMatch(JSON.stringify(r), /SENTINEL|@everyone/);
  }
});

test('delivery rejection or unexpected HTTP status is retried without false recovery', () => {
  for (const delivery of [429, 500, 302, 202, 0]) {
    const run = createReplay();
    const missed = run({ ...fault(), delivery });
    assert.deepEqual(missed.blob.sent, []);
    assert.equal(missed.recorded, false);
    assert.equal(run({ ...fault(), delay: 30 }).notice, null);
    assert.equal(run({ ...fault(), delay: 90 }).notice, 'incident');
    assert.equal(run({ delivery }).failed, true);
    assert.equal(run().notice, 'recovery');
    assert.equal(run().notice, null);
    const absent = createReplay();
    absent({ ...fault(), delivery });
    assert.equal(absent().notice, null);
  }
});

test('overlapping claim cannot hide a new service outage or stale event', () => {
  const run = createReplay();
  run({ ...fault(), delivery: 500 });
  assert.equal(run({ ...fault(), delay: 10 }).decision, 'busy');
  const stale = { verdicts: { guard: 'telemetry_stale' }, delay: 1 };
  assert.equal(run(stale).notice, 'incident');
  assert.equal(run({ verdicts: { guard: 'telemetry_stale', forecast: 'http_failure' }, delay: 1 }).notice, 'incident');
});

test('failure to read or claim storage never hides a real outage or invents a recovery', () => {
  for (const issue of [{ read: 403 }, { read: 500 }, { corrupt: true }, { reserve: 503 }]) {
    const run = createReplay();
    run();
    const incident = run({ ...fault(), ...issue });
    assert.equal(incident.notice, 'incident');
    assert.equal(incident.recorded, false);
    assert.equal(incident.failed, true);
    assert.equal(run().notice, null);
    run(fault());
    const incomplete = run(issue);
    assert.equal(incomplete.notice, null);
    assert.equal(incomplete.failed, true);
    assert.equal(run().notice, 'recovery');
  }
});

test('conditional writes handle concurrent creators and failed final updates', () => {
  for (const reserve of [409, 412]) {
    assert.equal(createReplay()({ ...fault(), reserve }).notice, null);
  }
  const run = createReplay();
  const conflict = run({ ...fault(), save: 412 });
  assert.equal(conflict.recorded, false);
  assert.deepEqual(conflict.blob.sent, []);
  assert.equal(run(fault()).notice, 'incident');
  assert.equal(run().notice, 'recovery');
});

test('every storage action is bounded, authenticated, conditional on write, and on one endpoint', () => {
  const calls = [];
  const visit = actions => {
    for (const [name, step] of Object.entries(actions ?? {})) {
      if (step.type === 'Http') {
        calls.push(name);
        const { uri, method, authentication, retryPolicy, headers } = step.inputs;
        assert.equal(uri, "@parameters('stateUri')");
        assert.deepEqual(authentication, { type: 'ManagedServiceIdentity', audience: 'https://storage.azure.com/' });
        assert.equal(step.limit.timeout, 'PT10S');
        assert.equal(retryPolicy.type, 'none');
        if (method === 'PUT') assert.ok(headers['If-Match'] || headers['If-None-Match'] === '*');
      }
      visit(step.actions);
      visit(step.else?.actions);
    }
  };
  visit(flow);
  assert.deepEqual(calls.sort(), ['create_receipt', 'read_receipt', 'save_delivery', 'update_receipt']);
});

test('guard reasons match only registered codes, including all interval outcomes', async () => {
  const { isAppErrorCode } = await import('../../shared/errorCodes.ts');
  const codes = JSON.parse(readFileSync(new URL('healthcheck-reasons.json', import.meta.url)));
  assert.equal(codes.length, new Set(codes).size);
  for (const code of codes) assert.ok(code === 'D1_ERROR' || isAppErrorCode(code), code);
  for (const name of ['sampled', 'workers', 'mismatch', 'http', 'graphql', 'timeout', 'transport']) {
    const r = createReplay()(fault(name));
    assert.equal(r.guard.reason, `usage_guard_interval_${name}`);
  }
});

test('a healthy base forecast during collection recovery must not imply a working comparison', () => {
  const run = createReplay();
  const waiting = { verdicts: { calendar: 'calendar_unavailable', joint: 'conditional_unavailable' } };
  const blocked = run(waiting);
  assert.equal(blocked.notice, 'incident');
  assert.match(blocked.message, /비교표용 통합 예보 조회 실패 · 기본 수급 예보 조회 정상 · 공개 통계 조회 정상/);
  assert.equal(run(waiting).notice, null);
  const recovered = run({ verdicts: { calendar: 'verified_empty', joint: 'partial_empty' } });
  assert.equal(recovered.notice, 'recovery');
  assert.match(recovered.message, /비교표용 통합 예보 조회 정상 · 기본 수급 예보 조회 정상 · 공개 통계 조회 정상/);
  assert.equal(run().notice, null);
  for (const verdict of [null, 'joint_expired', 'invalid_response', 'http_failure']) {
    const failure = createReplay()({ verdicts: { joint: verdict } });
    assert.match(failure.message, /비교표용 통합 예보 조회 실패/);
  }
});
