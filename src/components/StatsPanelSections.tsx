import { useId, useState } from "react";

import { KIT_ORDER } from "../../shared/game";
import { useI18n } from "../i18n/locale";
import type { Kit } from "../types";
import type { KitStat, SegmentStat, StatsPanelModel } from "../ui-types";
import { KIT_LABEL_KEYS, kitDotClass } from "./kitPresentation";
import { RateAxis, RateSummary } from "./StatsRateBar";
import { normalizeSegmentLabel, overallComparison, rateComparison } from "./statsPanelModel";
import { classes, joinClasses } from "./statsPanelStyles";

type UsageItem = { kit: Kit; pieces: number };

function piecesFromStat(item: Pick<KitStat, "attempts" | "pieces">) {
  return Number(item.pieces ?? Number(item.attempts || 0) * 10);
}

function segmentUsageItems(byKit: KitStat[] | undefined): UsageItem[] {
  if (!Array.isArray(byKit)) return [];
  return KIT_ORDER.flatMap((kit) => {
    const item = byKit.find((row) => row.kit === kit);
    const pieces = item ? piecesFromStat(item) : 0;
    return pieces > 0 ? [{ kit, pieces }] : [];
  });
}

export function OverallStats({ scale, stats }: { scale: number; stats: StatsPanelModel }) {
  const { formatCount, t } = useI18n();
  const summary = stats.cumulative?.summary;
  const comparison = overallComparison(stats);

  return (
    <section className={`${classes.section} stats-overall-section`}>
      <div className={classes.sectionTitle}>
        <h3 className={classes.sectionHeading}>{t("stats.overallRate")}</h3>
        {summary ? (
          <span className={classes.sectionMeta}>
            {t("stats.overallCounts", {
              attempts: formatCount(Number(summary.attempts || 0), "attempt"),
              reports: formatCount(Number(summary.events || 0), "report"),
              successes: formatCount(Number(summary.greatSuccesses || 0), "superSuccess"),
            })}
          </span>
        ) : null}
      </div>
      {comparison ? (
        <div className={classes.row}>
          <RateSummary comparison={comparison} overall scale={scale} />
          {comparison.interval ? <RateAxis scale={scale} /> : null}
        </div>
      ) : (
        <p className={classes.note}>{t("stats.cumulativeUnavailable")}</p>
      )}
      <p className={classes.note}>{t("stats.reportedOnly")}</p>
      <details className={classes.help}>
        <summary className={classes.helpSummary}>{t("stats.howToRead")}</summary>
        <p className={classes.helpText}>{t("stats.howToReadExpected")}</p>
        <p className={classes.helpText}>{t("stats.howToReadRange")}</p>
      </details>
    </section>
  );
}

function KitRateRow({ index, item, scale }: { index: number; item: KitStat; scale: number }) {
  const { formatCount, t } = useI18n();
  return (
    <div className={joinClasses(classes.row, index > 0 && classes.rowBorder)}>
      <div className={classes.rowHead}>
        <span className={joinClasses(classes.rowLabel, item.kit)}>
          <i aria-hidden="true" className={`${classes.kitDot} ${kitDotClass[item.kit]}`}></i>
          {t(KIT_LABEL_KEYS[item.kit])}
        </span>
        <span className={classes.rowSide}>
          {t("stats.piecesUsed", { pieces: formatCount(piecesFromStat(item), "piece") })}
        </span>
      </div>
      <RateSummary comparison={rateComparison(item)} scale={scale} />
    </div>
  );
}

export function KitStats({ scale, stats }: { scale: number; stats: StatsPanelModel }) {
  const { t } = useI18n();
  const byKit = Array.isArray(stats.byKit) ? stats.byKit : [];
  const rows = KIT_ORDER.flatMap((kit) => byKit.filter((row) => row.kit === kit));
  return (
    <section className={`${classes.section} stats-kit-section`}>
      <div className={classes.sectionTitle}>
        <h3 className={classes.sectionHeading}>{t("stats.kitRates")}</h3>
      </div>
      {rows.length ? (
        <>
          <RateAxis scale={scale} />
          <div className={classes.rowList}>
            {rows.map((item, index) => (
              <KitRateRow index={index} item={item} key={item.kit} scale={scale} />
            ))}
          </div>
        </>
      ) : (
        <p className={classes.empty}>{t("stats.noKitStats")}</p>
      )}
    </section>
  );
}

function SegmentUsage({
  items,
  open,
  panelId,
}: {
  items: UsageItem[];
  open: boolean;
  panelId: string;
}) {
  const { formatCount, t } = useI18n();
  return (
    <ul aria-label={t("stats.byKitUsage")} className={classes.usageList} hidden={!open} id={panelId}>
      {items.map((item) => (
        <li className={classes.usageItem} key={item.kit}>
          <span className={classes.usageKit}>
            <i aria-hidden="true" className={`${classes.kitDot} ${kitDotClass[item.kit]}`}></i>
            {t(KIT_LABEL_KEYS[item.kit])}
          </span>
          <strong className={classes.usageValue}>{formatCount(item.pieces, "piece")}</strong>
        </li>
      ))}
    </ul>
  );
}

function SegmentRow({ index, item, scale }: { index: number; item: SegmentStat; scale: number }) {
  const { formatCount, t } = useI18n();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const usage = segmentUsageItems(item.byKit);
  const pieces = formatCount(piecesFromStat(item), "piece");

  return (
    <div className={joinClasses(classes.row, index > 0 && classes.rowBorder)}>
      <div className={classes.rowHead}>
        <span className={classes.rowLabel}>{normalizeSegmentLabel(item.label)}</span>
        {usage.length ? (
          <button
            aria-controls={panelId}
            aria-expanded={open}
            className={classes.usageTrigger}
            onClick={() => setOpen((current) => !current)}
            type="button"
          >
            {t("stats.byKitToggle", { pieces })}
            <span
              aria-hidden="true"
              className={joinClasses(classes.usageCaret, open && classes.usageCaretOpen)}
            >
              ▾
            </span>
          </button>
        ) : (
          <span className={classes.rowSide}>{pieces}</span>
        )}
      </div>
      <RateSummary comparison={rateComparison(item)} scale={scale} />
      {usage.length ? <SegmentUsage items={usage} open={open} panelId={panelId} /> : null}
    </div>
  );
}

export function DifficultyStats({ scale, stats }: { scale: number; stats: StatsPanelModel }) {
  const { t } = useI18n();
  const rows = Array.isArray(stats.segmentStats) ? stats.segmentStats : [];
  return (
    <section className={`${classes.section} stats-segment-section`}>
      <div className={classes.sectionTitle}>
        <h3 className={classes.sectionHeading}>{t("stats.segmentDifficulty")}</h3>
      </div>
      {rows.length ? (
        <>
          <RateAxis scale={scale} />
          <div className={classes.rowList}>
            {rows.map((row, index) => (
              <SegmentRow index={index} item={row} key={row.key} scale={scale} />
            ))}
          </div>
        </>
      ) : (
        <p className={classes.empty}>{t("stats.noSegmentStats")}</p>
      )}
    </section>
  );
}
