import type { Stock } from "../types";
import type { OutcomeBest } from "../hooks/calculatorShared";
import type { StatsSubmissionEvent } from "../lib/statsSubmissionQueue";

/** RAM-only action context; deliberately excludes the solver input and state. */
export type AcceptedOutcomeContext = Readonly<{
  stock: Readonly<Stock>;
  action: OutcomeBest["firstAction"];
  recommendedUses: number;
}>;

type Capture = (context: AcceptedOutcomeContext) => boolean;
let activeCapture: Capture | undefined;
let settlingReport = false;
type SettlementSink = (event: StatsSubmissionEvent, explicitAttempt?: number) => void;
let settlementSink: SettlementSink | undefined;
const settledPending = new WeakMap<object, SettlementSink>();
// The manual stock delta alone is never an explicit report. Only a separate
// checkbox on this exact pending correction may authorize a positive patch.
const confirmedAttempts = new WeakMap<object, number>();
export const confirmedCorrectionAttempt = (pending: object) => confirmedAttempts.get(pending);
export function confirmCorrectionAttempt(pending: object, attempt: number | null) {
  if (attempt === null) confirmedAttempts.delete(pending);
  else if (settledPending.has(pending)) confirmedAttempts.set(pending, attempt);
}
export const isOutcomeReportSettlementActive = () => settlingReport;
export const markOutcomeReportPending = (pending: object) => settledPending.set(pending, settlementSink ?? (() => undefined));
export const isOutcomeReportPending = (pending: object) => settledPending.has(pending);
export function carryOutcomeSettlement(previous: object | null, replacement: object) {
  const sink = previous && settledPending.get(previous);
  if (sink) settledPending.set(replacement, sink);
}
export function retainPendingOutcomeSettlement(pending: object, event: StatsSubmissionEvent) {
  const explicit = confirmedAttempts.get(pending);
  settledPending.get(pending)?.(event, explicit === event["successAttempt"] ? explicit : undefined);
  confirmedAttempts.delete(pending);
}
export function interceptOutcomeSettlement(event: StatsSubmissionEvent): boolean {
  if (!settlingReport || event.kind !== "kit_result") return false;
  settlementSink?.(event);
  return true;
}
export function withOutcomeReportSettlement<T>(settled: boolean, apply: () => T, sink?: SettlementSink): T {
  const previous = settlingReport;
  const previousSink = settlementSink;
  settlingReport = settled;
  settlementSink = sink;
  try { return apply(); } finally { settlingReport = previous; settlementSink = previousSink; }
}

/** The application path is synchronous, including its preparation and mutations. */
export function withAcceptedOutcomeCapture<T>(capture: Capture | undefined, apply: () => T, sink?: SettlementSink): T {
  const previous = activeCapture;
  const previousSettlement = settlingReport;
  const previousSink = settlementSink;
  settlementSink = sink;
  activeCapture = capture;
  settlingReport = false;
  try {
    return apply();
  } finally {
    activeCapture = previous;
    settlingReport = previousSettlement;
    settlementSink = previousSink;
  }
}

export function capturePreparedOutcome(stock: Stock, action: OutcomeBest["firstAction"], recommendedUses: number): void {
  if (!activeCapture) return;
  try {
    settlingReport = activeCapture({ stock: Object.freeze({ ...stock }), action, recommendedUses });
  } catch {
    // Optional observation must not interrupt an accepted product action.
  }
}
