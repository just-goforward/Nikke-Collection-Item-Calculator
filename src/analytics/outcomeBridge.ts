import { parseOutcomeEnvelope, type OutcomeCommit, type OutcomeEvent, type OutcomeMethod } from "../../shared/decisionOutcomeV4";
import { acquisitionForResult, requestDecisionAcquisition, verifiedConditionalReference, verifiedPublicReference } from "./decisionAcquisition";
import type { TransportResult } from "./decisionTransport";
import type { AcceptedOutcomeContext } from "./acceptedOutcome";
import type { DecisionLifecycle } from "./decisionLifecycle";
import type { RunProvider } from "./decisionRun";
import type { StatsSubmissionEvent } from "../lib/statsSubmissionQueue";
import { presentedWait, serviceCertifiedWaitDays } from "../hooks/serviceCertifiedPresentation";

type Options = {
  captureProducer?: () => RunProvider | undefined;
  conditional?: {
    consent: () => number | null;
    fallback: (event: StatsSubmissionEvent, reportId: string) => void;
    acknowledged: () => void;
  };
  providerReady: () => boolean;
  randomUUID: () => string;
  now: () => number;
  send: (event: OutcomeEvent, signal: AbortSignal, beforePost?: () => void) => Promise<TransportResult>;
};
type Owner = {
  provider?: RunProvider;
  consent?: number;
  fallback?: boolean;
  fallbackSent?: boolean;
  settlementDispatched?: boolean;
  refused?: boolean;
  data?: Omit<OutcomeCommit["data"], "holdings" | "chosenMethod" | "recommendedUses" | "outcome" | "attemptCount" | "legacySettlement">;
  reportId?: string;
  patched?: boolean;
  legacySettlement?: StatsSubmissionEvent;
  settlementSent?: boolean;
};
type Entry = { owner: Owner; event: OutcomeEvent; attempts: number; expires: number; ambiguous?: boolean };
const method = (kit: AcceptedOutcomeContext["action"]): OutcomeMethod =>
  kit === "blue" ? "use_blue" : kit === "purple" ? "use_purple" : "use_yellow";

