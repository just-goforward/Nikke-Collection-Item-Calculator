import { describe, expect, it } from "vitest";
import { wilsonInterval } from "./binomial";

const SAMPLE_SIZES = [1, 2, 3, 7, 10, 49, 333, 1000, 123_457];

describe("wilsonInterval", () => {
  it("pins the lower bound to exactly 0 when no Super Success was reported", () => {
    for (const attempts of SAMPLE_SIZES) expect(wilsonInterval(0, attempts).low).toBe(0);
  });

  it("pins the upper bound to exactly 1 when every attempt was a Super Success", () => {
    for (const attempts of SAMPLE_SIZES) expect(wilsonInterval(attempts, attempts).high).toBe(1);
  });

  it("matches the published Wilson 95% interval for 5 of 10", () => {
    const interval = wilsonInterval(5, 10);
    expect(interval.low).toBeCloseTo(0.2366, 4);
    expect(interval.high).toBeCloseTo(0.7634, 4);
  });

  it("returns an empty interval without attempts", () => {
    expect(wilsonInterval(0, 0)).toEqual({ high: 0, low: 0 });
  });
});
