import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { describe, test, vi } from "vitest";
import { toWire, q } from "../../shared/certifiedRational.ts";
import { CERTIFIED_SUPPLY_LAWS } from "../../shared/certifiedSupplyLaws.ts";
import { receiptTables } from "../../scripts/b-guard-rewards.ts";
import { comparisonPercent } from "../components/KitTimingComparison.tsx";
import { compareKitTiming } from "./timingComparison.ts";
import {
  buildCertifiedSupplySnapshot,
  type CertifiedSupplyEvent,
  type CertifiedSupplySnapshot,
} from "../../shared/certifiedSupply.ts";
import { prepareCertifiedForecast } from "../lib/certifiedForecast.ts";
import { ServiceCertifiedCancelled } from "../hooks/serviceCertifiedTypes.ts";
import type { SolverInput } from "../types.ts";
import { BGuardRuntimeError } from "./client.ts";
import { createNodeBGuardClient } from "./nodeClient.ts";
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from "./profile.ts";
import {
  B_GUARD_NUMERICAL_CONTRACT,
  isBGuardOutput,
  type BGuardCurrent,
  type BGuardH14Date,
  type BGuardOutput,
  type BGuardReceipt,
} from "./types.ts";
import { bGuardUiInput, createBGuardUiAdapter } from "./uiAdapter.ts";
import { bGuardViews, bGuardWaitAt, bGuardWaitDays, projectBGuardResult, type BGuardCertifiedResult } from "./uiPresentation.ts";
import {
  presentedWait,
  serviceCertifiedViews,
  serviceCertifiedWaitDays,
} from "./uiPresentationBridge.ts";

const ZERO = toWire(q(0n, 1n));
const HALF = toWire(q(1n, 2n));
const TEN = toWire(q(10n, 1n));

const BASE_INPUT: SolverInput = {
  start: { grade: "SR", level: 10, exp: 0 },
  stock: { blue: 200, purple: 50, yellow: 30 },
};

function makeCurrent(overrides: Partial<BGuardCurrent> = {}): BGuardCurrent {
  return {
    status: "use_certified",
    kit: "blue",
    optimalActionMask: 1,
    uses: 1,
    pieces: 10,
    value: {
      successP: HALF,
      expectedTotalConsumptionC: TEN,
      depletionRiskD: ZERO,
      expectedConsumed: [TEN, ZERO, ZERO],
      depletionByColor: [ZERO, ZERO, ZERO],
      display: { successP: 0.5, expectedTotalConsumptionC: 10, depletionRiskD: 0 },
    },
    certification: "b_guard_exact_rational_v1",
    h7Applied: false,
    ...overrides,
  };
}

function makeRecords(count = 15): BGuardH14Date[] {
  return Array.from({ length: count }, (_, day) => ({
    day,
    prefixKey: `day-${day}`,
    equalityKey: day === 0 ? "eq-0" : null,
    p: { estimate: 0.5, lower: 0.5, upper: 0.5 },
    w: { estimate: 0, lower: 0, upper: 0 },
    risk: {
      meanSuccessP: { estimate: 0.5, lower: 0.5, upper: 0.5 },
      insufficientGainMass: { estimate: 0, lower: 0, upper: 0 },
      noFurtherWaitCertifiedMass: { estimate: 1, lower: 1, upper: 1 },
      renewedWaitUpperBound: { estimate: 0, lower: 0, upper: 0 },
    },
    ...(day === 0 ? { exactP: HALF } : {}),
  }));
}

function makeOutput(overrides: Partial<BGuardOutput> = {}): BGuardOutput {
  return {
    schemaVersion: 1,
    numericalContract: B_GUARD_NUMERICAL_CONTRACT,
    profile: B_GUARD_PROFILE,
    inputSha256: "a".repeat(64),
    forecastIdentity: {
      forecastId: "fc-test",
      snapshotRevision: "rev-1",
      snapshotHash: "b".repeat(64),
      sourceHash: "c".repeat(64),
    },
    request: { id: 1, generation: 1, sessionId: "sess-1" },
    current: makeCurrent(),
    status: "complete",
    elapsedMs: 12,
    records: makeRecords(15),
    accuracy: {
      kind: "deterministic-bound",
      confidence: null,
      strict: true,
      practical: true,
      maxProbabilityWidth: 0,
      maxRiskWidth: 0,
    },
    decision: {
      status: "use_now",
      day: null,
      waitCertified: false,
      candidateDays: [],
      maxW: { estimate: 0, lower: 0, upper: 0 },
      horizon: 14,
      reason: null,
    },
    diagnostics: {
      solver: "wasm",
      elapsedMs: 12,
      datesComputed: 15,
      memoEntries: 100,
      frontierStates: 10,
      wasmLinearMemoryBytes: 2_293_760,
      wasmManagedPeakBytes: 65_536,
      h14Loaded: true,
    },
    reason: null,
    ...overrides,
  };
}

function makeReceipt(output: BGuardOutput, overrides: Partial<BGuardReceipt> = {}): BGuardReceipt {
  return {
    outputMode: "result",
    interruption: null,
    requestId: output.request.id,
    generation: output.request.generation,
    sessionId: output.request.sessionId,
    deadlineAt: Date.now() + 15_000,
    timing: {
      totalMs: output.elapsedMs,
      queuedMs: 0,
      initAndBindingMs: 1,
      computeAndValidationMs: output.elapsedMs,
    },
    memory: {
      queuedPayloadBytes: 0,
      activePayloadBytes: 0,
      workerPayloadBytes: 0,
      retiredPayloadBytes: 0,
      partialPayloadBytes: 0,
      responsePayloadBytes: 0,
      workerResponsePayloadBytes: 0,
      observerPayloadBytes: 0,
      transientPayloadBytes: 0,
      bindingPayloadBytes: 0,
      workerBindingPayloadBytes: 0,
      reservedResponseCapacityBytes: 0,
      totalPayloadBytes: 0,
    },
    observerCallbackFailureCount: 0,
    ...overrides,
  };
}

function makeSnapshot(): CertifiedSupplySnapshot {
  const asOf = "2026-10-13T08:00:00.000Z";
  const base = buildCertifiedSupplySnapshot({
    asOf,
    revision: "ui-test-r1",
    sourceHash: "d".repeat(64),
    soloPeriods: [],
    collaborationPeriods: [],
    sourceStatus: "healthy",
  });
  const rule = base.rules[0]!;
  const claimableAt = Date.parse(asOf) - 3_600_000;
  const futureAt = Date.parse(asOf) + 48 * 3_600_000;
  const events: CertifiedSupplyEvent[] = [
    {
      id: "ev-claimable",
      gameDate: "2026-10-13",
      at: new Date(claimableAt).toISOString(),
      ruleId: rule.id,
      status: "confirmed",
      kind: "dispatch",
      refs: [{ lawId: "regular-box-v1", count: 1 }],
    },
    {
      id: "ev-future",
      gameDate: "2026-10-15",
      at: new Date(futureAt).toISOString(),
      ruleId: rule.id,
      status: "confirmed",
      kind: "dispatch",
      refs: [{ lawId: "regular-box-v1", count: 1 }],
    },
  ];
  return { ...base, events };
}

