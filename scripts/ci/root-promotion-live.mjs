import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { assertProductionKey } from '../root-release-custody.mjs';
import {rootGet} from './root-promotion-get.mjs';
import {client} from './incident-provider.mjs';
import {undoU,observeIncident} from './incident-stage-u-evidence.mjs';
import legacy from '../../site-worker/production-forecast.proposed.json' with {type:'json'};
import { sha256 } from './root-promotion-custody.mjs';

export const account='15be33fd20ea78eb3d60b719be831148', site='collection-kit-site-production', hostname='nikkecollection.com';
const zone='2ed78e90cd4834066e079282aea4acb2', origin=`https://${hostname}`, moduleHash='17190d4c25d655580813944ae79821d898e4c6ed3b5774dbaee82ac87d4f916f';
const api=`https://api.cloudflare.com/client/v4`, worker=`/accounts/${account}/workers`, uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sortKeys=x=>Array.isArray(x)?x.map(sortKeys):x!==null&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sortKeys(x[k])])):x;
const by=(xs,key)=>[...xs].sort((a,b)=>a[key]<b[key]?-1:a[key]>b[key]?1:0);
async function get(url,limit,token) {
  const r=await rootGet(url,{cache:'no-store',credentials:'omit',headers:token?{authorization:`Bearer ${token}`}:{'cache-control':'no-cache'}});
  assert.equal(r.status,200,`read failed: ${new URL(url).pathname}`);const chunks=[];let size=0;
  for await(const c of r.body){size+=c.length;assert(size<=limit,'response size exceeded');chunks.push(c);}
  return {bytes:Buffer.concat(chunks,size),headers:r.headers};
}
async function cf(path,token){assert(token);const {bytes}=await get(api+path,8*1024*1024,token);const v=JSON.parse(bytes);assert.equal(v.success,true);return v.result;}
async function active(script,token){const {deployments}=await cf(`${worker}/scripts/${script}/deployments?per_page=1`,token);assert.equal(deployments.length,1);const [d]=deployments;
  assert.match(d.id,uuid);assert.equal(d.versions.length,1,'split deployment not supported');assert.equal(d.versions[0].percentage,100);assert.match(d.versions[0].version_id,uuid);return {deployment:d.id,version:d.versions[0].version_id};}
