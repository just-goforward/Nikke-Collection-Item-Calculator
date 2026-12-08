import {
  add,
  div,
  eq,
  fromWire,
  mul,
  ONE,
  type Q,
  q,
  sub,
  sum,
  toWire,
  type WireQ,
  ZERO,
} from "./certifiedRational.ts";
import { buildSnapshot } from "./certifiedSupplyBuild.ts";
import {
  type CertifiedLawOptions,
  type CertifiedLawRef,
  type CohortTuple,
  convolveCertifiedDistributions,
  type DispatchCohort,
  type ExactSupplyOutcome,
  getCertifiedLawDistribution,
  getCertifiedLawExpectedGain,
  type Triple,
} from "./certifiedSupplyLaws.ts";
import type * as Model from "./certifiedSupplyModel.ts";
import {
  cloneJsonWith,
  createCertifiedSupplyRule as createRule,
  DAY_MS,
  DEFAULT_PERSONAL_COHORT_WEIGHTS as DEFAULT_COHORT_WEIGHTS,
  dateStart,
  FIXED_DISPATCH_COHORT_WEIGHTS,
  freezeJson,
  isDeeplyFrozen,
  iso,
  LEGACY_PERSONAL_COHORT_WEIGHTS,
  linkCertifiedSoloAnnouncement as linkAnnouncement,
  ruleAt,
  CERTIFIED_SUPPLY_VERSION as SUPPLY_VERSION,
  timestamp,
  transitionCertifiedSoloDelay as transitionDelay,
} from "./certifiedSupplyModel.ts";
import {
  assertFutureLawIndependence,
  assertV3RuntimeLaws,
  validateSnapshot,
} from "./certifiedSupplyValidation.ts";
import { certifiedVersionPolicy } from "./certifiedVersionPolicy.ts";
import { gameDayKey, gameDayStartMs } from "./gameDay.ts";
import { ageSoloRaidStart, nextMedianSoloStart } from "./soloRaidCadence.ts";

export const CERTIFIED_SUPPLY_VERSION = SUPPLY_VERSION;
export const DEFAULT_PERSONAL_COHORT_WEIGHTS = DEFAULT_COHORT_WEIGHTS;
export type PersonalCohortWeights = Model.PersonalCohortWeights;
export type SnapshotCohortWeights = Model.SnapshotCohortWeights;
export type CertifiedSourceStatus = Model.CertifiedSourceStatus;
export type CertifiedSoloRound = Model.CertifiedSoloRound;
export type CertifiedSoloDelayState = Model.CertifiedSoloDelayState;
export type CertifiedSupplyEvent = Model.CertifiedSupplyEvent;
export type CertifiedSupplyRule = Model.CertifiedSupplyRule;
export type CertifiedHistoryCoverage = Model.CertifiedHistoryCoverage;
export type CertifiedSupplyCoverageWindow = Model.CertifiedSupplyCoverageWindow;
export type CertifiedSupplySnapshot = Model.CertifiedSupplySnapshot;
export type CertifiedSupplyBuildInput = Model.CertifiedSupplyBuildInput;
export type CertifiedSupplyGrant = Model.CertifiedSupplyGrant;
export type CertifiedSoloSegment = Model.CertifiedSoloSegment;
export type CertifiedDailySupply = Model.CertifiedDailySupply;
export type CertifiedSupplyPeriod = Model.CertifiedSupplyPeriod;
export type CertifiedSupplyComparison = Model.CertifiedSupplyComparison;

export function createCertifiedSupplyRule(
  from: string,
  until: string | null = null,
): CertifiedSupplyRule {
  return createRule(from, until);
}
export function linkCertifiedSoloAnnouncement(
  estimates: Parameters<typeof Model.linkCertifiedSoloAnnouncement>[0],
  date: string,
  round?: number,
): number {
  return linkAnnouncement(estimates, date, round);
}
export function transitionCertifiedSoloDelay(
  input: Parameters<typeof Model.transitionCertifiedSoloDelay>[0],
): CertifiedSoloDelayState {
  return transitionDelay(input);
}
export function buildCertifiedSupplySnapshot(
  input: CertifiedSupplyBuildInput,
): CertifiedSupplySnapshot {
  return buildSnapshot(input);
}
export const createCertifiedSupplySnapshot = buildCertifiedSupplySnapshot;
export function isCertifiedEventModeled(
  snapshot: CertifiedSupplySnapshot,
  event: CertifiedSupplyEvent,
  asOf: string = snapshot.asOf,
): boolean {
  if (event.cancelled) return false;
  if (event.kind !== "solo") return true;
  const round = snapshot.soloRounds.find((candidate) => candidate.round === event.round);
  if (!round) return true; // Explicit finite-law fixtures may omit a round ledger.
  return (
    round.status !== "unverified" &&
    !(round.status === "estimated" && dateStart(round.startGameDate) <= timestamp(asOf))
  );
}

