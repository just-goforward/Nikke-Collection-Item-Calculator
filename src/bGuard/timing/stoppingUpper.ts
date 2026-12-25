/**
 * Independent, fail-closed strengthening for the full adaptive H14 score.
 * The full upper needs the verified date loop. Opening proofs only use the
 * admitted D0 record and the entire calendar from createAdaptiveSource.
 * The caller still intersects with all older applicable ceilings.
 * See PROOF.md. This module never authenticates an input or authorizes display.
 */
import {corners, expectedBoxes, expectedClasses, expectedRates, oneUse, stages, tables, tails} from './abortTable.ts';

type Stock = readonly [number, number, number];
type Budget = {check(): void; reserve(bytes:number):void; release(bytes:number):void};
type LawRow = {pieces:Stock; mass:{n:bigint;d:bigint}};
type Model = {
  edges: readonly (readonly (readonly number[])[])[];
  dispatch: readonly {weight:number;keep:boolean;raw:readonly number[]}[];
  boxes: {regular: readonly LawRow[]; boxII: readonly LawRow[]};
};
type Plan = {
  stock: Stock; sid:number; algorithm:string; streamKind:string;
  snapshotVersion:string; cohortCount:number; spectralCertified: boolean;
  sourceIdentity:string;
  descriptor: {
    snapshotVersion:string; dependence:string; cohortCount:number;
    laws:readonly {id:string;kind:string;modelVersion:string}[];
    events:readonly {day:number;refs:readonly {lawId:string;count:number}[]}[];
  };
  dates: readonly {day:number;prefixKey:string}[];
};
type DateRow = {day:number;prefixKey:string;p:{upper:number}};
export type StoppingUpperInput = {
  sid:number; stock:Stock; plan:Plan; asOfMs:number;
  epochs: readonly {day:number;at:number}[];
  records:readonly DateRow[];
  model:Model; budget:Budget;
  /** If supplied, these must be the exact priors from this same admission. */
  priors?:readonly {n:bigint;d:bigint}[] | undefined;
};
export type StoppingUpperResult = {
  /** First wait is mandatory. Immediate termination or use is disallowed. */
  waitUpper:number;
  /** Includes immediate STOP, NOW and WAIT. */
  anyUpper:number;
  /** Bound on the additive utility correction for a possible early STOP. */
  waitStopAllowance:number;
  anyStopAllowance:number;
  /** The yellow-only proof requires the weekly reward one day after the shop. */
  weeklyAfterShop:boolean;
};

const DAY=86_400_000, TOLL=BigInt(DAY*400);
const Q=2**38, SCALE=BigInt(Q), MASS=2**15, PROB=2**26;
const MAX_CELLS=32_768, BYTES=16*MAX_CELLS+64*1024;
const fixed=(m:number)=>Math.ceil(m*Q);
const ceilDiv=(a:bigint,b:bigint)=>(a+b-1n)/b; // a>=0
const validStock=(stock:Stock)=>stock.length===3&&[0,1,2].every(k=>{
  const x=stock[k]!;return Number.isSafeInteger(x)&&x>=0&&x<=Number.MAX_SAFE_INTEGER-256;
});
const same=(a:readonly number[],b:readonly number[])=>a.length===b.length&&b.every((x,i)=>a[i]===x);

