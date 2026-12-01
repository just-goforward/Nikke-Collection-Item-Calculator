// Manual, protected-main v2 B-stats Site promotion and bidirectional recovery control.
// Preserves all historical v1 custody files untouched. Never auto-chains upload into activation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkEnrollment, checkSourceInventories, requireReviewedSuccessorBytes } from './stats-successor-source.mjs';
import { assertServiceH14Build } from '../service-h14-integrity.ts';

const root = resolve(import.meta.dirname, '../..');
const contractRel = 'site-worker/production-b-stats-successor-v2.json';
const predecessorRel = 'site-worker/production-root-release-v1.json';
const repo = 'just-goforward/Nikke-Collection-Item-Calculator';
const repoId = '1229775730';
const workflowRef = `${repo}/.github/workflows/site-b-stats-promote-v2.yml@refs/heads/main`;
const accountId = '15be33fd20ea78eb3d60b719be831148';
const siteWorker = 'collection-kit-site-production';
const incidentWorker = 'collection-kit-production-incidents';
const domainId = 'bf3b709dde5e825ad1c0a007c190298d01b12449';
const hex64 = /^[0-9a-f]{64}$/;
const hex40 = /^[0-9a-f]{40}$/;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const numericRe = /^[1-9][0-9]*$/;
const sha256 = bytes => hash('sha256', bytes);
const inactiveMessage = productSha256 => `v2-inactive:${productSha256.slice(0, 12)}`;

export const V2_OPERATIONS = Object.freeze([
  'prepare-v2-product',
  'upload-v2-inactive',
  'activate-v2-forward',
  'restore-v1-rollback',
]);

export const ENROLLED_ROUTES = Object.freeze([
  ['674a9ab856994fd1ab616255c8e27977', 'nikkecollection.com/api/recalculation-incident', incidentWorker],
  ['863270c636c945b8b788c329c9762f50', 'nikkecollection.com/preview/*', 'collection-kit-site-preview-k1r2'],
  ['483199a1890b4fb696b38d53b6d63e3c', 'nikkecollection.com/api/calendar', 'collection-kit-conditional-production'],
  ['85e95eb76fd94eeba4531b7b26caa11c', 'nikkecollection.com/api/joint-supply/v2', 'collection-kit-conditional-production'],
]);

export function loadContract() {
  const bytes = readFileSync(join(root, contractRel));
  const oldBytes = readFileSync(join(root, predecessorRel));
  return { bytes, enrollment: JSON.parse(bytes), oldBytes };
}

export function assertExactMainV2Context(env, expectedOp) {
  assert(V2_OPERATIONS.includes(expectedOp), `unsupported v2 operation: ${expectedOp}`);
  assert.equal(env.GITHUB_REPOSITORY, repo, 'Exact repository required');
  assert.equal(env.GITHUB_REPOSITORY_ID, repoId, 'Exact repository ID required');
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch', 'Manual workflow_dispatch required');
  assert.equal(env.GITHUB_REF, 'refs/heads/main', 'Protected main ref required');
  assert.equal(env.GITHUB_REF_PROTECTED, 'true', 'Protected main branch required');
  assert.match(env.GITHUB_SHA ?? '', hex40, 'Full 40-char GITHUB_SHA required');
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA, 'Workflow SHA must match checkout SHA');
  assert.equal(env.GITHUB_WORKFLOW_REF, workflowRef, 'Exact v2 workflow ref required');
  assert.equal(env.V2_DEPLOY_SHA, env.GITHUB_SHA, 'deploy_sha input must match GITHUB_SHA');
  assert.equal(env.V2_OPERATION, expectedOp, 'operation input mismatch');
  assert.match(env.GITHUB_RUN_ID ?? '', numericRe, 'Numeric run ID required');
  assert.match(env.GITHUB_RUN_ATTEMPT ?? '', numericRe, 'Numeric run attempt required');
}

