import assert from 'node:assert/strict';
import test from 'node:test';
import { auditResources, markdown } from './audit-zombie-resources.mjs';

const stop = '.github/workflows/cloudflare-quota-emergency-stop.yml';
const publisher = 'production-publication/wrangler.jsonc';
const config = 'forecast-dispatcher/wrangler.toml';
const catalog = 'shared/d1QuotaEvidence.ts';
const dispatcher = 'collection-kit-forecast-dispatcher';
const key = 'GITHUB_APP_PRIVATE_KEY';
function fixture(extra) {
  const files = {
    [catalog]: 'export const D1_DATABASE_IDS = {\n  old: "d1-old",\n  active: "d1-active",\n  staging: "d1-staging",\n} as const;',
    [config]: `name = "${dispatcher}"\nmain = "src/worker.ts"\n[triggers]\ncrons = ["1-59/3 * * * *"]\n[env.staging.triggers]\ncrons = []`,
    [publisher]: `{\n "name":"publisher",\n "d1_databases":[ // active D1\n  {"binding":"SOURCE", "database_id":"d1-active"},\n ],\n}`,
    [stop]: `scripts=(\n  ${dispatcher}\n)\nscripts+=(\n  ${dispatcher}-staging\n)\ncurl --data '[]'`,
    ...extra,
  };
  const report = auditResources(Object.keys(files), path => files[path]);
  return { report, get: (kind, name) => {
    const result = report.items.find(i => i.kind === kind && i.resource === name);
    assert.ok(result, `${kind}: ${name}`);
    return result;
  } };
}

test('profiles with identical basenames are attributed to their actual paths and deploy selectors', () => {
  const site = 'site-worker/rebuild.staging.wrangler.toml';
  const caller = 'scripts/deploy-site.ts';
  const profile = 'other/rebuild.staging.wrangler.toml';
  const fx = fixture({
    [site]: '', [profile]: '', 'unused/rebuild.staging.wrangler.toml': '',
    'package.json': '"deploy:site-rebuild-staging": "node scripts/deploy-site.ts rebuild-staging"',
    [caller]: 'const config = `${kind === "site" ? "site-worker" : "cloudflare"}/rebuild.${target}.wrangler.toml`;',
    'docs/deploy.md': `Deploy this:\n${profile}`,
    '.github/workflows/check.yml': `check:\n  config: ${site}`,
    'scripts/check.sh': `echo 'notunused/rebuild.staging.wrangler.toml'`,
  });
  assert.deepEqual(fx.get('rebuild_profile', site).evidence.map(e => e.location),
    [`${site}:1`, 'package.json:1', `${caller}:1`, '.github/workflows/check.yml:2']);
  assert.equal(fx.get('rebuild_profile', site).classification, 'still_referenced_keep');
  assert.deepEqual(fx.get('rebuild_profile', profile).evidence.map(e => e.location), [`${profile}:1`, 'docs/deploy.md:2']);
  assert.equal(fx.get('rebuild_profile', 'unused/rebuild.staging.wrangler.toml').classification, 'safe_candidate_pending_approval');
});

test('worker secret declarations and test doubles are not runtime reads; another worker can consume its own binding', () => {
  const consumer = 'other/src/worker.ts';
  const fx = fixture({
    'forecast-dispatcher/types.d.ts': `interface Env { ${key}: string }`,
    'forecast-dispatcher/worker.test.ts': `const mock = env.${key};`,
    [consumer]: `// ${key}\nexport const read = env => env["${key}"];`,
  });
  const secret = fx.get('worker_secret', `forecast-dispatcher/${key}`);
  assert.equal(secret.classification, 'safe_candidate_pending_approval');
  assert.deepEqual(secret.consumers, []);
  assert.deepEqual(secret.evidence.map(e => e.location), [`${config}:2`, 'forecast-dispatcher/types.d.ts:1', 'forecast-dispatcher/worker.test.ts:1']);
  const used = fx.get('worker_secret', `other/${key}`);
  assert.deepEqual(used.consumers, [`${consumer}:2`]);
  assert.equal(used.classification, 'still_referenced_keep');
});

test('only active D1 bindings count, including named environments and JSONC, not rebuild-only bindings or vars', () => {
  const fx = fixture({
    'example/wrangler.toml': '[[env.staging.d1_databases]]\ndatabase_id = "D1-STAGING"\n[vars]\ndatabase_id = "d1-old"',
    'example/rebuild.production.wrangler.toml': '[[d1_databases]]\ndatabase_id = "d1-old"',
  });
  assert.equal(fx.get('d1_database', 'd1-old').classification, 'safe_candidate_pending_approval');
  assert.deepEqual(fx.get('d1_database', 'd1-old').evidence.map(e => e.location), [`${catalog}:2`]);
  for (const [id, location] of [['d1-active', `${publisher}:4`], ['d1-staging', 'example/wrangler.toml:2']]) {
    const db = fx.get('d1_database', id);
    assert.equal(db.classification, 'still_referenced_keep');
    assert.deepEqual(db.evidence.filter(e => e.kind === 'binding').map(e => e.location), [location]);
  }
});

test('reports the production cron discrepancy as reported, not a live schedule or the staging cron', () => {
  const { report, get } = fixture({});
  const cron = get('dispatcher_cron', dispatcher);
  assert.equal(cron.classification, 'still_referenced_keep');
  assert.equal(cron.mismatchWithReported, true);
  assert.deepEqual(cron.repoCrons, ['1-59/3 * * * *']);
  assert.deepEqual(cron.reportedProductionCrons, []);
  assert.deepEqual(cron.evidence.map(e => e.location), [`${config}:4`, `${stop}:2`, `${stop}:7`]);
  assert.match(markdown(report), /reported production \[\] \(not live-verified\)/);
});

test('reports publisher quota gaps from bindings and stop targets, not a similarly named staging worker', () => {
  const check = extra => fixture(extra).get('publication_guard_coverage', 'publisher');
  const missing = check({ [stop]: 'scripts=(publisher-staging)' });
  assert.equal(missing.hasUsageGuard, false);
  assert.equal(missing.emergencyStopTarget, false);
  assert.deepEqual(missing.evidence.map(e => e.location), [`${publisher}:3`, `${stop}:1`]);
  const covered = check({
    [publisher]: '{"name":"publisher","d1_databases":[{"database_id":"d1-active","binding":"USAGE_GUARD_DB"}]}',
    [stop]: 'scripts=(other)\nscripts+=(publisher)',
  });
  assert.equal(covered.hasUsageGuard, true);
  assert.equal(covered.emergencyStopTarget, true);
});
