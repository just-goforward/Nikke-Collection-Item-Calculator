// Independent, exact arithmetic. All probabilities have a denominator
// 1000^available-uses. Time costs have an additional denominator 400.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const root=process.argv[2];
const lines=(path)=>readFileSync(root+'/'+path,'utf8').trim().split(/\r?\n/);
const raw=lines('law.txt');
let cursor=0;
for(let i=0;i<5;i++)cursor+=1+Number(raw[cursor]);
const edges=Array.from({length:600},()=>Array.from({length:3},()=>raw[cursor++].split(' ').map(Number)));
assert.equal(cursor,raw.length);
const T=lines('stop.tsv').map(x=>BigInt(x.split(' ')[2]));
const Q=1n<<40n,scale=1n<<26n;
const pow=Array.from({length:30},(_,i)=>1000n**BigInt(i));
const sum=u=>u[0]+u[1]+u[2];
const minus=(u,k)=>u.map((n,j)=>n-Number(j===k));
function inventory(r,h,d,start) {
  const t=Math.min(14,d+Number(d>=h));
  return [Math.floor((2+r%3)*t/14),Math.floor((3+Math.floor(r/3)%2)*t/14),start+Math.floor((2+Math.floor(r/2)%2)*t/14)];
}
const max=(a,b)=>a>b?a:b;
const key=(s,u)=>((s*16+u[0])*16+u[1])*16+u[2];
const single=new Map();
function staticP(s,u){
 if(s===600)return pow[sum(u)];
 const i=key(s,u);
 if(single.has(i))return single.get(i);
 let z=0n;
 for(let k=0;k<3;k++)if(u[k]){
   const [p,g,n]=edges[s][k],v=minus(u,k);
   z=max(z,BigInt(p)*staticP(g,v)+BigInt(1000-p)*staticP(n,v));
 }
 single.set(i,z);return z;
}
function reservation(s,u,used,final){
 if(s===600)return pow[sum(u)];
 const k=(Math.floor(s/10)+used+1)%3;
 if(used===7||!u[k])return final?staticP(s,u):0n;
 const [p,g,n]=edges[s][k],v=minus(u,k);
 return BigInt(p)*reservation(g,v,used+1,final)+BigInt(1000-p)*reservation(n,v,used+1,final);
}
// Evaluate a fully adaptive optimal choice under a deterministic synthetic
// calendar. The universal bound uses no rescue property. Voluntary STOP
// at every intermediate state is allowed. Test that bound on these rows.
function optimal(sid,y,r,h){
 const inv=Array.from({length:15},(_,d)=>inventory(r,h,d,0)),memo=new Map();
 const incoming=inv.map((v,d)=>v.map((a,k)=>a-(inv[d-1]?.[k]??0)));
 const future=inv.map(u=>sum(inv[14])-sum(u));
 let stopWins=0;
 function solve(s,u,d){
   const remaining=sum(u)+future[d],z=pow[remaining];
   if(s===600)return 400n*z;
   const i=key(s,u)*16+d;
   if(memo.has(i))return memo.get(i);
   let best=0n;
   if(d<14){
     const w=u.map((x,k)=>x+incoming[d+1][k]);
     best=solve(s,w,d+1)-z;
     if(best<0n)stopWins++;
     best=max(0n,best);
   }
   for(let k=0;k<3;k++)if(u[k]){
     const [p,g,n]=edges[s][k],v=minus(u,k);
     best=max(best,BigInt(p)*solve(g,v,d)+BigInt(1000-p)*solve(n,v,d));
   }
   memo.set(i,best);
   return best;
 }
 const all=y+sum(inv[14]);
 const wait=solve(sid,inventory(r,h,1,y),1)-pow[all];
 // All R10..14 yellow rolls jump immediately to SR5.
 const now=1000n*solve(300,[0,0,y-1],0);
 return {wait,now,den:400n*pow[all],stopWins};
}
function checkUpper(tick,num,den){
 const delta=tick*den-Q*num;
 assert(delta>=0n && delta<100n*den);
}
const low=new Map();
let checkedW=0,checkedN=0,adaptiveCases=0,stopWins=0;
for(const line of lines('probes-tight')){
 const [tag,...fields]=line.split(' ');
 const a=fields.map(Number);
 if(tag==='N'){
    const [y,h,r,n]=a;
    const full=inventory(r,h,14,y-1),count=sum(full),den=pow[count];
    let earned=400n*reservation(300,full,0,true);
    for(let d=1;d<14;d++){
       const v=inventory(r,h,d,y-1);
       earned+=reservation(300,v,0,false)*pow[count-sum(v)];
    }
    const exact=earned*BigInt(r<7?7:5)-14n*7n*den;
    const delta=exact*Q-BigInt(n)*2800n*den;
    assert(delta>=0n&&delta<512n*2800n*den);
    low.set([y,h,r].join(','),BigInt(n));checkedN++;
 }else{
    assert.equal(tag,'W');
    const [s,y,h,r,universal,tight]=a;
    const all=inventory(r,h,14,y),count=sum(all),den=pow[count];
    const mass=BigInt(r<7?7:5);
    const end=mass*(den-staticP(s,all));
    let days=0n;
    for(let d=1;d<14;d++){
       const u=inventory(r,h,d,y);
       days+=mass*(den-staticP(s,u)*pow[count-sum(u)]);
    }
    for(const [k,m,ticks] of [[13n,400n,universal],[T[h-1],387n*scale,tight]]){
       const num=399n*7n*m*den-400n*(m-k)*end-m*days;
       checkUpper(BigInt(ticks),num,2800n*m*den);
    }
    assert(tight<=universal);
    if([110,148].includes(s)&&[1,3,7].includes(y)&&[1,4,7].includes(h)&&[0,3,6].includes(r)){
       const z=optimal(s,y,r,h),n=low.get([y,h,r].join(','));
       assert(z.wait*Q<=BigInt(universal)*z.den);
       assert(z.now*Q>=n*z.den);
       assert((z.wait-z.now)*Q<=(BigInt(universal)-n)*z.den);
       adaptiveCases++;stopWins+=z.stopWins;
    }
    checkedW++;
 }
}
assert.equal(checkedN,392);
assert.equal(checkedW,2744);
assert.equal(adaptiveCases,54);
assert(stopWins>0);
console.log(JSON.stringify({checkedW,checkedN,adaptiveCases,stopWins,staticStates:single.size}));
