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

  it("keeps a detail view without wait evidence identical so setDetailView(withoutRecommendedWait) bails out", async () => {
    const { withoutRecommendedWait } = await import("./serviceCertifiedPresentation");
    const empty = { type: "empty", message: { key: "result.complete" } } as const;
    expect(withoutRecommendedWait(empty)).toBe(empty);
    const labelled = { ...empty, waitingLabel: { key: "detail.wait.running" } } as const;
    expect(withoutRecommendedWait(labelled)).toEqual(empty);
  });

  it("shows no progress for interrupted records without an acknowledgement", async () => {
    const { detail } = await views({ output: output(3), final: false, action: null, interruption: "deadline" });
    expect(detail.previewEvidence?.prefixMetrics).toEqual([]);
    expect(detail.previewEvidence?.lastDay).toBeNull();
  });

  it("admits 15 on preview and production root, but only 10 on ordinary and isolated roots", async () => {
    const { serviceCertifiedInput } = await import("./serviceCertifiedInput");
    const snapshot = { events: [] } as never;
    const previewReq = serviceCertifiedInput(input, snapshot, "2026-12-02T00:00:00.000Z");
    expect(previewReq.batchLimit).toBe(15);

    vi.resetModules();
    vi.stubEnv("BASE_URL", "/");
    const rootMod = await import("./serviceCertifiedInput");
    const rootReq = rootMod.serviceCertifiedInput(input, snapshot, "2026-12-02T00:00:00.000Z");
    expect(rootReq.batchLimit).toBe(10);

    vi.resetModules();
    vi.doMock("../lib/rootCandidate", () => import("../lib/productionRootOrigin"));
    try {
      const production = await import("./serviceCertifiedInput");
      expect(production.serviceCertifiedInput(input, snapshot, "2026-12-02T00:00:00.000Z").batchLimit).toBe(15);
    } finally {
      vi.doUnmock("../lib/rootCandidate");
    }

    vi.resetModules();
    vi.stubEnv("BASE_URL", "/preview/");
    vi.stubGlobal("__ISOLATED_ROOT_CANDIDATE__", true);
    try {
      const isolatedMod = await import("./serviceCertifiedInput");
      const isolatedReq = isolatedMod.serviceCertifiedInput(input, snapshot, "2026-12-02T00:00:00.000Z");
      expect(isolatedReq.batchLimit).toBe(10);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts a certified 15-use SR blue batch when batchLimit is 15 and rejects it under batchLimit 10", async () => {
    const { projectServiceCertifiedResult } = await import("./serviceCertifiedPresentation");
    const sr5Input = {
      start: { grade: "SR", level: 5, exp: 0 },
      stock: { blue: 150, purple: 40, yellow: 15 },
      strategy: "supply",
    } as SolverInput;
    const out15 = {
      status: "complete",
      reason: null,
      profile: { policy: "adaptive-next-batch-balanced-v1" },
      accuracy: { practical: true },
      decision: { status: "no_wait_basis", day: null },
      current: {
        status: "use_certified", kit: "blue", uses: 15, pieces: 150, optimalActionMask: 1,
        value: { display: { successP: 0.1978, expectedTotalConsumptionC: 189.4 } },
      },
      records: Array.from({ length: 15 }, (_, day) => ({ day, value: { p: interval(0.1978), c: interval(189.4) } })),
      forecastIdentity: { forecastId: "forecast", snapshotRevision: "revision" },
    } as unknown as ServiceH14Output;

    const accepted = projectServiceCertifiedResult(sr5Input, out15, true, false, 15);
    expect(accepted.result.certified.action?.kit).toBe("blue");
    expect(accepted.result.certified.action?.run.count).toBe(15);

    expect(() => projectServiceCertifiedResult(sr5Input, out15, true, false, 10))
      .toThrow("service_certified_action_contract");
  });
});
