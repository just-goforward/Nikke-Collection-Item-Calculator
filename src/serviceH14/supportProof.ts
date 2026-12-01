import { cmp, fromWire } from '../../shared/certifiedRational.ts';
import { CertifiedLimit } from '../certified/budget.ts';
import { payloadBytes } from '../certifiedRuntime/protocol.ts';
import { solveEndpointEvidence } from './fusedEndpoint.ts';
import type { CornerObjectiveProof, EndpointSolver, JointDatePlan } from './types.ts';

export function fullSupportCorners(date:JointDatePlan,endpoints:EndpointSolver,cornerBytes:number):CornerObjectiveProof|undefined {
  if(date.minUnits.every((n,k)=>n===date.maxUnits[k]))return;
  const least=endpoints.solve(date.minUnits);
  if(payloadBytes(least)>cornerBytes)throw new CertifiedLimit('response_payload_ceiling');
  const lower=least.exactObjective;
  if(!lower||least.p.lower!==1||least.p.upper!==1)return;
  const upper=solveEndpointEvidence(endpoints,date.maxUnits).exactObjective;
  if(upper&&(['p','b','c'] as const).every(k=>cmp(fromWire(lower[k]),fromWire(upper[k]))===0))
    return {kind:'full-support-corners',lower:{units:date.minUnits,objective:lower},upper:{units:date.maxUnits,objective:upper}};
}
