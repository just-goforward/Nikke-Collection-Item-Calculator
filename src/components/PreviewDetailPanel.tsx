import { adaptiveShell } from "../lib/rootCandidate";
import { type ReactNode, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useDismissableLayer } from "../hooks/useDismissableLayer";
import { useI18n } from "../i18n/locale";
import type { DetailView } from "../ui-types";
import WaitingMetric from "./WaitingMetric";

const classes = {
  panel:
    "panel detail-panel relative col-span-full min-w-0 overflow-visible rounded-card border border-border bg-surface shadow-panel [contain:layout] transition-[background-color,border-color,box-shadow] duration-[220ms]",
  heading:
    "section-heading flex items-center justify-between gap-3 border-b border-border px-[18px] py-4 transition-[border-color,background-color,color] duration-[220ms] max-mobile:px-3.5 max-mobile:py-[11px] max-mobile:[&_h2]:text-[16px]",
  solverBadge:
    "inline-flex min-h-6 items-center rounded-control border border-border bg-surface-strong px-2 py-1 text-[11px] font-semibold leading-none text-muted",
  detailBody: "relative overflow-hidden rounded-b-card",
  resultContent:
    "result-content grid gap-3.5 p-[18px] max-mobile:gap-2.5 max-mobile:px-3.5 max-mobile:py-3",
  metricGrid: "metric-grid grid grid-cols-2 gap-2.5 max-mobile:gap-2",
  metric:
    "metric flex min-w-0 flex-col items-center justify-center rounded-card border border-border bg-surface-strong p-3 text-center max-tablet:px-2 max-tablet:py-2.5 max-mobile:rounded-control max-mobile:p-2",
  metricHighlight: "border-primary/35 [background:var(--green-soft)]",
  metricText:
    "metric-copy block text-[12px] font-semibold text-muted max-tablet:whitespace-nowrap max-tablet:text-[11px] max-mobile:flex max-mobile:items-center max-mobile:justify-center max-mobile:whitespace-normal max-mobile:text-[9.5px] max-mobile:leading-[1.25]",
  metricLabel:
    "metric-copy metric-label relative inline-flex min-h-[1.2em] items-center justify-center whitespace-normal leading-[1.2] text-xs font-semibold text-muted max-tablet:whitespace-nowrap max-tablet:text-[11px] max-mobile:whitespace-normal max-mobile:text-[9.5px] max-mobile:leading-[1.25]",
  metricLabelHighlight: "[color:var(--green-dark)]",
  metricValue:
    "mt-[5px] block text-[24px] font-semibold leading-[1.16] text-text-strong max-tablet:text-[clamp(16px,3.5vw,20px)] max-mobile:text-[16px]",
  metricValueHighlight: "[color:var(--green-dark)] font-bold",
  metricPlaceholder: "opacity-45",
  loadingOverlay:
    "pointer-events-auto absolute inset-0 z-[4] grid place-items-center rounded-b-card bg-[rgba(15,23,34,0.34)] backdrop-blur-[1px] [body.theme-dark_&]:bg-[rgba(10,12,14,0.58)]",
  loadingOverlayBadge:
    "inline-flex items-center justify-center gap-2 rounded-pill border border-border bg-surface/95 px-3.5 py-1.5 text-[13px] font-bold leading-none text-text-strong shadow-[0_8px_20px_rgba(10,18,30,0.22)] max-mobile:gap-1.5 max-mobile:px-3 max-mobile:py-1.5 max-mobile:text-[12px] [body.theme-dark_&]:border-[rgba(255,255,255,0.14)] [body.theme-dark_&]:bg-[rgba(22,27,34,0.92)] [body.theme-dark_&]:shadow-[0_8px_22px_rgba(0,0,0,0.45)]",
  loadingOverlaySpinner:
    "inline-block size-[13px] shrink-0 rounded-full border-2 border-[color-mix(in_srgb,currentColor_26%,transparent)] border-t-current motion-safe:animate-spin max-mobile:size-[12px]",
  infoTip:
    "info-tip group absolute left-[calc(100%+3px)] top-0 z-[2] grid size-3 -translate-y-[35%] cursor-help place-items-center rounded-full border border-border bg-surface-raised p-0 text-[8px] font-bold leading-none text-muted",
  infoTipBubble:
    "pointer-events-auto fixed z-[9999] box-border w-[min(280px,74vw)] max-w-[calc(100vw-32px)] whitespace-normal rounded-card border border-border bg-surface px-[11px] py-2.5 text-left text-xs font-normal leading-[1.45] text-text-soft opacity-100 shadow-panel [overflow-wrap:anywhere] [word-break:keep-all]",
} as const;

