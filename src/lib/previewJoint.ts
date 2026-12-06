import {rootCandidate,assertRootCandidateOrigin} from "./rootCandidate";
import { readBoundedJson } from '../../shared/boundedHttp.ts';
import type { CertifiedSupplySnapshot } from '../../shared/certifiedSupply.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { CONDITIONAL_OMISSIONS as omissions, validateConditionalSupplyDocument } from '../../shared/conditionalSupplyDocument.ts';
import { verifyPublicationSignature, type PublicationBytes } from '../../shared/forecastPublicationBytes.ts';
import { publicationBytesHash } from '../../shared/publicationBytesHash.ts';
import { runtimeForecastConfig } from './runtimeForecastConfig.ts';
import { B_CONDITIONAL_PROJECTION_POLICY, type BConditionalSupplyReference } from '../../shared/publicSupplyReference';
const trust = rootCandidate ? {environment:'production',keyId:'production-conditional-v1',publicKeyBase64:import.meta.env.VITE_ROOT_CONDITIONAL_PUBLIC_KEY} : runtimeForecastConfig.trust;
import { previewLegacyD0Enabled } from './runtimeForecastConfig.ts';
import { PreviewSourceError } from './previewSourceError';
import { feedFailureReason, publicationVerificationKey, samePointer } from './forecastRead';

const iso=(ms:number)=>new Date(ms).toISOString();
const demand=(ok:unknown)=>{if(!ok)throw Error('preview_joint_invalid');};
const fields=(x:unknown,keys:string)=>!!x&&typeof x==='object'&&Object.keys(x).sort().join(',')===keys;
let sequence=0,statement='';
type JointWire = { statement: string; signature: string; remainingMs: number };
type JointEvidence = {
  request: typeof fetch; pointer: PublicationBytes['pointer']; off: PublicationBytes['pointer'] | null; asOf: string;
  wire: JointWire; hash: string; start: number; wallStart: number; until: number; wallUntil: number;
};
let evidence: JointEvidence | undefined;
let latestRead: symbol;

export type PreviewJoint = {
  snapshot: CertifiedSupplySnapshot; sequence: number; until: number; wallUntil: number;
  supplyReference?: BConditionalSupplyReference;
};