/** Prior-day claims require a sourced, still-open window; null never implies indefinite claims. */
export function isCertifiedEventClaimable(
  snapshot: CertifiedSupplySnapshot,
  event: CertifiedSupplyEvent,
  asOf: string = snapshot.asOf,
): boolean {
  const now = timestamp(asOf);
  const explicitWindow = event.expiresAt !== undefined && event.expiresAt !== null;
  return (
    isCertifiedEventModeled(snapshot, event, asOf) &&
    timestamp(event.at) <= now &&
    (event.gameDate === gameDayKey(now) || explicitWindow) &&
    (event.expiresAt === undefined || event.expiresAt === null || timestamp(event.expiresAt) > now)
  );
}

export function assertCertifiedFutureLawIndependence(snapshot: CertifiedSupplySnapshot): void {
  assertFutureLawIndependence(snapshot);
}

/** Recompute query windows without generating or extending adopted authority. */
export function viewCertifiedSupplySnapshot(
  snapshot: CertifiedSupplySnapshot,
  asOf: string,
): CertifiedSupplySnapshot {
  const now = timestamp(asOf);
  if (snapshot.cadence.version === "observed-median-v2")
    snapshot = ageMedianSnapshot(snapshot, now);
  const today = gameDayStartMs(now);
  const authorityFrom = timestamp(snapshot.coverage.from);
  const authorityUntil = timestamp(snapshot.coverage.until);
  const sourceAuthority = snapshot.sourceAuthority;
  const sourceAuthorityExpired = Boolean(sourceAuthority && (
    now < timestamp(sourceAuthority.approvedAt) ||
    now >= timestamp(sourceAuthority.freshUntil) ||
    today !== gameDayStartMs(timestamp(sourceAuthority.observedAt)) ||
    today - certifiedVersionPolicy(snapshot.version).historyDays * DAY_MS < timestamp(sourceAuthority.from) ||
    today + 57 * DAY_MS > timestamp(sourceAuthority.until)
  ));
  const soloRounds = snapshot.soloRounds.map(
    (round): CertifiedSoloRound =>
      snapshot.cadence.version !== "observed-median-v2" &&
      round.status === "estimated" &&
      dateStart(round.startGameDate) <= now
        ? { ...round, status: "unverified", endGameDate: null }
        : round,
  );
  const rewindow = (
    old: CertifiedSupplyCoverageWindow,
    from: number,
    until: number,
  ): CertifiedSupplyCoverageWindow => {
    const missing = old.missing.filter(
      (reason) =>
        !["authority_coverage", "unverified_solo_rounds", "ongoing_unverified_round"].includes(
          reason,
        ),
    );
    if (from < authorityFrom || until > authorityUntil) missing.push("authority_coverage");
    if (sourceAuthorityExpired && !missing.includes("source_authority_expired"))
      missing.push("source_authority_expired");
    for (
      let at = Math.max(from, authorityFrom);
      at < Math.min(until, authorityUntil);
      at += DAY_MS
    ) {
      if (!ruleAt(snapshot.rules, at) && !missing.includes("reward_rules"))
        missing.push("reward_rules");
    }
    if (
      soloRounds.some(
        (round) =>
          round.status === "unverified" &&
          dateStart(round.startGameDate) >= from &&
          dateStart(round.startGameDate) < until,
      )
    )
      missing.push("unverified_solo_rounds");
    return {
      from: iso(from),
      until: iso(until),
      days: (until - from) / DAY_MS,
      complete: missing.length === 0,
      missing,
    };
  };
  const pastDays = certifiedVersionPolicy(snapshot.version).historyDays;
  const past = rewindow(snapshot.coverage.past, today - pastDays * DAY_MS, today);
  const future = rewindow(snapshot.coverage.future, today + DAY_MS, today + 57 * DAY_MS);
  return freezeJson({
    ...snapshot,
    asOf: iso(now),
    sourceStatus: sourceAuthorityExpired ? "uncertain" : snapshot.sourceStatus,
    soloRounds,
    coverage: { ...snapshot.coverage, currentDay: gameDayKey(today), past, future },
    warnings: [
      ...new Set([
        ...snapshot.warnings,
        ...(sourceAuthorityExpired ? ["source_authority_expired"] : []),
        ...soloRounds
          .filter(
            (round) =>
              round.status === "unverified" &&
              dateStart(round.startGameDate) >= today - 63 * DAY_MS,
          )
          .map((round) => `unverified_solo_round:r${round.round}`),
        ...(soloRounds.some(
          (round) =>
            round.status === "unverified" &&
            dateStart(round.startGameDate) <= today &&
            dateStart(round.startGameDate) + 7 * DAY_MS > today + DAY_MS,
        )
          ? ["ongoing_unverified_round_excluded"]
          : []),
        ...(past.missing.includes("authority_coverage") ||
        future.missing.includes("authority_coverage")
          ? ["query_outside_adopted_authority_coverage"]
          : []),
      ]),
    ],
  });
}

