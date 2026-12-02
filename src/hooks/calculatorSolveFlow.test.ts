import { describe, expect, it } from "vitest";
import type { SolverResult } from "./calculatorShared";
import { outcomeReadiness } from "./calculatorSolveFlow";

const certified = (final: boolean) => ({ certified: { final } }) as unknown as SolverResult;

describe("outcomeReadiness", () => {
  it("keeps O/X locked on a checkpoint until the final result owns the view", () => {
    expect(outcomeReadiness(certified(false), false, true)).toEqual({ status: "locked", reason: "checkpoint" });
    expect(outcomeReadiness(certified(true), false, true)).toEqual({ status: "ready" });
  });

  it("locks O/X while calculating or after another execution took ownership", () => {
    expect(outcomeReadiness(certified(true), true, true)).toEqual({ status: "locked", reason: "calculating" });
    expect(outcomeReadiness(certified(true), false, false)).toEqual({ status: "locked", reason: "superseded" });
  });
});