// Validate the model that generated the lower envelopes. No string hash alone
// establishes physical-law or transition compatibility.
function compatibleModel(model:Model):boolean {
  if(model.edges.length!==601||model.dispatch.length!==expectedClasses.length)return false;
  for(let i=0;i<expectedClasses.length;i++){
    const c=model.dispatch[i];if(!c||!same([c.weight,Number(c.keep),...c.raw],expectedClasses[i]!))return false;
  }
  for(const [j,law] of [model.boxes.regular,model.boxes.boxII].entries()){
    const expected=expectedBoxes[j]!;
    if(law.length!==expected.length)return false;
    for(let i=0;i<law.length;i++){
      const a=law[i],b=expected[i]!;
      if(!a||!same(a.pieces,b.slice(0,3))||a.mass.n!==BigInt(b[3])||a.mass.d!==BigInt(b[4]))return false;
    }
  }
  for(let s=0;s<600;s++){
    const block=s<150?50:150, edge=model.edges[s],end=(Math.floor(s/block)+1)*block;
    const g=end===150?300:end;
    const rates=expectedRates[s<150?Math.floor(s/10):15+Math.floor((s-150)/30)]!;
    if(!edge||edge.length!==3)return false;
    for(let k=0;k<3;k++){
      const e=edge[k],n=s+(k===0?2:k===1?5:10);
      if(!e||e[0]!==rates[k]||e[1]!==g||e[2]!== (n>=end?g:n))return false;
    }
  }
  return oneUse.every(v=>v*12*400>1000*PROB);
}

function calendar(input:StoppingUpperInput, openingOnly=false) {
  const {plan:p,epochs,records,sid,stock,asOfMs}=input;
  const d=p.descriptor;
  if(!Number.isInteger(sid)||sid<0||sid>=600||p.sid!==sid||!validStock(stock)||!same(p.stock,stock)||
     !Number.isSafeInteger(asOfMs)||asOfMs<=0||p.algorithm!=='joint-spectral-mixture-v3'||
     p.streamKind!=='prior-mixture'||(!openingOnly&&!p.spectralCertified)||!p.sourceIdentity||
     p.snapshotVersion!=='certified-daily-v4'||d.snapshotVersion!==p.snapshotVersion||
     d.dependence!=='independent-days-given-cohort'||p.cohortCount!==4||d.cohortCount!==4||
     records.length!==(openingOnly?1:15)||epochs.length!==14||p.dates.length!==15||d.laws.length!==3)return;
  const ids=new Set(['dispatch-board-v1','box-ii-v1','regular-box-v1']);
  for(const law of d.laws)if('outcomes' in law||'outcomesByCohort' in law||!ids.delete(law.id)||law.modelVersion!=='documented-physical-supply-v2'||
    law.kind!==(law.id==='dispatch-board-v1'?'dispatch':'box'))return;
  const elapsed=Array<number>(15).fill(0);
  for(let day=0;day<=14;day++){
    const row=records[day],date=p.dates[day];
    if(!date||date.day!==day||!date.prefixKey)return;
    if((!openingOnly||day===0) && (!row||row.day!==day||row.prefixKey!==date.prefixKey||
       !(row.p.upper>=0&&row.p.upper<=1)))return;
    if(day){
      const e=epochs[day-1];
      if(!e||e.day!==day||!Number.isSafeInteger(e.at))return;
      elapsed[day]=e.at-asOfMs;
      const step=elapsed[day]!-elapsed[day-1]!;
      if(step<=0||step>DAY||(day>1&&step!==DAY))return;
    }
  }
  const dispatch=Array<number>(15).fill(0),weekly=dispatch.slice(),shop=dispatch.slice();
  for(const e of d.events){
    if(!Number.isInteger(e.day)||e.day<1||e.day>14||!e.refs.length)return;
    for(const r of e.refs){
      if(r.lawId==='dispatch-board-v1'&&r.count===1)dispatch[e.day]!++;
      else if(r.lawId==='deterministic:10,10,0'&&r.count===1)weekly[e.day]!++;
      else if(r.lawId==='box-ii-v1'&&r.count===5)shop[e.day]!++;
      else return;
    }
  }
  // Two complete 7-day cycles, each with one shop and one fixed payment.
  for(const counts of [weekly,shop]){
    const first=counts.indexOf(1);
    if(first<1||first>7||counts.some((v,i)=>v!==Number(i===first||i===first+7)))return;
  }
  for(let i=1;i<=14;i++){
    if(dispatch[i]!==1)return;
    weekly[i]!+=weekly[i-1]!;shop[i]!+=shop[i-1]!;
  }
  return {elapsed,weekly,shop};
}

