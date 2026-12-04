import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { KIT_ORDER } from "../../shared/game";
import { forecastTimeFormatter } from "../i18n/forecastTime";
import { useI18n } from "../i18n/locale";
import type {
  PreviewComparisonAction,
  PreviewComparisonBatchRow,
  PreviewComparisonContext,
  PreviewComparisonEpsilon,
  PreviewComparisonOptions,
  PreviewComparisonReactivePolicySummary,
  PreviewComparisonResult,
  PreviewComparisonStopPolicy,
} from "../serviceH14/previewComparisonTypes";
import type { createPreviewComparisonClient } from "../serviceH14/previewComparisonClient";
import { KIT_LABEL_KEYS } from "./kitPresentation";

type Scope = "currentExact" | "firstEpoch" | "multiEpochBound" | "singleStage" | "sampled" | "horizonGap";

const copy = {
  ko: {
    title: "3축 정책 비교 (연구용)", tag: "기본 추천과 별개",
    separation: "Candidate 1 기본 추천과 분리된 연구용 비교입니다. 위의 추천과 O/X 기록을 바꾸지 않으며, 각 행은 표시된 인증 범위 안에서만 의미가 있습니다. 정확한 기본 추천으로 사용하지 마세요.",
    lazy: "펼치거나 설정을 바꿀 때만 계산합니다.",
    stopPolicy: "중단 정책", stop: { allowed: "중단 허용", "only-when-no-action": "가능한 행동이 없을 때만 중단" },
    epsilon: "Recourse ε", rerun: "다시 계산", running: "비교 계산 중…", error: "비교를 계산하지 못했습니다.",
    unavailable: "사용 불가", scope: "인증 범위",
    scopes: { currentExact: "현재 재고 정확", firstEpoch: "1-에폭 정확 · 전체 경로 미인증", multiEpochBound: "다중 에폭 외측 상·하한 · 정확점 미인증", singleStage: "단일 단계 근사", sampled: "표본/파라미터 근사", horizonGap: "다중 에폭 지평선 갭 · 고정 실패 시계 · 전체 경로 미인증" },
    horizon: "지평선 갭 (B-2 · H14/H28/H56 & 키트 상자)", off: "끔", regularBox: "일반 키트 상자", boxII: "키트 상자 II",
    horizonTitle: "다중 에폭 지평선 갭 (B-2)", recommended: "권장 행동", status: "상태", samples: "표본 수", omittedMass: "누락 질량",
    work: "작업량", evidence: "근거", reachCost: "마감 도달 비용", gap: "WAIT − USE 갭",
    horizonActions: { OPEN_BOXES_FIRST: "상자 먼저 열기", DONE: "완료" },
    horizonStatuses: { certified: "인증됨 (엄밀)", within_tolerance: "허용 오차 이내 (엄밀)", statistical: "통계적 추정", statistical_within_tolerance: "허용 오차 이내 (통계)", unresolved: "불확정", open_boxes_first: "상자 먼저 열기" },
    evidences: { rigorous: "엄밀", statistical: "통계" },
    optimalReach: "개봉 후 정확한 최적 기대 도달", plugInReach: "평균 대입 도달", distribution: "개봉 후 조건부 행동 분포", evaluation: "평가",
    axis1: "축 1 · Recourse (지금 vs 대기)", now: "지금", wait: "대기", economicWait: "P=1 경제적 대기", equalEconomicWait: "동일 확률 경제적 대기",
    adaptiveWait: "다중 에폭 대기 구간 (B-2)", deltaRange: "Δ 구간", practical: "실용",
    nextReceipt: "다음 수급 (KST)", verdict: "판정", mathematical: "수학적", actionable: "실행",
    verdicts: { wait: "대기", "use-now": "지금 사용", use_now: "지금 사용", ambiguous: "불확정", unresolved: "불확정", "no-material-wait": "유의미한 대기 이득 없음", no_material_wait: "유의미한 대기 이득 없음", within_tolerance: "허용 오차 이내" },
    axis2: "축 2 · 배치 (cap=10 vs n_max)", policy: "정책", action: "행동", confirmations: "확인 횟수", wastedExp: "낭비 EXP",
    axis3m2: "축 3 · M2", logLoss: "로그 손실", yellowDepletion: "노랑 소진",
    axis3reactive: "축 3 · SAA & CEM", transitions: "전이 수",
    provenance: "실제 예보 출처", revision: "리비전", mode: "모드",
    modes: { "conditional-joint": "조건부 결합", timed: "시간대별", "legacy-d0": "D0 전용" },
    raid: "레이드 회차", cutoff: "Day 3 마감 (KST)", preCutoff: "마감 전 에폭", elapsed: "소요 시간", cache: "캐시 적중",
    yes: "예", no: "아니오", actions: { wait: "대기", stop: "중단" },
    cutoffStatus: { confirmed: "확정", estimated: "추정" },
    scopedConditional: "레이드 시각은 조건부 모델 범위 안에서만 적용됩니다.",
    capped: "세대 상한 도달", generations: "완료 세대",
    legacyD0: "D0 전용 모드에서는 미래 수급을 쓰는 비교 축이 보류됩니다.",
  },
  en: {
    title: "3-axis policy comparison (research)", tag: "separate from the default recommendation",
    separation: "A research comparison kept separate from the Candidate 1 default recommendation. It does not change the recommendation or O/X records above, and each row is meaningful only within its stated certification scope. Do not use it as an exact primary recommendation.",
    lazy: "Calculated only when expanded or when a setting changes.",
    stopPolicy: "Stop policy", stop: { allowed: "Stopping allowed", "only-when-no-action": "Stop only when no action is available" },
    epsilon: "Recourse ε", rerun: "Recalculate", running: "Calculating comparison…", error: "The comparison could not be calculated.",
    unavailable: "Unavailable", scope: "Certification scope",
    scopes: { currentExact: "Exact for current stock", firstEpoch: "1-epoch exact · full path not certified", multiEpochBound: "Multi-epoch outer bound · point not certified", singleStage: "Single-stage approximation", sampled: "Sampled/parameterized approximation", horizonGap: "Multi-epoch horizon gap · fixed failure clock · full path not certified" },
    horizon: "Horizon Gap (B-2 · H14/H28/H56 & Kit Boxes)", off: "Off", regularBox: "Regular Kit Box", boxII: "Kit Box II",
    horizonTitle: "Multi-epoch horizon gap (B-2)", recommended: "Recommended action", status: "Status", samples: "Samples", omittedMass: "Omitted mass",
    work: "Work", evidence: "Evidence", reachCost: "Deadline reach cost", gap: "WAIT − USE gap",
    horizonActions: { OPEN_BOXES_FIRST: "Open boxes first", DONE: "Done" },
    horizonStatuses: { certified: "Certified (rigorous)", within_tolerance: "Within tolerance (rigorous)", statistical: "Statistical estimate", statistical_within_tolerance: "Within tolerance (statistical)", unresolved: "Unresolved", open_boxes_first: "Open boxes first" },
    evidences: { rigorous: "Rigorous", statistical: "Statistical" },
    optimalReach: "Exact post-opening expected optimal reach", plugInReach: "Mean plug-in reach", distribution: "Conditional post-opening action distribution", evaluation: "Evaluation",
    axis1: "Axis 1 · Recourse (now vs wait)", now: "Now", wait: "Wait", economicWait: "P=1 economic WAIT", equalEconomicWait: "Equal-P economic WAIT",
    adaptiveWait: "Multi-epoch wait bound (B-2)", deltaRange: "Δ interval", practical: "Practical",
    nextReceipt: "Next receipt (KST)", verdict: "Verdict", mathematical: "Mathematical", actionable: "Actionable",
    verdicts: { wait: "Wait", "use-now": "Use now", use_now: "Use now", ambiguous: "Ambiguous", unresolved: "Unresolved", "no-material-wait": "No material wait benefit", no_material_wait: "No material wait benefit", within_tolerance: "Within tolerance" },
    axis2: "Axis 2 · Batch (cap=10 vs n_max)", policy: "Policy", action: "Action", confirmations: "Confirmations", wastedExp: "Wasted EXP",
    axis3m2: "Axis 3 · M2", logLoss: "Log loss", yellowDepletion: "Yellow depletion",
    axis3reactive: "Axis 3 · SAA & CEM", transitions: "Transitions",
    provenance: "Real forecast provenance", revision: "Revision", mode: "Mode",
    modes: { "conditional-joint": "Conditional joint", timed: "Timed", "legacy-d0": "D0 only" },
    raid: "Raid round", cutoff: "Day 3 cutoff (KST)", preCutoff: "Pre-cutoff epochs", elapsed: "Elapsed", cache: "Cache hit",
    yes: "Yes", no: "No", actions: { wait: "Wait", stop: "Stop" },
    cutoffStatus: { confirmed: "confirmed", estimated: "estimated" },
    scopedConditional: "The raid clock applies only within the conditional model's scope.",
    capped: "generation cap reached", generations: "completed generations",
    legacyD0: "Future-supply comparison axes are withheld in D0-only mode.",
  },
  ja: {
    title: "3軸ポリシー比較（研究用）", tag: "既定の推奨とは別",
    separation: "Candidate 1 の既定の推奨とは分離した研究用の比較です。上の推奨や O/X の記録は変わらず、各行は表示した認証範囲の中でのみ意味を持ちます。厳密な既定の推奨として使用しないでください。",
    lazy: "展開したとき、または設定を変えたときのみ計算します。",
    stopPolicy: "停止ポリシー", stop: { allowed: "停止を許可", "only-when-no-action": "行動がないときのみ停止" },
    epsilon: "Recourse ε", rerun: "再計算", running: "比較を計算中…", error: "比較を計算できませんでした。",
    unavailable: "利用不可", scope: "認証範囲",
    scopes: { currentExact: "現在の在庫で厳密", firstEpoch: "1エポック厳密 · 全経路は未認証", multiEpochBound: "多エポック外側上下界 · 厳密点未認証", singleStage: "単一段階の近似", sampled: "標本/パラメータ近似", horizonGap: "多エポック地平ギャップ · 固定失敗時計 · 全経路未認証" },
    horizon: "地平ギャップ (B-2 · H14/H28/H56 & キットボックス)", off: "オフ", regularBox: "通常キットボックス", boxII: "キットボックスII",
    horizonTitle: "多エポック地平ギャップ (B-2)", recommended: "推奨行動", status: "状態", samples: "標本数", omittedMass: "欠落質量",
    work: "作業量", evidence: "根拠", reachCost: "締切到達コスト", gap: "WAIT − USE ギャップ",
    horizonActions: { OPEN_BOXES_FIRST: "先にボックスを開ける", DONE: "完了" },
    horizonStatuses: { certified: "認証済み（厳密）", within_tolerance: "許容誤差内（厳密）", statistical: "統計的推定", statistical_within_tolerance: "許容誤差内（統計）", unresolved: "未確定", open_boxes_first: "先にボックスを開ける" },
    evidences: { rigorous: "厳密", statistical: "統計" },
    optimalReach: "開封後の厳密な最適期待到達", plugInReach: "平均プラグイン到達", distribution: "開封後の条件付き行動分布", evaluation: "評価",
    axis1: "軸1 · Recourse（今すぐ vs 待機）", now: "今すぐ", wait: "待機", economicWait: "P=1 経済的待機", equalEconomicWait: "同確率の経済的待機",
    adaptiveWait: "多エポック待機区間 (B-2)", deltaRange: "Δ 区間", practical: "実用",
    nextReceipt: "次の受取 (KST)", verdict: "判定", mathematical: "数学的", actionable: "実行",
    verdicts: { wait: "待機", "use-now": "今すぐ使用", use_now: "今すぐ使用", ambiguous: "未確定", unresolved: "未確定", "no-material-wait": "待機による有意な利得なし", no_material_wait: "待機による有意な利得なし", within_tolerance: "許容誤差内" },
    axis2: "軸2 · バッチ（cap=10 vs n_max）", policy: "ポリシー", action: "行動", confirmations: "確認回数", wastedExp: "無駄になるEXP",
    axis3m2: "軸3 · M2", logLoss: "対数損失", yellowDepletion: "黄の枯渇",
    axis3reactive: "軸3 · SAA & CEM", transitions: "遷移数",
    provenance: "実際の予報の出典", revision: "リビジョン", mode: "モード",
    modes: { "conditional-joint": "条件付き結合", timed: "時刻別", "legacy-d0": "D0のみ" },
    raid: "レイド回", cutoff: "Day 3 締切 (KST)", preCutoff: "締切前エポック", elapsed: "所要時間", cache: "キャッシュヒット",
    yes: "はい", no: "いいえ", actions: { wait: "待機", stop: "停止" },
    cutoffStatus: { confirmed: "確定", estimated: "推定" },
    scopedConditional: "レイドの時刻は条件付きモデルの範囲内でのみ適用されます。",
    capped: "世代上限に到達", generations: "完了世代",
    legacyD0: "D0のみのモードでは、将来の供給を使う比較軸は保留されます。",
  },
};

