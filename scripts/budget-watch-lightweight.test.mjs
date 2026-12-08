import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Workflow expressions and step ordering are the interface evaluated by the Actions runner.
const workflow = readFileSync(new URL("../.github/workflows/forecast-d1-budget-watch.yml", import.meta.url), "utf8");
const steps = workflow.split(/^      - name: /m).slice(1);
function step(containing) {
  const matches = steps.filter(block => block.includes(containing));
  assert.equal(matches.length, 1, `expected one step containing ${containing}`);
  return matches[0];
}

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
