import { describe, expect, it } from "vitest";
import {
  canServeVerifiedPublicReadOnlyForecast,
  evaluateUsageGuardStatus,
  usageGuardLeaseDeadlineMs,
  type UsageGuardState,
} from "./usageGuard";

const state: UsageGuardState = {
  action: "normal",
  observedAt: "2026-09-01T00:00:00Z",
  periodStart: "2026-09-01T00:00:00Z",
  periodEnd: "2026-10-01T00:00:00Z",
  evidenceHash: "a".repeat(64),
};
const at = (minutes: number) => Date.parse(state.observedAt) + minutes * 60_000;

describe("exclusive guard lease deadlines", () => {
  const forecast = "production_forecast_automation";
  const verifiedRead = { allowVerifiedPublicReadOnly: true };

  it("caps automation at 45:00 even on a warm 44:59 hit", () => {
    expect(usageGuardLeaseDeadlineMs(state, forecast, at(45) - 1000)).toBe(at(45));
    expect(usageGuardLeaseDeadlineMs(state, forecast, at(45))).toBe(0);
    expect(usageGuardLeaseDeadlineMs(state, "admin_write", at(45), verifiedRead)).toBe(0);
  });

  it("caps the verified read-only grace at 120:00 even on a warm 119:59 hit", () => {
    expect(usageGuardLeaseDeadlineMs(state, forecast, at(120) - 1000, verifiedRead)).toBe(at(120));
    expect(usageGuardLeaseDeadlineMs(state, forecast, at(120), verifiedRead)).toBe(0);
    const staged = { ...state, action: "disable_staging" as const };
    expect(usageGuardLeaseDeadlineMs(staged, forecast, at(45) - 1000, verifiedRead)).toBe(at(45));
    expect(usageGuardLeaseDeadlineMs(staged, forecast, at(45), verifiedRead)).toBe(0);
  });

  it("expires a verified read at the billing boundary even with 70 minutes of grace left", () => {
    const end = at(50) + 1000;
    const expiring = { ...state, periodEnd: new Date(end).toISOString() };
    expect(usageGuardLeaseDeadlineMs(expiring, forecast, at(50), verifiedRead)).toBe(end);
    expect(usageGuardLeaseDeadlineMs(expiring, forecast, end, verifiedRead)).toBe(0);
  });
});

describe("verified public read-only forecast policy", () => {
  it.each(["normal", "warning"] as const)("separates warning, read-only grace, and hard stop for %s", action => {
    const evaluate = (age: number) => evaluateUsageGuardStatus({ ...state, action }, at(age));
    expect(evaluate(29.99)).toMatchObject({
      storedAction: action, effectiveAction: action, telemetryWarning: false, telemetryOnlyDegraded: false,
      degradationReason: action === "normal" ? "none" : "quota_threshold",
    });
    expect(evaluate(30)).toMatchObject({
      effectiveAction: action, ageMinutes: 30, telemetryWarning: true, degradationReason: "telemetry_stale_warning",
    });
    for (const age of [45, 119.99]) {
      const status = evaluate(age);
      expect(status).toMatchObject({
        storedAction: action, effectiveAction: "disable_forecast_production",
        telemetryWarning: false, telemetryOnlyDegraded: true,
      });
      expect(canServeVerifiedPublicReadOnlyForecast(status)).toBe(true);
    }
    const stopped = evaluate(120);
    expect(stopped).toMatchObject({
      effectiveAction: "hard_stop", telemetryOnlyDegraded: false, degradationReason: "telemetry_stale_hard_stop",
    });
    expect(canServeVerifiedPublicReadOnlyForecast(stopped)).toBe(false);
  });

  it.each(["disable_forecast_production", "disable_statistics_writes", "hard_stop"] as const)(
    "does not reinterpret a quota stop (%s) as telemetry-only", action => {
      for (const age of [0, 30, 45]) {
        const status = evaluateUsageGuardStatus({ ...state, action }, at(age));
        expect(status).toMatchObject({ effectiveAction: action, degradationReason: "quota_threshold",
          telemetryOnlyDegraded: false, telemetryWarning: false });
        expect(canServeVerifiedPublicReadOnlyForecast(status)).toBe(false);
      }
    },
  );

  it("respects an effective staging-only stop but never gives it the read-only grace", () => {
    const staged = { ...state, action: "disable_staging" as const };
    expect(canServeVerifiedPublicReadOnlyForecast(evaluateUsageGuardStatus(staged, at(30)))).toBe(true);
    const status = evaluateUsageGuardStatus(staged, at(45));
    expect(status.telemetryOnlyDegraded).toBe(false);
    expect(canServeVerifiedPublicReadOnlyForecast(status)).toBe(false);
  });

  it("cannot use the grace window across an invalid time contract", () => {
    const status = evaluateUsageGuardStatus({ ...state, periodEnd: new Date(at(45)).toISOString() }, at(45));
    expect(status).toMatchObject({ effectiveAction: "hard_stop", ageMinutes: null,
      degradationReason: "time_contract_invalid", telemetryWarning: false, telemetryOnlyDegraded: false });
    expect(canServeVerifiedPublicReadOnlyForecast(status)).toBe(false);
  });
});
