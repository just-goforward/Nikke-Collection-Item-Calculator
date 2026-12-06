import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
import { createServiceH14Client } from './browserClient.ts';
import type { ServiceH14BrowserRequest } from './browserWorker.ts';
import { ServiceH14Client, type ServiceH14WorkerPort } from './client.ts';
import { SERVICE_H14_NATIVE_PIN } from './loader.ts';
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

it('downloads and compiles the pinned WASM once across browser workers', async () => {
  const input = await certifiedWorkerFixture();
  const bytes = await readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`);
  const fetchWasm = vi.fn(async () => new Response(new Uint8Array(bytes)));
  const compile = vi.spyOn(WebAssembly, 'compile');
  vi.stubGlobal('self', new EventTarget());
  vi.stubGlobal('fetch', fetchWasm);
  const first = createServiceH14Client();
  const second = createServiceH14Client();
  try {
    const { createServiceH14BrowserWorkerHandler } = await import('./browserWorker.ts');
    class BrowserPort extends EventTarget {
      private handle = createServiceH14BrowserWorkerHandler(data => {
        this.dispatchEvent(new MessageEvent('message', { data: structuredClone(data) }));
      });
      postMessage(message: ServiceH14BrowserRequest) {
        void this.handle(structuredClone(message));
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', BrowserPort);
    const result = await first.request(input, { sessionId: 'first-browser-worker' });
    await first.dispose();
    const replacement = await second.request({ ...input, stock: [0, 0, 0] }, { sessionId: 'second-browser-worker' });
    expect(result.output.current?.status).toBe('use_certified');
    expect(replacement.output.current?.status).toBe('preserve');
    expect(fetchWasm).toHaveBeenCalledExactlyOnceWith(SERVICE_H14_NATIVE_PIN.assetPath,
      { cache: 'force-cache', credentials: 'omit', redirect: 'error' });
    expect(compile).toHaveBeenCalledOnce();
  } finally {
    await first.dispose();
    await second.dispose();
    compile.mockRestore();
    vi.unstubAllGlobals();
  }
});
