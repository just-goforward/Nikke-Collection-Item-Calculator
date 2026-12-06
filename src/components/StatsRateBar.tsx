import { useI18n } from "../i18n/locale";
import { type RateComparison, rateChartGeometry } from "./statsPanelModel";
import { classes } from "./statsPanelStyles";

/** Visual only: the lead and meta lines carry the same numbers as text. */
export function RateBar({ comparison, scale }: { comparison: RateComparison; scale: number }) {
  if (!comparison.interval) return null;
  const geometry = rateChartGeometry(comparison, scale);
  return (
    <div aria-hidden="true" className={classes.chart}>
      <span className={classes.chartTrack} />
      <span className={classes.chartCenter} />
      <span
        className={classes.chartWhisker}
        style={{ left: `${geometry.whiskerLeft}%`, width: `${geometry.whiskerWidth}%` }}
      >
        <span className={classes.chartWhiskerLine} />
      </span>
      <span className={classes.chartDot} style={{ left: `${geometry.dotPercent}%` }} />
    </div>
  );
}

export function RateAxis({ scale }: { scale: number }) {
  const { formatInteger, t } = useI18n();
  const value = formatInteger(scale);
  return (
    <div aria-hidden="true" className={classes.axis}>
      <span className={classes.axisStart}>{t("stats.axisMinus", { value })}</span>
      <span className={classes.axisCenter}>0</span>
      <span className={classes.axisEnd}>{t("stats.axisPlus", { value })}</span>
    </div>
  );
}

export function RateSummary({
  comparison,
  overall = false,
  scale,
}: {
  comparison: RateComparison;
  overall?: boolean;
  scale: number;
}) {
  const { formatCount, formatPercent, t } = useI18n();
  if (!comparison.interval) return <p className={classes.leadEmpty}>{t("stats.noReports")}</p>;
  return (
    <>
      <p className={overall ? classes.leadOverall : classes.lead}>
        {t("stats.reportedExpected", {
          expected: formatPercent(comparison.expectedRate, 1),
          reported: formatPercent(comparison.observedRate, 1),
        })}
      </p>
      <RateBar comparison={comparison} scale={scale} />
      <p className={classes.meta}>
        {t("stats.rowMeta", {
          attempts: formatCount(comparison.attempts, "attempt"),
          high: formatPercent(comparison.interval.high, 1),
          low: formatPercent(comparison.interval.low, 1),
        })}
      </p>
    </>
  );
}
