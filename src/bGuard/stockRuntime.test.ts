import { readFile } from "node:fs/promises";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { SolverInput } from "../../shared/game.ts";
import { CertifiedLimit, WorkBudget } from "../certified/budget.ts";
import type { Triple } from "../certified/types.ts";
import { CERTIFIED_WORKER_MANAGED_CEILING } from "../certifiedRuntime/protocol.ts";
import { ServiceH14DeadlineError } from "../serviceH14/deadline.ts";
import { B_GUARD_NATIVE_PIN } from "./profile.ts";
import { solveStock } from "./stockRuntime.ts";
import {
  readStockResponse,
  type StockRequest,
  type StockResponse,
  stockRequest,
} from "./stockRuntimeProtocol.ts";

const stock: Triple = [6, 5, 71];
const sample: SolverInput = {
  start: { grade: "R", level: 11, exp: 0 },
  stock: { blue: 6, purple: 5, yellow: 71 },
  strategy: "supply",
};
function request(start = sample.start, pieces = stock, basis = pieces) {
  const [blue, purple, yellow] = pieces;
  return stockRequest({ start, stock: { blue, purple, yellow } }, basis, Date.now(), 15_000);
}

// Exercise the actual browser entry point, serving only the checked-in WASM bytes in memory.
let handle: (event: { data: unknown }) => Promise<void>;
let bytes: Uint8Array;
beforeAll(async () => {
  vi.stubGlobal("self", {
    addEventListener(type: string, listener: typeof handle, options: AddEventListenerOptions) {
      expect(type).toBe("message");
      expect(options.once).toBe(true);
      handle = listener;
    },
  });
  try {
    await import("./browserStockWorker.ts");
  } finally {
    vi.unstubAllGlobals();
  }
  expect(B_GUARD_NATIVE_PIN.sha256).toBe("a037457369cab2d3a3503219f2b4c4c0a09245a3adbd05aa8f39d67603de5ff5");
  bytes = await readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function execute(data: unknown, asset: Uint8Array | null = bytes) {
  const post = vi.fn<(message: StockResponse) => void>(),
    close = vi.fn();
  vi.stubGlobal("self", { postMessage: post, close });
  const load = vi.fn((url: URL, options: RequestInit) => {
    expect(url.pathname).toContain(B_GUARD_NATIVE_PIN.sha256);
    expect(url.pathname.endsWith(".wasm")).toBe(true);
    expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
    return new Response(new Uint8Array(asset ?? []));
  });
  vi.stubGlobal("fetch", load);
  await handle({ data });
  expect(load).toHaveBeenCalledTimes(asset ? 1 : 0);
  expect(post).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  return post.mock.calls[0]![0];
}

async function current(data: StockRequest) {
  const response = await execute(data);
  return readStockResponse(response, data, () => {});
}

test("returns exact stock-only probability with the fixed engine even when no forecasts are available", async () => {
  const input = request();
  expect(input).not.toHaveProperty("rates");
  expect(input).not.toHaveProperty("strategy");
  expect(await current(input)).toMatchObject({
    status: "use_certified",
    kit: "yellow",
    uses: 1,
    pieces: 10,
    value: { successP: { numerator: "21270119", denominator: "64000000" } },
  });
});

test("distinguishes R15 promotion, SR15 completion and an unreachable goal with a usable kit", async () => {
  const initial: Triple = [16, 19, 21],
    pieces: Triple = [16, 19, 11];
  const promotedInput = request({ grade: "R", level: 15, exp: 0 }, pieces, initial);
  expect(promotedInput).toMatchObject({ basis: initial, stock: pieces });
  const promoted = await current(promotedInput);
  expect(promoted).toEqual(await current(request({ grade: "SR", level: 5, exp: 0 }, pieces, initial)));
  expect(promoted.status).toBe("use_certified");
  expect(await current(request({ grade: "SR", level: 15, exp: 0 }, [0, 0, 0]))).toMatchObject({
    status: "complete",
    kit: null,
    uses: 0,
    value: { successP: { numerator: "1", denominator: "1" } },
  });
  expect(await current(request({ grade: "R", level: 0, exp: 0 }, [10, 9, 9]))).toMatchObject({
    status: "preserve",
    kit: null,
    uses: 0,
    value: { successP: { numerator: "0", denominator: "1" } },
  });
});

test("accepts inclusive piece bounds, 15-use batches and inherited prices", async () => {
  const certain = await current(request({ grade: "R", level: 0, exp: 0 }, [100_000, 100_000, 100_000]));
  expect(certain.value.successP).toEqual({ numerator: "1", denominator: "1" });
  expect(await current(request({ grade: "SR", level: 14, exp: 0 }, [100_000, 0, 0]))).toMatchObject({
    kit: "blue",
    uses: 15,
    pieces: 150,
  });
  const initial: Triple = [40, 20, 30],
    after: Triple = [40, 20, 10];
  const start = { grade: "SR" as const, level: 13, exp: 100 };
  expect(await current(request(start, initial))).toMatchObject({ kit: "yellow", uses: 2 });
  const next = { ...start, exp: 2100 };
  expect(await current(request(next, after, initial))).toMatchObject({ kit: "purple", uses: 1 });
  expect(await current(request(next, after))).toMatchObject({ kit: "purple", uses: 2 });
});

test("rejects mismatched inputs at the worker before reading the module", async () => {
  const valid = request();
  const sparse = Object.assign(new Array<number>(3), { 0: 6, 2: 71 });
  for (const patch of [
    { type: "other" },
    { rule: "stale" },
    { wasm: "stale" },
    { rates: [] },
    { batchLimit: 5 },
    { grade: "SSR" },
    { level: 1.5 },
    { level: 16 },
    { exp: 99 },
    { exp: 1000 },
    { grade: "SR", exp: 3000 },
    { level: 15, exp: 100 },
    { stock: [0, 0, -1] },
    { stock: [6, 5, 71.5] },
    { stock: sparse },
    { stock: [6, 5, NaN] },
    { basis: [6, 5, 100_001] },
    { basis: [6, 5, 61] },
    { basis: [6, 5, 72] },
    { basis: [6, 5] },
  ]) {
    expect(await execute({ ...valid, ...patch }, null)).toEqual({ type: "stock-error", code: "failed" });
  }
  for (const deadlineAt of [Date.now() - 1, Date.now() + 90, Date.now() + 20_000]) {
    expect(await execute({ ...valid, deadlineAt }, null)).toEqual({ type: "stock-error", code: "deadline" });
  }
});

test("refuses truncated and corrupt engine files without an alternate fetch", async () => {
  const corrupt = new Uint8Array(bytes);
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  for (const asset of [bytes.subarray(1), corrupt]) {
    expect(await execute(request(), asset)).toEqual({ type: "stock-error", code: "failed" });
  }
});

test("releases an unadmitted workspace and never loads the module under memory pressure", async () => {
  const release = vi.spyOn(WorkBudget.prototype, "release");
  const reserve = vi.spyOn(WorkBudget.prototype, "reserve").mockImplementationOnce(() => {
    throw new CertifiedLimit("managed_payload_ceiling");
  });
  expect(await execute(request(), null)).toEqual({ type: "stock-error", code: "memory" });
  expect(reserve.mock.instances[0]).toMatchObject({
    maxManagedPayloadBytes: CERTIFIED_WORKER_MANAGED_CEILING,
  });
  expect(release).toHaveBeenCalledWith(reserve.mock.calls[0]![0]);
});

test("rejects unrelated results, malformed rationals, inconsistent display and invalid physical actions", async () => {
  const data = request();
  const response = await execute(data);
  if (response.type !== "stock-result") throw new Error("missing stock result");
  const read = (message: unknown) => readStockResponse(message as StockResponse, data, () => {});
  for (const patch of [
    { id: crypto.randomUUID() },
    { deadlineAt: data.deadlineAt + 1 },
    { rule: "wrong" },
    { wasm: "wrong" },
    { grade: "SR" },
    { exp: 100 },
    { level: 10 },
    { stock: [6, 5, 61] },
    { basis: [6, 5, 81] },
  ]) {
    expect(() => read({ ...response, request: { ...data, ...patch } })).toThrow();
  }
  const {
    current: result,
    current: { value },
  } = response;
  for (const patch of [
    { status: "complete" },
    { kit: "purple" },
    { kit: null },
    { h7Applied: true },
    { optimalActionMask: 5 },
    { uses: 0 },
    { uses: 16, pieces: 160 },
    { uses: 2, pieces: 20 },
    { pieces: 9 },
    { decision: "wait" },
    { value: { ...value, display: { ...value.display, successP: 1 } } },
    { value: { ...value, depletionByColor: [] } },
    { value: { ...value, expectedConsumed: [...value.expectedConsumed].reverse() } },
    { value: { ...value, expectedTotalConsumptionC: value.successP } },
    ...["2", "-1", "00", "1".repeat(4097)].map((numerator) => ({
      value: { ...value, successP: { numerator, denominator: "1" } },
    })),
  ])
    expect(() => read({ ...response, current: { ...result, ...patch } })).toThrow();
});

test("rejects impossible denominators even with matching display, and binds zero to insufficient usable sets", async () => {
  const input = request();
  const valid = await current(input);
  const reject = (data: StockRequest, result: typeof valid) => {
    const message = { type: "stock-result" as const, request: data, current: result };
    expect(() => readStockResponse(message, data, () => {})).toThrow("b_guard_stock_invalid");
  };
  for (const denominator of [1, 3, 2 ** 22]) {
    const forged = structuredClone(valid);
    forged.value.successP = { numerator: "1", denominator: String(denominator) };
    forged.value.display.successP = 1 / denominator;
    reject(input, forged);
  }
  const short = request(sample.start, [6, 5, 21]);
  const zero = await current(short);
  expect(zero.status).toBe("preserve");
  reject(input, zero);
  reject(short, valid);
  const certain = request({ grade: "SR", level: 14, exp: 2000 }, [101, 99, 20]);
  const guaranteed = await current(certain);
  guaranteed.value.successP = { numerator: "1", denominator: "2" };
  guaranteed.value.display.successP = 0.5;
  reject(certain, guaranteed);
});

class BrowserWorker {
  static latest: BrowserWorker;
  onmessage: ((event: { data: StockResponse }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  onerror: (() => void) | null = null;
  request!: StockRequest;
  terminate = vi.fn();
  constructor(_url: URL, options: WorkerOptions) {
    expect(options.type).toBe("module");
    BrowserWorker.latest = this;
  }
  postMessage(message: StockRequest) {
    this.request = structuredClone(message);
  }
}

test("snapshots submitted input, accepts a single bound result, then detaches and terminates", async () => {
  vi.stubGlobal("Worker", BrowserWorker);
  const input = structuredClone(sample),
    basis: [number, number, number] = [...stock];
  const pending = solveStock(input, basis, new AbortController().signal, 15_000);
  const worker = BrowserWorker.latest;
  input.start.exp = 100;
  basis[2] = 0;
  const deliver = worker.onmessage!;
  deliver({ data: await execute(worker.request) });
  expect(await pending).toMatchObject({ kit: "yellow", uses: 1 });
  deliver({ data: { type: "stock-error", code: "failed" } });
  expect(worker.onmessage).toBeNull();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

test("declines injected settings, aborted and expired work without constructing a worker", async () => {
  const worker = vi.fn();
  vi.stubGlobal("Worker", worker);
  const signal = new AbortController().signal;
  await expect(solveStock({ ...sample, rates: [] } as SolverInput, stock, signal, 15_000)).rejects.toThrow();
  await expect(solveStock(sample, [6, 5, 70], signal, 15_000)).rejects.toThrow();
  await expect(solveStock(sample, stock, AbortSignal.abort(), 15_000)).rejects.toMatchObject({
    name: "AbortError",
  });
  await expect(solveStock(sample, stock, signal, 300)).rejects.toBeInstanceOf(ServiceH14DeadlineError);
  expect(worker).not.toHaveBeenCalled();
});

test("aborts pending WASM, ignores queued results and cleans up worker or clone errors", async () => {
  vi.stubGlobal("Worker", BrowserWorker);
  for (const cause of ["abort", "onerror", "onmessageerror"] as const) {
    const controller = new AbortController();
    const pending = solveStock(sample, stock, controller.signal, 15_000);
    const worker = BrowserWorker.latest;
    const late = worker.onmessage!;
    if (cause === "abort") controller.abort("changed");
    else worker[cause]!();
    await expect(pending).rejects.toMatchObject({ name: cause === "abort" ? "AbortError" : "Error" });
    late({ data: { type: "stock-error", code: "failed" } });
    expect(worker.terminate).toHaveBeenCalledOnce();
  }
});

test("terminates the worker when posting fails or a different request is delivered", async () => {
  vi.stubGlobal("Worker", BrowserWorker);
  const signal = new AbortController().signal;
  vi.spyOn(BrowserWorker.prototype, "postMessage").mockImplementationOnce(() => {
    throw new Error("clone_failed");
  });
  await expect(solveStock(sample, stock, signal, 15_000)).rejects.toThrow("clone_failed");
  expect(BrowserWorker.latest.terminate).toHaveBeenCalledOnce();
  const pending = solveStock(sample, stock, signal, 15_000);
  const worker = BrowserWorker.latest;
  worker.onmessage!({ data: await execute(request()) });
  await expect(pending).rejects.toThrow("b_guard_stock_invalid");
  expect(worker.terminate).toHaveBeenCalledOnce();
});

test("includes worker startup and delivery in the deadline, even if the timer is suspended", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", BrowserWorker);
  const signal = new AbortController().signal;
  const pending = solveStock(sample, stock, signal, 1_000);
  const first = BrowserWorker.latest;
  vi.advanceTimersByTime(1_000);
  await expect(pending).rejects.toBeInstanceOf(ServiceH14DeadlineError);
  expect(first.terminate).toHaveBeenCalledOnce();
  const delayed = solveStock(sample, stock, signal, 40_000);
  const second = BrowserWorker.latest;
  expect(second.request.deadlineAt).toBe(Date.now() + 15_000);
  vi.setSystemTime(Date.now() + 15_000);
  second.onmessage!({ data: { type: "stock-error", code: "failed" } });
  await expect(delayed).rejects.toBeInstanceOf(ServiceH14DeadlineError);
  expect(second.terminate).toHaveBeenCalledOnce();
  const r0 = solveStock({ ...sample, start: { ...sample.start, level: 0 } }, stock, signal, 40_000);
  expect(BrowserWorker.latest.request.deadlineAt).toBe(Date.now() + 20_000);
  vi.advanceTimersByTime(20_000);
  await expect(r0).rejects.toBeInstanceOf(ServiceH14DeadlineError);
});
