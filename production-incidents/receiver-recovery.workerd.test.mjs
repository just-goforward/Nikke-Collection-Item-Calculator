import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {hash, randomUUID} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {buildSync} from 'esbuild';
import {Miniflare} from 'miniflare';
import {undoU} from '../scripts/ci/incident-stage-u-evidence.mjs';
import {requireDrained, restoreQuery} from './receiver-restore-guard.mjs';

const here=fileURLToPath(new URL('./',import.meta.url)), root=dirname(here.slice(0,-1));
const oldSource='3d5786ff93ac1a56d3a650019f84ef64a41018f9';
const successor='5631d21f9f70f00ccfae60bbe853be99d02185f7306f5d1861fb764da867655c';
const origin='https://nikkecollection.com', path='/api/recalculation-incident';
const admin='1'.repeat(18), channel='2'.repeat(18);

function modules(tmp) {
  const env={PATH:process.env.PATH,HOME:tmp,CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_HIDE_BANNER:'true'};
  // Pinned Node denies network under --permission unless --allow-net is present. Wrangler's
  // CLI needs local files, native tools and child processes for its offline bundler.
  const offline=['--permission','--allow-fs-read=*','--allow-fs-write=*','--allow-child-process','--allow-worker','--allow-addons'];
  const node=(args,cwd=here)=>execFileSync(process.execPath,[...offline,...args],{cwd,env});
  // Use the Stage U build procedure and prove byte identity before starting workerd.
  const cfg=join(here,`.recovery-${randomUUID()}.json`);
  writeFileSync(cfg,node(['config.mjs','public','9a516350-d7d8-4a77-9cce-45d669fd3502','419204',undoU.build]),{flag:'wx'});
  try {
    node(['../node_modules/wrangler/bin/wrangler.js','deploy','--dry-run','--config',cfg,'--outdir',join(tmp,'old')]);
  } finally {rmSync(cfg);}
  const legacy=readFileSync(join(tmp,'old','worker.js'),'utf8');
  assert.equal(hash('sha256',legacy),undoU.module);
  const dualFile=join(tmp,'dual','worker.js');mkdirSync(dirname(dualFile));
  node(['build-public-compat.mjs',dualFile]);
  const dual=readFileSync(dualFile,'utf8');assert.notEqual(dual,legacy);
  const enrollment=JSON.parse(readFileSync(join(root,'site-worker/production-b-stats-successor-v2.json'),'utf8'));
  assert.equal(hash('sha256',dual),enrollment.receiverModuleSha256);
  return {legacy,dual};
}

// Execute each real release's browser reporter and generated build, without vendoring or
// substituting a build string. Location, fetch, and browser-supplied headers are local adapters.
function clientBundle(tmp,ref) {
  const dir=join(tmp,ref??'current-site'),entry='src/incidentTransport.ts';
  for (const file of [entry,'src/serviceH14/generated/build.ts','shared/recalculationIncident.ts']) {
    const contents=ref?execFileSync('git',['show',`${ref}:${file}`],{cwd:root,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''}}):readFileSync(join(root,file));
    mkdirSync(dirname(join(dir,file)),{recursive:true});writeFileSync(join(dir,file),contents);
  }
  return buildSync({entryPoints:[join(dir,entry)],bundle:true,format:'iife',globalName:'site',write:false}).outputFiles[0].text;
}

function openTab(bundle,pathname='/') {
  let open=true;
  const reports=[];
  const site=runInNewContext(bundle+'\nsite;',{
    location:{origin,pathname},crypto:{randomUUID},AbortSignal,
    fetch:(target,init)=>{reports.push({target,init});return Promise.resolve();},
  });
  return {
    close(){open=false;},
    report(reason,stage) {
      assert(open,'tab retired');
      site.reportRecalculationFailure(reason,stage);
      assert(reports.length<=1);return reports.pop();
    },
  };
}

function options(tmp,contents,handler,binding=undoU.build) {
  return {
    host:'127.0.0.1',port:0,cf:false,telemetry:{enabled:false},unsafeRuntimeEnv:{},enableDevRegistry:false,
    resourceTmpPath:tmp,resourcePersistencePath:join(tmp,'d1'),isolatedResourcePersistencePath:join(tmp,'local'),
    workers:[{config:{name:'receiver',compatibilityDate:'2026-08-14',
      manifest:{mainModule:'worker.js',modulesRoot:tmp,modules:{'worker.js':{type:'esm',contents}}},
      env:{...Object.fromEntries(Object.entries({PUBLIC_INGRESS:'1',INCIDENT_BUILD:binding,ADMIN_ID:admin,BOT_TOKEN:'fixture'}).map(([k,value])=>[k,{type:'text',value}])),
        INCIDENT_DB:{type:'d1',name:'rehearsal-db'},INGRESS:{type:'rate-limit',namespace:'419204',simple:{limit:60,period:60}}}},
      dev:{rootPath:tmp,unsafeRegisterWorker:false,outboundService:{type:'fetcher',handler}}}],
  };
}

