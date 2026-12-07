import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

test("forecast watchdog accepts a valid v10 report and records its incomplete status", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "forecast-canary-v10-"));
  t.after(() => rm(dir, { recursive: true }));
  const report = inProgressReport();
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(report));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const output = join(dir, "github-output.txt");
  const script = fileURLToPath(new URL("./check-forecast-canary.ts", import.meta.url));
  const { stdout } = await run(process.execPath, [...process.execArgv, script], {
    env: {
      ...process.env,
      FORECAST_COLLECTOR_URL: `http://127.0.0.1:${server.address().port}`,
      FORECAST_COLLECTOR_ADMIN_TOKEN: "fixture-token",
      FORECAST_CANARY_ID: report.canaryId,
      FORECAST_CANARY_REPORT_OUTPUT: "",
      FORECAST_CANARY_QUOTA_EVIDENCE: "",
      FORECAST_CANARY_RUNTIME_EVIDENCE: "",
      FORECAST_CANARY_RUNTIME_BASELINE: "",
      GITHUB_OUTPUT: output,
    },
  });
  assert.deepEqual(JSON.parse(stdout), report);
  const outputs = (await readFile(output, "utf8")).trimEnd().split("\n");
  for (const line of ["canary_status=incomplete", "canary_promotable=false", "canary_early_failed=false"])
    assert.ok(outputs.includes(line));
});

function inProgressReport() {
  const deploymentSha = "b".repeat(40);
  const canaryId = `fc-${"a".repeat(32)}`;
  const startedAt = "2026-09-02T09:32:10.000Z";
  const endsAt = "2026-09-02T17:32:10.000Z";
  const invocations = {
    expectedSlots: 3, observedSlots: 3, missingSlots: 0, deliveryRate: 1,
    completed: 3, abandoned: 0, completionRate: 1, duplicateInvocations: 0,
    unexpectedInvocations: 0, lateInvocations: 0, latestStatus: "completed",
  };
  const distribution = { samples: 0, averageMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  const cpu = {
    configuredLimitMs: 50, expectedSlots: 0, d1ObservedSlots: 0, telemetryObservedSlots: 0,
    missingTelemetrySlots: 0, coverage: 0, exceededCpu: 0, unsuccessfulOutcomes: 0,
    duplicateSlots: 0, unmatchedTelemetrySlots: 0, markerOnlyIdentities: 0, versionIdOnlyIdentities: 0,
    full: distribution, firstHalf: distribution, secondHalf: distribution, p99LimitRatio: 0,
  };
  const incomplete = { status: "incomplete", failureCodes: [] };
  return {
    version: 10, policyId: "forecast-canary-v10-live-contract-v1",
    canaryId, deploymentSha, pollMode: "both",
    identity: {
      canaryId, deploymentSha, startedAt, endedAt: endsAt,
      collectorScriptVersion: `${deploymentSha}-both-v10`,
      dispatcherScriptVersion: `${deploymentSha}-v10`,
      collectorScriptVersionId: "11111111-1111-4111-8111-111111111111",
      dispatcherScriptVersionId: "22222222-2222-4222-8222-222222222222",
    },
    acceptance: {
      windowMode: "fixed_8_hours", windowHours: 8, minimumDeliveryRate: 0.99,
      minimumCompletionRate: 0.99, maximumMissingSlots: 1,
    },
    window: { startedAt, endsAt, eligible: false, earlyFailure: false },
    collector: invocations,
    dispatcher: {
      ...invocations, duplicateDispatches: 0, duplicateRuns: 0, invalidStates: 0,
      smokeCount: 1, invalidSmoke: 0, passed: false,
    },
    router: { routerTestCount: 0, duplicateInteractions: 0, maxInitialResponseMs: 0, passed: false },
    quotaEvidence: {
      valid: false, errorCode: "cloudflare_paid_final_evidence_required", evidence: null,
      evidenceHash: "c".repeat(64), initialEvidenceHash: "d".repeat(64),
      freshnessMinutes: null, policy: null, accountRuntime: null,
    },
    invariants: { totalInvalid: 0 },
    evidence: { status: "incomplete", errors: ["cloudflare_paid_final_evidence_required"] },
    functional: incomplete,
    integrity: { status: "passed", failureCodes: [] },
    quota: incomplete,
    runtimeSafety: incomplete,
    performance: {
      status: "baseline_bootstrap", warnings: [], regressionCodes: [], sampleHash: "e".repeat(64),
      collector: { ...cpu, scriptName: "collection-kit-forecast-collector-staging" },
      dispatcher: { ...cpu, scriptName: "collection-kit-forecast-dispatcher-staging" },
    },
    certification: { status: "incomplete", hardFailures: [], warnings: [] },
  };
}
