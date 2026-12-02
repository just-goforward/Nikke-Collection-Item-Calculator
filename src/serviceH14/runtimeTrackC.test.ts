import { expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { q, toWire } from '../../shared/certifiedRational.ts';
import { buildCertifiedSupplySnapshot, certifiedCohortWeights } from '../../shared/certifiedSupply.ts';
import { createCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import { futureEvents } from '../certified/events.ts';
import { encode } from '../certified/game.ts';
import { validate } from '../certified/validation.ts';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
import { adaptivePrefixDecision } from './adaptiveDecision.ts';
import { ServiceH14SessionCache, type ServiceH14Admission, type ServiceH14DecisionInput } from './admission.ts';
import { EARLY_DECISION_REASON } from './source.ts';
import { certifyJointSourcePlan, prepareJointSourcePlan } from './sourcePlan.ts';
import { runServiceH14Request } from './controller.ts';
import { SERVICE_H14_NATIVE_PIN } from './loader.ts';
import { SERVICE_H14_PROFILE } from './profile.ts';
import { ServiceH14WorkBudget } from './workBudget.ts';
import type { ApproxDate, Bound, JointSourcePlan, ServiceH14Output, ServiceH14Request } from './types.ts';

const noop=()=>{};
const budget={check:noop,reserve:noop,release:noop};
const point=(n:number):Bound=>({estimate:n,lower:n,upper:n});
const wire=(n:number,d=1)=>toWire(q(n,d));
const dayAt=(asOf:string,day:number)=>new Date(Date.parse(asOf)+day*GAME_DAY_MS).toISOString();

async function scenario(unseen:boolean,wait:boolean) {
  const original=await certifiedWorkerFixture();
  const base=original.snapshot.events[0]!;
  const event=(day:number)=>({...base,id:`receipt-${day}`,at:dayAt(original.asOf,day),kind:'dispatch' as const,cancelled:false,
    refs:[{lawId:'deterministic:10,0,0',count:1}]});
  const input:ServiceH14DecisionInput={...original,grade:wait?'SR':'R',level:wait?13:0,exp:0,
    snapshot:{...original.snapshot,events:unseen?[event(1),event(8)]:[event(1)]},
    receivedEventIds:[],computeWaiting:true,decisionFirst:true,
    forecastPublication:{artifact:{}} as NonNullable<ServiceH14DecisionInput['forecastPublication']>};
  const identity={forecastId:input.snapshot.revision,snapshotRevision:input.snapshot.revision,sourceHash:input.snapshot.sourceHash,snapshotHash:'a'.repeat(64)};
  const priors=certifiedCohortWeights(undefined,input.snapshot.version);
  const date=(day:number)=>({day,thresholdTicks:50,prefixKey:`prefix-${day}`,
    cohorts:priors.map(()=>({rawMin:[0,0,0],rawMax:[10*day,0,0],rawOverflow:false,minUnits:[0,0,0],maxUnits:[day,0,0]})),
    minUnits:[0,0,0],maxUnits:[day,0,0],window:[0,0,0],sourceL1Upper:0}) as JointSourcePlan['dates'][number];
  const plan:JointSourcePlan={algorithm:'joint-spectral-mixture-v3',streamKind:'prior-mixture',sourceIdentity:identity.snapshotHash,
    sourceKey:'source',projectionKey:'projection',snapshotVersion:input.snapshot.version,cohortCount:priors.length,sid:0,
    stock:[10,0,0],pieceCaps:[1000,1000,1000],maxUnits:[14,0,0],
    descriptor:{snapshotVersion:input.snapshot.version,dependence:'independent-days-given-cohort',cohortCount:priors.length,
      laws:input.snapshot.laws,events:futureEvents(input).map(e=>({day:e.id==='receipt-1'?1:8,refs:e.refs}))},
    dates:Array.from({length:15},(_,d)=>date(d)),spectralCertified:true,hostPerformedWork:0,
    hostWork:{hostScalarOps:0,hostStateVisits:0,hostIntegerOps:0}};
  const admission:ServiceH14Admission={forecastIdentity:identity,plan,priors,inputSha256:'',conditionalUntil:0,
    retainedBytes:0,workspaceBound:0,release:noop};
  const row=(day:number,p:number):ApproxDate=>({day,prefixKey:plan.dates[day]!.prefixKey,equalityKey:null,
    value:{p:point(p),b:point(0),c:point(0),consumed:[point(0),point(0),point(0)]},
    risk:{meanSuccessP:point(p),insufficientGainMass:point(0),noFurtherWaitCertifiedMass:point(0),renewedWaitUpperBound:point(1)},
    ...(wait&&day?{batchEvidence:{day,prefixKey:plan.dates[day]!.prefixKey,uses:1,kit:'blue',thresholdTicks:50,mean:point(0.75),mass:point(1)}}:{})});
  const output={status:'incomplete',reason:EARLY_DECISION_REASON,pricingWeights:[wire(1),wire(1),wire(1)],
    records:[row(0,wait?0.125:0),row(1,wait?1:0)],sourceCertificate:{completedThrough:1},
    current:{status:wait?'use_certified':'preserve',kit:wait?'blue':null,uses:wait?1:0,value:{successP:wait?wire(1,8):wire(0)}}} as ServiceH14Output;
  return {input,admission,output};
}

it('does not promote a shorter no-wait verdict past an unobserved receipt',async()=>{
  const {input,admission,output}=await scenario(true,false);
  expect(adaptivePrefixDecision(input,admission,{...output,reason:'joint_source_work_limit'},budget)?.verdict.actionable).toBe('no_material_wait');
  expect(adaptivePrefixDecision(input,admission,output,budget)).toBeUndefined();
});

it.each([[false,'no_material_wait'],[true,'wait']] as const)('certifies H14 when the prefix exhausts receipts (wait witness: %s)',async(wait,verdict)=>{
  const {input,admission,output}=await scenario(false,wait);
  expect(adaptivePrefixDecision(input,admission,output,budget)).toMatchObject({horizon:1,verdict:{actionable:verdict}});
  expect(adaptivePrefixDecision({...input,decisionFirst:false},admission,output,budget)).toBeUndefined();
});

it('reuses a translated spectral certificate without changing windows, work debit, or snapshot authority',async()=>{
  const {admission:{plan,forecastIdentity,priors}}=await scenario(false,false);
  const first=structuredClone(plan);
  first.spectralCertified=false;
  first.descriptor={...first.descriptor,events:[{day:1,refs:[{lawId:'regular-box-v1',count:1}]}]};
  for(const date of first.dates)for(const cohort of date.cohorts)cohort.rawMax=[100,100,100];
  const next={...structuredClone(first),sid:20,stock:[20,0,10] as [number,number,number],pieceCaps:[800,800,800] as [number,number,number]};
  const cold=structuredClone(next);
  certifyJointSourcePlan(first,priors,budget);
  certifyJointSourcePlan(cold,priors,budget);
  const cache=new ServiceH14SessionCache();
  cache.rememberSpectral(forecastIdentity,first);
  const other=structuredClone(next);
  cache.restoreSpectral(forecastIdentity,next,noop);
  expect(next).toEqual(cold);
  cache.restoreSpectral({...forecastIdentity,snapshotHash:'b'.repeat(64)},other,noop);
  expect(other.spectralCertified).toBe(false);
});

it('streams and acknowledges all 15 dates by default with changing inventory',async()=>{
  const asOf='2026-09-30T08:00:00.000Z';
  const snapshot=structuredClone(buildCertifiedSupplySnapshot({
    asOf,revision:'track-c-stream',sourceHash:'a'.repeat(64),soloPeriods:[],collaborationPeriods:[],sourceStatus:'healthy',
  }));
  snapshot.version='certified-daily-v2';
  snapshot.rules=[{id:'test-rule',effectiveFrom:'2020-01-01T00:00:00Z',effectiveUntil:null,
    dispatch:[{lawId:'deterministic:10,0,0',count:1}],normalShop:[],collaborationShop:[],soloDays:[],provenance:['fixture']}];
  snapshot.events=[{id:'dispatch:2026-10-01',gameDate:'2026-10-01',at:dayAt(asOf,1),kind:'dispatch',status:'confirmed',
    refs:snapshot.rules[0]!.dispatch,ruleId:'test-rule'}];
  snapshot.sourceStatus='healthy';
  snapshot.warnings=[];
  snapshot.coverage.future={...snapshot.coverage.future,complete:true,missing:[]};
  const input:ServiceH14DecisionInput={grade:'SR',level:14,exp:2900,stock:[0,0,0],asOf,snapshot};
  const forecastIdentity=await createCertifiedForecastIdentity(snapshot);
  const priors=validate(input),work=new ServiceH14WorkBudget(input,{},performance.now());
  const plan=await prepareJointSourcePlan(input,forecastIdentity,encode(input.grade,input.level,input.exp),priors,work);
  const admission:ServiceH14Admission={forecastIdentity,plan,priors,inputSha256:'b'.repeat(64),
    retainedBytes:work.managedPayloadBytes,workspaceBound:work.managedPayloadPeakBytes,release:noop};
  work.release(admission.retainedBytes);
  const request:ServiceH14Request={type:'calculate',id:1,generation:1,sessionId:'stream',input,inputSha256:admission.inputSha256,
    forecastIdentity,profile:SERVICE_H14_PROFILE,deadlineAt:Date.now()+15_000};
  const out=await runServiceH14Request(request,admission,work,undefined,()=>readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`));
  expect(out.status).toBe('complete');
  expect(out.records.map(r=>r.value.p.estimate)).toEqual([0,...Array<number>(14).fill(1)]);
  expect(out.sourceCertificate?.completedThrough).toBe(14);
  expect(out.prefixDecision).toBeUndefined();
});
