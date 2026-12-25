import { expect, test, vi } from "vitest";
import type { SolverInput } from "../../shared/game.ts";
import { createInFlightRead, createReadHold } from "../lib/forecastBackoff.ts";
import { stockProbability } from "../view-models/stockProbability.ts";
import { inventoryAction, nextBasis, pieces } from "./stockPhysical.ts";
import { stockRuleActive } from "./stockRules.ts";
import type { BGuardCurrent } from "./types.ts";

test("a dated valuation authorizes a choice only during the reviewed interval", () => {
  const rule = { effectiveFrom: "2026-12-01T00:00:00Z", effectiveUntil: "2027-01-01T00:00:00Z" };
  expect(stockRuleActive(Date.parse(rule.effectiveFrom) - 1, rule)).toBe(false);
  expect(stockRuleActive(Date.parse(rule.effectiveFrom), rule)).toBe(true);
  expect(stockRuleActive(Date.parse(rule.effectiveUntil), rule)).toBe(false);
  expect(stockRuleActive(Number.NaN, rule)).toBe(false);
});

test("only exact certainty or impossibility may use a boundary label", () => {
  const show = (numerator: number) =>
    stockProbability({ numerator: String(numerator), denominator: "1000000" });
  expect([0, 1, 100, 10000, 332346, 999900, 999999, 1000000].map(show)).toEqual([
    "0%",
    "<0.01%",
    "0.01%",
    "1%",
    "33.23%",
    "99.99%",
    ">99.99%",
    "100%",
  ]);
  expect(() => show(1000001)).toThrow();
  expect(() => show(-1)).toThrow();
});

test("a physical batch accepts exact pieces, state and grade only", () => {
  const input: SolverInput = {
    start: { grade: "SR", level: 13, exp: 100 },
    stock: { blue: 40, purple: 20, yellow: 30 },
    strategy: "supply",
  };
  const action = inventoryAction(input, {
    status: "use_certified",
    kit: "yellow",
    uses: 2,
    value: { successP: { numerator: "1" } },
  } as BGuardCurrent);
  const basis = pieces(input),
    batch = { input, basis, action };
  const next = { ...input, stock: { ...input.stock, yellow: 10 }, start: { ...input.start, exp: 2100 } };
  expect(nextBasis(batch, input, "repeat")).toBe(basis);
  expect(nextBasis(batch, next, "outcome")).toBe(basis);
  expect(() => nextBasis(batch, next, "repeat")).toThrow();
  expect(() => nextBasis(batch, { ...next, stock: { ...next.stock, yellow: 20 } }, "outcome")).toThrow();
  expect(() => nextBasis(batch, { ...next, stock: { ...next.stock, blue: 50 } }, "outcome")).toThrow();
  expect(() => nextBasis(batch, { ...next, start: { ...next.start, exp: 2000 } }, "outcome")).toThrow();
  expect(() => nextBasis(batch, { ...next, start: { ...next.start, grade: "R" } }, "outcome")).toThrow();
});

test("R15 promotion inherits the original basis, without spending a kit", () => {
  const input: SolverInput = {
    start: { grade: "R", level: 15, exp: 0 },
    stock: { blue: 40, purple: 10, yellow: 0 },
    strategy: "supply",
  };
  const batch = { input, basis: [50, 10, 0] as const, action: null };
  const next: SolverInput = { ...input, start: { grade: "SR", level: 5, exp: 0 } };
  expect(nextBasis(batch, next, "conversion")).toEqual([50, 10, 0]);
  expect(() => nextBasis(batch, next, "outcome")).toThrow();
  expect(() => nextBasis(batch, { ...next, start: { ...next.start, level: 6 } }, "conversion")).toThrow();
  expect(() => nextBasis(batch, { ...next, stock: { ...next.stock, blue: 30 } }, "conversion")).toThrow();
});

test("503 pauses both readers until a deliberate retry, even with no Retry-After", () => {
  let now = 0;
  const h = createReadHold(() => now);
  h.observe(new Response(null, { status: 200 }));
  expect(h.blocked()).toBe(false);
  h.observe(new Response(null, { status: 503 }));
  expect(h.blocked()).toBe(true);
  expect(h.remaining()).toBe(0);
  h.resume();
  expect(h.blocked()).toBe(false);
  h.observe(new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
  now = 1000;
  h.observe(new Response(null, { status: 503, headers: { "Retry-After": "20" } }));
  h.resume();
  expect(h.remaining()).toBe(119000);
  expect(h.blocked()).toBe(true);
  now = 120000;
  expect(h.remaining()).toBe(0);
  expect(h.blocked()).toBe(true);
  h.resume();
  expect(h.blocked()).toBe(false);
  h.observe(
    new Response(null, {
      status: 503,
      headers: {
        date: "Thu, 24 Dec 2026 23:59:00 GMT",
        "retry-after": "Fri, 25 Dec 2026 00:00:30 GMT",
      },
    }),
  );
  expect(h.remaining()).toBe(90000);
});

test("only overlapping reads of the same source share transport and the original timestamps", async () => {
  let resolve!: (r: number) => void;
  const bytes = new Promise<number>((done) => {
    resolve = done;
  });
  const read = vi.fn((_signal: AbortSignal) => bytes);
  const fetchPrimary = createInFlightRead(read);
  const a = new AbortController(),
    b = new AbortController();
  const first = fetchPrimary("A", a.signal),
    second = fetchPrimary("A", b.signal);
  const advanced = fetchPrimary("B", b.signal);
  expect(read).toHaveBeenCalledTimes(2);
  a.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(read.mock.calls[0]![0].aborted).toBe(false);
  resolve(15);
  expect(await second).toBe(15);
  expect(await advanced).toBe(15);
  await fetchPrimary("A", b.signal);
  expect(read).toHaveBeenCalledTimes(3);
});

test("the last cancellation terminates a shared request and the next read can start fresh", async () => {
  const read = vi.fn(
    (signal: AbortSignal) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
  const fetchPrimary = createInFlightRead(read);
  const controller = new AbortController();
  const call = fetchPrimary("A", controller.signal);
  controller.abort();
  await expect(call).rejects.toMatchObject({ name: "AbortError" });
  expect(read.mock.calls[0]![0].aborted).toBe(true);
  const other = new AbortController();
  const fresh = fetchPrimary("A", other.signal);
  expect(read).toHaveBeenCalledTimes(2);
  other.abort();
  await expect(fresh).rejects.toMatchObject({ name: "AbortError" });
});
