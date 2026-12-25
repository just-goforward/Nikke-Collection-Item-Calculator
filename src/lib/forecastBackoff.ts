declare const __B_GUARD_STOCK_FIRST__: boolean;
export const stockFirst = typeof __B_GUARD_STOCK_FIRST__ !== "undefined" && __B_GUARD_STOCK_FIRST__;

/** Per-tab, no persistence, no scheduled fetch. The server may lengthen an existing hold. */
export function createReadHold(now = () => performance.now()) {
  let until = 0;
  let failed = false;
  return {
    remaining: () => Math.max(0, until - now()),
    blocked: () => failed || now() < until,
    resume() {
      if (now() >= until) failed = false;
    },
    observe(response: Response) {
      if (response.status !== 429 && response.status !== 503) return;
      failed = true;
      const value = response.headers.get("retry-after")?.trim();
      if (!value) return;
      const serverClock = Date.parse(response.headers.get("date") ?? "");
      const delay = /^\d+$/.test(value)
        ? Number(value) * 1000
        : Date.parse(value) - (Number.isFinite(serverClock) ? serverClock : Date.now());
      if (Number.isFinite(delay) && delay > 0) until = Math.max(until, now() + delay);
    },
  };
}
export const forecastHold = /* @__PURE__ */ createReadHold();
export const calendarHold = /* @__PURE__ */ createReadHold();

/** Share only an unfinished read of the same primary. Each consumer verifies the
 * bytes itself and uses the clocks at the beginning of the original fetch. */
export function createInFlightRead<T>(fetchOnce: (signal: AbortSignal) => Promise<T>) {
  const pending = new Map<string, { controller: AbortController; readers: number; result: Promise<T> }>();
  return async (source: string, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted();
    let entry = pending.get(source);
    if (!entry) {
      const controller = new AbortController();
      const result = fetchOnce(controller.signal).finally(() => {
        if (pending.get(source)?.controller === controller) pending.delete(source);
      });
      entry = { controller, readers: 0, result };
      pending.set(source, entry);
    }
    entry.readers++;
    let rejectRead: (reason: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectRead = reject;
    });
    const abort = () => rejectRead(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) abort();
      return await Promise.race([entry.result, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (--entry.readers === 0 && pending.get(source) === entry) {
        pending.delete(source);
        entry.controller.abort();
      }
    }
  };
}
