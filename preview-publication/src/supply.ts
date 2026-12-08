import { add, type Q, toNumber, ZERO } from "../../shared/certifiedRational.ts";
import { certifiedCohortWeights, type CertifiedSupplySnapshot, expectedCertifiedRefs } from "../../shared/certifiedSupply.ts";
import type { CertifiedLawRef } from "../../shared/certifiedSupplyLaws.ts";
import { ruleAt } from "../../shared/certifiedSupplyModel.ts";
import { GAME_DAY_MS, gameDayKey, gameDayStartMs } from "../../shared/gameDay.ts";
import type { CalendarFact } from "./calendar.ts";

export const SUPPLY_RULE = "schedule-kit-v4:documented-physical-supply-v2";
type Occurrence = {
  source: "dispatch" | "normal-shop" | "weekly" | "solo";
  at: string;
  refs: readonly CertifiedLawRef[];
};

export function conditionalTimeline(snapshot: CertifiedSupplySnapshot, events: readonly CalendarFact[], now: number) {
  if (snapshot.version !== "certified-daily-v4" || snapshot.rules.length !== 1 || Date.parse(snapshot.asOf) > now)
    throw Error("unsupported_supply_basis");
  const rule = snapshot.rules[0];
  if (rule.id !== SUPPLY_RULE || !rule.weeklyFixed?.length || rule.soloDays.length !== 7)
    throw Error("unsupported_supply_rule");
  const today = gameDayStartMs(now);
  const periods = events.filter(event => event.kind === "solo")
    .map(event => ({ start: Date.parse(event.startsAt), end: Date.parse(event.endsAt) }));
  const row = (day: number) => {
    const at = today + day * GAME_DAY_MS;
    if (ruleAt(snapshot.rules, at) !== rule || ruleAt(snapshot.rules, at + GAME_DAY_MS - 1) !== rule)
      throw Error("supply_rule_window");
    const weekday = new Date(at + 9 * 36e5).getUTCDay();
    const reset = new Date(at).toISOString();
    const occurrences: Occurrence[] = [{ source: "dispatch", at: reset, refs: rule.dispatch }];
    if (weekday === 2) occurrences.push({ source: "normal-shop", at: reset, refs: rule.normalShop });
    if (weekday === 3) occurrences.push({ source: "weekly", at: reset, refs: rule.weeklyFixed! });
    for (const { start, end } of periods) {
      const index = (at - gameDayStartMs(start)) / GAME_DAY_MS;
      const open = Math.max(at, start);
      if (index >= 0 && index < rule.soloDays.length && open < end)
        occurrences.push({ source: "solo", at: new Date(open).toISOString(), refs: rule.soloDays[index] });
    }
    return { day, gameDay: gameDayKey(at), occurrences };
  };
  const days = Array.from({ length: 14 }, (_, i) => row(i + 1));
  const weights = certifiedCohortWeights(undefined, snapshot.version);
  const gains = new Map<readonly CertifiedLawRef[], [Q, Q, Q]>();
  const cumulative: [Q, Q, Q] = [ZERO, ZERO, ZERO];
  const summary = days.map(({ day, gameDay, occurrences }) => {
    const daily: [Q, Q, Q] = [ZERO, ZERO, ZERO];
    for (const { refs } of occurrences) {
      let gain = gains.get(refs);
      if (!gain) {
        gain = expectedCertifiedRefs(refs, weights, { laws: snapshot.laws });
        gains.set(refs, gain);
      }
      for (const k of [0, 1, 2] as const) daily[k] = add(daily[k], gain[k]);
    }
    for (const k of [0, 1, 2] as const) cumulative[k] = add(cumulative[k], daily[k]);
    return { day, gameDay, daily: daily.map(toNumber), cumulative: cumulative.map(toNumber), sources: occurrences.map(o => o.source) };
  });
  return { days, summary, today: () => row(0) };
}
