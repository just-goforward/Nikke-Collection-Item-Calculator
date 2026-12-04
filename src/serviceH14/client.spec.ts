import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
import { createServiceH14Client } from './browserClient.ts';
import type { ServiceH14BrowserRequest } from './browserWorker.ts';
import { ServiceH14Client, type ServiceH14WorkerPort } from './client.ts';
import { loadServiceH14Module, SERVICE_H14_NATIVE_PIN } from './loader.ts';
import { createPreviewComparisonClient } from './previewComparisonClient.ts';
import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';
import { createPreviewComparisonWorkerHandler } from './previewComparisonWorker.ts';
import { createServiceH14WorkerHandler, type ServiceH14RuntimeMessage } from './workerHandler.ts';

it('serves consecutive calculations on one healthy port and terminates it on disposal', async () => {
  const terminate = vi.fn();
  const createWorker = vi.fn((): ServiceH14WorkerPort => {
    let deliver: (message: ServiceH14RuntimeMessage) => void;
    const handler = createServiceH14WorkerHandler(message => {
      const copy = structuredClone(message);
      queueMicrotask(() => deliver(copy));
    }, () => readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`));
    return {
      runtime: 'browser',
      listen(listener) { deliver = listener; return () => { deliver = () => {}; }; },
      postMessage(request) { void handler.handle(structuredClone(request)); },
      terminate() { handler.close(); terminate(); },
    };
  });
  const client = new ServiceH14Client({ createWorker });
  try {
    const input = await certifiedWorkerFixture();
    const options = { sessionId: 'sequential' };
    const first = await client.request(input, options);
    const second = await client.request({ ...input, stock: [0, 0, 0] }, options);
    expect(first.output.current?.status).toBe('use_certified');
    expect(second.output.current?.status).toBe('preserve');
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(terminate).not.toHaveBeenCalled();
  } finally {
    await client.dispose();
  }
  expect(terminate).toHaveBeenCalledTimes(1);
});

it('reuses an idle comparison worker and shares verified WASM with certified and replacement workers', async () => {
  const input = await certifiedWorkerFixture();
  const context: PreviewComparisonContext = {
    start: { grade: input.grade, level: input.level, exp: input.exp }, stock: { blue: 0, purple: 0, yellow: 10 },
    asOf: input.asOf, baseSnapshot: input.snapshot, mode: 'legacy-d0',
  };
  const options: PreviewComparisonOptions = { stopPolicy: 'allowed', recourseEpsilon: '0' };
  const bytes = await readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`);
  const fetchWasm = vi.fn(() => Promise.resolve(new Response(new Uint8Array(bytes))));
  const compile = vi.spyOn(WebAssembly, 'compile');
  vi.stubGlobal('self', new EventTarget());
  vi.stubGlobal('fetch', fetchWasm);
  const comparison = createPreviewComparisonClient();
  const certified = createServiceH14Client();
  const ports: Port[] = [];
  type Port = EventTarget & {
    posted: (() => void) | undefined;
    terminate: ReturnType<typeof vi.fn>;
  };
  try {
    const { createServiceH14BrowserWorkerHandler } = await import('./browserWorker.ts');
    class BrowserPort extends EventTarget implements Port {
      constructor() { super(); ports.push(this); }
      onmessage?: (event: MessageEvent) => void;
      posted: Port['posted'];
      terminate = vi.fn();
      handle = createServiceH14BrowserWorkerHandler(data => {
        const event = new MessageEvent('message', { data: structuredClone(data) });
        this.onmessage?.(event);
        this.dispatchEvent(event);
      });
      postMessage(request: ServiceH14BrowserRequest) {
        if (this.posted) this.posted();
        else void this.handle(structuredClone(request));
      }
    }
    vi.stubGlobal('Worker', BrowserPort);
    expect((await comparison.compare(context, options)).batch.cap10.p15).toBe(1);
    comparison.cancel();
    const clean = comparison.compare(context, options);
    comparison.cancel();
    await expect(clean).rejects.toMatchObject({ name: 'AbortError' });
    expect((await comparison.compare(context, options)).batch.cap10.p15).toBe(1);
    expect(ports).toHaveLength(1);
    expect(ports[0]?.terminate).not.toHaveBeenCalled();

    const first = ports[0]!;
    const posted = new Promise<void>(resolve => { first.posted = resolve; });
    const aborted = new AbortController();
    const running = comparison.compare(context, options, aborted.signal);
    await posted;
    aborted.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(first.terminate).toHaveBeenCalledOnce();

    expect((await certified.request(input, { sessionId: 'shared-module' })).output.current?.status).toBe('use_certified');
    expect((await comparison.compare(context, options)).batch.cap10.p15).toBe(1);
    expect(ports).toHaveLength(3);
    expect(fetchWasm).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/wasm\/service-fused-h14-[a-f0-9]{64}\.wasm$/),
      { cache: 'force-cache', credentials: 'omit', redirect: 'error' });
    expect(compile).toHaveBeenCalledOnce();
  } finally {
    comparison.dispose();
    await certified.dispose();
    compile.mockRestore();
    vi.unstubAllGlobals();
  }
  for (const port of ports) expect(port.terminate).toHaveBeenCalledOnce();
});