/** Rewindow predictions only; never enlarge the adopted authority coverage. */
function ageMedianSnapshot(
  snapshot: CertifiedSupplySnapshot,
  now: number,
): CertifiedSupplySnapshot {
  const first = snapshot.soloRounds.find(
    (round) => round.round === snapshot.delayState.anchorRound + 1,
  );
  const segment = first?.segments?.[0];
  if (!first || !segment) return snapshot;
  const blackouts = snapshot.soloBlackoutPeriods;
  const previousStart = timestamp(segment.effectiveFrom);
  const duration = timestamp(segment.effectiveUntil) - previousStart;
  const start = previousStart - snapshot.delayState.offsetDays * DAY_MS;
  const nextStart = ageSoloRaidStart(start, now, duration, blackouts);
  const offsetDays = (nextStart - start) / DAY_MS;
  const delta = nextStart - previousStart;
  const sourceIds = first.sourceIds.map((id, index) => {
    if (index === 2) return offsetDays ? "공지 대기" : "prediction";
    if (id.startsWith("predicted-notice:"))
      return id.slice(0, 17) + iso(timestamp(id.slice(17)) + delta);
    if (id.startsWith("predicted-alternative:")) {
      const original = timestamp(first.sourceIds[index + 1]?.slice(27) ?? "");
      return id.slice(0, 22) + iso(ageSoloRaidStart(original, now, duration, blackouts));
    }
    return id;
  });
  // `now` reaches the result only through offsetDays (and its delta) and the derived
  // sourceIds, so equal keys yield byte-identical aged snapshots. Reuse is limited to
  // deeply frozen inputs, whose content cannot change after the first computation.
  const reusable = isDeeplyFrozen(snapshot);
  const key = reusable ? JSON.stringify([offsetDays, sourceIds]) : "";
  const entries = reusable ? agedMedianSnapshots.get(snapshot) : undefined;
  const reused = entries?.get(key);
  if (reused) return reused;
  const roundShifts = new Map<number, number>();
  if (blackouts?.length) {
    let projected = nextStart;
    const estimates = snapshot.soloRounds.filter((round) => round.status === "estimated");
    for (const round of estimates.sort((a, b) => a.round - b.round)) {
      roundShifts.set(round.round, dateStart(gameDayKey(projected)) - dateStart(round.startGameDate));
      projected = nextMedianSoloStart(projected, snapshot.cadence.medianDays!, duration, blackouts);
    }
  }
  // These are the closed JSON wire fields of predicted rounds, segments and events.
  // Transform only selected predictions; confirmed records and the frozen input stay intact.
  const shifted = <T>(entry: T, shift: number): T =>
    cloneJsonWith(entry, (key, value) => {
      if (key === "sourceIds") return sourceIds;
      if (typeof value !== "string") return value;
      if (/^(at|effectiveFrom|effectiveUntil|expiresAt)$/.test(key))
        return iso(timestamp(value) + shift);
      if (/^(gameDate|(start|end|rewardFrom|rewardUntil)GameDate)$/.test(key))
        return gameDayKey(dateStart(value) + shift);
      return value;
    }) as T;
  const aged: CertifiedSupplySnapshot = {
    ...snapshot,
    delayState: { ...snapshot.delayState, offsetDays },
    soloRounds: snapshot.soloRounds.map((round) =>
      round.status === "estimated"
        ? shifted({ ...round, segments: round.segments ?? [] }, roundShifts.get(round.round) ?? delta)
        : round,
    ),
    events: snapshot.events.flatMap((event) => {
      if (event.kind !== "solo" || event.status !== "estimated") return [event];
      const next = shifted(
        { ...event, expiresAt: event.expiresAt ?? null },
        roundShifts.get(event.round!) ?? delta,
      );
      const at = timestamp(next.at);
      if (at < timestamp(snapshot.coverage.from) || at >= timestamp(snapshot.coverage.until)) return [];
      if (blackouts?.length && next.gameDate !== event.gameDate) {
        const rule = ruleAt(snapshot.rules, dateStart(next.gameDate));
        const refs = rule?.soloDays[next.dayNumber! - 1];
        if (!rule || !refs) throw new Error("certified_solo_segment_reward_rule_missing");
        return [{ ...next, refs, ruleId: rule.id }];
      }
      return [next];
    }),
  };
  if (!reusable) return aged;
  // The caller deep-freezes the view, which reaches every part of `aged`; freezing here
  // first only makes the shared copy immutable. The per-snapshot map stays bounded.
  const values = entries ?? new Map<string, CertifiedSupplySnapshot>();
  const oldest = values.keys().next();
  if (values.size >= AGED_MEDIAN_SNAPSHOT_LIMIT && !oldest.done) values.delete(oldest.value);
  values.set(key, freezeJson(aged));
  agedMedianSnapshots.set(snapshot, values);
  return aged;
}

