/** Run with node --test --test-concurrency=1 stoppingUpper.test.mjs. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {stoppingUpper,waitingStopAllowanceAtStart} from './stoppingUpper.ts';
import {stages, tables} from './abortTable.ts';
import {EDGES} from '../../certified/game.ts';
import {DISPATCH_CLASSES,BOX_LAWS,CERTIFIED_SUPPLY_LAWS,getCertifiedLawDistribution}
  from '../../../shared/certifiedSupplyLaws.ts';
const model={edges:EDGES,dispatch:DISPATCH_CLASSES,boxes:BOX_LAWS};
const DAY=86400000,Q=2**38;
let reserved=0;
const budget={check(){},reserve(n){reserved+=n;assert(reserved<1024*1024)},release(n){reserved-=n;assert.equal(reserved,0)}};
// Include private kernels in this test's in-memory module only. The public API
// and all integration tests use the unmodified production-candidate code.
const kernelSource=readFileSync(new URL('./stoppingUpper.ts',import.meta.url),'utf8').replace(
  "'./abortTable.ts'",JSON.stringify(new URL('./abortTable.ts',import.meta.url).href));
const kernel=await import('data:text/javascript;base64,'+
  Buffer.from(stripTypeScriptTypes(kernelSource+'\nexport {chainFor,stoppedGroup};')).toString('base64'));
const mem=[new Float64Array(32768),new Float64Array(32768)];
function fixture(weekly=1,shop=7,delay=DAY,sid=593,stock=[10,0,0]){
 const asOfMs=1_800_000_000_000;
 const dates=[],events=[],epochs=[],records=[];
 for(let day=0;day<=14;day++){
  const prefixKey='synthetic-'+day;
  dates.push({day,prefixKey});
  // Always valid but deliberately loose upper envelopes, except D0 here.
  records.push({day,prefixKey,p:{upper:day?1:sid===593&&stock.join()==='10,0,0'?0.1:1}});
  if(day){
   epochs.push({day,at:asOfMs+delay+(day-1)*DAY});
   const refs=[{count:1,lawId:'dispatch-board-v1'}];
   if(day===weekly||day===weekly+7)refs.push({count:1,lawId:'deterministic:10,10,0'});
   if(day===shop||day===shop+7)refs.push({count:5,lawId:'box-ii-v1'});
   events.push({day,refs});
  }
 }
 const snapshotVersion='certified-daily-v4';
 const plan={stock,sid,dates,snapshotVersion,algorithm:'joint-spectral-mixture-v3',streamKind:'prior-mixture',
   sourceIdentity:'synthetic-low-level-test-only',spectralCertified:true,cohortCount:4,
   descriptor:{snapshotVersion,events,dependence:'independent-days-given-cohort',cohortCount:4,laws:CERTIFIED_SUPPLY_LAWS}};
 return {sid,stock,plan,records,asOfMs,epochs,model,budget};
}

test('exact SR14 optimum, millisecond boundaries and all supported calendar phases',()=>{
 for(const dt of [1,2,17280001,DAY-1,DAY]){
  // SR14 2300 XP. Initial blue succeeds with 1/10. One guaranteed blue and
  // purple arrive at the next receipt, enough to finish under all outcomes.
  const r=stoppingUpper(fixture(1,4,dt));
  const D=BigInt(DAY*400),res=BigInt(Q),a=BigInt(dt);
  assert.equal(r.waitStopAllowance,0);assert.equal(r.anyStopAllowance,0);
  for(const [value,den,n] of [[r.waitUpper,D,D-a],[r.anyUpper,10n*D,10n*D-9n*a]]){
   const slack=BigInt(value*Q)*den-res*n;
   assert(slack>=0n&&slack<=2n*den);
  }
 }
 for(let w=1;w<=7;w++)for(let b=1;b<=7;b++){
  const a=stoppingUpper(fixture(w,b,DAY,0,[30,10,10]));
  assert(a&&a.waitUpper<=1&&a.anyUpper===1);
  assert.equal(a.weeklyAfterShop, w===b%7+1);
 }
 assert.equal(reserved,0);
});
test('the first-day STOP allowance needs the full calendar but no future probability estimates',()=>{
 for(let w=1;w<=7;w++)for(let b=1;b<=7;b++){
  const x=fixture(w,b,DAY-7,0,[115,22,50]);
  const ref=stoppingUpper(x);
  assert(ref);
  const d0={...x,records:x.records.slice(0,1),plan:{...x.plan,spectralCertified:false}};
  assert.equal(stoppingUpper(d0),undefined);
  assert.equal(waitingStopAllowanceAtStart(d0),ref.waitStopAllowance);
  assert.equal(waitingStopAllowanceAtStart({...d0,records:[]}),undefined);
  assert.equal(waitingStopAllowanceAtStart({...d0,records:x.records.slice(0,2)}),undefined);
  assert.equal(waitingStopAllowanceAtStart({...d0,epochs:x.epochs.slice(0,13)}),undefined);
  assert.equal(waitingStopAllowanceAtStart({...d0,stock:[11,22,54]}),undefined);
  d0.plan.descriptor.snapshotVersion='certified-daily-v5';
  assert.equal(waitingStopAllowanceAtStart(d0),undefined);
 }
 const z=fixture(1,2,DAY-1,30,[31,23,45]);
 const d0={...z,records:z.records.slice(0,1)};
 assert.throws(()=>waitingStopAllowanceAtStart({...d0,budget:{...budget,reserve(n){reserved+=n;throw Error('memory')}}}),/memory/);
 assert.equal(reserved,0);
});
test('input rejection and budget cleanup',()=>{
 const mod=x=>({...structuredClone({...fixture(),budget:null}),budget});
 for(const mutate of [
  a=>a.plan.descriptor.laws[0].kind='finite', a=>a.plan.descriptor.events[1].refs[0].lawId='regular-box-v1',
  a=>a.plan.descriptor.events[0].refs[0].count=2, a=>a.plan.descriptor.cohortCount=3,
  a=>a.plan.descriptor.snapshotVersion='certified-daily-v5', a=>a.plan.descriptor.dependence='dependent',
  a=>a.plan.spectralCertified=false, a=>a.plan.sid=1, a=>a.stock=[1,2,3],
  a=>a.epochs.pop(), a=>a.epochs[4].at++, a=>a.records[3].day++, a=>a.records[4].prefixKey+='x',
  a=>a.records[10].p.upper=NaN, a=>a.records.pop(), a=>a.model.edges[432][2][0]++,
  a=>a.model.dispatch[4].weight++, a=>a.model.boxes.boxII[0].mass.n++,
 ]){const a=mod();mutate(a);assert.equal(stoppingUpper(a),undefined);}
 let ticks=10;
 const a=fixture(3,7,DAY,0,[350,180,60]);
 assert.throws(()=>stoppingUpper({...a,budget:{...budget,check(){if(!(--ticks))throw Error('deadline')}}}),/deadline/);
 assert.equal(reserved,0);
});
const weights=Array.from({length:32},(_,n)=>1000n**BigInt(n));
const gcd=(a,b)=>{while(b){const r=a%b;a=b;b=r}return a};
function measure(c){
 const rows=getCertifiedLawDistribution({lawId:'dispatch-board-v1',count:1},c);
 const den=rows.reduce((s,{mass})=>s/gcd(s,mass.d)*mass.d,1n),mass=new Map();
 for(const {pieces,mass:w} of rows){
   const u=pieces.map(x=>Math.floor(x/10));
   mass.set(u.join(),(mass.get(u.join())??0n)+w.n*(den/w.d));
 }
 const pmf=[...mass].map(([k,m])=>[k.split(',').map(Number),m]);
 assert.equal(pmf.reduce((s,r)=>s+r[1],0n),den);
 return {pmf,den};
}
// Exact independent DP over every physical EXP coordinate. The adversary
// can adapt the order of spending to every previous roll. No clipping,
// pessimistic progression, or reverse-order shortcut from the module.
function oracle(chain,penalty){
 const memo=new Map();
 function value(s,u){
  if(s>=450)return 0n;
  const key=s+':'+u.join();if(memo.has(key))return memo.get(key);
  let z=-1n;
  for(let k=0;k<3;k++)if(u[k]){
   const rem=u.slice();rem[k]--;
   const [a,g,n]=EDGES[s][k];
   const p=BigInt(a)*value(g,rem)+BigInt(1000-a)*value(n,rem);
   if(p>z)z=p;
  }
  if(z<0n){
   const j=chain.findLastIndex(n=>n.sid<=s);
   assert(j>=0);
   z=BigInt(penalty[j]);
  }
  memo.set(key,z);return z;
 }
 return value;
}
test('compressed and reversed order bounds dominate independent exact EXP DP',()=>{
 let comparisons=0;
 for(const s of [0,9,38,47,50,94,99,100,148,149,150,295,300,319,358,387,429,449]){
  const chain=kernel.chainFor(s,model);
  for(let active=1;active<=chain.length;active++){
   const penalty=chain.map((_,i)=>i<active?9_000_000_000-1_700_000_001*i:0);
   const compare=oracle(chain,penalty);
   for(let b=0;b<6;b++)for(let p=0;p<4;p++)for(let y=0;y<3;y++){
    const u=[b,p,y],stock=u.map(x=>x*10);
    const high=kernel.stoppedGroup(chain,stock,penalty,0,0,0,mem,budget,[]);
    assert(BigInt(high)*weights[b+p+y]>=compare(s,u));
    comparisons++;
   }
  }
 }
 console.log('Full-state comparisons',comparisons);
});
test('actual one-board joint mass, adversarial ordering, and mixed priors',()=>{
 const laws=[0,1,2,3].map(measure);
 let count=0;
 for(const [s,base] of [[0,[3,2,1]],[49,[1,3,2]],[137,[2,1,0]],[151,[2,2,1]],[300,[5,1,1]],[378,[3,2,1]],[429,[1,0,1]]]){
  const chain=kernel.chainFor(s,model);
  const penalty=chain.map((_,i)=>8_000_000_000-i*1_600_000_001);
  const compare=oracle(chain,penalty);
  for(const [c,{pmf,den}] of laws.entries()){
   const prior=[0,1,2,3].map(i=>i===c?32768:0);
   const z=kernel.stoppedGroup(chain,base.map(v=>10*v),penalty,1,0,0,mem,budget,prior);
   const loose=kernel.stoppedGroup(chain,base.map(v=>10*v),penalty,1,0,0,mem,budget,[]);
   let weighted=0n;
   for(const [added,m] of pmf){
    const u=base.map((v,j)=>v+added[j]);
    weighted+=m*compare(s,u)*weights[24-u[0]-u[1]-u[2]];
   }
   assert(BigInt(z)*weights[24]*den>=weighted);
   assert(loose>=z);
   count++;
  }
 }
 console.log('Exact projected law comparisons',count);
});
test('table shapes and monotonicity of lower envelopes',()=>{
 for(const [k,{rescue,q}] of Object.entries(tables)){
  assert(q.every((x,i)=>x>=0&&x<=(i?q[i-1]:32768)));
  for(const r of rescue){
   assert.equal(r.length,stages.length);assert(r.every(x=>x>=0&&x<=2**26));
   for(const route of [[0,1,2,4,5,6,7,8,9],[3,4,5,6,7,8,9]]){
    assert(route.every((j,i)=>!i||r[route[i-1]]<=r[j]));
   }
   // The tested suffix envelope itself also excludes profitable abandonment
   // from SR10 at all supported times.
   assert(r.at(-1)*400>=Math.floor(Number(k)/10)*(2**26));
  }
 }
});
