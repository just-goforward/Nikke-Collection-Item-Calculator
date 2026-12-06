import { useI18n } from "../i18n/locale";
import type { StatsPanelModel, StatsView } from "../ui-types";
import { DifficultyStats, KitStats, OverallStats } from "./StatsPanelSections";
import { sharedScale, visibleComparisons } from "./statsPanelModel";
import { classes } from "./statsPanelStyles";

type StatsPanelProps = {
  onRetry: () => void;
  view: StatsView;
};

function RefreshFailedBanner({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div className={classes.refreshBanner} role="status">
      <span>{t("stats.refreshFailed")}</span>
      <button className={classes.refreshRetry} type="button" onClick={onRetry}>
        {t("stats.retry")}
      </button>
    </div>
  );
}

function StatsContent({
  onRetry,
  refreshFailed,
  stats,
}: {
  onRetry: () => void;
  refreshFailed: boolean;
  stats: StatsPanelModel;
}) {
  const scale = sharedScale(visibleComparisons(stats));
  return (
    <div className={classes.resultContent}>
      {refreshFailed ? <RefreshFailedBanner onRetry={onRetry} /> : null}
      <div className={classes.layout}>
        <div className={classes.column}>
          <OverallStats scale={scale} stats={stats} />
          <KitStats scale={scale} stats={stats} />
        </div>
        <DifficultyStats scale={scale} stats={stats} />
      </div>
    </div>
  );
}

function statsBodyContent(
  view: StatsView,
  onRetry: StatsPanelProps["onRetry"],
  { t, text }: Pick<ReturnType<typeof useI18n>, "t" | "text">,
) {
  if (view.type === "stats")
    return <StatsContent onRetry={onRetry} refreshFailed={view.refreshFailed === true} stats={view.stats} />;
  if (view.type === "error") {
    return (
      <div className={classes.errorMessage} role="alert">
        <p>{text(view.message)}</p>
        <button className={classes.retryButton} type="button" onClick={onRetry}>
          {t("stats.retry")}
        </button>
      </div>
    );
  }
  if (view.type === "empty" || view.type === "unconfigured") return text(view.message);
  return t("stats.unconfigured");
}

export default function StatsPanelBody({ onRetry, view }: StatsPanelProps) {
  const { t, text } = useI18n();
  if (view.type === "loading") {
    return (
      <div
        id="globalStatsBox"
        className={classes.panelLoading}
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <div className={classes.panelLoadingInner}>
          <span className={classes.panelLoadingSpinner} aria-hidden="true" />
          <p className={classes.panelLoadingText}>{t("stats.loading")}</p>
        </div>
      </div>
    );
  }

  return (
    <div
      id="globalStatsBox"
      className={
        view.type === "empty" ||
        view.type === "error" ||
        view.type === "hidden" ||
        view.type === "unconfigured"
          ? classes.panelEmpty
          : ""
      }
    >
      {statsBodyContent(view, onRetry, { t, text })}
    </div>
  );
}
