import { loadSharedServiceH14Module } from './loader.ts';
import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonResult,
  PreviewComparisonWorkerRequest, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';

export function createPreviewComparisonClient() {
  let worker: Worker | undefined, nextId = 0, disposed = false;
  let pending: { id: number; running: boolean; resolve(result: PreviewComparisonResult): void; reject(reason: unknown): void; cleanup(): void } | undefined;

  function retire() {
    worker?.terminate();
    worker = undefined;
  }

  function cancel(error: unknown = new DOMException('Comparison cancelled', 'AbortError')) {
    const task = pending;
    pending = undefined;
    if (task?.running) retire();
    task?.cleanup();
    task?.reject(error);
  }

  function spawn() {
    const port = new Worker(new URL('./browserWorker.ts', import.meta.url), { type: 'module', name: 'preview-policy-comparison' });
    port.onmessage = ({ data }: MessageEvent<PreviewComparisonWorkerResponse>) => {
      if (worker !== port || !pending || pending.id !== data.id) return;
      pending.cleanup();
      if (data.type === 'previewComparisonResult') pending.resolve(data.result);
      else pending.reject(new Error(data.type === 'previewComparisonError' ? data.message : 'Comparison cleared'));
      pending = undefined;
    };
    port.onerror = e => { if (worker === port) cancel(e.error ?? new Error(e.message)); };
    port.onmessageerror = () => { if (worker === port) cancel(new Error('Comparison response could not be cloned')); };
    return port;
  }

  return {
    async compare(context: PreviewComparisonContext, options: PreviewComparisonOptions, signal?: AbortSignal) {
      if (disposed) throw new Error('Comparison client disposed');
      signal?.throwIfAborted();
      if (pending) cancel(new DOMException('Comparison superseded', 'AbortError'));
      const id = ++nextId;
      return new Promise<PreviewComparisonResult>((resolve, reject) => {
        const abort = () => cancel(signal!.reason);
        const task: NonNullable<typeof pending> = { id, running: false, resolve, reject, cleanup: () => signal?.removeEventListener('abort', abort) };
        pending = task;
        signal?.addEventListener('abort', abort, { once: true });
        void loadSharedServiceH14Module().then(wasmModule => {
          if (pending !== task) return;
          const port = worker ??= spawn();
          port.postMessage({ type: 'previewComparison', id, context, options, wasmModule } satisfies PreviewComparisonWorkerRequest);
          task.running = true;
        }).catch(error => { if (pending === task) cancel(error); });
      });
    },
    cancel: () => cancel(),
    dispose() { disposed = true; cancel(); retire(); },
  };
}
