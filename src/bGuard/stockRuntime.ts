import type { SolverInput } from "../../shared/game.ts";
import type { Triple } from "../certified/types.ts";
import { CERTIFIED_WORKER_RESPONSE_RESERVE_MS } from "../certifiedRuntime/protocol.ts";
import { ServiceH14DeadlineError } from "../serviceH14/deadline.ts";
import { readStockResponse, type StockResponse, stockRequest } from "./stockRuntimeProtocol.ts";
import type { BGuardCurrent } from "./types.ts";

/** One request per worker. Termination also interrupts a blocked asset read or synchronous WASM call. */
export async function solveStock(
  input: SolverInput,
  basis: Triple,
  signal: AbortSignal,
  remainingMs: number,
): Promise<BGuardCurrent> {
  const started = performance.now(),
    wallStarted = Date.now();
  const abortError = () => new DOMException("b_guard_stock_cancelled", "AbortError");
  const timeoutError = () => new ServiceH14DeadlineError("certified_total_deadline");
  if (signal.aborted) throw abortError();
  if (!Number.isFinite(remainingMs) || remainingMs <= CERTIFIED_WORKER_RESPONSE_RESERVE_MS)
    throw timeoutError();
  const request = stockRequest(input, basis, wallStarted, remainingMs);
  const deadline = started + (request.deadlineAt - wallStarted);
  const left = () => Math.min(deadline - performance.now(), request.deadlineAt - Date.now());
  const check = () => {
    if (signal.aborted) throw abortError();
    if (left() <= 0) throw timeoutError();
  };
  if (left() <= CERTIFIED_WORKER_RESPONSE_RESERVE_MS) throw timeoutError();
  const worker = new Worker(new URL("./browserStockWorker.ts", import.meta.url), {
    type: "module",
    name: "b-guard-stock",
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const dispose = () => {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      worker.onmessage = worker.onmessageerror = worker.onerror = null;
      worker.terminate();
    };
    const fail = (reason: unknown) => {
      if (settled) return;
      dispose();
      reject(reason);
    };
    const abort = () => fail(abortError());
    try {
      signal.addEventListener("abort", abort, { once: true });
      worker.onmessage = (event: MessageEvent<StockResponse>) => {
        if (settled) return;
        try {
          const current = readStockResponse(event.data, request, check);
          dispose();
          resolve(current);
        } catch (error) {
          fail(error);
        }
      };
      worker.onerror = () => fail(new Error("b_guard_stock_worker"));
      worker.onmessageerror = () => fail(new Error("b_guard_stock_clone"));
      check();
      timer = setTimeout(() => fail(timeoutError()), Math.ceil(left()));
      worker.postMessage(request);
    } catch (error) {
      fail(error);
    }
  });
}
