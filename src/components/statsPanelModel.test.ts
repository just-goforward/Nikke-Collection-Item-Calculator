import { describe, expect, it } from "vitest";
import { makeDemoStats } from "../lib/demoStats";
import { statsViewFromApiStats } from "../lib/statsView";
import {
  type RateComparison,
  rateChartGeometry,
  rateComparison,
  SCALE_STEPS,
  sharedScale,
  visibleComparisons,
} from "./statsPanelModel";

function row(observedRate: number, low: number, high: number, expectedRate = 0.5): RateComparison {
  return { attempts: 100, expectedRate, interval: { high, low }, observedRate };
}

describe("shared comparison scale", () => {
  it("uses the smallest clean step that holds every observed rate and 95% endpoint", () => {
    // Wilson 95% for 5/10 is 23.66%–76.34%: 26.34 points from a 50% expectation.
    const wide = rateComparison({ attempts: 10, greatSuccesses: 5, greatSuccessRate: 0.5 }, 0.5);
    expect(sharedScale([row(0.5, 0.49, 0.51), wide])).toBe(30);
  });

  it("keeps an exact step boundary on that step", () => {
    expect(sharedScale([row(0.6, 0.45, 0.6)])).toBe(10);
    expect(sharedScale([row(0.7, 0.45, 0.6)])).toBe(20);
  });

  it("ignores rows without reports and reaches 100 for the widest gap", () => {
    expect(sharedScale([{ attempts: 0, expectedRate: 0.4, interval: null, observedRate: 0 }])).toBe(5);
    expect(sharedScale([row(1, 1, 1, 0)])).toBe(100);
  });

  it("places an observed rate equal to the expectation exactly on the center tick", () => {
    const geometry = rateChartGeometry(row(0.42, 0.4, 0.44, 0.42), 5);
    expect(geometry.dotPercent).toBe(50);
  });

  it("keeps every visible dot and whisker inside the chart", () => {
    const view = statsViewFromApiStats(makeDemoStats());
    if (view.type !== "stats") throw new Error("demo stats must render");
    const rows = visibleComparisons(view.stats);
    const scale = sharedScale(rows);
    expect(SCALE_STEPS).toContain(scale);
    for (const comparison of rows) {
      const geometry = rateChartGeometry(comparison, scale);
      expect(geometry.dotPercent).toBeGreaterThanOrEqual(0);
      expect(geometry.dotPercent).toBeLessThanOrEqual(100);
      expect(geometry.whiskerLeft).toBeGreaterThanOrEqual(0);
      expect(geometry.whiskerLeft + geometry.whiskerWidth).toBeLessThanOrEqual(100 + 1e-9);
    }
  });
});
