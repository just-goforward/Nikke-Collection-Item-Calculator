import { adaptiveShell, rootCandidate } from "./lib/rootCandidate";
import {
  type ComponentProps,
  type CSSProperties,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LazySectionErrorBoundary } from "./components/LazySectionErrorBoundary";
import LazySuccessAttemptModal from "./components/LazySuccessAttemptModal";
import {
  isMobileOutcomePanelVisible,
  MobileActionBar,
  MobileStatusStrip,
  type MobileTab,
  MobileTabs,
} from "./components/MobileChrome";
import PrivacyFooter from "./components/PrivacyFooter";
import ResultPanel, { preloadRecommendation } from "./components/ResultPanel";
import StatePanel from "./components/StatePanel";
import StatsPanel from "./components/StatsPanel";
import StockPanel from "./components/StockPanel";
import TopBar, { type TopViewTab } from "./components/TopBar";
import WaitingMetric from "./components/WaitingMetric";
import { PreviewDetailPanel } from "./components/PreviewDetailPanel";
import PreviewSupply, { PreviewRunEvidence } from "./components/PreviewSupply";
import CollectedCalendar from "./components/CollectedCalendar";
import type { CalculatorAppModel } from "./hooks/calculatorAppModel";
import { useMobileBottomBarScroll } from "./hooks/useMobileBottomBarScroll";
import { useMobileLayout } from "./hooks/useMobileLayout";
import { useI18n } from "./i18n/locale";
import { useLazyWithRetry } from "./lib/lazyWithRetry";
import type { StatsRuntimeMode } from "./lib/statsRuntime";
import { formatStagingForecastKstWindow } from "./lib/supplyForecastPresentation";
import {
  resolveRuntimeSupplyForecast,
  SUPPLY_UNAVAILABLE_MESSAGE,
  supplyForecastEnvironment,
} from "./lib/supplyForecastRuntime";
import type {
  StateChangeFeedback,
  StatePanelModel,
  StatsView,
  SuccessAttemptModalState,
  ThemeMode,
} from "./ui-types";

type DetailPanelModule = typeof import("./components/DetailPanel");

let detailPanelLoad: Promise<DetailPanelModule> | null = null;

function loadDetailPanel() {
  detailPanelLoad ??= import("./components/DetailPanel");
  return detailPanelLoad;
}

export function preloadDetailPanel() {
  if (adaptiveShell) {
    preloadRecommendation();
    return;
  }
  void loadDetailPanel().catch(() => {
    detailPanelLoad = null;
  });
}

function createDetailPanel() {
  return lazy(loadDetailPanel);
}

const PreviewPolicyComparison = lazy(() => import("./components/PreviewPolicyComparison"));

