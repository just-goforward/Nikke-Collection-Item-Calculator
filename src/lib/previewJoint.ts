import { STAGING_SUPPLY_HEADER, stagingSupplyStatus, type StagingSupplyStatus } from "../../shared/stagingSupplyStatus";
import {rootCandidate,assertRootCandidateOrigin} from "./rootCandidate";
import { createInFlightRead, forecastHold, stockFirst } from "./forecastBackoff";
import { readBoundedJson } from '../../shared/boundedHttp.ts';
import type { CertifiedSupplySnapshot } from '../../shared/certifiedSupply.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { CONDITIONAL_OMISSIONS as omissions, validateConditionalSupplyDocument } from '../../shared/conditionalSupplyDocument.ts';
import { decodePublicationBase64, verifyPublicationSignature, type PublicationBytes } from '../../shared/forecastPublicationBytes.ts';
import { publicationBytesHash } from '../../shared/publicationBytesHash.ts';
import { runtimeForecastConfig } from './runtimeForecastConfig.ts';
import { B_CONDITIONAL_PROJECTION_POLICY, type BConditionalSupplyReference } from '../../shared/publicSupplyReference';
const trust = rootCandidate ? {environment:'production',keyId:'production-conditional-v1',publicKeyBase64:import.meta.env.VITE_ROOT_CONDITIONAL_PUBLIC_KEY} : runtimeForecastConfig.trust;
import { previewLegacyD0Enabled } from './runtimeForecastConfig.ts';
import { PreviewSourceError } from './previewSourceError';

const iso=(ms:number)=>new Date(ms).toISOString();
const demand=(ok:unknown)=>{if(!ok)throw Error('preview_joint_invalid');};
const fields=(x:unknown,keys:string)=>!!x&&typeof x==='object'&&Object.keys(x).sort().join(',')===keys;
let sequence=0,statement='';

export type PreviewJoint = {
  snapshot: CertifiedSupplySnapshot; sequence: number; until: number; wallUntil: number;
  supplyReference?: BConditionalSupplyReference;
};

type Preparation = "prepare" | "consume";
// Leave enough time for a fresh admission; never extend a lease on reuse.
export const PREPARATION_MARGIN_MS = 5_000;

/** Default reads (including both solver admissions) always re-fetch the primary.
 * Only the page's initial acquisition may consume a prepared signed response. */
export async function readPreviewJoint(base:CertifiedSupplySnapshot,publication:PublicationBytes,signal:AbortSignal,timedOff:PublicationBytes|null,
  onUnavailable?: (reason: StagingSupplyStatus) => void,
  preparation?: Preparation,
): Promise<PreviewJoint | null> {
  try { return await verifyJoint(base,publication,signal,timedOff,onUnavailable,preparation); }
  catch (error) {
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw new PreviewSourceError('joint','timeout');
    signal.throwIfAborted();
    if (error instanceof PreviewSourceError || (error instanceof Error && error.message === 'preview_source_advanced')) throw error;
    throw new PreviewSourceError('joint','invalid');
  }
}
async function fetchJoint(signal: AbortSignal) {
  const start=performance.now(), wallStart=Date.now();
  if (stockFirst && forecastHold.blocked()) throw new PreviewSourceError("joint", "network");
  const response=await fetch(rootCandidate ? '/api/joint-supply/v2' : '/preview/api/joint-supply/v2',{credentials:'omit',cache:'no-store',redirect:'error',signal})
    .catch(() => { throw new PreviewSourceError('joint','network'); });
  if (stockFirst) forecastHold.observe(response);
  if (response.status !== 200) {
    await response.body?.cancel();
    if (response.status === 503 || response.status === 404) {
      const reason = stagingSupplyStatus(
        response.status === 503 ? response.headers.get(STAGING_SUPPLY_HEADER) : null,
      );
      return { start, wallStart, reason, wire: null };
    }
    throw new PreviewSourceError('joint', [502, 504].includes(response.status) ? 'network' : 'missing');
  }
  demand(response.headers.get('content-type')?.split(';')[0]==='application/json');
  const wire=await readBoundedJson(response,65536,'preview_joint_size') as {statement:string;signature:string;remainingMs:number};
  return { start, wallStart, wire };
}
const sharedJoint = /* @__PURE__ */ createInFlightRead(fetchJoint);
// One tab, one use. Retain only verified wire bytes and their ORIGINAL clocks.
// Re-verify against the calculation's asOf, never use the browsing projection.
let prepared: {
  key: string; result: Awaited<ReturnType<typeof fetchJoint>>; until: number; wallUntil: number;
} | undefined;

