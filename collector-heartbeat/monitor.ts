import type { CloudflareQuotaAction } from "../shared/d1QuotaEvidence.ts";
import type { UsageGuardHeartbeat } from "../usage-guard/src/heartbeat.ts";

type Reply = Awaited<ReturnType<UsageGuardHeartbeat["status"]>>;
type Report = Extract<Reply, { observedAt: string }>;
type Family = "collector" | "pulse" | "unknown" | "telemetry" | "quota" | "retained" | "clock";
type Alert = { family: Family; rank: number; reason: string; detail: string };
type Delivery = { rank: number; at: number };
type History = Partial<Record<Family, Delivery>>;
const DAY = 86_400;
const DELAYS = {
  1: {
    reason: "usage-measurement-delayed",
    impact: "Check the next usage reading and the latest guard error.",
  },
  2: {
    reason: "usage-delay-forecast-paused",
    impact: "Production forecast automation is restricted.",
  },
  3: { reason: "usage-delay-hard-stop", impact: "Protected operations are stopped." },
};
const HISTORY = "sent:v2";
const ACTIONS = {
  normal: "No quota restriction is in force.",
  warning: "The usage warning threshold was reached.",
  disable_staging: "Staging automation is restricted.",
  disable_forecast_production: "Production forecast automation is restricted.",
  disable_statistics_writes: "Statistics writes are restricted.",
  hard_stop: "The usage guard has stopped protected operations.",
} satisfies Record<CloudflareQuotaAction, string>;
const stages = Object.keys(ACTIONS);

function validReport(data: Reply): data is Report {
  return (
    data?.version === 1 &&
    data.timeBlocked !== true &&
    Number.isSafeInteger(data.ageSeconds) &&
    data.ageSeconds >= 0 &&
    typeof data.pulseStale === "boolean" &&
    (data.pulseStale ? data.ageSeconds >= 1799 : data.ageSeconds < 1800) &&
    typeof data.observedAt === "string" &&
    Number.isFinite(Date.parse(data.observedAt)) &&
    stages.includes(data.measured) &&
    stages.includes(data.applied) &&
    stages.indexOf(data.applied) >= stages.indexOf(data.measured) &&
    typeof data.releasePending === "boolean" &&
    !(data.releasePending && data.applied === "normal") &&
    ["completed", "failure", "running"].includes(data.latest)
  );
}

function usageAlerts(report: Reply, rejected: boolean): Alert[] {
  const unknown: Alert = {
    family: "unknown",
    rank: 1,
    reason: "usage-guard-unavailable",
    detail:
      "The guard state could not be verified. Check the guard runs, billing period and accepted observation.",
  };
  if (report?.version === 1 && report.timeBlocked === true) {
    return [
      {
        family: "clock",
        rank: 1,
        reason: "usage-period-hard-stop",
        detail:
          "Protected operations are stopped. Check the billing period and observation timestamp.",
      },
    ];
  }
  if (!validReport(report)) return [unknown];
  const { ageSeconds, observedAt, measured, applied, releasePending, latest } = report;
  const alerts: Alert[] = [];
  if (report.pulseStale) {
    const rank = ageSeconds >= 7200 ? 3 : ageSeconds >= 2700 ? 2 : 1;
    const { reason, impact } = DELAYS[rank];
    alerts.push({
      family: "telemetry",
      rank,
      reason,
      detail: `The last accepted reading was ${observedAt} (about ${Math.max(30, Math.floor(ageSeconds / 60))} minutes ago). ${impact}`,
    });
  }

  // A latched warning with a normal measurement is neither a new breach nor
  // proof of release. Stronger restrictions remain operationally significant.
  if (applied === "warning" && measured === "normal") {
    console.info(JSON.stringify({ event: "collector_guard_warning_held", releasePending }));
    if (latest !== "completed" && !report.pulseStale) alerts.push(unknown);
  } else if (applied === "normal" && !report.pulseStale && rejected) {
    // Different observations on the two RPCs must not silently clear a failure.
    alerts.push(unknown);
  }
  if (measured !== "normal") {
    alerts.push({
      family: "quota",
      rank: stages.indexOf(measured),
      reason: `usage-limit-${measured.replaceAll("_", "-")}`,
      detail: `${ACTIONS[measured]} The reading at ${observedAt} was ${measured}. Check the current and projected usage.`,
    });
  }
  if (applied !== measured && applied !== "warning") {
    alerts.push({
      family: "retained",
      rank: stages.indexOf(applied),
      reason: `retained-limit-${applied.replaceAll("_", "-")}`,
      detail: `${ACTIONS[applied]} This earlier restriction is still in force. The latest reading was ${measured}.`,
    });
  }
  return alerts;
}