const classes = {
  shell:
    "app-shell mx-auto flex min-h-dvh w-[min(1240px,calc(100%_-_32px))] flex-col py-7 pb-[42px] max-mobile:w-[min(100%_-_20px,1240px)] max-mobile:py-2.5 max-mobile:pb-3.5",
  content: "app-content flex min-h-0 flex-1 flex-col",
  stagingBanner:
    "mb-3 rounded-card border border-warning bg-warning-soft px-3.5 py-2.5 text-[13px] font-semibold leading-[1.4] text-warning max-mobile:mb-2.5 max-mobile:px-3 max-mobile:py-2 max-mobile:text-xs",
  stagingErrorBanner: "border-danger bg-danger-soft text-danger",
  stagingForecast: "mt-1 grid gap-0.5 font-medium text-text-soft",
  stagingForecastPeriod: "font-semibold text-text",
  stagingForecastGain: "block",
  mobileHeader:
    "hidden max-mobile:sticky max-mobile:top-0 max-mobile:z-20 max-mobile:mx-[-10px] max-mobile:mb-3 max-mobile:block max-mobile:bg-page max-mobile:px-2.5 max-mobile:shadow-[0_1px_0_var(--line)]",
  workspace: "min-w-0",
  calculatorWorkspace:
    "grid grid-cols-[430px_minmax(0,1fr)] items-start gap-4 min-[661px]:max-tablet:grid-cols-2 max-mobile:grid-cols-1 max-mobile:gap-2.5",
  inputColumn:
    "input-column grid min-w-0 content-start gap-4 min-[981px]:sticky min-[981px]:top-7 min-[661px]:max-tablet:col-span-full min-[661px]:max-tablet:grid-cols-[minmax(0,1fr)_max-content] min-[661px]:max-tablet:items-stretch max-mobile:gap-2.5",
  resultColumn:
    "result-column grid min-w-0 content-start gap-4 min-[661px]:max-tablet:col-span-full max-mobile:gap-2.5",
  detailFallback:
    "panel detail-panel relative col-span-full min-h-[210px] min-w-0 overflow-hidden rounded-card border border-border bg-surface shadow-panel [contain:layout] max-mobile:min-h-[170px]",
  detailFallbackHeading:
    "section-heading flex items-center border-b border-border px-[18px] py-4 max-mobile:px-3.5 max-mobile:py-[11px] max-mobile:[&_h2]:text-[16px]",
  detailFallbackBody:
    "grid min-h-[148px] place-items-center px-[18px] py-[22px] text-center text-[13px] font-semibold leading-[1.45] text-muted max-mobile:min-h-[116px] max-mobile:px-3.5 max-mobile:py-3",
  detailLoadingStack: "grid justify-items-center gap-2.5",
  detailLoadingSpinner:
    "size-7 animate-spin rounded-full border-[3px] border-primary-soft border-t-primary",
  detailRetryButton:
    "mt-3 inline-flex min-h-9 items-center justify-center rounded-control border border-border bg-button px-3.5 text-[12.5px] font-bold text-text-soft",
  statsColumn:
    "stats-column-layout min-w-0 min-[661px]:col-span-full max-mobile:grid max-mobile:gap-2.5",
  gridCellHidden: "max-mobile:hidden",
  mobileBottom:
    "mobile-bottom-bar hidden max-mobile:fixed max-mobile:isolate max-mobile:inset-x-0 max-mobile:bottom-0 max-mobile:z-30 max-mobile:block max-mobile:border-t max-mobile:border-border max-mobile:bg-surface max-mobile:shadow-[0_-6px_20px_rgba(15,30,45,0.08)] max-mobile:[padding-bottom:env(safe-area-inset-bottom,0px)]",
  resetToast:
    "fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-pill bg-action px-4 py-2.5 text-[13px] font-semibold text-ice shadow-[0_14px_32px_rgba(10,18,30,0.35)] max-mobile:bottom-[calc(64px+env(safe-area-inset-bottom,0px))] max-mobile:max-w-[calc(100%-24px)] max-mobile:text-[12.5px]",
  resetToastButton:
    "inline-flex min-h-[30px] items-center justify-center rounded-pill border-0 bg-[rgba(248,252,254,0.14)] px-3 text-[12.5px] font-bold leading-none text-ice",
} as const;

const MOBILE_PANEL_IDS: Record<Exclude<MobileTab, "stats">, string> = {
  input: "mobile-panel-input",
  result: "mobile-panel-result",
};

function tabPanelClass(activeTab: MobileTab, tab: MobileTab) {
  return activeTab === tab ? "" : classes.gridCellHidden;
}

function mobileTabPanelProps(tab: Exclude<MobileTab, "stats">, isMobile: boolean) {
  return {
    "aria-labelledby": isMobile ? `mobile-tab-${tab}` : undefined,
    "data-tab": tab,
    id: MOBILE_PANEL_IDS[tab],
    role: isMobile ? ("tabpanel" as const) : undefined,
  } as const;
}

type CalculatorApp = CalculatorAppModel;

type ResetToastView = {
  secondsLeft: number;
  onUndo: () => void;
};

/** Shared input column: every engine renders the same state and stock panels. */
type AppShellInputPanels = {
  state: ComponentProps<typeof StatePanel>;
  stock: ComponentProps<typeof StockPanel>;
  /** Engine-specific inputs rendered below the shared panels. */
  extra?: ReactNode;
};

type AppShellStats = {
  view: StatsView;
  onRetry: () => void;
};

