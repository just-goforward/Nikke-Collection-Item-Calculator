/**
 * Necessary stock limits for evaluating a Bellman grid rooted at sid with any
 * inventory <= maxU. At the last five-level milestone, or at sid if later,
 * experience starts afresh. Before s all rolls since there must be normal:
 * a great roll jumps directly to the next milestone. In units of 100 EXP the
 * counts consumed in that band therefore satisfy 2a + 5b + 10c = progress.
 *
 * Modulo 5 and 2 respectively, a = a0 + 5i and b = b0 + 2j. Consequently
 * i + j + c = groups. Ignoring all earlier spending and allowing even rolls
 * with zero normal probability can only enlarge the retained set. This filter
 * is inappropriate for a fresh supply that can enter at any intermediate s.
 */
export function bandSpend(sid: number, s: number) {
  const progress = Math.min(s - sid, s % (s < 150 ? 50 : 150));
  const blue = (3 * progress) % 5;
  const purple = progress % 2;
  return { blue, purple, groups: (progress - 2 * blue - 5 * purple) / 10 };
}

/** Largest yellow inventory that could remain given the other two balances.
 * blueFree and purpleFree are remaining spend capacity above the residues.
 * Negative results mean the entire row is unreachable.
 */
export function yellowLimit(groups: number, blueFree: number, purpleFree: number, maxYellow: number): number {
  return maxYellow - Math.max(0, groups - Math.floor(blueFree / 5) - Math.floor(purpleFree / 2));
}
