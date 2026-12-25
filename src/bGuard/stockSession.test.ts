import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SolverInput } from "../../shared/game.ts";
import type { SolverResult } from "../hooks/calculatorShared.ts";
import { executeSolveAndRender } from "../hooks/calculatorSolveFlow";
import { inventoryAction } from "./stockPhysical.ts";
import { STOCK_RATES, STOCK_SOURCE } from "./stockRules.ts";
import { createStockSession } from "./stockSession.ts";
import { B_GUARD_PROFILE_ID, type BGuardCurrent } from "./types.ts";

// Exercise only the lifecycle here. The browser-worker tests run the pinned
// WASM and the staging build tests exercise the signed path independently.
const stub = vi.hoisted(() => ({
  production: false,
  physical: vi.fn(),
  compare: vi.fn(),
  rates: vi.fn(),
  lease: vi.fn(),
  listeners: new Set<() => void>(),
  cancel: vi.fn(),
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
    solveBestAvailable: (input: SolverInput) => stub.compare(options.beforeComparison, input),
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
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function begin() {
  const abort = new AbortController();
  const result = await session.solve(
    input,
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
test("a live selection remains physical after lease withdrawal, including a different kit", async () => {
  const page = await begin();
  await vi.waitFor(() => expect(page.current().certified).toBeDefined());
  expect(stub.listeners.size).toBe(2);
  page.current().inventory!.lock();
  const selected = page.current();
  expect(selected.certified).toBeUndefined();
  expect(selected.inventory?.action?.kit).toBe("blue");
  expect(page.notice()?.status).toBe("locked");
  expect(stub.listeners.size).toBe(0);
  page.revoke();
  expect(page.current()).toBe(selected);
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
test("a pending response cannot overwrite a committed stock choice", async () => {
  let finish!: () => void;
  const barrier = new Promise<void>((done) => {
    finish = done;
  });
  stub.compare.mockImplementationOnce(async (before: Admission) => {
    const verdict = await admitted(before);
    await barrier;
    return verdict;
  });
  const page = await begin();
  await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledOnce());
  page.current().inventory!.lock();
  const locked = page.current();
  finish();
  await new Promise((done) => setTimeout(done, 0));
  expect(page.current()).toBe(locked);
  expect(locked.inventory?.action?.kit).toBe("yellow");
  expect(page.notice()?.retry).toBeUndefined();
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
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const result = await admitted(ad);
      await stop.promise;
      return result;
    });
    const page = await begin();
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
      solveBestAvailable: async (source) =>
        session.solve(
          source,
          undefined,
          { start: performance.now(), wall: Date.now() },
          new AbortController().signal,
        ),
    };
    return {
      run: () => executeSolveAndRender(ctx, input, { userCalculate: true }),
      get: () => latestResultRef.current,
      stats: queueStatsEvent,
      revision: inputRevisionRef,
    };
  }
  test("B calculation only counted once when an authentic final replaces current stock and expires", async () => {
    const p = pipeline();
    const stop = hold();
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    await p.run();
    expect(p.get()?.inventory?.action?.kit).toBe("yellow");
    expect(p.stats).not.toHaveBeenCalled();
    stop.resolve();
    await vi.waitFor(() => expect(p.get()?.inventory?.action?.kit).toBe("blue"));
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
    await p.run();
    const old = p.get();
    p.revision.current++;
    stop.resolve();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 5));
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
    stub.compare.mockImplementationOnce(async (ad: Admission) => {
      const x = await admitted(ad);
      await stop.promise;
      return x;
    });
    await p.run();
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
    await vi.waitFor(() => expect(page.get()?.inventory?.views.detail.stockNotice?.status).toBe("unavailable"));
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
    await p.run();
    await vi.waitFor(() => expect(stub.rates).toHaveBeenCalledTimes(1));
    Object.assign(document, { hidden: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(stub.cancel).toHaveBeenCalledTimes(1);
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
});
