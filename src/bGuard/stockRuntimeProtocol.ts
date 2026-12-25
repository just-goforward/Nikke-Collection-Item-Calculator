import { add, cmp, ONE, q, toNumber, type WireQ, ZERO } from "../../shared/certifiedRational.ts";
import {
  type CollectionState,
  KIT_EXP,
  KIT_ORDER,
  MAX_STOCK_PIECES,
  REQUIRED_EXP,
  type SolverInput,
} from "../../shared/game.ts";
import {
  capUnits,
  decode,
  EDGES,
  encode,
  KIT_INDICES,
  minPositiveUses,
  type StateId,
  TERMINAL,
} from "../certified/game.ts";
import { guidedState } from "../certified/guidanceDomain.ts";
import type { Triple } from "../certified/types.ts";
import { ServiceH14DeadlineError, serviceH14DeadlineMs } from "../serviceH14/deadline.ts";
import { parseBGuardWire } from "./h14Probability.ts";
import { B_GUARD_NATIVE_PIN } from "./profile.ts";
import { inventoryCertain } from "./stockCertainty.ts";
import { STOCK_RULE_ID } from "./stockRules.ts";
import type { BGuardCurrent } from "./types.ts";

export const STOCK_BATCH_LIMIT = 15;
export type StockRequest = CollectionState & {
  type: "stock-v1";
  id: string;
  deadlineAt: number;
  rule: string;
  wasm: string;
  stock: Triple;
  basis: Triple;
};
export type StockResponse =
  | { type: "stock-result"; request: StockRequest; current: BGuardCurrent }
  | { type: "stock-error"; code: "deadline" | "memory" | "failed" };

function requireStock(condition: unknown): asserts condition {
  if (!condition) throw new Error("b_guard_stock_invalid");
}

function fields(value: unknown, required: readonly string[], optional: readonly string[] = []) {
  requireStock(
    value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype,
  );
  const names = Reflect.ownKeys(value);
  requireStock(
    names.length <= required.length + optional.length && required.every((k) => Object.hasOwn(value, k)),
  );
  for (const k of names) {
    const property = Object.getOwnPropertyDescriptor(value, k);
    requireStock(
      typeof k === "string" &&
        (required.includes(k) || optional.includes(k)) &&
        property?.enumerable &&
        "value" in property,
    );
  }
}

function triple(value: unknown) {
  requireStock(Array.isArray(value) && value.length === 3 && Reflect.ownKeys(value).length === 4);
  for (const k of KIT_INDICES) {
    const property = Object.getOwnPropertyDescriptor(value, k);
    requireStock(property?.enumerable && "value" in property);
  }
}

function integer(value: number, max: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

export function assertStockRequest(request: StockRequest) {
  fields(request, ["type", "id", "deadlineAt", "rule", "wasm", "grade", "level", "exp", "stock", "basis"]);
  const { type, id, deadlineAt, rule, wasm, grade, level, exp, stock, basis } = request;
  requireStock(
    type === "stock-v1" &&
      typeof id === "string" &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) &&
      Number.isSafeInteger(deadlineAt) &&
      rule === STOCK_RULE_ID &&
      wasm === B_GUARD_NATIVE_PIN.sha256,
  );
  requireStock(
    (grade === "R" || grade === "SR") &&
      integer(level, 15) &&
      integer(exp, level === 15 ? 0 : REQUIRED_EXP[grade] - 100) &&
      exp % 100 === 0,
  );
  triple(stock);
  triple(basis);
  for (const k of KIT_INDICES) {
    requireStock(
      integer(basis[k], MAX_STOCK_PIECES) && integer(stock[k], basis[k]) && (basis[k] - stock[k]) % 10 === 0,
    );
  }
}

// The UI owns the physical parent check. Never forward optional solver settings or user-supplied prices.
export function stockRequest(
  input: SolverInput,
  basis: Triple,
  wallStarted: number,
  remainingMs: number,
): StockRequest {
  fields(input, ["start", "stock"], ["strategy", "monteCarloRuns", "monteCarloSeed"]);
  fields(input.start, ["grade", "level", "exp"]);
  fields(input.stock, KIT_ORDER);
  triple(basis);
  const { grade, level, exp } = input.start;
  const { blue, purple, yellow } = input.stock;
  const deadlineAt = wallStarted + Math.floor(Math.min(remainingMs, serviceH14DeadlineMs({ grade, level })));
  const request: StockRequest = {
    type: "stock-v1",
    id: crypto.randomUUID(),
    deadlineAt,
    rule: STOCK_RULE_ID,
    wasm: B_GUARD_NATIVE_PIN.sha256,
    grade,
    level,
    exp,
    stock: [blue, purple, yellow],
    basis: [basis[0], basis[1], basis[2]],
  };
  assertStockRequest(request);
  return request;
}

