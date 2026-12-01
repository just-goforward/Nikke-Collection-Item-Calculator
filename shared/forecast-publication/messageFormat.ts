import { publicNoticeUrl } from "../forecastV2Messages.ts";
import type { ReviewRow } from "./store.ts";

export const publicationReviewMarkers = {
  changes: "📌 반영하면 바뀌는 것",
  active: "📊 지금 반영된 것:",
  source: "🔗 근거 공지:",
  expiry: "🕔 그대로 두면:",
  next: "**다음 행동**",
} as const;

export const publicationActionLabel = { approve: "승인", rollback: "롤백", off: "끄기" } as const;

export function publicationButton(
  review: Pick<ReviewRow, "action" | "environment" | "review_id">,
  confirm = false,
) {
  return {
    type: 2,
    style: !confirm && review.action === "approve" ? 3 : 4,
    label: `${publicationActionLabel[review.action]}${confirm ? " 확인" : ""} (${review.environment})`,
    custom_id: `forecast_publish:${review.environment}:${review.review_id}`,
  };
}

export function kstTimestamp(at: number) {
  return `${new Date(at + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ")} KST`;
}

export function publicationProcessingRecord(at: number) {
  return `처리 기록: ${kstTimestamp(at)}`;
}

export function publicationReviewDetails(content: string) {
  const { changes, active, source, expiry, next } = publicationReviewMarkers;
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.startsWith(changes) && /^[ (:]/.test(line.slice(changes.length)));
  const end = lines.findIndex((line, index) => index > start && line.startsWith(active));
  const details = [];
  if (start >= 0 && end > start) {
    const changeLines = lines.slice(start, end);
    // Older reviews can put expiry and action instructions before the active section.
    const instructions = changeLines.findIndex((line) =>
      line.startsWith(expiry) || line.startsWith("👉") || line.startsWith(next));
    details.push((instructions < 0 ? changeLines : changeLines.slice(0, instructions))
      .join("\n").replace(changes, "📌 요청한 변경 내용").trim());
  }
  const sources = lines.filter((line) => line.startsWith(source))
    .map((line) => line.replace(/https:\/\/[^\s<>]+/g, publicNoticeUrl)).join("\n");
  if (sources) details.push(sources);
  return details;
}
