import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n/locale";
import { enMessages } from "../i18n/messages.en";
import { koMessages } from "../i18n/messages.ko";
import type { Kit } from "../types";
import type { KitStat, SegmentStat, StatsPanelModel, StatsSummary, StatsView } from "../ui-types";
import StatsPanel from "./StatsPanel";
import StatsPanelBody from "./StatsPanelBody";

function kit(name: Kit, attempts: number, greatSuccesses: number, theory: number, pieces = attempts * 10): KitStat {
  return {
    kit: name,
    events: attempts,
    attempts,
    pieces,
    greatSuccesses,
    greatSuccessRate: attempts ? greatSuccesses / attempts : 0,
    theoreticalGreatSuccessRate: theory,
  };
}

function summary(events: number, attempts: number, greatSuccesses: number): StatsSummary {
  return {
    events,
    attempts,
    greatSuccesses,
    greatSuccessRate: attempts ? greatSuccesses / attempts : 0,
    todayEvents: 0,
    todayAttempts: 0,
    todayGreatSuccesses: 0,
    mostUsedKit: null,
    mostUsedKitPieces: 0,
  };
}

function segment(key: string, label: string, byKit: KitStat[]): SegmentStat {
  return {
    key,
    label,
    events: 0,
    attempts: 0,
    pieces: byKit.reduce((sum, item) => sum + item.pieces, 0),
    greatSuccesses: 0,
    greatSuccessRate: 0,
    theoreticalGreatSuccessRate: 0,
    averageAttempts: 0,
    byKit,
  };
}

// Overall 500/1000 vs 50%; blue 5/10 vs 50% (Wilson 23.66%–76.34%); purple and yellow unreported.
function model(overall = summary(100, 1000, 500)): StatsPanelModel {
  const byKit = [kit("blue", 10, 5, 0.5), kit("purple", 0, 0, 0.4), kit("yellow", 0, 0, 0.3)];
  return {
    windowDays: 0,
    summary: overall,
    byKit,
    cumulative: { summary: overall, byKit: [kit("blue", overall.attempts, overall.greatSuccesses, 0.5)] },
    levelKitStats: [],
    segmentStats: [
      segment("R:0", "R 0 → 5", [kit("blue", 0, 0, 0, 104_000), kit("purple", 0, 0, 0, 470)]),
      segment("SR:0", "SR 0 → 5", [kit("blue", 0, 0, 0, 0)]),
    ],
  };
}

function render(element: ReactElement, path = "/preview/") {
  vi.stubGlobal("window", { location: { pathname: path } });
  return renderToString(createElement(I18nProvider, null, element));
}

function body(view: StatsView, path?: string) {
  return render(createElement(StatsPanelBody, { onRetry() {}, view }), path);
}

afterEach(() => vi.unstubAllGlobals());

describe("Stats panel", () => {
  it("leads rows with reported then expected rates and marks unreported rows", () => {
    const html = body({ type: "stats", stats: model() });
    expect(html).toContain("제보 50.0% · 기대 50.0%");
    expect(html).toContain("95% 범위 23.7%~76.3% · 시도 10회");
    expect(html).toContain(koMessages["stats.noReports"]);
  });

  it("labels both ends of one shared scale wide enough for the widest 95% range", () => {
    const html = body({ type: "stats", stats: model() });
    expect(html).toContain("-30%p");
    expect(html).toContain("+30%p");
  });

  it("shows overall counts once with English singular and plural units", () => {
    const single = body({ type: "stats", stats: model(summary(1, 1, 1)) }, "/preview/en/");
    expect(single.split("1 report · 1 attempt · 1 Super Success").length - 1).toBe(1);
    const plural = body({ type: "stats", stats: model(summary(2, 2, 2)) }, "/preview/en/");
    expect(plural).toContain("2 reports · 2 attempts · 2 Super Successes");
    expect(plural).toContain("100 pieces used");
  });

  it("keeps the plain-language guidance visible with a collapsible explanation", () => {
    const html = body({ type: "stats", stats: model() }, "/preview/en/");
    expect(html).toContain(enMessages["stats.reportedOnly"]);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>How to read these numbers<\/summary>/);
    expect(html).toContain(enMessages["stats.howToReadExpected"]);
    expect(html).toContain(enMessages["stats.howToReadRange"]);
  });

  it("offers a kit breakdown disclosure only for segments with kit usage", () => {
    const html = body({ type: "stats", stats: model() });
    const trigger = html.match(/<button[^>]*aria-controls="([^"]+)"[^>]*aria-expanded="false"[^>]*>104,470개 · 키트별 보기/);
    expect(trigger).not.toBeNull();
    expect(html).toMatch(new RegExp(`<ul[^>]*hidden=""[^>]*id="${trigger?.[1]}"`));
    expect(html.match(/aria-expanded=/g)).toHaveLength(1);
  });

  it("keeps the last valid stats visible with an inline retry after a failed refresh", () => {
    const html = body({ type: "stats", stats: model(), refreshFailed: true });
    expect(html).toContain(koMessages["stats.refreshFailed"]);
    expect(html).toContain(koMessages["stats.retry"]);
    expect(html).toContain("제보 50.0% · 기대 50.0%");
  });

  it("badges sample data and shows the session receipt apart from the totals", () => {
    const sample = render(createElement(StatsPanel, {
      onRetry() {}, renderContent: false, view: { type: "stats", stats: model(), sample: true },
    }));
    expect(sample).toContain(koMessages["stats.sampleData"]);
    const live = render(createElement(StatsPanel, {
      onRetry() {}, renderContent: false, view: { type: "loading", message: { key: "stats.loading" }, receiptId: "event-1" },
    }));
    expect(live).not.toContain(koMessages["stats.sampleData"]);
    expect(live).toContain(koMessages["stats.receipt"]);
  });
});
