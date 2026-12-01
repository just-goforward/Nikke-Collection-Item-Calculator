import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  ENROLLED_ROUTES,
  V2_OPERATIONS,
  assertExactMainV2Context,
  buildInactiveUploadArgs,
  loadContract,
  parseV2TransitionGrant,
  runForwardActivation,
  runInactiveUpload,
  runSiteRollback,
  verifyProductReceipt,
} from './promote-b-stats-v2.mjs';

const workflow = name => JSON.parse(execFileSync('ruby', ['-rjson', '-ryaml', '-e', 'print JSON.generate(YAML.safe_load(STDIN.read))'], {
  input: readFileSync(resolve(import.meta.dirname, '../../.github/workflows', `${name}.yml`)), encoding: 'utf8',
}));
const sha256 = v => hash('sha256', v);
const { enrollment } = loadContract();
const repo = 'just-goforward/Nikke-Collection-Item-Calculator';
const sha = 'a'.repeat(40);
const compatReceiverVersion = '11111111-2222-4333-8444-555555555555';
const compatReceiverDeployment = '11111111-2222-4333-8444-666666666666';
const v2Version = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const v2Deployment = 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff';
const rollbackDeployment = '99999999-8888-4777-8666-555555555555';

const validRoutes = () => ENROLLED_ROUTES.map(([id, pattern, script]) => ({
  id, pattern, script, request_limit_fail_open: false,
}));
const validDomains = () => [{
  id: 'bf3b709dde5e825ad1c0a007c190298d01b12449',
  hostname: 'nikkecollection.com',
  service: 'collection-kit-site-production',
  enabled: true,
  previews_enabled: false,
}];

test('v2 promote workflow is isolated from v1, pins action SHAs, and keeps preparation credential-free', () => {
  const w = workflow('site-b-stats-promote-v2');
  const { inputs } = (w.on ?? w.true).workflow_dispatch;
  assert.deepEqual(Object.keys(inputs).sort(), ['deploy_sha', 'operation']);
  assert.deepEqual(inputs.operation.options, [...V2_OPERATIONS]);
  assert.equal(inputs.operation.default, 'prepare-v2-product');
  assert.equal(w.concurrency.group, 'cloudflare-site-production');
  assert.equal(w.concurrency['cancel-in-progress'], false);
  for (const job of Object.values(w.jobs)) {
    assert.equal(job.environment, 'cloudflare-site-production');
    assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
    assert.match(job.if, /github\.ref_protected/);
    assert.match(job.if, /inputs\.deploy_sha == github\.sha/);
    for (const s of job.steps.filter(x => x.uses)) assert.match(s.uses, /@[0-9a-f]{40}$/);
  }
  const prep = w.jobs['prepare-v2-product'];
  assert.doesNotMatch(JSON.stringify(prep), /secrets\.|CLOUDFLARE_API_TOKEN|CLOUDFLARE_ROOT_CONTROL_READ_TOKEN/);
  assert.match(JSON.stringify(prep), /ROOT_B_STATS_SOURCE_APPROVAL_SHA256/);
  assert.match(JSON.stringify(w.jobs['upload-v2-inactive']), /promote-b-stats-v2\.mjs upload-v2-inactive/);
  assert.doesNotMatch(JSON.stringify(w.jobs['upload-v2-inactive']), /activate-v2-forward|restore-v1-rollback/);
});

test('exact protected-main context refuses PR, wrong workflow, or mismatched deploy_sha', () => {
  const base = {
    GITHUB_REPOSITORY: repo,
    GITHUB_REPOSITORY_ID: '1229775730',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_SHA: sha,
    GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/site-b-stats-promote-v2.yml@refs/heads/main`,
    V2_DEPLOY_SHA: sha,
    V2_OPERATION: 'prepare-v2-product',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
  };
  assert.doesNotThrow(() => assertExactMainV2Context(base, 'prepare-v2-product'));
  for (const patch of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF: 'refs/heads/fix/production-b-stats-1201' },
    { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_WORKFLOW_SHA: 'b'.repeat(40) },
    { V2_DEPLOY_SHA: 'b'.repeat(40) },
    { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/site-worker-promote.yml@refs/heads/main` },
  ]) {
    assert.throws(() => assertExactMainV2Context({ ...base, ...patch }, 'prepare-v2-product'));
  }
});

