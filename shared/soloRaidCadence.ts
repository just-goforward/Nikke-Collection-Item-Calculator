const DAY_MS = 86_400_000;
const NAVER_DETAIL_PREFIX = "https://game.naver.com/lounge/nikke/board/detail/";

export type SoloRaidRoundStatus =
  | "as_announced"
  | "rescheduled"
  | "schedule_changed"
  | "reconstructed";

export type SoloRaidRound = {
  round: number;
  startGameDate: string;
  status: SoloRaidRoundStatus;
  sourceFeedId: number;
};

export type SoloRaidBlackoutPeriod = {
  id: string;
  /** Inclusive first KST game date when regular Solo Raid is suspended (YYYY-MM-DD). */
  fromGameDate: string;
  /** Inclusive last KST game date when regular Solo Raid is suspended (YYYY-MM-DD). */
  untilGameDate: string;
  sourceFeedId?: number;
  /** ISO-8601 timestamp when the official suspension notice was published. */
  announcedAt?: string;
};

// Official developer note 8499185 (2026-11-23 11:01:04 KST): Raid Rush suspends regular Solo Raid from 2026-12-31 through 2027-01-27.
export const OFFICIAL_SOLO_RAID_BLACKOUT_PERIODS = /* @__PURE__ */ (() =>
  [
    {
      id: "raid-rush-2026-12",
      fromGameDate: "2026-12-31",
      untilGameDate: "2027-01-27",
      sourceFeedId: 8499185,
      announcedAt: "2026-11-23T02:01:04.000Z",
    },
  ] as const satisfies readonly SoloRaidBlackoutPeriod[])();

export function activeSoloRaidBlackoutPeriods(
  periods: readonly SoloRaidBlackoutPeriod[],
  asOf: string | number,
): SoloRaidBlackoutPeriod[] {
  const now = typeof asOf === "number" ? asOf : Date.parse(asOf);
  if (!Number.isFinite(now)) throw new Error("solo_raid_prediction_time_invalid");
  return periods.filter((period) => {
    if (period.announcedAt === undefined) return true;
    const announced = Date.parse(period.announcedAt);
    if (!Number.isFinite(announced)) throw new Error("solo_raid_blackout_invalid");
    return announced <= now;
  });
}

// New rounds only. Interrupted and reopened segments stay attached to their original round.
// Adopted-ledger readers do not need these seed-only computations in their bundle.
export const SOLO_RAID_ROUND_HISTORY = /* @__PURE__ */ (() =>
  [
    round(1, "2023-05-11", "as_announced", 1950871),
    round(2, "2023-06-08", "as_announced", 2055448),
    round(3, "2023-07-13", "as_announced", 2336639),
    round(4, "2023-08-10", "as_announced", 2501590),
    round(5, "2023-09-14", "as_announced", 2744161),
    round(6, "2023-10-12", "as_announced", 2878411),
    round(7, "2023-11-09", "as_announced", 3022731),
    round(8, "2023-12-14", "rescheduled", 3276396),
    round(9, "2024-01-04", "as_announced", 3354291),
    round(10, "2024-02-09", "as_announced", 3523796),
    round(11, "2024-03-08", "as_announced", 3668690),
    round(12, "2024-04-04", "as_announced", 3841536),
    round(13, "2024-05-02", "as_announced", 3975245),
    round(14, "2024-06-06", "as_announced", 4191267),
    round(15, "2024-07-11", "as_announced", 4375422),
    round(16, "2024-08-02", "as_announced", 4514386),
    round(17, "2024-09-05", "as_announced", 4691557),
    round(18, "2024-10-03", "as_announced", 4823662),
    round(19, "2024-10-31", "schedule_changed", 5013873),
    round(20, "2024-12-12", "as_announced", 5250302),
    round(21, "2025-01-09", "as_announced", 5414775),
    round(22, "2025-02-06", "as_announced", 5558577),
    round(23, "2025-03-06", "as_announced", 5689969),
    round(24, "2025-04-03", "as_announced", 5815120),
    round(25, "2025-05-08", "as_announced", 5968589),
    round(26, "2025-06-19", "schedule_changed", 6225681),
    round(27, "2025-07-24", "as_announced", 6383981),
    round(28, "2025-08-21", "schedule_changed", 6579018),
    round(29, "2025-09-16", "as_announced", 6674249),
    round(30, "2025-10-09", "as_announced", 6748668),
    round(31, "2025-11-13", "as_announced", 6916387),
    round(32, "2025-12-11", "as_announced", 7034442),
    round(33, "2026-01-08", "as_announced", 7138616),
    round(34, "2026-02-19", "as_announced", 7298679),
    round(35, "2026-03-20", "as_announced", 7409051),
    round(36, "2026-04-30", "as_announced", 7576019),
    round(37, "2026-05-28", "reconstructed", 7699562),
    round(38, "2026-06-18", "schedule_changed", 7833931),
    round(39, "2026-07-16", "as_announced", 7911818),
    round(40, "2026-08-20", "as_announced", 8060044),
  ] as const satisfies readonly SoloRaidRound[])();

