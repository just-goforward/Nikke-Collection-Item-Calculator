import { observerErrorCode, runObserver } from "./observer";
import { pruneObserverHistory } from "./db";
import type { StatsObserverEnv } from "./types";

const worker = {
  fetch() {
    return Response.json({ error: "not_found" }, { status: 404 });
  },
  scheduled(
    controller: { scheduledTime: number },
    env: StatsObserverEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ) {
    ctx.waitUntil(
      runObserver(env, controller.scheduledTime).then(async (result) => {
        if (!result.duplicate) await pruneObserverHistory(env, controller.scheduledTime);
      }).catch((error) => {
        // Only the allowlisted application code is surfaced; D1/provider message text
        // collapses to one fixed category, so nothing arbitrary reaches the log.
        const code = observerErrorCode(error);
        console.error(
          JSON.stringify({
            level: "error",
            event: "stats_observer_failed",
            code,
          }),
        );
        // Preserve a failed invocation without exposing a raw provider or D1 error.
        throw new Error(code);
      }),
    );
  },
};

export default worker;