type SolverHook = typeof import("./uiHook.ts").useServiceCertifiedSolver;
function SolverHarness({ useSolver, capture }: {
  useSolver: SolverHook;
  capture: (solve: ReturnType<SolverHook>["solveBestAvailable"]) => void;
}) {
  capture(useSolver().solveBestAvailable);
  return null;
}

describe("B-Guard Phase 3b UI presentation and adapter", () => {
  test("projectBGuardResult supports batchLimit 15 and rejects contract violations", () => {
    const out15 = makeOutput({
      current: makeCurrent({ kit: "blue", uses: 15, pieces: 150, optimalActionMask: 1 }),
    });
    const projected = projectBGuardResult(BASE_INPUT, out15, true);
    assert.equal(projected.result.certified.action?.kit, "blue");
    assert.equal(projected.result.certified.action?.run.count, 15);

    const checkpoint = projectBGuardResult(BASE_INPUT, out15, false);
    assert.equal(checkpoint.result.certified.action, null);

    const preserve = makeOutput({
      current: makeCurrent({ status: "preserve", kit: null, uses: 0, pieces: 0, optimalActionMask: 0 }),
    });
    assert.equal(projectBGuardResult(BASE_INPUT, preserve, true).result.certified.action, null);

    const overLimit = makeOutput({
      current: makeCurrent({ kit: "blue", uses: 16, pieces: 160, optimalActionMask: 1 }),
    });
    assert.throws(() => projectBGuardResult(BASE_INPUT, overLimit, true), /b_guard_ui_action_contract/);

    const maskMismatch = makeOutput({
      current: makeCurrent({ kit: "purple", uses: 1, pieces: 10, optimalActionMask: 1 }),
    });
    assert.throws(() => projectBGuardResult(BASE_INPUT, maskMismatch, true), /b_guard_ui_action_contract/);

    const insufficientStock = makeOutput({
      current: makeCurrent({ kit: "yellow", uses: 4, pieces: 40, optimalActionMask: 4 }),
    });
    assert.throws(() => projectBGuardResult(BASE_INPUT, insufficientStock, true), /b_guard_ui_action_contract/);
  });

  test("wait-day dispatch certifies only full-horizon WAIT and never promotes prefix decisions", () => {
    const waitOut = makeOutput({
      decision: {
        status: "wait",
        day: 4,
        waitCertified: true,
        candidateDays: [4],
        maxW: { estimate: 0.02, lower: 0.018, upper: 0.022 },
        horizon: 14,
        reason: null,
      },
    });
    const waitVal: BGuardCertifiedResult = {
      output: waitOut,
      final: true,
      action: null,
      waitAsOf: "2026-10-13T08:00:00.000Z",
    };
    assert.equal(bGuardWaitDays(waitVal, waitOut), 4);
    assert.equal(serviceCertifiedWaitDays(waitVal), 4);
    assert.equal(presentedWait(waitVal).waitDay, 4);
    // 2026-10-13T05:00:00+09:00 (= 2026-10-12T20:00:00.000Z) + 4 game days = 2026-10-16T20:00:00.000Z
    assert.equal(presentedWait(waitVal).waitAt, "2026-10-16T20:00:00.000Z");

    // Pre-05:00 KST (2026-10-13T04:30:00+09:00 = 2026-10-12T19:30:00.000Z) belongs to game day 2026-10-12
    assert.equal(
      presentedWait({ ...waitVal, waitAsOf: "2026-10-12T19:30:00.000Z" }).waitAt,
      "2026-10-15T20:00:00.000Z",
    );
    // Exact 05:00 KST reset starts game day 2026-10-13
    assert.equal(
      presentedWait({ ...waitVal, waitAsOf: "2026-10-12T20:00:00.000Z" }).waitAt,
      "2026-10-16T20:00:00.000Z",
    );
    // Missing or invalid waitAsOf yields undefined waitAt without throwing
    const waitWithoutAsOf: BGuardCertifiedResult = { output: waitOut, final: true, action: null };
    assert.equal(presentedWait(waitWithoutAsOf).waitAt, undefined);
    assert.equal(presentedWait({ ...waitVal, waitAsOf: "not-a-date" }).waitAt, undefined);
    const missingAsOfViews = serviceCertifiedViews(BASE_INPUT, waitWithoutAsOf);
    assert.equal(missingAsOfViews.detail.type, "metrics");
    assert.equal(missingAsOfViews.detail.recommendedWaitAt, undefined);

    // Off-reset arrival (e.g., Solo Raid at 11:00 KST) overrides the earlier 05:00 KST reset on the same wait day
    const day3WaitOut = makeOutput({
      decision: {
        status: "wait",
        day: 3,
        waitCertified: true,
        candidateDays: [3],
        maxW: { estimate: 0.03, lower: 0.028, upper: 0.032 },
        horizon: 14,
        reason: null,
      },
    });
    const offResetProjected = projectBGuardResult(
      BASE_INPUT,
      day3WaitOut,
      true,
      "2026-10-13T08:00:00.000Z",
      [
        "2026-10-15T20:00:00.000Z", // 10-16 05:00 KST (day 3 reset)
        "2026-10-16T02:00:00.000Z", // 10-16 11:00 KST (day 3 off-reset solo)
        "2026-10-16T20:00:00.000Z", // 10-17 05:00 KST (day 4, must not be selected)
      ],
    );
    assert.equal(presentedWait(offResetProjected.result.certified).waitAt, "2026-10-16T02:00:00.000Z");
    const offResetViews = serviceCertifiedViews(BASE_INPUT, offResetProjected.result.certified);
    assert.equal(offResetViews.detail.type, "metrics");
    assert.equal(offResetViews.detail.recommendedWaitAt, "2026-10-16T02:00:00.000Z");

    // Checkpoints never emit waitAt even when arrival timestamps are supplied
    const checkpointOffReset = projectBGuardResult(
      BASE_INPUT,
      day3WaitOut,
      false,
      "2026-10-13T08:00:00.000Z",
      ["2026-10-16T02:00:00.000Z"],
    );
    assert.equal(presentedWait(checkpointOffReset.result.certified).waitAt, undefined);

    // Prefix-only witness must never promote to H14 waitDay
    const prefixOut = makeOutput({
      status: "incomplete",
      reason: "deadline",
      records: makeRecords(5),
      decision: {
        status: "unavailable",
        day: null,
        waitCertified: false,
        candidateDays: [],
        maxW: null,
        horizon: 4,
        reason: "deadline",
      },
      prefixDecision: {
        scope: "prefix-only",
        horizon: 4,
        waitCertifiedOnPrefix: true,
        candidateDays: [3],
        maxW: { estimate: 0.03, lower: 0.02, upper: 0.04 },
        status: "wait_witnessed_on_prefix",
      },
    });
    const prefixVal: BGuardCertifiedResult = {
      output: prefixOut,
      final: true,
      action: null,
      interruption: "deadline",
    };
    assert.equal(serviceCertifiedWaitDays(prefixVal), undefined);
    assert.equal(presentedWait(prefixVal).waitDay, undefined);

    // Legacy D0 never exposes a wait day
    assert.equal(serviceCertifiedWaitDays({ ...waitVal, previewLegacyD0: true }), undefined);
  });

  test("serviceCertifiedViews dispatches B-Guard use_now, wait, preserve, withheld, and incomplete", () => {
    const useNowOut = makeOutput();
    const useNowProjected = projectBGuardResult(BASE_INPUT, useNowOut, true);
    const useNowViews = serviceCertifiedViews(BASE_INPUT, useNowProjected.result.certified);
    assert.equal(useNowViews.result.type, "recommendation");
    assert.equal(useNowViews.result.conditionalAction, undefined);
    assert.equal(useNowViews.detail.type, "metrics");
    assert.equal(useNowViews.detail.recommendedWaitDays, undefined);
    assert.deepEqual(useNowViews.detail.waitingLabel, { key: "detail.wait.noMaterialBenefit" });
    assert.match(useNowViews.detail.solverLabel, /B-Guard/);

    const waitOut = makeOutput({
      decision: {
        status: "wait",
        day: 4,
        waitCertified: true,
        candidateDays: [4],
        maxW: { estimate: 0.02, lower: 0.015, upper: 0.025 },
        horizon: 14,
        reason: null,
      },
    });
    const waitProjected = projectBGuardResult(BASE_INPUT, waitOut, true, "2026-10-13T08:00:00.000Z");
    const waitViews = serviceCertifiedViews(BASE_INPUT, waitProjected.result.certified);
    assert.equal(waitViews.result.type, "recommendation");
    assert.equal(waitViews.result.conditionalAction, true);
    assert.equal(waitViews.detail.type, "metrics");
    assert.equal(waitViews.detail.recommendedWaitDays, 4);
    assert.equal(waitViews.detail.recommendedWaitAt, "2026-10-16T20:00:00.000Z");
    assert.deepEqual(waitViews.detail.waitingLabel, { key: "detail.wait.nextSupply" });

    // Preserve + no_action (P3 fix behavior)
    const preserveNoAction = makeOutput({
      current: makeCurrent({ status: "preserve", kit: null, uses: 0, pieces: 0, optimalActionMask: 0 }),
      decision: {
        status: "no_action",
        day: null,
        waitCertified: false,
        candidateDays: [],
        maxW: { estimate: 0, lower: 0, upper: 0 },
        horizon: 14,
        reason: null,
      },
    });
    const preserveViews = bGuardViews(BASE_INPUT, { output: preserveNoAction, final: true, action: null }, preserveNoAction);
    assert.equal(preserveViews.result.type, "callout");
    assert.equal(preserveViews.result.reason, "certified_preserve");
    assert.equal(preserveViews.detail.type, "metrics");
    assert.equal(preserveViews.detail.recommendedWaitDays, undefined);
    assert.deepEqual(preserveViews.detail.waitingLabel, { key: "detail.wait.preserve" });

    // Preserve + certified wait
    const preserveWait = makeOutput({
      current: makeCurrent({ status: "preserve", kit: null, uses: 0, pieces: 0, optimalActionMask: 0 }),
      decision: {
        status: "wait",
        day: 3,
        waitCertified: true,
        candidateDays: [3],
        maxW: { estimate: 0.05, lower: 0.04, upper: 0.06 },
        horizon: 14,
        reason: null,
      },
    });
    const preserveWaitViews = bGuardViews(BASE_INPUT, { output: preserveWait, final: true, action: null }, preserveWait);
    assert.equal(preserveWaitViews.result.type, "callout");
    assert.equal(preserveWaitViews.detail.type, "metrics");
    assert.equal(preserveWaitViews.detail.recommendedWaitDays, 3);
    assert.deepEqual(preserveWaitViews.detail.waitingLabel, { key: "detail.wait.nextSupply" });

    // Forecast withheld keeps certified exact Current while marking H14 withheld
    const withheldOut = makeOutput({
      status: "withheld",
      reason: "forecast_source_withheld",
      records: makeRecords(1),
      decision: {
        status: "unavailable",
        day: null,
        waitCertified: false,
        candidateDays: [],
        maxW: null,
        horizon: 0,
        reason: "forecast_source_withheld",
      },
    });
    const withheldProjected = projectBGuardResult(BASE_INPUT, withheldOut, true);
    const withheldViews = serviceCertifiedViews(BASE_INPUT, withheldProjected.result.certified);
    assert.equal(withheldViews.result.type, "recommendation");
    assert.equal(withheldViews.result.conditionalAction, true);
    assert.equal(withheldViews.detail.type, "metrics");
    assert.deepEqual(withheldViews.detail.waitingLabel, { key: "detail.wait.withheld" });
  });

  test("bGuardUiInput enforces batchLimit 15, computeMinimumWait false, and claimable events", () => {
    const snapshot = makeSnapshot();
    const asOf = snapshot.asOf;
    const req = bGuardUiInput(BASE_INPUT, snapshot, asOf, undefined, "local");
    assert.equal(req.batchLimit, 15);
    assert.equal(req.computeMinimumWait, false);
    assert.equal(req.computeWaiting, true);
    assert.equal(req.riskSummary, true);
    assert.deepEqual(req.stock, [200, 50, 30]);
    assert.deepEqual(req.receivedEventIds, ["ev-claimable"]);
    assert.equal(req.forecastSource, "local");
  });

  test.each([true, false])("only preview renders a pending checkpoint (root=%s)", async (rootCandidate) => {
    const snapshot = makeSnapshot();
    const output = makeOutput();
    const renderCheckpoint = vi.fn();
    const parentHash = "f".repeat(64);
    let interrupt = false;
    const adapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request(_input, options) {
          assert.equal(options?.parentInputHash, parentHash);
          options?.onCurrent?.(makeOutput({ status: "incomplete", records: makeRecords(1) }));
          if (interrupt) throw new BGuardRuntimeError("deadline", "b_guard_deadline_exceeded");
          return { output, receipt: makeReceipt(output) };
        },
        async dispose() {},
      }),
    });

    vi.resetModules();
    vi.doMock("../lib/rootCandidate", () => ({ rootCandidate, adaptiveShell: true }));
    vi.doMock("./uiAdapter", () => ({ createBGuardUiAdapter: () => adapter }));
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    try {
      const { createElement } = await import("react");
      const { renderToStaticMarkup } = await import("react-dom/server");
      const { useServiceCertifiedSolver } = await import("./uiHook.ts");
      let solve!: ReturnType<typeof useServiceCertifiedSolver>["solveBestAvailable"];
      renderToStaticMarkup(createElement(SolverHarness, {
        useSolver: useServiceCertifiedSolver,
        capture: (value) => { solve = value; },
      }));
      const completed = await solve(BASE_INPUT, renderCheckpoint, parentHash);
      assert.equal(completed.kind, "service-certified");
      assert.equal(completed.result.certified.action?.kit, "blue");
      assert.equal(renderCheckpoint.mock.calls.length, rootCandidate ? 0 : 1);

      interrupt = true;
      const stopped = await solve(BASE_INPUT, renderCheckpoint, parentHash);
      assert.equal(stopped.kind, "service-certified");
      assert.equal(stopped.result.certified.interruption, "deadline");
      assert.equal(stopped.result.certified.final, false);
      assert.equal(renderCheckpoint.mock.calls.length, rootCandidate ? 0 : 2);
    } finally {
      await adapter.dispose();
      vi.unstubAllGlobals();
      vi.doUnmock("./uiAdapter");
      vi.doUnmock("../lib/rootCandidate");
      vi.resetModules();
    }
  });


  test("only an input reset rotates the session when cancelling a pending forecast", async () => {
    const snapshot = makeSnapshot();
    const output = makeOutput();
    const sessions: string[] = [];
    const adapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request(_input, options) {
          sessions.push(options.sessionId);
          return { output, receipt: makeReceipt(output) };
        },
        async dispose() {},
      }),
    });
    try {
      await adapter.solveBestAvailable(BASE_INPUT);
      const pending = adapter.solveBestAvailable(BASE_INPUT);
      adapter.cancelAttempt();
      await assert.rejects(pending, ServiceCertifiedCancelled);
      await adapter.solveBestAvailable(BASE_INPUT);
      adapter.invalidateSolve();
      await adapter.solveBestAvailable(BASE_INPUT);
      assert.equal(sessions.length, 3);
      assert.equal(sessions[0], sessions[1]);
      assert.notEqual(sessions[1], sessions[2]);
    } finally {
      await adapter.dispose();
    }
  });

  test("createBGuardUiAdapter forwards parentInputHash, emits checkpoint, and preserves checkpoint on interruption", async () => {
    const snapshot = makeSnapshot();
    let seenParentHash: string | undefined;
    let seenBatchLimit: number | undefined;
    const output = makeOutput();
    const adapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request(input, options) {
          seenParentHash = options?.parentInputHash;
          seenBatchLimit = input.batchLimit;
          options?.onCurrent?.(makeOutput({ status: "incomplete", records: makeRecords(1) }));
          return { output, receipt: makeReceipt(output) };
        },
        async dispose() {},
      }),
    });

    const checkpoints: boolean[] = [];
    const parentHash = "f".repeat(64);
    const outcome = await adapter.solveBestAvailable(
      BASE_INPUT,
      (res) => {
        checkpoints.push(res.certified?.final ?? true);
      },
      performance.now(),
      parentHash,
    );
    assert.equal(seenParentHash, parentHash);
    assert.equal(seenBatchLimit, 15);
    assert.deepEqual(checkpoints, [false]);
    assert.equal(outcome.result.certified.final, true);
    assert.equal(outcome.result.certified.action?.kit, "blue");

    // Interruption after onCurrent returns the preserved checkpoint with interruption metadata
    const interruptedAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request(_input, options) {
          options?.onCurrent?.(makeOutput({ status: "incomplete", records: makeRecords(1) }));
          throw new BGuardRuntimeError("deadline", "b_guard_deadline_exceeded");
        },
        async dispose() {},
      }),
    });
    const interrupted = await interruptedAdapter.solveBestAvailable(BASE_INPUT);
    assert.equal(interrupted.result.certified.final, false);
    assert.equal(interrupted.result.certified.interruption, "deadline");
    assert.equal(interrupted.result.certified.interruptionReason, "b_guard_deadline_exceeded");

    const validIncomplete = makeOutput({
      status: "incomplete",
      reason: "deadline",
      records: makeRecords(3),
      decision: {
        status: "unavailable",
        day: null,
        waitCertified: false,
        candidateDays: [],
        maxW: null,
        horizon: 2,
        reason: "deadline",
      },
      sourceCertificate: {
        algorithm: "joint-spectral-mixture-v3",
        streamKind: "prior-mixture",
        normalization: "subprobability",
        sourceKey: "src-k",
        projectionKey: "proj-k",
        cohortCount: 3,
        completedThrough: 2,
        days: [0, 1, 2].map((day) => ({
          day,
          prefixKey: `day-${day}`,
          window: [0, 0, 0] as [number, number, number],
          sourceL1Upper: 0,
        })),
      },
      prefixDecision: {
        scope: "prefix-only",
        horizon: 2,
        waitCertifiedOnPrefix: true,
        candidateDays: [1],
        maxW: { estimate: 0.03, lower: 0.02, upper: 0.04 },
        status: "wait_witnessed_on_prefix",
      },
    });

    // Valid prefix receipt retains stock-only action without promoting a wait day
    const validPrefixAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request() {
          return {
            output: validIncomplete,
            receipt: makeReceipt(validIncomplete, { interruption: "deadline", interruptionReason: "deadline" }),
          };
        },
        async dispose() {},
      }),
    });
    const validPrefix = await validPrefixAdapter.solveBestAvailable(BASE_INPUT);
    assert.equal(validPrefix.result.certified.final, true);
    assert.equal(validPrefix.result.certified.action?.kit, "blue");
    assert.equal(serviceCertifiedWaitDays(validPrefix.result.certified), undefined);
    const validPrefixViews = serviceCertifiedViews(BASE_INPUT, validPrefix.result.certified);
    assert.equal(validPrefixViews.result.type, "recommendation");
    assert.equal(validPrefixViews.result.stockOnlyAction, true);
    assert.equal(validPrefixViews.detail.type, "metrics");
    assert.equal(validPrefixViews.detail.recommendedWaitDays, undefined);
    assert.deepEqual(validPrefixViews.detail.waitingLabel, { key: "detail.wait.incomplete" });

    // Mismatched partial receipt (only reason !== interruptionReason differs) is rejected
    const badPartialAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request() {
          return {
            output: validIncomplete,
            receipt: makeReceipt(validIncomplete, { interruption: "deadline", interruptionReason: "other_reason" }),
          };
        },
        async dispose() {},
      }),
    });
    await assert.rejects(() => badPartialAdapter.solveBestAvailable(BASE_INPUT), /b_guard_partial_receipt_mismatch/);

    // In-flight invalidateSolve and dispose cancel with ServiceCertifiedCancelled
    let releaseInFlight: (() => void) | undefined;
    let markCancelEntered!: () => void;
    const cancelEntered = new Promise<void>((resolve) => {
      markCancelEntered = resolve;
    });
    const cancelAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        request(_input, options) {
          markCancelEntered();
          return new Promise((resolve, reject) => {
            releaseInFlight = () => resolve({ output, receipt: makeReceipt(output) });
            options?.signal?.addEventListener("abort", () => reject(new BGuardRuntimeError("aborted", "aborted")));
          });
        },
        async dispose() {},
      }),
    });
    const inFlight = cancelAdapter.solveBestAvailable(BASE_INPUT);
    await cancelEntered;
    cancelAdapter.invalidateSolve();
    await assert.rejects(inFlight, ServiceCertifiedCancelled);
    releaseInFlight?.();

    let markDisposeEntered!: () => void;
    const disposeEntered = new Promise<void>((resolve) => {
      markDisposeEntered = resolve;
    });
    const disposeAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        request(_input, options) {
          markDisposeEntered();
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new BGuardRuntimeError("aborted", "aborted")));
          });
        },
        async dispose() {},
      }),
    });
    const disposedRun = disposeAdapter.solveBestAvailable(BASE_INPUT);
    await disposeEntered;
    await disposeAdapter.dispose();
    await assert.rejects(disposedRun, ServiceCertifiedCancelled);

    await adapter.dispose();
    await interruptedAdapter.dispose();
    await validPrefixAdapter.dispose();
    await badPartialAdapter.dispose();
    await cancelAdapter.dispose();
  });

  test("createBGuardUiAdapter populates recommendedWaitAt from actual wait-day arrival and falls back to asOf", async () => {
    const baseSnapshot = makeSnapshot();
    const rule = baseSnapshot.rules[0]!;
    const snapshot: CertifiedSupplySnapshot = {
      ...baseSnapshot,
      events: [
        ...baseSnapshot.events,
        {
          id: "ev-day3-reset",
          gameDate: "2026-10-16",
          at: "2026-10-15T20:00:00.000Z",
          ruleId: rule.id,
          status: "confirmed",
          kind: "dispatch",
          refs: [{ lawId: "regular-box-v1", count: 1 }],
        },
        {
          id: "ev-day3-solo-off-reset",
          gameDate: "2026-10-16",
          at: "2026-10-16T02:00:00.000Z",
          ruleId: rule.id,
          status: "confirmed",
          kind: "solo",
          round: 44,
          refs: [{ lawId: "regular-box-v1", count: 1 }],
        },
        {
          id: "ev-day4-reset",
          gameDate: "2026-10-17",
          at: "2026-10-16T20:00:00.000Z",
          ruleId: rule.id,
          status: "confirmed",
          kind: "dispatch",
          refs: [{ lawId: "regular-box-v1", count: 1 }],
        },
      ],
    };

    const waitDay3Out = makeOutput({
      decision: {
        status: "wait",
        day: 3,
        waitCertified: true,
        candidateDays: [3],
        maxW: { estimate: 0.04, lower: 0.038, upper: 0.042 },
        horizon: 14,
        reason: null,
      },
    });
    const checkpointWaitAts: (string | undefined)[] = [];
    const arrivalAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => snapshot.asOf,
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request(_input, options) {
          options?.onCurrent?.(makeOutput({ status: "incomplete", records: makeRecords(1) }));
          return { output: waitDay3Out, receipt: makeReceipt(waitDay3Out) };
        },
        async dispose() {},
      }),
    });

    const arrivalOutcome = await arrivalAdapter.solveBestAvailable(BASE_INPUT, (cp) => {
      checkpointWaitAts.push(cp.certified ? presentedWait(cp.certified).waitAt : undefined);
    });
    assert.deepEqual(checkpointWaitAts, [undefined]);
    assert.equal(presentedWait(arrivalOutcome.result.certified).waitDay, 3);
    assert.equal(presentedWait(arrivalOutcome.result.certified).waitAt, "2026-10-16T02:00:00.000Z");
    const arrivalViews = serviceCertifiedViews(BASE_INPUT, arrivalOutcome.result.certified);
    assert.equal(arrivalViews.detail.type, "metrics");
    assert.equal(arrivalViews.detail.recommendedWaitDays, 3);
    assert.equal(arrivalViews.detail.recommendedWaitAt, "2026-10-16T02:00:00.000Z");

    // When a snapshot has no modeled event on the wait day, adapter still forwards asOf for game-day fallback
    const waitDay6Out = makeOutput({
      decision: {
        status: "wait",
        day: 6,
        waitCertified: true,
        candidateDays: [6],
        maxW: { estimate: 0.04, lower: 0.038, upper: 0.042 },
        horizon: 14,
        reason: null,
      },
    });
    const fallbackAdapter = createBGuardUiAdapter(undefined, {
      asOf: () => "2026-10-12T19:30:00.000Z", // 2026-10-13T04:30:00+09:00 (pre-05:00 KST, game day 2026-10-12)
      prepareForecast: async () => ({ snapshot, forecastSource: "local" }),
      createClient: () => ({
        async request() {
          return { output: waitDay6Out, receipt: makeReceipt(waitDay6Out) };
        },
        async dispose() {},
      }),
    });
    const fallbackOutcome = await fallbackAdapter.solveBestAvailable(BASE_INPUT);
    // 2026-10-12T05:00:00+09:00 (= 2026-10-11T20:00:00.000Z) + 6 game days = 2026-10-17T20:00:00.000Z
    assert.equal(presentedWait(fallbackOutcome.result.certified).waitAt, "2026-10-17T20:00:00.000Z");
    const fallbackViews = serviceCertifiedViews(BASE_INPUT, fallbackOutcome.result.certified);
    assert.equal(fallbackViews.detail.type, "metrics");
    assert.equal(fallbackViews.detail.recommendedWaitAt, "2026-10-17T20:00:00.000Z");

    await arrivalAdapter.dispose();
    await fallbackAdapter.dispose();
  });

  test("createBGuardUiAdapter end-to-end with real Node B-Guard Worker and bundled forecast", async () => {
    const dir = await mkdtemp(join(tmpdir(), "b-guard-ui-"));
    try {
      await esbuild({
        bundle: true,
        platform: "node",
        format: "esm",
        outExtension: { ".js": ".mjs" },
        outdir: dir,
        entryPoints: ["src/bGuard/nodeWorker.ts"],
        define: { "import.meta.env": JSON.stringify({ VITE_FORECAST_RUNTIME: "bundled" }) },
      });
      const workerUrl = pathToFileURL(join(dir, "nodeWorker.mjs"));
      const snapshot = await prepareCertifiedForecast();
      const adapter = createBGuardUiAdapter(undefined, {
        asOf: () => snapshot.asOf,
        prepareForecast: async () => ({ snapshot }),
        createClient: () => createNodeBGuardClient(workerUrl),
      });
      try {
        const input: SolverInput = {
          start: { grade: "SR", level: 10, exp: 0 },
          stock: { blue: 10, purple: 0, yellow: 0 },
        };
        const outcome = await adapter.solveBestAvailable(input);
        const certified = outcome.result.certified;
        assert.equal(certified.final, true);
        const rawOutput: unknown = certified.output;
        assert.ok(isBGuardOutput(rawOutput));
        assert.equal(rawOutput.profile.id, B_GUARD_PROFILE.id);
        assert.equal(rawOutput.current?.kit, "blue");
        assert.equal(rawOutput.current?.uses, 1);
        assert.equal(rawOutput.current?.h7Applied, false);
        assert.equal(certified.action?.kit, "blue");
        assert.equal(certified.action?.run.count, 1);
        const views = serviceCertifiedViews(input, certified);
        assert.equal(views.result.type, "recommendation");
        assert.equal(views.detail.type, "metrics");
        assert.match(views.detail.solverLabel, /B-Guard/);
      } finally {
        await adapter.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("early-certified D0 use_now and online early-stop wait both present as complete full-horizon results", async () => {
    const d0UseNow = makeOutput({
      records: makeRecords(1),
      earlyCertification: { kind: "p0_ceiling", certifiedThrough: 0 },
      decision: {
        status: "use_now",
        day: null,
        waitCertified: false,
        candidateDays: [],
        maxW: { estimate: -0.0025, lower: -0.0025, upper: 0.001 },
        horizon: 14,
        reason: null,
      },
    });
    const earlyWait = makeOutput({
      records: makeRecords(4),
      earlyCertification: { kind: "online_tail_bound", certifiedThrough: 3 },
      decision: {
        status: "wait",
        day: 2,
        waitCertified: true,
        candidateDays: [2],
        maxW: { estimate: 0.022, lower: 0.021, upper: 0.023 },
        horizon: 14,
        reason: null,
      },
    });

    vi.resetModules();
    vi.doMock("../lib/rootCandidate", () => ({
      rootCandidate: false,
      adaptiveShell: true,
      assertRootCandidateOrigin() {},
    }));
    try {
      const adaptive = await import("./uiPresentation.ts");
      const useNowOutcome = adaptive.projectBGuardResult(BASE_INPUT, d0UseNow, true, "2026-10-13T08:00:00.000Z");
      assert.equal(adaptive.bGuardWaitDays(useNowOutcome.result.certified, d0UseNow), undefined);
      const useNowViews = adaptive.bGuardViews(BASE_INPUT, useNowOutcome.result.certified, d0UseNow);
      assert.equal(useNowViews.result.type, "recommendation");
      assert.equal(useNowViews.detail.type, "metrics");
      assert.ok(useNowViews.detail.previewEvidence, "previewEvidence must populate under adaptiveShell");
      assert.equal(useNowViews.detail.previewEvidence.complete, true);
      assert.equal(useNowViews.detail.previewEvidence.lastDay, 14);

      const waitOutcome = adaptive.projectBGuardResult(BASE_INPUT, earlyWait, true, "2026-10-13T08:00:00.000Z");
      assert.equal(adaptive.bGuardWaitDays(waitOutcome.result.certified, earlyWait), 2);
      const waitViews = adaptive.bGuardViews(BASE_INPUT, waitOutcome.result.certified, earlyWait);
      assert.equal(waitViews.detail.type, "metrics");
      assert.equal(waitViews.detail.recommendedWaitDays, 2);
      assert.ok(waitViews.detail.previewEvidence, "previewEvidence must populate under adaptiveShell");
      assert.equal(waitViews.detail.previewEvidence.complete, true);
      assert.equal(waitViews.detail.previewEvidence.lastDay, 14);
      assert.deepEqual(waitViews.detail.previewEvidence.kitTiming, { kind: "singleDay" });

      const asOf = "2026-10-13T08:00:00.000Z";
      const nextAt = "2026-10-13T20:00:00.000Z";
      const review = (out: BGuardOutput, final = true, arrivals?: string[]) => {
        const result = adaptive.projectBGuardResult(BASE_INPUT, out, final, asOf, arrivals).result;
        const views = adaptive.bGuardViews(BASE_INPUT, result.certified, out);
        assert.equal(views.detail.type, "metrics");
        return views.detail.previewEvidence?.kitTiming;
      };
      const at = "2026-10-14T20:01:00.000Z";
      assert.deepEqual(review(earlyWait, true, [nextAt, at]), { kind: "singleDay", arrival: at });
      const choice: NonNullable<BGuardOutput["adaptive"]> = {
        mathematical: "unresolved", actionable: "unresolved", delta: { lower: -0.002, upper: 0.03 },
        nextAt, nextDay: 1, practicalBatchUses: 0, firstKit: null, practicalFirstKit: null,
      };
      const timing = (part: Partial<typeof choice>) => review(makeOutput({ adaptive: { ...choice, ...part } }));
      assert.equal(timing({})?.kind, "uncertain");
      assert.equal(timing({ mathematical: "wait", delta: { lower: 0.002, upper: 0.01 } })?.kind, "positive");
      const wait = { mathematical: "wait", actionable: "wait", delta: { lower: 0.01, upper: 0.02 } } as const;
      assert.deepEqual(timing(wait), { kind: "recheck", arrival: nextAt, delta: wait.delta });
      assert.equal(timing({ ...wait, nextAt: asOf })?.arrival, undefined);
      assert.equal(timing({ ...wait, nextAt: at })?.arrival, undefined);
      const small = { actionable: "no_material_wait", delta: { lower: -0.001, upper: 0.002 } } as const;
      assert.equal(timing(small)?.kind, "small");
      assert.equal(timing({ ...small, practicalFirstKit: "blue", practicalBatchUses: 1 })?.kind, "now");
      // Decimal formatting may round to 100%. Only a certified exact 1
      // and matching immediate batch justify the current-stock explanation.
      const finish = (p: typeof HALF, final = true) => {
        const { value } = makeCurrent();
        const current = makeCurrent({ value: { ...value, successP: p, display: { ...value.display, successP: 1 } } });
        return review(makeOutput({ current, adaptive: {
          ...choice, ...small, practicalFirstKit: "blue", practicalBatchUses: 1,
          mathematical: "use_now", delta: { lower: -0.001, upper: 0 },
        } }), final);
      };
      assert.equal(finish(toWire(q(1)))?.certainStock, true);
      assert.equal(finish(toWire(q(10n ** 28n - 1n, 10n ** 28n)))?.certainStock, undefined);
      assert.equal(finish(toWire(q(1)), false), undefined);
      assert.equal(timing({ ...small, mathematical: "use_now", delta: { lower: -0.01, upper: 0 } })?.kind, "noGain");
      assert.equal(review(makeOutput({ adaptive: choice }), false), undefined);
      assert.equal(review(makeOutput({ adaptive: choice, records: makeRecords(8) })), undefined);
      assert.equal(review(makeOutput({ adaptive: choice, status: "incomplete" })), undefined);
    } finally {
      vi.doUnmock("../lib/rootCandidate");
      vi.resetModules();
    }
  });

  test("Plan B adaptive UI distinguishes noBenefit, smallBenefit, noMaterialBenefit, benefitUncertain, exact nextAt wait, and conditional-progress for p0=0", () => {
    const nextAt = "2026-10-14T20:00:00.000Z";
    const noBenefitOut = makeOutput({
      records: makeRecords(1),
      earlyCertification: { kind: "adaptive_d0_bound", certifiedThrough: 0 },
      adaptive: {
        mathematical: "use_now",
        actionable: "no_material_wait",
        firstKit: "blue",
        practicalFirstKit: null,
        practicalBatchUses: 2,
        nextDay: 1,
        nextAt,
        delta: { lower: -0.005, upper: -0.001 },
      },
    });
    const noBenefitOutcome = projectBGuardResult(BASE_INPUT, noBenefitOut, true, "2026-10-13T08:00:00.000Z");
    const noBenefitViews = bGuardViews(BASE_INPUT, noBenefitOutcome.result.certified, noBenefitOut);
    assert.equal(noBenefitViews.result.type, "recommendation");
    assert.equal(noBenefitViews.result.conditionalAction, undefined);
    assert.equal(noBenefitViews.detail.type, "metrics");
    assert.deepEqual(noBenefitViews.detail.waitingLabel, { key: "detail.wait.noBenefit" });

    const smallBenefitOut = makeOutput({
      adaptive: {
        mathematical: "wait",
        actionable: "no_material_wait",
        firstKit: null,
        practicalFirstKit: "blue",
        practicalBatchUses: 2,
        nextDay: 1,
        nextAt,
        delta: { lower: 0.0005, upper: 0.002 },
      },
    });
    const smallBenefitOutcome = projectBGuardResult(BASE_INPUT, smallBenefitOut, true, "2026-10-13T08:00:00.000Z");
    const smallBenefitViews = bGuardViews(BASE_INPUT, smallBenefitOutcome.result.certified, smallBenefitOut);
    assert.equal(smallBenefitViews.detail.type, "metrics");
    assert.deepEqual(smallBenefitViews.detail.waitingLabel, { key: "detail.wait.smallBenefit" });

    const uncertainOut = makeOutput({
      adaptive: {
        mathematical: "unresolved",
        actionable: "unresolved",
        firstKit: null,
        practicalFirstKit: null,
        practicalBatchUses: 0,
        nextDay: 1,
        nextAt,
        delta: { lower: -0.001, upper: 0.004 },
      },
    });
    const uncertainOutcome = projectBGuardResult(BASE_INPUT, uncertainOut, true, "2026-10-13T08:00:00.000Z");
    const uncertainViews = bGuardViews(BASE_INPUT, uncertainOutcome.result.certified, uncertainOut);
    assert.equal(uncertainViews.result.type, "recommendation");
    assert.equal(uncertainViews.result.conditionalAction, true);
    assert.equal(uncertainViews.detail.type, "metrics");
    assert.deepEqual(uncertainViews.detail.waitingLabel, { key: "detail.wait.benefitUncertain" });

    const waitAdaptiveOut = makeOutput({
      records: makeRecords(3),
      earlyCertification: { kind: "online_tail_bound", certifiedThrough: 2 },
      decision: {
        status: "unresolved",
        day: null,
        waitCertified: false,
        candidateDays: [1, 2],
        maxW: { estimate: 0.01, lower: 0.004, upper: 0.02 },
        horizon: 14,
        reason: "argmax_day_unresolved",
      },
      adaptive: {
        mathematical: "wait",
        actionable: "wait",
        firstKit: null,
        practicalFirstKit: null,
        practicalBatchUses: 0,
        nextDay: 1,
        nextAt,
        delta: { lower: 0.015, upper: 0.05 },
      },
    });
    const waitOutcome = projectBGuardResult(BASE_INPUT, waitAdaptiveOut, true, "2026-10-13T08:00:00.000Z");
    assert.equal(bGuardWaitDays(waitOutcome.result.certified, waitAdaptiveOut), 1);
    assert.equal(bGuardWaitAt(waitOutcome.result.certified, waitAdaptiveOut), nextAt);
    const waitViews = bGuardViews(BASE_INPUT, waitOutcome.result.certified, waitAdaptiveOut);
    assert.equal(waitViews.detail.type, "metrics");
    assert.equal(waitViews.detail.recommendedWaitDays, 1);
    assert.equal(waitViews.detail.recommendedWaitAt, nextAt);
    assert.deepEqual(waitViews.detail.waitingLabel, { key: "detail.wait.nextSupply" });

    const preserveProgressOut = makeOutput({
      current: makeCurrent({
        status: "preserve",
        kit: null,
        optimalActionMask: 0,
        uses: 0,
        pieces: 0,
        value: {
          ...makeCurrent().value,
          successP: ZERO,
          expectedTotalConsumptionC: ZERO,
          depletionRiskD: ZERO,
          display: { successP: 0, expectedTotalConsumptionC: 0, depletionRiskD: 0 },
        },
      }),
      adaptive: {
        mathematical: "wait",
        actionable: "wait",
        firstKit: null,
        practicalFirstKit: null,
        practicalBatchUses: 0,
        nextDay: 1,
        nextAt,
        delta: { lower: 0.1, upper: 0.2 },
      },
    });
    const preserveOutcome = projectBGuardResult(BASE_INPUT, preserveProgressOut, true, "2026-10-13T08:00:00.000Z");
    const preserveViews = bGuardViews(BASE_INPUT, preserveOutcome.result.certified, preserveProgressOut);
    assert.equal(preserveViews.result.type, "recommendation");
    assert.equal(preserveViews.result.count, 1);
    assert.equal(preserveViews.result.conditionalAction, true);
    assert.equal(preserveViews.detail.type, "metrics");
    assert.equal(preserveViews.detail.recommendedWaitDays, 1);
  });

  test("B_GUARD_PROFILE exposes a valid 64-hex producer codeHash for production B-Stats outcome reporting", () => {
    assert.match(B_GUARD_PROFILE.codeHash, /^[a-f0-9]{64}$/);
    assert.equal(B_GUARD_PROFILE.codeHash, B_GUARD_NATIVE_PIN.sourceHash);
  });
});

describe("kit timing comparison", () => {
  const asOf = "2026-10-13T08:00:00.000Z";
  const at = (day: number) => new Date(Date.parse("2026-10-12T20:00:00.000Z") + day * 86400000).toISOString();
  const point = (p: number) => ({ lower: p, upper: p, estimate: p });
  const event = (day: number): CertifiedSupplyEvent => ({
    id: "dispatch-" + day, at: at(day), kind: "dispatch", gameDate: at(day).slice(0, 10), status: "confirmed",
    ruleId: "test", refs: [{ lawId: "dispatch-board-v1", count: 1 }],
  });
  function example() {
    const pointer = { statement: "test", signature: "test" };
    const snapshot: CertifiedSupplySnapshot = { ...makeSnapshot(), version: "certified-daily-v4",
      laws: CERTIFIED_SUPPLY_LAWS, events: [event(1)] };
    const input = bGuardUiInput(BASE_INPUT, snapshot, asOf, { pointer, artifact: { authorization: pointer, candidate: "test" } });
    input.previewJoint = { timedOff: null };
    const out = makeOutput({ adaptive: {
      mathematical: "unresolved", actionable: "unresolved", delta: { lower: -0.01, upper: 0.1 },
      nextAt: at(1), nextDay: 1, practicalBatchUses: 0, firstKit: null, practicalFirstKit: null,
    } });
    for (const row of out.records.slice(1)) {
      row.p = point(row.day < 4 ? 0.6 : 0.8);
      row.batchEvidence = { day: row.day, prefixKey: row.prefixKey, kit: "blue", uses: 1,
        mean: point(0.0011), mass: point(0), thresholdTicks: 0 };
    }
    const result = projectBGuardResult(BASE_INPUT, out, true, asOf).result.certified;
    const arrivals = [1, 2, 3, 4].map(d => ({ at: at(d), pieces: [1, 1, 1] as const, cumulative: [d, d, d] as const }));
    result.previewTimedSupply = { asOf, arrivals, conditional: true };
    return { input, out, result, arrivals, read: () => compareKitTiming(input, out, result) };
  }

  test("compares the same batch and same deadline, separately from immediate completion and wait score", () => {
    const { read, out, result } = example();
    const c = read();
    assert(c?.kind === "batch" && !c.solo);
    assert.equal(c.at, at(1));
    assert.equal(c.saved, 0.6);
    assert.equal(c.started, 0.6 - 0.0011);
    assert.equal(comparisonPercent(c.immediate), "1.20%");
    assert.equal(c.gapUpper, 0.0011);
    out.records[1]!.batchEvidence!.uses = 2;
    assert.equal(read(), undefined);
    out.records[1]!.batchEvidence!.uses = 1;
    result.action!.run.success = { grade: "R", level: 15, exp: 0 };
    const conversion = read();
    assert(conversion?.kind === "batch" && conversion.immediate === 0);
  });

  test("a matching Solo Raid day 3 uses day 7, and incomplete or shifted evidence cannot qualify", () => {
    const { read, input, arrivals } = example();
    const solo = [0, 1, 2, 3, 4].map(d => ({ ...event(d), kind: "solo" as const, round: 42, dayNumber: d + 3 }));
    input.snapshot.events = solo;
    const c = read();
    assert(c?.kind === "batch" && c.solo);
    assert.equal(c.at, at(4));
    assert.equal(c.started, 0.8 - 0.0011);
    arrivals[1]!.at = new Date(Date.parse(at(2)) - 1).toISOString();
    assert.equal(read(), undefined);
    arrivals[1]!.at = at(2);
    solo[3]!.round = 43;
    assert.equal(read(), undefined);
    solo[3]!.round = 42;
    solo.pop();
    assert.equal(read(), undefined);
  });

  test("a wait uses the last receipt of the first interval, never the adjusted score", () => {
    const { arrivals, read, out } = example();
    const first = "2026-10-13T09:00:00.000Z";
    arrivals.unshift({ ...arrivals[0]!, at: first });
    Object.assign(out.adaptive!, { mathematical: "wait", nextAt: first });
    const c = read();
    assert.deepEqual(c, { kind: "supply", at: at(1), current: 0.5, saved: 0.6, tinyGain: false });
    out.adaptive!.actionable = "wait";
    assert.deepEqual(read(), c);
    out.records[1]!.p.lower = 0.57;
    assert.equal(read(), undefined);
    out.records.length = 1;
    assert.equal(read(), undefined);
  });

  test("no estimate for use-now, exact certainty, stale, unverified or interrupted results", () => {
    const { result, out, read } = example();
    assert(read());
    result.retainedPhysical = true;
    assert.equal(read(), undefined);
    delete result.retainedPhysical;
    result.interruption = "deadline";
    assert.equal(read(), undefined);
    delete result.interruption;
    result.final = false;
    assert.equal(read(), undefined);
    result.final = true;
    out.adaptive!.actionable = "no_material_wait";
    assert.equal(read(), undefined);
    out.adaptive!.actionable = "unresolved";
    out.current!.value.successP = toWire(q(1));
    assert.equal(read(), undefined);
    assert.equal(comparisonPercent(0.9999999), ">99.99%");
    assert.equal(comparisonPercent(0.0000001), "<0.01%");
  });

  test("early WAIT projects only an admitted first dispatch and includes carry and weekly or shop rewards", () => {
    const { input, result, out } = example();
    Object.assign(input, { grade: "R", level: 11, exp: 0, stock: [6, 5, 71] });
    Object.assign(out.adaptive!, { mathematical: "wait", actionable: "wait" });
    out.current!.value.successP = toWire(q(21270119, 64000000));
    out.records.length = 1;
    out.records[0]!.p = point(21270119 / 64000000);
    out.earlyCertification = { kind: "adaptive_d0_bound", certifiedThrough: 0 };
    const tables = receiptTables();
    const read = () => compareKitTiming(input, out, result, tables, Infinity);
    const check = (expected: number) => {
      const estimate = read();
      assert(estimate?.kind === "supply" && Math.abs(estimate.saved - expected) < 1e-9);
    };
    check(0.3585605177675641);
    const extra: CertifiedSupplyEvent = { ...event(1), id: "weekly", kind: "weekly-kits",
      refs: [{ lawId: "deterministic:10,10,0", count: 1 }] };
    input.snapshot.events = [event(1), extra];
    check(0.42440399221138675);
    extra.kind = "shop";
    extra.refs = [{ lawId: "box-ii-v1", count: 5 }];
    check(0.39962447345930446);
    extra.refs = [{ lawId: "box-ii-v1", count: 6 }];
    assert.equal(read(), undefined);
    input.snapshot.events = [event(1)];
    input.snapshot.laws = [{ ...CERTIFIED_SUPPLY_LAWS[0]!, outcomes: [] }, ...CERTIFIED_SUPPLY_LAWS.slice(1)];
    assert.equal(read(), undefined);
  });
  test.each([false, true])("root retains the verified comparison without the supply table (stock first: %s)", async (stockFirst) => {
    vi.resetModules();
    vi.stubGlobal("__B_GUARD_COMPARISON__", true);
    vi.stubGlobal("__B_GUARD_RECEIPTS__", receiptTables());
    vi.doMock("../lib/rootCandidate", () => ({rootCandidate:true, adaptiveShell:true, assertRootCandidateOrigin() {}}));
    try {
      const { createBGuardUiAdapter } = await import("./uiAdapter.ts");
      const {bGuardViews}=await import("./uiPresentation.ts");
      const {input,out}=example();
      const snapshot=input.snapshot,publication=input.forecastPublication!;
      publication.pointer.statement='{"sequence":10}';
      let expired=false,missing=false,includeReference=true;
      const { B_CONDITIONAL_PROJECTION_POLICY } = await import("../../shared/publicSupplyReference.ts");
      const adapter=createBGuardUiAdapter(undefined,{
        ...(stockFirst ? { beforeComparison: async () => {} } : {}),
        asOf:()=>asOf,prepareForecast:async()=>({snapshot,publication,rootConditional:true}),
        readJoint:async(_snap,_pub,_signal,off)=>{
          assert.equal(off,null);
          if(missing)return null;
          return {
            snapshot, sequence: 10, until: performance.now() + 45_000, wallUntil: Date.now() + (expired ? -1 : 45_000),
            ...(includeReference ? {supplyReference: {
              publicationContentHash: "b".repeat(64), projectionPolicyVersion: B_CONDITIONAL_PROJECTION_POLICY,
              conditionalStatementHash: "c".repeat(64), gameDay: asOf.slice(0,10),
              slotStart: asOf, slotEnd: new Date(Date.parse(asOf) + 900000).toISOString(),
            }} : {}),
          };
        },
        createClient:()=>({
          request:async actual=>{
            assert.equal(actual.previewJoint?.timedOff,null);
            assert.equal(actual.computeWaiting,true);
            return {receipt:makeReceipt(out),output:out};
          },
          dispose:async()=>{},
        }),
      });
      const a = await  adapter.solveBestAvailable(BASE_INPUT);
      assert(a.result.certified.previewConditional);
      assert.equal(a.result.certified.previewTimedSupply,undefined);
      assert.equal(a.result.certified.timingComparison?.kind,'batch');
      assert.equal(bGuardViews(BASE_INPUT,a.result.certified,out).detail.previewEvidence?.kitTiming?.comparison?.kind,'batch');
      Object.assign(out.adaptive!,{mathematical:"wait",actionable:"wait",delta:{lower:0.001,upper:0.12}});
      const b = await  adapter.solveBestAvailable(BASE_INPUT);
      assert.equal(b.result.certified.previewTimedSupply, undefined);
      assert.equal(b.result.certified.timingComparison?.kind,"supply");
      assert.equal(bGuardViews(BASE_INPUT,b.result.certified,out).detail.previewEvidence?.kitTiming?.comparison?.kind,'supply');
      includeReference = false;
      assert.equal((await adapter.solveBestAvailable(BASE_INPUT)).result.certified.timingComparison, undefined);
      includeReference = true;
      expired=true;
      assert.equal((await adapter.solveBestAvailable(BASE_INPUT)).result.certified.timingComparison,undefined);
      missing=true;
      await assert.rejects(()=>adapter.solveBestAvailable(BASE_INPUT));
      await adapter.dispose();
    } finally { vi.doUnmock("../lib/rootCandidate");vi.unstubAllGlobals();vi.resetModules(); }
  });
});
