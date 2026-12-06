import { classes as shellClasses } from "./statsPanelShellStyles";

export const classes = {
  ...shellClasses,
  panelEmpty: "empty-result px-[18px] py-[22px] font-medium text-muted",
  resultContent:
    "result-content stats-content grid gap-3.5 p-[18px] max-mobile:gap-2.5 max-mobile:px-3.5 max-mobile:py-3",
  layout: "stats-layout grid gap-3",
  column: "stats-column grid min-w-0 content-start gap-3",
  section:
    "stats-section grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3 rounded-card border border-border bg-surface-raised p-[15px] max-mobile:gap-2.5 max-mobile:rounded-control max-mobile:p-3",
  sectionTitle:
    "stats-section-title flex min-w-0 flex-wrap items-baseline justify-between gap-x-2.5 gap-y-1 border-b border-border pb-2",
  sectionHeading:
    "m-0 max-w-full flex-none text-[16px] font-bold leading-[1.25] text-text-strong [overflow-wrap:anywhere] max-mobile:text-[14px]",
  sectionMeta:
    "max-w-full min-w-0 text-[11.5px] font-medium leading-[1.4] text-muted [overflow-wrap:anywhere] max-mobile:text-[11px]",
  refreshBanner:
    "stats-refresh-banner flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-control border border-border bg-surface-raised px-3 py-2 text-[12px] font-medium leading-[1.4] text-text-soft",
  refreshRetry:
    "inline-flex min-h-8 items-center justify-center rounded-control border border-border bg-button px-3 text-[12px] font-bold text-text-soft transition-[border-color,color] duration-160 hover:border-grade-active hover:text-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grade-active focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none",
  rowList: "stats-row-list grid gap-0",
  row: "stats-row grid min-w-0 gap-1.5 py-3 first:pt-1 last:pb-0",
  rowBorder: "border-t border-border",
  rowHead: "stats-row-head flex min-w-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-1",
  rowLabel:
    "stats-row-label inline-flex min-w-0 items-center text-[13px] font-semibold leading-[1.25] text-text-strong [word-break:keep-all] max-mobile:text-[12.5px]",
  rowSide: "stats-row-side m-0 text-[11.5px] font-medium leading-[1.4] text-muted",
  kitDot: "mr-[7px] size-[9px] flex-none rounded-pill",
  lead: "stats-row-lead m-0 text-[14px] font-semibold leading-[1.35] text-text-strong [font-variant-numeric:tabular-nums] max-mobile:text-[13px]",
  leadOverall:
    "stats-row-lead m-0 text-[clamp(18px,2.4vw,24px)] font-bold leading-[1.25] text-text-strong [font-variant-numeric:tabular-nums]",
  leadEmpty: "stats-row-lead m-0 text-[13px] font-medium leading-[1.35] text-muted",
  meta: "stats-row-meta m-0 text-[11px] font-normal leading-[1.4] text-muted [font-variant-numeric:tabular-nums]",
  chart: "stats-chart relative h-4 w-full",
  chartTrack: "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-border",
  chartCenter: "stats-chart-center absolute left-1/2 top-0 h-full w-px -translate-x-1/2 bg-muted",
  chartWhisker:
    "stats-chart-whisker absolute top-1/2 h-2 -translate-y-1/2 border-x border-muted transition-[left,width] duration-[240ms] ease-[ease] motion-reduce:transition-none",
  chartWhiskerLine: "absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-muted",
  chartDot:
    "stats-chart-dot absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current text-text-strong ring-2 ring-surface-raised transition-[left] duration-[240ms] ease-[ease] motion-reduce:transition-none",
  axis: "stats-axis grid grid-cols-3 text-[10.5px] font-medium leading-none text-muted [font-variant-numeric:tabular-nums]",
  axisStart: "text-left",
  axisCenter: "text-center",
  axisEnd: "text-right",
  note: "stats-note m-0 min-w-0 text-[11.5px] font-normal leading-[1.45] text-muted [overflow-wrap:anywhere] [word-break:keep-all]",
  help: "stats-help grid min-w-0 gap-1.5 text-[11.5px] leading-[1.45] text-muted [word-break:keep-all]",
  helpSummary:
    "w-fit cursor-pointer rounded-control font-semibold text-text-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grade-active focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
  helpText: "m-0",
  empty: "stats-empty m-0 text-[12px] font-normal leading-[1.45] text-muted",
  usageTrigger:
    "stats-usage-trigger inline-flex min-h-6 items-center gap-1 rounded-control border-0 bg-transparent p-0 text-[11.5px] font-medium leading-[1.4] text-muted hover:text-text-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grade-active focus-visible:ring-offset-2 focus-visible:ring-offset-surface",
  usageCaret: "inline-block transition-transform duration-160 motion-reduce:transition-none",
  usageCaretOpen: "rotate-180",
  usageList: "stats-usage-list m-0 grid list-none gap-1 rounded-control bg-surface px-3 py-2",
  usageItem: "grid grid-cols-[1fr_auto] items-center gap-4 text-[12px] leading-[1.3] text-text-soft",
  usageKit: "inline-flex items-center",
  usageValue: "font-semibold text-text-strong [font-variant-numeric:tabular-nums]",
} as const;

export function joinClasses(...items: Array<string | false | null | undefined>) {
  return items.filter(Boolean).join(" ");
}
