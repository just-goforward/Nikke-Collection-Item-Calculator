import { isCertifiedEventClaimable, isCertifiedEventModeled } from '../../shared/certifiedSupply.ts';
import { gameDayStartMs } from '../../shared/gameDay.ts';
import { receiptDay } from '../../shared/receiptClock.ts';
import { encode, KIT_INDICES } from '../certified/game.ts';
import { assertPhysicalChild, type PriceParent } from '../serviceH14/priceChain.ts';
import {
  B_GUARD_PROFILE_ID, bGuardConditionalAction, type BGuardActionChoice, type BGuardInput, type BGuardOutput,
} from './types.ts';

export type BGuardPriceParent = PriceParent & {
  engineProfileId: typeof B_GUARD_PROFILE_ID;
  batchLimit: number;
};

function authority(input: BGuardInput): string | undefined {
  const publication = input.forecastPublication;
  if (input.legacyD0 || !publication?.artifact || input.forecastSource !== undefined || input.cohortWeights !== undefined) return;
  const now = Date.parse(input.asOf), snapshot = input.snapshot;
  return JSON.stringify([publication.artifact.authorization.signature, gameDayStartMs(now),
    ...(input.previewJoint ? [snapshot.sourceHash, input.previewJoint.timedOff?.pointer.signature ?? 'production-conditional-v1'] : []),
    snapshot.events.map(event => [event.id, Math.max(0, Math.min(15, receiptDay(now, Date.parse(event.at)))),
      isCertifiedEventClaimable(snapshot, event, input.asOf), isCertifiedEventModeled(snapshot, event, input.asOf)]),
    [...(input.receivedEventIds ?? [])].sort()]);
}

export function sameBGuardPriceScope(input: BGuardInput, parent: BGuardPriceParent): boolean {
  return authority(input) === parent.authority && (input.batchLimit ?? 10) === parent.batchLimit;
}

async function signReceipt(key: string, fields: unknown[]): Promise<string> {
  const encoder = new TextEncoder();
  const secret = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', secret, encoder.encode(JSON.stringify(fields)));
  return Array.from(new Uint8Array(signed), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function bGuardPriceSeal(key: string, parent: BGuardPriceParent): Promise<string> {
  return signReceipt(key, ['adaptive-price-chain-v4', 'engine', parent.engineProfileId, parent.id, parent.generation,
    parent.sessionId, parent.hash, parent.authority, parent.kit, parent.maxUses, parent.actionKind, parent.batchLimit,
    ...parent.stock, ...parent.basis]);
}

export function bGuardPrefixSeal(key: string, output: BGuardOutput): Promise<string> {
  return signReceipt(key, ['b-guard-prob-h14-prefix-v1', output.profile.id, output.inputSha256, output.request.id,
    output.request.generation, output.request.sessionId, output.status, output.reason, output.records.length,
    JSON.stringify(output.records), JSON.stringify(output.prefixDecision ?? null)]);
}

export function auditedBGuardPriceParent(input: BGuardInput, output: BGuardOutput, prefixAuthority = false): BGuardPriceParent | undefined {
  const batchLimit = input.batchLimit ?? 10;
  let action: BGuardActionChoice | null;
  try {
    action = bGuardConditionalAction(
      output,
      { grade: input.grade, level: input.level, exp: input.exp },
      input.stock,
      { verifiedPrefix: prefixAuthority, batchLimit },
    );
  } catch {
    return;
  }
  if (!action) return;
  const scope = authority(input);
  if (!scope) return;
  return {
    ...output.request, engineProfileId: B_GUARD_PROFILE_ID, hash: output.inputSha256, authority: scope,
    stock: [...input.stock], basis: [...(input.priceBasisStock ?? input.stock)], sid: encode(input.grade, input.level, input.exp),
    kit: ({ blue: 0, purple: 1, yellow: 2 } as const)[action.kit], maxUses: action.uses,
    actionKind: action.kind, batchLimit,
  };
}

export function assertBGuardPriceChild(input: BGuardInput, request: BGuardOutput['request'],
  parent?: BGuardPriceParent, expectedSeal?: string): void {
  if (input.priceParent === undefined && input.priceBasisStock === undefined) return;
  try {
    const basis = input.priceBasisStock;
    if (parent?.engineProfileId === B_GUARD_PROFILE_ID && expectedSeal && input.priceParent === expectedSeal &&
        basis?.length === 3 && KIT_INDICES.every(k => basis[k] === parent.basis[k] && Number.isSafeInteger(input.stock[k])) &&
        sameBGuardPriceScope(input, parent)) {
      assertPhysicalChild(input, request, parent);
      return;
    }
  } catch {
    // Do not leak the other engine's lineage error across this boundary.
  }
  throw new Error('b_guard_price_lineage');
}
