import { Worker } from 'node:worker_threads';
import type { BGuardAuditWorkerPort } from './auditWorkerHandler.ts';
import { BGuardClient, type BGuardWorkerPort } from './client.ts';

export function createNodeBGuardClient(workerUrl: URL = new URL('./nodeWorker.ts', import.meta.url),
  options: { idleTimeoutMs?: number; auditWorkerUrl?: URL } = {}): BGuardClient {
  const { auditWorkerUrl, ...rest } = options;
  return new BGuardClient({
    ...rest,
    createWorker(): BGuardWorkerPort {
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
    },
    ...(auditWorkerUrl ? {
      createAuditWorker(): BGuardAuditWorkerPort {
        const worker = new Worker(auditWorkerUrl);
        return {
          runtime: 'node', postMessage: message => worker.postMessage(message), terminate: () => worker.terminate(),
          listen(message, error) {
            const exit = (code: number) => error(new Error(`B-Guard Audit Worker exited (${code}).`));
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
      },
    } : {}),
  });
}
