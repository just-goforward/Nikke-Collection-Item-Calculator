import {
  CAPS,
  EDGES,
  KIT_INDICES,
  type KitIndex,
  type StateId,
  TERMINAL,
  type Units,
} from "../certified/game.ts";

function worst(s: number, k: KitIndex): number {
  const [chance, great, normal] = EDGES[s as StateId][k];
  return chance === 1000 ? great : normal;
}

/** All-worst reachability. The ordered-domain invariant of certified/completion.ts
 * makes it sufficient to retain the furthest state for each spent-color tuple.
 * blue is the outer loop, so its previous layer fits in the same array. */
export function inventoryCertain(start: StateId, units: Units, check: () => void): boolean {
  if (start === TERMINAL || KIT_INDICES.some((k) => units[k] >= CAPS[start][k])) return true;
  const [blue, purple, yellow] = units;
  const stride = yellow + 1,
    best = new Uint16Array((purple + 1) * stride);
  for (let b = 0; b <= blue; b++) {
    check();
    for (let p = 0; p <= purple; p++) {
      for (let y = 0; y <= yellow; y++) {
        const j = p * stride + y;
        const to = Math.max(
          b ? worst(best[j]!, 0) : start,
          p ? worst(best[j - stride]!, 1) : start,
          y ? worst(best[j - 1]!, 2) : start,
        );
        if (to === TERMINAL) return true;
        best[j] = to;
      }
    }
  }
  return false;
}