export type AppHandlers = {
  onCalculate: () => Promise<void>;
  onReset: () => void;
  onConvert: () => Promise<void>;
  onOutcome: (outcome: "success" | "fail") => Promise<void>;
};

function stagingForecastWindowText(
  forecastWindow: ReturnType<typeof formatStagingForecastKstWindow> | null,
  scheduleStatus: string,
  t: ReturnType<typeof useI18n>["t"],
) {
  if (forecastWindow?.until) {
    return t("staging.forecastWindow", {
      from: forecastWindow.from,
      until: forecastWindow.until,
      status: scheduleStatus,
    });
  }
  return t("staging.forecastWindowOpenEnded", {
    from: forecastWindow?.from ?? "-",
    status: scheduleStatus,
  });
}

function resolveAvailableRuntimeSupplyForecast(at: number) {
  try {
    return resolveRuntimeSupplyForecast(at);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== SUPPLY_UNAVAILABLE_MESSAGE) throw error;
    return null;
  }
}

function StagingBanners({ statsMode }: { statsMode: StatsRuntimeMode }) {
  const { formatNumber, locale, t } = useI18n();
  const [forecastTimestamp, setForecastTimestamp] = useState(Date.now);
  const runtimeForecast = resolveAvailableRuntimeSupplyForecast(forecastTimestamp);
  const isStagingForecast = supplyForecastEnvironment() === "staging";
  const profileUntil = runtimeForecast?.profile.effectiveUntil ?? null;
  useEffect(() => {
    if (!isStagingForecast || profileUntil === null) return;
    const boundaryMs = Date.parse(profileUntil);
    if (!Number.isFinite(boundaryMs)) return;
    const delayMs = Math.min(Math.max(boundaryMs - Date.now() + 250, 0), 2_147_483_647);
    const timer = window.setTimeout(() => setForecastTimestamp(Date.now()), delayMs);
    return () => window.clearTimeout(timer);
  }, [isStagingForecast, profileUntil]);

  const forecastWindow =
    isStagingForecast && runtimeForecast
      ? formatStagingForecastKstWindow(runtimeForecast.profile, locale)
      : null;
  const scheduleStatusKey =
    runtimeForecast?.profile.scheduleStatus === "confirmed"
      ? "staging.forecastStatusConfirmed"
      : "staging.forecastStatusEstimated";
  const scheduleStatus = isStagingForecast ? t(scheduleStatusKey) : "";
  let forecastDetails = isStagingForecast ? (
    <span role="alert">{t("staging.supplyUnavailable")}</span>
  ) : null;
  if (isStagingForecast && runtimeForecast)
    forecastDetails = (
      <span
        className={classes.stagingForecast}
        data-testid="staging-forecast-details"
        data-forecast-profile-id={runtimeForecast.profile.id}
        title={t("staging.forecastAudit", {
          forecastId: runtimeForecast.forecastId,
          profileId: runtimeForecast.profile.id,
        })}
      >
        <span className={classes.stagingForecastPeriod}>
          {stagingForecastWindowText(forecastWindow, scheduleStatus, t)}
        </span>
        <span className={classes.stagingForecastGain}>
          {t("staging.forecastGain", {
            blue: formatNumber(runtimeForecast.profile.expectedGain.blue, 2),
            purple: formatNumber(runtimeForecast.profile.expectedGain.purple, 2),
            yellow: formatNumber(runtimeForecast.profile.expectedGain.yellow, 2),
          })}
        </span>
      </span>
    );
  if (statsMode === "staging-misconfigured") {
    return (
      <aside
        className={`${classes.stagingBanner} ${classes.stagingErrorBanner}`}
        data-forecast-id={isStagingForecast ? runtimeForecast?.forecastId : undefined}
        aria-label={t("staging.label")}
        role="alert"
      >
        {t("staging.missing")}
        {forecastDetails}
      </aside>
    );
  }
  if (!rootCandidate && adaptiveShell) return <><aside className={classes.stagingBanner} data-testid="preview-notice">
    {({
      ko: "수집 일정 미리보기 · 공식 공지에서 확인한 일정과 계산 결과를 구분해 표시합니다. 공식 시간대별 수급 예보가 비활성 상태여도 검증된 조건부 모델은 대기를 권할 수 있습니다.",
      en: "Collected schedule preview · Confirmed schedules and calculator results are shown separately. Even when the official timed forecast is off, a verified conditional model can recommend waiting.",
      ja: "収集日程プレビュー · 公式のお知らせで確認できた日程と計算結果を分けて表示します。公式の時刻別供給予報が無効でも、検証済みの条件付きモデルが待機を勧めることがあります。",
    })[locale]}{" "}
    {statsMode === "staging" ? ({
      ko: "O/X 결과를 확정하면 테스트 통계에만 반영합니다. 통계 탭에는 테스트 집계가 표시되며 계산 진단이나 상세 기록은 전송하지 않습니다.",
      en: "Confirmed O/X outcomes go only to staging statistics. The Stats tab shows staging totals. Calculation diagnostics and detailed reports are not sent.",
      ja: "確定したO/X結果はテスト統計にのみ反映します。統計タブにはテスト集計が表示され、計算の診断や詳細記録は送信しません。",
    })[locale] : ({ ko: "통계는 전송하지 않습니다.", en: "No statistics are sent.", ja: "統計は送信しません。" })[locale]}
  </aside><CollectedCalendar /></>;
  if (statsMode !== "staging") return null;

  return (
    <aside
      className={classes.stagingBanner}
      data-forecast-id={isStagingForecast ? runtimeForecast?.forecastId : undefined}
      aria-label={t("staging.label")}
    >
      {t("staging.notice")}
      {forecastDetails}
    </aside>
  );
}

