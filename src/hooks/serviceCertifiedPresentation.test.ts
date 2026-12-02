import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceH14Output } from "../serviceH14/types";
import type { SolverInput } from "../types";
import type { ServiceCertifiedResult } from "./serviceCertifiedTypes";

const input = {
  start: { grade: "R", level: 3, exp: 0 },
  stock: { blue: 59, purple: 39, yellow: 19 },
  strategy: "supply",
} as SolverInput;
const interval = (value: number) => ({ lower: value, upper: value });

function output(records: number, completedThrough?: number) {
  return {
    status: "incomplete",
    reason: null,
    current: {
      status: "use_certified", kit: "blue", uses: 2, pieces: 20, optimalActionMask: 1,
      value: { display: { successP: 0.5, expectedTotalConsumptionC: 20 } },
    },
    records: Array.from({ length: records }, (_, day) => ({ day, value: { p: interval(0.5), c: interval(20) } })),
    ...(completedThrough === undefined ? {} : { sourceCertificate: { completedThrough } }),
    forecastIdentity: { forecastId: "forecast", snapshotRevision: "revision" },
  } as unknown as ServiceH14Output;
}

async function views(value: ServiceCertifiedResult) {
  const { serviceCertifiedViews } = await import("./serviceCertifiedPresentation");
  return serviceCertifiedViews(input, value);
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
});
afterEach(() => vi.unstubAllEnvs());

describe("serviceCertifiedViews", () => {
  it("shows the audited D0 checkpoint read-only, separate from the running waiting comparison", async () => {
    const { result, detail } = await views({ output: output(0), final: false, action: null });
    expect(result).toEqual({ type: "loading", previousAction: { kit: "blue", count: 2 } });
    expect(detail.type !== "loading" && detail.waitingLabel).toEqual({ key: "detail.wait.running" });
  });

  it("reports interrupted progress only through the acknowledged day", async () => {
    const { detail } = await views({ output: output(4, 1), final: true, action: null, interruption: "resource" });
    expect(detail.previewEvidence?.prefixMetrics?.map(row => row.day)).toEqual([0, 1]);
    expect(detail.previewEvidence?.lastDay).toBe(1);
    expect(detail.type === "metrics" && detail.solverLabel).toBe("Rust/WASM · D0–D1");
  });

  it("shows no progress for interrupted records without an acknowledgement", async () => {
    const { detail } = await views({ output: output(3), final: false, action: null, interruption: "deadline" });
    expect(detail.previewEvidence?.prefixMetrics).toEqual([]);
    expect(detail.previewEvidence?.lastDay).toBeNull();
  });
});