export function classify(pulse: unknown, report: Reply): Alert[] {
  const alerts: Alert[] = [];
  const raw = pulse && typeof pulse === "object" && "raw" in pulse ? pulse.raw : undefined;
  const guard = pulse && typeof pulse === "object" && "guard" in pulse ? pulse.guard : undefined;
  if (raw === false) {
    alerts.push({
      family: "collector",
      rank: 1,
      reason: "raw-collection-check-failed",
      detail:
        "Check the latest completed G. It needs a page, a successful metadata request in that run and an age below two hours.",
    });
  }
  if (typeof raw !== "boolean" || typeof guard !== "boolean") {
    alerts.push({
      family: "pulse",
      rank: 1,
      reason: "heartbeat-unavailable",
      detail:
        "The collector status response is unavailable or incomplete. Check the collector service binding and scheduled runs.",
    });
  }
  if (guard === false || (typeof guard !== "boolean" && report !== null)) {
    alerts.push(...usageAlerts(report, guard === false));
  }
  return alerts;
}

async function readHistory(kv: KVNamespace): Promise<History> {
  const text = await kv.get(HISTORY);
  if (!text) return {};
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {
    /* A damaged record is not proof of delivery. */
  }
  console.warn(JSON.stringify({ event: "collector_heartbeat_invalid_history" }));
  return {};
}

function recent(history: History, alert: Alert, now: number) {
  const covers = (entry?: Delivery) =>
    entry &&
    Number.isSafeInteger(entry.at) &&
    entry.at <= now &&
    now - entry.at < DAY &&
    Number.isSafeInteger(entry.rank) &&
    entry.rank >= alert.rank &&
    entry.rank < stages.length;
  // Reporting an actual breach covers its subsequent latch, never the reverse.
  return covers(history[alert.family]) || (alert.family === "retained" && covers(history.quota));
}

type MonitorEnv = CollectorHeartbeatEnv & {
  // Collector v13 is a separately deployed service with a two-boolean RPC.
  PULSE: { status(): Promise<unknown> };
};

export default {
  async scheduled(_event, env) {
    let pulse: unknown = null;
    let report: Reply = null;
    try {
      pulse = await env.PULSE.status();
    } catch {
      /* The collector may be frozen or the RPC unavailable. */
    }
    if (!(pulse && typeof pulse === "object" && "guard" in pulse && pulse.guard === true)) {
      try {
        report = await env.GUARD.status();
      } catch {
        /* The original collector result is still actionable. */
      }
    }
    const alerts = classify(pulse, report);
    const reasons = alerts.map((a) => a.reason).join(", ");
    const active = await env.INCIDENT.get("active");
    const held = report?.applied === "warning" && report.measured === "normal";
    const marker =
      reasons ||
      (held ? (report?.releasePending ? "usage-release-pending" : "usage-warning-held") : "");
    if (!marker && active) await env.INCIDENT.delete("active");
    if (marker && marker !== active)
      await env.INCIDENT.put("active", marker, { expirationTtl: DAY });
    if (!alerts.length) return;

    const history = await readHistory(env.INCIDENT);
    const now = Math.floor(Date.now() / 1000);
    // Keep the active marker and history truthful. Azure reports this one
    // advisory. A missing flag (old guard), other causes and 45/120-minute
    // restrictions retain the independent email path.
    const deferred = validReport(report) && report.sampledMeasurementDeferred === true &&
      report.applied === "normal" && report.measured === "normal" &&
      !report.releasePending && report.latest === "failure" && report.ageSeconds < 2700;
    const pending = alerts.filter((alert) =>
      !(deferred && alert.family === "telemetry" && alert.rank === 1) &&
      !recent(history, alert, now)
    );
    if (!pending.length) return;
    const details = alerts.map((a) => a.detail);
    if (pulse && typeof pulse === "object" && "raw" in pulse && pulse.raw === true) {
      details.push("The latest G collection and its metadata check passed.");
    }
    try {
      await env.MAIL.send({
        from: "collector-alert@contact.nikkecollection.com",
        to: env.DESTINATION,
        subject: `Production raw collector: ${pending.map((a) => a.reason).join(", ")}`,
        text: details.join("\n\n"),
      });
    } catch {
      // Provider errors may include a private recipient.
      throw new Error("collector_heartbeat_send_failed");
    }
    // A rejected delivery must be retried next tick. Do not extend a different
    // cause's cooldown just because it appeared as context in this message.
    const at = Math.floor(Date.now() / 1000);
    for (const { family, rank } of pending) history[family] = { rank, at };
    await env.INCIDENT.put(HISTORY, JSON.stringify(history), { expirationTtl: DAY });
  },
} satisfies ExportedHandler<MonitorEnv>;
