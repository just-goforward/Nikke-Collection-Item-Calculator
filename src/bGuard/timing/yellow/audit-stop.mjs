// Independent BigInt replay of the clipped SR5 rescue, starting from
// the pinned 2^27 lattice. Halving floor(2^27 p) gives floor(2^26 p).
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const root=process.argv[2];
const text=name=>readFileSync(root+'/'+name,'utf8').trim().split(/\r?\n/);
const lines=text('law.txt');
let line=0;
const S=1n<<26n,Q=1n<<40n;
const maxB=150,maxP=60,step=maxP+1,volume=step*(maxB+1);
const rv=()=>Array(volume).fill(0n);
const laws=[],one=[];
for(let i=0;i<=4;i++){
  const count=+lines[line++];
  const map=new Map();
  let ready=0n;
  for(let j=0;j<count;j++){
    const [b,p,y,m]=lines[line++].split(' ').map(Number);
    const mass=BigInt(m)>>1n;
    if(!mass)continue;
    const key=b*step+p;
    map.set(key,(map.get(key)??0n)+mass);
    if(Math.max(b,p,y)>=10)ready+=mass;
  }
  laws.push([...map].map(([key,mass])=>[Math.floor(key/step),key%step,mass]));
  one.push(ready);
  if(i<4)assert(ready*12n*400n>1000n*S);
}
const edges=Array.from({length:600},()=>Array.from({length:3},()=>lines[line++].split(' ').map(Number)));
assert.equal(line,lines.length);
for(let s=100;s<150;s++)assert.deepEqual(edges[s][2].slice(0,2),[1000,300]);
for(let s=450;s<600;s++)for(const [p,g] of edges[s])assert(p>=12&&g===600);
const max=(a,b)=>a>b?a:b;
const cache=new Map();
function rescue(s,b,p){
  if(s===600)return S;
  if(!b&&!p)return 0n;
  const key=(s*32+b)*16+p;
  if(cache.has(key))return cache.get(key);
  let result=0n;
  for(let k=0;k<2;k++){
    if(k?!p:!b)continue;
    const [rate,good,plain]=edges[s][k],r=BigInt(rate);
    const x=b-Number(k===0),y=p-Number(k===1);
    result=max(result,(r*rescue(good,x,y)+(1000n-r)*rescue(plain,x,y))/1000n);
  }
  cache.set(key,result);
  return result;
}
function advance(source,kernel){
  const out=rv();
  for(let i=0;i<volume;i++){
    const m=source[i];if(!m)continue;
    const b=Math.floor(i/step),p=i%step;
    for(let j=0;j<kernel.length;j++){
      const [x,y,mass]=kernel[j];
      out[Math.min(maxB,b+x)*step+Math.min(maxP,p+y)]+=m*mass;
    }
  }
  let total=0n;
  for(let i=0;i<volume;i++){out[i]>>=26n;total+=out[i];}
  assert(total<=S);
  return out;
}
const lower=new Map();
for(let c=0;c<4;c++){
  let raw=rv(); raw[0]=S;
  for(let d=1;d<=14;d++){
    raw=advance(raw,laws[c]);
    let stock=raw;
    for(let sh=0;sh<=Math.ceil(d/7);sh++){
      if(sh)stock=advance(stock,laws[4]);
      if(sh<Math.floor(d/7))continue;
      for(let fixed=Math.floor(d/7);fixed<=Math.ceil(d/7);fixed++){
        let probability=0n;
        for(let i=0;i<volume;i++)if(stock[i]){
          const b=Math.floor(i/(step*10)),p=Math.floor((i%step)/10);
          probability+=stock[i]*rescue(300,b+fixed,p+fixed);
        }
        probability/=S;
        const key=[d,sh,fixed].join(',');
        if(!lower.has(key)||probability<lower.get(key))lower.set(key,probability);
      }
    }
  }
}
const stops=text('stop.tsv');
let tested=0;
for(let h=1;h<=7;h++){
  const [shop,earliest,published]=stops[h-1].split(' ').map(BigInt);
  const fixed=h%7+1;
  let first=14n,largest=0n;
  for(let d=0;d<=13;d++){
    const left=14-d;
    const count=e=>Number(d<e)+Number(d<e+7);
    const beta=lower.get([left,count(h),count(fixed)].join(','));
    assert(typeof beta==='bigint');
    const loss=BigInt(left)*S-400n*beta;
    if(loss>0){largest=max(largest,loss);if(BigInt(d)<first)first=BigInt(d);}
    if(d===0)continue;
    const k=(published*Q+387n*S-1n)/(387n*S);
    // Check (charge-beta)<=k(1-beta) at each actual lower beta,
    // then use monotonicity in beta since k<=1.
    assert(loss*Q<=400n*k*(S-beta));
    assert(400n*k<=13n*Q);
    tested++;
  }
  assert.equal(shop,BigInt(h));
  assert.equal(first,earliest);assert.equal(largest,published);
}
console.log(JSON.stringify({cohorts:4,rescueCells:cache.size,stopTableRows:7,daysVerified:tested}));
