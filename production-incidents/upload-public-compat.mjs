// Owner CLI. The only provider mutation in this module is one deploy=false version creation.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {userInfo} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {control, schedule, script, target} from '../scripts/ci/incident-canary-control.mjs';
import {routePath} from '../scripts/ci/incident-activation-control.mjs';
import {policy} from '../scripts/ci/incident-owner.mjs';
import {beforeIds, privateInput, publicBindings, uploadReadbacks} from '../scripts/ci/incident-owner-upload-only.mjs';
import {account, activeTokenId, client, db, digest, name, noPreviews, root, versionId, workers, zone} from '../scripts/ci/incident-provider.mjs';
import {api, gh, graphEnv, numeric, owner, protectedEnv, repo} from '../scripts/ci/incident-receipt.mjs';
import {original} from '../scripts/ci/incident-recovery-id.mjs';
import {checkOwnerDirectory, checkUndoVersion, layoutU, stageU, stageUPredecessor, undoU} from '../scripts/ci/incident-stage-u-evidence.mjs';
import {checkEnrollment, checkReceiverModule, checkSourceInventories, requireReviewedSuccessorBytes} from '../scripts/ci/stats-successor-source.mjs';
import {assertServiceH14Build} from '../scripts/service-h14-integrity.ts';
import enrollment from '../site-worker/production-b-stats-successor-v2.json' with {type:'json'};

const checkout = resolve(import.meta.dirname, '..');
const contract = 'site-worker/production-b-stats-successor-v2.json';
const known = [...beforeIds, stageUPredecessor, stageU.version, layoutU.version, undoU.version].sort();
const secrets = ['ADMIN_ID', 'BOT_TOKEN'];
const deployed = version_id => [{version_id, percentage:100}];
const preview = 'collection-kit-site-preview-k1r2', site = 'collection-kit-site-production';
const previewFrom = {version:'f7cb7d86-3c87-4c1d-bc85-1174a4a4973e', deployment:'404a4bd5-1f47-4ce2-8207-da755b86b6a3'};
const enrolledRoutes = [
  ['674a9ab856994fd1ab616255c8e27977', '/api/recalculation-incident', name],
  ['863270c636c945b8b788c329c9762f50', '/preview/*', preview],
  ['483199a1890b4fb696b38d53b6d63e3c', '/api/calendar', 'collection-kit-conditional-production'],
  ['85e95eb76fd94eeba4531b7b26caa11c', '/api/joint-supply/v2', 'collection-kit-conditional-production'],
];
const cronCreated = '2026-11-29T09:59:13.54988Z';
const oneHour = until => assert(Number.isSafeInteger(until) && Date.now() < until*1000 && until*1000 <= Date.now()+3600000, 'outside owner window');
const varValue = (key, ...scope) => gh('variable', 'get', key, '--repo', repo, ...scope);
const required = new Map([
  ['Reproduce sealed B and Undo recovery contracts', ['Verify sealed operational policies, pair preparation and Undo upload boundary']],
  ['Site source prerequisites', ['Authenticate the signed protected main tip', 'Verify B receiver admission, delivery and two-direction recovery on isolated D1', 'Build and check the exact inactive receiver module', 'Select the source profile from exact bytes, never a dispatch flag']],
  ['Production root source (no publication)', ['Build source-only root with the isolated pin, never the enrolled key']],
  ['Site source verification', ['Require the complete applicable source lane']],
]);

export function reviewedRun(head, runId, query) {
  assert.match(head, /^[a-f0-9]{40}$/); assert.match(runId, numeric);
  const branch = query('branches/main');
  assert(branch.name === 'main' && branch.protected === true && branch.commit.sha === head && branch.commit.commit.verification.verified === true, 'not the signed protected main tip');
  const pr = query('pulls/103');
  assert(pr.number === 103 && pr.merged === true && pr.draft === false && pr.merge_commit_sha === head && pr.base.ref === 'main' && pr.base.repo.id === 1229775730, 'not the exact merged PR');
  const r = query(`actions/runs/${runId}`);
  assert(String(r.id) === runId && r.repository.id === 1229775730 && r.head_repository.id === 1229775730 && r.repository.full_name === repo && r.head_repository.full_name === repo && r.head_sha === head && r.head_branch === 'main' && r.path === '.github/workflows/site-source-verify.yml' && r.status === 'completed' && r.conclusion === 'success', 'not an exact successful source run');
  assert(r.event === 'push' || (r.event === 'workflow_dispatch' && r.actor.id === owner && r.triggering_actor.id === owner), 'not the authenticated protected-main run');
  assert(Number.isSafeInteger(r.run_attempt) && r.run_attempt > 0);
  const list = query(`actions/runs/${runId}/attempts/${r.run_attempt}/jobs?per_page=100`);
  assert.equal(list.total_count, required.size); assert.equal(list.jobs.length, required.size);
  for (const [job, steps] of required) {
    const j = list.jobs.find(j => j.name === job);
    assert(j && j.run_id === r.id && j.head_sha === head && j.status === 'completed' && j.conclusion === 'success' && steps.every(step => j.steps.some(s => s.name === step && s.conclusion === 'success')), `missing successful ${job}`);
  }
  return {head, run:r.id, attempt:r.run_attempt, event:r.event};
}