// Module-wide but authority-free: each value is a pure function of its immutable,
// weakly held snapshot key; at most 128 aged copies (FIFO) per live snapshot.
const AGED_MEDIAN_SNAPSHOT_LIMIT = 128;
const agedMedianSnapshots = new WeakMap<
  CertifiedSupplySnapshot,
  Map<string, CertifiedSupplySnapshot>
>();

export function certifiedCohortWeights(
  weights?: SnapshotCohortWeights,
  version: Model.CertifiedSupplyVersion = CERTIFIED_SUPPLY_VERSION,
): CohortTuple<Q> {
  const policy = certifiedVersionPolicy(version);
  const legacy = policy.cohortCount === 3 && !policy.fixedDispatch;
  const selected =
    weights ??
    (policy.fixedDispatch
      ? FIXED_DISPATCH_COHORT_WEIGHTS
      : legacy
        ? LEGACY_PERSONAL_COHORT_WEIGHTS
        : DEFAULT_PERSONAL_COHORT_WEIGHTS);
  if (selected.length !== policy.cohortCount) throw new Error("certified_cohort_weights_invalid");
  const values = selected.map(fromWire) as [Q, Q, Q] | [Q, Q, Q, Q];
  if (values.some((weight) => weight.n < 0n) || !eq(sum(values), ONE))
    throw new Error("certified_cohort_weights_invalid");
  if (
    policy.fixedDispatch &&
    !values.every((value, index) => {
      const fixed = FIXED_DISPATCH_COHORT_WEIGHTS[index];
      return fixed !== undefined && eq(value, fromWire(fixed));
    })
  )
    throw new Error("certified_cohort_weights_invalid");
  return values;
}

export function expectedCertifiedRefs(
  refs: readonly CertifiedLawRef[],
  weights: CohortTuple<Q>,
  options: CertifiedLawOptions,
): [Q, Q, Q] {
  const result: [Q, Q, Q] = [ZERO, ZERO, ZERO];
  for (const cohort of [0, 1, 2, 3] as const) {
    const weight = weights[cohort];
    if (!weight || weight.n === 0n) continue;
    for (const ref of refs) {
      const gain = getCertifiedLawExpectedGain(ref, cohort, options);
      for (const k of [0, 1, 2] as const) result[k] = add(result[k], mul(weight, gain[k]));
    }
  }
  return result;
}

