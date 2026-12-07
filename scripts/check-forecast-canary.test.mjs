import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const deploymentSha = 'a'.repeat(40);
const canaryId = `fc-${'b'.repeat(32)}`;
const startedAt = '2026-11-30T06:00:00.000Z';
const endsAt = '2026-11-30T14:00:00.000Z';
const invocation = {
  expectedSlots: 16, observedSlots: 16, missingSlots: 0, deliveryRate: 1,
  completed: 16, abandoned: 0, completionRate: 1, duplicateInvocations: 0,
  unexpectedInvocations: 0, lateInvocations: 0, latestStatus: 'completed',
};
const distribution = { samples: 16, averageMs: 2, p50Ms: 2, p95Ms: 3, p99Ms: 3, maxMs: 4 };
const cpu = {
  scriptName: 'forecast-staging', configuredLimitMs: 50, expectedSlots: 16, d1ObservedSlots: 16,
  telemetryObservedSlots: 16, missingTelemetrySlots: 0, coverage: 1, exceededCpu: 0,
  unsuccessfulOutcomes: 0, duplicateSlots: 0, unmatchedTelemetrySlots: 0, markerOnlyIdentities: 0,
  versionIdOnlyIdentities: 0, full: distribution, firstHalf: distribution, secondHalf: distribution,
  p99LimitRatio: 0.06,
};
const passed = { status: 'passed', failureCodes: [] };
const incomplete = { status: 'incomplete', failureCodes: [] };
const report = {
  version: 10, policyId: 'forecast-canary-v10-live-contract-v1', canaryId, deploymentSha, pollMode: 'both',
  identity: {
    canaryId, deploymentSha, startedAt, endedAt: endsAt,
    collectorScriptVersion: `${deploymentSha}-both-v10`, dispatcherScriptVersion: `${deploymentSha}-v10`,
    collectorScriptVersionId: 'b5f13659-b230-4b91-85dc-a16394f3d5c1',
    dispatcherScriptVersionId: '2fe01cd2-008b-4b3c-bf38-5f9190ef7a28',
  },
  acceptance: {
    windowMode: 'fixed_8_hours', windowHours: 8, minimumDeliveryRate: 0.99,
    minimumCompletionRate: 0.99, maximumMissingSlots: 1,
  },
  window: { startedAt, endsAt, eligible: false, earlyFailure: false },
  collector: invocation,
  dispatcher: { ...invocation, duplicateDispatches: 0, duplicateRuns: 0, invalidStates: 0, smokeCount: 1, invalidSmoke: 0, passed: true },
  router: { routerTestCount: 1, duplicateInteractions: 0, maxInitialResponseMs: 40, passed: true },
  quotaEvidence: {
    valid: false, errorCode: 'missing_evidence', evidence: null, evidenceHash: '', initialEvidenceHash: '',
    freshnessMinutes: null, policy: null, accountRuntime: null,
  },
  invariants: { totalInvalid: 0 },
  evidence: { status: 'incomplete', errors: [] },
  functional: passed, integrity: passed, quota: incomplete, runtimeSafety: incomplete,
  performance: { status: 'pass', warnings: [], regressionCodes: [], sampleHash: 'c'.repeat(64), collector: cpu, dispatcher: cpu },
  certification: { status: 'incomplete', hardFailures: [], warnings: [] },
};

const MOCK_FETCH_LOADER =
  'data:text/javascript,' +
  encodeURIComponent(
    'globalThis.fetch = () => Promise.resolve(Response.json(JSON.parse(process.env.MOCK_CANARY_REPORT)));',
  );

function readReport(body) {
  const script = fileURLToPath(new URL('./check-forecast-canary.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', MOCK_FETCH_LOADER, script], {
    env: {
      FORECAST_COLLECTOR_URL: 'https://collector.invalid',
      FORECAST_COLLECTOR_ADMIN_TOKEN: 'fixture-token',
      MOCK_CANARY_REPORT: JSON.stringify(body),
    },
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('budget watch accepts the deployed v10 canary report and rejects the v2 policy', () => {
  const v10 = readReport(report);
  assert.equal(v10.status, 0, v10.stderr);
  assert.deepEqual(JSON.parse(v10.stdout), report);
  const v2 = readReport({ ...report, policyId: 'forecast-canary-v2-monitor-contract-v1' });
  assert.equal(v2.status, 1);
  assert.match(v2.stderr, /Canary report schema is invalid/);
});