export type SoloRaidCadenceSummary = {
  rounds: number;
  intervals: number;
  medianDays: number;
  meanDays: number;
  minimumDays: number;
  maximumDays: number;
  frequency: Readonly<Record<number, number>>;
};

export const SOLO_RAID_CADENCE_SUMMARY = /* @__PURE__ */ (() =>
  summarizeSoloRaidCadence(SOLO_RAID_ROUND_HISTORY.map((entry) => entry.startGameDate)))();

/** The unreduced observed numerator/count retains the frequency's provenance. */
export type ExactSoloRaidCadence = {
  version: "observed-mean-thursday-v1" | "observed-median-v2";
  medianDays?: number;
  numerator: number;
  denominator: number;
  rounds: number;
  intervals: number;
  fromGameDate: string;
  untilGameDate: string;
  minimumDays: number;
  maximumDays: number;
  sourceStatuses: Readonly<Record<SoloRaidRoundStatus, number>>;
  sourceUrls: readonly string[];
};

export function deriveExactSoloRaidCadence(
  confirmedRounds: readonly SoloRaidRound[] = SOLO_RAID_ROUND_HISTORY,
): ExactSoloRaidCadence {
  const ordered = [...confirmedRounds].sort((a, b) => a.round - b.round);
  const summary = summarizeSoloRaidCadence(ordered.map((entry) => entry.startGameDate));
  // The summary validates at least two dates before this nonempty tuple is used.
  const [first] = ordered as [SoloRaidRound, ...SoloRaidRound[]];
  let last = first;
  for (const [index, entry] of ordered.entries()) {
    if (index === 0) continue;
    if (entry.round !== last.round + 1) {
      throw new Error("solo_raid_history_round_gap");
    }
    last = entry;
  }
  const sourceStatuses: Record<SoloRaidRoundStatus, number> = {
    as_announced: 0,
    rescheduled: 0,
    schedule_changed: 0,
    reconstructed: 0,
  };
  for (const entry of ordered) sourceStatuses[entry.status] += 1;
  return {
    version: "observed-mean-thursday-v1",
    numerator: (dateEpoch(last.startGameDate) - dateEpoch(first.startGameDate)) / DAY_MS,
    denominator: summary.intervals,
    rounds: summary.rounds,
    intervals: summary.intervals,
    fromGameDate: first.startGameDate,
    untilGameDate: last.startGameDate,
    minimumDays: summary.minimumDays,
    maximumDays: summary.maximumDays,
    sourceStatuses,
    sourceUrls: ordered.filter((entry) => entry.sourceFeedId > 0).map(soloRaidSourceUrl),
  };
}

export type CertifiedSoloEstimate = { round: number; startGameDate: string };

/**
 * V2 prediction only: never an announcement or supply authority.
 * Legacy weekly delay offsets are deliberately not inputs. Recompute the daily
 * waiting shift from the original prediction and the current 05:00 KST game day.
 */
export function predictMedianSoloRaid(input: {
  confirmedRounds: readonly SoloRaidRound[];
  previousStart: string;
  previousEnd: string;
  interruptionAt?: string;
  asOf: string;
  blackoutPeriods?: readonly SoloRaidBlackoutPeriod[];
}) {
  // Reuse the contiguous, one-start-per-season history validation.
  deriveExactSoloRaidCadence(input.confirmedRounds);
  const ordered = [...input.confirmedRounds].sort((a, b) => a.round - b.round);
  const summary = summarizeSoloRaidCadence(ordered.map((entry) => entry.startGameDate));
  const medianDays = Math.floor(summary.medianDays);
  const start = Date.parse(input.previousStart);
  const end = Date.parse(input.interruptionAt ?? input.previousEnd);
  const now = Date.parse(input.asOf);
  if (![start, end, now].every(Number.isFinite) || end <= start)
    throw new Error("solo_raid_prediction_time_invalid");
  const gameDay = (at: number) => Math.floor((at + 4 * 3_600_000) / DAY_MS);
  const last = ordered.at(-1);
  if (!last || new Date(gameDay(start) * DAY_MS).toISOString().slice(0, 10) !== last.startGameDate)
    throw new Error("solo_raid_prediction_anchor_invalid");
  const alternatives = Object.entries(summary.frequency).sort(
    ([left, a], [right, b]) => b - a || Number(left) - Number(right),
  );
  const prediction = (intervalDays: number) =>
    predictSoloRaidInterval(start, end, now, intervalDays, input.blackoutPeriods);
  const second = alternatives[1];
  return {
    version: "observed-median-v2" as const,
    summary,
    primary: prediction(medianDays),
    secondary: second ? prediction(Number(second[0])) : null,
  };
}

