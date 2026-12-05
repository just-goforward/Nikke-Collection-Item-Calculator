import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { add, div, fromWire, ONE, q, sum, toNumber } from '../../shared/certifiedRational.ts';
import { assertCertifiedRuntimeSupplySnapshot, certifiedCohortWeights, certifiedRecurringRate, expectedCertifiedRefs, viewCertifiedSupplySnapshot } from '../../shared/certifiedSupply.ts';
import { validateConditionalSupplyDocument } from '../../shared/conditionalSupplyDocument.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import previewTrust from '../../preview-gateway/trust.json' with { type: 'json' };
import * as loader from './loader.ts';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
import { ServiceH14Client } from './client.ts';
import type { ServiceH14RuntimeMessage } from './workerHandler.ts';
import { createPreviewComparisonClient } from './previewComparisonClient.ts';
import { comparisonPrices, compileComparisonModel } from './previewComparisonModel.ts';
import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';
import { createPreviewComparisonWorkerHandler } from './previewComparisonWorker.ts';

const captureUrl = new URL('../../.artifacts/research-fixtures/live-preview-forecast.json', import.meta.url);
const hasCapture = existsSync(captureUrl);
const iso = (ms: number) => new Date(ms).toISOString();
const options: PreviewComparisonOptions = { stopPolicy: 'allowed', recourseEpsilon: '0' };
let baseSnapshot!: ReturnType<typeof assertCertifiedRuntimeSupplySnapshot>;
let joint!: ReturnType<typeof validateConditionalSupplyDocument>;
let context!: PreviewComparisonContext;
if (hasCapture) {
  const capture = JSON.parse(readFileSync(captureUrl, 'utf8'));
  baseSnapshot = assertCertifiedRuntimeSupplySnapshot(JSON.parse(capture.legacy.artifact.candidate).certifiedSnapshot);
  joint = validateConditionalSupplyDocument(capture.joint.statement, baseSnapshot, JSON.parse(capture.legacy.pointer.statement),
    Date.parse(capture.capturedAt), { ...previewTrust, domain: 'nikke.preview.conditional-joint-supply.v2' });
  context = {
    asOf: iso(joint.doc.issuedAt + 1000), baseSnapshot, jointSnapshot: {
      ...baseSnapshot, revision: `preview-conditional-${joint.doc.sequence}`, events: joint.events, soloRounds: [],
      coverage: { ...baseSnapshot.coverage, from: iso(joint.reset), until: iso(joint.reset + 15 * GAME_DAY_MS) },
    }, mode: 'conditional-joint', start: { grade: 'SR', level: 14, exp: 2900 }, stock: { blue: 0, purple: 0, yellow: 10 },
  };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function useComparisonModule() {
  const wasmPath = process.env['RUST_3AXIS_WASM_PATH']
    ?? new URL(`../../public${loader.SERVICE_H14_NATIVE_PIN.assetPath}`, import.meta.url);
  const wasm = new WebAssembly.Module(new Uint8Array(readFileSync(wasmPath)));
  return vi.spyOn(loader, 'loadServiceH14Module').mockResolvedValue(wasm);
}

describe.skipIf(!hasCapture)('previewComparison (requires local .artifacts/research-fixtures/live-preview-forecast.json)', () => {

it('prices only receipts strictly before round 44 Day 3 and preserves the conditional cohort laws', () => {
  const model = compileComparisonModel(context);
  expect(model.raid).toMatchObject({ round: 44, cutoff: Date.parse('2026-12-12T05:00:00+09:00') });
  expect(model.epochs).toHaveLength(10);
  const atReceipt = compileComparisonModel({ ...context, asOf: '2026-12-02T20:00:00.000Z' });
  expect(iso(atReceipt.epochs[0]!.at)).toBe('2026-12-03T20:00:00.000Z');
  const expected = expectedCertifiedRefs([
    { lawId: 'dispatch-board-v1', count: 9 }, { lawId: 'box-ii-v1', count: 13 },
    { lawId: 'regular-box-v1', count: 16 }, { lawId: 'deterministic:10,10,0', count: 1 },
  ], certifiedCohortWeights(undefined, baseSnapshot.version), { laws: baseSnapshot.laws });
  expect(model.gain).toEqual(expected);
  expect(comparisonPrices([0, 0, 10], model.gain).map(fromWire)).toEqual([
    div(ONE, expected[0]), div(ONE, expected[1]), div(ONE, add(q(10), expected[2])),
  ]);
  const wire = model.wireEpoch(model.epochs[0]!);
  expect(sum(model.prior.map(fromWire))).toEqual(ONE);
  expect(wire.byCohort.map(rows => sum(rows.map(r => fromWire(r.mass))))).toEqual(model.prior.map(() => ONE));

  const cutoff = model.raid!.cutoff;
  const extended = compileComparisonModel({ ...context, jointSnapshot: {
    ...context.jointSnapshot!, coverage: { ...context.jointSnapshot!.coverage, until: '2026-12-10T00:00:00.000Z' },
  } });
  const afterWindow = extended.epochs.filter(e => e.at >= Date.parse('2026-12-10T00:00:00.000Z'));
  const expectedTimes = ['2026-12-10T03:00:36.000Z', '2026-12-10T20:00:00.000Z'];
  expect(afterWindow.map(e => iso(e.at))).toEqual(expectedTimes);
  expect(afterWindow.map(e => e.refs)).toEqual(expectedTimes.map(at =>
    baseSnapshot.events.filter(e => e.at === at).flatMap(e => e.refs)));
  expect(extended.epochs.every(e => e.at < cutoff)).toBe(true);

  const liveAsOf = '2026-12-02T06:33:44.756Z';
  const viewedBase = viewCertifiedSupplySnapshot(baseSnapshot, liveAsOf);
  expect(viewedBase.coverage.future.complete).toBe(false);
  expect(viewedBase.coverage.future.missing).toEqual(['authority_coverage']);
  const viewedModel = compileComparisonModel({ ...context, asOf: liveAsOf, baseSnapshot: viewedBase });
  expect(viewedModel.raid).toMatchObject({ round: 44, cutoff: Date.parse('2026-12-12T05:00:00+09:00'), status: 'estimated' });
  expect(viewedModel.epochs.length).toBeGreaterThan(0);
  const missingRules = compileComparisonModel({ ...context, asOf: liveAsOf, baseSnapshot: {
    ...viewedBase, coverage: { ...viewedBase.coverage, future: { ...viewedBase.coverage.future, missing: ['authority_coverage', 'reward_rules'] } },
  } });
  expect(missingRules.raid).toBeNull();
});

it('runs all policies, reuses configured supply across stock edits, and drops it on cutoff change and clear', async () => {
  const load = useComparisonModule();
  const replies: PreviewComparisonWorkerResponse[] = [];
  const runner = createPreviewComparisonWorkerHandler(r => replies.push(r));
  const compare = async (ctx: PreviewComparisonContext, controls = options) => {
    const id = replies.length + 1;
    await runner.handle({ type: 'previewComparison', context: ctx, options: controls, id });
    const reply = replies.at(-1)!;
    if (reply.type !== 'previewComparisonResult') throw new Error(JSON.stringify(reply));
    expect(reply.id).toBe(id);
    return reply.result;
  };
  const cold = await compare(context);
  expect(cold.cache).toEqual({ recourseHit: false, v4SupplyHit: false });
  expect(cold.raidClock).toMatchObject({ round: 44, cutoffAt: '2026-12-11T20:00:00.000Z', preCutoffEpochs: 10,
    cutoffStatus: 'estimated', scopedConditional: true });
  expect(cold.batch.cap10).toMatchObject({ action: { kind: 'use', kit: 'yellow', count: 1 }, p15: 1, confirmations: 1 });
  expect(cold.recourse).toMatchObject({ available: true, scope: 'first-epoch-exact', certifiedFullTree: false,
    mathematical: 'wait', actionable: 'wait', economicOnlyWait: true, nowP: 1, waitP: 1, nextReceiptAt: '2026-12-02T20:00:00.000Z' });
  expect(cold.m2).toMatchObject({ available: true, scope: 'single-stage-log-residual', certifiedFullTree: false,
    action: { kind: 'use', kit: 'yellow', count: 1 }, p15: 1, expectedPieces: 10, yellowDepletion: 1 });
  expect(cold.saa).toMatchObject({ available: true, scope: 'sampled-saa', certifiedFullTree: false, transitions: expect.any(Number) });
  expect(cold.saaRb).toMatchObject({ available: true, scope: 'sampled-saa', certifiedFullTree: false,
    transitions: expect.any(Number), endpointCells: expect.any(Number), selectedFollowUpEpoch: expect.any(Number) });
  expect(cold.cem).toMatchObject({ available: true, scope: 'parameterized-cem', certifiedFullTree: false,
    transitions: expect.any(Number), capped: false, completedGenerations: 2 });
  expect(cold.cemFixed).toMatchObject({ available: true, scope: 'parameterized-cem', certifiedFullTree: false,
    transitions: expect.any(Number), endpointCells: expect.any(Number), completedGenerations: expect.any(Number) });
  expect(cold.adaptiveWait).toMatchObject({ available: true, scope: 'multi-epoch-outer-bound', certifiedFullTree: false,
    method: 'marginalExtremalV1', epochsUsed: 10, deltaLower: expect.any(Number), deltaUpper: expect.any(Number) });
  if (!cold.adaptiveWait?.available) throw new Error('expected adaptiveWait');
  expect(cold.adaptiveWait.deltaLower).toBeLessThanOrEqual(cold.adaptiveWait.deltaUpper);
  const warm = await compare(context, { ...options, recourseEpsilon: '1/400' });
  expect(warm.cache).toEqual({ recourseHit: true, v4SupplyHit: true });
  expect(warm.recourse).toMatchObject({ economicOnlyWait: true, actionable: 'no-material-wait', cacheHit: true });

  const edited = await compare({ ...context, start: { grade: 'SR', level: 14, exp: 0 }, stock: { blue: 150, purple: 0, yellow: 0 } });
  expect(edited.cache).toEqual(warm.cache);
  expect(edited.batch).toMatchObject({ scope: 'current-stock-exact',
    cap10: { action: { kind: 'use', kit: 'blue', count: 10 }, confirmations: 1 + 0.9 ** 10 },
    nMax: { action: { kind: 'use', kit: 'blue', count: 15 }, confirmations: 1 } });

  const nearCutoff = { ...context, asOf: '2026-12-11T19:55:00.000Z' };
  const scoped = await compare(nearCutoff);
  expect(scoped.cache).toEqual(cold.cache);
  expect(scoped.recourse).toMatchObject({ available: false, reason: expect.any(String) });
  expect(scoped.saa.available && scoped.cem.available && scoped.m2.available).toBe(true);
  expect((await compare(nearCutoff)).cache.v4SupplyHit).toBe(true);
  await runner.handle({ type: 'previewComparisonClear', id: 20 });
  expect(replies.at(-1)).toEqual({ type: 'previewComparisonCleared', id: 20 });
  expect((await compare(nearCutoff)).cache.v4SupplyHit).toBe(false);
  expect(load).toHaveBeenCalledTimes(2);

  const noRaid = { ...context, baseSnapshot: { ...baseSnapshot, soloRounds: [] } };
  const fallback = await compare(noRaid);
  expect(fallback.raidClock).toBeNull();
  expect(fallback.saa.available || fallback.cem.available || fallback.recourse.available
    || fallback.adaptiveWait?.available || fallback.saaRb?.available || fallback.cemFixed?.available).toBe(false);
  expect(fallback.batch.cap10.p15).toBe(1);
  const recurringYellow = toNumber(certifiedRecurringRate(baseSnapshot)[2]);
  expect(fallback.m2.available && fallback.m2.expectedLoss).toBeCloseTo(Math.log((10 + recurringYellow) / recurringYellow));
}, 60_000);

it('isolates an oversized encoded supply request from single-stage and first-epoch solvers', async () => {
  useComparisonModule();
  const encode = TextEncoder.prototype.encode;
  vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function(this: TextEncoder, text) {
    return text?.startsWith('{"op":"researchV4","request":{"op":"configureSupply"') ?
      new Uint8Array(32 * 1024 * 1024 + 1) : encode.call(this, text);
  });
  const post = vi.fn();
  await createPreviewComparisonWorkerHandler(post).handle({ id: 1, type: 'previewComparison', options,
    context: { ...context, asOf: '2026-12-02T19:00:00.000Z', jointSnapshot: { ...context.jointSnapshot!,
      events: joint.events.filter(e => e.at === '2026-12-02T20:00:00.000Z') } } });
  const unavailable = { available: false, reason: 'supply_payload_too_large' };
  expect(post.mock.calls[0]?.[0]).toMatchObject({ type: 'previewComparisonResult',
    result: { recourse: { available: true }, m2: { available: true },
      adaptiveWait: unavailable, saa: unavailable, saaRb: unavailable, cem: unavailable, cemFixed: unavailable } });
});

it('routes D0-only comparison and clear without closing the certified worker channel', async () => {
  useComparisonModule();
  const channel = new EventTarget();
  const send = (data: unknown) => { channel.dispatchEvent(new MessageEvent('message', { data })); };
  vi.stubGlobal('self', Object.assign(channel, { postMessage(data: unknown) {
    channel.dispatchEvent(new MessageEvent('reply', { data }));
  } }));
  await import('./browserWorker.ts');
  const exchange = (request: unknown) => new Promise<PreviewComparisonWorkerResponse>(resolve => {
    channel.addEventListener('reply', e => resolve((e as MessageEvent).data), { once: true });
    send(request);
  });
  const reply = await exchange({ type: 'previewComparison', id: 1, options, context: { ...context, mode: 'legacy-d0' } });
  const unavailable = { available: false, reason: 'legacy_d0_only' };
  expect(reply).toMatchObject({ type: 'previewComparisonResult', id: 1, result: { raidClock: null,
    batch: { cap10: { p15: 1 }, nMax: { p15: 1 } }, recourse: unavailable, adaptiveWait: unavailable,
    m2: unavailable, saa: unavailable, saaRb: unavailable, cem: unavailable, cemFixed: unavailable } });
  expect(await exchange({ type: 'previewComparisonClear', id: 2 })).toEqual({ type: 'previewComparisonCleared', id: 2 });
  const client = new ServiceH14Client({ createWorker: () => ({
    runtime: 'browser', postMessage: send, terminate() {}, listen(onMessage) {
      const deliver = (e: Event) => onMessage((e as MessageEvent<ServiceH14RuntimeMessage>).data);
      channel.addEventListener('reply', deliver);
      return () => channel.removeEventListener('reply', deliver);
    },
  }) });
  try {
    const result = await client.request(await certifiedWorkerFixture(), { sessionId: 'after-preview-clear' });
    expect(result.output.current?.status).toBe('use_certified');
  } finally { await client.dispose(); }
});

it('terminates superseded work, ignores its late reply, and aborts or disposes the active worker', async () => {
  const ports: Port[] = [];
  class Port {
    constructor() { ports.push(this); }
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage?: (e: { data: PreviewComparisonWorkerResponse }) => void;
  }
  vi.stubGlobal('Worker', Port);
  const client = createPreviewComparisonClient();
  expect(ports).toHaveLength(0);
  const first = client.compare(context, options);
  const abort = new AbortController();
  const next = client.compare(context, options, abort.signal);
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  expect(ports[0]!.terminate).toHaveBeenCalledOnce();
  ports[0]!.onmessage!({ data: { type: 'previewComparisonError', id: 2, message: 'stale' } });
  abort.abort();
  await expect(next).rejects.toMatchObject({ name: 'AbortError' });
  const last = client.compare(context, options);
  client.dispose();
  await expect(last).rejects.toMatchObject({ name: 'AbortError' });
  await expect(client.compare(context, options)).rejects.toThrow(/disposed/);
  expect(ports).toHaveLength(3);
});
});