export function parseV2TransitionGrant(rawJson, expectedOp, sha, enrollment, now = Date.now()) {
  assert(typeof rawJson === 'string' && rawJson.length > 0, 'ROOT_B_STATS_V2_TRANSITION required');
  const grant = JSON.parse(rawJson);
  assert.equal(grant.profile, 'production-b-stats-v2-transition', 'unexpected transition profile');
  assert.equal(grant.operation, expectedOp, 'grant operation does not match dispatched operation');
  assert.equal(grant.source, sha, 'grant source SHA mismatch');
  assert.equal(grant.repository, repo, 'grant repository mismatch');
  assert.equal(grant.siteWorker, siteWorker, 'grant siteWorker mismatch');
  assert(Number.isSafeInteger(grant.expiresAt) && now < grant.expiresAt, 'expired v2 transition grant');
  assert.match(grant.fromSiteVersion ?? '', uuidRe, 'valid fromSiteVersion UUID required');
  assert.match(grant.fromSiteDeployment ?? '', uuidRe, 'valid fromSiteDeployment UUID required');

  if (expectedOp === 'upload-v2-inactive') {
    assert.equal(grant.fromSiteVersion, enrollment.recovery.site.version, 'inactive upload must originate from enrolled recovery Site version');
    assert.equal(grant.fromSiteDeployment, enrollment.recovery.site.deployment, 'inactive upload must originate from enrolled recovery Site deployment');
    assert.match(grant.productRunId ?? '', numericRe, 'productRunId required');
    assert.match(grant.productArtifactId ?? '', numericRe, 'productArtifactId required');
    assert.match(grant.productSha256 ?? '', hex64, 'productSha256 required');
  } else if (expectedOp === 'activate-v2-forward') {
    assert.equal(grant.fromSiteVersion, enrollment.recovery.site.version, 'forward activation must originate from enrolled recovery Site version');
    assert.match(grant.targetVersionId ?? '', uuidRe, 'targetVersionId UUID required');
    assert.notEqual(grant.targetVersionId, enrollment.recovery.site.version, 'targetVersionId must differ from recovery baseline');
    assert.match(grant.requiredReceiverVersion ?? '', uuidRe, 'requiredReceiverVersion UUID required');
    assert.notEqual(grant.requiredReceiverVersion, enrollment.recovery.receiver.version,
      'compatible dual-build incident receiver must be active before forward activation');
    assertReceiptRef(grant, 'upload');
    if (grant.fromSiteDeployment !== enrollment.recovery.site.deployment) assertReceiptRef(grant, 'rollback');
  } else if (expectedOp === 'restore-v1-rollback') {
    assert.equal(grant.targetVersionId, enrollment.recovery.site.version,
      'rollback targetVersionId must be the exact enrolled sealed B Site version');
    assert.notEqual(grant.fromSiteVersion, enrollment.recovery.site.version,
      'fromSiteVersion must name the currently active v2 Site version being rolled back');
  } else {
    throw new Error(`operation ${expectedOp} does not accept a transition grant`);
  }
  return grant;
}

function assertReceiptRef(grant, kind) {
  assert.match(grant[`${kind}ReceiptRunId`] ?? '', numericRe, `${kind}ReceiptRunId required`);
  assert.match(grant[`${kind}ReceiptArtifactId`] ?? '', numericRe, `${kind}ReceiptArtifactId required`);
  assert.match(grant[`${kind}ReceiptSha256`] ?? '', hex64, `${kind}ReceiptSha256 required`);
}

export function assertRoutesAndDomain(routes, domains) {
  assert(Array.isArray(routes) && routes.length === ENROLLED_ROUTES.length, 'route count drifted');
  for (const [id, pattern, script] of ENROLLED_ROUTES) {
    assert(routes.some(r => r.id === id && r.pattern === pattern && r.script === script && r.request_limit_fail_open === false),
      `missing or modified enrolled route: ${pattern}`);
  }
  assert(Array.isArray(domains) && domains.length === 1, 'Site custom domain count drifted');
  const [d] = domains;
  assert.equal(d.id, domainId, 'Site custom domain ID drifted');
  assert.equal(d.hostname, 'nikkecollection.com', 'Site hostname drifted');
  assert.equal(d.service, siteWorker, 'Site custom domain service drifted');
  assert.equal(d.enabled, true, 'Site custom domain disabled');
  assert.equal(d.previews_enabled, false, 'Site previews_enabled must stay false');
}