test('inactive v2 upload verifies product digest and leaves live Site 100% unchanged', async () => {
  const now = 1_800_000_000_000;
  const productSha = sha256('product-receipt');
  const grant = parseV2TransitionGrant(JSON.stringify({
    profile: 'production-b-stats-v2-transition',
    operation: 'upload-v2-inactive',
    source: sha,
    repository: repo,
    siteWorker: 'collection-kit-site-production',
    expiresAt: now + 60000,
    fromSiteVersion: enrollment.recovery.site.version,
    fromSiteDeployment: enrollment.recovery.site.deployment,
    productRunId: '50001',
    productArtifactId: '90001',
    productSha256: productSha,
  }), 'upload-v2-inactive', sha, enrollment, now);

  let uploadCalls = 0;
  const live = {
    siteDeployments: [{ id: enrollment.recovery.site.deployment, versions: [{ version_id: enrollment.recovery.site.version, percentage: 100 }] }],
    incidentDeployments: [{ id: enrollment.recovery.receiver.deployment, versions: [{ version_id: enrollment.recovery.receiver.version, percentage: 100 }] }],
    routes: validRoutes(),
    domains: validDomains(),
  };
  const receipt = await runInactiveUpload(grant, enrollment, {
    observeLive: async () => live,
    verifyProduct: () => ({ profile: 'production-b-stats-product-v1' }),
    uploadInactiveVersion: async () => { uploadCalls++; return v2Version; },
  });
  assert.equal(uploadCalls, 1);
  assert.equal(receipt.inactiveVersionId, v2Version);
  assert.deepEqual(receipt.unchangedLiveSite, enrollment.recovery.site);

  // Refuse if live Site already drifted before upload
  await assert.rejects(() => runInactiveUpload(grant, enrollment, {
    observeLive: async () => ({ ...live, siteDeployments: [{ id: v2Deployment, versions: [{ version_id: v2Version, percentage: 100 }] }] }),
    verifyProduct: () => ({}),
    uploadInactiveVersion: async () => { throw new Error('must not upload on drift'); },
  }), /live deployment ID drifted/);
});

test('forward activation refuses old single-build incident receiver and activates only with compatible dual-build receiver', async () => {
  const now = 1_800_000_000_000;
  const rawGrant = (overrides = {}) => JSON.stringify({
    profile: 'production-b-stats-v2-transition',
    operation: 'activate-v2-forward',
    source: sha,
    repository: repo,
    siteWorker: 'collection-kit-site-production',
    expiresAt: now + 60000,
    fromSiteVersion: enrollment.recovery.site.version,
    fromSiteDeployment: enrollment.recovery.site.deployment,
    targetVersionId: v2Version,
    requiredReceiverVersion: compatReceiverVersion,
    ...overrides,
  });

  // Grant naming the old single-build receiver must fail before any API call
  assert.throws(() => parseV2TransitionGrant(rawGrant({ requiredReceiverVersion: enrollment.recovery.receiver.version }),
    'activate-v2-forward', sha, enrollment, now), /compatible dual-build incident receiver/);

  const grant = parseV2TransitionGrant(rawGrant(), 'activate-v2-forward', sha, enrollment, now);

  // Wrong live incident module hash must refuse activation before writing
  let writeAttempted = false;
  await assert.rejects(() => runForwardActivation(grant, enrollment, {
    observeLive: async () => ({
      siteDeployments: [{ id: enrollment.recovery.site.deployment, versions: [{ version_id: enrollment.recovery.site.version, percentage: 100 }] }],
      incidentDeployments: [{ id: compatReceiverDeployment, versions: [{ version_id: compatReceiverVersion, percentage: 100 }] }],
      incidentModuleSha256: '0'.repeat(64),
      routes: validRoutes(),
      domains: validDomains(),
    }),
    deploySite100: async () => { writeAttempted = true; return { id: v2Deployment }; },
    verifyPublicReadback: async () => {},
  }), /module SHA-256/);
  assert.equal(writeAttempted, false);

  // Compatible receiver active -> forward activation succeeds and verifies readback
  let activeVersion = enrollment.recovery.site.version;
  let activeDep = enrollment.recovery.site.deployment;
  let readbackCalled = 0;
  const res = await runForwardActivation(grant, enrollment, {
    observeLive: async () => ({
      siteDeployments: [{ id: activeDep, versions: [{ version_id: activeVersion, percentage: 100 }] }],
      incidentDeployments: [{ id: compatReceiverDeployment, versions: [{ version_id: compatReceiverVersion, percentage: 100 }] }],
      incidentModuleSha256: enrollment.receiverModuleSha256,
      routes: validRoutes(),
      domains: validDomains(),
    }),
    deploySite100: async (vid) => { activeVersion = vid; activeDep = v2Deployment; return { id: v2Deployment }; },
    verifyPublicReadback: async () => { readbackCalled++; },
  });
  assert.equal(res.activeSite.version, v2Version);
  assert.equal(readbackCalled, 1);
});

