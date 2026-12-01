import assert from 'node:assert/strict';
import test from 'node:test';
import { B_OUTCOME_ENDPOINT } from '../../shared/decisionOutcomeV4.ts';
import { publicationBytesHash } from '../../shared/publicationBytesHash.ts';
import { resetBOutcomePublicationCacheForTests, resolveBOutcomePublication } from '../src/b-outcome-publication.ts';
import { handleOutcomeAnalytics } from '../src/outcome-handler.ts';
import { D1OutcomeStore } from '../src/outcome-store.ts';
import { SQLiteD1 } from './sqlite-d1.mjs';
import { NOW, id, legacy, patch } from './outcome-fixture.mjs';
import { B_TEST_CONFIG, B_TEST_PRODUCER, signedBPrimaries } from './b-publication-fixture.ts';

const authorities = signedBPrimaries(NOW);
async function fixture(t) {
  resetBOutcomePublicationCacheForTests();
  const a = await authorities, db = new SQLiteD1(NOW), store = new D1OutcomeStore(db);
  t.after(() => db.close());
  for (const file of ['../schema.sql','../decision-analytics/0002_stats_public_read_models.proposed.sql',
    '../decision-analytics/0003_outcome_facts.proposed.sql','../decision-analytics/0005_b_outcome_profile.proposed.sql']) db.apply(file);
  db.sqlite.prepare('UPDATE outcome_maintenance SET last_success_ms=?').run(NOW);
  const heads = { base: a.base, joint: a.joint }, calls = [];
  const read = async (url, init) => {
    assert.equal(init.redirect, 'manual'); assert.equal(init.headers, undefined);
    assert.equal(init.method, 'GET'); calls.push(url);
    if (heads.failure instanceof Error) throw heads.failure;
    if (heads.failure) return new Response(null, {status: heads.failure});
    if (url === 'https://nikkecollection.com/api/forecast') return Response.json(heads.base);
    assert.equal(url, 'https://nikkecollection.com/api/joint-supply/v2'); return Response.json(heads.joint);
  };
  const event = { version: 4, kind: 'confirmed_outcome', operation:'commit', reportId:id(17), data: {
    ...B_TEST_PRODUCER, supplyReference:a.reference, holdings:{blue:40,purple:20,yellow:10}, recommendedCurrent:'use_blue',
    chosenMethod:'use_blue',recommendedUses:2, waitRecommended:true, outcome:'great',attemptCount:null,legacySettlement:null,
  } };
  const send = (body, config = B_TEST_CONFIG) => handleOutcomeAnalytics(new Request('https://unit.invalid'+B_OUTCOME_ENDPOINT, {
    method:'POST',headers:{'Content-Type':'application/json','User-Agent':'Mozilla/5.0 (Android 14; Mobile) Chrome/118.0'},
    body:JSON.stringify({...body,turnstileToken:'test-fresh-verification-token'}),
  }), config, { now:()=>db.now, nonce:()=>crypto.randomUUID(), allowed:()=>true, readPayload:req=>req.json(),
    limit:async()=>{}, verify:async()=>{}, guard:async()=>{}, store:()=>store,
    authorize:(commit, limits)=>resolveBOutcomePublication(commit.data.supplyReference, limits, a.trust, read, ()=>db.now),
    respond:(body,status)=>Response.json(body,{status}) });
  return {a,db,store,heads,calls,event,send,one: sql=>({...db.sqlite.prepare(sql).get()})};
}

test('B raw-only claim and signed 15-day public model survive retry; later validated settlement counts all three aggregates once',async t=>{
  const f=await fixture(t);
  assert.equal((await f.send(f.event)).status,200);
  assert.equal(f.one('SELECT COUNT(*) n FROM event_aggregates_game_day').n,0);
  const result=f.one(`SELECT f.report_id, f.holdings_blue, f.chosen_method, r.outcome, r.attempt_count,
    s.projection_policy,s.projection_status,s.blue_numerator,d.statement_hash,d.statement,d.signature FROM outcome_facts f
    JOIN outcome_results r USING(report_id) JOIN outcome_public_slots s USING(slot_id) JOIN outcome_conditional_documents d USING(slot_id)`);
  assert.deepEqual(result,{report_id:f.event.reportId,holdings_blue:40,chosen_method:'use_blue',outcome:'great',attempt_count:null,
    projection_policy:'b-conditional-joint-v1',projection_status:'unavailable',blue_numerator:null,
    statement_hash:f.a.reference.conditionalStatementHash,statement:f.a.joint.statement,signature:f.a.joint.signature});
  assert.equal(JSON.parse(result.statement).days.length,15);
  const correction={...patch(f.event.reportId,null,legacy()),sourceHost:'www.Example.org'};
  const replies=await Promise.all([f.send(correction),f.send(correction)]);
  assert.deepEqual(await Promise.all(replies.map(async r=>(await r.json()).duplicate)).then(x=>x.sort()),[false,true]);
  assert.deepEqual(f.one('SELECT events,attempts,great_successes FROM stats_public_totals'),{events:1,attempts:1,great_successes:1});
  assert.deepEqual(f.one('SELECT events,source_host FROM referrer_aggregates_game_day'),{events:1,source_host:'example.org'});
  assert.deepEqual(f.one('SELECT events,browser,browser_major,os,device_type FROM client_env_aggregates_game_day'),
    {events:1,browser:'Chrome',browser_major:'118',os:'Android',device_type:'mobile'});
  assert.equal(f.one('SELECT attempt_count FROM outcome_results').attempt_count,null);
  f.db.sqlite.exec('DELETE FROM event_ids');
  assert.throws(()=>f.db.sqlite.prepare('INSERT INTO event_ids(id,created_at) VALUES(?,?)').run(f.event.reportId,NOW/1000),/outcome_reserved_event_id/);
  f.db.now+=15*86400000;
  assert.deepEqual(await(await f.send(f.event)).json(),{ok:true,duplicate:true});
  assert.equal(f.calls.length,2);
});