export function assertSingle100Deployment(deployments, expectedVersion, expectedDeployment = null) {
  assert(Array.isArray(deployments) && deployments.length > 0, 'missing live deployment');
  const [latest] = deployments;
  if (expectedDeployment) assert.equal(latest.id, expectedDeployment, 'live deployment ID drifted');
  assert.deepEqual(latest.versions, [{ version_id: expectedVersion, percentage: 100 }], 'live active version split drifted');
  return latest;
}

export function verifyProductReceipt(productDir, expectedProductSha256, expectedSource, enrollment) {
  const dir = realpathSync(productDir);
  const receiptPath = join(dir, 'product.json');
  assert.equal(realpathSync(receiptPath), receiptPath);
  const st = lstatSync(receiptPath);
  assert(st.isFile() && st.size > 0 && st.size <= 4 * 1024 * 1024, 'invalid product.json');
  const raw = readFileSync(receiptPath);
  assert.equal(sha256(raw), expectedProductSha256, 'product.json digest mismatch');
  const receipt = JSON.parse(raw);
  assert.equal(receipt.profile, 'production-b-stats-product-v1', 'unexpected product profile');
  assert.equal(receipt.source, expectedSource, 'product source SHA mismatch');
  assert.equal(receipt.uploadAuthorized, false, 'product receipt must not self-authorize upload');
  assert.equal(receipt.serviceCodeHash, enrollment.receiverBuilds[1], 'product serviceCodeHash mismatch');
  assert.equal(receipt.nativeSourceHash, enrollment.nativeSourceHash, 'product nativeSourceHash mismatch');
  assert.equal(receipt.nativeWasmSha256, enrollment.nativeWasmSha256, 'product nativeWasmSha256 mismatch');
  for (const required of ['worker/worker.js', 'source/site-worker/production.wrangler.toml']) {
    assert(Object.hasOwn(receipt.files, required), `missing required packaged file: ${required}`);
  }
  const remaining = new Set(Object.keys(receipt.files));
  function verifyDirectory(path, prefix) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (rel === 'product.json') continue;
      const entryPath = join(path, entry.name);
      if (entry.isDirectory()) {
        verifyDirectory(entryPath, rel + '/');
      } else {
        assert(entry.isFile(), `not a regular product file: ${rel}`);
        assert(remaining.delete(rel), `unlisted product file: ${rel}`);
        const pin = receipt.files[rel];
        const bytes = readFileSync(entryPath);
        assert.equal(bytes.length, pin.bytes, `size mismatch: ${rel}`);
        assert.equal(sha256(bytes), pin.sha256, `sha256 mismatch: ${rel}`);
      }
    }
  }
  verifyDirectory(dir, '');
  assert.equal(remaining.size, 0, `missing packaged file: ${remaining.values().next().value}`);
  return receipt;
}

export function buildInactiveUploadArgs(productDir, source, productSha256) {
  return [
    join(root, 'node_modules/wrangler/bin/wrangler.js'),
    'versions', 'upload',
    join(productDir, 'worker/worker.js'),
    '--config', join(productDir, 'source/site-worker/production.wrangler.toml'),
    '--env', '',
    '--assets', join(productDir, 'dist'),
    '--no-bundle',
    '--tag', source,
    '--message', inactiveMessage(productSha256),
  ];
}

export async function runInactiveUpload(grant, enrollment, io) {
  const before = await io.observeLive();
  assertRoutesAndDomain(before.routes, before.domains);
  assertSingle100Deployment(before.siteDeployments, grant.fromSiteVersion, grant.fromSiteDeployment);
  const receipt = io.verifyProduct(grant.productSha256, grant.source, enrollment);
  const uploadedVersionId = await io.uploadInactiveVersion(receipt);
  assert.match(uploadedVersionId ?? '', uuidRe, 'upload did not return a valid version UUID');
  assert.notEqual(uploadedVersionId, grant.fromSiteVersion, 'uploaded version UUID matches baseline');
  const after = await io.observeLive();
  assertSingle100Deployment(after.siteDeployments, grant.fromSiteVersion, grant.fromSiteDeployment);
  assertRoutesAndDomain(after.routes, after.domains);
  return {
    operation: 'upload-v2-inactive',
    source: grant.source,
    productSha256: grant.productSha256,
    inactiveVersionId: uploadedVersionId,
    unchangedLiveSite: { version: grant.fromSiteVersion, deployment: grant.fromSiteDeployment },
  };
}