it('runs only the policies affected by each comparison control', async () => {
  const { asOf, snapshot } = await certifiedWorkerFixture();
  const context: PreviewComparisonContext = {
    asOf, mode: 'timed', start: { grade: 'SR', level: 14, exp: 2900 }, stock: { blue: 0, purple: 0, yellow: 10 },
    baseSnapshot: {
      ...snapshot,
      coverage: { ...snapshot.coverage, from: asOf, until: '2026-11-14T00:00:00Z',
        future: { ...snapshot.coverage.future, complete: true, missing: [] } },
      soloRounds: [{ round: 1, startGameDate: '2026-10-15', endGameDate: null, status: 'confirmed', sourceIds: [] }],
      events: ['2026-10-15', '2026-10-16'].map(gameDate => ({
        id: gameDate, at: `${gameDate}T03:00:00Z`, gameDate, kind: 'grant', status: 'confirmed',
        refs: [{ lawId: 'deterministic:0,0,10', count: 1 }], ruleId: 'fixed-test-grant',
      })),
    },
  };
  const options: PreviewComparisonOptions = { stopPolicy: 'allowed', recourseEpsilon: '0',
    horizonGap: { enabled: true, mode: 'statistical', sampleBudget: 64 } };
  const wasmModule = await loadServiceH14Module(() => readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`));
  let response: PreviewComparisonWorkerResponse | undefined, id = 0;
  const worker = createPreviewComparisonWorkerHandler(value => { response = value; });
  const run = async (controls: PreviewComparisonOptions, input = context) => {
    await worker.handle({ type: 'previewComparison', id: ++id, context: input, options: controls, wasmModule });
    if (response?.type !== 'previewComparisonResult') throw Error(JSON.stringify(response));
    return response.result;
  };
  const calls: string[] = [];
  const encode = TextEncoder.prototype.encode;
  const spy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, text) {
    if (text?.startsWith('{"op":')) {
      const command = JSON.parse(text) as { op: string; request?: { op?: string } };
      calls.push(command.op === 'researchV4' ? command.request!.op! : command.op);
    }
    return encode.call(this, text);
  });
  try {
    const cold = await run(options);
    expect(cold.batch.cap10).toMatchObject({ cap: 10, action: { kind: 'use', kit: 'yellow', count: 1 }, p15: 1 });
    expect(cold.batch.nMax).toEqual({ ...cold.batch.cap10, cap: 'n_max' });
    expect(cold).toMatchObject({ recourse: { available: true }, horizonGap: { available: true }, m2: { available: true },
      adaptiveWait: { available: true }, saa: { available: true }, saaRb: { available: true }, cem: { available: true }, cemFixed: { available: true } });
    expect(calls.splice(0).filter(op => op === 'researchBatch')).toHaveLength(1);

    const withBoxes: PreviewComparisonOptions = { ...options, heldBoxes: { regular: 1, boxII: 0 } };
    expect((await run(withBoxes)).horizonGap?.available).toBe(true);
    expect(calls.splice(0)).toEqual(['horizonGapSolve']);

    const withTolerance: PreviewComparisonOptions = { ...withBoxes, recourseEpsilon: '1/400' };
    expect((await run(withTolerance)).recourse).toMatchObject({ available: true, cacheHit: true });
    expect(calls.splice(0)).toEqual(['researchRecourse']);

    const forced: PreviewComparisonOptions = { ...withTolerance, stopPolicy: 'only-when-no-action' };
    expect((await run(forced)).m2.available).toBe(true);
    expect(calls.splice(0)).toEqual(['researchBatch', 'm2Solve']);

    expect((await run(forced, { ...context, stock: { ...context.stock, blue: 110 } })).batch.nMax.cap).toBe('n_max');
    expect(calls.filter(op => op === 'researchBatch')).toHaveLength(2);
  } finally { spy.mockRestore(); }
});
