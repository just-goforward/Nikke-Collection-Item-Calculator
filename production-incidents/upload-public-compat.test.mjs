import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {owner, repo} from '../scripts/ci/incident-receipt.mjs';
import {publicBindings} from '../scripts/ci/incident-owner-upload-only.mjs';
import {undoU} from '../scripts/ci/incident-stage-u-evidence.mjs';
import {name, workers, zone} from '../scripts/ci/incident-provider.mjs';
import {script} from '../scripts/ci/incident-canary-control.mjs';
import {routePath} from '../scripts/ci/incident-activation-control.mjs';
import {inactiveVersionBody, publicTopology, reviewedRun, spendOnce} from './upload-public-compat.mjs';

const head = '1'.repeat(40), id = '00000000-0000-4000-8000-000000000001';
const tmp = t => {const dir = mkdtempSync(join(realpathSync(tmpdir()), 'inactive-upload-')); t.after(() => rmSync(dir,{recursive:true,force:true})); return dir;};
const until = () => Math.floor(Date.now()/1000)+900;
function source(event) {
  const repository = {id:1229775730, full_name:repo};
  const branch = {name:'main',protected:true,commit:{sha:head,commit:{verification:{verified:true}}}};
  const pr = {number:103,merged:true,draft:false,merge_commit_sha:head,base:{ref:'main',repo:repository}};
  const run = {id:17,run_attempt:1,event,actor:{id:owner},triggering_actor:{id:owner},repository,head_repository:repository,head_sha:head,head_branch:'main',path:'.github/workflows/site-source-verify.yml',status:'completed',conclusion:'success'};
  const jobs = [
    ['Reproduce sealed B and Undo recovery contracts','Verify sealed operational policies, pair preparation and Undo upload boundary'],
    ['Site source prerequisites','Authenticate the signed protected main tip','Verify B receiver admission, delivery and two-direction recovery on isolated D1','Build and check the exact inactive receiver module','Select the source profile from exact bytes, never a dispatch flag'],
    ['Production root source (no publication)','Build source-only root with the isolated pin, never the enrolled key'],
    ['Site source verification','Require the complete applicable source lane'],
  ].map(([name,...steps]) => ({name,status:'completed',conclusion:'success',head_sha:head,run_id:17,steps:steps.map(name => ({name, conclusion:'success'}))}));
  const responses = {'branches/main':branch,'pulls/103':pr,'actions/runs/17':run,'actions/runs/17/attempts/1/jobs?per_page=100':{jobs,total_count:4}};
  return {branch,pr,run,jobs,query:key => {assert(Object.hasOwn(responses,key)); return responses[key];}};
}
test('only a complete verification run for the exact signed protected main merge can proceed', () => {
  for (const event of ['push','workflow_dispatch']) assert.deepEqual(reviewedRun(head,'17',source(event).query),{head,run:17,attempt:1,event});
  for (const corrupt of [s=>{s.branch.protected=false;},s=>{s.branch.commit.sha='2'.repeat(40);},s=>{s.branch.commit.commit.verification.verified=false;},
    s=>{s.pr.draft=true;},s=>{s.pr.number=102;},s=>{s.run.event='pull_request';},s=>{s.run.triggering_actor={id:0};},s=>{s.run.head_branch='dev';},
    s=>{s.run.head_repository={id:99,full_name:repo};},s=>{s.run.status='in_progress';},s=>{s.jobs[1].steps[0].conclusion='skipped';},s=>{s.jobs[1].steps.splice(2,1);},s=>{s.jobs[2].run_id=16;},s=>{s.jobs.pop();}]) {
    const s=source('workflow_dispatch'); corrupt(s); assert.throws(()=>reviewedRun(head,'17',s.query));
  }
});

test('actual compatible module is the only accepted upload; inherit exactly the two live secrets from aa8a', t => {
  const file = join(tmp(t),'worker.js');
  execFileSync(process.execPath,[join(import.meta.dirname,'build-public-compat.mjs'),file]);
  const bytes = readFileSync(file);
  const expected = {main_module:'worker.js',compatibility_date:'2026-08-14',compatibility_flags:[],
    bindings:[...publicBindings(undoU.build),...['ADMIN_ID','BOT_TOKEN'].map(name=>({name,type:'inherit',version_id:undoU.version}))],
    modules:[{name:'worker.js',content_type:'application/javascript+module',content_base64:bytes.toString('base64')}]};
  assert.deepEqual(inactiveVersionBody(bytes),expected);
  assert.throws(()=>inactiveVersionBody(Buffer.concat([bytes,Buffer.from('\n')])));
});