function verifyTransitionReceipt(raw, expectedSha256, operation) {
  assert.equal(sha256(raw), expectedSha256, `${operation} receipt digest mismatch`);
  const receipt = JSON.parse(raw);
  assert.equal(receipt.operation, operation, 'unexpected transition receipt operation');
  assert.match(receipt.source ?? '', hex40, 'transition receipt source SHA required');
  return receipt;
}

async function deployAndRecord(grant, io, message) {
  const deployment = await io.deploySite100(grant.targetVersionId, message);
  assert.match(deployment?.id ?? '', uuidRe, 'deployment did not return valid deployment UUID');
  await io.recordDeploymentAck({
    operation: grant.operation,
    source: grant.source,
    fromSiteVersion: grant.fromSiteVersion,
    fromSiteDeployment: grant.fromSiteDeployment,
    targetVersionId: grant.targetVersionId,
    deployment,
  });
  return deployment.id;
}

export async function runForwardActivation(grant, enrollment, io) {
  const recovery = enrollment.recovery.site;
  assert.equal(grant.fromSiteVersion, recovery.version, 'forward activation must originate from enrolled recovery Site version');
  const upload = verifyTransitionReceipt(io.readUploadReceipt(), grant.uploadReceiptSha256, 'upload-v2-inactive');
  assert.equal(upload.source, grant.source, 'upload receipt source SHA mismatch');
  assert.equal(upload.inactiveVersionId, grant.targetVersionId, 'target does not match receipt inactive version');
  assert.deepEqual(upload.unchangedLiveSite, recovery, 'upload receipt recovery Site mismatch');
  assert.match(upload.productSha256 ?? '', hex64, 'upload receipt product SHA-256 required');
  if (grant.fromSiteDeployment !== recovery.deployment) {
    const rollback = verifyTransitionReceipt(io.readRollbackReceipt(), grant.rollbackReceiptSha256, 'restore-v1-rollback');
    assert.deepEqual(rollback.restoredSite, { version: recovery.version, deployment: grant.fromSiteDeployment },
      'rollback receipt restored Site does not match requested starting deployment');
  }
  const target = await io.observeTargetVersion(grant.targetVersionId);
  assert.equal(target?.id, upload.inactiveVersionId, 'target version ID mismatch');
  assert.equal(target.annotations?.['workers/tag'], upload.source, 'target version tag mismatch');
  assert.equal(target.annotations?.['workers/message'], inactiveMessage(upload.productSha256), 'target version message mismatch');
  const before = await io.observeLive();
  assertRoutesAndDomain(before.routes, before.domains);
  assertSingle100Deployment(before.siteDeployments, grant.fromSiteVersion, grant.fromSiteDeployment);
  assertSingle100Deployment(before.incidentDeployments, grant.requiredReceiverVersion);
  assert.equal(before.incidentModuleSha256, enrollment.receiverModuleSha256,
    'active incident receiver module SHA-256 does not match enrolled dual-build receiver');
  const deployment = await deployAndRecord(grant, io, `v2-forward:${grant.source.slice(0, 12)}`);
  const after = await io.observeLive();
  assertSingle100Deployment(after.siteDeployments, grant.targetVersionId, deployment);
  assertRoutesAndDomain(after.routes, after.domains);
  await io.verifyPublicReadback();
  return {
    operation: 'activate-v2-forward',
    source: grant.source,
    activeSite: { version: grant.targetVersionId, deployment },
    recoverySite: recovery,
    activeReceiverVersion: grant.requiredReceiverVersion,
  };
}

