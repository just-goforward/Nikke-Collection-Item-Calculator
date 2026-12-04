import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n/locale";
import type { PreviewComparisonContext, PreviewComparisonOptions, PreviewComparisonResult } from "../serviceH14/previewComparisonTypes";
import PreviewPolicyComparison, {
  createComparisonSession, PreviewComparisonReport, withHeldBoxes, withHorizon, type ComparisonState,
} from "./PreviewPolicyComparison";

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

  it("renders H28 horizon gap and kit box controls inside the collapsed panel without running", () => {
    const run = vi.fn();
    const html = render(createElement(PreviewPolicyComparison, { context, runComparison: run }));
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    const controls = section(html.replace(/<\/fieldset>/g, "</section>"), "preview-comparison-horizon-controls");
    expect(controls).toContain("지평선 갭 (B-2 · H14/H28/H56 &amp; 키트 상자)");
    const checked = [...controls.matchAll(/<input type="radio"[^>]*>/g)].filter(([input]) => input.includes("checked"));
    expect(checked.map(([input]) => /value="([^"]+)"/.exec(input)?.[1])).toEqual(["28"]);
    for (const key of ["regular", "boxII"]) {
      const input = new RegExp(`<input[^>]*data-testid="preview-comparison-held-${key}"[^>]*>`).exec(controls)?.[0] ?? "";
      expect(input).toContain('value="0"');
      expect(input).not.toContain("disabled");
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("omits horizon gap and held boxes when off and clamps held box counts to 0..99", () => {
    const h28: PreviewComparisonOptions = { ...allowed, horizonGap: { enabled: true, horizonDays: 28, mode: "auto", sampleBudget: 512 } };
    const boxed = withHeldBoxes(h28, { regular: 150, boxII: -3 });
    expect(boxed.heldBoxes).toEqual({ regular: 99, boxII: 0 });
    expect(withHeldBoxes(h28, { regular: Number.NaN, boxII: 0 })).toEqual(h28);
    expect(withHeldBoxes(boxed, { regular: 0, boxII: 0 })).toEqual(h28);
    expect(withHorizon(boxed, "off")).toEqual(allowed);
    expect(withHorizon(boxed, 14)).toEqual({ ...boxed, horizonGap: { ...h28.horizonGap, horizonDays: 14 } });
    expect(withHorizon(allowed, 56).horizonGap).toEqual({ enabled: true, horizonDays: 56, mode: "auto", sampleBudget: 512 });
  });

  it("renders statistical multi-action horizon gap rows distinct from rigorous tolerance", () => {
    const stat = (status: "statistical_within_tolerance" | "within_tolerance") => render(createElement(PreviewComparisonReport, { result: result({
      horizonGap: {
        available: true, certifiedFullTree: false, clockContract: "fixedFailureClockV1", modeUsed: "statistical",
        status, bestAction: "USE(0)",
        actions: {
          WAIT: { interval: [0.4, 0.45], lower: 0.4, upper: 0.45, reachCost: [10, 12], evidence: "statistical" },
          "USE(0)": { interval: [0.5, 0.55], lower: 0.5, upper: 0.55, reachCost: [8, 9], evidence: "statistical" },
          "USE(2)": { interval: [0.3, 0.35], lower: 0.3, upper: 0.35, reachCost: [14, 15], evidence: "rigorous" },
        },
        gap: [-0.15, -0.05], samples: 512, work: 9000, memoRows: 40, omittedMass: 0.001, elapsedMs: 33,
      },
    }) }));
    const html = section(stat("statistical_within_tolerance"), "preview-comparison-horizon-gap");
    expect(scopes(html)).toEqual(["horizonGap", "horizonGap", "horizonGap", "horizonGap"]);
    expect(html).toContain("다중 에폭 지평선 갭 · 고정 실패 시계 · 전체 경로 미인증");
    expect(html).toContain('data-evidence="statistical"');
    expect(html).toContain("허용 오차 이내 (통계)");
    expect(html).toContain("[0.5000, 0.5500]");
    expect(html).toContain("[8.0000, 9.0000]");
    expect(html).toContain("[-0.1500, -0.0500]");
    const rigorous = section(stat("within_tolerance"), "preview-comparison-horizon-gap");
    expect(rigorous).toContain('data-evidence="rigorous"');
    expect(rigorous).toContain("허용 오차 이내 (엄밀)");
    expect(rigorous).not.toContain("허용 오차 이내 (통계)");
  });

  it("summarizes open-boxes-first with exact post-opening reach versus mean plug-in reach", () => {
    const html = section(render(createElement(PreviewComparisonReport, { result: result({
      horizonGap: {
        available: true, certifiedFullTree: false, clockContract: "fixedFailureClockV1", modeUsed: "rigorous",
        status: "open_boxes_first", bestAction: "OPEN_BOXES_FIRST", actions: {}, gap: null,
        samples: 0, work: 120, memoRows: 3, omittedMass: 0, elapsedMs: 5,
        expectedOptimalReach: 1, meanPlugInReach: 0, actionDistribution: { WAIT: 0.25, "USE(1)": 0.75 },
      },
    }) })), "preview-comparison-horizon-gap");
    expect(html).toContain('data-status="open_boxes_first"');
    expect(html).toContain("상자 먼저 열기");
    expect(/data-testid="preview-comparison-horizon-optimal-reach">([^<]*)</.exec(html)?.[1]).toMatch(/^100/);
    expect(/data-testid="preview-comparison-horizon-plug-in-reach">([^<]*)</.exec(html)?.[1]).toMatch(/^0/);
    expect(html).toContain("개봉 후 조건부 행동 분포");
    expect(html).toMatch(/75(\.00)?%/);
    expect(html).not.toContain("preview-comparison-horizon-actions");
    expect(html).not.toContain("preview-comparison-horizon-gap-interval");
    expect(scopes(html)).toEqual(["horizonGap"]);
  });

  it("keeps an unavailable horizon gap row scoped", () => {
    const html = section(render(createElement(PreviewComparisonReport, {
      result: result({ horizonGap: { available: false, reason: "horizon_supply_unavailable" } }),
    })), "preview-comparison-horizon-gap");
    expect(scopes(html)).toEqual(["horizonGap"]);
    expect(html).toContain("<code>horizon_supply_unavailable</code>");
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

  it("starts one comparison for held-box digits typed in quick succession", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn((_context: PreviewComparisonContext, _options: PreviewComparisonOptions) => deferred().promise);
      const session = createComparisonSession(run, () => {});
      const boxed = (regular: number): PreviewComparisonOptions => ({ ...allowed, heldBoxes: { regular, boxII: 0 } });
      session.schedule(context, boxed(1), 250);
      vi.advanceTimersByTime(200);
      session.schedule(context, boxed(12), 250);
      vi.advanceTimersByTime(249);
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run.mock.calls.map(([, options]) => options)).toEqual([boxed(12)]);
      session.schedule(context, boxed(5), 250);
      session.clear();
      vi.runAllTimers();
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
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
