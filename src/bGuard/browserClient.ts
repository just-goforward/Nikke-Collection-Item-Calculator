import type { BGuardAuditWorkerPort, BGuardAuditWorkResponse } from './auditWorkerHandler.ts';
import { BGuardClient } from './client.ts';
import { B_GUARD_PROFILE } from './profile.ts';
import type { BGuardRuntimeMessage } from './workerHandler.ts';

export { BGuardClient, BGuardRuntimeError, isBGuardInterruption } from './client.ts';

export function createBGuardClient(): BGuardClient {
  return new BGuardClient({
    createWorker() {
      const worker = new Worker(new URL('./browserWorker.ts', import.meta.url), { type: 'module', name: B_GUARD_PROFILE.id });
      return {
        runtime: 'browser', postMessage: message => worker.postMessage(message), terminate: () => worker.terminate(),
        listen(message, error) {
          const onMessage = (event: MessageEvent<BGuardRuntimeMessage>) => message(event.data);
          const onError = (event: ErrorEvent) => error(event.error ?? event.message);
          const onMessageError = () => error(new Error('b_guard_response_clone_failed'));
          worker.addEventListener('message', onMessage);
          worker.addEventListener('error', onError);
          worker.addEventListener('messageerror', onMessageError);
          return () => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
          };
        },
      };
    },
    createAuditWorker(): BGuardAuditWorkerPort {
      const worker = new Worker(new URL('./browserAuditWorker.ts', import.meta.url), {
        type: 'module', name: `${B_GUARD_PROFILE.id}-audit`,
      });
      return {
        runtime: 'browser', postMessage: message => worker.postMessage(message), terminate: () => worker.terminate(),
        listen(message, error) {
          const onMessage = (event: MessageEvent<BGuardAuditWorkResponse>) => message(event.data);
          const onError = (event: ErrorEvent) => error(event.error ?? event.message);
          const onMessageError = () => error(new Error('b_guard_audit_clone_failed'));
          worker.addEventListener('message', onMessage);
          worker.addEventListener('error', onError);
          worker.addEventListener('messageerror', onMessageError);
          return () => {
            worker.removeEventListener('message', onMessage);
            worker.removeEventListener('error', onError);
            worker.removeEventListener('messageerror', onMessageError);
          };
        },
      };
    },
  });
}