function MobileHeader({
  feedback,
  state,
}: {
  feedback: StateChangeFeedback | null;
  state: StatePanelModel;
}) {
  return (
    <div className={classes.mobileHeader}>
      <MobileStatusStrip feedback={feedback} state={state} />
    </div>
  );
}

function ResetToast({ toast }: { toast: ResetToastView | null }) {
  const { t } = useI18n();
  if (!toast) return null;
  return (
    <div className={classes.resetToast}>
      <span role="status" aria-live="polite" aria-atomic="true">
        {t("reset.done")}
      </span>
      <button
        aria-label={t("reset.undoAction")}
        className={classes.resetToastButton}
        type="button"
        onClick={toast.onUndo}
      >
        <span aria-hidden="true">{t("reset.undo", { seconds: toast.secondsLeft })}</span>
      </button>
    </div>
  );
}

function DetailPanelFallback() {
  const { t } = useI18n();
  return (
    <section
      className={classes.detailFallback}
      aria-busy="true"
      aria-labelledby="detail-loading-title"
    >
      <div className={classes.detailFallbackHeading}>
        <h2 id="detail-loading-title">{t("detail.title")}</h2>
      </div>
      <div className={classes.detailFallbackBody} role="status" aria-live="polite">
        <div className={classes.detailLoadingStack}>
          <span className={classes.detailLoadingSpinner} aria-hidden="true" />
          <span>{t("detail.preparing")}</span>
        </div>
      </div>
    </section>
  );
}

function DetailPanelFailure({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <section className={classes.detailFallback} role="alert" aria-labelledby="detail-error-title">
      <div className={classes.detailFallbackHeading}>
        <h2 id="detail-error-title">{t("detail.title")}</h2>
      </div>
      <div className={classes.detailFallbackBody}>
        <div>
          <p>{t("error.sectionDetail")}</p>
          <button className={classes.detailRetryButton} type="button" onClick={onRetry}>
            {t("error.retrySection")}
          </button>
        </div>
      </div>
    </section>
  );
}

function resetDetailPanel() {
  detailPanelLoad = null;
}