export function deriveCertifiedDailySupply(
  snapshot: CertifiedSupplySnapshot,
  weights?: SnapshotCohortWeights,
  options: CertifiedLawOptions = {},
): CertifiedDailySupply[] {
  const personal = certifiedCohortWeights(weights, snapshot.version);
  const current = dateStart(snapshot.coverage.currentDay);
  const days: CertifiedDailySupply[] = [];
  const expectationCache = new Map<string, readonly [Q, Q, Q]>();
  const pastDays = certifiedVersionPolicy(snapshot.version).historyDays;
  for (
    let at = Math.max(current - pastDays * DAY_MS, timestamp(snapshot.coverage.from));
    at <= current + 56 * DAY_MS && at < timestamp(snapshot.coverage.until);
    at += DAY_MS
  ) {
    options.checkBudget?.();
    const events = snapshot.events.filter(
      (event) => event.gameDate === gameDayKey(at) && isCertifiedEventModeled(snapshot, event),
    );
    const dayRefs = events.flatMap((event) => event.refs);
    const key = JSON.stringify(dayRefs);
    let gain = expectationCache.get(key);
    if (!gain) {
      gain = expectedCertifiedRefs(dayRefs, personal, { ...options, laws: snapshot.laws });
      expectationCache.set(key, gain);
    }
    const offset = (at - current) / DAY_MS;
    let complete: boolean;
    if (offset < 0) complete = snapshot.coverage.past.complete;
    else if (offset > 0) complete = snapshot.coverage.future.complete;
    else complete = Boolean(ruleAt(snapshot.rules, at));
    days.push({
      gameDate: gameDayKey(at),
      at: iso(at),
      offset,
      events,
      expectedGain: gain.map(toWire) as [WireQ, WireQ, WireQ],
      complete,
      estimated: events.some((event) => event.status === "estimated"),
    });
  }
  return days;
}

