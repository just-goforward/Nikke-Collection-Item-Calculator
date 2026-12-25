import { useCallback, useEffect, useRef } from "react";
import { withPreviewResume } from "../hooks/previewResume";
import type { SolverResult } from "../hooks/calculatorShared";
import { ServiceCertifiedCancelled, type ServiceCertifiedAdapter } from "../hooks/serviceCertifiedTypes";
import { adaptiveShell, rootCandidate } from "../lib/rootCandidate";
import { serviceH14DeadlineMs } from "../serviceH14/deadline";
import type { SolverInput } from "../types";
import type { StockParent } from "../hooks/stockTypes";
import type { createStockSession } from "./stockSession";

declare const __B_GUARD_STOCK_FIRST__: boolean;
type LocalSolver = ReturnType<typeof createStockSession>;

const cancelValidationForSolve = () => null;
const validateBestAvailable = async (): Promise<never> => {
  throw new Error("service_certified_validation_disabled");
};

/** Aliased into useServiceCertifiedSolver only by scripts/b-guard.vite.config.ts. */
export function useServiceCertifiedSolver(..._unused: unknown[]) {
  const pending = useRef<Promise<ServiceCertifiedAdapter> | null>(null);
  const ready = useRef<ServiceCertifiedAdapter | null>(null);
  const inventory = useRef<LocalSolver | null>(null);
  const sequence = useRef(0);
  const unmounted = useRef(false);
  const lifetime = useRef(0);
  const resumeOwner = useRef<AbortController | null>(null);
  const forecastInvalidationRef = useRef<(() => void) | null>(null);
  const checkForecastBoundary = useCallback(() => ready.current?.checkForecastBoundary() ?? true, []);
  const invalidateSolve = useCallback(() => {
    ++sequence.current;
    resumeOwner.current?.abort();
    ready.current?.invalidateSolve();
    inventory.current?.invalidateSolve();
  }, []);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      ++sequence.current;
      resumeOwner.current?.abort();
      ++lifetime.current;
      const previous = pending.current;
      const active = ready.current;
      void inventory.current?.dispose().catch(() => {});
      inventory.current = null;
      pending.current = null;
      ready.current = null;
      const disposal = active ? active.dispose() : previous?.then((adapter) => adapter.dispose());
      void disposal?.catch((error: unknown) => {
        console.error("B-Guard certified client disposal failed.", error);
      });
    };
  }, []);
  useEffect(() => {
    if (typeof __B_GUARD_STOCK_FIRST__ === "undefined" || !__B_GUARD_STOCK_FIRST__ ||
        !rootCandidate || typeof document === "undefined") return;
    const controller = new AbortController();
    const start = () => {
      if (document.hidden || controller.signal.aborted) return;
      document.removeEventListener("visibilitychange", start);
      const timer = setTimeout(() => controller.abort(), 5000);
      void import("./stockForecast")
        .then(({ warmStockForecast }) => warmStockForecast(controller.signal))
        .catch(() => { /* The explicit calculation handles unavailable forecasts. */ })
        .finally(() => clearTimeout(timer));
    };
    document.addEventListener("visibilitychange", start);
    start();
    return () => {
      document.removeEventListener("visibilitychange", start);
      controller.abort();
    };
  }, []);
  const solveBestAvailable = useCallback(async (
    input: SolverInput,
    onCurrent?: (result: SolverResult) => void,
    parentInputHash?: string,
    stockParent?: StockParent,
  ) => {
    const submitted = performance.now(), epoch = Date.now();
    const ticket = ++sequence.current;
    const owner = lifetime.current;
    if (typeof __B_GUARD_STOCK_FIRST__ !== "undefined" && __B_GUARD_STOCK_FIRST__) {
      resumeOwner.current?.abort();
      const logical = new AbortController();
      resumeOwner.current = logical;
      const { createStockSession } = await import("./stockSession");
      if (unmounted.current || lifetime.current !== owner || ticket !== sequence.current)
        throw new ServiceCertifiedCancelled(unmounted.current);
      inventory.current ??= createStockSession();
      return inventory.current.solve(input, stockParent,
        { start: submitted, wall: epoch, ...(parentInputHash ? {parentHash: parentInputHash} : {}) }, logical.signal);
    }
    pending.current ??= import("./uiAdapter").then((module) => {
      const adapter = module.createBGuardUiAdapter(() => {
        if (unmounted.current || lifetime.current !== owner || ready.current !== adapter) return;
        ++sequence.current;
        forecastInvalidationRef.current?.();
      });
      if (!unmounted.current && lifetime.current === owner) ready.current = adapter;
      return adapter;
    });
    resumeOwner.current?.abort();
    const solve = async (retry: boolean, start: number, startedEpoch: number) => {
      const adapter = await pending.current!;
      if (unmounted.current || lifetime.current !== owner || ticket !== sequence.current)
        throw new ServiceCertifiedCancelled(unmounted.current);
      // Checkpoints have no verified action yet. Keep the production loading
      // view until the adapter returns a result, including any interruption.
      return adapter.solveBestAvailable(
        input,
        rootCandidate ? undefined : onCurrent,
        start,
        retry ? undefined : parentInputHash,
        startedEpoch,
      );
    };
    if (!adaptiveShell) return solve(false, submitted, epoch);
    const logical = new AbortController();
    resumeOwner.current = logical;
    try { return await withPreviewResume(serviceH14DeadlineMs(input.start), logical.signal, solve, submitted, epoch); }
    finally { if (resumeOwner.current === logical) resumeOwner.current = null; }
  }, []);
  return {
    solveBestAvailable,
    invalidateSolve,
    checkForecastBoundary,
    forecastInvalidationRef,
    cancelValidationForSolve,
    validateBestAvailable,
  };
}
