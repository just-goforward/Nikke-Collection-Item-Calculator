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

test('a different cause or failure time is a new failure even under 30 minutes', () => {
  const run = createReplay();
  assert.equal(run(fault()).notice, 'incident');
  assert.equal(run(fault('mismatch')).notice, 'incident');
  assert.equal(run({ ...fault('mismatch'), date: '2026-12-24T11:18:39Z' }).notice, 'incident');
});

test('staleness escalates once per observation, and stricter enforcement still escalates', () => {
  const run = createReplay();
  const stale = { ...fault(), verdicts: { guard: 'telemetry_stale' } };
  assert.equal(run(fault()).notice, 'incident');
  assert.equal(run(stale).notice, 'incident');
  assert.equal(run({ ...stale, date: '2026-12-24T11:33:39Z' }).notice, null);
  const reasonChanged = { ...stale, code: 'usage_guard_interval_http' };
  assert.equal(run(reasonChanged).notice, 'incident');
  assert.equal(run(reasonChanged).notice, null);
  assert.equal(run(stale).notice, 'incident');
  assert.equal(run({ ...stale, action: 'disable_forecast_production' }).notice, 'incident');
  assert.equal(run({ ...stale, action: 'hard_stop' }).notice, 'incident');
  assert.equal(run({ ...stale, action: 'hard_stop' }).notice, null);
  assert.equal(run().notice, 'recovery');
});

for (const key of ['forecast', 'site', 'interactions', 'joint', 'calendar']) {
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

test('broken service results, missing verdicts, and unpaired empty data cannot be healthy', () => {
  for (const verdicts of [
    { guard: 'guard_action' }, { guard: 'invalid_response' }, { calendar: 'calendar_unavailable' },
    { forecast: null }, { forecast: 'missing_no_store' }, { joint: 'conditional_unavailable' },
  ]) {
    const r = createReplay()({ verdicts, guardMalformed: true });
    assert.equal(r.notice, 'incident');
    assert.equal(r.failed, true);
  }
});

test('no upstream strings in receipts or notification fields, including malformed timestamps', () => {
  for (const fields of [
    { action: 'SENTINEL', code: 'usage_guard_interval_http_SENTINEL' },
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
