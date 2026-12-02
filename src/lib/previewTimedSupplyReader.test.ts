import { afterEach, describe, expect, it, vi } from "vitest";

const leased = {
  publication: { pointer: { statement: "pointer", signature: "signature" }, artifact: {} },
  snapshot: { asOf: "lease" },
};
const runtime = vi.hoisted(() => ({ peek: vi.fn(), prepare: vi.fn() }));

vi.mock("./runtimeForecast", () => ({
  runtimeForecast: { peek: runtime.peek, peekOff: () => null, lastFailure: () => null, subscribe: () => () => {} },
  previewLegacyForecast: { peek: () => null, peekOff: () => null, lastFailure: () => null, subscribe: () => () => {} },
  peekPreviewLegacyD0: () => null,
}));
vi.mock("../hooks/serviceCertifiedForecast", () => ({ prepareServiceForecast: runtime.prepare }));
vi.mock("../hooks/previewExpectedSupply", () => ({
  previewTimedSupply: () => ({ asOf: "now", conditional: false, arrivals: [] }),
  nextSupplyTimelineChange: () => Date.now() + 60_000,
}));
vi.mock("./previewJoint", () => ({ readPreviewJoint: vi.fn() }));

async function reader() {
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  return (await import("./previewTimedSupplyReader")).readPreviewTimedSupply;
}

afterEach(() => {
  vi.unstubAllEnvs();
  runtime.peek.mockReset();
  runtime.prepare.mockReset();
});

describe("readPreviewTimedSupply", () => {
  it("reuses a lease-valid entry instead of repeating the acquisition reads", async () => {
    runtime.peek.mockReturnValue(leased);
    const read = await reader();
    const result = await read(new AbortController().signal);
    expect(result.calendar.arrivals).toEqual([]);
    expect(runtime.prepare).not.toHaveBeenCalled();
  });

  it("acquires when no lease-valid entry is held", async () => {
    runtime.peek.mockImplementation(() => runtime.prepare.mock.calls.length ? leased : null);
    runtime.prepare.mockResolvedValue(leased);
    const read = await reader();
    await read(new AbortController().signal);
    expect(runtime.prepare).toHaveBeenCalledTimes(1);
  });
});