export function deferSoloRaidWindowPastBlackouts(
  startMs: number,
  endMs: number,
  blackoutPeriods?: readonly SoloRaidBlackoutPeriod[],
): { start: number; end: number } {
  const blackouts = normalizeBlackoutPeriods(blackoutPeriods);
  if (!blackouts.length) return { start: startMs, end: endMs };
  let start = startMs;
  let end = endMs;
  let startDay = Math.floor((start + 4 * 3_600_000) / DAY_MS);
  let endDay = Math.ceil((end + 4 * 3_600_000) / DAY_MS);
  for (const blackout of blackouts) {
    if (startDay < blackout.untilExclusiveDay && endDay > blackout.fromDay) {
      const shiftDays = blackout.untilExclusiveDay - startDay;
      start += shiftDays * DAY_MS;
      end += shiftDays * DAY_MS;
      startDay += shiftDays;
      endDay += shiftDays;
    }
  }
  return { start, end };
}

export function predictSoloRaidInterval(
  start: number,
  end: number,
  now: number,
  intervalDays: number,
  blackoutPeriods?: readonly SoloRaidBlackoutPeriod[],
) {
  const duration = end - start;
  const original = nextMedianSoloStart(start, intervalDays, duration, blackoutPeriods);
  const waiting = now > original;
  const shifted = ageSoloRaidStart(original, now, duration, blackoutPeriods);
  const offsetDays = Math.round((shifted - original) / DAY_MS);
  const noticeDate = new Date(shifted + 9 * 3_600_000 - 6 * DAY_MS).toISOString().slice(0, 10);
  return {
    label: "prediction" as const,
    status: waiting ? ("공지 대기" as const) : ("prediction" as const),
    intervalDays,
    offsetDays,
    start: new Date(shifted).toISOString(),
    end: new Date(shifted + duration).toISOString(),
    expectedNotice: new Date(`${noticeDate}T17:00:00+09:00`).toISOString(),
  };
}

export function nextMedianSoloStart(
  previous: number, intervalDays: number, duration: number, blackouts?: readonly SoloRaidBlackoutPeriod[],
) {
  const start = previous + intervalDays * DAY_MS;
  return deferSoloRaidWindowPastBlackouts(start, start + duration, blackouts).start;
}

export function ageSoloRaidStart(
  original: number, now: number, duration: number, blackouts?: readonly SoloRaidBlackoutPeriod[],
) {
  const start = original + soloRaidWaitingOffset(original, now) * DAY_MS;
  return deferSoloRaidWindowPastBlackouts(start, start + duration, blackouts).start;
}

export function soloRaidWaitingOffset(start: number, now: number) {
  const gameDay = (at: number) => Math.floor((at + 4 * 3_600_000) / DAY_MS);
  return now > start ? Math.max(1, gameDay(now) - gameDay(start) + 1) : 0;
}