export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const { t } = useI18n();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();
  const [lockedOpen, setLockedOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 16, top: 16 });

  const updatePosition = useCallback(() => {
    const triggerRect = buttonRef.current?.getBoundingClientRect();
    if (!triggerRect) return;
    const viewportPadding = 16;
    const gap = 9;
    const bubbleRect = bubbleRef.current?.getBoundingClientRect();
    const bubbleWidth =
      bubbleRect?.width ??
      Math.min(280, Math.max(0, window.innerWidth - viewportPadding * 2), window.innerWidth * 0.74);
    const bubbleHeight = bubbleRect?.height ?? 96;
    const preferredLeft = triggerRect.right - bubbleWidth;
    const maxLeft = Math.max(viewportPadding, window.innerWidth - viewportPadding - bubbleWidth);
    const left = Math.min(
      maxLeft,
      Math.max(
        viewportPadding,
        preferredLeft >= viewportPadding ? preferredLeft : triggerRect.left,
      ),
    );
    const above = triggerRect.top - gap - bubbleHeight;
    const below = triggerRect.bottom + gap;
    const maxTop = Math.max(viewportPadding, window.innerHeight - viewportPadding - bubbleHeight);
    const top = Math.min(
      maxTop,
      Math.max(viewportPadding, above >= viewportPadding ? above : below),
    );
    setPosition({ left, top });
  }, []);

  const showTip = () => {
    updatePosition();
    setOpen(true);
  };

  const hideTip = () => {
    if (!lockedOpen) setOpen(false);
  };

  useDismissableLayer({
    escapeEnabled: open,
    outsideEnabled: lockedOpen,
    containsTarget: (target) =>
      target instanceof Node && Boolean(buttonRef.current?.contains(target)),
    onDismiss: () => {
      setLockedOpen(false);
      setOpen(false);
      buttonRef.current?.focus();
    },
  });

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  return (
    <button
      ref={buttonRef}
      className={classes.infoTip}
      type="button"
      aria-describedby={open ? tooltipId : undefined}
      aria-expanded={open}
      aria-label={t("common.description", { label })}
      onBlur={hideTip}
      onClick={(event) => {
        event.stopPropagation();
        updatePosition();
        const next = !lockedOpen;
        setLockedOpen(next);
        setOpen(next);
      }}
      onFocus={showTip}
      onPointerEnter={showTip}
      onPointerLeave={hideTip}
    >
      i
      {open
        ? createPortal(
            <span
              ref={bubbleRef}
              id={tooltipId}
              role="tooltip"
              className={classes.infoTipBubble}
              style={{ left: position.left, top: position.top }}
            >
              {children}
            </span>,
            document.body,
          )
        : null}
    </button>
  );
}

export function DetailMetricGrid({
  view,
  loading,
  showWaiting,
}: {
  view: DetailView;
  loading: boolean;
  showWaiting: boolean;
}) {
  const { t } = useI18n();
  const probabilityLabel = t("detail.sr15Probability");
  const showBoxLoading = adaptiveShell && (loading || view.type === "loading");
  return (
    <div className={showWaiting ? classes.metricGrid.replace("grid-cols-2", "grid-cols-3") : classes.metricGrid}>
      <div className={`${classes.metric} ${classes.metricHighlight}`}>
        <span
          className={`${classes.metricLabel} ${classes.metricLabelHighlight}`}
          style={{ color: "var(--green-dark)" }}
        >
          <span>{probabilityLabel}</span>
          <InfoTip label={probabilityLabel}>{t("detail.sr15ProbabilityHelp")}</InfoTip>
        </span>
        <strong
          className={`${classes.metricValue} ${classes.metricValueHighlight}`}
          style={{ color: "var(--green-dark)" }}
        >
          {showBoxLoading ? (
            <span className={classes.metricPlaceholder} aria-hidden="true">
              —
            </span>
          ) : view.type === "metrics" ? (
            view.successProbability
          ) : (
            t("detail.notApplicable")
          )}
        </strong>
      </div>
      <div className={classes.metric}>
        <span className={classes.metricText}>{t("detail.segmentSuperSuccess")}</span>
        <strong className={classes.metricValue}>
          {showBoxLoading ? (
            <span className={classes.metricPlaceholder} aria-hidden="true">
              —
            </span>
          ) : (
            (view.type === "metrics" ? view.greatSuccessProbability : null) ?? t("detail.notApplicable")
          )}
        </strong>
      </div>
      {showWaiting && (
        <WaitingMetric
          view={view}
          loading={loading}
          help={
            adaptiveShell && !view.previewEvidence?.legacyD0 && (
              <InfoTip label={t("detail.recommendedWaitAt")}>{t("detail.waitHorizonHelp")}</InfoTip>
            )
          }
        />
      )}
    </div>
  );
}

export function PreviewDetailPanel({
  view,
  loading = false,
  showSolverBackend,
  showWaiting = true,
}: {
  view: DetailView;
  loading?: boolean;
  showSolverBackend: boolean;
  showWaiting?: boolean;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const showLoadingOverlay = adaptiveShell && loading;
  return (
    <section className={classes.panel} aria-busy={loading || undefined} aria-labelledby={titleId}>
      <div className={classes.heading}>
        <h2 id={titleId}>{t("detail.title")}</h2>
        {!loading && showSolverBackend && view.type === "metrics" && (
          <span className={classes.solverBadge}>Solver · {view.solverLabel}</span>
        )}
      </div>
      <div id="detailBox" className={classes.detailBody}>
        {showLoadingOverlay ? (
          <div
            className={classes.loadingOverlay}
            data-testid="unified-detail-loading-overlay"
            aria-hidden="true"
          >
            <span className={classes.loadingOverlayBadge}>
              <span className={classes.loadingOverlaySpinner} aria-hidden="true" />
              <span>{t("common.calculating")}</span>
            </span>
          </div>
        ) : null}
        <div className={classes.resultContent} inert={showLoadingOverlay || undefined}>
          <DetailMetricGrid view={view} loading={loading} showWaiting={showWaiting} />
        </div>
      </div>
    </section>
  );
}
