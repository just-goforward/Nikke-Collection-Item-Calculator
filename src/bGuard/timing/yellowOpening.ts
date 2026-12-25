import type { Q } from '../../../shared/certifiedRational.ts';
import type { Triple } from '../../certified/types.ts';
import type { BGuardCurrent } from '../types.ts';
import type { StoppingUpperResult } from './stoppingUpper.ts';
import { yellowByPieces } from './yellow/yellowByPieces.ts';
import { yellowBands } from './yellow/yellowBands.ts';
import { p0 } from './yellow/model.ts';

/**
 * Called only after matching every physical rule and all 14 future epochs
 * to this admitted plan. The other requirement is the order
 * of the two weekly events. The check in verify.sh regenerates all thresholds
 * for every starting weekday and every incoming piece residue. It is a bound
 * on the first decision, never a recommendation to wait the full 14 days.
 */
export function yellowOpeningFloor(
  proof: Pick<StoppingUpperResult, 'weeklyAfterShop'>, sid: number, stock: Triple, priors: readonly Q[], current: BGuardCurrent,
): number | undefined {
  if (!proof.weeklyAfterShop || !Number.isInteger(sid) || sid < 100 || sid >= 150 ||
      stock[0] >= 10 || stock[1] >= 10 || stock[2] < 10 || stock[2] >= 100 ||
      !stock.every(v => Number.isSafeInteger(v) && v >= 0) ||
      priors.length !== 4 || !priors.every((p, i) => p.d === 7n && p.n === [1n, 2n, 3n, 1n][i])) return;
  const index = Math.floor(stock[2] / 10) - 1;
  const bound = yellowByPieces[stock[2] - 10], expected = p0[index];
  const preserve = index < 2;
  if (!bound || !expected || sid < bound[0] || bound[1] * 400 <= 2 ** 40 ||
      current.certification !== 'b_guard_exact_rational_v1' || current.h7Applied !== false ||
      current.status !== (preserve ? 'preserve' : 'use_certified') ||
      current.kit !== (preserve ? null : 'yellow') || current.optimalActionMask !== (preserve ? 0 : 4) ||
      current.uses !== Number(!preserve) || current.pieces !== 10 * current.uses ||
      current.value.successP.numerator !== expected[0] || current.value.successP.denominator !== expected[1]) return;
  return bound[1] / 2 ** 40;
}

/** The original per-piece gate remains mandatory. Within a bucket of two
 * state IDs and five yellow counts, the packed endpoints are rounded outwards.
 * Both unpacked scores are dyadic, as is the original per-piece floor. */
export function yellowOpeningInterval(
  ...args: Parameters<typeof yellowOpeningFloor>
): { lower: number; upper: number } | undefined {
  const floor = yellowOpeningFloor(...args);
  if (floor === undefined) return;
  const [,sid,stock] = args;
  const slot = Math.floor((sid - 100) / 2) * 18 + Math.floor((stock[2] - 10) / 5);
  const code = yellowBands[slot];
  if (!code || !Number.isSafeInteger(code) || code < 0 || code > 0xffffffff) return;
  const lower = Math.max(floor, (code >>> 16) / 2 ** 19);
  const upper = (code & 65535) / 2 ** 19;
  if (lower > upper) return;
  return { lower, upper };
}