type Copy = (typeof copy)["ko"];

export type RunComparison = (
  context: PreviewComparisonContext,
  options: PreviewComparisonOptions,
  signal: AbortSignal,
) => Promise<PreviewComparisonResult>;

let sharedClient: Promise<ReturnType<typeof createPreviewComparisonClient>> | undefined;

export const runPreviewComparison: RunComparison = async (context, options, signal) => {
  const client = await (sharedClient ??= import("../serviceH14/previewComparisonClient")
    .then(module => module.createPreviewComparisonClient(), failure => {
      sharedClient = undefined;
      throw failure;
    }));
  return client.compare(context, options, signal);
};

export type ComparisonState =
  | { status: "idle" }
  | { status: "running"; options: PreviewComparisonOptions }
  | { status: "done"; options: PreviewComparisonOptions; result: PreviewComparisonResult }
  | { status: "error"; options: PreviewComparisonOptions; message: string };

/** Only the latest run may publish; superseded and cleared runs are aborted. */
export function createComparisonSession(run: RunComparison, publish: (state: ComparisonState) => void) {
  let active: AbortController | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(scheduled);
    scheduled = undefined;
    active?.abort("preview_comparison_superseded");
    active = undefined;
  };
  const start = (context: PreviewComparisonContext, options: PreviewComparisonOptions) => {
    stop();
    const controller = new AbortController();
    active = controller;
    publish({ status: "running", options });
    run(context, options, controller.signal).then(
      result => { if (active === controller) publish({ status: "done", options, result }); },
      failure => {
        if (active === controller)
          publish({ status: "error", options, message: failure instanceof Error ? failure.message : String(failure) });
      },
    );
  };
  return {
    run: start,
    /** Coalesces rapid edits; a pending run is replaced by the next schedule, run or clear. */
    schedule(context: PreviewComparisonContext, options: PreviewComparisonOptions, delayMs: number) {
      clearTimeout(scheduled);
      scheduled = setTimeout(() => start(context, options), delayMs);
    },
    clear() {
      stop();
      publish({ status: "idle" });
    },
  };
}

