import type { createOutcomeBridge } from "../analytics/outcomeBridge";
import type { CalculatorStats } from "../hooks/useStats";

type OutcomePort = ReturnType<typeof createOutcomeBridge> | undefined;

/** Production B-Guard omits the optional detailed outcome consent UI and /api/outcomes transport. */
export function useBOutcomePort(_stats: CalculatorStats): {
  port: OutcomePort;
  checked: boolean;
  setConsent: (value: boolean) => void;
} {
  return {
    port: undefined,
    checked: false,
    setConsent() {},
  };
}
