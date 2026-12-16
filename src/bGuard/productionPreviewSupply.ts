import type { PreviewEvidence } from "../ui-types";

export { default } from "../components/PreviewSupply";

/** Production B-Guard omits the preview current-stock and conditional model verification cards. */
export function PreviewRunEvidence(_props: { evidence: PreviewEvidence }): null {
  return null;
}
