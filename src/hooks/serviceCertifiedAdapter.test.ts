import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceH14Output } from "../serviceH14/types";
import type { SolverInput } from "../types";
import type { ServiceCertifiedSolveOutcome } from "./serviceCertifiedTypes";

const adopted = { asOf: "2026-12-01T00:00:00.000Z", conditional: false, arrivals: [] };
vi.mock("./previewExpectedSupply", () => ({ previewTimedSupply: () => adopted }));
vi.mock("../analytics/decisionAcquisition", () => ({
  retainVerifiedAcquisition: () => {}, retainVerifiedConditionalAcquisition: () => {},
}));
vi.mock("../serviceH14/browserClient", () => ({ createServiceH14Client: () => { throw new Error("unused"); } }));

const input = {
  start: { grade: "R", level: 3, exp: 0 },
  stock: { blue: 59, purple: 39, yellow: 19 },
  strategy: "supply",
} as SolverInput;

const prefixOutput = {
  status: "incomplete", reason: "service_h14_resource",
  current: { status: "use_certified", kit: "blue", uses: 2 },
  records: [{ day: 0 }, { day: 1 }],
  decision: { status: "unavailable" },
  sourceCertificate: { completedThrough: 1 },
} as unknown as ServiceH14Output;

afterEach(() => vi.unstubAllEnvs());

describe("createServiceCertifiedAdapter", () => {
  it("attaches the request's adopted supply table to a verified partial receipt", async () => {
    vi.resetModules();
    vi.stubEnv("BASE_URL", "/preview/");
    const { createServiceCertifiedAdapter } = await import("./serviceCertifiedAdapter");
    const adapter = createServiceCertifiedAdapter(undefined, {
      asOf: () => "2026-12-01T00:00:00.000Z",
      prepareForecast: async () => ({
        snapshot: { sourceStatus: "healthy" } as never,
        publication: { pointer: { statement: JSON.stringify({ sequence: 1 }), signature: "s" }, artifact: {} } as never,
      }),
      projectInput: () => ({}) as never,
      projectResult: (request, output, final): ServiceCertifiedSolveOutcome =>
        ({ kind: "service-certified", result: { input: request, certified: { output, final, action: null } } }),
      createClient: () => ({
        request: async () => ({
          receipt: { outputMode: "result", interruption: "resource", interruptionReason: "service_h14_resource" },
          output: prefixOutput,
        }) as never,
        dispose: async () => {},
      }),
    });
    const outcome = await adapter.solveBestAvailable(input);
    expect(outcome.result.certified.final).toBe(true);
    expect(outcome.result.certified.previewTimedSupply).toBe(adopted);
    await adapter.dispose();
  });
});
