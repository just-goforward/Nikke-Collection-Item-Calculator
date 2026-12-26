import { readFile } from "node:fs/promises";
import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";
import type { SolverInput } from "../../shared/game.ts";
import { WorkBudget } from "../certified/budget";
import type { Triple } from "../certified/types.ts";
import type { SolverResult } from "../hooks/calculatorShared.ts";
import { executeSolveAndRender } from "../hooks/calculatorSolveFlow";
import { ServiceCertifiedCancelled } from "../hooks/serviceCertifiedTypes.ts";
import { createReadHold, forecastHold } from "../lib/forecastBackoff";
import { B_GUARD_NATIVE_PIN } from "./profile.ts";
import { inventoryAction } from "./stockPhysical.ts";
import { STOCK_RATES, STOCK_SOURCE } from "./stockRules.ts";
import { createStockSession } from "./stockSession.ts";
import { B_GUARD_PROFILE_ID, type BGuardCurrent } from "./types.ts";
import { solveBGuardWasm } from "./wasmBackend";

// Isolate the request lifecycle. The basis tests below also run the pinned
// WASM to compare the two actual batches for the same remaining stock.
const stub = vi.hoisted(() => ({
  production: false,
  physical: vi.fn(),
  compare: vi.fn(),
  rates: vi.fn(),
  lease: vi.fn(),
  listeners: new Set<() => void>(),
  cancel: vi.fn(),
  cancelAttempt: vi.fn(),
}));
vi.mock("./stockRuntime.ts", () => ({ solveStock: stub.physical }));
vi.mock("../../shared/certifiedSupply.ts", async (importActual) => ({
  ...(await importActual<typeof import("../../shared/certifiedSupply.ts")>()),
  certifiedRecurringRate: stub.rates,
}));
vi.mock("../lib/runtimeForecast", () => {
  const source = () => ({
    currentLease: stub.lease,
    observeLease: (onChange: () => void) => {
      const callback = () => onChange();
      stub.listeners.add(callback);
      return () => stub.listeners.delete(callback);
    },
  });
  const timed = source();
  return {
    get runtimeForecast() {
      if (!stub.production) return timed;
      return new Proxy(
        {},
        {
          get: () => {
            throw new Error("unexpected preview feed");
          },
        },
      );
    },
    previewLegacyForecast: source(),
  };
});
vi.mock("../lib/rootCandidate", () => ({
  get rootCandidate() {
    return stub.production;
  },
  adaptiveShell: true,
  assertRootCandidateOrigin() {},
}));
vi.mock("../lib/serviceCertified", () => ({ SERVICE_CERTIFIED_SOLVER: true }));
vi.mock("../lib/statsRuntime", async (importActual) => ({
  ...(await importActual<typeof import("../lib/statsRuntime")>()),
  get productionBStats() {
    return stub.production;
  },
  aggregateBStats: true,
}));
type Admission = (...args: unknown[]) => Promise<void>;
vi.mock("./uiAdapter", () => ({
  createBGuardUiAdapter: (_: unknown, options: { beforeComparison: Admission }) => ({
    solveBestAvailable: (input: SolverInput, _callback: unknown, _start: number, parent?: string) =>
      stub.compare(options.beforeComparison, input, parent),
    cancelAttempt: stub.cancelAttempt,
    invalidateSolve: stub.cancel,
    dispose: async () => {},
  }),
}));