test('predecessor → compatible receiver → successor Site → Site rollback → drain → predecessor receiver',async t=>{
  const tmp=mkdtempSync(join(tmpdir(),'public-receiver-'));let mf;
  try {
    const {legacy,dual}=modules(tmp),oldSite=clientBundle(tmp,oldSource),newSite=clientBundle(tmp);
    const calls=[],messages=[];
    const claimed=Promise.withResolvers(),receipt=Promise.withResolvers();
    const handler=async req=>{
      calls.push([req.method,req.url]);
      assert.equal(req.headers.get('authorization'),'Bot fixture');
      const body=await req.json();
      if(req.url==='https://discord.com/api/v10/users/@me/channels') {
        assert.deepEqual(body,{recipient_id:admin});return Response.json({type:1,id:channel,recipients:[{id:admin}]});
      }
      assert.equal(req.url,`https://discord.com/api/v10/channels/${channel}/messages`);
      assert.equal(body.enforce_nonce,true);assert.deepEqual(body.allowed_mentions,{parse:[]});messages.push(body);
      if(body.content.includes(': binding / conversion,')) {claimed.resolve();await receipt.promise;}
      return Response.json({id:'3'.repeat(18),channel_id:channel,nonce:body.nonce});
    };
    mf=new Miniflare(options(tmp,legacy,handler));let db=await mf.getD1Database('INCIDENT_DB');
    await db.exec(readFileSync(join(here,'schema.sql'),'utf8').replaceAll('\n',' '));
    const switchReceiver=async contents=>{await mf.setOptions(options(tmp,contents,handler));db=await mf.getD1Database('INCIDENT_DB');};
    const dispatch=async({target,init},status,requestOrigin=origin)=>{
      assert.equal(target,path);assert.equal(init.mode,'same-origin');
      const resp=await mf.dispatchFetch(origin+target,{method:init.method,headers:{...init.headers,origin:requestOrigin,'sec-fetch-site':'same-origin'},body:init.body});
      assert.equal(resp.status,status);assert.equal(resp.headers.get('cache-control'),'no-store');
    };
    const tick=async()=>{await (await mf.getWorker()).scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()});};
    const checkOutbox=async()=>requireDrained(await db.prepare(restoreQuery).first());
    // Read-only single-row views: old sealed terminal evidence is not a veto, but neither
    // ambiguous successor outcomes nor retries scheduled in the future are a successful drain.
    for(const [build,state,blocked] of [[undoU.build,'pending',false],[successor,'pending',true],
      [successor,'uncertain',true],[successor,'blocked',true],['f'.repeat(64),'claimed',true]]) {
      const row=await db.prepare(`WITH notifications(build,state,next) AS (VALUES (?,?,unixepoch()+3600)) ${restoreQuery}`).bind(build,state).first();
      if(blocked)assert.throws(()=>requireDrained(row),/Refusing/);else requireDrained(row);
    }
    for(const bad of [null,{},[],{incompatible_outbox:'0'},{incompatible_outbox:0,other:0}])assert.throws(()=>requireDrained(bad),/Refusing/);
    const restoreLegacy=async()=>{await checkOutbox();await switchReceiver(legacy);};
    const rows=async sql=>(await db.prepare(sql).all()).results;
    const assertReports=async expected=>{
      const actual=await rows('SELECT fingerprint,build,reason,stage FROM incidents ORDER BY fingerprint');
      const fingerprints=expected.map(({init})=>{const {attempt,build,reason,stage}=JSON.parse(init.body);return {fingerprint:hash('sha256',attempt),build,reason,stage};});
      assert.deepEqual(actual,fingerprints.sort((a,b)=>a.fingerprint.localeCompare(b.fingerprint)));
    };
    let served=oldSite;const oldTab=openTab(served);
    const first=oldTab.report('source','manual');assert.equal(JSON.parse(first.init.body).build,undoU.build);
    const probe=openTab(newSite).report('source','manual');assert.equal(JSON.parse(probe.init.body).build,successor);
    await dispatch(probe,400);await dispatch(first,202);await assertReports([first]);
    await switchReceiver(dual);await assertReports([first]);
    await tick(); // Pre-existing pending old row, claimed by the new module.
    served=newSite;const newTab=openTab(served),active=newTab.report('worker','outcome');
    await dispatch(active,403,'https://preview.invalid');
    const unknown={...active,init:{...active.init,body:JSON.stringify({...JSON.parse(active.init.body),build:'f'.repeat(64)})}};
    await dispatch(unknown,400);assert.equal(openTab(served,'/preview/').report('worker','outcome'),undefined);
    await dispatch(active,202);await dispatch(active,202);
    served=oldSite;const freshTab=openTab(served);
    const late=newTab.report('binding','conversion'),again=freshTab.report('other','outcome'),stale=oldTab.report('capacity','manual');
    await dispatch(late,202);await dispatch(again,202);await dispatch(stale,202);
    const reports=[first,active,late,again,stale];await assertReports(reports);
    const outbox=()=>rows('SELECT build,reason,stage,state,attempts FROM notifications ORDER BY reason');
    const expectedOutbox=reports.map(({init})=>{const {build,reason,stage}=JSON.parse(init.body);return {build,reason,stage};}).sort((a,b)=>a.reason.localeCompare(b.reason));
    assert.deepEqual(await outbox(),expectedOutbox.map(row=>({...row,state:row.reason==='source'?'sent':'pending',attempts:Number(row.reason==='source')})));
    assert.equal((await db.prepare(restoreQuery).first()).incompatible_outbox,2);
    await assert.rejects(restoreLegacy,/Refusing predecessor restore/);
    // The modeled session population is closed; an operator cannot infer this from SQL.
    newTab.close();assert.throws(()=>newTab.report('other','manual'),/retired/);
    await tick(); // first successor report sent; late successor report remains
    const sending=tick();
    try {
      await Promise.race([claimed.promise,sending.then(()=>assert.fail('missing claimed successor POST'))]);
      const inFlight=await db.prepare("SELECT state,attempts FROM notifications WHERE build=? AND reason='binding'").bind(successor).first();
      assert.deepEqual(inFlight,{state:'claimed',attempts:1});
      await assert.rejects(restoreLegacy,/Refusing predecessor restore/);
    } finally {receipt.resolve();await sending;}
    for(let i=0;i<3;i++)await tick(); // two old reports and an empty tick
    await dispatch(active,202);await tick(); // duplicate report after successful send
    await checkOutbox();
    const drained=expectedOutbox.map(row=>({...row,state:'sent',attempts:1}));assert.deepEqual(await outbox(),drained);
    await restoreLegacy();await dispatch(probe,400);await dispatch(first,202);await tick();
    await assertReports(reports);assert.deepEqual(await outbox(),drained);
    assert.deepEqual(calls,Array.from({length:reports.length},()=>[['POST','https://discord.com/api/v10/users/@me/channels'],['POST',`https://discord.com/api/v10/channels/${channel}/messages`]]).flat());
    assert.equal(new Set(messages.map(m=>m.nonce)).size,reports.length);
    for(const row of expectedOutbox)assert.equal(messages.filter(m=>m.content.includes(`: ${row.reason} / ${row.stage},`) && m.content.endsWith(`build ${row.build}`)).length,1);

    await t.test('dual receiver denies both releases with successor substituted for the fixed binding',async()=>{
      await mf.setOptions(options(tmp,dual,handler,successor));db=await mf.getD1Database('INCIDENT_DB');
      await dispatch(openTab(oldSite).report('capacity','conversion'),400);
      await dispatch(openTab(newSite).report('capacity','conversion'),400);
      await assertReports(reports);assert.deepEqual(await outbox(),drained);
      assert.equal(calls.length,2*reports.length);
    });
    await t.test('dual cron with correct binding blocks a successor private canary before contacting Discord',async()=>{
      await switchReceiver(dual);
      await db.prepare("INSERT INTO notifications(day,build,reason,stage) VALUES (unixepoch()/86400,?,'canary','private')").bind(successor).run();
      const row=()=>db.prepare("SELECT state,attempts,next FROM notifications WHERE build=? AND reason='canary' AND stage='private'").bind(successor).first();
      assert.deepEqual(await row(),{state:'pending',attempts:0,next:0});
      await tick();await tick();
      assert.deepEqual(await row(),{state:'blocked',attempts:1,next:0});
      assert.equal(calls.length,2*reports.length);
      await assert.rejects(restoreLegacy,/Refusing predecessor restore/);
    });
  } finally {try {await mf?.dispose();} finally {rmSync(tmp,{recursive:true,force:true});}}
});
