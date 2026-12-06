import { createServiceH14WorkerHandler, type ServiceH14RuntimeMessage, type ServiceH14RuntimeRequest } from './workerHandler.ts';
import { createPreviewComparisonWorkerHandler } from './previewComparisonWorker.ts';
import type { PreviewComparisonWorkerRequest, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';
import { rootCandidate } from '../lib/rootCandidate.ts';

type BrowserSolveRequest = ServiceH14RuntimeRequest | {
  type: 'serviceH14BrowserInit';
  request: Extract<ServiceH14RuntimeRequest, { type: 'init' }>;
  wasmModule: WebAssembly.Module;
};

export type ServiceH14BrowserRequest = BrowserSolveRequest | PreviewComparisonWorkerRequest;
declare const __PRODUCTION_ROOT_SITE__: boolean;

export function createServiceH14BrowserWorkerHandler(post: (message: ServiceH14RuntimeMessage | PreviewComparisonWorkerResponse) => void) {
  const handler = createServiceH14WorkerHandler(post);
  const handleSolve = (request: BrowserSolveRequest) =>
    request?.type === 'serviceH14BrowserInit' ? handler.handle(request.request, request) : handler.handle(request);
  if ((typeof __PRODUCTION_ROOT_SITE__ !== 'undefined' && __PRODUCTION_ROOT_SITE__) || rootCandidate)
    return (request: ServiceH14BrowserRequest) => handleSolve(request as BrowserSolveRequest);

  const comparison = createPreviewComparisonWorkerHandler(post);
  return (request: ServiceH14BrowserRequest) => {
    if (request?.type === 'previewComparison' || request?.type === 'previewComparisonClear') return comparison.handle(request);
    return handleSolve(request);
  };
}

const handle = createServiceH14BrowserWorkerHandler(message => self.postMessage(message));
self.addEventListener('message', ({ data }: MessageEvent<ServiceH14BrowserRequest>) => { void handle(data); });
