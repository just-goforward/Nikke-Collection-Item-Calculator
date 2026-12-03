import { renderForecastV2Notification } from "../../../../../shared/forecastV2Notifications";
import { noticeLinkUrl } from "../../../../../shared/forecastDiscordComponents";
import { hash } from "../decisions";

// Test helper: renders every outbox row exactly as forecast-dispatcher/src/v2-outbox.ts
// does (payload hash check, decision join, expected revision, idempotency key), for
// both environments, and checks each custom_id against the §3B contract.
const CUSTOM_ID = /^fv2:([sp]):(opt|bok|bedit|bno):(d_[0-9a-f]{24}):(\d+)(?::([A-Za-z0-9_-]+))?$/;

type OutboxRow = {
  outbox_id: string;
  idempotency_key: string;
  kind: "b_report" | "decision_request" | "calendar_changed" | "decision_reminder";
  decision_id: string | null;
  payload_json: string;
  payload_hash: string;
  expected_calendar_revision: number | null;
  decision_type: string | null;
  expires_at: string | null;
};
export type RenderReport = {
  rows: number;
  kinds: Record<string, number>;
  decisionTypes: Record<string, number>;
  decisionIds: string[];
  customIds: string[];
  maxCustomIdLength: number;
  problems: string[];
};

type Payload = { decisionRequestId?: string; options?: { id: string }[]; expiresAt?: string };
type Environment = "staging" | "production";
type Rendered = ReturnType<typeof renderForecastV2Notification>;

export async function renderOutbox(db: D1Database): Promise<RenderReport> {
  const rows = (
    await db
      .prepare(`SELECT o.outbox_id,o.idempotency_key,o.kind,o.decision_id,o.payload_json,o.payload_hash,
      d.expected_calendar_revision,d.expires_at,d.type decision_type FROM forecast_v2_notification_outbox o
      LEFT JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id ORDER BY o.created_at,o.outbox_id`)
      .all<OutboxRow>()
  ).results;
  const decisionIds = (
    await db.prepare("SELECT decision_id FROM forecast_v2_decision_requests").all<{
      decision_id: string;
    }>()
  ).results.map((row) => row.decision_id);
  const report: RenderReport = {
    rows: rows.length,
    kinds: {},
    decisionTypes: {},
    decisionIds,
    customIds: [],
    maxCustomIdLength: 0,
    problems: [],
  };
  for (const id of decisionIds)
    if (!/^d_[0-9a-f]{24}$/.test(id)) report.problems.push(`decision id not compact: ${id}`);
  for (const row of rows) await checkRow(report, row);
  return report;
}

async function checkRow(report: RenderReport, row: OutboxRow) {
  report.kinds[row.kind] = (report.kinds[row.kind] ?? 0) + 1;
  if (row.kind === "decision_request" && row.decision_type)
    report.decisionTypes[row.decision_type] = (report.decisionTypes[row.decision_type] ?? 0) + 1;
  const where = `${row.kind} ${row.outbox_id}`;
  if ((await hash(row.payload_json)) !== row.payload_hash)
    report.problems.push(`${where}: payload hash`);
  if (row.kind !== "calendar_changed" && row.expected_calendar_revision === null) {
    report.problems.push(`${where}: decision row missing (${row.decision_id})`);
    return;
  }
  const payload: Payload = JSON.parse(row.payload_json);
  for (const environment of ["staging", "production"] as const) {
    for (let decisionPage = 0; ; decisionPage++) {
      let rendered: Rendered;
      try {
        rendered = renderForecastV2Notification(row.kind, payload, {
          environment,
          expectedRevision: row.expected_calendar_revision ?? 0,
          idempotencyKey: row.idempotency_key,
          ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
          decisionPage,
        });
      } catch (error) {
        report.problems.push(`${where} ${environment}: ${String(error)}`);
        break;
      }
      checkRendered(report, row, payload, environment, rendered);
      if (!rendered.components.flatMap((group) => group.components).some((button) =>
        button.style !== 5 && button.custom_id.endsWith(`:page_${decisionPage + 1}`))) break;
    }
  }
}

