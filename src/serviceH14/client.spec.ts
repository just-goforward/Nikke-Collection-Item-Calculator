import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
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