export function assertStockCurrent(current: BGuardCurrent, request: StockRequest, check: () => void) {
  fields(current, [
    "status",
    "kit",
    "optimalActionMask",
    "uses",
    "pieces",
    "value",
    "certification",
    "h7Applied",
  ]);
  const { status, kit, optimalActionMask: mask, uses, pieces, value } = current;
  const { grade, level, exp, stock } = request;
  const sid = encode(grade, level, exp) as StateId;
  const terminal = sid === TERMINAL;
  const available = KIT_INDICES.reduce<number>((n, k) => n + Math.floor(stock[k] / 10), 0);
  const possible = available >= minPositiveUses(sid);
  requireStock(
    current.certification === "b_guard_exact_rational_v1" &&
      current.h7Applied === false &&
      status === (terminal ? "complete" : possible ? "use_certified" : "preserve") &&
      integer(mask, 7) &&
      integer(uses, STOCK_BATCH_LIMIT) &&
      pieces === uses * 10,
  );

  fields(value, [
    "successP",
    "expectedTotalConsumptionC",
    "depletionRiskD",
    "expectedConsumed",
    "depletionByColor",
    "display",
  ]);
  fields(value.display, ["successP", "expectedTotalConsumptionC", "depletionRiskD"]);
  triple(value.expectedConsumed);
  triple(value.depletionByColor);
  const caps = capUnits(sid, stock);
  // Every chance in this model is per mille. Replay counts path masses on the same ladder.
  const unit = 1000n ** BigInt(guidedState(sid, caps).exponent);
  const exact = (wire: WireQ) => {
    const fraction = parseBGuardWire(wire, check);
    requireStock(unit % fraction.d === 0n);
    return fraction;
  };
  const p = exact(value.successP);
  requireStock((p.n === p.d) === inventoryCertain(sid, caps, check));
  const total = exact(value.expectedTotalConsumptionC);
  const risk = exact(value.depletionRiskD);
  requireStock(
    cmp(p, ONE) <= 0 &&
      cmp(risk, ONE) <= 0 &&
      p.n > 0n === possible &&
      Object.is(value.display.successP, toNumber(p)) &&
      Object.is(value.display.expectedTotalConsumptionC, toNumber(total)) &&
      Object.is(value.display.depletionRiskD, toNumber(risk)),
  );

  let consumed = ZERO,
    sumRisk = ZERO;
  for (const k of KIT_INDICES) {
    const amount = exact(value.expectedConsumed[k]);
    const depletion = exact(value.depletionByColor[k]);
    requireStock(
      cmp(amount, q(10 * caps[k])) <= 0 &&
        cmp(depletion, risk) <= 0 &&
        (caps[k] > 0 || (depletion.n === 0n && !(mask & (1 << k)))) &&
        (kit !== KIT_ORDER[k] || cmp(amount, q(10)) >= 0),
    );
    consumed = add(consumed, amount);
    sumRisk = add(sumRisk, depletion);
  }
  requireStock(cmp(consumed, total) === 0 && cmp(sumRisk, risk) >= 0);
  if (status === "use_certified") {
    requireStock(kit !== null);
    const k = KIT_ORDER.indexOf(kit);
    requireStock(k >= 0 && (mask & (1 << k)) !== 0 && uses > 0 && pieces <= stock[k]!);
    // R15 is freely promoted to SR5. A batch stops on a guaranteed great success or a level change.
    const start = decode(sid);
    const required = start.grade === 0 ? REQUIRED_EXP.R : REQUIRED_EXP.SR;
    requireStock(
      uses <= Math.ceil((required - start.exp) / KIT_EXP[kit]) && (uses === 1 || EDGES[sid][k]![0] < 1000),
    );
  } else {
    requireStock(
      kit === null &&
        mask === 0 &&
        uses === 0 &&
        total.n === 0n &&
        risk.n === 0n &&
        cmp(p, terminal ? ONE : ZERO) === 0,
    );
  }
  check();
}

export function readStockResponse(
  response: StockResponse,
  expected: StockRequest,
  check: () => void,
): BGuardCurrent {
  check();
  if (response?.type === "stock-error") {
    fields(response, ["type", "code"]);
    if (response.code === "deadline") throw new ServiceH14DeadlineError("certified_total_deadline");
    throw new Error(response.code === "memory" ? "b_guard_stock_memory" : "b_guard_stock_failed");
  }
  fields(response, ["type", "request", "current"]);
  requireStock(response.type === "stock-result");
  const { request, current } = response;
  assertStockRequest(request);
  requireStock(
    request.id === expected.id &&
      request.deadlineAt === expected.deadlineAt &&
      request.grade === expected.grade &&
      request.level === expected.level &&
      request.exp === expected.exp &&
      KIT_INDICES.every(
        (k) => request.stock[k] === expected.stock[k] && request.basis[k] === expected.basis[k],
      ),
  );
  assertStockCurrent(current, expected, check);
  return current;
}
