import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PreviewReader } from "../lib/previewCalendar";
import { watchPreviewPublication, type PublicationView } from "./watchPreviewPublication";

let reads = 0;
const reader: PreviewReader<string> = async () => ({ calendar: `read-${++reads}`, ttl: 20_000 });
const load = async () => reader;

beforeEach(() => {
  reads = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("watchPreviewPublication", () => {
  it("reads a collapsed panel once, stops polling, and resumes when opened", async () => {
    const views: PublicationView<string>[] = [];
    const watch = watchPreviewPublication(load, view => views.push(view), false);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(1);
    expect(views.at(-1)).toEqual({ status: "current", value: "read-1" });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(1);
    expect(views.at(-1)?.status).toBe("unavailable");

    watch.setOpen(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(2);
    expect(views.at(-1)).toEqual({ status: "current", value: "read-2" });
    watch();
  });

  it("keeps polling while open and stops when collapsed", async () => {
    const watch = watchPreviewPublication(load, () => {});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    const open = reads;
    expect(open).toBeGreaterThan(2);

    watch.setOpen(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toBe(open);
    watch();
  });
});
