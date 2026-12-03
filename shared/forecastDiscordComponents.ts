import { publicNoticeUrl } from "./forecastV2Messages.ts";
import { kst } from "./kst.ts";

export const environmentName = (environment: string) => environment === "staging" ? "스테이징" : "운영";
export const actionName = (action: string) =>
  action === "approve" ? "승인" : action === "rollback" ? "되돌리기" : "끄기";
export const publicationButtonLabel = (action: string, environment: string) =>
  `${actionName(action)} (${environmentName(environment)})`;
export const candidateRef = (candidateId: string | null, sequence: number) =>
  `-# ${candidateId ? `후보 ${candidateId.replace(/^forecast-/, "").slice(0, 8)} · ` : ""}순번 ${sequence}`;
export const publicationResultContent = (result: { environment: string; action: string; sequence: number; candidate_id: string | null; applied_at?: number }) =>
  `✅ **${environmentName(result.environment)} 예보 ${actionName(result.action)} 완료**\n${result.action === "off" ? "사이트에서 예보를 내렸습니다." : result.action === "rollback" ? "사이트 예보를 이전 승인본으로 되돌렸습니다." : "승인한 예보를 사이트에 반영했습니다."}${result.applied_at === undefined ? "" : `\n처리 시각: ${kst(result.applied_at)}`}\n${candidateRef(result.candidate_id, result.sequence)}`;

export const MISSING_KO: Readonly<Record<string, string>> = {
  authority_coverage: "승인 범위 부족", history_coverage: "과거 기록 부족",
  raid_durations: "레이드 기간 미확인", collaboration_periods: "콜라보 기간 미확인",
  reward_rules: "보상 규칙 미확인", unverified_solo_rounds: "미확인 라운드",
  ongoing_unverified_round: "진행 라운드 미확인", cadence: "주기 근거 부족",
  cadence_stale: "주기 기록 노후화", solo_round_identities: "라운드 식별 미확인",
};

export type DiscordActionButton = {
  type: 2;
  style: 1 | 2 | 3 | 4;
  label: string;
  custom_id: string;
  url?: never;
};
export type DiscordLinkButton = {
  type: 2;
  style: 5;
  label: string;
  url: string;
  custom_id?: never;
};
export type DiscordButton = DiscordActionButton | DiscordLinkButton;
export type DiscordActionRow = { type: 1; components: DiscordButton[] };

/** Validate the original authority too: URL.port erases an explicit default :443. */
export function noticeLinkUrl(value: string): string | null {
  if (value.length > 512 || !/^https:\/\/game\.naver\.com(?:[/?#]|$)/i.test(value) ||
      /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const normalized = publicNoticeUrl(value);
  const url = URL.parse(normalized);
  if (!url || url.protocol !== "https:" || url.hostname !== "game.naver.com" ||
      url.username || url.password || url.port || url.href.length > 512) return null;
  return url.href;
}

/** Complete URLs only; duplicates use the repaired public URL, never display text. */
export function noticeLinkButtons(
  sources: readonly { url: string; label: string }[],
): DiscordLinkButton[] {
  const seen = new Set<string>();
  const buttons: DiscordLinkButton[] = [];
  for (const source of sources) {
    const url = noticeLinkUrl(source.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const label = source.label.replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ").replaceAll("@", "＠").replaceAll("<", "＜").trim();
    buttons.push({ type: 2, style: 5, label: `${buttons.length + 1}. ${label || "근거 공지"}`.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ""), url });
    if (buttons.length === 3) break;
  }
  return buttons;
}
