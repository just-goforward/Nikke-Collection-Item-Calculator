import { rootCandidate } from "./rootCandidate";
import type { PublicationBytes } from '../../shared/forecastPublicationBytes';
import { decodePublicationBase64, verifyPublicationSignature } from '../../shared/forecastPublicationBytes';
import { previewLegacyD0Trust, runtimeForecastConfig } from './runtimeForecastConfig';
import { CERTIFIED_RUNTIME_PAYLOAD_CEILING } from '../certifiedRuntime/protocol';
import { PreviewSourceError } from './previewSourceError';

export const PREVIEW_TIMED_FEED = rootCandidate ? '/api/forecast/timed-v1' : '/preview/api/collected-forecast/timed-v1';
export const PREVIEW_LEGACY_FEED = rootCandidate ? '/api/forecast' : '/preview/api/current-forecast/legacy';
type PreviewFeed = typeof PREVIEW_TIMED_FEED | typeof PREVIEW_LEGACY_FEED;
type HeadLease = { until: number; wallUntil: number };
type VerifiedHead = HeadLease & { pointer: PublicationBytes['pointer']; wallStart: number };
const previewHeads = new Map<PreviewFeed, { request: typeof fetch; verified?: VerifiedHead }>();
const verificationKeys = new Map<string, Promise<CryptoKey>>();

export function publicationVerificationKey(publicKeyBase64: string) {
  let key = verificationKeys.get(publicKeyBase64);
  if (!key) {
    key = crypto.subtle.importKey('raw', decodePublicationBase64(publicKeyBase64), 'Ed25519', false, ['verify']);
    verificationKeys.set(publicKeyBase64, key);
    void key.catch(() => verificationKeys.delete(publicKeyBase64));
  }
  return key;
}

/** 404 is a definitive absence; 502/503/504 are transient and renewable. */
export function feedFailureReason(status: number): 'network' | 'missing' {
  return status === 502 || status === 503 || status === 504 ? 'network' : 'missing';
}
export function samePointer(a: PublicationBytes['pointer'], b: PublicationBytes['pointer']) {
  return a.statement === b.statement && a.signature === b.signature;
}

export async function readForecast(path: string, signal: AbortSignal, request: typeof fetch, layer?: 'version' | 'body') {
  const ceiling = layer === 'version' ? 4096 : CERTIFIED_RUNTIME_PAYLOAD_CEILING;
  const source = path === PREVIEW_LEGACY_FEED || path === `${PREVIEW_LEGACY_FEED}/version` ? 'legacy' : 'timed';
  function transport(error: unknown): never {
    if (!layer) throw error;
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
    throw new PreviewSourceError(source, signal.aborted ? 'timeout' : 'network');
  }
  const response = await request(path, { method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal }).catch(transport);
  if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json') || !response.body) {
    void response.body?.cancel().catch(() => {});
    if (layer) throw new PreviewSourceError(source, response.ok ? 'invalid' : feedFailureReason(response.status));
    throw new Error('forecast_unavailable');
  }
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', size = 0;
  try {
    while (true) {
      const part = await reader.read().catch(transport);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > ceiling) throw new Error('forecast_size');
      text += decoder.decode(part.value, { stream: true });
    }
    const value = JSON.parse(text + decoder.decode()) as { pointer: PublicationBytes['pointer']; artifact?: PublicationBytes['artifact']; remainingMs: number };
    if (layer) {
      // Do not turn an omitted artifact into signed OFF evidence, or treat a full envelope as a version read.
      if (!value || typeof value !== 'object' || !value.pointer || !Number.isSafeInteger(value.remainingMs) ||
          Object.keys(value.pointer).sort().join(',') !== 'signature,statement' ||
          Object.hasOwn(value, 'artifact') !== (layer === 'body')) throw new Error('forecast_invalid_envelope');
      for (const key in value) if (key !== 'pointer' && key !== 'remainingMs' && key !== 'artifact')
        throw new Error('forecast_invalid_envelope');
    }
    return value;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export function readPreviewVersion(base: PreviewFeed, signal: AbortSignal, request: typeof fetch) {
  const observation: { request: typeof fetch; verified?: VerifiedHead } = { request };
  previewHeads.set(base, observation);
  return {
    head: readForecast(`${base}/version`, signal, request, 'version'),
    retain(verified: VerifiedHead) {
      if (previewHeads.get(base) === observation) observation.verified = verified;
    },
  };
}

/** Reuse only this realm's acquisition. A later primary read supersedes the handoff. */
export async function previewHeadLease(base: PreviewFeed, pointer: PublicationBytes['pointer']): Promise<HeadLease> {
  const start = performance.now(), wallStart = Date.now();
  const source = base === PREVIEW_TIMED_FEED ? 'timed' : 'legacy';
  try {
    const request = fetch;
    const observation = previewHeads.get(base);
    const verified = observation?.verified;
    if (observation) delete observation.verified;
    if (verified && observation?.request === request && samePointer(verified.pointer, pointer) &&
        start < verified.until && wallStart >= verified.wallStart && wallStart < verified.wallUntil &&
        JSON.parse(pointer.statement).issuedAt <= wallStart)
      return { until: verified.until, wallUntil: verified.wallUntil };

    const { head: pending } = readPreviewVersion(base, AbortSignal.timeout(5000), request);
    const head = await pending;
    if (!Number.isSafeInteger(head.remainingMs) || head.remainingMs < 0 || head.remainingMs > 60_000)
      throw new PreviewSourceError(source, 'invalid');
    if (!samePointer(head.pointer, pointer)) {
      const trust = base === PREVIEW_TIMED_FEED ? runtimeForecastConfig.trust : previewLegacyD0Trust;
      const key = await publicationVerificationKey(trust.publicKeyBase64);
      await verifyPublicationSignature(head.pointer, key);
      const next = JSON.parse(head.pointer.statement), prior = JSON.parse(pointer.statement);
      if (next.environment === prior.environment && next.keyId === prior.keyId && next.domain === prior.domain &&
          Number.isSafeInteger(next.sequence) && next.sequence > prior.sequence && next.issuedAt <= Date.now() &&
          performance.now() < start + head.remainingMs && Date.now() < wallStart + head.remainingMs)
        throw new Error('preview_source_advanced');
      throw new PreviewSourceError(source,'invalid');
    }
    const until = start + head.remainingMs, wallUntil = wallStart + head.remainingMs;
    if (Date.now() < wallStart || JSON.parse(head.pointer.statement).issuedAt > Date.now()) throw new PreviewSourceError(source, 'clock');
    if (performance.now() >= until || Date.now() >= wallUntil) throw new PreviewSourceError(source, 'expired');
    return { until, wallUntil };
  } catch (error) {
    if (error instanceof PreviewSourceError || (error instanceof Error && error.message === 'preview_source_advanced')) throw error;
    throw new PreviewSourceError(source,'invalid');
  }
}
