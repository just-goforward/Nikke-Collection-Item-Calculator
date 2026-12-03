import { createServiceH14WorkerHandler, type ServiceH14RuntimeRequest } from './workerHandler.ts';
import { createPreviewComparisonWorkerHandler } from './previewComparisonWorker.ts';
import type { PreviewComparisonWorkerRequest } from './previewComparisonTypes.ts';
import { rootCandidate } from '../lib/rootCandidate.ts';
const handler=createServiceH14WorkerHandler(message=>self.postMessage(message));
if (rootCandidate) {
  self.addEventListener('message', ({data}:MessageEvent<ServiceH14RuntimeRequest>)=>void handler.handle(data));
} else {
  const comparison=createPreviewComparisonWorkerHandler(message=>self.postMessage(message));
  self.addEventListener('message',({data}:MessageEvent<ServiceH14RuntimeRequest | PreviewComparisonWorkerRequest>)=>{
    if(data&&(data.type==='previewComparison'||data.type==='previewComparisonClear'))void comparison.handle(data);
    else void handler.handle(data);
  });
}
