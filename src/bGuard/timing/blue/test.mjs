import assert from 'node:assert/strict';
import { blueOpeningInterval as check } from '../blueOpening.ts';
import { readFileSync } from 'node:fs';
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n');
const detail = new Map(rows.map(line => {
  const [h,j,r,v] = line.split(' ').map(Number);
  return [j*7000+(h-1)*1000+r,v];
}));
assert.equal(detail.size,14000);
import { EDGES } from '../../../certified/game.ts';
import { BOX_LAWS, DISPATCH_CLASSES, CERTIFIED_SUPPLY_LAWS } from '../../../../shared/certifiedSupplyLaws.ts';
const current = {status:'preserve',kit:null,pieces:0,uses:0,optimalActionMask:0,h7Applied:false,
  certification:'b_guard_exact_rational_v1',value:{successP:{numerator:'0',denominator:'1'}}};
const start = {kind:'adaptive_d0_bound',certifiedThrough:0};
function make(sid,h,stock,delay=1,full=false) {
  const rows = Array.from({length:15},(_,day)=>({day,prefixKey:String(day),p:{upper:day?1:0}}));
  const events = rows.slice(1).map(({day})=>{
    const refs=[{lawId:'dispatch-board-v1',count:1}];
    if ((day-h)%7===0) refs.push({lawId:'box-ii-v1',count:5});
    if ((day-h-1)%7===0) refs.push({lawId:'deterministic:10,10,0',count:1});
    return {day,refs};
  });
  const plan={sid,stock,algorithm:'joint-spectral-mixture-v3',streamKind:'prior-mixture',
    snapshotVersion:'certified-daily-v4',cohortCount:4,spectralCertified:full,sourceIdentity:'fixture',
    dates:rows,descriptor:{laws:CERTIFIED_SUPPLY_LAWS,events:events.reverse(),cohortCount:4,
      snapshotVersion:'certified-daily-v4',dependence:'independent-days-given-cohort'}};
  const dayMs=86_400_000,asOfMs=10*dayMs;
  return {sid,stock,plan,asOfMs,budget:{check(){}},records:full?rows:rows.slice(0,1),
    epochs:rows.slice(1).map(({day})=>({day,at:asOfMs+delay+(day-1)*dayMs})),
    priors:[1n,2n,3n,1n].map(n=>({n,d:7n})),model:{edges:EDGES,dispatch:DISPATCH_CLASSES,boxes:BOX_LAWS}};
}
let eligible=0,total=0;
for (const sid of [0,150]) for(let h=1;h<=7;h++){
  for(let r=0;r<1000;r++){
    const y=Math.floor(r/100), stock=[10+r%10,Math.floor(r/10)%10,y];
    const full=r%2===0, evidence=make(sid,h,stock,full?1:86_400_000,full);
    const got=check(evidence,current,14,full?undefined:start);
    const ticks=detail.get((sid===0?0:7000)+(h-1)*1000+r);
    assert.ok(ticks>0);
    if(400*ticks>2**30)assert.equal(got,undefined);
    else {
      assert.ok(got && got.lower===0 && got.upper>=ticks/2**30 && 400*got.upper<=1);
      eligible++;
    }
    total++;
  }
}
assert.equal(eligible,14000);
const fixture=()=>make(150,4,[15,5,5]);
assert.ok(check(fixture(),current,14,start));
const bad=[
 e=>e.sid++,e=>e.stock[2]=10,e=>e.stock[0]=9,e=>e.stock[0]=20,e=>e.stock[1]=-1,e=>e.stock[0]=10.1,
 e=>e.priors[0].n++,e=>e.priors.pop(),e=>delete e.priors[1],e=>e.records.push(e.records[0]),
 e=>e.epochs[2].at--,e=>e.epochs.pop(),e=>e.asOfMs++,e=>e.plan.snapshotVersion='certified-daily-v5',
 e=>e.plan.descriptor.events.pop(),e=>e.plan.descriptor.events[0].refs.push({lawId:'regular-box-v1',count:1}),
 e=>e.plan.descriptor.events.find(v=>v.day===4).refs.at(-1).count--,
 e=>e.plan.descriptor.laws=e.plan.descriptor.laws.map(x=>({...x,outcomes:[]})),
 e=>e.plan.sourceIdentity='',e=>e.plan.descriptor.dependence='independent',
 e=>e.model.edges=e.model.edges.map((v,i)=>i===200?[]:v),e=>e.model.dispatch=[],
 e=>e.model.boxes={...e.model.boxes,boxII:[]},e=>e.records=[{...e.records[0],prefixKey:'wrong'}]
];
for(const mutate of bad){
 const e=fixture();mutate(e);assert.equal(check(e,current,14,start),undefined,String(mutate));
}
for(const changed of [{status:'complete'},{kit:'blue'},{uses:1},{h7Applied:true},{value:{successP:{numerator:'1',denominator:'2'}}}])
 assert.equal(check(fixture(),{...current,...changed},14,start),undefined);
for(const early of [undefined,{kind:'adaptive_d0_bound',certifiedThrough:1},{kind:'p0_ceiling',certifiedThrough:0}])
 assert.equal(check(fixture(),current,14,early),undefined);
assert.equal(check(fixture(),current,13,start),undefined);
const interrupted=fixture();
interrupted.budget.check=()=>{ throw Error('cancelled') };
assert.throws(()=>check(interrupted,current,14,start), /cancelled/);
const full=make(150,4,[10,3,9],1,true);
full.records[14].prefixKey='other';
full.plan.dates=full.plan.dates.map((d,i)=>({...d,prefixKey:String(i)}));
assert.equal(check(full,current,14,undefined),undefined);
console.log('calendar and current checks',eligible,'/',total);
