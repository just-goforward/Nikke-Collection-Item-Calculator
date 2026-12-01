import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { OUTCOME_TURNSTILE_ACTION } from "../../shared/decisionOutcomeV4";
import type { CalculatorStats } from "../hooks/useStats";
import { productionBStats, statsSubmissionConfig } from "../lib/statsRuntime";
import { createTurnstileHost } from "../lib/statsSubmitClient";
import { loadTurnstileScriptApi } from "../lib/turnstileScriptLoader";
import { TurnstileTokenProvider } from "../lib/turnstileTokenProvider";
import { createOutcomeTransport } from "./decisionTransport";
import { createOutcomeBridge } from "./outcomeBridge";

/** Page RAM only. Toggling consent never opts an earlier, revoked report back in. */
export function useBOutcomePort(stats: CalculatorStats) {
  const [checked, setChecked] = useState(false);
  const consent = useRef<number | null>(null), generation = useRef(0);
  const callbacks = useRef(stats);
  useLayoutEffect(() => { callbacks.current = stats; }, [stats]);
  const challenges = useRef(new Set<() => void>());
  useEffect(() => {
    const active = challenges.current;
    return () => { for (const cancel of active) cancel(); };
  }, []);
  const [port] = useState(() => {
    if (!productionBStats) return;
    const config = statsSubmissionConfig();
    if (!config) return;
    const scoped = () => statsSubmissionConfig()?.turnstileSiteKey === config.turnstileSiteKey;
    const ready = () => consent.current !== null && scoped();
    const send = createOutcomeTransport({ enabled: true, origin: location.origin, providerReady: ready,
      fetch: (url, init) => fetch(url, init),
      token: async (_action, signal) => {
        let container: HTMLElement | undefined;
        const tokens = new TurnstileTokenProvider<typeof OUTCOME_TURNSTILE_ACTION>(config.turnstileSiteKey,
          loadTurnstileScriptApi, () => (container ??= createTurnstileHost()));
        const cancel = () => tokens.dispose();
        signal.addEventListener("abort", cancel, { once: true });
        challenges.current.add(cancel);
        try {
          return await tokens.issueToken(OUTCOME_TURNSTILE_ACTION, () => {
            if (signal.aborted || !ready()) throw new Error("outcome_scope_changed");
          });
        } finally {
          challenges.current.delete(cancel);
          signal.removeEventListener("abort", cancel);
          tokens.dispose(); container?.remove();
        }
      },
    }, true);
    return createOutcomeBridge({ providerReady: scoped, send, now: Date.now, randomUUID: () => crypto.randomUUID(),
      conditional: { consent: () => consent.current,
        fallback: (event, reportId) => callbacks.current.queueStatsEvent(event, reportId),
        acknowledged: () => callbacks.current.markSubmitted() },
    });
  });
  return { port, checked, setConsent(value: boolean) {
    consent.current = value ? ++generation.current : null;
    setChecked(value);
  } };
}
