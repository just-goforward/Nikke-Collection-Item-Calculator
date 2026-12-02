import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n/locale";
import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonResult } from "../serviceH14/previewComparisonTypes";
import PreviewPolicyComparison, { createComparisonSession, PreviewComparisonReport, type ComparisonState } from "./PreviewPolicyComparison";

const context = { asOf: "2026-12-01T00:00:00.000Z", mode: "timed" } as unknown as PreviewComparisonContext;
const allowed: PreviewComparisonOptions = { stopPolicy: "allowed", recourseEpsilon: "0" };
const strict: PreviewComparisonOptions = { stopPolicy: "only-when-no-action", recourseEpsilon: "1/400" };

const result = (overrides: Partial<PreviewComparisonResult> = {}): PreviewComparisonResult => ({
  contextKey: "k", forecastRevision: "rev-7", mode: "timed", asOf: "2026-12-01T00:00:00.000Z",
  raidClock: { round: 3, cutoffAt: "2026-12-03T14:59:00.000Z", preCutoffEpochs: 2, gRaid: [1, 2, 3] },
  stopPolicy: "allowed", recourseEpsilon: "0",
  batch: {
    scope: "current-stock-exact", elapsedMs: 4,
    cap10: { cap: 10, action: { kind: "use", kit: "blue", count: 10 }, p15: 0.5, expectedPieces: 100, confirmations: 2, wastedExp: 0 },
    nMax: { cap: "n_max", action: { kind: "use", kit: "blue", count: 13 }, p15: 0.52, expectedPieces: 130, confirmations: 1, wastedExp: 40 },
  },
  recourse: {
    available: true, scope: "first-epoch-exact", certifiedFullTree: false, nextReceiptAt: "2026-12-02T00:00:00.000Z",
    firstReceiptCount: 1, mathematical: "wait", actionable: "wait", nowP: 1, waitP: 1, nowB: 3, waitB: 4, nowC: 50, waitC: 40,
    economicOnlyWait: true, stateCount: 10, cacheHit: false, elapsedMs: 5,
  },
  m2: { available: true, scope: "single-stage-log-residual", certifiedFullTree: false, action: { kind: "wait" },
    p15: 0.4, expectedLoss: 0.2, expectedPieces: 90, yellowDepletion: 0.1, elapsedMs: 6 },
  saa: { available: true, scope: "sampled-saa", certifiedFullTree: false, action: { kind: "stop" }, transitions: 12, elapsedMs: 7 },
  cem: { available: false, reason: "cem_budget" },
  cache: { recourseHit: false, v4SupplyHit: true },
  totalElapsedMs: 22,
  ...overrides,
});

const render = (element: ReturnType<typeof createElement>) => renderToString(createElement(I18nProvider, null, element));
const section = (html: string, testId: string) => {
  const start = html.indexOf(`data-testid="${testId}"`);
  return html.slice(start, html.indexOf("</section>", start));
};
const scopes = (html: string) => [...html.matchAll(/data-scope="([^"]+)"/g)].map(match => match[1]);

function deferred() {
  let resolve!: (value: PreviewComparisonResult) => void;
  const promise = new Promise<PreviewComparisonResult>(done => { resolve = done; });
  return { promise, resolve };
}