/** Admission may consume a verified wire read from this realm, never the caller's projected joint snapshot. */
export async function readPreviewJoint(base:CertifiedSupplySnapshot,publication:PublicationBytes,signal:AbortSignal,timedOff:PublicationBytes|null,admission=false): Promise<PreviewJoint | null> {
  try { return await verifyJoint(base,publication,signal,timedOff,admission); }
  catch (error) {
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw new PreviewSourceError('joint','timeout');
    signal.throwIfAborted();
    if (error instanceof PreviewSourceError || (error instanceof Error && error.message === 'preview_source_advanced')) throw error;
    throw new PreviewSourceError('joint','invalid');
  }
}
async function readJointWire(request: typeof fetch, signal: AbortSignal) {
  const response=await request(rootCandidate ? '/api/joint-supply/v2' : '/preview/api/joint-supply/v2',{credentials:'omit',cache:'no-store',redirect:'error',signal})
    .catch(() => { throw new PreviewSourceError('joint','network'); });
  // Only 404 says no joint model is published. A 503 is a transient read
  // failure; it must not silently downgrade a conditional solve to D0 only.
  if(response.status!==200){await response.body?.cancel();if(response.status===404)return null;
    throw new PreviewSourceError('joint',feedFailureReason(response.status));}
  demand(response.headers.get('content-type')?.split(';')[0]==='application/json');
  const wire=await readBoundedJson(response,65536,'preview_joint_size') as JointWire;
  demand(fields(wire,'remainingMs,signature,statement')&&Number.isSafeInteger(wire.remainingMs)&&wire.remainingMs>=0&&wire.remainingMs<=60000);
  const key=await publicationVerificationKey(trust.publicKeyBase64);
  await verifyPublicationSignature({statement:wire.statement,signature:wire.signature},key);
  return wire;
}
async function verifyJoint(base:CertifiedSupplySnapshot,publication:PublicationBytes,signal:AbortSignal,timedOff:PublicationBytes|null,admission:boolean) {
  assertRootCandidateOrigin();
  demand(rootCandidate ? timedOff === null : previewLegacyD0Enabled && !!timedOff);
  signal.throwIfAborted();
  const request = fetch, off = timedOff?.pointer ?? null, pointer = publication.pointer;
  const now = performance.now(), wallNow = Date.now();
  const cached = admission && evidence && evidence.request === request && evidence.asOf === base.asOf &&
    samePointer(evidence.pointer, pointer) && (off && evidence.off ? samePointer(off, evidence.off) : off === evidence.off) &&
    now < evidence.until && wallNow >= evidence.wallStart && wallNow < evidence.wallUntil ? evidence : undefined;
  evidence = undefined;
  const read = latestRead = Symbol();
  const start = cached?.start ?? now, wallStart = cached?.wallStart ?? wallNow;
  const wire = cached?.wire ?? await readJointWire(request, signal);
  if (!wire) return null;
  const p=JSON.parse(publication.pointer.statement),asOf=Date.parse(base.asOf);
  const {doc,events,phaseUntil,reset}=validateConditionalSupplyDocument(wire.statement,base,p,asOf,{
    ...trust,domain:rootCandidate ? 'nikke.production.conditional-joint-supply.v2' : 'nikke.preview.conditional-joint-supply.v2',
  });
  if(asOf>Date.now()||doc.issuedAt>Date.now())throw new PreviewSourceError('joint','clock');
  const hash=cached?.hash ?? await publicationBytesHash(wire.statement);
  const wallUntil=Math.min(doc.expiresAt,wallStart+wire.remainingMs,phaseUntil,cached?.wallUntil??Infinity);
  const until=Math.min(start+(wallUntil-wallStart),performance.now()+wallUntil-Date.now(),cached?.until??Infinity);
  signal.throwIfAborted();
  demand(doc.sequence>=sequence&&(doc.sequence!==sequence||wire.statement===statement));
  if(Date.now()<wallStart)throw new PreviewSourceError('joint','clock');
  if(performance.now()>=until||Date.now()>=wallUntil)throw new PreviewSourceError('joint','expired');
  // Both documents are published in the same primary transaction. A newer
  // authenticated joint invites reacquisition; an older one is not that slot.
  if (rootCandidate) {
    if(doc.basis.sequence>p.sequence)throw new Error('preview_source_advanced');
    demand(doc.basis.sequence===p.sequence);
  } else {
  const offStatement = JSON.parse(timedOff!.pointer.statement);
  demand(!timedOff!.artifact && offStatement.mode==='off' && offStatement.keyId===doc.keyId && offStatement.environment===doc.environment);
  demand(doc.sequence>=offStatement.sequence);
  if(doc.sequence>offStatement.sequence||doc.basis.sequence>p.sequence)throw new Error('preview_source_advanced');
  }
  sequence=doc.sequence;statement=wire.statement;
  const partial=(w:CertifiedSupplySnapshot['coverage']['future'])=>({...w,complete:false,missing:['outside-conditional-model']});
  const snapshot:CertifiedSupplySnapshot={...base,revision:`${rootCandidate ? 'production' : 'preview'}-conditional-${sequence}`,sourceHash:hash,sourceStatus:'uncertain',events,soloRounds:[],coverage:{...base.coverage,from:iso(reset),until:iso(reset+15*GAME_DAY_MS),past:partial(base.coverage.past),future:partial(base.coverage.future)},warnings:[...omissions],provenance:[doc.domain,doc.basis.contentHash]};
  delete snapshot.sourceAuthority;
  if (!admission && latestRead === read)
    evidence = { request, pointer: { ...pointer }, off: off && { ...off }, asOf: base.asOf, wire, hash, start, wallStart, until, wallUntil };
  return {snapshot,sequence:doc.sequence,until,wallUntil,...(rootCandidate ? {
    supplyReference: Object.freeze({publicationContentHash:doc.basis.contentHash as string,
      projectionPolicyVersion:B_CONDITIONAL_PROJECTION_POLICY, conditionalStatementHash:hash,
      gameDay:doc.gameDay as string, slotStart:iso(doc.issuedAt), slotEnd:iso(doc.expiresAt)}),
  } : {})};
}