export function assertExactRoutes(routes, enrolled) {
  const expected=[
    ['/preview/*','collection-kit-site-preview-k1r2','863270c636c945b8b788c329c9762f50'],
    ['/api/calendar',enrolled.publisherWorker,'483199a1890b4fb696b38d53b6d63e3c'],
    ['/api/joint-supply/v2',enrolled.publisherWorker,'85e95eb76fd94eeba4531b7b26caa11c'],
    ['/api/recalculation-incident','collection-kit-production-incidents',null],
  ];
  assert.equal(enrolled.read,'/api/joint-supply/v2');
  assert.equal(routes.length,expected.length,'exact reviewed zone routes required');
  assert.equal(new Set(routes.map(r=>r.id)).size,expected.length);
  for(const [path,script,priorId] of expected){
    const r=routes.find(r=>r.pattern===hostname+path);
    assert(r && r.script===script && r.request_limit_fail_open===false,'route target or fail policy drift');
    assert.match(r.id,/^[a-f0-9]{32}$/); if(priorId)assert.equal(r.id,priorId,'existing route was replaced');
  }
}
// Only the immediately succeeding single-version deployment can confirm a particular write.
export async function confirmLineage(token,from,post){
  const {deployments}=await cf(`${worker}/scripts/${site}/deployments?per_page=2`,token);
  assert.deepEqual(deployments.map(({id,versions})=>[id,versions.map(v=>[v.version_id,v.percentage])]),
    [[post.deployment,[[post.version,100]]],[from.deployment,[[from.version,100]]]],'deployment changed or original write overtaken');
}
export async function observeSite(enrolled,token){
  const [live,producer,domains,routes,subdomain,schedules,settings,incident]=await Promise.all([active(site,token),active(enrolled.publisherWorker,token),cf(`${worker}/domains?zone_id=${zone}&hostname=${hostname}`,token),cf(`/zones/${zone}/workers/routes`,token),cf(`${worker}/scripts/${site}/subdomain`,token),cf(`${worker}/scripts/${site}/schedules`,token),cf(`${worker}/scripts/${site}/settings`,token),observeIncident(client(token,rootGet),enrolled.serviceCodeHash)]);
  assert.equal(producer.version,enrolled.publisherVersion);assert.equal(domains.length,1);const [domain]=domains;
  assert.equal(domain.service,site);assert.equal(domain.environment,'production');assert.equal(domain.hostname,hostname);assert.equal(domain.zone_id,zone);assert.equal(domain.enabled,true);
  assertExactRoutes(routes,enrolled);
  assert.equal(subdomain.enabled,false);assert.equal(subdomain.previews_enabled,false);
  const v=await cf(`${worker}/workers/${site}/versions/${live.version}?include=modules`,token);assert.equal(v.id,live.version);assert.equal(v.main_module,'worker.js');
  assert.deepEqual(v.modules.map(m=>m.name).sort(),['_headers','worker.js']);
  const js=v.modules.filter(m=>m.name==='worker.js');assert.equal(js[0].content_type,'application/javascript+module');
  const headers=v.modules.find(m=>m.name==='_headers');assert.equal(headers.content_type,'text/plain');
  assert.equal(sha256(Buffer.from(js[0].content_base64,'base64')),moduleHash,'active immutable Site module drift');
  const cfg=v.assets?.config;assert.equal(cfg?.base_path,'/');assert.equal(cfg.not_found_handling,'404-page');assert.deepEqual([...cfg.run_worker_first].sort(),['/api','/api/*','/auth','/auth/*','/v1','/v1/*','/account','/account/*','/admin','/admin/*','/robots.txt'].sort());
  const bindings=by(settings.bindings,'name');assert.deepEqual(bindings.map(b=>b.name),['ASSETS','FORECAST_DB','FORECAST_RATE_LIMITER','FORECAST_RUNTIME_MODE','SITE_ENV','STATS','STATS_HEALTH_PROBE_TOKEN','STATS_HEALTH_RATE_LIMITER','USAGE_GUARD_DB']);
  const b=Object.fromEntries(bindings.map(x=>[x.name,x]));
  assert.equal(b.ASSETS.type,'assets');assert.equal(b.STATS.type,'service');assert.equal(b.STATS.service,'collection-kit-stats');assert.equal(b.STATS_HEALTH_PROBE_TOKEN.type,'secret_text');
  for(const [k,value] of [['SITE_ENV','production'],['FORECAST_RUNTIME_MODE','enabled']]){assert.equal(b[k].type,'plain_text');assert.equal(b[k].text,value);}
  for(const [k,value] of [['FORECAST_DB','2d58bcc0-a7b5-43f3-8f42-34e1bf1ff853'],['USAGE_GUARD_DB','49b7f966-f4e8-4c2d-8453-279415737054']]){assert.equal(b[k].type,'d1');assert.equal(b[k].id,value);}
  for(const [k,ns,limit] of [['FORECAST_RATE_LIMITER','419201',60],['STATS_HEALTH_RATE_LIMITER','419105',320]]){assert.equal(b[k].type,'ratelimit');assert.equal(String(b[k].namespace_id),ns);assert.deepEqual(b[k].simple,{limit,period:60});}
  // Strip version annotations only. In particular keep binding values/IDs, asset routing, operational settings and zone routes.
  const {annotations:_annotations,...stable}=settings;
  const control={account,zone,site,domain,routes:by(routes,'id'),subdomain,schedules,incident,assetConfig:cfg,
    activeBindings:by(v.bindings??[],'name'),activeEnv:v.env??{},settings:{...stable,bindings}};
  return {...live,incident,controlSha256:sha256(JSON.stringify(sortKeys(control))),producerVersion:producer.version,moduleSha256:moduleHash,
    headersSha256:sha256(Buffer.from(headers.content_base64,'base64')),annotations:v.annotations??{}};
}
const verifyDoc=(signed,key)=>{assert.equal(typeof signed.statement,'string');assert(verify(null,Buffer.from(signed.statement),key,Buffer.from(signed.signature,'base64')),'bad producer signature');return JSON.parse(signed.statement);};
export function checkFresh(enrolled, wires, sent, now){
  const k=assertProductionKey(enrolled.publicKeyBase64),legacyKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:Buffer.from(legacy.publicKeyBase64,'base64').toString('base64url')}});
  for(const w of wires)assert(Number.isSafeInteger(w.remainingMs)&&w.remainingMs>0&&w.remainingMs<=60000&&now<sent+w.remainingMs,'expired response lease');
  const p=verifyDoc(wires[2].pointer,legacyKey);assert.equal(p.domain,'nikke.forecast.pointer.v1');assert.equal(p.environment,'production');assert.equal(p.keyId,legacy.keyId);assert.equal(p.sequence,10);assert.equal(p.contentHash,'b864b3864756c47317cd4d1b910bc120e351e83040be51d2dd929f7b9adc1c70');
  const [joint,calendar]=wires.slice(0,2).map((w,i)=>{assert.deepEqual(Object.keys(w).sort(),['remainingMs','signature','statement']);const d=verifyDoc(w,k);
    assert.equal(d.domain,i?'nikke.production.collected-calendar.v1':enrolled.domain);assert.equal(d.keyId,enrolled.keyId);assert.equal(d.environment,'production');
    assert(Number.isSafeInteger(d.issuedAt)&&d.sequence===d.issuedAt&&d.issuedAt<=sent&&Number.isSafeInteger(d.expiresAt)&&now<d.expiresAt&&d.expiresAt<=d.issuedAt+900000);return d;});
  assert.equal(joint.version,'certified-daily-v4');assert.equal(joint.sequence,calendar.sequence);assert.equal(joint.expiresAt,calendar.expiresAt);assert.equal(joint.gameDay,calendar.gameDay);
  assert.equal(joint.gameDay,new Date(now+14400000).toISOString().slice(0,10));
  assert.equal(joint.status,'partial');assert(Array.isArray(joint.events)&&joint.events.length<=64,'invalid producer event list');
  assert.equal(calendar.status,joint.events.length?'partial':'unavailable');assert.deepEqual(joint.events,calendar.events);
  for(const x of ['sequence','candidateId','contentHash'])assert.equal(joint.basis[x],p[x]);assert.deepEqual(joint.days.map(d=>d.day),Array.from({length:15},(_,i)=>i));
  return {sequence:joint.sequence,expiresAt:Math.min(joint.expiresAt,...wires.map(w=>sent+w.remainingMs))};
}
export async function freshProducer(enrolled){const sent=Date.now();const wires=await Promise.all([enrolled.read,'/api/calendar','/api/forecast/version'].map(async path=>{
  const {bytes,headers}=await get(origin+path,524288);assert.equal(headers.get('cache-control'),'no-store');assert.equal(headers.get('content-type')?.split(';')[0],'application/json');return JSON.parse(bytes);}));return checkFresh(enrolled,wires,sent,Date.now());}