/**
 * These opening proofs were generated from the entire law, independently of
 * per-day success estimates. For a D0 certificate check the entire schedule
 * and all model parameters, but never treat it as a completed date stream.
 */
export function openingCalendarAtStart(input: StoppingUpperInput) {
  input.budget.check();
  const dates = calendar(input, true);
  if (!dates || dates.weekly.indexOf(1) !== dates.shop.indexOf(1) % 7 + 1 ||
      !compatibleModel(input.model)) return;
  return { weeklyAfterShop: true, shopDay: dates.shop.indexOf(1) } as const;
}

type ChainNode={sid:number;slot:number;rates:Stock;distance:number};
function chainFor(sid:number,model:Model): ChainNode[] {
  const chain:ChainNode[]=[];
  // A pessimistic process loses ordinary XP until the next great success.
  // It never advances ahead of the true process under a shared roll.
  while(sid<450){
    const e=model.edges[sid]!,block=sid<150?50:150;
    let slot=0;while(stages[slot+1]!<=sid)slot++;
    const prob=(k:number)=>e[k]![1]===e[k]![2]?1000:e[k]![0]!;
    chain.push({sid,slot,rates:[prob(0),prob(1),prob(2)],distance:block-sid%block});
    sid=e[0]![1]!;
  }
  return chain;
}

function priorMasses(priors:StoppingUpperInput['priors']):number[]{
  if(!priors||priors.length!==4)return [];
  let n=0n,d=1n;
  const out=[];
  for(const w of priors){
    if(w.n<0n||w.n>w.d||w.d<=0n||w.d>2n**256n)return [];
    n=n*w.d+w.n*d;d*=w.d;
    out.push(Number(w.n*BigInt(MASS)/w.d));
  }
  return n===d?out:[];
}

