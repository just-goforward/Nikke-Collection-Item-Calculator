import { GREAT_SUCCESS } from "../solver/domain";
import type { CollectionState, Kit } from "../types";

export function isGuaranteedSuccess(
  start: CollectionState,
  kit: Kit,
  noGreatSuccessProbability?: number,
): boolean {
  return (
    noGreatSuccessProbability === 0 ||
    Number(GREAT_SUCCESS[start.grade]?.[kit]?.[start.level] ?? 0) === 100
  );
}