type HorizonDays = 14 | 28 | 56;
type HeldBoxes = NonNullable<PreviewComparisonOptions["heldBoxes"]>;
const HORIZONS: readonly ("off" | HorizonDays)[] = ["off", 14, 28, 56];
const HELD_BOXES: readonly (keyof HeldBoxes)[] = ["regular", "boxII"];
const DEFAULT_OPTIONS: PreviewComparisonOptions = {
  stopPolicy: "allowed", recourseEpsilon: "0",
  horizonGap: { enabled: true, horizonDays: 28, mode: "auto", sampleBudget: 512 },
};
const HORIZON_EVIDENCE = {
  certified: "rigorous", within_tolerance: "rigorous",
  statistical: "statistical", statistical_within_tolerance: "statistical",
  unresolved: "unresolved", open_boxes_first: "open_boxes_first",
} as const;
const STOP_POLICIES: readonly PreviewComparisonStopPolicy[] = ["allowed", "only-when-no-action"];
const EPSILONS: readonly PreviewComparisonEpsilon[] = ["0", "1/400"];
const HELD_BOX_INPUT_DEBOUNCE_MS = 250;

export function clampBoxCount(raw: string | number) {
  const value = Math.trunc(Number(raw));
  return Number.isFinite(value) ? Math.min(99, Math.max(0, value)) : 0;
}