/** Snap anchor + k * mean independently; never recur from an already rounded date. */
export function estimateCertifiedSoloRounds(input: {
  anchor: Pick<SoloRaidRound, "round" | "startGameDate">;
  cadence: Pick<ExactSoloRaidCadence, "numerator" | "denominator">;
  count: number;
  offsetDays?: number;
  blackoutPeriods?: readonly SoloRaidBlackoutPeriod[];
}): CertifiedSoloEstimate[] {
  const { numerator, denominator } = input.cadence;
  if (
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  )
    throw new Error("solo_raid_cadence_invalid");
  if (!Number.isSafeInteger(input.count) || input.count < 0 || input.count > 10000)
    throw new Error("solo_raid_estimate_count_invalid");
  const offset = input.offsetDays ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("solo_raid_delay_invalid");
  const blackouts = normalizeBlackoutPeriods(input.blackoutPeriods);
  const anchorDay = BigInt(dateEpoch(input.anchor.startGameDate) / DAY_MS);
  const den = BigInt(denominator);
  const week = 7n * den;
  const deferThursday = (day: number) => {
    for (const blackout of blackouts) {
      if (day < blackout.untilExclusiveDay && day + 7 > blackout.fromDay)
        day += Math.ceil((blackout.untilExclusiveDay - day) / 7) * 7;
    }
    return day;
  };
  let shiftDays = offset;
  return Array.from({ length: input.count }, (_, index) => {
    const target = anchorDay * den + BigInt(numerator) * BigInt(index + 1);
    let quotient = target / week;
    if (target < 0n && target % week !== 0n) quotient -= 1n;
    const earlier = quotient * 7n;
    const later = earlier + 7n;
    const snapped = target - earlier * den < later * den - target ? earlier : later;
    const baseDay = Number(snapped);
    // A persisted delay is relative to the first available Thursday, not the suspended one.
    if (index === 0 && offset) shiftDays += deferThursday(baseDay) - baseDay;
    const day = deferThursday(baseDay + shiftDays);
    shiftDays = day - baseDay;
    return {
      round: input.anchor.round + index + 1,
      startGameDate: new Date(day * DAY_MS).toISOString().slice(0, 10),
    };
  });
}

function normalizeBlackoutPeriods(periods?: readonly SoloRaidBlackoutPeriod[]) {
  if (!periods?.length) return [];
  return periods
    .map((period) => {
      if (typeof period.id !== "string" || !period.id.trim())
        throw new Error("solo_raid_blackout_invalid");
      const fromDay = dateEpoch(period.fromGameDate) / DAY_MS;
      const untilDay = dateEpoch(period.untilGameDate) / DAY_MS;
      if (untilDay < fromDay) throw new Error("solo_raid_blackout_invalid");
      return { fromDay, untilExclusiveDay: untilDay + 1 };
    })
    .sort((left, right) => left.fromDay - right.fromDay || left.untilExclusiveDay - right.untilExclusiveDay);
}

export function soloRaidSourceUrl(entry: SoloRaidRound) {
  return `${NAVER_DETAIL_PREFIX}${entry.sourceFeedId}`;
}

export function deriveSoloRaidCadenceDays(additionalStartGameDates: readonly string[] = []) {
  const latestKnown = dateEpoch(SOLO_RAID_ROUND_HISTORY.at(-1)?.startGameDate ?? "");
  const starts = [
    ...SOLO_RAID_ROUND_HISTORY.map((entry) => entry.startGameDate),
    ...additionalStartGameDates.filter((value) => dateEpoch(value) > latestKnown),
  ];
  return summarizeSoloRaidCadence([...new Set(starts)]).medianDays;
}

export function summarizeSoloRaidCadence(
  startGameDates: readonly string[],
): SoloRaidCadenceSummary {
  if (startGameDates.length < 2) throw new Error("solo_raid_history_too_short");
  const epochs = startGameDates.map(dateEpoch);
  for (let index = 1; index < epochs.length; index += 1) {
    if ((epochs[index] ?? 0) <= (epochs[index - 1] ?? 0)) {
      throw new Error("solo_raid_history_not_strictly_increasing");
    }
  }
  const intervals = epochs.slice(1).map((value, index) => {
    const days = (value - (epochs[index] ?? value)) / DAY_MS;
    if (!Number.isInteger(days) || days <= 0) throw new Error("solo_raid_interval_invalid");
    return days;
  });
  const sorted = [...intervals].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const medianDays =
    sorted.length % 2 === 1
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  const frequency: Record<number, number> = {};
  for (const days of intervals) frequency[days] = (frequency[days] ?? 0) + 1;
  return {
    rounds: epochs.length,
    intervals: intervals.length,
    medianDays,
    meanDays: intervals.reduce((sum, days) => sum + days, 0) / intervals.length,
    minimumDays: Math.min(...intervals),
    maximumDays: Math.max(...intervals),
    frequency,
  };
}

function round(
  roundNumber: number,
  startGameDate: string,
  status: SoloRaidRoundStatus,
  sourceFeedId: number,
): SoloRaidRound {
  return { round: roundNumber, startGameDate, status, sourceFeedId };
}

function dateEpoch(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("solo_raid_game_date_invalid");
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) !== value)
    throw new Error("solo_raid_game_date_invalid");
  return epoch;
}
