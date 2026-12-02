import { EDGES } from '../certified/game.ts';
import { portableSha256 } from './portableLaw.ts';
import { portableTollPin as pin } from './generated/portableTollPin.ts';
import { portablePins, portablePin, type PortablePin } from './portablePins.ts';
import { srSurface,yellowSurface } from './portableSurfaces.ts';

export const R0_SPARSE_WORKSPACE=14*pin.prefixDimensions.reduce((n,d)=>n*d,1)*10+4096;
export type PortableBounds={upper:number;lower:number}|{nowUpper:number;waitLower:number};
export type PortableQuery=(sid:number,stock:readonly number[],k:number,n:number,check:()=>void,lowerOnly?:boolean)=>PortableBounds|null;
export async function openPortableToll(response:Response|null,check:()=>void,asset:PortablePin=portablePins[0]):Promise<PortableQuery|null> {
  if(!response?.ok||!response.body)return null;
  const reader=response.body.getReader(),bytes=new Uint8Array(asset.bytes);let at=0;
  try{
    while(true){
      check();
      const part=await reader.read().catch(()=>null);if(!part)return null;if(part.done)break;
      if(part.value.length>bytes.length-at)return null;bytes.set(part.value,at);at+=part.value.length;
    }
  }finally{try{await reader.cancel();}catch{/* An interrupted optional read is not a proof. */}reader.releaseLock();}
  if(at!==bytes.length||await portableSha256(bytes)!==asset.sha256)return null;
  check();const view=new DataView(bytes.buffer);let pos=0;
  if(asset.sid===150)return srSurface(view);
  if(asset.sid===110)return yellowSurface(view);
  const int=()=>{const n=view.getInt32(pos,true);pos+=4;return n;};
  const val=(start:number,i:number)=>view.getFloat64(start+i*8,true);
  const [I,J,K]=pin.dimensions,[X,Y,Z]=pin.prefixDimensions,H=X*Y*Z,S=I*J*K;
  if(int()!==I||int()!==J||int()!==K)return null;
  for(const row of EDGES)for(const edge of row)for(const x of edge)if(int()!==x)return null;
  const days=pos;pos+=15*H*8;const states=int(),v=new Map<number,number>();
  if(states!==14)return null;
  for(let j=0;j<states;j++){const sid=int();if(v.has(sid)||sid<0||sid>600)return null;v.set(sid,pos);pos+=8*S;}
  const gates=pos;if(gates+13*S*8!==bytes.length||!v.has(0))return null;
  const bins=Array.from({length:14},(_,day)=>{
    check();
    const start=days+(day+1)*H*8;
    let count=0,mass=0;
    for(let j=0;j<H;j++){const w=val(start,j);if(w){count++;mass+=w;}}
    const indices=new Uint16Array(count),weights=new Float64Array(count);
    let a=0,j=0;
    for(let z=0;z<Z;z++)for(let y=0;y<Y;y++)for(let x=0;x<X;x++){
      const w=val(start,j++);
      if(w){indices[a]=x+I*(y+J*z);weights[a++]=w;}
    }
    return {indices,weights,mass};
  });
  return (sid:number,stock:readonly number[],k:number,n:number,check:()=>void,lowerOnly=false)=>{
    if(portablePin(sid,stock)?.sid!==0||!Number.isInteger(k)||k<0||k>2||!Number.isSafeInteger(n)||n<1||n>stock[k]!/10)return null;
    const color=k as 0|1|2,base=(stock[0]!+I*(stock[1]!+J*stock[2]!))/10,stride=[1,I,I*J][k]!;
    let s=0,off=base,m=1;const leaves:{offset:number;mass:number}[]=[];
    for(let j=0;j<n&&m&&s!==600;j++){
      const [p,g,normal]=EDGES[s]![color];off-=stride;
      if(p){const start=v.get(g);if(start===undefined)return null;leaves.push({offset:start+8*off,mass:m*p/1000});}
      m*=1-p/1000;s=normal;
    }
    if(m){const start=v.get(s);if(start===undefined)return null;leaves.push({offset:start+8*off,mass:m});}
    // Feasible fixed action, then D14 optimal continuation. Early success is still charged all 14 days.
    let lower=-14/400,upper=-14/400;
    if(!lowerOnly)for(let d=0;d<13;d++){
      const start=gates+d*S*8+8*base,{indices,weights,mass}=bins[d]!;
      if(!(mass>.999&&mass<=1+1e-12))return null;
      let redeem=0;
      for(let j=0;j<indices.length;j++){
        if((j&127)===0)check();
        redeem+=weights[j]!*val(start,indices[j]!);
      }
      upper+=Math.min(1,redeem+1-mass+pin.integralGuard)/400;
    }
    const {indices,weights,mass}=bins[13]!;
    if(!(mass>.999&&mass<=1+1e-12))return null;
    let redeem=0;
    const start=v.get(0)!+8*base;
    for(let j=0;j<indices.length;j++){
      if((j&127)===0)check();
      const i=indices[j]!,w=weights[j]!;
      if(!lowerOnly)redeem+=w*val(start,i);
      for(let k=0;k<leaves.length;k++){
        const leaf=leaves[k]!;
        lower+=w*leaf.mass*val(leaf.offset,i);
      }
    }
    upper+=Math.min(1,redeem+1-mass+pin.integralGuard);
    check();return {upper:lowerOnly?1:upper+2*pin.integralGuard,lower:lower-pin.integralGuard};
  };
}