export async function runSiteRollback(grant, enrollment, io) {
  assert.equal(grant.targetVersionId, enrollment.recovery.site.version, 'rollback must target the enrolled recovery Site version');
  const before = await io.observeLive();
  assertRoutesAndDomain(before.routes, before.domains);
  assertSingle100Deployment(before.siteDeployments, grant.fromSiteVersion, grant.fromSiteDeployment);
  const receiverBefore = before.incidentDeployments[0];
  assert(receiverBefore?.id, 'missing live incident receiver deployment before rollback');
  const deployment = await deployAndRecord(grant, io, `v1-rollback:${grant.source.slice(0, 12)}`);
  const after = await io.observeLive();
  assertSingle100Deployment(after.siteDeployments, enrollment.recovery.site.version, deployment);
  assertRoutesAndDomain(after.routes, after.domains);
  // Site rollback must leave the compatible incident receiver active until open tabs drain
  // and receiver-restore-guard.mjs confirms incompatible_outbox = 0.
  assert.equal(after.incidentDeployments[0]?.id, receiverBefore.id, 'Site rollback must not mutate incident receiver');
  assert.deepEqual(after.incidentDeployments[0]?.versions, receiverBefore.versions, 'Site rollback must not change incident receiver version');
  await io.verifyPublicReadback();
  return {
    operation: 'restore-v1-rollback',
    source: grant.source,
    restoredSite: { version: enrollment.recovery.site.version, deployment },
    preservedReceiverDeployment: receiverBefore.id,
    nextReceiverRestoreGuard: 'node production-incidents/receiver-restore-guard.mjs sql',
  };
}

async function cfRequest(token, method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  const json = await res.json();
  if (!res.ok || json.success !== true) {
    throw new Error(`Cloudflare API ${method} ${path} failed: HTTP ${res.status}`);
  }
  return json.result;
}

export async function observeCloudflareLive(readToken, zoneId) {
  const [siteDeps, incidentDeps, routes, domains] = await Promise.all([
    cfRequest(readToken, 'GET', `/accounts/${accountId}/workers/scripts/${siteWorker}/deployments?per_page=1`),
    cfRequest(readToken, 'GET', `/accounts/${accountId}/workers/scripts/${incidentWorker}/deployments?per_page=1`),
    cfRequest(readToken, 'GET', `/zones/${zoneId}/workers/routes`),
    cfRequest(readToken, 'GET', `/accounts/${accountId}/workers/domains?service=${siteWorker}`),
  ]);
  const incidentDeployments = incidentDeps.deployments ?? incidentDeps;
  const activeIncidentVersion = incidentDeployments[0]?.versions?.[0]?.version_id;
  let incidentModuleSha256 = null;
  if (activeIncidentVersion && uuidRe.test(activeIncidentVersion)) {
    const ver = await cfRequest(readToken, 'GET',
      `/accounts/${accountId}/workers/workers/${incidentWorker}/versions/${activeIncidentVersion}?include=modules`);
    assert.equal(ver.id, activeIncidentVersion, 'incident receiver version ID mismatch');
    const mod = ver.modules?.find(m => m.name === 'worker.js');
    if (mod?.content_base64) incidentModuleSha256 = sha256(Buffer.from(mod.content_base64, 'base64'));
  }
  return {
    siteDeployments: siteDeps.deployments ?? siteDeps,
    incidentDeployments,
    incidentModuleSha256,
    routes,
    domains,
  };
}

