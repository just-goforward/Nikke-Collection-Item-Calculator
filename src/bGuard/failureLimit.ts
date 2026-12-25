import { EDGES, KIT_INDICES, TERMINAL, type StateId } from '../certified/game.ts';

// Weight a kit by its ordinary progress. Any positive weights would
// work, since this is a reverse traversal of the actual game graph.
const WEIGHT = [2,5,10] as const;

/** Maximum weight that could be spent without reaching the terminal.
 * A positive failure probability implies a path that exhausts the
 * available inventory and still hasn't finished. The same necessary
 * condition holds for a two-date loss: if all early rolls must finish,
 * choosing to keep rolling incurs zero loss even before the late kits.
 * Take a running maximum so that reverse DP can reuse zero-filled rows. */
export function failureWeightLimit(sid: number) {
  const limit = new Uint16Array(TERMINAL);
  let peak = 0;
  for (let s = TERMINAL-1; s >= sid; s--) {
    if (sid < 150 && s >= 150 && s < 300) continue;
    for (const k of KIT_INDICES) {
      const [p,g,n] = EDGES[s as StateId][k];
      if (p > 0 && g !== TERMINAL) peak = Math.max(peak, WEIGHT[k] + limit[g]!);
      if (p < 1000 && n !== TERMINAL) peak = Math.max(peak, WEIGHT[k] + limit[n]!);
    }
    limit[s] = peak;
  }
  return limit;
}