async function verifyJoint(base:CertifiedSupplySnapshot,publication:PublicationBytes,signal:AbortSignal,timedOff:PublicationBytes|null,
  onUnavailable?: (reason: StagingSupplyStatus) => void,
  preparation?: Preparation,
) {
  assertRootCandidateOrigin();
  demand(rootCandidate ? timedOff === null : previewLegacyD0Enabled && !!timedOff);
  signal.throwIfAborted();
  const page = stockFirst && typeof document !== "undefined";
  const sourceKey = JSON.stringify([timedOff?.pointer.signature ?? null, publication.pointer.signature]);
  const candidate = page && preparation === "consume" ? prepared : undefined;
  if (page && preparation) prepared = undefined;
  const reusable = candidate && candidate.key === sourceKey && candidate.result.wire?.statement === statement &&
    !forecastHold.blocked() &&
    performance.now() >= candidate.result.start && Date.now() >= candidate.result.wallStart &&
    candidate.until - performance.now() > PREPARATION_MARGIN_MS && candidate.wallUntil - Date.now() > PREPARATION_MARGIN_MS
    ? candidate : undefined;
  const result = reusable?.result ?? (page ? await sharedJoint(sourceKey, signal) : await fetchJoint(signal));
  signal.throwIfAborted();
  const { start, wallStart, wire } = result;
  if (wire === null) {
    if (!result.reason) throw new PreviewSourceError('joint','invalid');
    if (!rootCandidate) onUnavailable?.(result.reason);
    return null;
  }
  demand(fields(wire,'remainingMs,signature,statement')&&Number.isSafeInteger(wire.remainingMs)&&wire.remainingMs>=0&&wire.remainingMs<=60000);
  const key=await crypto.subtle.importKey('raw',decodePublicationBase64(trust.publicKeyBase64),'Ed25519',false,['verify']);
  await verifyPublicationSignature({statement:wire.statement,signature:wire.signature},key);
  const p=JSON.parse(publication.pointer.statement),asOf=Date.parse(base.asOf);
  const {doc,events,phaseUntil,reset}=validateConditionalSupplyDocument(wire.statement,base,p,asOf,{
    ...trust,domain:rootCandidate ? 'nikke.production.conditional-joint-supply.v2' : 'nikke.preview.conditional-joint-supply.v2',
  });
  if(asOf>Date.now()||doc.issuedAt>Date.now())throw new PreviewSourceError('joint','clock');
  const hash=await publicationBytesHash(wire.statement);
  const wallUntil=Math.min(doc.expiresAt,wallStart+wire.remainingMs,phaseUntil,reusable?.wallUntil ?? Infinity);
  const until=Math.min(start+(wallUntil-wallStart),performance.now()+wallUntil-Date.now(),reusable?.until ?? Infinity);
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
  const off = JSON.parse(timedOff!.pointer.statement);
  demand(!timedOff!.artifact && off.mode==='off' && off.keyId===doc.keyId && off.environment===doc.environment);
  demand(doc.sequence>=off.sequence);
  if(doc.sequence>off.sequence||doc.basis.sequence>p.sequence)throw new Error('preview_source_advanced');
  }
  sequence=doc.sequence;statement=wire.statement;
  if (page && preparation === "prepare") prepared = { key: sourceKey, result, until, wallUntil };
  const partial=(w:CertifiedSupplySnapshot['coverage']['future'])=>({...w,complete:false,missing:['outside-conditional-model']});
  const snapshot:CertifiedSupplySnapshot={...base,revision:`${rootCandidate ? 'production' : 'preview'}-conditional-${sequence}`,sourceHash:hash,sourceStatus:'uncertain',events,soloRounds:[],coverage:{...base.coverage,from:iso(reset),until:iso(reset+15*GAME_DAY_MS),past:partial(base.coverage.past),future:partial(base.coverage.future)},warnings:[...omissions],provenance:[doc.domain,doc.basis.contentHash]};
  delete snapshot.sourceAuthority;
  return {snapshot,sequence:doc.sequence,until,wallUntil,...(rootCandidate ? {
    supplyReference: Object.freeze({publicationContentHash:doc.basis.contentHash as string,
      projectionPolicyVersion:B_CONDITIONAL_PROJECTION_POLICY, conditionalStatementHash:hash,
      gameDay:doc.gameDay as string, slotStart:iso(doc.issuedAt), slotEnd:iso(doc.expiresAt)}),
  } : {})};
}