describe("PreviewPolicyComparison", () => {
  it("renders collapsed and never runs the comparison on render", () => {
    const run = vi.fn();
    const html = render(createElement(PreviewPolicyComparison, { context, runComparison: run }));
    expect(html).toContain("<details");
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(run).not.toHaveBeenCalled();
  });

  it("labels every comparison row with its certification scope and keeps it separate from the default recommendation", () => {
    const panel = render(createElement(PreviewPolicyComparison, { context, runComparison: vi.fn() }));
    expect(panel).toContain("Candidate 1");
    const html = render(createElement(PreviewComparisonReport, { result: result() }));
    expect(scopes(section(html, "preview-comparison-batch"))).toEqual(["currentExact", "currentExact"]);
    expect(scopes(section(html, "preview-comparison-recourse"))).toEqual(["firstEpoch", "firstEpoch"]);
    expect(scopes(section(html, "preview-comparison-m2"))).toEqual(["singleStage"]);
    expect(scopes(section(html, "preview-comparison-reactive"))).toEqual(["sampled", "sampled"]);
    for (const label of ["현재 재고 정확", "1-에폭 정확 · 전체 경로 미인증", "단일 단계 근사", "표본/파라미터 근사"])
      expect(html).toContain(label);
    expect(html).toContain('data-testid="preview-comparison-economic-wait"');
    expect(section(html, "preview-comparison-reactive")).toContain("cem_budget");
    expect(section(html, "preview-comparison-provenance")).toContain("rev-7");
  });

  it("keeps an unavailable recourse row scoped and omits the economic wait badge", () => {
    const html = render(createElement(PreviewComparisonReport, {
      result: result({ recourse: { available: false, reason: "recourse_unavailable" } }),
    }));
    expect(scopes(section(html, "preview-comparison-recourse"))).toEqual(["firstEpoch"]);
    expect(html).not.toContain("preview-comparison-economic-wait");
  });

  it("labels an equal-probability economic wait without claiming P=1", () => {
    const base = result().recourse;
    if (!base.available) throw new Error("fixture");
    const html = render(createElement(PreviewComparisonReport, {
      result: result({ recourse: { ...base, nowP: 0.4, waitP: 0.4, economicOnlyWait: true } }),
    }));
    expect(html).toContain("동일 확률 경제적 대기");
    expect(html).not.toContain("P=1 경제적 대기");
  });

  it("marks an estimated cutoff, a conditional-scoped raid clock and a capped CEM run", () => {
    const html = render(createElement(PreviewComparisonReport, { result: result({
      raidClock: { round: 3, cutoffAt: "2026-12-03T14:59:00.000Z", cutoffStatus: "estimated", scopedConditional: true,
        preCutoffEpochs: 2, gRaid: [1, 2, 3] },
      cem: { available: true, scope: "parameterized-cem", certifiedFullTree: false, action: { kind: "wait" },
        transitions: 8, capped: true, completedGenerations: 25, elapsedMs: 9 },
    }) }));
    expect(html).toContain('data-cutoff-status="estimated"');
    expect(html).toContain('data-testid="preview-comparison-scoped-conditional"');
    const generations = /data-testid="preview-comparison-generations">([^<]*(?:<!-- -->[^<]*)*)</.exec(html)?.[1] ?? "";
    expect(generations).toContain("25");
    expect(generations).toContain("세대 상한 도달");
    expect(html).not.toContain("preview-comparison-legacy-d0");
  });

  it("states that future-supply axes are withheld in D0-only mode while keeping their scopes", () => {
    const html = render(createElement(PreviewComparisonReport, { result: result({
      mode: "legacy-d0", raidClock: null,
      recourse: { available: false, reason: "legacy_d0" },
      m2: { available: false, reason: "legacy_d0" },
    }) }));
    expect(html).toContain('data-testid="preview-comparison-legacy-d0"');
    expect(scopes(section(html, "preview-comparison-recourse"))).toEqual(["firstEpoch"]);
    expect(scopes(section(html, "preview-comparison-m2"))).toEqual(["singleStage"]);
    expect(html).not.toContain("preview-comparison-cutoff-status");
  });

  it("renders B-2 multi-epoch outer bound and RB-endpoint/fixed-J1 reactive rows with explicit scopes", () => {
    const html = render(createElement(PreviewComparisonReport, { result: result({
      adaptiveWait: {
        available: true, scope: "multi-epoch-outer-bound", certifiedFullTree: false,
        method: "marginalExtremalV1", deltaLower: 0.09, deltaUpper: 0.1,
        mathematical: "wait", practical: "wait", actionable: "wait",
        roundingAllowance: 1e-9, omittedMass: 0, endpointCells: 1200, epochsUsed: 10, elapsedMs: 12,
      },
      saaRb: { available: true, scope: "sampled-saa", certifiedFullTree: false, action: { kind: "wait" },
        transitions: 18, endpointCells: 2400, selectedFollowUpEpoch: 2, elapsedMs: 4 },
      cemFixed: { available: true, scope: "parameterized-cem", certifiedFullTree: false,
        action: { kind: "use", kit: "blue", count: 1 }, transitions: 40, capped: false, completedGenerations: 2, elapsedMs: 8 },
    }) }));
    expect(scopes(section(html, "preview-comparison-recourse"))).toEqual(["firstEpoch", "firstEpoch", "multiEpochBound"]);
    expect(scopes(section(html, "preview-comparison-reactive"))).toEqual(["sampled", "sampled", "sampled", "sampled"]);
    expect(html).toContain("다중 에폭 외측 상·하한 · 정확점 미인증");
    expect(html).toContain("SAA (RB-endpoint)");
    expect(html).toContain("CEM (fixed-J1)");
  });

  it("reruns with changed toggles and publishes only the latest run", async () => {
    const runs: { options: PreviewComparisonOptions; signal: AbortSignal; job: ReturnType<typeof deferred> }[] = [];
    const states: ComparisonState[] = [];
    const session = createComparisonSession((_context, options, signal) => {
      const job = deferred();
      runs.push({ options, signal, job });
      return job.promise;
    }, state => states.push(state));
    session.run(context, allowed);
    session.run(context, strict);
    expect(runs.map(run => run.options)).toEqual([allowed, strict]);
    expect(runs[0]!.signal.aborted).toBe(true);
    const latest = result({ stopPolicy: "only-when-no-action", recourseEpsilon: "1/400" });
    runs[0]!.job.resolve(result());
    runs[1]!.job.resolve(latest);
    await Promise.resolve();
    await Promise.resolve();
    expect(states.at(-1)).toEqual({ status: "done", options: strict, result: latest });
    expect(states.filter(state => state.status === "done")).toHaveLength(1);
  });

  it("aborts and clears a pending run when the context resets", async () => {
    let signal: AbortSignal | undefined;
    const job = deferred();
    const states: ComparisonState[] = [];
    const session = createComparisonSession((_context, _options, runSignal) => {
      signal = runSignal;
      return job.promise;
    }, state => states.push(state));
    session.run(context, allowed);
    session.clear();
    job.resolve(result());
    await Promise.resolve();
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    expect(states).toEqual([{ status: "running", options: allowed }, { status: "idle" }]);
  });
});
