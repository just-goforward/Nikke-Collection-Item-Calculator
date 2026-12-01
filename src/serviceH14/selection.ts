import { toNumber, type Q } from '../../shared/certifiedRational.ts';
import { PRACTICAL_TARGETS, STRICT_TARGETS, type AccuracyTargets, type ApproxAccuracy, type ApproxDate, type Bound } from './types.ts';

export function boundError(value: Bound): number {
  return Math.max(value.estimate-value.lower,value.upper-value.estimate);
}

/** The row accuracy contract is independent of whether all 15 dates finished. */
export function rowsMeetTargets(records:readonly ApproxDate[], priceSum:number, targets:AccuracyTargets):boolean {
  return records.every(record=>
    boundError(record.value.p)<=targets.probability&&boundError(record.value.c)<=targets.pieces&&
    record.value.consumed.every(value=>boundError(value)<=targets.pieces)&&
    boundError(record.value.b)<=targets.pieces*priceSum&&
    [record.risk.insufficientGainMass,record.risk.noFurtherWaitCertifiedMass,record.risk.renewedWaitUpperBound].every(value=>boundError(value)<=targets.risk));
}

export function assessAccuracy(records: readonly ApproxDate[], prices: readonly Q[], kind: ApproxAccuracy['kind'], confidence: ApproxAccuracy['confidence']):ApproxAccuracy {
  let maxProbabilityWidth=0,maxPieceWidth=0,maxRiskWidth=0;
  const priceSum=prices.reduce((sum,price)=>sum+toNumber(price),0);
  const complete=records.length===15&&records.every((record,index)=>record.day===index);
  const meets=(targets:AccuracyTargets)=>complete&&rowsMeetTargets(records,priceSum,targets);
  for(const record of records){
    maxProbabilityWidth=Math.max(maxProbabilityWidth,record.value.p.upper-record.value.p.lower);
    maxPieceWidth=Math.max(maxPieceWidth,record.value.c.upper-record.value.c.lower,...record.value.consumed.map(value=>value.upper-value.lower));
    for(const value of [record.risk.insufficientGainMass,record.risk.noFurtherWaitCertifiedMass,record.risk.renewedWaitUpperBound])
      maxRiskWidth=Math.max(maxRiskWidth,value.upper-value.lower);
  }
  return {kind,confidence,practical:meets(PRACTICAL_TARGETS),strict:meets(STRICT_TARGETS),maxProbabilityWidth,maxPieceWidth,maxRiskWidth};
}