test('B ancillary failure rolls back signed document, raw outcome, receipt and legacy settlement together',async t=>{
  const f=await fixture(t), event={...f.event,sourceHost:'direct',data:{...f.event.data,outcome:'no_great',attemptCount:2,legacySettlement:legacy('no_great_success',2)}};
  f.db.sqlite.exec("CREATE TRIGGER reject_env BEFORE INSERT ON client_env_aggregates_game_day BEGIN SELECT RAISE(ABORT,'test'); END;");
  assert.equal((await f.send(event)).status,503);
  for(const table of ['event_ids','outcome_effects','outcome_facts','outcome_results','outcome_public_artifacts','outcome_public_slots',
    'outcome_conditional_documents','event_aggregates_game_day','referrer_aggregates_game_day','stats_public_totals'])
    assert.equal(f.one(`SELECT COUNT(*) n FROM ${table}`).n,0,table);
  f.db.sqlite.exec('DROP TRIGGER reject_env');
  assert.deepEqual(await(await f.send(event)).json(),{ok:true,duplicate:false});
  assert.deepEqual(await(await f.send(event)).json(),{ok:true,duplicate:true});
  assert.equal(f.one('SELECT events FROM referrer_aggregates_game_day').events,1);
});

test('unsigned, wrong signed basis/occurrence, expired and over-budget heads cannot admit a new report',async t=>{
  const f=await fixture(t), sendRef=ref=>f.send({...f.event,data:{...f.event.data,supplyReference:ref}});
  f.heads.joint={...f.a.joint,signature:f.a.base.pointer.signature};
  assert.equal((await sendRef(f.a.reference)).status,409);
  f.heads.joint=await f.a.signDoc({...f.a.doc,basis:{...f.a.doc.basis,sequence:12}});
  assert.equal((await sendRef({...f.a.reference,conditionalStatementHash:await publicationBytesHash(f.heads.joint.statement)})).status,409);
  f.heads.joint=await f.a.signDoc({...f.a.doc,days:f.a.doc.days.map((r,i)=>i===2?{...r,occurrences:[]}:r)});
  assert.equal((await sendRef({...f.a.reference,conditionalStatementHash:await publicationBytesHash(f.heads.joint.statement)})).status,409);
  f.heads.joint=f.a.joint;
  assert.equal((await f.send(f.event,{...B_TEST_CONFIG,OUTCOME_FACTS_MAX_PUBLIC_ROWS:'2'})).status,503);
  f.heads.base={...f.a.base,pointer:{...f.a.base.pointer,signature:f.a.joint.signature}};
  assert.equal((await sendRef(f.a.reference)).status,409);
  f.heads.base={...f.a.base,remainingMs:0};
  assert.equal((await sendRef(f.a.reference)).status,409);
  assert.equal(f.one('SELECT COUNT(*) n FROM outcome_effects').n,0);
});

test('B config cannot activate the old cutover or borrow an unenrolled producer, budget, or stale maintenance', async t => {
  const f = await fixture(t);
  for (const change of [{B_OUTCOME_PROFILE:''}, {STATS_CAPABILITY_CUTOVER:'true'},
    {OUTCOME_FACTS_ENABLED:'true'}, {OUTCOME_FACTS_MAINTENANCE_ENABLED:'false'}, {B_OUTCOME_PRODUCERS:''}]) {
    assert.notEqual((await f.send(f.event, {...B_TEST_CONFIG,...change})).status,200);
  }
  assert.equal((await f.send({...f.event,data:{...f.event.data,producerCodeHash:'c'.repeat(64)}})).status,400);
  f.db.sqlite.exec('UPDATE outcome_maintenance SET last_success_ms=NULL');
  assert.equal((await f.send(f.event)).status,503);
  assert.equal((await f.send(f.event,{...B_TEST_CONFIG, OUTCOME_FACTS_DAILY_WRITE_ATTEMPTS:'1'})).status,429);
  assert.equal(f.calls.length,0);
  assert.equal(f.one('SELECT COUNT(*) n FROM outcome_effects').n,0);
});

test('new B reports reuse a verified lease but never extend it through upstream failure', async t => {
  const f = await fixture(t);
  assert.equal((await f.send(f.event)).status, 200);
  f.heads.failure = 429;
  const next = {...f.event, reportId:id(18)};
  assert.equal((await f.send(next)).status, 200);
  assert.equal(f.calls.length, 2);
  const wrongSlot = {...f.a.reference, slotEnd:new Date(Date.parse(f.a.reference.slotEnd) - 1).toISOString()};
  const mismatch = await f.send({...next, reportId:id(19), data:{...next.data,supplyReference:wrongSlot}});
  assert.equal(mismatch.status, 409);
  f.db.now += Math.min(f.a.base.remainingMs, f.a.joint.remainingMs);
  for (const failure of [429, 502, new TypeError('connection closed'), new DOMException('timeout','TimeoutError')]) {
    f.heads.failure = failure;
    const response = await f.send({...next, reportId:id(20)});
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {error:'b_supply_basis_unavailable', retryable:true});
  }
  assert.equal(f.one('SELECT COUNT(*) n FROM outcome_effects').n, 2);
});