// Bound every adaptive order of all items available by the interval start.
// Extra items can be deleted by monotone coupling. DP transitions are exact
// integer numerators below 2^48, rounded upwards after division by 1000.
function stoppedGroup(chain:ChainNode[],stock:Stock,penalty:number[],rounds:number,shops:number,weekly:number,
                      memory:Float64Array[],budget:Budget,prior:number[]):number {
  if(!chain.length||!penalty[0])return 0;
  const mass=rounds?tables[rounds*10+shops]!.q:[];
  const b0=Math.floor(stock[0]/10)+weekly,p0=Math.floor(stock[1]/10)+weekly,y0=Math.floor(stock[2]/10);
  // Clipping removes guaranteed usable stock. This only raises the bound.
  const tail=rounds?tails[rounds*10+shops]:undefined;
  const B=Math.min(b0+(rounds?15:0),63),P=Math.min(p0+(tail?6:rounds?2:0),31),Y=Math.min(y0+(tail?4:0),15);
  const d1=Y+1,d0=(P+1)*d1,size=(B+1)*d0;
  if(size>MAX_CELLS)return penalty[0]!;
  let after=memory[0]!,now=memory[1]!;
  after.fill(0,0,size);
  for(let j=chain.length-1;j>=0;j--){
    const row=chain[j]!,bound=penalty[j]!;
    if(!bound)continue;
    const [r0,r1,r2]=row.rates;
    const nextLoss=penalty[j+1]??0;
    if(!nextLoss){
      // In the last relevant block a great or enough XP makes the
      // penalty zero. Every nonzero path therefore has only ordinary
      // rolls. Optimize that deterministic ordering backwards by its LAST
      // colour. Before that colour the exact XP used is known from counts.
      const width=row.sid<150?10:30;
      const rank=(xp:number)=>expectedRates[row.sid<150?Math.floor((row.sid+xp)/width):15+Math.floor((row.sid+xp-150)/width)]!;
      for(let b=0,i=0;b<=B;b++){
        budget.check();
        for(let p=0;p<=P;p++)for(let y=0;y<=Y;y++,i++){
          if(!i){now[i]=bound;continue;}
          const gain=2*b+5*p+10*y;
          if(gain>=row.distance){now[i]=0;continue;}
          let x=0;
          if(b)x=(1000-rank(gain-2)[0])*now[i-d0]!;
          if(p)x=Math.max(x,(1000-rank(gain-5)[1])*now[i-d1]!);
          if(y)x=Math.max(x,(1000-rank(gain-10)[2])*now[i-1]!);
          const rest=x%1000;
          now[i]=(x-rest)/1000+Number(rest!==0);
        }
      }
      const swap=after;after=now;now=swap;
      continue;
    }
    for(let b=0,i=0;b<=B;b++){
      budget.check();
      for(let p=0;p<=P;p++)for(let y=0;y<=Y;y++,i++){
        if(i===0){now[i]=bound;continue;}
        const cap=2*b+5*p+10*y>=row.distance?nextLoss:bound;
        if(!cap){now[i]=0;continue;}
        let x=0;
        if(b)x=r0*after[i-d0]!+(1000-r0)*now[i-d0]!;
        if(p)x=Math.max(x,r1*after[i-d1]!+(1000-r1)*now[i-d1]!);
        if(y)x=Math.max(x,r2*after[i-1]!+(1000-r2)*now[i-1]!);
        const rest=x%1000;
        now[i]=Math.min(cap,(x-rest)/1000+Number(rest!==0));
      }
    }
    const swap=after;after=now;now=swap;
  }
  const read=(b:number,p:number,y=0)=>after[Math.min(B,b0+b)*d0+Math.min(P,p0+p)*d1+Math.min(Y,y0+y)]!;
  let last=MASS,sum=0,previous=read(0,0);
  // Exact integer layer weights. q_j lower-bounds the probability of having
  // all coordinates of corner j. Neither cross-colour nor cohort independence
  // is used to combine the nested events.
  for(let i=0;i<mass.length;i++){
    const q=mass[i]!,c=corners[i]!;
    sum+=previous*(last-q);last=q;
    if(!q)break;
    previous=Math.min(previous,read(c[0],c[1]));
  }
  sum+=previous*last;
  const nested=Math.ceil(sum/MASS);
  if(!tail||!nested)return nested;
  // An independent upper bound. For each cohort integrate the (P,Y)
  // projection exactly up to the omitted mass, and charge the worst loss
  // from missing each successive blue kit. No independence of colours.
  const drops=new Float64Array(15*35);
  const final=Array<number>(35).fill(0);
  for(let p=0;p<=6;p++)for(let y=0;y<=4;y++){
    let old=read(0,p,y);
    for(let b=0;b<15;b++){
      const next=read(b+1,p,y);
      drops[b*35+5*p+y]=Math.max(0,old-next);
      old=next;
    }
    final[5*p+y]=old;
  }
  const ranked=Array.from({length:15},(_,i)=>Array.from({length:35},(_,j)=>j).sort((x,y)=>
    drops[i*35+y]!-drops[i*35+x]!));
  let worst=0,weighted=0,unallocated=MASS;
  for(let c=0;c<4;c++){
    const {py,blue}=tail[c]!;
    let subtotal=0,residual=MASS;
    for(let i=0;i<35;i++){
      subtotal+=py[i]!*final[i]!;
      residual-=py[i]!;
    }
    subtotal+=residual*read(0,0);
    for(let i=0;i<15;i++){
      // The unknown part of the (P,Y) marginal may have the largest
      // deficit. Give it first claim, then greedily exhaust in order.
      const rank=ranked[i]!;
      let left=blue[i]!;
      const initial=Math.min(left,residual);
      subtotal+=initial*drops[35*i+rank[0]!]!;
      left-=initial;
      for(let j=0;j<35&&left;j++){
        const z=rank[j]!,loss=drops[35*i+z]!;
        if(!loss)break;
        const used=Math.min(left,py[z]!);
        subtotal+=used*loss;
        left-=used;
      }
    }
    const value=Math.min(read(0,0),Math.ceil(subtotal/MASS));
    worst=Math.max(worst,value);
    const w=prior[c]??0;
    weighted+=w*value; unallocated-=w;
  }
  return Math.min(nested,Math.ceil((weighted+unallocated*worst)/MASS));
}