async function verifyPublicSiteReadback() {
  for (const path of ['/', '/en/', '/ja/', '/api/stats']) {
    const res = await fetch(`https://nikkecollection.com${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'cache-control': 'no-cache' },
    });
    assert.equal(res.status, 200, `public readback failed for ${path}: HTTP ${res.status}`);
  }
}

async function main() {
  const mode = process.argv[2];
  const env = process.env;
  assertExactMainV2Context(env, mode);
  const { bytes, enrollment, oldBytes } = loadContract();
  requireReviewedSuccessorBytes(bytes, env.GITHUB_REPOSITORY, env.GITHUB_SHA, env.ROOT_B_STATS_SOURCE_APPROVAL_SHA256);
  const identity = await assertServiceH14Build(root);
  checkEnrollment(enrollment, oldBytes, identity);
  checkSourceInventories(enrollment);

  const outDir = resolve(env.RUNNER_TEMP, 'v2-promote-receipt');
  mkdirSync(outDir, { recursive: true });

  if (mode === 'prepare-v2-product') {
    assert(!env.CLOUDFLARE_API_TOKEN && !env.CLOUDFLARE_ACCOUNT_ID, 'prepare-v2-product must not receive Cloudflare secrets');
    const priorForwardDir = resolve(env.RUNNER_TEMP, 'prior-forward');
    const out = execFileSync(process.execPath, ['scripts/build-root-candidate.mjs', '--production-b-stats', priorForwardDir], {
      cwd: root,
      encoding: 'utf8',
    });
    const lastLine = out.trim().split('\n').at(-1);
    const built = JSON.parse(lastLine);
    verifyProductReceipt(built.product, built.productSha256, env.GITHUB_SHA, enrollment);
    const handoff = {
      profile: 'production-b-stats-v2-handoff',
      source: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      productSha256: built.productSha256,
      serviceCodeHash: enrollment.receiverBuilds[1],
      recovery: enrollment.recovery,
      uploadAuthorized: false,
    };
    writeFileSync(join(outDir, 'handoff-v2.json'), JSON.stringify(handoff, null, 2) + '\n', { flag: 'wx' });
    writeFileSync(join(outDir, 'product-path.txt'), built.product + '\n', { flag: 'wx' });
    console.log(JSON.stringify(handoff));
    return;
  }

  const grant = parseV2TransitionGrant(env.ROOT_B_STATS_V2_TRANSITION, mode, env.GITHUB_SHA, enrollment);
  const readToken = env.CLOUDFLARE_ROOT_CONTROL_READ_TOKEN;
  const writeToken = env.CLOUDFLARE_API_TOKEN;
  const zoneId = env.CLOUDFLARE_ZONE_ID;
  assert(readToken && writeToken && zoneId, 'Scoped Cloudflare read/write tokens and zone ID required');
  assert.notEqual(readToken, writeToken, 'Dedicated read and write Cloudflare tokens required');
  assert.equal(env.CLOUDFLARE_ACCOUNT_ID, accountId, 'Unapproved Cloudflare account ID');

  const io = {
    observeLive: () => observeCloudflareLive(readToken, zoneId),
    readUploadReceipt: () => readFileSync(resolve(env.RUNNER_TEMP, 'v2-upload-receipt/upload-v2-inactive-receipt.json')),
    readRollbackReceipt: () => readFileSync(resolve(env.RUNNER_TEMP, 'v2-rollback-receipt/restore-v1-rollback-receipt.json')),
    observeTargetVersion: versionId => cfRequest(readToken, 'GET',
      `/accounts/${accountId}/workers/workers/${siteWorker}/versions/${versionId}`),
    verifyProduct: (sha, src, enr) => verifyProductReceipt(resolve(env.RUNNER_TEMP, 'v2-product'), sha, src, enr),
    uploadInactiveVersion: () => {
      const productDir = resolve(env.RUNNER_TEMP, 'v2-product');
      const raw = execFileSync(process.execPath, buildInactiveUploadArgs(productDir, env.GITHUB_SHA, grant.productSha256), {
        cwd: productDir,
        encoding: 'utf8',
        env: {
          PATH: env.PATH,
          HOME: env.HOME,
          CLOUDFLARE_API_TOKEN: writeToken,
          CLOUDFLARE_ACCOUNT_ID: accountId,
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_SEND_ERROR_REPORTS: 'false',
        },
      });
      const match = raw.match(/Worker Version ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      assert(match, 'Could not parse uploaded Worker Version ID');
      return match[1];
    },
    deploySite100: (versionId, message) => cfRequest(writeToken, 'POST',
      `/accounts/${accountId}/workers/scripts/${siteWorker}/deployments`,
      { strategy: 'percentage', versions: [{ version_id: versionId, percentage: 100 }], annotations: { 'workers/message': message } }),
    recordDeploymentAck: ack => {
      writeFileSync(join(outDir, `${mode}-ack.json`), JSON.stringify(ack, null, 2) + '\n', { flag: 'wx', flush: true });
      appendFileSync(env.GITHUB_OUTPUT, 'deployment_acknowledged=true\n');
    },
    verifyPublicReadback: verifyPublicSiteReadback,
  };

  let result;
  if (mode === 'upload-v2-inactive') result = await runInactiveUpload(grant, enrollment, io);
  else if (mode === 'activate-v2-forward') result = await runForwardActivation(grant, enrollment, io);
  else if (mode === 'restore-v1-rollback') result = await runSiteRollback(grant, enrollment, io);
  writeFileSync(join(outDir, `${mode}-receipt.json`), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