export async function served(files, documentsOnly=false, immutable=new Set()){
  const urls=documentsOnly?['/index.html','/en/index.html','/ja/index.html']:Object.keys(files).sort();
  for(let i=0;i<urls.length;i+=4)await Promise.all(urls.slice(i,i+4).map(async p=>{
    assert(/^\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(p)&&!/^\/(api|auth|preview|admin|account|v1)\//.test(p));
    const pin=files[p];assert(Number.isSafeInteger(pin.bytes)&&pin.bytes>0&&pin.bytes<=64*1024*1024);
    const url=p.endsWith('/index.html')?p.slice(0,-10):p.replace(/\.html$/,'');const {bytes,headers}=await get(origin+url,pin.bytes);
    assert.equal(bytes.length,pin.bytes,p);assert.equal(sha256(bytes),pin.sha256,p);
    if(immutable.has(p))assert.deepEqual(headers.get('cache-control')?.toLowerCase().split(',').map(x=>x.trim()).sort(),['immutable','max-age=31536000','public'],p);
  }));
}
export const versionMessage=(role,manifest)=>`root-${role}:${manifest}`;
export function assertStartingState(g,live,h){
  assert.equal(live.incident?.version,undoU.version,'wrong observed incident version');
  assert.equal(live.incident.build,undoU.build,'wrong observed incident build');assert.match(live.incident.deployment,uuid);
  assert.equal(live.controlSha256,g.controlSha256,'Site control plane changed');assert.equal(live.version,g.fromVersion,'unexpected active Site version');assert.equal(live.deployment,g.fromDeployment,'unexpected active Site deployment');
  if(g.operation!=='root-install-bridge') { const from=g.operation==='root-restore-rollback'?'forward':'rollback';assert.equal(live.annotations['workers/tag'],g.source);assert.equal(live.annotations['workers/message'],versionMessage(from,h.directions[from].manifestSha256)); }
}
