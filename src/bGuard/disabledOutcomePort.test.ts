import { describe, expect, it } from "vitest";
import type { CalculatorStats } from "../hooks/useStats";
import { useBOutcomePort } from "./disabledOutcomePort";

describe("B-Guard production disabledOutcomePort", () => {
  it("never exposes a ready outcome port or enables detailed outcome consent", () => {
    const result = useBOutcomePort({} as CalculatorStats);
    expect(result.port).toBeUndefined();
    expect(result.checked).toBe(false);
    result.setConsent(true);
    expect(result.port).toBeUndefined();
    expect(result.checked).toBe(false);
  });
});