test('active public controls: refuse route widening, cron replacement, receiver/Site/preview drift and extra traffic', async () => {
  const site='collection-kit-site-production', preview='collection-kit-site-preview-k1r2', conditional='collection-kit-conditional-production';
  const split=(id,version_id)=>({deployments:[{id,versions:[{version_id,percentage:100}]}]});
  const schedule=script+'/schedules', domains=workers+'/domains?service='+site, receiver=script+'/deployments?per_page=100';
  const sitePath=`${workers}/scripts/${site}/deployments?per_page=1`, previewPath=`${workers}/scripts/${preview}/deployments?per_page=1`;
  const snapshot = {
    [schedule]:{schedules:[{cron:'*/5 * * * *',created_on:'2026-11-29T09:59:13.54988Z',modified_on:'2026-11-29T09:59:13.54988Z'}]},
    [domains]:[{id:'bf3b709dde5e825ad1c0a007c190298d01b12449',hostname:'nikkecollection.com',zone_id:zone,service:site,environment:'production',enabled:true,previews_enabled:false}],
    [routePath]:[['674a9ab856994fd1ab616255c8e27977','/api/recalculation-incident',name],['863270c636c945b8b788c329c9762f50','/preview/*',preview],
      ['483199a1890b4fb696b38d53b6d63e3c','/api/calendar',conditional],['85e95eb76fd94eeba4531b7b26caa11c','/api/joint-supply/v2',conditional]]
      .map(([id,path,script])=>({id,pattern:'nikkecollection.com'+path,script,request_limit_fail_open:false})),
    [receiver]:split('77b3e5ef-95c4-4608-bb9d-85ef266de958',undoU.version),
    [sitePath]:split('b446527c-1e6d-4a2b-bef2-571cc976c81d','35859c4b-e095-4612-a84e-aa8c34dab53d'),
    [previewPath]:split('404a4bd5-1f47-4ce2-8207-da755b86b6a3','f7cb7d86-3c87-4c1d-bc85-1174a4a4973e'),
  };
  const inspect=state=>publicTopology((path,...extra)=>{assert.equal(extra.length,0); assert(Object.hasOwn(state,path)); return state[path];});
  assert.equal((await inspect(snapshot)).receiver.version,undoU.version);
  for(const change of [s=>{s[routePath][0].pattern+='*';},s=>{s[routePath][1].request_limit_fail_open=true;},s=>{s[routePath].pop();},
    s=>{s[schedule].schedules[0].modified_on='2026-12-01T00:00:00Z';},s=>{s[schedule].schedules.push(s[schedule].schedules[0]);},
    s=>{s[domains][0].id='f'.repeat(40);},s=>{s[domains][0].previews_enabled=true;},s=>{s[domains][0].enabled=false;},
    s=>{s[previewPath].deployments[0].versions[0].percentage=99;},
    s=>{s[sitePath].deployments[0].id=id;},s=>{s[receiver].deployments[0].versions[0].version_id=id;}]) {
    const state=structuredClone(snapshot);change(state);await assert.rejects(inspect(state));
  }
});

test('one durable intent wins; only a fresh ACK and both readbacks produce verified.json', async t => {
  for (const fault of [null,'lost ack','old ack','provider error','wrong module','changed controls']) {
    const slot=join(tmp(t),'slot'), scope={until:until(),module:'unit-scope'};
    let writes=0, controls=0;
    const upload=()=>spendOnce(slot,scope,async()=>{
      writes++;assert.deepEqual(JSON.parse(readFileSync(join(slot,'intent.json'))),scope);
      assert(!existsSync(join(slot,'ack.json')));
      if(fault==='lost ack') throw Error('lost transport');
      return Response.json({success:true,errors:fault==='provider error'?[{code:1}]:null,messages:null,result:{id:fault==='old ack'?undoU.version:id}});
    },async uuid=>{assert.equal(uuid,id);assert.equal(JSON.parse(readFileSync(join(slot,'ack.json'))).id,id);assert.notEqual(fault,'wrong module');},
    async()=>{controls++;assert.notEqual(fault,'changed controls');});
    const results=await Promise.allSettled([upload(),upload()]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length, fault?0:1);
    assert.equal(writes,1); assert.equal(controls,1);
    assert.equal(existsSync(join(slot,'ack.json')),!["lost ack","old ack","provider error"].includes(fault));
    assert.equal(existsSync(join(slot,'verified.json')),!fault);
    if(!fault) assert.equal(JSON.parse(readFileSync(join(slot,'verified.json'))).activationAuthorized,false);
    await assert.rejects(upload()); assert.equal(writes,1);
  }
  const slot=join(tmp(t),'expired');
  await assert.rejects(spendOnce(slot,{until:0},()=>assert.fail(),()=>assert.fail(),()=>assert.fail())); assert(!existsSync(slot));
});
