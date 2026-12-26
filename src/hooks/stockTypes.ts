import type { SolverInput } from "../types";
import type { DetailView, ResultView } from "../ui-types";
import type { SolverResult } from "./calculatorShared";
import type { ServiceCertifiedResult, ServiceCertifiedSolveOutcome } from "./serviceCertifiedTypes";

/** A tab-local receipt. Identity, not serialized input or elapsed time, owns a batch. */
export type StockReceipt = {
  action: ServiceCertifiedResult["action"];
  views: { result: ResultView; detail: DetailView };
  lock: () => boolean;
  release: () => void;
};

export type StockParent = { receipt: StockReceipt; transition: "repeat" | "outcome" | "conversion" };

export type StockSolveOutcome = {
  kind: "stock";
  result: SolverResult & { input: SolverInput; inventory: StockReceipt };
  observe: (show: (next: SolverResult, verified?: ServiceCertifiedSolveOutcome) => boolean) => void;
};