export function DetailPanelRegion({
  calculator,
  showSolverBackend,
}: {
  calculator: CalculatorApp;
  showSolverBackend: boolean;
}) {
  const { actions, detailView } = calculator;
  const [DetailPanelComponent, retryDetailPanel] = useLazyWithRetry(createDetailPanel, resetDetailPanel);
  const loading = calculator.resultView.type === "loading" || detailView.type === "loading";
  const preview = adaptiveShell;
  if (preview) {
    const calculating = loading || calculator.inputLocked || calculator.loading.active;
    if (calculating) {
      return (
        <PreviewDetailPanel
          view={detailView}
          loading
          showSolverBackend={showSolverBackend}
          showWaiting
        />
      );
    }
    const visible = detailView;
    if (!visible.previewEvidence || (!calculator.stockPanel.history && calculator.stockPanel.isStale))
      return null;
    return <>
      <PreviewDetailPanel view={visible} loading={false} showSolverBackend={showSolverBackend} showWaiting />
      <PreviewRunEvidence evidence={visible.previewEvidence} />
      {!rootCandidate && visible.previewTimedSupply !== undefined && <PreviewSupply supply={!rootCandidate && visible.previewTimedSupply} />}
      {preview && !rootCandidate && visible.previewComparisonContext && (
        <LazySectionErrorBoundary name="PreviewPolicyComparison" onRetry={() => {}} fallback={() => null}>
          <Suspense fallback={null}>
            <PreviewPolicyComparison context={visible.previewComparisonContext} />
          </Suspense>
        </LazySectionErrorBoundary>
      )}
    </>;
  }
  const waiting = <WaitingMetric view={detailView} loading={loading} fallback />;
  if (detailView.type === "empty") return waiting;
  const fallback = <>{waiting}<DetailPanelFallback /></>;
  if (detailView.type === "loading") return fallback;

  return (
    <LazySectionErrorBoundary
      name="DetailPanel"
      onRetry={retryDetailPanel}
      fallback={(retry) => <>{waiting}<DetailPanelFailure onRetry={retry} /></>}
    >
      <Suspense fallback={fallback}>
        <DetailPanelComponent
          loading={calculator.resultView.type === "loading"}
          showWaiting
          view={detailView}
          validation={calculator.validationView}
          onRunValidation={actions.runMonteCarloValidation}
          showSolverBackend={showSolverBackend}
        />
      </Suspense>
    </LazySectionErrorBoundary>
  );
}

function Workspace({
  inputPanels,
  mobileTab,
  onWorkspaceInteraction,
  result,
  stats,
  viewTab,
}: {
  inputPanels: AppShellInputPanels;
  mobileTab: MobileTab;
  onWorkspaceInteraction: (() => void) | undefined;
  result: ReactNode;
  stats: AppShellStats;
  viewTab: TopViewTab;
}) {
  const isMobile = useMobileLayout();
  const calcDesktopVisibility = viewTab === "stats" ? "min-[661px]:hidden" : "";
  const statsDesktopVisibility = viewTab === "stats" ? "" : "min-[661px]:hidden";
  const calcMobileVisibility = mobileTab === "stats" ? classes.gridCellHidden : "";
  const renderStatsContent = viewTab === "stats" || mobileTab === "stats";
  const desktopCalculatorTabPanelProps = isMobile
    ? {}
    : { "aria-labelledby": "desktop-tab-calc", role: "tabpanel" as const };

  return (
    <section className={classes.workspace}>
      <div
        id="calculatorWorkspace"
        className={`${classes.calculatorWorkspace} ${calcDesktopVisibility} ${calcMobileVisibility}`}
        onFocusCapture={onWorkspaceInteraction}
        onPointerDownCapture={onWorkspaceInteraction}
        {...desktopCalculatorTabPanelProps}
      >
        <div
          className={`${classes.inputColumn} ${tabPanelClass(mobileTab, "input")}`}
          {...mobileTabPanelProps("input", isMobile)}
        >
          <StatePanel {...inputPanels.state} />
          <StockPanel {...inputPanels.stock} />
          {inputPanels.extra}
        </div>
        <div
          className={`${classes.resultColumn} ${tabPanelClass(mobileTab, "result")}`}
          {...mobileTabPanelProps("result", isMobile)}
        >
          {result}
        </div>
      </div>
      <div
        id="statsWorkspace"
        className={`${classes.statsColumn} ${statsDesktopVisibility} ${tabPanelClass(mobileTab, "stats")}`}
        role="tabpanel"
        aria-labelledby={isMobile ? "mobile-tab-stats" : "desktop-tab-stats"}
      >
        <StatsPanel onRetry={stats.onRetry} renderContent={renderStatsContent} view={stats.view} />
      </div>
    </section>
  );
}