export function withHorizon(options: PreviewComparisonOptions, horizon: "off" | HorizonDays): PreviewComparisonOptions {
  const { horizonGap, heldBoxes, ...rest } = options;
  if (horizon === "off") return rest;
  return { ...rest, ...(heldBoxes && { heldBoxes }),
    horizonGap: { ...(horizonGap ?? DEFAULT_OPTIONS.horizonGap!), horizonDays: horizon } };
}

export function withHeldBoxes(options: PreviewComparisonOptions, boxes: HeldBoxes): PreviewComparisonOptions {
  const { heldBoxes: _, ...rest } = options;
  const regular = clampBoxCount(boxes.regular), boxII = clampBoxCount(boxes.boxII);
  return rest.horizonGap && (regular > 0 || boxII > 0) ? { ...rest, heldBoxes: { regular, boxII } } : rest;
}
const box = "min-w-0 rounded-card border border-border p-3 text-sm [overflow-wrap:anywhere]";
const table = "w-full text-left text-xs tabular-nums";

function ScopeCell({ scope, c }: { scope: Scope; c: Copy }) {
  return <td data-scope={scope}><span className="text-muted">{c.scope}: </span>{c.scopes[scope]}</td>;
}

function AxisSection({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
  return <section className="mt-3" aria-label={title} data-testid={testId}>
    <h4 className="font-semibold">{title}</h4>
    {children}
  </section>;
}

export function PreviewComparisonReport({ result }: { result: PreviewComparisonResult }) {
  const { locale, t, formatCount, formatNumber, formatPercent } = useI18n();
  const c = copy[locale];
  const kst = (iso: string) => `${forecastTimeFormatter(locale, false).format(Date.parse(iso))} KST`;
  const metric = (value: number | null) => value === null ? "—" : formatNumber(value, 2);
  const probability = (value: number | null) => value === null ? "—" : formatPercent(value, 2);
  const action = (value: PreviewComparisonAction) => value.kind === "use"
    ? `${t(KIT_LABEL_KEYS[value.kit])} × ${formatCount(value.count, "use")}` : c.actions[value.kind];
  const ms = (value: number) => `${formatNumber(value, 0)} ms`;
  const { recourse, adaptiveWait, horizonGap, m2, raidClock } = result;
  const horizonAction = (key: string) => {
    if (key === "OPEN_BOXES_FIRST" || key === "DONE") return c.horizonActions[key];
    if (key === "WAIT") return c.actions.wait;
    const kit = KIT_ORDER[Number(/^USE\(([0-2])\)$/.exec(key)?.[1] ?? NaN)];
    return kit ? action({ kind: "use", kit, count: 1 }) : key;
  };
  const interval = ([lo, hi]: readonly [number, number]) => `[${formatNumber(lo, 4)}, ${formatNumber(hi, 4)}]`;
  const batchRow = (row: PreviewComparisonBatchRow) => <tr key={String(row.cap)} className="border-t border-border">
    <th scope="row">{row.cap === 10 ? "cap=10" : "n_max"}</th>
    <td>{action(row.action)}</td>
    <td>{probability(row.p15)}</td>
    <td>{formatNumber(row.confirmations, 2)}</td>
    <td>{formatNumber(row.wastedExp, 2)}</td>
    <ScopeCell scope="currentExact" c={c} />
  </tr>;
  const reactiveRow = (name: string, row: PreviewComparisonReactivePolicySummary) => <tr key={name} className="border-t border-border">
    <th scope="row">{name}</th>
    {row.available
      ? <><td>{action(row.action)}{(row.capped || row.completedGenerations !== undefined) &&
          <span className="text-muted" data-testid="preview-comparison-generations">
            {" "}({[row.capped && c.capped, row.completedGenerations !== undefined &&
              `${c.generations} ${formatNumber(row.completedGenerations, 0)}`].filter(Boolean).join(" · ")})
          </span>}</td>
        <td>{formatNumber(row.transitions, 0)}</td></>
      : <td colSpan={2}>{c.unavailable}: <code>{row.reason}</code></td>}
    <ScopeCell scope="sampled" c={c} />
  </tr>;
  return <div data-testid="preview-comparison-report">
    {result.mode === "legacy-d0" && <p role="note" data-testid="preview-comparison-legacy-d0">{c.legacyD0}</p>}
    <AxisSection title={c.axis1} testId="preview-comparison-recourse">
      {recourse.available ? <>
        <table className={table}>
          <thead><tr><th scope="col" /><th scope="col">P</th><th scope="col">B</th><th scope="col">C</th><th scope="col">{c.scope}</th></tr></thead>
          <tbody>
            <tr className="border-t border-border"><th scope="row">{c.now}</th>
              <td>{probability(recourse.nowP)}</td><td>{metric(recourse.nowB)}</td><td>{metric(recourse.nowC)}</td>
              <ScopeCell scope="firstEpoch" c={c} /></tr>
            <tr className="border-t border-border"><th scope="row">{c.wait}</th>
              <td>{probability(recourse.waitP)}</td><td>{metric(recourse.waitB)}</td><td>{metric(recourse.waitC)}</td>
              <ScopeCell scope="firstEpoch" c={c} /></tr>
          </tbody>
        </table>
        {recourse.economicOnlyWait && <p><span className="rounded-card border border-border px-1" data-testid="preview-comparison-economic-wait">
          {recourse.nowP === 1 && recourse.waitP === 1 ? c.economicWait : c.equalEconomicWait}</span></p>}
        <p>{c.verdict}: {c.mathematical} {c.verdicts[recourse.mathematical]} · {c.actionable} {c.verdicts[recourse.actionable]}</p>
        <p>{c.nextReceipt}: <time dateTime={recourse.nextReceiptAt}>{kst(recourse.nextReceiptAt)}</time></p>
      </> : <table className={table}><tbody><tr>
        <th scope="row">{c.now} / {c.wait}</th><td>{c.unavailable}: <code>{recourse.reason}</code></td>
        <ScopeCell scope="firstEpoch" c={c} />
      </tr></tbody></table>}
      {adaptiveWait && <table className={`${table} mt-2`} data-testid="preview-comparison-adaptive-wait"><tbody><tr className="border-t border-border">
        <th scope="row">{c.adaptiveWait}</th>
        {adaptiveWait.available ? <>
          <td>{c.deltaRange}: [{formatNumber(adaptiveWait.deltaLower, 4)}, {formatNumber(adaptiveWait.deltaUpper, 4)}]</td>
          <td>{c.practical}: {c.verdicts[adaptiveWait.practical]} · {c.actionable}: {c.verdicts[adaptiveWait.actionable]}</td>
        </> : <td colSpan={2}>{c.unavailable}: <code>{adaptiveWait.reason}</code></td>}
        <ScopeCell scope="multiEpochBound" c={c} />
      </tr></tbody></table>}
    </AxisSection>
    {horizonGap && <AxisSection title={c.horizonTitle} testId="preview-comparison-horizon-gap">
      {horizonGap.available ? <>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs tabular-nums">
          <dt>{c.recommended}</dt><dd data-testid="preview-comparison-horizon-best">{horizonAction(horizonGap.bestAction)}</dd>
          <dt>{c.status}</dt><dd><span data-testid="preview-comparison-horizon-status" data-status={horizonGap.status}
            data-evidence={HORIZON_EVIDENCE[horizonGap.status]}
            className={`rounded-card border border-border px-1${HORIZON_EVIDENCE[horizonGap.status] === "statistical" ? " border-dashed" : ""}`}>
            {c.horizonStatuses[horizonGap.status]}</span></dd>
          <dt>{c.mode}</dt><dd>{c.evidences[horizonGap.modeUsed]}</dd>
          <dt>{c.samples}</dt><dd>{formatNumber(horizonGap.samples, 0)}</dd>
          <dt>{c.omittedMass}</dt><dd>{formatNumber(horizonGap.omittedMass, 6)}</dd>
          <dt>{c.work}</dt><dd>{formatNumber(horizonGap.work, 0)}</dd>
          <dt>{c.elapsed}</dt><dd>{ms(horizonGap.elapsedMs)}</dd>
          <dt>{c.scope}</dt><dd data-scope="horizonGap">{c.scopes.horizonGap}</dd>
        </dl>
        {horizonGap.status === "open_boxes_first" && <div className="mt-2" data-testid="preview-comparison-horizon-open-boxes">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs tabular-nums">
            {horizonGap.expectedOptimalReach !== undefined && <>
              <dt>{c.optimalReach}</dt><dd data-testid="preview-comparison-horizon-optimal-reach">{probability(horizonGap.expectedOptimalReach)}</dd></>}
            {horizonGap.meanPlugInReach !== undefined && <>
              <dt>{c.plugInReach}</dt><dd data-testid="preview-comparison-horizon-plug-in-reach">{probability(horizonGap.meanPlugInReach)}</dd></>}
          </dl>
          {horizonGap.actionDistribution && <table className={`${table} mt-1`} aria-label={c.distribution}>
            <caption className="text-left text-muted">{c.distribution}</caption>
            <thead><tr><th scope="col">{c.action}</th><th scope="col">P</th></tr></thead>
            <tbody>{Object.entries(horizonGap.actionDistribution).map(([key, p]) => <tr key={key} className="border-t border-border">
              <th scope="row">{horizonAction(key)}</th><td>{probability(p)}</td>
            </tr>)}</tbody>
          </table>}
          {(horizonGap.evaluationStatus || horizonGap.reason) && <p data-testid="preview-comparison-horizon-evaluation">
            {c.evaluation}: {horizonGap.evaluationStatus && c.verdicts[horizonGap.evaluationStatus]}
            {horizonGap.reason && <> <code>{horizonGap.reason}</code></>}</p>}
        </div>}
        {Object.keys(horizonGap.actions).length > 0 && <table className={`${table} mt-2`} data-testid="preview-comparison-horizon-actions">
          <thead><tr>{[c.action, "J", c.reachCost, c.evidence, c.scope].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
          <tbody>{Object.entries(horizonGap.actions).map(([key, row]) => <tr key={key} className="border-t border-border">
            <th scope="row">{horizonAction(key)}</th>
            <td>{interval([row.lower, row.upper])}</td>
            <td>{interval(row.reachCost)}</td>
            <td>{c.evidences[row.evidence]}</td>
            <ScopeCell scope="horizonGap" c={c} />
          </tr>)}</tbody>
        </table>}
        {horizonGap.gap && <p className="tabular-nums" data-testid="preview-comparison-horizon-gap-interval">{c.gap}: {interval(horizonGap.gap)}</p>}
      </> : <table className={table}><tbody><tr>
        <th scope="row">{c.horizonTitle}</th><td>{c.unavailable}: <code>{horizonGap.reason}</code></td>
        <ScopeCell scope="horizonGap" c={c} />
      </tr></tbody></table>}
    </AxisSection>}
    <AxisSection title={c.axis2} testId="preview-comparison-batch">
      <table className={table}>
        <thead><tr>{[c.policy, c.action, "P15", c.confirmations, c.wastedExp, c.scope].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody>{batchRow(result.batch.cap10)}{batchRow(result.batch.nMax)}</tbody>
      </table>
    </AxisSection>
    <AxisSection title={c.axis3m2} testId="preview-comparison-m2">
      <table className={table}>
        <thead><tr>{[c.action, "P15", c.logLoss, c.yellowDepletion, c.scope].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody><tr className="border-t border-border">
          {m2.available ? <>
            <td>{action(m2.action)}</td><td>{probability(m2.p15)}</td><td>{metric(m2.expectedLoss)}</td>
            <td>{formatNumber(m2.yellowDepletion, 2)}</td>
          </> : <td colSpan={4}>{c.unavailable}: <code>{m2.reason}</code></td>}
          <ScopeCell scope="singleStage" c={c} />
        </tr></tbody>
      </table>
    </AxisSection>
    <AxisSection title={c.axis3reactive} testId="preview-comparison-reactive">
      <table className={table}>
        <thead><tr>{[c.policy, c.action, c.transitions, c.scope].map(h => <th scope="col" key={h}>{h}</th>)}</tr></thead>
        <tbody>
          {reactiveRow("SAA", result.saa)}
          {result.saaRb && reactiveRow("SAA (RB-endpoint)", result.saaRb)}
          {reactiveRow("CEM", result.cem)}
          {result.cemFixed && reactiveRow("CEM (fixed-J1)", result.cemFixed)}
        </tbody>
      </table>
    </AxisSection>
    <AxisSection title={c.provenance} testId="preview-comparison-provenance">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-xs">
        <dt>{c.revision}</dt><dd><code>{result.forecastRevision}</code></dd>
        <dt>{c.mode}</dt><dd>{c.modes[result.mode]}</dd>
        {raidClock ? <>
          <dt>{c.raid}</dt><dd>{formatNumber(raidClock.round, 0)}</dd>
          <dt>{c.cutoff}</dt><dd><time dateTime={raidClock.cutoffAt}>{kst(raidClock.cutoffAt)}</time>
            {raidClock.cutoffStatus && <span data-testid="preview-comparison-cutoff-status"
              data-cutoff-status={raidClock.cutoffStatus}> · {c.cutoffStatus[raidClock.cutoffStatus]}</span>}</dd>
          <dt>{c.preCutoff}</dt><dd>{formatNumber(raidClock.preCutoffEpochs, 0)}</dd>
          <dt>gRaid</dt><dd>{raidClock.gRaid.map(value => formatNumber(value, 2)).join(" / ")}</dd>
          {raidClock.scopedConditional && <dd className="col-span-2 text-muted" data-testid="preview-comparison-scoped-conditional">{c.scopedConditional}</dd>}
        </> : <><dt>{c.raid}</dt><dd>{c.unavailable}</dd></>}
        <dt>{c.elapsed}</dt><dd>{ms(result.totalElapsedMs)}</dd>
        <dt>{c.cache}</dt><dd>Recourse {result.cache.recourseHit ? c.yes : c.no} · V4 {result.cache.v4SupplyHit ? c.yes : c.no}</dd>
      </dl>
    </AxisSection>
  </div>;
}

export default function PreviewPolicyComparison({ context, runComparison = runPreviewComparison }: {
  context: PreviewComparisonContext;
  runComparison?: RunComparison;
}) {
  const { locale } = useI18n();
  const c = copy[locale];
  const id = useId();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  const [state, setState] = useState<ComparisonState>({ status: "idle" });
  const session = useMemo(() => createComparisonSession(runComparison, setState), [runComparison]);
  useEffect(() => () => {
    session.clear();
    setOpen(false);
  }, [session, context]);
  const choose = (next: PreviewComparisonOptions) => {
    setOptions(next);
    session.run(context, next);
  };
  return <section aria-label={c.title} data-testid="preview-policy-comparison" data-comparison-state={state.status} className={box}>
    <details open={open} onToggle={event => {
      const expanded = event.currentTarget.open;
      setOpen(expanded);
      if (expanded && state.status === "idle") session.run(context, options);
    }}>
      <summary className="cursor-pointer py-2"><h3 className="inline font-semibold">{c.title}</h3> <span className="text-muted">· {c.tag}</span></summary>
      <p data-testid="preview-comparison-separation">{c.separation}</p>
      <p className="text-muted">{c.lazy}</p>
      <fieldset className="mt-2">
        <legend>{c.stopPolicy}</legend>
        {STOP_POLICIES.map(policy => <label key={policy} className="mr-3">
          <input type="radio" name={`${id}-stop`} value={policy} checked={options.stopPolicy === policy}
            onChange={() => choose({ ...options, stopPolicy: policy })} /> {c.stop[policy]}
        </label>)}
      </fieldset>
      <fieldset className="mt-2">
        <legend>{c.epsilon}</legend>
        {EPSILONS.map(epsilon => <label key={epsilon} className="mr-3">
          <input type="radio" name={`${id}-epsilon`} value={epsilon} checked={options.recourseEpsilon === epsilon}
            onChange={() => choose({ ...options, recourseEpsilon: epsilon })} /> ε = {epsilon}
        </label>)}
      </fieldset>
      <fieldset className="mt-2" data-testid="preview-comparison-horizon-controls">
        <legend>{c.horizon}</legend>
        {HORIZONS.map(horizon => <label key={horizon} className="mr-3">
          <input type="radio" name={`${id}-horizon`} value={horizon}
            checked={horizon === "off" ? !options.horizonGap : options.horizonGap?.horizonDays === horizon}
            onChange={() => choose(withHorizon(options, horizon))} /> {horizon === "off" ? c.off : `H${horizon}`}
        </label>)}
        <div className="mt-1 flex flex-wrap gap-3">
          {HELD_BOXES.map(key => <label key={key}>
            {key === "regular" ? c.regularBox : c.boxII}{" "}
            <input type="number" inputMode="numeric" min={0} max={99} step={1}
              className="w-14 rounded-card border border-border px-1 tabular-nums"
              aria-label={key === "regular" ? c.regularBox : c.boxII} data-testid={`preview-comparison-held-${key}`}
              disabled={!options.horizonGap} value={options.heldBoxes?.[key] ?? 0}
              onChange={event => {
                const next = withHeldBoxes(options,
                  { regular: options.heldBoxes?.regular ?? 0, boxII: options.heldBoxes?.boxII ?? 0, [key]: clampBoxCount(event.currentTarget.value) });
                setOptions(next);
                session.schedule(context, next, HELD_BOX_INPUT_DEBOUNCE_MS);
              }} />
          </label>)}
        </div>
      </fieldset>
      <button type="button" className="mt-2 rounded-card border border-border px-2 py-1" disabled={state.status === "running"}
        onClick={() => session.run(context, options)}>{c.rerun}</button>
      {state.status === "running" && <p role="status">{c.running}</p>}
      {state.status === "error" && <p role="alert">{c.error} <code>{state.message}</code></p>}
      {state.status === "done" && <PreviewComparisonReport result={state.result} />}
    </details>
  </section>;
}
