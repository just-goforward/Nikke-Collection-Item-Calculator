import { createBGuardAuditWorkerHandler, type BGuardAuditWorkRequest } from './auditWorkerHandler.ts';

const handler = createBGuardAuditWorkerHandler(message => self.postMessage(message));
self.addEventListener('message', (event: MessageEvent<BGuardAuditWorkRequest>) => { handler.handle(event.data); });
