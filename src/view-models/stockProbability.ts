import type { WireQ } from "../../shared/certifiedRational";

/** Avoid rounding near-certainty into a guarantee (or a small chance into impossibility). */
export function stockProbability(p: WireQ): string {
  const n = BigInt(p.numerator),
    d = BigInt(p.denominator);
  if (n < 0n || n > d || d <= 0n) throw new Error("b_guard_stock_fraction");
  if (n === 0n) return "0%";
  if (n === d) return "100%";
  if (n * 10_000n < d) return "<0.01%";
  if (n * 10_000n > 9_999n * d) return ">99.99%";
  const points = (20_000n * n + d) / (2n * d);
  if (points % 100n === 0n) return `${points / 100n}%`;
  return `${points / 100n}.${(points % 100n).toString().padStart(2, "0")}%`;
}
