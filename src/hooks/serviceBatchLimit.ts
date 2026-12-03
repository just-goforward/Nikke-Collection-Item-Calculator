import { adaptiveShell } from "../lib/rootCandidate";

export const PREVIEW_N_MAX_BATCH_LIMIT = 15;
export const DEFAULT_BATCH_LIMIT = 10;

declare const __ISOLATED_ROOT_CANDIDATE__: boolean;

export function admittedBatchLimit(): number {
  const isolated = typeof __ISOLATED_ROOT_CANDIDATE__ !== "undefined" && __ISOLATED_ROOT_CANDIDATE__;
  return adaptiveShell && !isolated ? PREVIEW_N_MAX_BATCH_LIMIT : DEFAULT_BATCH_LIMIT;
}
