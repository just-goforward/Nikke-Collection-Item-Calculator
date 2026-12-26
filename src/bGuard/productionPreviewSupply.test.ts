import { describe, expect, it } from "vitest";
import PreviewSupply, { PreviewRunEvidence } from "./productionPreviewSupply";

describe("B-Guard production preview panels", () => {
  it("omits the 14-day forecast even when verified arrivals are present", () => {
    expect(PreviewSupply({ supply: {
      asOf: "2026-12-26T01:00:00.000Z",
      conditional: true,
      arrivals: [{ at: "2026-12-26T20:00:00.000Z", pieces: [1, 2, 3], cumulative: [1, 2, 3] }],
    } })).toBeNull();
    expect(PreviewSupply({ supply: null })).toBeNull();
  });

  it("omits current-stock and model verification evidence", () => {
    expect(
      PreviewRunEvidence({
        evidence: {
          conditional: true,
          action: {
            kit: "blue",
            count: 15,
            tied: [],
            probability: "99.36%",
            pieces: 402.13,
          },
          lastDay: 14,
          complete: true,
          withheld: false,
          source: "production-conditional-1797417021000 · production-conditional-1797417021000 · uncertain",
          reason: null,
        },
      }),
    ).toBeNull();
  });
});
