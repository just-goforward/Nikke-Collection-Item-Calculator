import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonResult,
  PreviewComparisonWorkerRequest, PreviewComparisonWorkerResponse } from './previewComparisonTypes.ts';

export function createPreviewComparisonClient() {
  let worker: Worker | undefined, nextId = 0, disposed = false;
  let pending: { id: number; resolve(result: PreviewComparisonResult): void; reject(reason: unknown): void; cleanup(): void } | undefined;

  function cancel(error: unknown = new DOMException('Comparison cancelled', 'AbortError')) {
    worker?.terminate();
    worker = undefined;
    pending?.cleanup();
    pending?.reject(error);
    pending = undefined;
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
      const port = worker ??= spawn();
      const id = ++nextId;
      return new Promise<PreviewComparisonResult>((resolve, reject) => {
        const abort = () => cancel(signal!.reason);
        pending = { id, resolve, reject, cleanup: () => signal?.removeEventListener('abort', abort) };
        signal?.addEventListener('abort', abort, { once: true });
        try { port.postMessage({ type: 'previewComparison', id, context, options } satisfies PreviewComparisonWorkerRequest); }
        catch (error) { cancel(error); }
      });
    },
    cancel: () => cancel(),
    dispose() { disposed = true; cancel(); },
  };
}
