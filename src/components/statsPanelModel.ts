import { type WilsonInterval, wilsonInterval } from "../lib/stats/binomial";
import type { KitStat, StatsPanelModel } from "../ui-types";

type RateSource = Pick<KitStat, "attempts" | "greatSuccesses" | "greatSuccessRate"> & {
  theoreticalGreatSuccessRate?: number;
};

export type RateComparison = {
  attempts: number;
  expectedRate: number;
  interval: WilsonInterval | null;
  observedRate: number;
};

export type RateChartGeometry = {
  dotPercent: number;
  whiskerLeft: number;
  whiskerWidth: number;
};

export const SCALE_STEPS = [5, 10, 15, 20, 25, 30, 40, 50, 75, 100] as const;

export function weightedTheoryRate(rows: KitStat[] = []) {
  const attempts = rows.reduce((sum, item) => sum + Number(item.attempts || 0), 0);
  if (!attempts) return 0;
  return (
    rows.reduce(
      (sum, item) =>
        sum + Number(item.theoreticalGreatSuccessRate || 0) * Number(item.attempts || 0),
      0,
    ) / attempts
  );
}

export function normalizeSegmentLabel(label: string) {
  const text = String(label || "");
  const match = text.match(/^(R|SR)\s*(\d+)\D+(\d+)$/);
  if (match) return `${match[1]} ${match[2]} → ${match[3]}`;
  return text.replace(/->/g, "→").replace(/\s*→\s*/g, " → ");
}

export function rateComparison(source: RateSource, expectedRate?: number): RateComparison {
  const attempts = Math.max(0, Number(source.attempts || 0));
  return {
    attempts,
    expectedRate: expectedRate ?? Number(source.theoreticalGreatSuccessRate || 0),
    interval: attempts > 0 ? wilsonInterval(Number(source.greatSuccesses || 0), attempts) : null,
    observedRate: Number(source.greatSuccessRate || 0),
  };
}

export function overallComparison(stats: StatsPanelModel): RateComparison | null {
  const summary = stats.cumulative?.summary;
  if (!summary) return null;
  const byKit = Array.isArray(stats.cumulative.byKit) ? stats.cumulative.byKit : [];
  return rateComparison(summary, weightedTheoryRate(byKit));
}

export function visibleComparisons(stats: StatsPanelModel): RateComparison[] {
  const overall = overallComparison(stats);
  return [
    ...(overall ? [overall] : []),
    ...(Array.isArray(stats.byKit) ? stats.byKit : []).map((item) => rateComparison(item)),
    ...(Array.isArray(stats.segmentStats) ? stats.segmentStats : []).map((item) =>
      rateComparison(item),
    ),
  ];
}

const SCALE_EPSILON = 1e-9;

/** One symmetric percentage-point half-width that fits every observed rate and 95% endpoint. */
export function sharedScale(rows: RateComparison[]): number {
  const distance = rows.reduce((largest, row) => {
    if (!row.interval) return largest;
    return Math.max(
      largest,
      ...[row.observedRate, row.interval.low, row.interval.high].map(
        (rate) => Math.abs(rate - row.expectedRate) * 100,
      ),
    );
  }, 0);
  return SCALE_STEPS.find((step) => step + SCALE_EPSILON >= distance) ?? 100;
}

function chartPosition(rate: number, expectedRate: number, scale: number) {
  return 50 + (((rate - expectedRate) * 100) / scale) * 50;
}

export function rateChartGeometry(row: RateComparison, scale: number): RateChartGeometry {
  const dotPercent = chartPosition(row.observedRate, row.expectedRate, scale);
  const whiskerLeft = row.interval
    ? chartPosition(row.interval.low, row.expectedRate, scale)
    : dotPercent;
  const whiskerRight = row.interval
    ? chartPosition(row.interval.high, row.expectedRate, scale)
    : dotPercent;
  return { dotPercent, whiskerLeft, whiskerWidth: whiskerRight - whiskerLeft };
}
