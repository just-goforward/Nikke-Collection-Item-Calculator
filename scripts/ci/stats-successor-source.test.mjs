import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SERVICE_H14_BUILD } from '../../src/serviceH14/generated/build.ts';
import { checkEnrollment, checkReceiverModule, checkRootAssets, checkSourceInventories, sourceLane } from './stats-successor-source.mjs';

const file = name => readFileSync(new URL(`../../${name}`, import.meta.url));
const raw = file('site-worker/production-b-stats-successor-v2.json'), enrolled = JSON.parse(raw);
const old = file('site-worker/production-root-release-v1.json');
const check = (next, original = old, identity = SERVICE_H14_BUILD) => checkEnrollment(next, original, identity);
const sha = bytes => hash('sha256', bytes);

test('v2 enrolls the observed recovery deployments and exactly two builds without changing historical custody', () => {
  check(enrolled); checkSourceInventories(enrolled);
  assert.throws(() => check(enrolled, Buffer.concat([old, Buffer.from('\n')])));
  for (const mutate of [
    n => { n.historicalSource = '1'.repeat(40); }, n => { n.historicalEnrollmentSha256 = sha(raw); },
    n => n.receiverBuilds.reverse(), n => n.receiverBuilds.push('1'.repeat(64)), n => { n.receiverBuilds[1] = '1'.repeat(64); },
    n => { n.recovery.site.version = JSON.parse(old).priorSiteVersion; }, n => { n.recovery.site.deployment = n.recovery.receiver.deployment; },
    n => { n.recovery.receiver.version = n.recovery.site.version; }, n => { n.recovery.receiver.deployment = n.recovery.site.deployment; },
    n => { n.receiverModuleSha256 = '924bc0aa4ddb4c37351b4551c2d55696c5d0c50e14bef355d605a4af4109ed17'; },
    n => { n.publicationApproved = true; }, n => { n.activationAuthorized = true; },
    ...['nativeSourceHash', 'nativeWasmSha256', 'currentForecastSha256', 'conditionalTargetSha256', 'operationalSourceSetSha256'].map(key => n => { n[key] = 'f'.repeat(64); }),
  ]) {
    const next = structuredClone(enrolled); mutate(next); assert.throws(() => check(next));
  }
  for (const field of ['codeHash', 'exactWasmHash', 'nativeSourceHash'])
    assert.throws(() => check(enrolled, old, { ...SERVICE_H14_BUILD, [field]: 'f'.repeat(64) }));
  assert.throws(() => check(enrolled, old, { ...SERVICE_H14_BUILD, codeHash: enrolled.receiverBuilds[0] }));
});

test('artifact check consumes actual module bytes, never a digest string or source metadata', () => {
  for (const input of [Buffer.alloc(0), raw, Buffer.from(enrolled.receiverModuleSha256), file('production-incidents/worker.ts')])
    assert.throws(() => checkReceiverModule(input, enrolled), /built receiver differs/);
});

test('isolated product receipt cannot claim the production key, wrong native identity, or release authority', () => {
  const target = JSON.parse(file('scripts/root-conditional-target.json')), forecast = JSON.parse(file('site-worker/production-forecast.proposed.json'));
  const receipt = { status: 'ISOLATED_LOCAL_ROOT_CANDIDATE', productionDeployable: false, scope: '/', environment: 'production', policy: SERVICE_H14_BUILD.policy,
    serviceCodeHash: SERVICE_H14_BUILD.codeHash, nativeSourceHash: SERVICE_H14_BUILD.nativeSourceHash, nativeWasmSha256: SERVICE_H14_BUILD.exactWasmHash,
    currentOnly: { read: '/api/forecast', keyId: forecast.keyId, publicKeyBase64: forecast.publicKeyBase64 },
    conditionalJoint: { read: target.read, domain: target.domain, keyId: target.keyId, publicKeyBase64: target.isolatedCandidatePublicKeyBase64, enrolled: false } };
  for (const patch of [{ serviceCodeHash: enrolled.receiverBuilds[0] }, { productionDeployable: true }, { nativeWasmSha256: sha(raw) },
    { currentOnly: { ...receipt.currentOnly, read: '/preview/api/forecast' } },
    { conditionalJoint: { ...receipt.conditionalJoint, publicKeyBase64: JSON.parse(old).publicKeyBase64 } },
    { conditionalJoint: { ...receipt.conditionalJoint, enrolled: true } }])
    assert.throws(() => checkRootAssets({ ...receipt, ...patch }, enrolled), { code: 'ERR_ASSERTION' });
});

test('PR proof cannot become protected-main review; actual main and original enrollment bytes are independently bound', () => {
  // Fictional SHA and local unit values, not a review code for a real commit.
  const repo = 'just-goforward/Nikke-Collection-Item-Calculator', id = '1'.repeat(40);
  const context = { GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: '1229775730', GITHUB_SHA: id,
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_REF_PROTECTED: 'true', GITHUB_WORKFLOW_SHA: id,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/site-source-verify.yml@refs/heads/main` };
  const pr = { ...context, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/103/merge', GITHUB_BASE_REF: 'main' };
  const pin = sha(JSON.stringify(['production-b-stats-source-review-v2', repo, id, sha(raw)]));
  assert.equal(sourceLane(raw, pr), 'b-stats-review-only');
  assert.equal(sourceLane(raw, { ...pr, ROOT_B_STATS_SOURCE_APPROVAL_SHA256: pin }), 'b-stats-review-only');
  assert.throws(() => sourceLane(raw, { ...pr, GITHUB_BASE_REF: 'dev' }));
  assert.throws(() => sourceLane(raw, context), /independent exact-main/);
  const reviewed = { ...context, ROOT_B_STATS_SOURCE_APPROVAL_SHA256: pin };
  for (const event of ['push', 'workflow_dispatch']) assert.equal(sourceLane(raw, { ...reviewed, GITHUB_EVENT_NAME: event }), 'b-stats-reviewed-source');
  assert.throws(() => sourceLane(Buffer.concat([raw, Buffer.from(' ')]), reviewed));
  for (const patch of [{ GITHUB_SHA: '2'.repeat(40), GITHUB_WORKFLOW_SHA: '2'.repeat(40) }, { GITHUB_REF_PROTECTED: 'false' },
    { GITHUB_WORKFLOW_SHA: '2'.repeat(40) }, { GITHUB_REPOSITORY_ID: '22' }, { GITHUB_REPOSITORY: 'fork/other' },
    { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/site-worker-promote.yml@refs/heads/main` },
    { GITHUB_REF: 'refs/heads/dev' }, { GITHUB_EVENT_NAME: 'pull_request_target' }, { ROOT_B_STATS_SOURCE_APPROVAL_SHA256: sha(raw) },
    { ROOT_B_STATS_SOURCE_APPROVAL_SHA256: sha(JSON.stringify(['production-root-source-review-v1', repo, id, sha(old)])) }])
    assert.throws(() => sourceLane(raw, { ...reviewed, ...patch }));
});