const input: SolverInput = {
  start: { grade: "SR", level: 13, exp: 100 },
  stock: { blue: 40, purple: 20, yellow: 30 },
  strategy: "supply",
};
const physical = {
  status: "use_certified",
  kit: "yellow",
  uses: 2,
  value: { successP: { numerator: "1", denominator: "2" } },
} as BGuardCurrent;
const projected = { ...physical, kit: "blue", uses: 1 } as BGuardCurrent;
const admitted = async (before: Admission, withRef = stub.production, withOff = !stub.production) => {
  const [timing, legacy] = [{ pointer: {} }, { pointer: {} }];
  await before(
    {
      forecastPublication: legacy,
      previewJoint: { timedOff: withOff ? timing : null },
      snapshot: {
        version: STOCK_SOURCE.version,
        rules: [STOCK_SOURCE],
        coverage: { currentDay: "2026-12-25" },
      },
    },
    { ...stub.lease(), ...(withRef ? { supplyReference: {} } : {}) },
    new AbortController().signal,
  );
  return {
    kind: "service-certified",
    result: {
      input,
      certified: {
        final: true,
        previewConditional: true,
        previewSourceStatus: "uncertain",
        action: inventoryAction(input, projected),
        output: {
          profile: { id: B_GUARD_PROFILE_ID },
          status: "complete",
          inputSha256: "a".repeat(64),
          elapsedMs: 103,
          current: physical,
          accuracy: { practical: true },
        },
      },
    },
  };
};
let session: ReturnType<typeof createStockSession>;
beforeEach(() => {
  stub.production = false;
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-25T04:00:00Z"));
  stub.lease.mockReturnValue({
    until: performance.now() + 45000,
    wallUntil: Date.now() + 45000,
  });
  stub.physical.mockResolvedValue(physical);
  stub.rates.mockReturnValue(
    STOCK_RATES.map(({ numerator, denominator }) => ({
      n: BigInt(numerator),
      d: BigInt(denominator),
    })),
  );
  stub.compare.mockImplementation((check: Admission) => admitted(check));
  session = createStockSession();
});
afterEach(async () => {
  await session.dispose();
  expect(stub.listeners.size).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function begin(request = input) {
  const abort = new AbortController();
  const result = await session.solve(
    request,
    undefined,
    { start: performance.now(), wall: Date.now() },
    abort.signal,
  );
  let latest: SolverResult = result.result;
  result.observe((next) => {
    latest = next;
    return true;
  });
  return {
    current: () => latest,
    notice: () => latest.inventory?.views.detail.stockNotice,
    revoke() {
      stub.lease.mockReturnValue(null);
      for (const observer of stub.listeners) observer();
    },
    abort,
  };
}
test("O/X keeps the live result until real expiry, then retains the exact chosen batch", async () => {
  const page = await begin();
  const selected = page.current();
  expect(selected.certified).toBeDefined();
  expect(selected.inventory!.lock()).toBe(true);
  expect(selected.inventory!.lock()).toBe(true);
  expect(page.current()).toBe(selected);
  expect(stub.listeners.size).toBe(2);
  page.revoke();
  expect(page.current().certified).toBeUndefined();
  expect(page.current().inventory?.action).toBe(selected.inventory?.action);
  expect(page.current().inventory?.action?.kit).toBe("blue");
  expect(page.notice()?.status).toBe("expired");
  expect(stub.listeners.size).toBe(0);
});
test.each(["before", "after"])("dismissing O/X %s expiry permits a fresh comparison without changing stock", async (when) => {
  const page = await begin();
  const live = page.current();
  expect(live.inventory!.lock()).toBe(true);
  if (when === "before") {
    live.inventory!.release();
    expect(page.current()).toBe(live);
  }
  page.revoke();
  if (when === "after") {
    expect(page.current().inventory?.action).toBe(live.inventory?.action);
    expect(page.notice()?.retry).toBeUndefined();
    page.current().inventory!.release();
  }
  expect(page.notice()?.status).toBe("expired");
  expect(page.current().inventory?.action?.kit).toBe("yellow");
  expect(page.notice()?.retry).toBeTypeOf("function");
  expect(stub.compare).toHaveBeenCalledOnce();
  expect(stub.physical).toHaveBeenCalledOnce();
});
test("an unlocked comparison disappears on early revocation without losing the physical calculation", async () => {
  const page = await begin();
  await vi.waitFor(() => expect(page.current().certified).toBeDefined());
  page.revoke();
  expect(page.current().certified).toBeUndefined();
  expect(page.current().inventory?.action?.kit).toBe("yellow");
  expect(page.notice()?.status).toBe("expired");
  expect(stub.physical).toHaveBeenCalledOnce();
});
test("a saved retry cannot replace an inventory choice while O/X is open", async () => {
  stub.compare.mockRejectedValueOnce(new Error("503"));
  const page = await begin();
  const chosen = page.current();
  const retry = page.notice()?.retry;
  assert(chosen.inventory && retry);
  expect(chosen.inventory.lock()).toBe(true);
  retry();
  expect(page.current()).toBe(chosen);
  chosen.inventory.release();
  retry();
  await vi.waitFor(() => expect(page.current().certified).toBeDefined());
  expect(stub.compare).toHaveBeenCalledTimes(2);
  expect(stub.physical).toHaveBeenCalledOnce();
});
test("a pending manual retry cannot overwrite a committed stock choice", async () => {
  let finish!: () => void;
  const barrier = new Promise<void>((done) => {
    finish = done;
  });
  stub.compare.mockRejectedValueOnce(new Error("503")).mockImplementationOnce(async (before: Admission) => {
    const verdict = await admitted(before);
    await barrier;
    return verdict;
  });
  const page = await begin();
  page.notice()!.retry!();
  await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
  page.current().inventory!.lock();
  const locked = page.current();
  finish();
  await new Promise((done) => setTimeout(done, 0));
  expect(page.current()).toBe(locked);
  expect(locked.inventory?.action?.kit).toBe("yellow");
  expect(page.notice()?.status).toBe("unavailable");
});
test("repeated failures use no extra reads until the user explicitly retries", async () => {
  stub.compare.mockRejectedValueOnce(new Error("503"));
  const old = await begin();
  await vi.waitFor(() => expect(old.notice()?.status).toBe("unavailable"));
  const retryOld = old.notice()?.retry;
  const next = await begin();
  retryOld?.();
  expect(stub.compare).toHaveBeenCalledOnce();
  next.notice()?.retry?.();
  await vi.waitFor(() => expect(next.current().certified).toBeDefined());
  expect(stub.compare).toHaveBeenCalledTimes(2);
  expect(stub.physical).toHaveBeenCalledTimes(2);
});
test("a changed valuation keeps the probability and withdraws the action until a reviewed build", async () => {
  stub.rates.mockReturnValue([{ n: 1n, d: 1n }]);
  const page = await begin();
  await vi.waitFor(() => expect(page.notice()?.status).toBe("changed"));
  expect(page.current().inventory?.action).toBeNull();
  expect(page.current().inventory?.views.detail).toMatchObject({
    successProbability: "50%",
  });
  expect(page.current().certified).toBeUndefined();
  const next = await begin();
  expect(next.current().inventory?.action).toBeNull();
  expect(stub.compare).toHaveBeenCalledOnce();
});

describe("verified production comparison", () => {
  beforeEach(() => {
    stub.production = true;
  });

  test.each([
    [false, false],
    [true, true],
  ])("rejects a mismatched source binding (reference=%s, off=%s)", async (ref, off) => {
    stub.compare.mockImplementationOnce((ad: Admission) => admitted(ad, ref, off));
    const page = await begin();
    await vi.waitFor(() => expect(page.notice()?.status).toBe("expired"));
    expect(page.current().certified).toBeUndefined();
    expect(page.current().inventory?.action?.kit).toBe("yellow");
  });
  test("a stale receipt cannot confirm a different action once the comparison arrives", async () => {
    const stop = hold();
    stub.compare.mockRejectedValueOnce(new Error("503")).mockImplementationOnce(async (ad: Admission) => {
      const result = await admitted(ad);
      await stop.promise;
      return result;
    });
    const page = await begin();
    page.notice()!.retry!();
    const old = page.current().inventory!;
    stop.resolve();
    await vi.waitFor(() => expect(page.current().certified).toBeDefined());
    expect(old.lock()).toBe(false);
    expect(page.current().inventory!.action?.kit).toBe("blue");
    expect(stub.compare.mock.calls[0]?.[1]).toBe(input);
  });
  test("expired-but-unscheduled lease cannot commit an old timing action", async () => {
    const page = await begin();
    await vi.waitFor(() => expect(page.current().certified).toBeDefined());
    expect(page.current().inventory!.action?.kit).toBe("blue");
    vi.mocked(Date.now).mockReturnValue(Date.now() + 45_001);
    expect(page.current().inventory!.lock()).toBe(false);
    expect(page.current().inventory!.action?.kit).toBe("yellow");
    expect(page.notice()?.status).toBe("expired");
  });

  function pipeline() {
    const latestResultRef = { current: null as SolverResult | null };
    const queueStatsEvent = vi.fn();
    const inputRevisionRef = { current: 0 };
    const ctx: Parameters<typeof executeSolveAndRender>[0] = {
      latestResultRef,
      inputRevisionRef,
      busyRef: { current: false },
      unmountedRef: { current: false },
      executionRef: { current: 0 },
      calculationLocale: "ko",
      prepareForSolve: vi.fn(),
      queueStatsEvent,
      getCurrentViews: () =>
        ({
          result: { type: "empty" },
          detail: { type: "empty" },
        }) as unknown as ReturnType<Parameters<typeof executeSolveAndRender>[0]["getCurrentViews"]>,
      renderResult: (r) => {
        latestResultRef.current = r;
      },
      setCalculateBusy: vi.fn(),
      setDetailView: vi.fn(),
      setLoading: vi.fn(),
      setResultView: vi.fn(),
      solveBestAvailable: async (source, _callback, _hash, parent) =>
        session.solve(
          source,
          parent,
          { start: performance.now(), wall: Date.now() },
          new AbortController().signal,
        ),
    };
    return {
      run: () => executeSolveAndRender(ctx, input, { userCalculate: true }),
      ctx,
      get: () => latestResultRef.current,
      stats: queueStatsEvent,
      revision: inputRevisionRef,
    };
  }
  test("first paint waits for a verified final even without a wait date, then counts exactly once", async () => {
    const p = pipeline();
    const stop = hold();
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    const running = p.run();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
    expect(p.get()).toBeNull();
    expect(p.stats).not.toHaveBeenCalled();
    stop.resolve();
    await running;
    expect(p.get()?.inventory?.action?.kit).toBe("blue");
    expect(p.stats).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "b_calculation",
        kit: "blue",
        forecastStatus: "uncertain",
        recommendedUses: 1,
      }),
    );
    stub.lease.mockReturnValue(null);
    for (const op of stub.listeners) op();
    expect(p.get()?.inventory?.action?.kit).toBe("yellow");
    expect(p.stats).toHaveBeenCalledTimes(1);
  });
  test("late response after changed input cannot count or replace", async () => {
    const p = pipeline();
    const stop = hold();
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    const running = p.run();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
    const old = p.get();
    p.revision.current++;
    stop.resolve();
    await running;
    expect(p.get()).toBe(old);
    expect(p.stats).not.toHaveBeenCalled();
  });
  test("early response while loading is counted only after still owned", async () => {
    const p = pipeline();
    stub.physical.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(physical), 150)));
    const running = p.run();
    await new Promise((r) => setTimeout(r, 195));
    expect(p.stats).not.toHaveBeenCalled();
    await running;
    expect(p.get()?.certified).toBeDefined();
    expect(p.stats).toHaveBeenCalledTimes(1);
  });
  test("pending native comparison after lock cannot return or count", async () => {
    const p = pipeline();
    const stop = hold();
    stub.compare.mockRejectedValueOnce(new Error("503")).mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    await p.run();
    p.get()!.inventory!.views.detail.stockNotice!.retry!();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
    expect(p.get()?.inventory?.lock()).toBe(true);
    const selected = p.get();
    expect(selected?.inventory?.lock()).toBe(true);
    stop.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(p.get()).toBe(selected);
    expect(p.stats).not.toHaveBeenCalled();
  });
  test("no B calculation when only local inventory is known", async () => {
    const p = pipeline();
    stub.compare.mockRejectedValueOnce(new Error("503"));
    await p.run();
    await vi.waitFor(() => expect(p.get()?.inventory?.views.detail.stockNotice?.status).toBe("unavailable"));
    expect(p.stats).not.toHaveBeenCalled();
  });
  function hold() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  function stallComparison(phase: string) {
    const late = hold();
    stub.compare.mockImplementationOnce(async (before: Admission) => {
      if (phase === "fetch") await late.promise;
      const result = await admitted(before);
      if (phase === "solver") await late.promise;
      return result;
    });
    return late;
  }
  test.each(["fetch", "solver"])("retrying an outcome after a stalled %s uses its parent exactly once", async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const prior = (await begin()).current().inventory;
    assert(prior?.action);
    expect(prior.lock()).toBe(true);
    const next = { ...input, start: prior.action.run.fail, stock: { ...input.stock, blue: input.stock.blue - 10 } };
    const late = stallComparison(phase);
    const running = session.solve(
      next,
      { receipt: prior, transition: "outcome" },
      { start: performance.now(), wall: Date.now() },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(stub.compare).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(phase === "fetch" ? 2600 : 15_100);
    const outcome = await running;
    let latest: SolverResult = outcome.result;
    outcome.observe((result) => {
      latest = result;
      return true;
    });
    const notice = latest.inventory?.views.detail.stockNotice;
    expect(notice?.status).toBe("unavailable");
    assert(notice?.retry);
    expect(stub.cancelAttempt).toHaveBeenCalledTimes(phase === "fetch" ? 1 : 0);
    expect(stub.cancel).toHaveBeenCalledTimes(phase === "fetch" ? 0 : 1);
    notice.retry();
    await vi.waitFor(() => expect(latest.certified).toBeDefined());
    const recovered = latest;
    late.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(latest).toBe(recovered);
    const hash = "a".repeat(64);
    expect(stub.compare.mock.calls.map((call) => call[2])).toEqual([undefined, hash, phase === "fetch" ? hash : undefined]);
    expect(stub.physical).toHaveBeenCalledTimes(2);
  });
  test.each(["fetch", "solver"])("a stalled %s falls back once and a late response cannot replace it", async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const late = stallComparison(phase);
    let shown = false;
    const running = begin().then((page) => {
      shown = true;
      return page;
    });
    await vi.waitFor(() => expect(stub.compare).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(2000);
    expect(shown).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    if (phase === "solver") {
      expect(shown).toBe(false);
      await vi.advanceTimersByTimeAsync(12_500);
    }
    const page = await running;
    const first = page.current();
    expect(first.certified).toBeUndefined();
    expect(page.notice()?.status).toBe("unavailable");
    expect(page.notice()?.retry).toBeTypeOf("function");
    expect(first.inventory?.action?.kit).toBe("yellow");
    expect(stub.cancel).toHaveBeenCalledOnce();
    late.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(page.current()).toBe(first);
    expect(stub.compare).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  test("an interrupted initial read is cancelled without waiting for the watchdog", async () => {
    const stop = hold();
    stub.compare.mockReturnValueOnce(stop.promise);
    const controller = new AbortController();
    const running = session.solve(
      input, undefined, { start: performance.now(), wall: Date.now() }, controller.signal,
    );
    await vi.waitFor(() => expect(stub.compare).toHaveBeenCalledOnce());
    controller.abort();
    await expect(running).rejects.toBeInstanceOf(ServiceCertifiedCancelled);
    stop.resolve();
    const next = await begin();
    expect(next.current().certified).toBeDefined();
  });
  test("a hidden tab never promotes a comparison completed before the UI observer attaches", async () => {
    const p = pipeline();
    stub.physical.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(physical), 145)));
    const running = p.run();
    await new Promise((r) => setTimeout(r, 177));
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await running;
    expect(p.stats).not.toHaveBeenCalled();
    expect(p.get()?.certified).toBeUndefined();
  });
  test("a failed 503 request is not resumed merely by changing tabs", async () => {
    const page = pipeline();
    stub.compare.mockRejectedValueOnce(new Error("503"));
    await page.run();
    await vi.waitFor(() =>
      expect(page.get()?.inventory?.views.detail.stockNotice?.status).toBe("unavailable"),
    );
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 10));
    expect(stub.compare).toHaveBeenCalledTimes(1);
  });

  test("an interrupted in-flight comparison can resume exactly once on return", async () => {
    const p = pipeline();
    const stop = hold();
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    const running = p.run();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledTimes(1));
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(stub.cancel).toHaveBeenCalledTimes(1);
    await running;
    expect(p.stats).not.toHaveBeenCalled();
    Object.assign(document, { hidden: false });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(p.stats).toHaveBeenCalledTimes(1));
    stop.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(stub.compare).toHaveBeenCalledTimes(2);
    expect(stub.physical).toHaveBeenCalledTimes(1);
    expect(p.stats).toHaveBeenCalledTimes(1);
  });

  test.each(["recalculate", "outcome", "cancelConfirmation", "rateLimit"] as const)(
    "basis conflict %s preserves all physical inputs",
    async (mode) => {
      stub.production = true;
      const mod = await WebAssembly.compile(
        await readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)),
      );
      const local = (inp: SolverInput, basis?: Triple) => {
        const stock: Triple = [inp.stock.blue, inp.stock.purple, inp.stock.yellow];
        const { current } = solveBGuardWasm(
          mod,
          {
            model: "B-Guard",
            ...inp.start,
            stock,
            basis: basis ?? stock,
            rates: STOCK_RATES,
            batchLimit: 15,
          },
          new WorkBudget({}, performance.now()),
        );
        return current;
      };
      stub.physical.mockImplementation(async (inp, basis) => local(inp, basis));
      stub.compare.mockRejectedValueOnce(new Error("503"));
      const page = await begin();
      await vi.waitFor(() => expect(page.notice()?.status).toBe("unavailable"));
      expect(page.current().inventory!.lock()).toBe(true);
      const prior = page.current().inventory!;
      const nxt = {
        ...input,
        start: prior.action!.run.fail,
        stock: { ...input.stock, yellow: input.stock.yellow - 10 * prior.action!.run.count },
      };
      stub.compare.mockImplementation(async (before: Admission, inp: SolverInput) => {
        const good = await admitted(before);
        const current = local(inp);
        good.result.input = inp;
        good.result.certified.output.current = current;
        good.result.certified.action = inventoryAction(inp, current);
        return good;
      });
      const live = await session.solve(
        nxt,
        { receipt: prior, transition: "outcome" },
        { start: performance.now(), wall: Date.now() },
        new AbortController().signal,
      );
      let last: SolverResult = live.result;
      live.observe((next) => {
        last = next;
        return true;
      });

      const retry = last.inventory!.views.detail.stockNotice!.retry!;
      retry();
      await vi.waitFor(() => expect(last.inventory!.views.detail.stockNotice?.status).toBe("basis"));
      expect(last.inventory!.action?.kit).toBe("purple");
      expect(last.inventory!.action?.run.count).toBe(1);
      expect(last.inventory!.views.detail.stockNotice?.retry).toBeUndefined();
      retry();
      await vi.dynamicImportSettled();
      expect(last.inventory!.views.detail.stockNotice?.status).toBe("basis");
      expect(stub.compare).toHaveBeenCalledTimes(2);
      if (mode === "outcome" || mode === "cancelConfirmation") {
        expect(last.inventory!.lock()).toBe(true);
        expect(last.inventory!.views.detail.stockNotice?.status).toBe("basis");
        expect(last.inventory!.action?.run.count).toBe(1);
      }
      if (mode === "outcome") {
        const next = { ...nxt, start: last.inventory!.action!.run.fail, stock: { ...nxt.stock, purple: 10 } };
        const owner = last.inventory!;
        const other = await session.solve(
          next,
          { receipt: owner, transition: "outcome" },
          { start: performance.now(), wall: Date.now() },
          new AbortController().signal,
        );
        expect(stub.physical.mock.calls.at(-1)![1]).toEqual([40, 20, 30]);
        expect(other.result.input).toEqual(next);
        return;
      }
      const { ctx } = pipeline();
      ctx.latestResultRef.current = last;

      if (mode === "rateLimit") {
        const limit = createReadHold(() => 100);
        limit.observe(new Response("", { status: 429, headers: { "retry-after": "5" } }));
        vi.spyOn(forecastHold, "remaining").mockImplementation(limit.remaining);
        vi.spyOn(forecastHold, "blocked").mockImplementation(limit.blocked);
      }
      await executeSolveAndRender(ctx, nxt, { userCalculate: true });
      expect(stub.physical.mock.calls.at(-1)![1]).toEqual([40, 20, 10]);
      expect(ctx.latestResultRef.current?.input).toEqual(nxt);
      if (mode === "rateLimit") {
        expect(ctx.latestResultRef.current?.inventory?.views.detail.stockNotice?.status).toBe("delayed");
        expect(stub.compare).toHaveBeenCalledTimes(2);
        return;
      }
      await vi.waitFor(() => expect(ctx.latestResultRef.current?.certified?.action?.run.count).toBe(2));
      expect(stub.compare).toHaveBeenCalledTimes(3);
    },
  );

  test.each(["initial", "manual retry"])("editing during a pending %s lets the new comparison finish", async (mode) => {
    if (mode === "manual retry") stub.compare.mockRejectedValueOnce(new Error("503"));
    const late = hold();
    stub.compare.mockImplementationOnce(async (before: Admission) => {
      const verdict = await admitted(before);
      await late.promise;
      return verdict;
    });
    const running = begin();
    const page = mode === "manual retry" ? await running : undefined;
    if (page) page.notice()!.retry!();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
    if (page) expect(page.notice()?.status).toBe("checking");
    session.invalidateSolve();
    if (!page) await expect(running).rejects.toBeInstanceOf(ServiceCertifiedCancelled);
    const next = await begin({ ...input, stock: { ...input.stock, blue: 41 } });
    await vi.waitFor(() => expect(next.current().certified).toBeDefined());
    const fresh = next.current();
    late.resolve();
    await vi.dynamicImportSettled();
    expect(page?.current().certified).toBeUndefined();
    expect(next.current()).toBe(fresh);
    expect(fresh.input?.stock.blue).toBe(41);
    expect(stub.compare).toHaveBeenCalledTimes(mode === "manual retry" ? 3 : 2);
  });

  test("cancelling before the first read does not pause the next calculation", async () => {
    const first = session.solve(
      input, undefined, { start: performance.now(), wall: Date.now() }, new AbortController().signal,
    );
    session.invalidateSolve();
    await expect(first).rejects.toBeInstanceOf(ServiceCertifiedCancelled);
    expect(stub.compare).not.toHaveBeenCalled();
    const next = await begin();
    await vi.waitFor(() => expect(next.current().certified).toBeDefined());
    expect(stub.compare).toHaveBeenCalledOnce();
  });
});