function MobileBottomBar({
  actions,
  hasResult,
  mobileTab,
  needsStockEdit,
  outcomePanelVisible,
  onTabChange,
  onHeightChange,
}: {
  actions: ReactNode;
  hasResult: boolean;
  mobileTab: MobileTab;
  needsStockEdit: boolean;
  outcomePanelVisible: boolean;
  onTabChange: (tab: MobileTab) => void;
  onHeightChange: (height: number) => void;
}) {
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const isMobile = useMobileLayout();
  const showActions = mobileTab !== "stats" || outcomePanelVisible;
  const { reveal, setMaxOffset } = useMobileBottomBarScroll({
    barRef: bottomBarRef,
    enabled: isMobile && !outcomePanelVisible,
    resetKey: mobileTab,
  });

  useLayoutEffect(() => {
    const bottomBar = bottomBarRef.current;
    if (!bottomBar) return undefined;
    // The observer's initial notification measures after layout, so mount forces no synchronous layout.
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const hasActionBar = Boolean(bottomBar.querySelector(".mobile-action-bar"));
      if (hasActionBar !== showActions) return;
      const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
      const roundedHeight = Math.ceil(height);
      setMaxOffset(roundedHeight);
      onHeightChange(roundedHeight);
    });
    observer.observe(bottomBar, { box: "border-box" });
    return () => observer.disconnect();
  }, [onHeightChange, setMaxOffset, showActions]);

  return (
    <div
      className={classes.mobileBottom}
      data-outcome-panel={outcomePanelVisible ? "visible" : "hidden"}
      onFocusCapture={reveal}
      ref={bottomBarRef}
    >
      {showActions ? actions : null}
      <MobileTabs
        active={mobileTab}
        hasResult={hasResult}
        needsStockEdit={needsStockEdit}
        onChange={onTabChange}
      />
    </div>
  );
}

type AppShellProps = {
  /** Feature-flagged account control rendered in the top bar; engines may omit it. */
  accountControl?: ReactNode;
  /** Route notices rendered above the shared top bar. */
  banner: ReactNode;
  /** Marks the engine profile that owns the calculation; omitted for the legacy engine. */
  engineProfile?: string;
  hasResult: boolean;
  inputPanels: AppShellInputPanels;
  /** Mobile action toolbar; must render an element with the `mobile-action-bar` class. */
  mobileActions: ReactNode;
  mobileOutcomePanelVisible?: boolean;
  mobileTab: MobileTab;
  modal: SuccessAttemptModalState;
  onSubmitSuccessAttempt: (successAttempt: number | null, confirmUnknown?: boolean) => void;
  onTabChange: (tab: MobileTab) => void;
  onThemeModeChange: (themeMode: ThemeMode) => void;
  onViewTabChange: (viewTab: TopViewTab) => void;
  onWorkspaceInteraction?: () => void;
  resetToast: ResetToastView | null;
  result: ReactNode;
  stateFeedback: StateChangeFeedback | null;
  stats: AppShellStats;
  themeMode: ThemeMode;
  viewTab: TopViewTab;
};

const INITIAL_SHELL_STYLE = { "--mobile-bottom-height": "116px" } as CSSProperties;

