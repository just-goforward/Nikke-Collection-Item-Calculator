import { describe, expect, it } from "vitest";
import OriginalPreviewSupply from "../components/PreviewSupply";
import PreviewSupply, { PreviewRunEvidence } from "./productionPreviewSupply";

describe("B-Guard production productionPreviewSupply", () => {
  it("renders nothing for preview current-stock and model verification evidence while preserving PreviewSupply default export", () => {
    expect(PreviewSupply).toBe(OriginalPreviewSupply);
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
