// Read-only enrollment of the B statistics successor. This is not a v1 Stage U receipt or a release grant.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deployedBuild, candidateBuild } from '../../production-incidents/public-compat-builds.ts';
import { undoU } from './incident-stage-u-evidence.mjs';

const root = resolve(import.meta.dirname, '../..');
const contract = 'site-worker/production-b-stats-successor-v2.json';
const predecessor = 'site-worker/production-root-release-v1.json';
const repo = 'just-goforward/Nikke-Collection-Item-Calculator';
const sha = bytes => hash('sha256', bytes);
const read = name => readFileSync(join(root, name));
const currentForecast = 'site-worker/production-forecast.proposed.json';
const conditionalTarget = 'scripts/root-conditional-target.json';
const policy = 'adaptive-next-batch-balanced-v1';
const candidateModule = '9943f245ecac021d7610bd1b0f2894054fc4da45ff71b14681be87749b975366';

// These are the live FROM targets, not v1's pre-B Site version or its inert incident deployment.
const recovery = {
  site: { version: '35859c4b-e095-4612-a84e-aa8c34dab53d', deployment: 'b446527c-1e6d-4a2b-bef2-571cc976c81d' },
  receiver: { version: 'aa8a110e-05ac-48c6-811e-fad5f510c307', deployment: '77b3e5ef-95c4-4608-bb9d-85ef266de958' },
};
const supported = ['670227ca951c6390ec4bfc94705f645378720de51edab254bafa3e5ec3a5f951',
  '3d69a828608758079ebd131ef46ec16122a918edf86ccf67b61b609c2c55ec96'];
const native = {
  nativeSourceHash: '77cb3aa74845b709286b0472a08e326834d7bd10db369ce99d79ad54ffe27b87',
  nativeWasmSha256: '1fa8a07f9fee6523c12449b920ff3579e02181c22f01b89f9bceba3781355365',
};

export function checkEnrollment(enrollment, oldBytes, identity) {
  assert.deepEqual([deployedBuild, candidateBuild], supported, 'unexpected receiver compatibility window');
  assert.equal(undoU.version, recovery.receiver.version);
  assert.equal(undoU.build, supported[0]);
  assert.equal(undoU.contract, sha(oldBytes), 'historical Stage U enrollment bytes changed');
  const old = JSON.parse(oldBytes);
  assert.equal(old.serviceCodeHash, undoU.build);
  const target = JSON.parse(read(conditionalTarget));
  for (const key of ['read', 'keyId', 'domain']) assert.equal(target[key], old[key]);
  assert.equal(target.enrolledPublicKeyBase64, null);
  assert.notEqual(target.isolatedCandidatePublicKeyBase64, old.publicKeyBase64);
  assert.deepEqual(enrollment, {
    profile: 'production-b-stats-successor-v2',
    historicalSource: '3d5786ff93ac1a56d3a650019f84ef64a41018f9',
    historicalEnrollmentSha256: undoU.contract,
    recovery, receiverBuilds: supported, receiverModuleSha256: candidateModule,
    ...native,
    currentForecastSha256: sha(read(currentForecast)), conditionalTargetSha256: sha(read(conditionalTarget)),
    operationalSourceSetSha256: 'd279b63be17ffbd6fad3709bc3ef067069282df11311607b7395aaa9189437db',
    publicationApproved: false,
  });
  assert.equal(identity.policy, policy);
  assert.equal(identity.codeHash, supported[1], 'successor service code differs');
  assert.equal(identity.nativeSourceHash, native.nativeSourceHash, 'successor native sources differ');
  assert.equal(identity.exactWasmHash, native.nativeWasmSha256, 'successor native WASM differs');
}

// The formal v1 approval inventory applies only to the historical checkout. Bind the actual
// successor bytes of every listed file without updating v1's inventory, cases or reports.
export function checkSourceInventories(enrollment) {
  const bindings = read('e2e/operational-source-bindings.json');
  assert.equal(sha(bindings), '6d56aa9ede1131d4d69897d41710019a9d3d435b093cfc16bcfb7b0ba6ebcc0d');
  const { sources, inventoryDigest } = JSON.parse(bindings);
  assert.equal(sha(read('e2e/operational-inventory.json')), inventoryDigest);
  const fingerprint = paths => sha(JSON.stringify(paths.map(path => [path, sha(read(path))])));
  assert.equal(fingerprint(Object.keys(sources).sort()), enrollment.operationalSourceSetSha256, 'successor operational source set changed');
  const commands = ['incident-activation-control', 'incident-canary-control', 'incident-mobile-successor', 'incident-mobile-successor.test',
    'incident-owner-activate', 'incident-owner-activate.test', 'incident-owner-upload-only', 'incident-owner-upload-only.test',
    'incident-provider', 'incident-receipt', 'incident-stage-u-evidence', 'incident-undo-stage-u', 'incident-undo-stage-u.test',
    'prepare-root-pair', 'prepare-root-pair.test', 'promote-root-pair', 'root-promotion-custody', 'root-promotion-live', 'root-source-profile', 'root-switch-policy'];
  const history = ['worker.ts', 'entry/worker.ts', 'config.mjs', 'sealed-successor.ts', 'schema.sql'].map(f => `production-incidents/${f}`);
  assert.equal(fingerprint([...history, ...commands.map(name => `scripts/ci/${name}.mjs`)]),
    '26725c87a31d0af2bdb29113d55e6ecf3b1402a06bbdeb1b55643fa347c77181', 'historical module or custody source differs from #100');
}

// Caller must separately authenticate the SHA as the signed protected main and obtain
// the independent review pin from the repository, not from the candidate package.
export function requireReviewedSuccessorBytes(bytes, repository, source, independentPin) {
  assert.equal(repository, repo); assert.match(source, /^[0-9a-f]{40}$/);
  const scope = ['production-b-stats-source-review-v2', repository, source, sha(bytes)];
  assert.equal(sha(JSON.stringify(scope)), independentPin, 'independent exact-main successor source review required');
}