/** Engine-neutral calculator frame: top bar, panels, navigation, footer, reset undo and modal. */
export function AppShell({
  accountControl,
  banner,
  engineProfile,
  hasResult,
  inputPanels,
  mobileActions,
  mobileOutcomePanelVisible = false,
  mobileTab,
  modal,
  onSubmitSuccessAttempt,
  onTabChange,
  onThemeModeChange,
  onViewTabChange,
  onWorkspaceInteraction,
  resetToast,
  result,
  stateFeedback,
  stats,
  themeMode,
  viewTab,
}: AppShellProps) {
  const shellRef = useRef<HTMLDivElement>(null);
  const setMobileBottomHeight = useCallback((height: number) => {
    shellRef.current?.style.setProperty("--mobile-bottom-height", `${height}px`);
  }, []);

  return (
    <>
      <div
        className={classes.shell}
        data-mobile-tab={mobileTab}
        ref={shellRef}
        style={INITIAL_SHELL_STYLE}
      >
        <main className={classes.content} data-engine-profile={engineProfile}>
          {banner}
          <TopBar
            accountControl={accountControl}
            themeMode={themeMode}
            viewTab={viewTab}
            onThemeModeChange={onThemeModeChange}
            onViewTabChange={onViewTabChange}
          />
          <MobileHeader feedback={stateFeedback} state={inputPanels.state.state} />
          <Workspace
            inputPanels={inputPanels}
            mobileTab={mobileTab}
            onWorkspaceInteraction={onWorkspaceInteraction}
            result={result}
            stats={stats}
            viewTab={viewTab}
          />
        </main>
        <PrivacyFooter />
      </div>
      <MobileBottomBar
        actions={mobileActions}
        hasResult={hasResult}
        mobileTab={mobileTab}
        needsStockEdit={inputPanels.stock.needsStockEdit}
        outcomePanelVisible={mobileOutcomePanelVisible}
        onTabChange={onTabChange}
        onHeightChange={setMobileBottomHeight}
      />
      <ResetToast toast={resetToast} />
      <LazySuccessAttemptModal modal={modal} onSubmit={onSubmitSuccessAttempt} />
    </>
  );
}