function stoppingPenalties(input:StoppingUpperInput,dates:NonNullable<ReturnType<typeof calendar>>,withCurrent:boolean) {
  const {model,budget,stock,sid}=input;
  const {elapsed,weekly,shop}=dates;
  const t=elapsed[14]!;
  const chain=chainFor(sid,model);
  try {
    budget.reserve(BYTES);
    const prior=priorMasses(input.priors);
    const memory=[new Float64Array(MAX_CELLS),new Float64Array(MAX_CELLS)];
    const losses:number[][]=[];
    for(let day=0;day<14;day++){
      const n=14-day,m=shop[14]!-shop[day]!,f=weekly[14]!-weekly[day]!;
      const values=tables[n*10+m]?.rescue[f-Math.floor(n/7)];
      if(!values)return;
      const toll=Number(ceilDiv(BigInt(t-elapsed[day]!)*SCALE,TOLL));
      const row=chain.map(v=>Math.max(0,toll-values[v.slot]!*(Q/PROB)));
      // Ensure a nonincreasing penalty on the compressed grade route.
      for(let j=row.length-2;j>=0;j--)row[j]=Math.max(row[j]!,row[j+1]!);
      losses.push(row);
    }
    const cost=(a:number,b:number)=>{
      const envelope=losses[a]!.slice();
      for(let d=a+1;d<=b;d++)for(let j=0;j<chain.length;j++)
        envelope[j]=Math.max(envelope[j]!,losses[d]![j]!);
      return stoppedGroup(chain,stock,envelope,a,shop[a]!,weekly[a]!,memory,budget,prior);
    };
    // Grouping choices only affect sharpness. A day belongs to exactly one group.
    const waitExtra=cost(1,4)+cost(5,10)+cost(11,11)+cost(12,13);
    const anyExtra=withCurrent ? waitExtra+cost(0,0) : waitExtra;
    budget.check();
    return {waitExtra,anyExtra};
  } finally {budget.release(BYTES);}
}

/** Only the early STOP allowance is independent of daily completion values.
 * No date score or action is inferred from a partial source stream. */
export function waitingStopAllowanceAtStart(input:StoppingUpperInput):number|undefined {
  input.budget.check();
  const dates=calendar(input,true);
  if(!dates||!compatibleModel(input.model))return;
  const penalties=stoppingPenalties(input,dates,false);
  return penalties && penalties.waitExtra/Q;
}

export function stoppingUpper(input:StoppingUpperInput):StoppingUpperResult|undefined {
  const {model,budget,records}=input;
  budget.check();
  const dates=calendar(input);
  if(!dates||!compatibleModel(model))return;
  const penalties=stoppingPenalties(input,dates,true);
  if(!penalties)return;
  const {waitExtra,anyExtra}=penalties;
  const {elapsed,weekly,shop}=dates;
  const t=elapsed[14]!;
  let base=BigInt(fixed(records[14]!.p.upper))*TOLL-BigInt(t)*SCALE;
  for(let i=1;i<14;i++)base+=BigInt(elapsed[i+1]!-elapsed[i]!)*BigInt(fixed(records[i]!.p.upper));
  const score=(a:bigint,extra:number)=>Math.min(1,(Number(ceilDiv(a<0n?0n:a,TOLL))+extra)/Q);
  // Clamping base before the correction is deliberately conservative.
  const waitUpper=score(base,waitExtra);
  base+=BigInt(elapsed[1]!)*BigInt(fixed(records[0]!.p.upper));
  const anyUpper=score(base,anyExtra);
  budget.check();
  const weeklyAfterShop = weekly.indexOf(1) === shop.indexOf(1) % 7 + 1;
  return {waitUpper,anyUpper,waitStopAllowance:waitExtra/Q,anyStopAllowance:anyExtra/Q,weeklyAfterShop};
}
