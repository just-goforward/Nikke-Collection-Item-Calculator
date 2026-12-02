import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { EDGES } from '../certified/game.ts';
import { portableTollPin as pin } from './generated/portableTollPin.ts';
import { portablePath,portablePins } from './portablePins.ts';
import { openPortableToll } from './portableToll.ts';

const [I,J,K]=pin.dimensions,[X,Y,Z]=pin.prefixDimensions;
const H=X*Y*Z,S=I*J*K;
const noop=()=>{};

function denseOracle(bytes:Uint8Array) {
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const bins=12+EDGES.length*36,states=new Map<number,number>();
  let cursor=bins+15*H*8+4;
  for(let i=0;i<14;i++){states.set(view.getInt32(cursor,true),cursor+4);cursor+=4+8*S;}
  const gates=cursor;
  const value=(start:number,offset:number)=>view.getFloat64(start+8*offset,true);
  return (stock:readonly number[],color:0|1|2,uses:number,lowerOnly=false)=>{
    const base=(stock[0]!+I*(stock[1]!+J*stock[2]!))/10,stride=[1,I,I*J][color]!;
    let s=0,remaining=1;
    const leaves:[number,number,number][]=[];
    for(let use=1;use<=uses&&remaining&&s!==600;use++){
      const [p,g,n]=EDGES[s]![color];
      if(p)leaves.push([states.get(g)!,base-use*stride,remaining*p/1000]);
      s=n;remaining*=1-p/1000;
      if(use===uses&&remaining)leaves.push([states.get(s)!,base-use*stride,remaining]);
    }
    let lower=-14/400,upper=-14/400;
    for(let day=lowerOnly?14:1;day<=14;day++){
      let mass=0,redeem=0;
      for(let j=0;j<H;j++){
        const weight=value(bins+8*day*H,j);
        if(!weight)continue;
        const offset=(j%X)+I*((Math.floor(j/X)%Y)+J*Math.floor(j/(X*Y)));
        mass+=weight;
        if(!lowerOnly)redeem+=weight*value(day===14?states.get(0)!:gates+(day-1)*S*8,base+offset);
        if(day===14)for(const [ptr,start,p] of leaves)lower+=weight*p*value(ptr,start+offset);
      }
      upper+=Math.min(1,redeem+1-mass+pin.integralGuard)/(day===14?1:400);
    }
    return {upper:lowerOnly?1:upper+2*pin.integralGuard,lower:lower-pin.integralGuard};
  };
}

it('matches dense integration in original order for all forced batches at the portable stock limit',async()=>{
  const bytes=await readFile(`public/${portablePath(portablePins[0])}`);
  const oracle=denseOracle(bytes);
  const query=await openPortableToll(new Response(bytes),noop);
  const stock=[80,40,30];
  for(const color of [0,1,2] as const)for(let uses=1;uses<=stock[color]!/10;uses++){
    expect(query?.(0,stock,color,uses,noop)).toEqual(oracle(stock,color,uses));
    expect(query?.(0,stock,color,uses,noop,true)).toEqual(oracle(stock,color,uses,true));
  }
});