export function AppLayout({
  accountControl,
  detailConsent,
  correctionReport,
  calculator,
  handlers,
  mobileTab,
  pendingOutcome,
  onTabChange,
  onPendingOutcomeChange,
  onViewTabChange,
  resetToast,
  statsMode,
  viewTab,
}: {
  accountControl?: ReactNode;
  detailConsent?: { checked: boolean; setConsent: (value: boolean) => void };
  correctionReport?: { attempt: number; revision: number; checked: boolean; select: (checked: boolean) => void };
  calculator: CalculatorApp;
  handlers: AppHandlers;
  mobileTab: MobileTab;
  pendingOutcome: "success" | "fail" | null;
  onTabChange: (tab: MobileTab) => void;
  onPendingOutcomeChange: (outcome: "success" | "fail" | null) => void;
  onViewTabChange: (viewTab: TopViewTab) => void;
  resetToast: ResetToastView | null;
  statsMode: StatsRuntimeMode;
  viewTab: TopViewTab;
}) {
  const { actions } = calculator;
  const { t, text } = useI18n();
  const history = calculator.stockPanel.history;
  const outcomePanelVisible = isMobileOutcomePanelVisible({
    view: calculator.resultView,
    loading: calculator.loading,
    isStale: calculator.stockPanel.isStale,
    needsStockEdit: calculator.stockPanel.needsStockEdit,
  });

  return (
    <AppShell
      accountControl={accountControl}
      banner={<StagingBanners statsMode={statsMode} />}
      hasResult={calculator.resultView.type !== "empty"}
      inputPanels={{
        extra: detailConsent && <div className="rounded-card border border-border bg-surface p-3 text-sm">
          <label className="flex items-start gap-2 font-semibold">
            <input type="checkbox" data-testid="b-relational-consent" checked={detailConsent.checked}
              aria-describedby="b-detail-disclosure" onChange={event => {
                if (!event.currentTarget.checked) correctionReport?.select(false);
                detailConsent.setConsent(event.currentTarget.checked);
              }} />
            {t("stats.detailConsent")}
          </label>
          <p className="mt-2 text-muted" id="b-detail-disclosure">{t("stats.detailDisclosure")}</p>
          {correctionReport && <label key={correctionReport.revision} className="mt-2 flex items-start gap-2 font-semibold">
            <input type="checkbox" defaultChecked={correctionReport.checked} data-testid="b-confirm-corrected-attempt"
              onChange={event => correctionReport.select(event.currentTarget.checked)} />
            {t("stats.confirmCorrectedAttempt", { attempt: correctionReport.attempt })}
          </label>}
        </div>,
        state: {
          disabled: calculator.inputLocked || calculator.stockPanel.needsStockEdit,
          state: calculator.statePanel,
          onGradeChange: actions.setGrade,
          onLevelChange: actions.setLevel,
          onExpChange: actions.setExp,
        },
        stock: {
          stock: calculator.stockPanel.stock,
          needsStockEdit: calculator.stockPanel.needsStockEdit,
          correction: calculator.stockPanel.correction,
          isStale: calculator.stockPanel.isStale,
          stockStale: calculator.stockPanel.stockStale,
          notice: calculator.stockPanel.notice,
          onStockChange: actions.setStock,
          description: calculator.solvePanel.description,
          calculateDisabled: calculator.solvePanel.calculateDisabled,
          loading: calculator.loading.active,
          disabled: calculator.inputLocked,
          onCalculate: handlers.onCalculate,
          onReset: handlers.onReset,
        },
      }}
      mobileActions={
        <MobileActionBar
          view={calculator.resultView}
          loading={calculator.loading}
          calculateDisabled={calculator.solvePanel.calculateDisabled}
          correction={calculator.stockPanel.correction}
          isStale={calculator.stockPanel.isStale}
          needsStockEdit={calculator.stockPanel.needsStockEdit}
          onCalculate={handlers.onCalculate}
          onReset={handlers.onReset}
          onConvert={handlers.onConvert}
          onOutcome={handlers.onOutcome}
          pendingOutcome={pendingOutcome}
          onPendingOutcomeChange={onPendingOutcomeChange}
        />
      }
      mobileOutcomePanelVisible={outcomePanelVisible}
      mobileTab={mobileTab}
      modal={calculator.modal}
      onSubmitSuccessAttempt={actions.submitSuccessAttempt}
      onTabChange={onTabChange}
      onThemeModeChange={actions.setThemeMode}
      onViewTabChange={onViewTabChange}
      onWorkspaceInteraction={preloadDetailPanel}
      resetToast={resetToast}
      result={
        <>
          {history?.problem && <div data-testid="preview-replacement-error" className="rounded-card border border-yellow-kit bg-outcome p-3 text-sm text-outcome-text">
            <div role="status">
              {rootCandidate && <strong>{t("result.recalculationError")}</strong>}
              <div>{text(history.problem)}</div>
              {rootCandidate && calculator.resultView.type === "recommendation" && <p>{t("result.previousRecommendationAfterFailure")}</p>}
            </div>
            {rootCandidate && calculator.resultView.type === "recommendation" && (
              <button
                className="mt-3 inline-flex min-h-11 items-center rounded-control bg-action px-4 text-sm font-bold text-ice disabled:opacity-50 min-[661px]:hidden"
                type="button"
                disabled={calculator.inputLocked || calculator.loading.active || calculator.solvePanel.calculateDisabled}
                onClick={handlers.onCalculate}
              >
                {t("result.retryCalculation")}
              </button>
            )}
          </div>}
          <ResultPanel
            calculating={calculator.inputLocked}
            feedback={calculator.stateFeedback}
            needsStockEdit={calculator.stockPanel.needsStockEdit}
            isStale={calculator.stockPanel.isStale && !history}
            staleSource={calculator.stockPanel.staleSource}
            stockEditNotice={calculator.stockPanel.notice}
            state={calculator.statePanel}
            view={calculator.resultView}
            loading={calculator.loading}
            outcomeDisabled={calculator.loading.active || (!!history && !(rootCandidate && history.problem))}
            pendingOutcome={pendingOutcome}
            onActionTransitionComplete={actions.clearActionTransition}
            onConvert={handlers.onConvert}
            onOutcome={handlers.onOutcome}
            onRetryCalculation={handlers.onCalculate}
            onPendingOutcomeChange={onPendingOutcomeChange}
          />
          <DetailPanelRegion calculator={calculator} showSolverBackend={statsMode === "staging"} />
        </>
      }
      stateFeedback={calculator.stateFeedback}
      stats={{ view: calculator.statsView, onRetry: actions.retryStats }}
      themeMode={calculator.themeMode}
      viewTab={viewTab}
    />
  );
}
