import { canonicalPublicationJson as json } from './canonicalPublicationJson.ts';
import { certifiedCohortWeights, type CertifiedSupplyEvent, type CertifiedSupplySnapshot } from './certifiedSupply.ts';
import { ruleAt } from './certifiedSupplyModel.ts';
import { toWire } from './certifiedRational.ts';
import { gameDayKey, gameDayStartMs, GAME_DAY_MS } from './gameDay.ts';
import { nextReceiptPhase } from './receiptClock.ts';
import type { PointerStatement } from './forecastPublicationBytes.ts';

export const CONDITIONAL_OMISSIONS=['claim-history','unannounced-solo','collaboration-premium','mail-and-grants'];
const iso=(ms:number)=>new Date(ms).toISOString();
const demand=(ok:unknown)=>{if(!ok)throw Error('preview_joint_invalid');};
const fields=(x:unknown,keys:string)=>!!x&&typeof x==='object'&&Object.keys(x).sort().join(',')===keys;

type ConditionalIdentity = {
  domain: string; environment: string; keyId: string; gameDay: string; sequence: number; issuedAt: number; expiresAt: number;
  basis: { sequence: number; contentHash: string; candidateId: string; ruleId: string };
};
/** Both callers verify the exact signed bytes first. Materialize only the conditional
 * publisher's bounded, rule-derived occurrences. No legacy release projection. */
export function validateConditionalSupplyDocument(statement: string, base: CertifiedSupplySnapshot,
  p: Pick<PointerStatement, 'sequence' | 'candidateId' | 'contentHash'>, asOf: number,
  trust: { domain: string; environment: string; keyId: string }) {
  const doc = JSON.parse(statement), reset = gameDayStartMs(asOf);
  demand(json(doc)===statement&&fields(doc,'basis,cohortPriors,days,domain,environment,events,expiresAt,futureLawSemantics,gameDay,issuedAt,keyId,laws,omissions,sequence,status,version')&&doc.domain===trust.domain&&doc.keyId===trust.keyId&&doc.environment===trust.environment&&doc.status==='partial'&&doc.version===base.version&&base.version==='certified-daily-v4'&&doc.futureLawSemantics===base.futureLawSemantics&&json(doc.laws)===json(base.laws)&&json(doc.cohortPriors)===json(certifiedCohortWeights(undefined,base.version).map(toWire))&&json(doc.omissions)===json(CONDITIONAL_OMISSIONS));
  const rule=base.rules[0]!;
  demand(base.rules.length===1&&rule.id==='schedule-kit-v4:documented-physical-supply-v2'&&
    fields(doc.basis,'candidateId,contentHash,ruleId,sequence')&&doc.basis.ruleId===rule.id&&
    Number.isSafeInteger(doc.basis.sequence)&&doc.basis.sequence>=p.sequence&&
    typeof doc.basis.candidateId==='string'&&/^forecast-[a-z0-9-]{8,120}$/.test(doc.basis.candidateId)&&
    typeof doc.basis.contentHash==='string'&&/^[a-f0-9]{64}$/.test(doc.basis.contentHash));
  if(doc.basis.sequence===p.sequence)demand(doc.basis.candidateId===p.candidateId&&doc.basis.contentHash===p.contentHash);
  demand(Number.isSafeInteger(doc.sequence)&&doc.sequence===doc.issuedAt&&doc.sequence>0&&Number.isSafeInteger(doc.expiresAt)&&doc.expiresAt>doc.issuedAt&&doc.expiresAt<=Math.min(reset+GAME_DAY_MS,doc.issuedAt+900000)&&doc.gameDay===gameDayKey(reset)&&doc.gameDay===gameDayKey(doc.issuedAt)&&Array.isArray(doc.days)&&doc.days.length===15&&Array.isArray(doc.events)&&doc.events.length<=64);
  const events:CertifiedSupplyEvent[]=[];
  demand(doc.events.length>0&&rule.weeklyFixed?.length&&rule.soloDays.length===7);
  const endsByKind=new Map<string,string>();
  for(const e of doc.events){
    demand(fields(e,'endsAt,kind,sourceHash,sourceUrl,startsAt')&&['solo','cooperation'].includes(e.kind)&&iso(Date.parse(e.startsAt))===e.startsAt&&iso(Date.parse(e.endsAt))===e.endsAt&&e.startsAt<e.endsAt&&typeof e.sourceUrl==='string'&&/^https:\/\/game\.naver\.com\/lounge\/nikke\/board\/detail\/[1-9]\d{0,19}$/.test(e.sourceUrl)&&typeof e.sourceHash==='string'&&/^[a-f0-9]{64}$/.test(e.sourceHash));
    demand(e.startsAt>(endsByKind.get(e.kind)??'')&&Date.parse(e.endsAt)>=reset-7*GAME_DAY_MS&&Date.parse(e.startsAt)<reset+15*GAME_DAY_MS);
    endsByKind.set(e.kind,e.endsAt);
  }
  let phaseUntil=reset+GAME_DAY_MS;
  const ids=new Set<string>();
  for(let day=0;day<=14;day++){
    const at=reset+day*GAME_DAY_MS,gameDay=gameDayKey(at),row=doc.days[day],weekday=new Date(at+9*3600000).getUTCDay();
    demand(ruleAt(base.rules,at)===rule&&ruleAt(base.rules,at+GAME_DAY_MS-1)===rule);
    const expected:{source:string;at:string;refs:CertifiedSupplyEvent['refs']}[]=[];
    const append=(source:string,kind:CertifiedSupplyEvent['kind'],refs:CertifiedSupplyEvent['refs'],time=at,extra:Partial<CertifiedSupplyEvent>={})=>{
      expected.push({source,at:iso(time),refs});
      if(!refs.some(r=>r.count>0))return;
      phaseUntil=Math.min(phaseUntil,nextReceiptPhase(asOf,time));
      const event:CertifiedSupplyEvent={kind,id:`${kind}:${gameDay}`,gameDate:gameDay,at:iso(time),status:'confirmed',refs,ruleId:rule.id,...extra};
      demand(!ids.has(event.id));ids.add(event.id);events.push(event);};
    append('dispatch','dispatch',rule.dispatch);
    if(weekday===2)append('normal-shop','shop',rule.normalShop);
    if(weekday===3)append('weekly','weekly-kits',rule.weeklyFixed!,at,{expiresAt:iso(at+6*GAME_DAY_MS)});
    for(const e of doc.events){if(e.kind!=='solo')continue;const opening=Date.parse(e.startsAt),index=(at-gameDayStartMs(opening))/GAME_DAY_MS,time=Math.max(at,opening);
      if(index>=0&&index<7&&time<Date.parse(e.endsAt)){
        // The snapshot adapter needs a stable positive round key, not an inferred official season.
        const round=Math.floor(opening/GAME_DAY_MS),dayNumber=index+1;
        append('solo','solo',rule.soloDays[index]!,time,{round,dayNumber,id:`solo:r${round}:day${dayNumber}`,sourceIds:[e.sourceUrl]});}}
    demand(fields(row,'day,gameDay,occurrences')&&row.day===day&&row.gameDay===gameDay&&json(row.occurrences)===json(expected));
  }
  return { doc: doc as ConditionalIdentity, events, phaseUntil, reset,
    publicRows: 3 + doc.events.length + doc.days.length + events.length + base.laws.length };
}
