import { useStatsQuery } from "./useStatsQuery";
import { useStatsSubmission } from "./useStatsSubmission";
import type { StatsView } from "../ui-types";
import type { StatsSubmissionEvent } from "../lib/statsSubmissionQueue";

export type CalculatorStats = {
  statsView: StatsView;
  queueStatsEvent: (event: StatsSubmissionEvent, reportId?: string) => void;
  markSubmitted: (eventId?: string) => void;
  retryStats: () => void;
};

export function useStats(queryEnabled: boolean): CalculatorStats {
  const { markSubmitted, retryStats, statsView } = useStatsQuery(queryEnabled);
  const queueStatsEvent = useStatsSubmission(markSubmitted);

  return { statsView, queueStatsEvent, retryStats, markSubmitted };
}