test('Site rollback restores exact sealed B baseline while preserving compatible incident receiver', async () => {
  const now = 1_800_000_000_000;
  const rawRollback = (overrides = {}) => JSON.stringify({
    profile: 'production-b-stats-v2-transition',
    operation: 'restore-v1-rollback',
    source: sha,
    repository: repo,
    siteWorker: 'collection-kit-site-production',
    expiresAt: now + 60000,
    fromSiteVersion: v2Version,
    fromSiteDeployment: v2Deployment,
    targetVersionId: enrollment.recovery.site.version,
    ...overrides,
  });

  // Cannot redirect rollback to an arbitrary UUID
  assert.throws(() => parseV2TransitionGrant(rawRollback({ targetVersionId: '22222222-2222-4222-8222-222222222222' }),
    'restore-v1-rollback', sha, enrollment, now), /sealed B Site version/);

  const grant = parseV2TransitionGrant(rawRollback(), 'restore-v1-rollback', sha, enrollment, now);
  let activeVersion = v2Version;
  let activeDep = v2Deployment;
  const res = await runSiteRollback(grant, enrollment, {
    observeLive: async () => ({
      siteDeployments: [{ id: activeDep, versions: [{ version_id: activeVersion, percentage: 100 }] }],
      incidentDeployments: [{ id: compatReceiverDeployment, versions: [{ version_id: compatReceiverVersion, percentage: 100 }] }],
      routes: validRoutes(),
      domains: validDomains(),
    }),
    deploySite100: async (vid) => { activeVersion = vid; activeDep = rollbackDeployment; return { id: rollbackDeployment }; },
    verifyPublicReadback: async () => {},
  });
  assert.equal(res.restoredSite.version, enrollment.recovery.site.version);
  assert.equal(res.preservedReceiverDeployment, compatReceiverDeployment);
  assert.match(res.nextReceiverRestoreGuard, /receiver-restore-guard\.mjs sql/);
});

test('verifyProductReceipt checks every packaged file digest, required worker/config, and builds explicit upload args', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'v2-product-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'dist'), { recursive: true });
  mkdirSync(join(dir, 'worker'), { recursive: true });
  mkdirSync(join(dir, 'source/site-worker'), { recursive: true });
  const body = Buffer.from('<html>ok</html>');
  const workerBody = Buffer.from('export default {};');
  const cfgBody = Buffer.from('name = "collection-kit-site-production"\n');
  writeFileSync(join(dir, 'dist/index.html'), body);
  writeFileSync(join(dir, 'worker/worker.js'), workerBody);
  writeFileSync(join(dir, 'source/site-worker/production.wrangler.toml'), cfgBody);
  const receipt = {
    profile: 'production-b-stats-product-v1',
    source: sha,
    uploadAuthorized: false,
    serviceCodeHash: enrollment.receiverBuilds[1],
    nativeSourceHash: enrollment.nativeSourceHash,
    nativeWasmSha256: enrollment.nativeWasmSha256,
    files: {
      'dist/index.html': { bytes: body.length, sha256: sha256(body) },
      'worker/worker.js': { bytes: workerBody.length, sha256: sha256(workerBody) },
      'source/site-worker/production.wrangler.toml': { bytes: cfgBody.length, sha256: sha256(cfgBody) },
    },
  };
  const raw = Buffer.from(JSON.stringify(receipt));
  writeFileSync(join(dir, 'product.json'), raw);
  assert.doesNotThrow(() => verifyProductReceipt(dir, sha256(raw), sha, enrollment));

  const uploadArgs = buildInactiveUploadArgs(dir, sha, sha256(raw));
  assert.equal(uploadArgs[1], 'versions');
  assert.equal(uploadArgs[2], 'upload');
  assert.equal(uploadArgs[3], join(dir, 'worker/worker.js'));
  assert.equal(uploadArgs[uploadArgs.indexOf('--config') + 1], join(dir, 'source/site-worker/production.wrangler.toml'));
  assert.equal(uploadArgs[uploadArgs.indexOf('--assets') + 1], join(dir, 'dist'));
  assert(uploadArgs.includes('--no-bundle'));

  // Tamper with packaged asset
  writeFileSync(join(dir, 'dist/index.html'), Buffer.from('<html>bad</html>'));
  assert.throws(() => verifyProductReceipt(dir, sha256(raw), sha, enrollment), /size mismatch|sha256 mismatch/);
});