function sourceProof(head, runId, bytes) {
  const git = (...args) => execFileSync('git', args, {cwd:checkout, stdio:['ignore','pipe','pipe']});
  assert.equal(git('rev-parse','HEAD').toString().trim(), head);
  assert.equal(git('status','--porcelain','--untracked-files=all').length, 0, 'dirty owner checkout');
  assert.deepEqual(bytes, git('show', `HEAD:${contract}`));
  assert.equal(JSON.parse(gh('api','user')).id, owner);
  const evidence = reviewedRun(head, runId, api);
  const pin = varValue('ROOT_B_STATS_SOURCE_APPROVAL_SHA256');
  requireReviewedSuccessorBytes(bytes, repo, head, pin);
  protectedEnv(graphEnv);
  return {...evidence, sourceReview:pin, contract:digest(bytes)};
}

async function credentialProof(editor, management, read, until) {
  const [editorId, policyReader, graphReader, catalog] = await Promise.all([
    activeTokenId(editor), activeTokenId(management), activeTokenId(read), management(root+'/tokens/permission_groups'),
  ]);
  assert.equal(new Set([editorId, policyReader, graphReader]).size, 3);
  assert.equal(graphReader, varValue('INCIDENT_GRAPH_TOKEN_ID', '--env', graphEnv));
  assert(Array.isArray(catalog) && catalog.every(g => typeof g.id === 'string' && g.id && typeof g.name === 'string' && g.name));
  const roles = new Map(catalog.map(g => [g.id, g.name])); assert.equal(roles.size, catalog.length);
  const [m, e, g] = await Promise.all([policyReader, editorId, graphReader].map(id => management(`${root}/tokens/${id}`)));
  const [p] = m.policies;
  assert(m.id === policyReader && m.status === 'active' && m.policies.length === 1 && p.effect === 'allow' && p.permission_groups.length === 1 && roles.get(p.permission_groups[0].id) === 'Account API Tokens Read');
  assert.deepEqual(p.resources, {['com.cloudflare.api.account.'+account]:'*'});
  policy(e, editorId, roles, original.workerId); policy(g, graphReader, roles);
  const issued = Date.parse(e.issued_on), expires = Date.parse(e.expires_on);
  assert(issued <= Date.now() && expires >= until*1000 && expires-issued <= 86400000, 'expected an active bounded Worker-specific Editor');
  await checkUndoVersion(editor, undoU.build);
  return {editorId, policyReader, graphReader, expires};
}

// All observations below use credentialed GET only. Do not contact the Discord API or query D1.
async function unchangedControls(read) {
  assert.deepEqual(await control(read), {...enrollment.recovery.receiver, crons:[schedule]});
  await checkUndoVersion(read, undoU.build);
  await noPreviews(read, original.workerId);
  assert.deepEqual(await read(`${workers}/domains?service=${name}`), []);
  const database = await read(`${root}/d1/database/${db}`); assert(database.uuid === db && database.name === name);
  return publicTopology(read);
}
export async function publicTopology(read) {
  const {schedules} = await read(`${script}/schedules`), [cron] = schedules;
  assert(schedules.length === 1 && cron.cron === schedule && cron.created_on === cronCreated && cron.modified_on === cronCreated, 'cron changed');
  const routes = await read(routePath);
  assert(routes.length === enrolledRoutes.length && enrolledRoutes.every(([id,path,worker]) => routes.some(r => r.id === id && r.pattern === 'nikkecollection.com'+path && r.script === worker && r.request_limit_fail_open === false)), 'route inventory changed');
  const domains = await read(`${workers}/domains?service=${site}`), [domain] = domains;
  assert(domains.length === 1 && domain.id === 'bf3b709dde5e825ad1c0a007c190298d01b12449' &&
    domain.hostname === 'nikkecollection.com' && domain.zone_id === zone && domain.service === site &&
    domain.environment === 'production' && domain.enabled === true && domain.previews_enabled === false, 'Site domain changed');
  for (const [worker,from] of [[site,enrollment.recovery.site],[preview,previewFrom]]) {
    const {deployments} = await read(`${workers}/scripts/${worker}/deployments?per_page=1`);
    assert(deployments.length === 1 && deployments[0].id === from.deployment, 'Site/preview deployment changed');
    assert.deepEqual(deployments[0].versions, deployed(from.version));
  }
  const {deployments} = await read(`${script}/deployments?per_page=100`);
  assert.equal(deployments[0].id, enrollment.recovery.receiver.deployment);
  assert.deepEqual(deployments[0].versions, deployed(undoU.version));
  return {domain:domain.id, receiver:enrollment.recovery.receiver, site:enrollment.recovery.site, preview:previewFrom,
    deployments:deployments.map(({id,versions}) => ({id,versions})), routes:enrolledRoutes, cron:{cron:schedule,created_on:cronCreated,modified_on:cronCreated}};
}

