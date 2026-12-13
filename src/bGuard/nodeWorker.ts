import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { SERVICE_H14_NATIVE_PIN } from '../serviceH14/loader.ts';
import { B_GUARD_NATIVE_PIN } from './profile.ts';
import { createBGuardWorkerHandler } from './workerHandler.ts';

if (!parentPort) throw new Error('b_guard_node_worker_port');
const port = parentPort;
const handler = createBGuardWorkerHandler(message => port.postMessage(message), {
  readBGuardWasmBytes: () => readFile(resolve(process.cwd(), 'src/bGuard', B_GUARD_NATIVE_PIN.relativePath)),
  readH14WasmBytes: () => readFile(resolve(process.cwd(), `public${SERVICE_H14_NATIVE_PIN.assetPath}`)),
});
port.on('message', request => { void handler.handle(request); });
port.on('close', () => handler.close());
