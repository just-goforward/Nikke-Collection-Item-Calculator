import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workers } from "./production-operating-catalog.mjs";

// Workflow expressions and step ordering are the interface evaluated by the Actions runner.
const workflow = readFileSync(new URL("../.github/workflows/forecast-d1-budget-watch.yml", import.meta.url), "utf8");
const guardChannel = workers.find(worker => worker.key === "guard").config.vars.DISCORD_ALERT_CHANNEL_ID;
const steps = workflow.split(/^      - name: /m).slice(1);
function step(containing) {
  const matches = steps.filter(block => block.includes(containing));
  assert.equal(matches.length, 1, `expected one step containing ${containing}`);
  return matches[0];
}

// Exercise the real Bash, Node and jq locally. Both curl calls are stubbed and no
// runner credentials are inherited. Never run the probe, preflight or dispatch.
function watch(health, overrides = {}, httpStatus = "200", discord = {}) {
  const dir = mkdtempSync(join(tmpdir(), "budget-watch-"));
  const output = join(dir, "output"), summary = join(dir, "summary"), message = join(dir, "message");
  function run(name, env, prefix = "") {
    writeFileSync(output, "");
    const script = step(name).split("        run: |\n")[1].replace(/^          /gm, "");
    const result = spawnSync("bash", ["-c", prefix + script], { cwd: new URL("../", import.meta.url), encoding: "utf8", env: {
      PATH: process.env.PATH, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...env,
    } });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || (name === "/health" && result.status === 1), result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL/);
    const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
    return { status: result.status, ...Object.fromEntries(lines.map(line => line.split("="))) };
  }
  try {
    writeFileSync(summary, "");
    const guard = run("/health", {
      CLOUDFLARE_USAGE_GUARD_URL: "https://guard.invalid", HTTP_STATUS: httpStatus,
      WATCHDOG_CHANNEL_ID: discord.DISCORD_ALERT_CHANNEL_ID ?? guardChannel,
      BODY: typeof health === "string" ? health : JSON.stringify(health),
    }, 'curl() { while [[ "$1" != "--output" ]]; do shift; done; printf "%s" "$BODY" > "$2"; printf "%s" "$HTTP_STATUS"; }\n');
    const action = run("Classify watchdog action", {
      GUARD_OUTCOME: guard.status === 0 ? "success" : "failure", GUARD_ACTION: guard.action ?? "",
      GUARD_SAMPLED_DEFERRED: guard.sampled_measurement_deferred ?? "",
      GUARD_DELIVERED_UNTIL: guard.telemetry_delivered_until ?? "",
      BUDGET_OUTCOME: "success", BUDGET_ACTION: "normal", BUDGET_PASSED: "true",
      CANARY_OUTCOME: "success", CANARY_WINDOW_CONFIRMED: "true", CANARY_ACTIVE: "false", CANARY_EARLY_DUE: "false", CANARY_WARNING: "",
      REPORT_OUTCOME: "skipped", CANARY_EARLY_FAILED: "", CANARY_STATUS: "", STATS_PROBE_OUTCOME: "skipped",
      ...overrides,
    });
    if (action.alert === "true" || discord.TEST_REQUESTED === "true") {
      run("Send direct Discord runtime budget alert", {
        DISCORD_BOT_TOKEN: "SENTINEL_TOKEN", DISCORD_ALERT_CHANNEL_ID: guardChannel,
        CANARY_WARNING: action.canary_warning ?? "",
        GITHUB_SERVER_URL: "https://github.invalid", GITHUB_REPOSITORY: "test/repo", GITHUB_RUN_ID: "1",
        GUARD_EFFECTIVE_ACTION: guard.action ?? "unavailable", BUDGET_ACTION: overrides.BUDGET_ACTION ?? "normal",
        CURRENT_PERCENT: "5", PROJECTED_PERCENT: "10", REASONS: action.reasons,
        TELEMETRY_STAGE: guard.telemetry_stage ?? "", TELEMETRY_AGE: guard.telemetry_age ?? "",
        TELEMETRY_CODE: guard.telemetry_code ?? "", DUPLICATE_UNTIL: action.duplicate_until ?? "",
        EMERGENCY_OUTCOME: action.emergency_action ? "success" : "skipped", TEST_REQUESTED: "false", SEND_EPOCH: "",
        ...discord,
      }, `curl() {
        while (( $# )); do
          if [[ "$1" == "--data" ]]; then printf "%s" "$2" > "$RUNNER_TEMP/message"; return; fi
          shift
        done
        return 1
      }
      date() { if [[ -n "$SEND_EPOCH" ]]; then echo "$SEND_EPOCH"; else command date "$@"; fi; }
      `);
    }
    const payload = existsSync(message) ? JSON.parse(readFileSync(message, "utf8")) : null;
    assert.doesNotMatch(JSON.stringify({ guard, action, payload }), /SENTINEL/);
    return { guard, action, summary: readFileSync(summary, "utf8"), payload };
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

function incident(age = 70) {
  const health = sampled(age);
  const observed = Date.parse(health.state.observedAt);
  const checked = observed + age * 60_000;
  const stage = age >= 120 ? "stopped" : age >= 45 ? "forecast" : "delayed";
  const action = stage === "stopped" ? "hard_stop" : stage === "forecast" ? "disable_forecast_production" : "normal";
  const code = "usage_guard_interval_workers";
  const delivered = age < 30 ? checked : Math.max(checked - 20 * 60_000, observed + (stage === "stopped" ? 120 : stage === "forecast" ? 45 : 15) * 60_000);
  return {
    ...health, environment: "production", consecutiveFailures: age < 30 ? 2 : 3, sampledMeasurementDeferred: false,
    effectiveAction: action, telemetryOnlyDegraded: stage === "forecast", telemetryWarning: age >= 30 && age < 45,
    degradationReason: stage === "stopped" ? "telemetry_stale_hard_stop" : health.degradationReason,
    state: { ...health.state, action, periodStart: new Date(observed - 60_000).toISOString(),
      currentPercent: 2, projectedPercent: 9, governingMetric: "workerRequests" },
    latestRun: { ...health.latestRun, error_code: code },
    telemetryIncident: { stage, observedAt: health.state.observedAt, code, deliveredAt: new Date(delivered).toISOString() },
  };
}

test("a delivered incident only suppresses Discord, keeping every guard failure and emergency action", () => {
  for (const age of [20, 30, 44, 45, 70, 119, 120, 630]) {
    const health = incident(age);
    const result = watch(health);
    const { guard, action, payload, summary } = result;
    assert.equal(guard.status, 1);
    assert.equal(guard.telemetry_stage, health.telemetryIncident.stage);
    assert.equal(guard.telemetry_code, "usage_guard_interval_workers");
    assert.equal(guard.telemetry_age, String(age));
    assert.equal(action.stop_staging, "true");
    assert.equal(action.emergency_action, age < 45 ? "" : health.effectiveAction);
    assert.equal(action.alert, "true");
    assert.equal(action.fail, "true");
    assert.equal(action.reasons, "usage_guard_unavailable");
    assert.equal(payload, null, JSON.stringify(result));
    assert.match(summary, /already delivered/);
  }
  assert.match(step("Fail after runtime budget alert"), /if: always\(\) && steps\.action\.outputs\.fail == 'true'\s+run: exit 1/);
  assert.match(step("Classify watchdog action"), /GUARD_DELIVERED_UNTIL: \$\{\{ steps\.guard\.outputs\.telemetry_delivered_until \}\}/);
  assert.match(step("Send direct Discord"), /DUPLICATE_UNTIL: \$\{\{ steps\.action\.outputs\.duplicate_until \}\}/);
});

test("missing, stale, mismatched and malformed receipts fail open to an alert", () => {
  const health = incident();
  const { telemetryIncident: receipt, state, latestRun } = health;
  const old = incident(600);
  const early = incident(20);
  const instant = (h, afterMinutes) => new Date(Date.parse(h.state.observedAt) + afterMinutes * 60_000).toISOString();
  for (const candidate of [
    ...[null, undefined, false, {}, [], "SENTINEL", ...[
      { code: "usage_guard_interval_sampled" }, { stage: "delayed" }, { stage: "stopped" }, { status: "failed" },
      { observedAt: instant(health, 1) }, { deliveredAt: "invalid" }, { deliveredAt: instant(health, 44.99) },
      { deliveredAt: instant(health, 70.1) }, { deliveredAt: health.state.observedAt },
    ].map(patch => ({ ...receipt, ...patch }))].map(telemetryIncident => ({ ...health, telemetryIncident })),
    { ...old, telemetryIncident: { ...old.telemetryIncident, deliveredAt: instant(old, 240) } },
    { ...early, consecutiveFailures: 1 },
    { ...early, telemetryIncident: { ...early.telemetryIncident, deliveredAt: instant(early, 14) } },
    { ...incident(35), telemetryWarning: false },
    { ...incident(120), telemetryOnlyDegraded: true },
    { ...incident(120), degradationReason: "quota_threshold" },
    ...[
      { ok: true }, { environment: "staging" }, { sampledMeasurementDeferred: true }, { sampledMeasurementDeferred: undefined },
      { telemetryAgeMinutes: 69 }, { telemetryAgeMinutes: 71 }, { telemetryWarning: true }, { telemetryOnlyDegraded: false },
      { consecutiveFailures: 1 }, { consecutiveFailures: 4 }, { consecutiveFailures: "3" },
      { degradationReason: "quota_threshold" }, { effectiveAction: "normal" },
      { state: { ...state, periodEnd: latestRun.started_at } }, { state: { ...state, projectedPercent: 25 } },
      { state: { ...state, currentPercent: null } }, { state: { ...state, action: "hard_stop" } },
      { latestRun: { ...latestRun, status: "running" } }, { latestRun: { ...latestRun, effective_action: "warning" } },
      { latestRun: { ...latestRun, started_at: instant(health, 53) } }, { latestRun: { ...latestRun, finished_at: state.observedAt } },
      ...["usage_guard_interval_SENTINEL", "usage_guard_interval_workers\ntelemetry_delivered_until=9999999999",
        "@everyone SENTINEL", "invalid_payload", "D1_ERROR", "usage_guard_evidence_rejected", null].map(code => ({
        latestRun: { ...latestRun, error_code: code }, telemetryIncident: { ...receipt, code },
      })),
    ].map(patch => ({ ...health, ...patch })),
  ]) {
    const { guard, action, payload } = watch(candidate);
    assert.equal(guard.status, 1);
    assert.equal(guard.telemetry_delivered_until, undefined, JSON.stringify(candidate));
    assert.equal(action.fail, "true");
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    assert.match(payload.embeds[0].description, /동일 계정 예산 재확인/);
  }
  for (const { guard, payload } of [watch(health, {}, "503"), watch('{"SENTINEL"'), watch({
    ...health, ok: true, latestRun: { status: "completed", error_code: null },
  })]) {
    assert.equal(guard.status, 1);
    assert.ok(payload);
  }
});

test("an install or emergency dispatch crossing a phase, reminder or freshness deadline re-enables Discord", () => {
  for (const age of [44, 119, 620, 70]) {
    const health = incident(age);
    if (age === 620) health.telemetryIncident.deliveredAt = new Date(Date.now() - 359 * 60_000).toISOString();
    const SEND_EPOCH = String(Math.floor(Date.now() / 1000) + (age === 70 ? 13 : 2) * 60);
    const { action, payload } = watch(health, {}, "200", { SEND_EPOCH });
    assert.ok(action.duplicate_until);
    assert.ok(payload, String(age));
  }
  const { payload } = watch(incident(), {}, "200", { EMERGENCY_OUTCOME: "failure" });
  assert.match(payload.embeds[0].description, /비상 중단 요청이 실패/);
  for (const settings of [{ SEND_EPOCH: "invalid" }, { DISCORD_ALERT_CHANNEL_ID: "100000000000000000" }]) {
    assert.ok(watch(incident(), {}, "200", settings).payload);
  }
});

test("even a valid receipt cannot hide independent Paid, canary or probe warnings", () => {
  const cleanCanary = { CANARY_ACTIVE: "true", CANARY_EARLY_DUE: "true", REPORT_OUTCOME: "success",
    CANARY_EARLY_FAILED: "false", CANARY_STATUS: "incomplete", CANARY_WARNING: "none" };
  assert.equal(watch(incident(), cleanCanary).payload, null);
  for (const overrides of [
    { BUDGET_OUTCOME: "failure", BUDGET_ACTION: "" }, { BUDGET_OUTCOME: "failure", BUDGET_ACTION: "warning" },
    { BUDGET_PASSED: "" }, { BUDGET_ACTION: "warning" }, { BUDGET_ACTION: "disable_staging" }, { BUDGET_ACTION: "hard_stop" },
    { CANARY_OUTCOME: "failure" }, { CANARY_ACTIVE: "" }, { CANARY_WINDOW_CONFIRMED: "false" }, { CANARY_EARLY_DUE: "true" },
    { ...cleanCanary, REPORT_OUTCOME: "failure" }, { ...cleanCanary, CANARY_EARLY_FAILED: "true" },
    { ...cleanCanary, CANARY_STATUS: "failed" }, { ...cleanCanary, CANARY_STATUS: "passed_with_warning" },
    { ...cleanCanary, CANARY_WARNING: "performance" }, { ...cleanCanary, STATS_PROBE_OUTCOME: "failure" },
  ]) {
    const { action, payload } = watch(incident(), overrides);
    assert.equal(action.duplicate_until, undefined);
    assert.equal(action.fail, "true");
    assert.equal(action.emergency_action, overrides.BUDGET_ACTION === "hard_stop" ? "hard_stop" : "disable_forecast_production");
    assert.ok(payload, JSON.stringify(overrides));
    if (overrides.CANARY_WARNING === "performance" || overrides.CANARY_STATUS === "passed_with_warning")
      assert.match(payload.embeds[0].description, /카나리 경고/);
  }
});

test("a v11 window can confirm inactivity for Discord but cannot enable a v10 probe", () => {
  const canary = step("/admin/canary-window");
  const input = canary.split("<<'NODE'\n")[1].split("\n          NODE")[0];
  const dir = mkdtempSync(join(tmpdir(), "watch-canary-"));
  const fixture = join(dir, "response");
  const v11 = { version: 11, policyId: "forecast-canary-v2-monitor-contract-v1", acceptance: { windowMode: "fixed_8_hours" },
    canaryId: null, window: { startedAt: null, endsAt: null, active: false } };
  const v10 = { ...v11, version: 10, policyId: "forecast-canary-v10-live-contract-v1" };
  const now = Date.now();
  const at = minutes => new Date(now + minutes * 60_000).toISOString();
  const active = { canaryId: "fc-" + "1".repeat(32), window: { startedAt: at(-125), endsAt: at(355), active: true } };
  try {
    for (const [report, expected] of [
      [v10, "false\nfalse\ntrue"], [v11, "false\nfalse\ntrue"],
      [{ ...v10, ...active }, "true\ntrue\ntrue"], [{ ...v11, ...active }, "false\nfalse\nfalse"],
      [{ ...v11, version: 12 }, "false\nfalse\nfalse"], [{ ...v11, window: {} }, "false\nfalse\nfalse"],
      [{ ...v11, window: { ...v11.window, active: true } }, "false\nfalse\nfalse"],
      [{}, "false\nfalse\nfalse"],
    ]) {
      writeFileSync(fixture, JSON.stringify(report));
      const parsed = spawnSync(process.execPath, ["--input-type=module", "-", fixture], { input, encoding: "utf8", env: {} });
      assert.equal(parsed.status, 0, parsed.stderr);
      assert.equal(parsed.stdout.trim(), expected);
    }
    assert.match(canary, /window_confirmed=\$\{state\[2\]:-false\}/);
    assert.match(step("Classify watchdog action"), /CANARY_WINDOW_CONFIRMED: \$\{\{ steps\.canary\.outputs\.window_confirmed \}\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Korean fallback explains telemetry separately from quota and manual tests remain available", () => {
  for (const [age, impact] of [[35, /측정이 지연/], [50, /예보 자동화가 차단/], [130, /예보와 통계가 중단/]]) {
    const { payload } = watch({ ...incident(age), telemetryIncident: null });
    const { title, description } = payload.embeds[0];
    assert.match(title, /사용량 감시/);
    assert.match(description, impact);
    assert.match(description, /usage_guard_interval_workers/);
    assert.match(description, /다음 측정/);
    assert.match(description, /동일 계정 예산 재확인: \*\*normal\*\*/);
  }
  for (const health of [sampled(), incident()]) {
    const { payload } = watch(health, {}, "200", { TEST_REQUESTED: "true" });
    assert.match(payload.embeds[0].title, /테스트/);
    assert.match(payload.embeds[0].description, /manual_test_embed/);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
  }
  const { payload } = watch(incident(), { BUDGET_ACTION: "hard_stop" }, "200", { TEST_REQUESTED: "true" });
  assert.doesNotMatch(payload.embeds[0].title, /테스트/);
  assert.match(payload.embeds[0].description, /paid_quota_hard_stop/);
});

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
