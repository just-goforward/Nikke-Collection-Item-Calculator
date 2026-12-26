import type { PreviewEvidence } from "../ui-types";

type SupplyProps = Parameters<typeof import("../components/PreviewSupply").default>[0];

/** Production uses the signed arrivals for timing, without the staging forecast table. */
export default function PreviewSupply(_props: SupplyProps): null {
  return null;
}

/** Current-stock evidence and conditional model diagnostics belong to staging. */
export function PreviewRunEvidence(_props: { evidence: PreviewEvidence }): null {
  return null;
}
