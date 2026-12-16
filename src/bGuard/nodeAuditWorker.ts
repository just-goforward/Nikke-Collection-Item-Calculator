import { parentPort } from 'node:worker_threads';
import { createBGuardAuditWorkerHandler, type BGuardAuditWorkRequest } from './auditWorkerHandler.ts';

if (!parentPort) throw new Error('b_guard_node_audit_worker_port');
const port = parentPort;
const handler = createBGuardAuditWorkerHandler(message => port.postMessage(message));
port.on('message', (request: BGuardAuditWorkRequest) => { handler.handle(request); });
port.on('close', () => handler.close());
