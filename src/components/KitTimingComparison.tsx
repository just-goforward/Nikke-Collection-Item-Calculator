import { useI18n } from "../i18n/locale";
import type { TimingComparison } from "../ui-types";
import { arrivalClock } from "./WaitingMetric";

export function comparisonPercent(value: number) {
  if (value > 0 && value < 0.0001) return "<0.01%";
  if (value < 1 && value > 0.9999) return ">99.99%";
  return (value * 100).toFixed(2) + "%";
}

export default function KitTimingComparison({ comparison: c }: { comparison: TimingComparison }) {
  const { t } = useI18n();
  const title = t(c.kind === "supply" ? "detail.compare.supply" : c.solo ? "detail.compare.raid" : "detail.compare.batch");
  const earlier = c.kind === "supply" ? t("detail.compare.current") :
    t(c.count === 1 ? "detail.compare.once" : "detail.compare.multiple", {
      kit: t(`kit.${c.kit}Short`), count: c.count,
    });
  const later = t(c.kind === "supply" ? "detail.compare.future" : "detail.compare.saved");
  const first = c.kind === "supply" ? c.current : c.started;
  const summary = c.kind === "supply"
    ? c.tinyGain ? t("detail.compare.tinyGain")
      : t("detail.compare.gain", { gain: ((c.saved - c.current) * 100).toFixed(2) })
    : c.gapUpper === 0 ? t("detail.compare.same")
      // Round the upper endpoint strictly outwards, before formatting either rate.
      : t("detail.compare.gap", { limit: ((Math.floor(c.gapUpper * 10000) + 1) / 100).toFixed(2) });
  return (
    <section aria-label={title} data-testid="timing-comparison"
      className="col-span-full min-w-0 rounded-[12px] border border-border px-3.5 py-3 text-[13px] leading-relaxed [overflow-wrap:anywhere] max-mobile:px-3 max-mobile:text-[12px]">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <strong className="text-[14px] font-semibold text-text-strong">{title}</strong>
        <time className="text-[12px] tabular-nums text-muted" dateTime={c.at}>{arrivalClock(c.at)}</time>
      </div>
      <dl className="my-2 grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 rounded-control bg-surface-strong px-3 py-1.5">
        <dt>{earlier}</dt>
        <dd className="text-right text-[15px] font-semibold tabular-nums text-text-strong">{comparisonPercent(first)}</dd>
        <dt>{later}</dt>
        <dd className="text-right text-[15px] font-semibold tabular-nums text-text-strong">{comparisonPercent(c.saved)}</dd>
      </dl>
      <p>
        {c.kind === "batch" && <>{c.immediate === 0 ? t("detail.compare.noHit")
          : t("detail.compare.hit", { hit: comparisonPercent(c.immediate) })}{" "}</>}
        <strong className="font-semibold text-text-strong">{summary}</strong>
      </p>
      <p className="mt-1 text-muted">
        {c.kind === "supply" ? t("detail.compare.supplyHint") : <>
          {t(c.solo ? "detail.compare.raidBasis" : "detail.compare.basis")}{" "}{t("detail.compare.stop")}
        </>}
      </p>
    </section>
  );
}
