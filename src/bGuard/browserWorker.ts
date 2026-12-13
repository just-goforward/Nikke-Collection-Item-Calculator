import { createBGuardWorkerHandler, type BGuardRuntimeRequest } from './workerHandler.ts';

const handler = createBGuardWorkerHandler(message => self.postMessage(message));
self.addEventListener('message', (event: MessageEvent<BGuardRuntimeRequest>) => { void handler.handle(event.data); });