/** Outcome-only RAM outbox. A solver owner never allocates a report or contacts the server. */
export function createOutcomeBridge(options: Options) {
  let enabled = true;
  let current: Owner | undefined;
  const owners = new WeakSet<object>();
  const reservations = new Set<object>();
  let queue: Entry[] = [];
  let active: AbortController | undefined;
  let drain: Promise<void> | undefined;
  const ready = () => enabled && options.providerReady();
  const consented = (report: Owner) => !options.conditional ||
    (report.consent !== undefined && options.conditional.consent() === report.consent);
  const fallback = (report: Owner, event = report.legacySettlement) => {
    if (!options.conditional || report.refused || report.settlementDispatched) return;
    report.fallback = true;
    if (event && report.reportId && !report.fallbackSent) {
      report.fallbackSent = true;
      options.conditional.fallback(event, report.reportId);
    }
  };
  const flush = (): Promise<void> => {
    if (drain) return drain;
    drain = (async () => {
      while (ready() && queue.length) {
        const entry = queue[0]!;
        const report = entry.owner;
        if (report.fallback || report.refused || !consented(report) || entry.expires <= options.now() || entry.attempts >= 3) {
          if (entry.ambiguous) report.refused = true;
          else fallback(report, entry.event.data.legacySettlement ?? undefined);
          queue.shift(); continue;
        }
        active = new AbortController();
        entry.attempts++;
        const alreadyDispatched = report.settlementDispatched;
        let response: TransportResult;
        try {
          response = await options.send(entry.event, active.signal, () => {
            if (!consented(report)) throw new Error("consent_changed");
            if (entry.event.data.legacySettlement) report.settlementDispatched = true;
          });
        }
        catch { response = { error: "analytics_unavailable", retryable: true }; }
        active = undefined;
        if (!enabled) return;
        if ("ok" in response && entry.event.data.legacySettlement) {
          options.conditional?.acknowledged();
        } else if ("error" in response && options.conditional) {
          if (response.definitelyUnowned) {
            // Undo only this send's provisional claim, never an earlier uncertain one.
            if (!alreadyDispatched) delete report.settlementDispatched;
          } else entry.ambiguous = true;
          if (!response.retryable || entry.attempts >= 3) {
            if (entry.ambiguous) report.refused = true;
            else fallback(report, entry.event.data.legacySettlement ?? undefined);
          }
        }
        if ("ok" in response || !response.retryable || entry.attempts >= 3) queue.shift();
      }
    })().catch(() => undefined).finally(() => {
      drain = undefined;
      if (queue.length && ready()) void flush();
    });
    return drain;
  };
  const append = (owner: Owner, event: Record<string, unknown>) => {
    if (!ready() || queue.length + reservations.size >= 20) return false;
    let normalized: OutcomeEvent;
    try {
      normalized = parseOutcomeEnvelope({ ...event, turnstileToken: "validation-only-not-a-network-token" }, !!options.conditional).event;
    } catch { return false; }
    queue.push({ owner, event: normalized, attempts: 0, expires: options.now() + 15 * 60_000 });
    void flush();
    return true;
  };
  const lifecycle: DecisionLifecycle = {
    begin(input) {
      current = undefined;
      if (!ready()) return undefined;
      const provider = options.captureProducer?.();
      if (!provider && !options.conditional) return undefined;
      requestDecisionAcquisition(input);
      current = provider ? { provider: { ...provider } } : {};
      owners.add(current);
      return current;
    },
    accepted(owner, input, result) {
      if (!ready() || owner !== current || !current || current.data) return;
      const certified = result.certified;
      const acquisition = !options.conditional && acquisitionForResult(result);
      const supplyReference = options.conditional
        ? certified?.final && !certified.retainedPhysical && certified.previewConditional && verifiedConditionalReference(certified.output)
        : acquisition && verifiedPublicReference(acquisition);
      if (!certified || !supplyReference || !certified.action || input.start.level >= 15) return;
      const output = certified.output;
      if (options.conditional ? !/^[a-f0-9]{64}$/.test(output.profile.codeHash) :
        current.provider?.producerCodeHash !== output.profile.codeHash || output.current?.status !== "use_certified") return;
      if (output.status !== "complete" && output.status !== "incomplete") return;
      current.data = {
        producerVersion: current.provider?.producerVersion ?? output.profile.id, producerCodeHash: output.profile.codeHash,
        supplyReference, recommendedCurrent: method(certified.action.kit),
        waitRecommended: options.conditional ? !!presentedWait(certified).waitAt : serviceCertifiedWaitDays(certified) !== undefined,
      };
    },
    captureOutcomeOwner: () => current?.data ? current : undefined,
    prepareOutcome(owner, context) {
      if (!ready() || owner !== current || !current?.data || current.reportId ||
          queue.length + reservations.size >= 20) return undefined;
      if (options.conditional) {
        const consent = options.conditional.consent();
        if (consent === null) return undefined;
        current.consent = consent;
      }
      const prepared = Object.freeze({ owner, reportId: options.randomUUID(), holdings: context.stock, chosenMethod: method(context.action),
        recommendedUses: context.recommendedUses });
      reservations.add(prepared);
      return prepared;
    },
    releaseOutcomePreparation(prepared) {
      if (prepared && typeof prepared === "object") reservations.delete(prepared);
    },
    retainLegacySettlement(owner, event) {
      const report = owner as Owner | undefined;
      if (!report || !owners.has(report) || report.refused || report.settlementSent) return;
      report.legacySettlement = event;
      if (report.fallback || !consented(report)) { fallback(report, event); return; }
      if (!report.reportId) return; // Synchronous settlement for the initial commit.
      if (append(report, {
        version: 4, kind: "confirmed_outcome", operation: "attempt_patch", reportId: report.reportId,
        data: { attemptCount: null, legacySettlement: event },
      })) {
        report.settlementSent = true;
        delete report.legacySettlement;
      } else fallback(report, event);
    },
    outcomeConfirmed(owner, outcome, prepared, legacySettlement, explicitAttempt) {
      if (!ready() || owner !== current || !current?.data || current.reportId || !prepared) return;
      const captured = prepared as { owner: unknown; reportId: string; holdings: AcceptedOutcomeContext["stock"]; chosenMethod: OutcomeMethod; recommendedUses: number };
      if (captured.owner !== owner || !reservations.delete(captured)) return;
      if (legacySettlement) current.legacySettlement = legacySettlement;
      const reportId = captured.reportId;
      current.reportId = reportId;
      if (append(current, {
        version: 4, kind: "confirmed_outcome", operation: "commit", reportId,
        data: { ...current.data, holdings: { ...captured.holdings }, chosenMethod: captured.chosenMethod,
          recommendedUses: captured.recommendedUses,
          outcome: outcome === "success" ? "great" : "no_great", attemptCount: explicitAttempt ?? null,
          legacySettlement: current.legacySettlement ?? null },
      })) {
        current.patched = explicitAttempt !== undefined;
        current.settlementSent = current.legacySettlement !== undefined;
        delete current.legacySettlement;
      } else fallback(current);
    },
    attemptReported(owner, attempt, legacySettlement) {
      const report = owner as Owner | undefined;
      if (!report || !owners.has(report) || !report.reportId || report.patched || report.refused ||
          !Number.isSafeInteger(attempt) || attempt < 1) return;
      if (legacySettlement) report.legacySettlement = legacySettlement;
      if (report.fallback || !consented(report)) { fallback(report); return; }
      if (append(report, { version: 4, kind: "confirmed_outcome", operation: "attempt_patch",
        reportId: report.reportId, data: {
          attemptCount: attempt, legacySettlement: report.settlementSent ? null : report.legacySettlement ?? null,
        } })) {
        report.patched = true;
        if (report.legacySettlement) report.settlementSent = true;
        delete report.legacySettlement;
      } else fallback(report);
    },
    retire(owner) { if (owner === current) current = undefined; },
  };
  return {
    enabled: true, lifecycle, providerReady: ready, flush,
    disable() { enabled = false; current = undefined; queue = []; reservations.clear(); active?.abort(); },
  };
}
