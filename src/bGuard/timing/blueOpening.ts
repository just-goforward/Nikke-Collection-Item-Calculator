import { GAME_DAY_MS } from '../../../shared/gameDay.ts';
import { openingCalendarAtStart, type StoppingUpperInput } from './stoppingUpper.ts';
import type { BGuardCurrent, BGuardEarlyCertification } from '../types.ts';
import { blueThresholds } from './blue/thresholds.ts';

/**
 * Internal comparison for one forced blue use. Call only inside a validated
 * H14 admission, after attaching D0 evidence for this exact request.
 * It never authenticates a source or replaces the current D0 certificate.
 */
export function blueOpeningInterval(
  evidence: StoppingUpperInput, current: BGuardCurrent, horizon: number,
  early: BGuardEarlyCertification | undefined,
): { lower: 0; upper: number } | undefined {
  const { sid, stock, priors, plan, records } = evidence;
  if (horizon !== 14 || GAME_DAY_MS !== 86_400_000 ||
      (sid !== 0 && sid !== 150) || stock.length !== 3 ||
      ![0, 1, 2].every(i => Number.isSafeInteger(stock[i]) && stock[i]! >= 0) ||
      stock[0] < 10 || stock[0] >= 20 || stock[1] >= 10 || stock[2] >= 10 ||
      priors?.length !== 4 || ![1n, 2n, 3n, 1n].every((n,i) => priors[i]?.d === 7n && priors[i]?.n === n) ||
      current.certification !== 'b_guard_exact_rational_v1' || current.h7Applied !== false ||
      current.status !== 'preserve' || current.kit !== null || current.optimalActionMask !== 0 ||
      current.uses !== 0 || current.pieces !== 0 || current.value.successP.numerator !== '0' ||
      current.value.successP.denominator !== '1') return;
  if (early !== undefined) {
    if (early.kind !== 'adaptive_d0_bound' || early.certifiedThrough !== 0 || records.length !== 1) return;
  } else if (!plan.spectralCertified || records.length !== 15) return;
  for (let day = 0; day < records.length; day++) {
    const row = records[day];
    if (!row || row.day !== day || row.prefixKey !== plan.dates[day]?.prefixKey ||
        !(row.p.upper >= 0 && row.p.upper <= 1)) return;
  }
  const dates = openingCalendarAtStart({ ...evidence, records: [records[0]!] });
  if (!dates || dates.shopDay < 1 || dates.shopDay > 7) return;
  const key = (sid === 0 ? 0 : 70) + (dates.shopDay - 1) * 10 + stock[2];
  const ticks = blueThresholds[key];
  if (!ticks || !Number.isSafeInteger(ticks) || ticks <= 0 || ticks * 400 > 2 ** 30) return;
  return { lower: 0, upper: ticks / 2 ** 30 };
}