export function inactiveVersionBody(bytes) {
  checkReceiverModule(bytes, enrollment);
  return {main_module:'worker.js', compatibility_date:'2026-08-14', compatibility_flags:[],
    bindings:[...publicBindings(undoU.build), ...secrets.map(name => ({name, type:'inherit', version_id:undoU.version}))],
    modules:[{name:'worker.js', content_type:'application/javascript+module', content_base64:bytes.toString('base64')}]};
}
function syncDir(path) { const fd = openSync(path,'r'); try {fsyncSync(fd);} finally {closeSync(fd);} }
function record(dir, name, value) {
  writeFileSync(join(dir,name), JSON.stringify(value)+'\n', {flag:'wx',mode:0o600,flush:true}); syncDir(dir);
}

// The journal cannot create a version by itself. A lost ACK, late readback or crashed process
// leaves the fixed slot spent; no inventory observation substitutes for the returned UUID.
export async function spendOnce(slot, scope, submit, validateVersion, verifyUnchanged) {
  oneHour(scope.until);
  mkdirSync(slot, {mode:0o700}); syncDir(dirname(slot)); checkOwnerDirectory(slot);
  record(slot, 'intent.json', scope);
  let id;
  try {
    oneHour(scope.until);
    const response = await submit(); assert(response.ok);
    const ack = await response.json();
    assert(ack.success === true && [ack.errors,ack.messages].every(x => x === null || Array.isArray(x) && !x.length));
    id = ack.result.id; assert.match(id, versionId); assert(!known.includes(id));
    record(slot, 'ack.json', {id, module:scope.module, predecessor:undoU.version});
    await validateVersion(id);
  } finally { await verifyUnchanged(); }
  const result = {state:'verified-inactive-only', id, scope, verifiedAt:Date.now(), activationAuthorized:false};
  record(slot, 'verified.json', result); return result;
}

async function main([mode, file, runId, end, ...extra]) {
  assert(['preflight','upload'].includes(mode) && basename(file) === 'worker.js' && numeric.test(runId) && /^\d{10}$/.test(end) && !extra.length && !process.env.CI && !process.env.GITHUB_ACTIONS && !process.stdin.isTTY);
  assert.equal(process.versions.node,'26.14.0'); assert.equal(realpathSync(process.cwd()),checkout);
  const until = Number(end); oneHour(until);
  const slot = join(userInfo().homedir, '.incident-public-compat-upload-'+original.workerId);
  assert.equal(lstatSync(slot,{throwIfNoEntry:false}), undefined, 'one-shot already consumed');
  const fd = openSync(file, constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK); let bytes;
  try { const st = fstatSync(fd); assert(st.isFile() && st.size > 0 && st.size < 512*1024); bytes = readFileSync(fd); }
  finally { closeSync(fd); }
  const body = inactiveVersionBody(bytes), raw = readFileSync(join(checkout,contract));
  assert.deepEqual(JSON.parse(raw),enrollment);
  checkEnrollment(enrollment,readFileSync(join(checkout,'site-worker/production-root-release-v1.json')),await assertServiceH14Build(checkout));
  checkSourceInventories(enrollment);
  const head = execFileSync('git',['rev-parse','HEAD'],{cwd:checkout,encoding:'utf8'}).trim();
  const source = sourceProof(head,runId,raw);
  const token = privateInput(0), editor = client(token), management = client(privateInput(3)), graph = client(privateInput(4));
  const credentials = await credentialProof(editor, management, graph, until);
  const {inventory, exact} = uploadReadbacks(graph);
  const before = await unchangedControls(graph);
  assert.deepEqual(await inventory(),known, 'unexpected pre-upload version inventory');
  const scope = {operation:'b-stats-public-compat-inactive-only', account, worker:original.workerId, donor:undoU.version,
    module:enrollment.receiverModuleSha256, bindings:undoU.bindingsSha256, source, credentials, before, until};
  oneHour(until);
  if (mode === 'preflight') return {state:'preflight-only', scope, uploadAttempted:false};
  // Recheck authority and live controls immediately before consuming the single slot. An
  // exclusive owner change window is necessary: the provider has no cross-endpoint CAS.
  assert.deepEqual(sourceProof(head,runId,raw),source);
  assert.deepEqual(await credentialProof(editor,management,graph,until),credentials);
  const verifyUnchanged = async () => assert.deepEqual(await unchangedControls(graph),before);
  await verifyUnchanged(); assert.deepEqual(await inventory(),known);
  return spendOnce(slot,scope,() => fetch('https://api.cloudflare.com/client/v4'+target+'/versions?deploy=false', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(15000), headers:{authorization:'Bearer '+token,'content-type':'application/json'}, body:JSON.stringify(body),
  }), async id => {
    await exact(id,enrollment.receiverModuleSha256,secrets,'worker.js',publicBindings(undoU.build));
    assert.deepEqual(await inventory(),[...known,id].sort(), 'expected only the acknowledged new version');
  }, verifyUnchanged);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {console.log(JSON.stringify(await main(process.argv.slice(2))));}
  catch {console.error('Stopped: source, credential, controls or receipt not verified. Keep the original journal; use authenticated reads only, never replay an ambiguous upload.'); process.exitCode = 1;}
}