export function compareCertifiedSupplyPeriods(
  snapshot: CertifiedSupplySnapshot,
  weights?: SnapshotCohortWeights,
): CertifiedSupplyComparison {
  snapshot = viewCertifiedSupplySnapshot(snapshot, snapshot.asOf);
  const daily = deriveCertifiedDailySupply(snapshot, weights);
  const period = (window: CertifiedSupplyCoverageWindow): CertifiedSupplyPeriod => {
    const days = daily.filter(
      (day) =>
        timestamp(day.at) >= timestamp(window.from) && timestamp(day.at) < timestamp(window.until),
    );
    const total: [Q, Q, Q] = [ZERO, ZERO, ZERO];
    for (const day of days)
      for (const k of [0, 1, 2] as const) total[k] = add(total[k], fromWire(day.expectedGain[k]));
    const events = days.flatMap((day) => day.events);
    return {
      from: days[0]?.at ?? window.from,
      until: window.until,
      days: days.length,
      total: total.map(toWire) as [WireQ, WireQ, WireQ],
      dailyAverage: total.map((value) =>
        toWire(days.length ? div(value, q(days.length)) : ZERO),
      ) as [WireQ, WireQ, WireQ],
      shopDays: events.filter((event) => event.kind === "shop").length,
      confirmedRaidDays: events.filter(
        (event) => event.kind === "solo" && event.status === "confirmed",
      ).length,
      estimatedRaidDays: events.filter(
        (event) => event.kind === "solo" && event.status === "estimated",
      ).length,
      unverifiedRounds: snapshot.soloRounds
        .filter(
          (round) =>
            round.status === "unverified" &&
            dateStart(round.startGameDate) >= timestamp(window.from) &&
            dateStart(round.startGameDate) < timestamp(window.until),
        )
        .map((round) => round.round),
      complete: window.complete,
      missing: window.missing,
    };
  };
  const past = period(snapshot.coverage.past);
  const future = period(snapshot.coverage.future);
  const percentChange = ([0, 1, 2] as const).map((k) => {
    const before = fromWire(past.dailyAverage[k]);
    return !past.complete || !future.complete || before.n === 0n
      ? null
      : toWire(mul(div(sub(fromWire(future.dailyAverage[k]), before), before), q(100)));
  }) as [WireQ | null, WireQ | null, WireQ | null];
  const currentDay = daily.find((day) => day.offset === 0) ?? {
    gameDate: snapshot.coverage.currentDay,
    at: iso(dateStart(snapshot.coverage.currentDay)),
    offset: 0,
    events: [],
    expectedGain: [toWire(ZERO), toWire(ZERO), toWire(ZERO)] as const,
    complete: false,
    estimated: false,
  };
  return {
    past,
    future,
    currentDay,
    percentChange,
    comparisonBasis: "modeled_available_rewards",
    partial: !past.complete || !future.complete,
  };
}
export const comparePeriods = compareCertifiedSupplyPeriods;
export function certifiedRecurringRate(
  snapshot: CertifiedSupplySnapshot,
  weights?: SnapshotCohortWeights,
  options: CertifiedLawOptions = {},
): readonly [Q, Q, Q] {
  const personal = certifiedCohortWeights(weights, snapshot.version);
  const rule = ruleAt(snapshot.rules, dateStart(snapshot.coverage.currentDay));
  if (!rule) throw new Error("certified_current_supply_rule_missing");
  const lawOptions = { ...options, laws: snapshot.laws };
  const dispatch = expectedCertifiedRefs(rule.dispatch, personal, lawOptions);
  const shop = expectedCertifiedRefs(
    [...rule.normalShop, ...(rule.weeklyFixed ?? [])],
    personal,
    lawOptions,
  );
  const solo = expectedCertifiedRefs(rule.soloDays.flat(), personal, lawOptions);
  const mean = q(snapshot.cadence.numerator, snapshot.cadence.denominator);
  const rate = ([0, 1, 2] as const).map((k) =>
    add(add(dispatch[k], div(shop[k], q(7))), div(solo[k], mean)),
  ) as [Q, Q, Q];
  if (rate.some((value) => value.n < 0n)) throw new Error("negative_recurring_rate");
  return rate;
}
export const recurringRates = certifiedRecurringRate;
export function certifiedFixedPriceWeights(
  snapshot: CertifiedSupplySnapshot,
  weights: SnapshotCohortWeights | undefined,
  initialRaw: Triple,
  options: CertifiedLawOptions = {},
): readonly [Q, Q, Q] {
  if (initialRaw.length !== 3 || initialRaw.some((raw) => !Number.isSafeInteger(raw) || raw < 0))
    throw new Error("certified_initial_raw_pieces_invalid");
  const rate = certifiedRecurringRate(snapshot, weights, options);
  return ([0, 1, 2] as const).map((k) => {
    const denominator = add(q(initialRaw[k]), rate[k]);
    if (denominator.n === 0n) throw new Error("zero_price_denominator");
    return div(ONE, denominator);
  }) as [Q, Q, Q];
}
export function getCertifiedEventDistribution(
  event: CertifiedSupplyEvent,
  cohort: DispatchCohort,
  options: CertifiedLawOptions = {},
): readonly ExactSupplyOutcome[] {
  let rows: readonly ExactSupplyOutcome[] = [{ pieces: [0, 0, 0], mass: ONE }];
  if (event.cancelled) return rows;
  for (const ref of event.refs)
    rows = convolveCertifiedDistributions(
      rows,
      getCertifiedLawDistribution(ref, cohort, options),
      options.checkBudget,
    );
  return rows;
}

export function assertCertifiedSupplySnapshot(
  value: unknown,
  checkBudget?: () => void,
): CertifiedSupplySnapshot {
  return validateSnapshot(value, checkBudget);
}
/** Historical snapshots remain readable; new runtime authority uses the v3 allowlist. */
export function assertCertifiedRuntimeSupplySnapshot(value: unknown): CertifiedSupplySnapshot {
  const snapshot = assertCertifiedSupplySnapshot(value);
  if (!certifiedVersionPolicy(snapshot.version).physicalLaws)
    throw new Error("unsupported_forecast_version");
  assertV3RuntimeLaws(snapshot);
  return snapshot;
}
export function isCertifiedSupplySnapshot(value: unknown): value is CertifiedSupplySnapshot {
  try {
    assertCertifiedSupplySnapshot(value);
    return true;
  } catch {
    return false;
  }
}
