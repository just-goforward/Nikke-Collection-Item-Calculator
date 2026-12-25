import assert from "node:assert/strict";
import { add, eq, mul, ONE, sum, ZERO, type Q } from "../shared/certifiedRational.ts";
import { certifiedCohortWeights } from "../shared/certifiedSupply.ts";
import { getCertifiedLawDistribution, type ExactSupplyOutcome } from "../shared/certifiedSupplyLaws.ts";
import type { ReceiptTables } from "../src/bGuard/receiptProbability.ts";

// Keep the joint piece distribution, including the dependence between colours.
// Store a lower mass per outcome. The unallocated remainder bounds all truncation.
function compact(rows: readonly ExactSupplyOutcome[]): ReceiptTables["dispatch"] {
  assert(eq(sum(rows.map(r => r.mass)), ONE));
  return rows.map(({ pieces, mass }) => [...pieces, Number((mass.n << 40n) / mass.d)] as const);
}

/** Built from the same physical rules as the authenticated v4 receipts. */
export function receiptTables(): ReceiptTables {
  const priors = certifiedCohortWeights(undefined, "certified-daily-v4");
  const joint = new Map<string, { pieces: ExactSupplyOutcome["pieces"]; mass: Q }>();
  for (const cohort of [0, 1, 2, 3] as const) {
    for (const { pieces, mass } of getCertifiedLawDistribution({ lawId: "dispatch-board-v1", count: 1 }, cohort)) {
      const key = pieces.join(",");
      joint.set(key, { pieces, mass: add(joint.get(key)?.mass ?? ZERO, mul(priors[cohort]!, mass)) });
    }
  }
  return {
    dispatch: compact([...joint.values()]),
    shop: compact(getCertifiedLawDistribution({ lawId: "box-ii-v1", count: 5 }, 0)),
  };
}
