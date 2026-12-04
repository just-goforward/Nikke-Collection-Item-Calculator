import { createServiceH14WorkerHandler, type ServiceH14RuntimeMessage, type ServiceH14RuntimeRequest } from './workerHandler.ts';
import { createPreviewComparisonWorkerHandler } from './previewComparisonWorker.ts';
import type { PreviewComparisonWorkerRequest, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';

export type ServiceH14BrowserRequest = ServiceH14RuntimeRequest | PreviewComparisonWorkerRequest | {
  type: 'serviceH14BrowserInit';
  request: Extract<ServiceH14RuntimeRequest, { type: 'init' }>;
  wasmModule: WebAssembly.Module;
};

export function createServiceH14BrowserWorkerHandler(post: (message: ServiceH14RuntimeMessage | PreviewComparisonWorkerResponse) => void) {
  const handler = createServiceH14WorkerHandler(post);
  const comparison = createPreviewComparisonWorkerHandler(post);
  return (request: ServiceH14BrowserRequest) => {
    if (request?.type === 'serviceH14BrowserInit') return handler.handle(request.request, request);
    if (request?.type === 'previewComparison' || request?.type === 'previewComparisonClear') return comparison.handle(request);
    return handler.handle(request);
  };
}

const handle = createServiceH14BrowserWorkerHandler(message => self.postMessage(message));
self.addEventListener('message', ({ data }: MessageEvent<ServiceH14BrowserRequest>) => { void handle(data); });
