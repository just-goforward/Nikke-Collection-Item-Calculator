import { Worker } from 'node:worker_threads';
import { BGuardClient, type BGuardWorkerPort } from './client.ts';

export function createNodeBGuardClient(workerUrl: URL = new URL('./nodeWorker.ts', import.meta.url),
  options: { idleTimeoutMs?: number } = {}): BGuardClient {
  return new BGuardClient({ ...options, createWorker(): BGuardWorkerPort {
    const worker = new Worker(workerUrl);
    return {
      runtime: 'node', postMessage: message => worker.postMessage(message), terminate: () => worker.terminate(),
      listen(message, error) {
        const exit = (code: number) => error(new Error(`B-Guard Worker exited (${code}).`));
        worker.on('message', message);
        worker.on('error', error);
        worker.on('messageerror', error);
        worker.on('exit', exit);
        return () => {
          worker.off('message', message);
          worker.off('error', error);
          worker.off('messageerror', error);
          worker.off('exit', exit);
        };
      },
    };
  } });
}
