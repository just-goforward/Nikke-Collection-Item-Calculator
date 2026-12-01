import { eq } from '../../shared/certifiedRational.ts';
import { certifiedCohortWeights, isCertifiedEventClaimable } from '../../shared/certifiedSupply.ts';
import { GAME_DAY_MS, gameDayStartMs } from '../../shared/gameDay.ts';
import { eventOffset, futureEvents } from '../certified/events.ts';
import type { CertifiedEvidenceBudget } from '../certified/types.ts';
import type { ServiceH14Admission } from './admission.ts';
import type { ServiceH14Input } from './types.ts';

export class AdaptiveSourceUnavailable extends Error {}
type Admission = Pick<ServiceH14Admission,'plan'|'priors'|'forecastIdentity'|'conditionalUntil'>;

/** Internal only: input must be the request whose signature and plan admission verified.
 * No snapshot, untrusted output or unsigned research fixture is an admission. */
export function createAdaptiveSource(input:ServiceH14Input,{plan,priors,forecastIdentity,conditionalUntil}:Admission,budget:CertifiedEvidenceBudget,horizon=14) {
  const {snapshot}=input, n=plan.cohortCount;
  const check=()=>budget.check(); check();
  const now=Date.parse(input.asOf), reset=gameDayStartMs(now), coverage=snapshot.coverage.future;
  if(input.legacyD0 || !input.forecastPublication?.artifact || input.forecastSource || input.computeWaiting===false ||
    (conditionalUntil===undefined && (snapshot.sourceStatus!=='healthy' || !coverage.complete || coverage.missing.length ||
    !(Date.parse(coverage.from)<=reset+GAME_DAY_MS && Date.parse(coverage.until)>=reset+15*GAME_DAY_MS))) ||
    plan.dates.length!==15 || !Number.isInteger(horizon) || horizon<1 || horizon>14)
    throw new AdaptiveSourceUnavailable('adaptive_source_incomplete');
  const expected=certifiedCohortWeights(input.cohortWeights,snapshot.version);
  if(forecastIdentity.snapshotHash!==plan.sourceIdentity || forecastIdentity.snapshotRevision!==snapshot.revision ||
    forecastIdentity.sourceHash!==snapshot.sourceHash || plan.snapshotVersion!==snapshot.version ||
    plan.descriptor.laws!==snapshot.laws || expected.length!==n || priors.length!==n || expected.some((v,c)=>!eq(v,priors[c]!)))
    throw Error('adaptive_admission_mismatch');
  const received=new Set(input.receivedEventIds), receivedCount=received.size;
  // A future receipt suppresses the physical event in futureEvents; never accept it.
  if(conditionalUntil===undefined)for(const event of snapshot.events){check();const claim=isCertifiedEventClaimable(snapshot,event,input.asOf);
    if(claim!==received.delete(event.id))throw new AdaptiveSourceUnavailable('adaptive_receipt_mismatch');}
  if(received.size || receivedCount!==(input.receivedEventIds?.length??0))throw new AdaptiveSourceUnavailable('adaptive_receipt_mismatch');
  const epochs:{day:number;at:number}[]=[];
  const events=futureEvents(input);
  if(events.length!==plan.descriptor.events.length)throw Error('adaptive_admission_mismatch');
  for(const [i,event] of events.entries()){
    check();const day=eventOffset(input,event),at=Date.parse(event.at),bound=plan.descriptor.events[i]!;
    // Events are sorted by physical receipt instant. Later rows, even other
    // receipts in this game day beyond the elapsed-day cutoff, are not usable.
    if(day>horizon)break;
    if(day!==bound.day || event.refs!==bound.refs)throw Error('adaptive_admission_mismatch');
    if(!event.refs.some(r=>r.count))continue;
    if(at<=now || at>now+horizon*GAME_DAY_MS)throw Error('adaptive_epoch_outside_horizon');
    if(epochs.at(-1)?.at!==at)epochs.push({day,at});
  }
  const retained=4096+epochs.length*384;
  try{budget.reserve(retained);}catch(error){budget.release(retained);throw error;}
  return {epochs,release(){budget.release(retained);}};
}
