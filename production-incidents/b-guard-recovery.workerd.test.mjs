import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {buildSync} from 'esbuild';
import {Miniflare} from 'miniflare';
import {undoU} from '../scripts/ci/incident-stage-u-evidence.mjs';
import native from '../src/bGuard/generated/native.json' with {type:'json'};
import {SERVICE_H14_BUILD} from '../src/serviceH14/generated/build.ts';
import {bGuardBuild, bGuardBuilds, bGuardCompatBuilds, liveB1Build, liveBGuardBuild, liveV20Builds, previousBGuardBuild, productionB1PnpmBuild} from './b-guard-compat-builds.ts';
import {requireDrained, restoreToLiveB1Query, restoreToStageUQuery} from './b-guard-restore-guard.mjs';

const here = import.meta.dirname;
const origin = 'https://nikkecollection.com';
const liveB1 = liveB1Build;
const builds = [undoU.build, productionB1PnpmBuild, liveB1, previousBGuardBuild, liveBGuardBuild, native.sourceHash];
const unknown = 'f'.repeat(64);
const admin = '1'.repeat(18), channel = '2'.repeat(18);

function browserReport(bundle, pathname = '/') {
  const reports = [];
  const site = runInNewContext(bundle + '\nsite;', {
    location:{origin, pathname}, crypto:{randomUUID}, AbortSignal,
    fetch(target, init) { reports.push({target, init}); return Promise.resolve(); },
  });
  site.reportRecalculationFailure('worker', 'outcome');
  assert(reports.length <= 1);
  return reports[0];
}

function options(tmp, contents, handler, binding = undoU.build) {
  const vars = {PUBLIC_INGRESS:'1', INCIDENT_BUILD:binding, ADMIN_ID:admin, BOT_TOKEN:'fixture'};
  return {
    host:'127.0.0.1', port:0, cf:false, telemetry:{enabled:false}, unsafeRuntimeEnv:{}, enableDevRegistry:false,
    resourceTmpPath:tmp, resourcePersistencePath:join(tmp,'d1'), isolatedResourcePersistencePath:join(tmp,'local'),
    workers:[{config:{name:'receiver', compatibilityDate:'2026-08-14',
      manifest:{mainModule:'worker.js', modulesRoot:tmp, modules:{'worker.js':{type:'esm', contents}}},
      env:{...Object.fromEntries(Object.entries(vars).map(([key,value]) => [key,{type:'text',value}])),
        INCIDENT_DB:{type:'d1',name:'rehearsal-db'}, INGRESS:{type:'rate-limit',namespace:'419204',simple:{limit:60,period:60}}}},
      dev:{rootPath:tmp, unsafeRegisterWorker:false, outboundService:{type:'fetcher',handler}}}],
  };
}