export function sourceLane(bytes, env) {
  assert.equal(env.GITHUB_REPOSITORY, repo); assert.equal(env.GITHUB_REPOSITORY_ID, '1229775730');
  assert.match(env.GITHUB_SHA, /^[0-9a-f]{40}$/);
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    assert.equal(env.GITHUB_BASE_REF, 'main'); assert.match(env.GITHUB_REF, /^refs\/pull\/[1-9][0-9]*\/merge$/);
    return 'b-stats-review-only';
  }
  if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/ci/site-source-transition') return 'b-stats-review-only';
  assert(['workflow_dispatch', 'push'].includes(env.GITHUB_EVENT_NAME));
  assert.equal(env.GITHUB_REF, 'refs/heads/main'); assert.equal(env.GITHUB_REF_PROTECTED, 'true');
  assert.equal(env.GITHUB_WORKFLOW_SHA, env.GITHUB_SHA);
  assert.equal(env.GITHUB_WORKFLOW_REF, `${repo}/.github/workflows/site-source-verify.yml@refs/heads/main`);
  requireReviewedSuccessorBytes(bytes, env.GITHUB_REPOSITORY, env.GITHUB_SHA, env.ROOT_B_STATS_SOURCE_APPROVAL_SHA256);
  return 'b-stats-reviewed-source';
}

export function checkReceiverModule(bytes, enrollment) {
  assert.equal(enrollment.receiverModuleSha256, candidateModule, 'unreviewed receiver module pin');
  assert.equal(sha(bytes), enrollment.receiverModuleSha256, 'built receiver differs from enrolled worker.js');
}

export function checkRootAssets(receipt, enrollment) {
  const target = JSON.parse(read(conditionalTarget)), legacy = JSON.parse(read(currentForecast));
  assert.equal(receipt.status, 'ISOLATED_LOCAL_ROOT_CANDIDATE'); assert.equal(receipt.productionDeployable, false);
  assert.equal(receipt.scope, '/'); assert.equal(receipt.environment, 'production'); assert.equal(receipt.policy, policy);
  assert.equal(receipt.serviceCodeHash, enrollment.receiverBuilds[1]);
  assert.equal(receipt.nativeSourceHash, enrollment.nativeSourceHash); assert.equal(receipt.nativeWasmSha256, enrollment.nativeWasmSha256);
  assert.deepEqual(receipt.currentOnly, { read: '/api/forecast', keyId: legacy.keyId, publicKeyBase64: legacy.publicKeyBase64 });
  assert.deepEqual(receipt.conditionalJoint, { read: target.read, domain: target.domain, keyId: target.keyId,
    publicKeyBase64: target.isolatedCandidatePublicKeyBase64, enrolled: false });
  assert.match(receipt.worker, /^assets\/[\w-]+\.js$/);
  assert(Object.hasOwn(receipt.files, '/' + receipt.worker));
  for (const page of ['/index.html', '/en/index.html', '/ja/index.html']) assert(Object.hasOwn(receipt.files, page));
  const wasm = `/wasm/service-fused-h14-${enrollment.nativeWasmSha256}.wasm`;
  assert.equal(receipt.files[wasm]?.sha256, enrollment.nativeWasmSha256);
  // Compare to the physical output, not merely the receipt's self-description.
  const base = join(root, '.artifacts');
  assert.equal(realpathSync(receipt.output), receipt.output);
  assert.equal(receipt.output, join(receipt.run, 'isolated-root'));
  assert.equal(resolve(receipt.run, '..'), base); assert.match(receipt.run.slice(base.length + 1), /^service-h14-run\.[A-Za-z0-9]+$/);
  const seen = new Set();
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), key = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(path, key);
      else {
        assert(entry.isFile(), 'unexpected non-regular artifact');
        const bytes = readFileSync(path);
        assert.deepEqual(receipt.files[key], { bytes: bytes.length, sha256: sha(bytes) }, `isolated root file differs: ${key}`);
        seen.add(key);
      }
    }
  }
  walk(receipt.output, ''); assert.equal(seen.size, Object.keys(receipt.files).length, 'missing isolated root bytes');
}

async function main(args) {
  const bytes = read(contract), enrollment = JSON.parse(bytes);
  if (args.length === 2 && ['--receiver-module', '--root-assets'].includes(args[0])) {
    assert(lstatSync(args[1]).isFile(), 'expected regular artifact file');
    const artifact = readFileSync(args[1]);
    if (args[0] === '--receiver-module') checkReceiverModule(artifact, enrollment);
    else checkRootAssets(JSON.parse(artifact), enrollment);
    return;
  }
  assert.equal(args.length, 0);
  const git = (...argv) => execFileSync('git', argv, { cwd: root });
  assert.equal(git('rev-parse', 'HEAD').toString().trim(), process.env.GITHUB_SHA);
  assert.equal(git('status', '--porcelain', '--untracked-files=all').length, 0, 'clean successor checkout required');
  for (const path of [contract, predecessor]) {
    assert.match(git('ls-tree', 'HEAD', '--', path).toString(), /^100644 blob [0-9a-f]{40}\t/);
    assert.equal(realpathSync(join(root, path)), join(root, path)); assert.deepEqual(read(path), git('show', `HEAD:${path}`));
  }
  const { assertServiceH14Build } = await import('../service-h14-integrity.ts');
  checkEnrollment(enrollment, read(predecessor), await assertServiceH14Build(root));
  checkSourceInventories(enrollment);
  console.log(sourceLane(bytes, process.env));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main(process.argv.slice(2));
