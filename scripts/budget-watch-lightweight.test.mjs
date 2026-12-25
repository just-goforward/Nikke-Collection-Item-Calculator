import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Workflow expressions and step ordering are the interface evaluated by the Actions runner.
const workflow = readFileSync(new URL("../.github/workflows/forecast-d1-budget-watch.yml", import.meta.url), "utf8");
const steps = workflow.split(/^      - name: /m).slice(1);
function step(containing) {
  const matches = steps.filter(block => block.includes(containing));
  assert.equal(matches.length, 1, `expected one step containing ${containing}`);
  return matches[0];
}

// Exercise the two actual Bash steps with a local response and no runner credentials.
function watch(health, overrides = {}, httpStatus = "200") {
  const dir = mkdtempSync(join(tmpdir(), "budget-watch-"));
  const output = join(dir, "output"), summary = join(dir, "summary");
  function run(name, env, prefix = "") {
    writeFileSync(output, "");
    const script = step(name).split("        run: |\n")[1].replace(/^          /gm, "");
    const result = spawnSync("bash", ["-c", prefix + script], { encoding: "utf8", env: {
      PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env,
    } });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || (name === "/health" && result.status === 1), result.stderr);
    const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
    return { status: result.status, ...Object.fromEntries(lines.map(line => line.split("="))) };
  }
  try {
    writeFileSync(summary, "");
    const guard = run("/health", {
      CLOUDFLARE_USAGE_GUARD_URL: "https://guard.invalid", HTTP_STATUS: httpStatus,
      BODY: typeof health === "string" ? health : JSON.stringify(health),
    }, 'curl() { while [[ "$1" != "--output" ]]; do shift; done; printf "%s" "$BODY" > "$2"; printf "%s" "$HTTP_STATUS"; }\n');
    const action = run("Classify watchdog action", {
      GUARD_OUTCOME: guard.status === 0 ? "success" : "failure", GUARD_ACTION: guard.action ?? "",
      GUARD_SAMPLED_DEFERRED: guard.sampled_measurement_deferred ?? "",
      BUDGET_OUTCOME: "success", BUDGET_ACTION: "normal", CANARY_OUTCOME: "success", CANARY_ACTIVE: "false",
      REPORT_OUTCOME: "skipped", CANARY_EARLY_FAILED: "", CANARY_STATUS: "", STATS_PROBE_OUTCOME: "skipped",
      ...overrides,
    });
    return { guard, action, summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sampled(age = 35) {
  const checked = Date.now() - 1000;
  const ago = minutes => new Date(checked - minutes * 60_000).toISOString();
  return {
    ok: false, sampledMeasurementDeferred: true, effectiveAction: "normal", consecutiveFailures: 1,
    telemetryAgeMinutes: age, telemetryOnlyDegraded: false, telemetryWarning: age >= 30,
    degradationReason: age >= 30 ? "telemetry_stale_warning" : "none",
    state: { action: "normal", observedAt: ago(age), periodStart: ago(120), periodEnd: ago(-120) },
    latestRun: { status: "failure", error_code: "usage_guard_interval_sampled", effective_action: null,
      started_at: ago(Math.min(age, 5)), finished_at: ago(Math.min(age, 4.9)) },
  };
}

test("a verified sampled delay is recorded without a duplicate alert or a successful guard probe", () => {
  assert.match(step("pnpm exec wrangler"), /steps\.guard\.outcome == 'success' && steps\.guard\.outputs\.action != 'hard_stop'/);
  assert.match(step("Classify watchdog action"), /GUARD_SAMPLED_DEFERRED: \$\{\{ steps\.guard\.outputs\.sampled_measurement_deferred \}\}/);
  for (const age of [0, 20, 30, 44.9]) {
    const { guard, action, summary } = watch(sampled(age));
    assert.deepEqual(guard, { status: 1, action: "normal", sampled_measurement_deferred: "true" });
    assert.deepEqual(action, { status: 0, stop_staging: "false", emergency_action: "", alert: "false", fail: "false", reasons: "none" });
    assert.match(summary, /measurement deferred.*usage_guard_interval_sampled/);
  }
});

test("missing, contradictory, stale and unrelated guard failures remain unavailable", () => {
  const health = sampled();
  const { state, latestRun } = health;
  for (const patch of [
    { sampledMeasurementDeferred: undefined }, { sampledMeasurementDeferred: "true" }, { sampledMeasurementDeferred: false },
    { ok: true }, { state: null }, { state: { ...state, action: "warning" } }, { effectiveAction: "warning" },
    { latestRun: null }, { latestRun: { ...latestRun, status: "running" } },
    { latestRun: { ...latestRun, error_code: "usage_guard_unknown_error" } }, { latestRun: { ...latestRun, effective_action: "hard_stop" } },
    { latestRun: { ...latestRun, finished_at: null } }, { latestRun: { ...latestRun, finished_at: state.observedAt } },
    { state: { ...state, periodEnd: latestRun.finished_at } }, { state: { ...state, observedAt: "invalid" } },
    { ...sampled(45), telemetryAgeMinutes: 44.99 },
    ...[null, -1, "35", 45, 120].map(telemetryAgeMinutes => ({ telemetryAgeMinutes })),
    { telemetryOnlyDegraded: true }, { telemetryWarning: false }, { degradationReason: "quota_threshold" }, { consecutiveFailures: 0 },
  ]) {
    const { guard, action } = watch({ ...health, ...patch });
    assert.equal(guard.sampled_measurement_deferred, undefined, JSON.stringify(patch));
    assert.equal(action.reasons, "usage_guard_unavailable");
    assert.equal(action.fail, "true");
    assert.equal(action.alert, "true");
  }
  for (const result of [watch(health, {}, "503"), watch("{"), watch({ ...health, effectiveAction: "normal\nsampled_measurement_deferred=true" })]) {
    assert.deepEqual(result.guard, { status: 1 });
    assert.equal(result.action.reasons, "usage_guard_unavailable");
  }
});

test("a delayed guard cannot mask Paid, canary, or statistics failures", () => {
  for (const [env, reason, emergency = ""] of [
    [{ BUDGET_OUTCOME: "failure", BUDGET_ACTION: "" }, "paid_quota_measurement_failed"],
    [{ BUDGET_ACTION: "hard_stop" }, "paid_quota_hard_stop", "hard_stop"],
    [{ CANARY_OUTCOME: "failure" }, "canary_endpoint_unavailable"],
    [{ CANARY_ACTIVE: "true", REPORT_OUTCOME: "failure" }, "canary_runtime_invalid"],
    [{ CANARY_ACTIVE: "true", STATS_PROBE_OUTCOME: "failure" }, "stats_production_d1_unreadable"],
  ]) {
    const { action } = watch(sampled(), env);
    assert.equal(action.reasons, reason);
    assert.equal(action.alert, "true");
    assert.equal(action.fail, "true");
    assert.equal(action.emergency_action, emergency);
  }
});

test("healthy probes still succeed and severe guard actions survive failed health checks", () => {
  const healthy = { ok: true, effectiveAction: "normal", state: { action: "normal" }, latestRun: { status: "completed", error_code: null } };
  assert.equal(watch(healthy).guard.status, 0);
  assert.equal(watch({ ...healthy, sampledMeasurementDeferred: false }).guard.status, 0);
  assert.equal(watch({ ok: false, effectiveAction: "hard_stop", state: null }).action.emergency_action, "hard_stop");
  for (const effectiveAction of ["disable_forecast_production", "disable_statistics_writes", "hard_stop"]) {
    const { action } = watch({ ...sampled(), effectiveAction, state: { action: effectiveAction } });
    assert.equal(action.stop_staging, "true");
    assert.equal(action.alert, "true");
    assert.equal(action.fail, "true");
    assert.equal(action.emergency_action, effectiveAction);
  }
});

test("both zero-install probes run before dependencies and every run measures Paid quota", () => {
  assert.match(workflow, /cron: "7,37 \* \* \* \*"/);
  const cache = step("uses: actions/cache@");
  const setup = step("bash scripts/ci/setup-pnpm.sh");
  const preflight = step("check:d1-budget -- preflight");
  const installs = steps.filter(block => /\brun: pnpm .*install\b/.test(block));
  assert.ok(installs.length);
  for (const endpoint of ["/health", "/admin/canary-window"]) {
    const probe = step(endpoint);
    assert.match(probe, /\bcurl\b/);
    for (const later of [cache, setup, ...installs]) assert.ok(steps.indexOf(probe) < steps.indexOf(later));
  }
  assert.match(cache, /\bnode_modules\b/);
  assert.match(cache, /key: .*canary\.outputs\.active.*hashFiles\(.*pnpm-lock\.yaml/);
  assert.match(setup, /if: steps\.deps\.outputs\.cache-hit != 'true' \|\| steps\.canary\.outputs\.active == 'true'/);
  for (const install of installs) {
    assert.ok(steps.indexOf(setup) < steps.indexOf(install) && steps.indexOf(install) < steps.indexOf(preflight));
    assert.match(install, /if: steps\.deps\.outputs\.cache-hit != 'true'/);
    assert.match(install, /--frozen-lockfile --ignore-scripts/);
    if (!install.includes("--prod")) assert.match(install, /&& steps\.canary\.outputs\.active == 'true'/);
  }
  assert.doesNotMatch(preflight, /^\s*if:/m);
  assert.match(step("pnpm exec wrangler"), /if: steps\.canary\.outputs\.active == 'true'/);
});

test("checkout keeps credentials ephemeral and all actions use commit pins", () => {
  assert.match(step("uses: actions/checkout@"), /^\s*persist-credentials: false$/m);
  assert.ok(step("uses: actions/setup-node@"));
  for (const [, ref] of workflow.matchAll(/^\s*uses:\s*(\S+)/gm))
    assert.match(ref, /@[a-f0-9]{40}$/);
});

test("protected emergency dispatch remains severity-ranked and deduplicated", () => {
  const classify = step('stricter_action="$GUARD_ACTION"');
  assert.match(classify, /rank "\$BUDGET_ACTION".* > .*rank "\$stricter_action"/);
  assert.match(classify, /rank "\$stricter_action"\) >= 3 [\s\S]*?emergency_action="\$stricter_action"/);
  const dispatch = step("gh workflow run cloudflare-quota-emergency-stop.yml");
  assert.match(dispatch, /if: always\(\) && steps\.action\.outputs\.emergency_action != ''/);
  assert.match(dispatch, /cloudflare-quota-emergency-stop\.yml\/runs.*[\s\S]*active_rank >= required_rank[\s\S]*exit 0[\s\S]*gh workflow run/);
  assert.match(dispatch, /--ref main[\s\S]*-f requested_action="\$EMERGENCY_ACTION"[\s\S]*-f source_run_id=/);
});

test("both a runtime alert and a manual test request send the Discord embed", () => {
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+send_test_embed:[\s\S]*?type: boolean/);
  const discord = step("https://discord.com/api/v10/channels/");
  assert.match(discord, /if: always\(\) && \(steps\.action\.outputs\.alert == 'true' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.send_test_embed == true\)\)/);
  assert.match(discord, /"D1 런타임 예산 경고 \(테스트\)"/);
  assert.match(discord, /allowed_mentions: \{ parse: \[\] \},\s+embeds: \[\{/);
  assert.match(discord, /--data "\$payload"/);
});