test('B-Guard receiver handles live and candidate public releases with the fixed Stage U binding', async t => {
  const tmp = mkdtempSync(join(tmpdir(),'b-guard-receiver-'));
  t.after(() => rmSync(tmp,{recursive:true,force:true}));
  const out = join(tmp,'worker.js');
  execFileSync(process.execPath, ['build-b-guard-compat.mjs',out], {cwd:here});
  const contents = readFileSync(out,'utf8');
  const bundle = buildSync({
    entryPoints:[join(here,'../src/bGuard/incidentTransport.ts')], bundle:true, format:'iife',
    globalName:'site', write:false,
  }).outputFiles[0].text;
  const {target,init} = browserReport(bundle);
  const payload = JSON.parse(init.body);
  assert.equal(payload.build,native.sourceHash);
  const bodyFor = build => JSON.stringify({...payload,attempt:randomUUID(),build});

  const calls = [], messages = [];
  const discord = async req => {
    calls.push(req.url);
    assert.equal(req.method,'POST');
    const body = await req.json();
    if (req.url === 'https://discord.com/api/v10/users/@me/channels') {
      assert.deepEqual(body,{recipient_id:admin});
      return Response.json({type:1,id:channel,recipients:[{id:admin}]});
    }
    assert.equal(req.url,`https://discord.com/api/v10/channels/${channel}/messages`);
    assert.equal(body.enforce_nonce,true);
    assert.equal(typeof body.nonce,'string');
    messages.push(body);
    return Response.json({id:'3'.repeat(18),channel_id:channel,nonce:body.nonce});
  };
  const mf = new Miniflare(options(tmp,contents,discord));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('INCIDENT_DB');
  await db.exec(readFileSync(join(here,'schema.sql'),'utf8').replaceAll('\n',' '));
  const dispatch = async (body, status, requestOrigin = origin) => {
    const res = await mf.dispatchFetch(origin+target, {
      method:init.method, headers:{...init.headers, origin:requestOrigin, 'sec-fetch-site':'same-origin'}, body,
    });
    assert.equal(res.status,status);
  };
  const tick = async () => (await mf.getWorker()).scheduled({cron:'*/5 * * * *',scheduledTime:Date.now()});

  await t.test('rejects foreign origins and unenrolled builds, and suppresses preview reports', async () => {
    assert.equal(browserReport(bundle,'/preview/'),undefined);
    await dispatch(init.body,403,'https://preview.invalid');
    await dispatch(bodyFor(SERVICE_H14_BUILD.codeHash),400);
    await dispatch(bodyFor(unknown),400);
    // The intermediate mixed-rate build never served production.
    await dispatch(bodyFor('48917ae076ec105d785cea643e51418f1c4e6fad7f3467802263c5b76c749c47'),400);
    assert.equal(await db.prepare('SELECT COUNT(*) FROM incidents').first('COUNT(*)'),0);
  });

  await t.test('both restore targets account for delayed retries, claims and failed deliveries', async () => {
    assert.equal(liveV20Builds.length, 12);
    assert.equal(bGuardBuilds.length, 3);
    assert.equal(bGuardCompatBuilds.length, 15);
    assert.equal(new Set(bGuardCompatBuilds).size, bGuardCompatBuilds.length);
    assert.equal(bGuardBuild, native.sourceHash);
    const nonStageU = bGuardCompatBuilds.filter(build => build !== undoU.build);
    for (const [query,incompatible] of [[restoreToLiveB1Query,[...bGuardBuilds]], [restoreToStageUQuery,nonStageU]]) {
      for (const build of [...bGuardCompatBuilds,unknown]) {
        for (const state of ['pending','claimed','uncertain','blocked','sent']) {
          const row = await db.prepare(`WITH notifications(build,state,next) AS (VALUES (?,?,unixepoch()+3600)) ${query}`)
            .bind(build,state).first();
          const refuse = incompatible.includes(build) ? state !== 'sent' :
            build === unknown && (state === 'pending' || state === 'claimed');
          if (refuse) assert.throws(() => requireDrained(row),/Refusing/);
          else requireDrained(row);
        }
      }
    }
    for (const bad of [null,{},[],{incompatible_outbox:'0'},{incompatible_outbox:0,other:0}]) {
      assert.throws(() => requireDrained(bad),/Refusing/);
    }
  });

  await t.test('delivers each release with its own hash and nonce before allowing restore', async () => {
    await dispatch(bodyFor(undoU.build),202);
    await dispatch(bodyFor(productionB1PnpmBuild),202);
    await dispatch(bodyFor(liveB1),202);
    await dispatch(bodyFor(previousBGuardBuild),202);
    await dispatch(bodyFor(liveBGuardBuild),202);
    await dispatch(init.body,202);
    for (const [query,count] of [[restoreToLiveB1Query,3],[restoreToStageUQuery,5]]) {
      const row = await db.prepare(query).first();
      assert.equal(row.incompatible_outbox,count);
      assert.throws(() => requireDrained(row),/Refusing/);
    }
    for (const build of builds) {
      await tick();
      assert.equal(await db.prepare('SELECT state FROM notifications WHERE build=?').bind(build).first('state'),'sent');
    }
    assert.equal(calls.length,2*builds.length);
    assert.equal(new Set(messages.map(m => m.nonce)).size,builds.length);
    for (const build of builds) {
      assert.equal(messages.filter(m => m.content.includes(': worker / outcome,') && m.content.endsWith(`build ${build}`)).length,1);
    }
    requireDrained(await db.prepare(restoreToLiveB1Query).first());
    requireDrained(await db.prepare(restoreToStageUQuery).first());
  });

  await t.test('blocks B-1 and B-Guard private canaries before contacting Discord', async () => {
    const before = calls.length;
    for (const build of [liveB1,previousBGuardBuild,liveBGuardBuild,native.sourceHash]) {
      await db.prepare("INSERT INTO notifications(day,build,reason,stage) VALUES (unixepoch()/86400,?,'canary','private')").bind(build).run();
      await tick();
      const row = await db.prepare("SELECT state,attempts FROM notifications WHERE build=? AND reason='canary'").bind(build).first();
      assert.deepEqual(row,{state:'blocked',attempts:1});
    }
    assert.equal(calls.length,before);
  });

  await t.test('substituting any later release for the binding rejects all builds', async () => {
    for (const binding of [liveB1,previousBGuardBuild,liveBGuardBuild,native.sourceHash]) {
      await mf.setOptions(options(tmp,contents,discord,binding));
      for (const build of builds) await dispatch(bodyFor(build),400);
    }
  });
});