function checkRendered(
  report: RenderReport,
  row: OutboxRow,
  payload: Payload,
  environment: Environment,
  rendered: Rendered,
) {
  const where = `${row.kind} ${row.outbox_id}`;
  const description = rendered.embeds[0]?.description ?? "";
  if (!description || description.length + (rendered.embeds[0]?.footer.text.length ?? 0) > 2000)
    report.problems.push(`${where}: embed description length ${description.length}`);
  const env = environment === "staging" ? "스테이징" : "운영";
  const title = { calendar_changed: `🗓 **${env} 달력이 바뀌었습니다** · 변경 `,
    decision_request: `**${env} 달력 확정 요청**`, decision_reminder: `**${env} 달력 확정 대기 알림**`,
    b_report: `**${env} 일정 변경 검토**` }[row.kind];
  if (!description.startsWith(title)) report.problems.push(`${where}: missing ${title}`);
  if (row.kind !== "calendar_changed" && !description.includes("\n👉 **지금 할 일** "))
    report.problems.push(`${where}: missing action`);
  if ((payload.expiresAt || row.expires_at) && !/\n⏰ 만료 \d{2}\/\d{2}\([일월화수목금토]\) \d{2}:\d{2} · 누르지 않으면/.test(description))
    report.problems.push(`${where}: missing expiry`);
  // Raw ISO stamps in any common form ("T" or space separator, optional seconds).
  if (/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(description))
    report.problems.push(`${where}: raw ISO instant in message`);
  // Internal identifiers (reason/basis codes, event/decision ids) must never reach the approver.
  const visible = `${description}\n${rendered.components
    .flatMap((container) => container.components)
    .map((component) => component.label)
    .join("\n")}`;
  if (/\b[a-z]+_[a-z0-9_]+\b/.test(visible))
    report.problems.push(`${where}: internal code ${/\b[a-z]+_[a-z0-9_]+\b/.exec(visible)?.[0]}`);
  if (rendered.components.length > 5 || rendered.components.some((r) => r.components.length > 5))
    report.problems.push(`${where}: component layout`);
  const buttons = rendered.components.flatMap((r) => r.components);
  const actions = buttons.filter((button) => button.style !== 5);
  if ((row.kind === "decision_request" || row.kind === "b_report") && !actions.length)
    report.problems.push(`${where}: no action buttons`);
  for (const button of buttons) {
    if (button.style === 5) {
      if (noticeLinkUrl(button.url) !== button.url || button.custom_id !== undefined)
        report.problems.push(`${where}: invalid notice link`);
    } else checkCustomId(report, row, payload, environment, button.custom_id);
  }
}

function checkCustomId(
  report: RenderReport,
  row: OutboxRow,
  payload: Payload,
  environment: Environment,
  id: string,
) {
  const where = `${row.kind} ${row.outbox_id}`;
  report.customIds.push(id);
  report.maxCustomIdLength = Math.max(report.maxCustomIdLength, id.length);
  const match = CUSTOM_ID.exec(id);
  if (id.length > 100 || !match) {
    report.problems.push(`${where}: custom_id ${id} (${id.length})`);
    return;
  }
  const [, env, action, decision, revision, option] = match;
  if (env !== (environment === "staging" ? "s" : "p")) report.problems.push(`${where}: env ${id}`);
  if (decision !== payload.decisionRequestId || decision !== row.decision_id)
    report.problems.push(`${where}: decision ${id}`);
  if (Number(revision) !== row.expected_calendar_revision)
    report.problems.push(`${where}: revision ${id}`);
  if (action === "opt" && !/^page_\d+$/.test(option ?? "") && !payload.options?.some((value) => value.id === option))
    report.problems.push(`${where}: option ${id}`);
}
