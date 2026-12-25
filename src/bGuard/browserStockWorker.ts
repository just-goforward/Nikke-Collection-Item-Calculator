import { CertifiedLimit, reserveTargetPayload, WorkBudget } from "../certified/budget.ts";
import {
  CERTIFIED_RESPONSE_PAYLOAD_CEILING,
  CERTIFIED_WORKER_MANAGED_CEILING,
  payloadBytes,
} from "../certifiedRuntime/protocol.ts";
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from "../serviceH14/deadline.ts";
import { parseBGuardWire } from "./h14Probability.ts";
import { loadBGuardModule } from "./loader.ts";
import { STOCK_RATES } from "./stockRules.ts";
import {
  assertStockCurrent,
  assertStockRequest,
  STOCK_BATCH_LIMIT,
  type StockRequest,
  type StockResponse,
} from "./stockRuntimeProtocol.ts";
import { solveBGuardWasm } from "./wasmBackend.ts";

async function solve(request: StockRequest): Promise<StockResponse> {
  const started = performance.now();
  assertStockRequest(request);
  const duration = serviceH14DeadlineMs(request);
  const remaining = request.deadlineAt - Date.now();
  if (remaining <= 0 || remaining > duration) throw new ServiceH14DeadlineError("b_guard_stock_deadline");
  const budget = new WorkBudget(
    {
      requestDurationMs: duration,
      finalDeadlineAt: started + remaining,
      maxManagedPayloadBytes: CERTIFIED_WORKER_MANAGED_CEILING,
    },
    started,
  );
  const check = () => {
    budget.checkNumerical();
    if (Date.now() >= request.deadlineAt) throw new ServiceH14DeadlineError("b_guard_stock_deadline");
  };
  const workspace = payloadBytes(request) + 6 * 1024 * 1024 + 65_536;
  reserveTargetPayload(budget, workspace);
  try {
    for (const rate of STOCK_RATES) parseBGuardWire(rate, check);
    const module = await loadBGuardModule(undefined, budget);
    check();
    const { grade, level, exp, stock, basis } = request;
    const { current } = solveBGuardWasm(
      module,
      {
        model: "B-Guard",
        grade,
        level,
        exp,
        stock,
        basis,
        rates: STOCK_RATES,
        batchLimit: STOCK_BATCH_LIMIT,
      },
      budget,
    );
    assertStockCurrent(current, request, check);
    const response: StockResponse = { type: "stock-result", request, current };
    if (payloadBytes(response) > CERTIFIED_RESPONSE_PAYLOAD_CEILING)
      throw new CertifiedLimit("response_payload_ceiling");
    check();
    return response;
  } finally {
    budget.release(workspace);
  }
}

function failure(error: unknown): StockResponse {
  if (
    error instanceof ServiceH14DeadlineError ||
    (error instanceof CertifiedLimit && error.reason === "request_budget_exhausted")
  )
    return { type: "stock-error", code: "deadline" };
  if (
    error instanceof CertifiedLimit &&
    [
      "managed_payload_ceiling",
      "response_payload_ceiling",
      "wasm_linear_memory_ceiling",
      "b_guard_wasm_allocation_trap",
    ].includes(error.reason)
  )
    return { type: "stock-error", code: "memory" };
  return { type: "stock-error", code: "failed" };
}

self.addEventListener(
  "message",
  async (event: MessageEvent<StockRequest>) => {
    const response = await solve(event.data).catch(failure);
    self.postMessage(response);
    self.close();
  },
  { once: true },
);
