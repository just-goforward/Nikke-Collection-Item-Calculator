import { readBoundedText } from "../boundedHttp.ts";
import { CERTIFIED_EVIDENCE_COVERAGE, type CertifiedEvidenceCoverage } from "../certifiedEvidenceCoverage.ts";
import { viewCertifiedSupplySnapshot } from "../certifiedSupply.ts";
import { errorCode } from "../errorCodes.ts";
import { publicationHash, type PublicationEnvironment } from "../forecastPublication.ts";
import { decisionNotice, decisionOutcome, renderForecastV2Notification, type ForecastV2NotificationKind } from "../forecastV2Notifications.ts";
import { candidateRef, environmentName, MISSING_KO, publicationButtonLabel, publicationResultContent } from "../forecastDiscordComponents.ts";
import { kst, kstLabel } from "../kst.ts";
import {
  candidateCoverageError, createPreviousRollbackReview, createReview, readActive, readSealedCandidate,
  type ActiveRow, type PublicationDatabase,
} from "./store.ts";

export const PRESENTATION_LEASE_MS = 60_000;
const MAX_ATTEMPTS = 5;
const RETRY_MS = 60_000;
export type MessageAddress = { environment: PublicationEnvironment; channelId: string; messageId: string };
export type MessagePayload = { content: string; components: object[]; embeds?: object[]; allowed_mentions: { parse: string[] } };
export type EnvironmentLease = { environment: PublicationEnvironment; token: string; generation: number };
type MessageRow = {
  environment: PublicationEnvironment; channel_id: string; message_id: string; kind: "panel" | "review" | "v2";
  state: "open" | "closing" | "closed" | "gone" | "dead";
  desired_generation: number; rendered_generation: number; close_reason: string | null;
  replacement_review_id: string | null; attempts: number; next_attempt_at: number;
};
type ReadyAction = { reviewId: string; action: string; candidateId: string | null; payloadHash: string | null };
type PanelRow = {
  environment: PublicationEnvironment; channel_id: string | null; message_id: string | null; generation: number;
  state: "creating" | "uncertain" | "bound" | "ready" | "closing" | "closed" | "gone" | "dead";
  desired_generation: number; rendered_generation: number; rendered_sequence: number | null;
  rendered_candidate_id: string | null; ready_actions_json: string; attempts: number; next_attempt_at: number;
};
type RenderedMessage = {
  row: MessageRow; payload: MessagePayload;
  panel: { active: ActiveRow; actions: ReadyAction[]; generation: number; creation: number } | null;
};
export type PresentationOptions = { environment: PublicationEnvironment; channelId: string; botToken?: string; enabled: boolean };
const addressArgs = (a: MessageAddress) => [a.environment, a.channelId, a.messageId];
const addressOf = (row: MessageRow): MessageAddress => ({ environment: row.environment, channelId: row.channel_id, messageId: row.message_id });
const payload = (content: string, components: object[] = []): MessagePayload => ({ content: content.slice(0, 2000), components, allowed_mentions: { parse: [] } });

// The store's structural DB boundary deliberately does not require D1's all() overloads.
async function rows<T>(db: PublicationDatabase, select: string, args: unknown[] = []): Promise<T[]> {
  const result = await db.prepare(`SELECT json_group_array(json(row)) AS rows FROM (${select})`).bind(...args).first<{ rows: string }>();
  return JSON.parse(result?.rows ?? "[]") as T[];
}
async function readPanel(db: PublicationDatabase, environment: PublicationEnvironment) {
  return db.prepare("SELECT * FROM forecast_runtime_panels WHERE environment=?").bind(environment).first<PanelRow>();
}
export async function registerMessage(db: PublicationDatabase, address: MessageAddress & { kind: MessageRow["kind"] }, now: number): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO forecast_runtime_message_lifecycle
    (environment,channel_id,message_id,kind,rendered_generation,updated_at) VALUES(?,?,?,?,1,?)`)
    .bind(...addressArgs(address), address.kind, now).run();
}
export async function isMessageTerminal(db: PublicationDatabase, address: MessageAddress): Promise<boolean> {
  return !!await db.prepare(`SELECT 1 FROM forecast_runtime_message_lifecycle
    WHERE environment=? AND channel_id=? AND message_id=? AND state!='open'`).bind(...addressArgs(address)).first();
}
export async function closeMessage(db: PublicationDatabase, address: MessageAddress, reason: string, now: number, replacementReviewId?: string): Promise<void> {
  await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET state='closing',close_reason=?,replacement_review_id=?,
    desired_generation=desired_generation+1,next_attempt_at=?,updated_at=?
    WHERE environment=? AND channel_id=? AND message_id=? AND state='open'`)
    .bind(reason, replacementReviewId ?? null, now, now, ...addressArgs(address)).run();
}
export async function dirtyMessage(db: PublicationDatabase, address: MessageAddress, now: number): Promise<void> {
  await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET desired_generation=desired_generation+1,updated_at=?,
    state=CASE WHEN state='closed' THEN 'closing' ELSE state END,
    next_attempt_at=CASE WHEN state='closed' THEN ? ELSE next_attempt_at END
    WHERE environment=? AND channel_id=? AND message_id=? AND state NOT IN ('gone','dead')`)
    .bind(now, now, ...addressArgs(address)).run();
  await db.prepare(`UPDATE forecast_runtime_panels SET desired_generation=desired_generation+1,updated_at=?
    WHERE environment=? AND channel_id=? AND message_id=?`).bind(now, ...addressArgs(address)).run();
}
export async function acquireEnvironmentLease(db: PublicationDatabase, environment: PublicationEnvironment, now: number): Promise<EnvironmentLease | null> {
  await db.prepare(`INSERT OR IGNORE INTO forecast_runtime_panels(environment,updated_at) VALUES(?,?)`).bind(environment, now).run();
  const token = crypto.randomUUID();
  const result = await db.prepare(`UPDATE forecast_runtime_panels SET lease_token=?,lease_until=?
    WHERE environment=? AND (lease_token IS NULL OR lease_until<=?)`).bind(token, now + PRESENTATION_LEASE_MS, environment, now).run();
  if (result.meta.changes !== 1) return null;
  const panel = await readPanel(db, environment);
  return { environment, token, generation: panel!.generation };
}
export async function renewEnvironmentLease(db: PublicationDatabase, lease: EnvironmentLease, now: number): Promise<boolean> {
  return (await db.prepare(`UPDATE forecast_runtime_panels SET lease_until=? WHERE environment=? AND lease_token=? AND generation=? AND lease_until>?`)
    .bind(now + PRESENTATION_LEASE_MS, lease.environment, lease.token, lease.generation, now).run()).meta.changes === 1;
}
export async function releaseEnvironmentLease(db: PublicationDatabase, lease: EnvironmentLease): Promise<void> {
  await db.prepare(`UPDATE forecast_runtime_panels SET lease_token=NULL,lease_until=NULL
    WHERE environment=? AND lease_token=? AND generation=?`).bind(lease.environment, lease.token, lease.generation).run();
}
function buttons(environment: PublicationEnvironment, actions: ReadyAction[]) {
  const distinct = actions.filter((a, index) => actions.findIndex((b) =>
    a.action === b.action && a.candidateId === b.candidateId && a.payloadHash === b.payloadHash) === index);
  if (distinct.length > 25) throw new Error("publication_review_binding");
  return Array.from({ length: Math.ceil(distinct.length / 5) }, (_, index) => ({
    type: 1, components: distinct.slice(index * 5, index * 5 + 5).map((a) => ({
      type: 2, style: a.action === "approve" ? 3 : 4,
      label: publicationButtonLabel(a.action, environment), custom_id: `forecast_publish:${environment}:${a.reviewId}`,
    })),
  }));
}
async function boundActions(db: PublicationDatabase, address: MessageAddress, now: number): Promise<ReadyAction[]> {
  return rows(db, `SELECT json_object('reviewId',r.review_id,'action',r.action,'candidateId',r.candidate_id,'payloadHash',r.payload_hash) row
    FROM forecast_runtime_reviews r JOIN forecast_runtime_outbox o ON o.review_id=r.review_id AND o.kind='review'
    JOIN forecast_runtime_active a ON a.environment=r.environment AND a.sequence=r.expected_sequence AND a.candidate_id IS r.previous_candidate_id
    WHERE o.environment=? AND o.channel_id=? AND o.message_id=? AND o.state='sent' AND r.expires_at>?
      AND NOT EXISTS(SELECT 1 FROM forecast_runtime_activation_history h WHERE h.review_id=r.review_id)
    ORDER BY r.created_at DESC,r.review_id`, [...addressArgs(address), now]);
}

/** Retryable failures keep only controls still valid for this exact sent binding. */
export async function renderBoundReviewControls(db: PublicationDatabase, address: MessageAddress, now: number) {
  if (await isMessageTerminal(db, address)) return [];
  return buttons(address.environment, await boundActions(db, address, now));
}
async function latestApplied(db: PublicationDatabase, address: MessageAddress) {
  return db.prepare(`SELECT h.action,h.sequence,h.applied_at,h.candidate_id,h.review_id FROM forecast_runtime_activation_history h
    JOIN forecast_runtime_outbox o ON o.review_id=h.review_id AND o.kind='review'
    WHERE o.environment=? AND o.channel_id=? AND o.message_id=? ORDER BY h.sequence DESC LIMIT 1`)
    .bind(...addressArgs(address)).first<{ action: string; sequence: number; applied_at: number; candidate_id: string | null; review_id: string }>();
}
type AppliedDetail = { reviewId: string; text: string };
function appliedPayload(environment: string, applied: NonNullable<Awaited<ReturnType<typeof latestApplied>>>, detail?: AppliedDetail) {
  const message = payload(publicationResultContent({ environment, ...applied }));
  // Later button-only closures leave this embed intact rather than erasing the approved diff.
  if (detail?.reviewId === applied.review_id) message.embeds = detail.text ? [{ description: detail.text }] : [];
  return message;
}
async function terminalPayload(db: PublicationDatabase, row: MessageRow, detail?: AppliedDetail): Promise<MessagePayload> {
  const applied = row.kind !== "v2" ? await latestApplied(db, addressOf(row)) : null;
  const reason = ({ publication_off: "이 환경의 게시가 꺼져 닫힘", replaced: "새 유효 요청으로 대체됨", expired: "만료됨",
    processed: "처리됨", stale: "현재 상태와 달라 닫힘", channel_changed: "승인 채널 변경으로 닫힘",
    decision_resolved: "달력 확정 완료", decision_stale: "공지 또는 달력 변경으로 닫힘", decision_expired: "확정 요청 만료" } as Record<string, string>)[row.close_reason ?? ""] ?? "검토 종료";
  const message = applied ? appliedPayload(row.environment, applied, detail) : payload(`[${environmentName(row.environment)}] ${reason}`);
  if (row.kind === "v2") {
    const binding = await db.prepare(`SELECT o.idempotency_key,d.payload_json,r.result_json FROM forecast_v2_notification_outbox o
      JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
      LEFT JOIN forecast_v2_decision_results r ON r.decision_id=d.decision_id AND d.status='resolved'
      WHERE o.channel_id=? AND o.message_id=? AND o.state='sent' AND json_extract(d.payload_json,'$.env')=? LIMIT 1`)
      .bind(row.channel_id, row.message_id, row.environment).first<{ idempotency_key: string; payload_json: string; result_json: string | null }>();
    if (binding) {
      const notice = JSON.parse(binding.payload_json);
      message.content = binding.result_json ? decisionOutcome(notice, JSON.parse(binding.result_json))
        : `${message.content}\n${decisionNotice(notice)}`;
    }
    message.embeds = binding ? [{ footer: { text: `ref:${binding.idempotency_key}` } }] : [];
  }
  return message;
}
export async function renderPanel(db: PublicationDatabase, address: MessageAddress, now: number): Promise<{ payload: MessagePayload; active: ActiveRow; actions: ReadyAction[] }> {
  const active = await readActive(db, address.environment);
  let coverage = active.candidate_id ? "현재 예보의 근거를 확인할 수 없습니다." : "예보가 꺼져 있습니다.";
  if (active.candidate_id) {
    try {
      const sealed = await readSealedCandidate(db, active.candidate_id);
      const snapshot = sealed.candidate.certifiedSnapshot;
      if (snapshot) {
        const view = viewCertifiedSupplySnapshot(snapshot, new Date(now).toISOString());
        const missing = [...new Set([...view.coverage.past.missing, ...view.coverage.future.missing])];
        coverage = `유효 기간: ${kstLabel(snapshot.coverage.from)} ~ ${kstLabel(snapshot.coverage.until)} 직전\n${missing.length ? `추천 제한: ${[...new Set(missing.map((code) => MISSING_KO[code] ?? "기타 근거 부족"))].join(" · ")}` : "현재 조회에 필요한 근거가 있습니다."}`;
      }
    } catch {
      coverage = "현재 예보의 근거를 확인할 수 없습니다.";
    }
  }
  const actions = (await boundActions(db, address, now)).filter((a) => a.action !== "approve")
    .filter((a, i, all) => all.findIndex((b) => b.action === a.action && b.candidateId === a.candidateId) === i);
  const labels = actions.map((a) => `[${publicationButtonLabel(a.action, address.environment)}]`);
  return { active, actions, payload: payload(`**${environmentName(address.environment)} 현재 예보**\n${coverage}\n갱신: ${kst(now)}\n👉 **지금 할 일** ${labels.length ? `문제가 있을 때만 ${labels.join(" 또는 ")}을 누르세요.` : "없음"}\n${candidateRef(active.candidate_id, active.sequence)}`, buttons(address.environment, actions)) };
}
async function latestPayload(db: PublicationDatabase, address: MessageAddress, now: number, fallback: () => Promise<MessagePayload>, detail?: AppliedDetail) {
  const row = await db.prepare(`SELECT * FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=?`)
    .bind(...addressArgs(address)).first<MessageRow>();
  if (!row) return null;
  if (row.state !== "open") return { row, payload: await terminalPayload(db, row, detail), panel: null };
  const panel = await readPanel(db, address.environment);
  if (panel?.channel_id === address.channelId && panel.message_id === address.messageId) {
    const rendered = await renderPanel(db, address, now);
    return { row, payload: rendered.payload, panel: { ...rendered, generation: panel.desired_generation, creation: panel.generation } };
  }
  if (row.kind === "review") {
    const applied = await latestApplied(db, address);
    if (applied) return { row, panel: null, payload: { ...appliedPayload(address.environment, applied, detail), components: buttons(address.environment, await boundActions(db, address, now)) } };
  }
  if (row.kind === "v2") return { row, panel: null, payload: await renderV2Message(db, address, now) };
  return { row, payload: await fallback(), panel: null };
}
async function failedMessage(db: PublicationDatabase, address: MessageAddress, token: string, status: number, retryAfter: number, now: number) {
  const result = await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET
    state=CASE WHEN ?=404 THEN 'gone' WHEN attempts>=? OR (? BETWEEN 400 AND 499 AND ?!=429) THEN 'dead' ELSE state END,
    next_attempt_at=?,error_code=?,lease_token=NULL,lease_until=NULL,updated_at=?
    WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=?`)
    .bind(status, MAX_ATTEMPTS, status, status, now + Math.max(RETRY_MS, retryAfter),
      status === 404 ? "publication_message_gone" : "publication_discord_response_failed", now, ...addressArgs(address), token).run();
  if (!result.meta.changes && (status === 0 || status >= 200 && status < 300)) await dirtyMessage(db, address, now);
  if (result.meta.changes && await db.prepare(`SELECT 1 FROM forecast_runtime_message_lifecycle
    WHERE environment=? AND channel_id=? AND message_id=? AND state='dead'`).bind(...addressArgs(address)).first())
    console.error(JSON.stringify({ event: "publication_message_dead", ...address }));
  if (status === 404) await db.prepare(`UPDATE forecast_runtime_panels SET state='gone',updated_at=?
    WHERE environment=? AND channel_id=? AND message_id=?`).bind(now, ...addressArgs(address)).run();
}
/** All PATCH writers use this fence. A late remote write is compensated, not assumed cancelled by a DB lease. */
export async function withMessageEdit(
  db: PublicationDatabase, address: MessageAddress, now: number,
  render: () => Promise<MessagePayload>, send: (payload: MessagePayload) => Promise<Response>,
  environmentLease?: EnvironmentLease,
  detail?: AppliedDetail,
): Promise<boolean> {
  await registerMessage(db, { ...address, kind: "review" }, now);
  await dirtyMessage(db, address, now);
  const lease = environmentLease ?? await acquireEnvironmentLease(db, address.environment, now);
  if (!lease) return false;
  try {
    if (!await renewEnvironmentLease(db, lease, Date.now())) return false;
    const token = crypto.randomUUID();
    const claimed = await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET lease_token=?,lease_until=?
      WHERE environment=? AND channel_id=? AND message_id=? AND state NOT IN ('gone','dead')
      AND attempts<? AND next_attempt_at<=? AND (lease_token IS NULL OR lease_until<=?)`)
      .bind(token, now + PRESENTATION_LEASE_MS, ...addressArgs(address), MAX_ATTEMPTS, now, now).run();
    if (claimed.meta.changes !== 1) return false;
    await db.prepare(`UPDATE forecast_runtime_panels SET state='bound'
      WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=? AND generation=?
        AND EXISTS(SELECT 1 FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=? AND state='open')`)
      .bind(...addressArgs(address), lease.token, lease.generation, ...addressArgs(address)).run();
    // Two synchronous reconciliation passes bound work; a further change stays dirty for cron.
    for (let pass = 0; pass < 2; pass++) {
      const reserved = await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET attempts=attempts+1
        WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=? AND attempts<?`)
        .bind(...addressArgs(address), token, MAX_ATTEMPTS).run();
      if (!reserved.meta.changes) {
        await failedMessage(db, address, token, 0, 0, Date.now());
        return false;
      }
      let latest: RenderedMessage | null;
      try {
        latest = await latestPayload(db, address, Date.now(), render, detail);
      } catch {
        await failedMessage(db, address, token, 0, 0, Date.now());
        return false;
      }
      if (!latest || latest.row.state === "gone" || latest.row.state === "dead") return false;
      let status = 0;
      let retryAfter = 0;
      try {
        const response = await send({ ...latest.payload, allowed_mentions: { parse: [] } });
        status = response.status;
        const text = await readBoundedText(response, 16_384, "publication_discord_response_too_large");
        if (status === 429) {
          const header = Number(response.headers.get("retry-after"));
          let body = 0;
          try { body = Number(JSON.parse(text).retry_after) || 0; } catch { /* Empty rate-limit body. */ }
          retryAfter = Math.max(Number.isFinite(header) ? header : 0, body) * 1000;
        }
        if (!response.ok) {
          await failedMessage(db, address, token, status, retryAfter, Date.now());
          return false;
        }
      } catch {
        await failedMessage(db, address, token, status, retryAfter, Date.now());
        return false;
      }
      await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET attempts=0,error_code=NULL
        WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=?`).bind(...addressArgs(address), token).run();
      // The pointer can change during HTTP even if all presentation writers obey leases.
      const active = latest.panel ? await readActive(db, address.environment) : null;
      if (latest.panel && (active!.sequence !== latest.panel.active.sequence || active!.candidate_id !== latest.panel.active.candidate_id))
        await dirtyMessage(db, address, Date.now());
      const completed = await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET rendered_generation=?,
        state=CASE WHEN state='closing' THEN 'closed' ELSE state END,attempts=0,error_code=NULL,updated_at=?
        WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=? AND desired_generation=? AND lease_until>?`)
        .bind(latest.row.desired_generation, Date.now(), ...addressArgs(address), token, latest.row.desired_generation, Date.now()).run();
      if (completed.meta.changes === 1) {
        if (latest.panel) await db.prepare(`UPDATE forecast_runtime_panels SET state='ready',rendered_generation=?,rendered_sequence=?,
          rendered_candidate_id=?,ready_actions_json=?,attempts=0,error_code=NULL,updated_at=?
          WHERE environment=? AND lease_token=? AND generation=? AND desired_generation=?
            AND EXISTS(SELECT 1 FROM forecast_runtime_active WHERE environment=? AND sequence=? AND candidate_id IS ?)`)
          .bind(latest.panel.generation, latest.panel.active.sequence, latest.panel.active.candidate_id, JSON.stringify(latest.panel.actions), Date.now(),
            lease.environment, lease.token, latest.panel.creation, latest.panel.generation,
            lease.environment, latest.panel.active.sequence, latest.panel.active.candidate_id).run();
        await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET lease_token=NULL,lease_until=NULL
          WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=?`).bind(...addressArgs(address), token).run();
        return true;
      }
      // A newer owner may already have closed this message while this HTTP call was delayed.
      await dirtyMessage(db, address, Date.now());
      if (!await db.prepare(`SELECT 1 FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=?
        AND lease_token=? AND lease_until>?`).bind(...addressArgs(address), token, Date.now()).first()) return false;
    }
    await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET lease_token=NULL,lease_until=NULL
      WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=?`).bind(...addressArgs(address), token).run();
    return false;
  } finally {
    if (!environmentLease) await releaseEnvironmentLease(db, lease);
  }
}
export function patchMessage(options: PresentationOptions, address: MessageAddress, message: MessagePayload): Promise<Response> {
  if (!options.botToken) throw new Error("discord_bot_token_missing");
  return fetch(`https://discord.com/api/v10/channels/${address.channelId}/messages/${address.messageId}`, {
    method: "PATCH", headers: { authorization: `Bot ${options.botToken}`, "content-type": "application/json" },
    body: JSON.stringify(message), signal: AbortSignal.timeout(8000),
  });
}

class PanelHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number;
  constructor(status: number, retryAfterMs: number) {
    super("publication_discord_response_failed");
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}
async function panelResponse(response: Response, limit: number): Promise<unknown> {
  const text = await readBoundedText(response, limit, "discord_response_too_large");
  let body: unknown;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!response.ok) {
    const retryAfterMs = response.status === 429 ? Math.max(Number(response.headers.get("retry-after")) || 0,
      body && typeof body === "object" ? Number(Reflect.get(body, "retry_after")) || 0 : 0) * 1000 : 0;
    throw new PanelHttpError(response.status, retryAfterMs);
  }
  return body;
}
async function panelFailure(db: PublicationDatabase, lease: EnvironmentLease, now: number, code: string, retryAfterMs = 0, fatal = false) {
  await db.prepare(`UPDATE forecast_runtime_panels SET attempts=attempts+1,
    state=CASE WHEN attempts+1>=? OR ? THEN 'dead' ELSE state END,error_code=?,next_attempt_at=?,updated_at=?
    WHERE environment=? AND lease_token=? AND generation=?`)
    .bind(MAX_ATTEMPTS, fatal ? 1 : 0, code, now + Math.max(RETRY_MS, retryAfterMs), now, lease.environment, lease.token, lease.generation).run();
  const panel = await readPanel(db, lease.environment);
  if (panel?.state === "dead") console.error(JSON.stringify({ event: "publication_panel_dead", environment: lease.environment, code }));
}
async function reconcilePanel(options: PresentationOptions, marker: string): Promise<string | null> {
  const headers = { authorization: `Bot ${options.botToken}` };
  // Verify the author with the authenticated bot identity, not an untrusted marker alone.
  const identityResponse = await fetch("https://discord.com/api/v10/users/@me", { headers, signal: AbortSignal.timeout(8000) });
  const identity = await panelResponse(identityResponse, 16_384) as { id?: string } | null;
  if (!identity?.id) throw new Error("publication_discord_response_failed");
  const response = await fetch(`https://discord.com/api/v10/channels/${options.channelId}/messages?limit=50`, { headers, signal: AbortSignal.timeout(8000) });
  const messages = await panelResponse(response, 262_144);
  if (!Array.isArray(messages)) throw new Error("publication_discord_response_failed");
  const matches = messages.filter((m) => m?.author?.id === identity.id && m?.author?.bot === true && m?.content?.includes(marker) && /^\d{6,24}$/.test(m?.id));
  return matches.length === 1 ? matches[0].id as string : null;
}

async function recoverUncertainPanel(db: PublicationDatabase, options: PresentationOptions, lease: EnvironmentLease, panel: PanelRow, now: number): Promise<boolean> {
  if (panel.state !== "uncertain" || !panel.channel_id || panel.message_id || panel.next_attempt_at > now || !options.botToken) return false;
  try {
    const messageId = await reconcilePanel({ ...options, channelId: panel.channel_id }, `panel:${options.environment}:${panel.generation}`);
    if (!messageId) {
      await panelFailure(db, lease, now, "publication_delivery_exhausted");
      return false;
    }
    await registerMessage(db, { environment: options.environment, channelId: panel.channel_id, messageId, kind: "panel" }, now);
    return (await db.prepare(`UPDATE forecast_runtime_panels SET message_id=?,state='bound',attempts=0,error_code=NULL
      WHERE environment=? AND lease_token=? AND generation=? AND lease_until>?`)
      .bind(messageId, lease.environment, lease.token, lease.generation, Date.now()).run()).meta.changes === 1;
  } catch (error) {
    await panelFailure(db, lease, now, errorCode(error, "publication"), error instanceof PanelHttpError ? error.retryAfterMs : 0,
      error instanceof PanelHttpError && error.status >= 400 && error.status < 500 && error.status !== 429);
    return false;
  }
}
export async function syncPublicationPanel(
  db: PublicationDatabase, options: PresentationOptions, now: number, lease: EnvironmentLease,
  coverage: readonly CertifiedEvidenceCoverage[] = CERTIFIED_EVIDENCE_COVERAGE,
): Promise<boolean> {
  if (!options.enabled || !options.botToken || !await renewEnvironmentLease(db, lease, now)) return false;
  let panel = (await readPanel(db, options.environment))!;
  if (panel.next_attempt_at > now || panel.state === "dead") return false;
  if (panel.state === "uncertain" && panel.channel_id !== options.channelId) {
    if (!await recoverUncertainPanel(db, options, lease, panel, now)) return false;
    panel = (await readPanel(db, options.environment))!;
  }
  if (panel.channel_id && panel.channel_id !== options.channelId || panel.state === "gone" || panel.state === "closed") {
    if (panel.channel_id && panel.message_id) {
      const old = { environment: options.environment, channelId: panel.channel_id, messageId: panel.message_id };
      await registerMessage(db, { ...old, kind: "panel" }, now);
      await closeMessage(db, old, "channel_changed", now);
    } else if (panel.state === "uncertain") {
      // The old address is still unknown. Reconcile there, never create elsewhere blindly.
      await panelFailure(db, lease, now, "publication_delivery_exhausted");
      return false;
    }
    const changed = await db.prepare(`UPDATE forecast_runtime_panels SET generation=generation+1,state='creating',channel_id=?,message_id=NULL,
      desired_generation=desired_generation+1,rendered_generation=0,ready_actions_json='[]',attempts=0,next_attempt_at=0,error_code=NULL
      WHERE environment=? AND lease_token=? AND generation=?`).bind(options.channelId, lease.environment, lease.token, lease.generation).run();
    if (!changed.meta.changes) return false;
    lease.generation++;
    panel = (await readPanel(db, options.environment))!;
  }
  const marker = `panel:${options.environment}:${panel.generation}`;
  if (!panel.message_id) {
    let messageId: string | null = null;
    try {
      if (panel.state === "uncertain") {
        messageId = await reconcilePanel({ ...options, channelId: panel.channel_id ?? options.channelId }, marker);
        if (!messageId) {
          await panelFailure(db, lease, now, "publication_delivery_exhausted");
          return false;
        }
      } else {
        // Persist uncertainty BEFORE the network boundary; a crash must never allow a blind POST.
        const reserved = await db.prepare(`UPDATE forecast_runtime_panels SET state='uncertain',channel_id=?,updated_at=?
          WHERE environment=? AND lease_token=? AND generation=? AND state='creating' AND lease_until>?`)
          .bind(options.channelId, now, lease.environment, lease.token, lease.generation, now).run();
        if (!reserved.meta.changes) return false;
        const response = await fetch(`https://discord.com/api/v10/channels/${options.channelId}/messages`, {
          method: "POST", headers: { authorization: `Bot ${options.botToken}`, "content-type": "application/json" },
          body: JSON.stringify({ ...payload(`[${environmentName(options.environment)}] 현재 예보 준비 중 · ${marker}`),
            nonce: (await publicationHash(marker)).slice(0, 24), enforce_nonce: true }), signal: AbortSignal.timeout(8000),
        });
        // A definitive rate-limit rejection proves non-delivery; retry the SAME generation/nonce.
        if (response.status === 429) await db.prepare(`UPDATE forecast_runtime_panels SET state='creating'
          WHERE environment=? AND lease_token=? AND generation=? AND state='uncertain' AND lease_until>?`)
          .bind(lease.environment, lease.token, lease.generation, Date.now()).run();
        const body = await panelResponse(response, 16_384);
        if (!body || typeof body !== "object" || !/^\d{6,24}$/.test(String(Reflect.get(body, "id"))))
          throw new Error("publication_discord_response_failed");
        messageId = String(Reflect.get(body, "id"));
      }
      // Preserve the actual delivered address even if this owner lost its environment lease.
      const address = { environment: options.environment, channelId: panel.channel_id ?? options.channelId, messageId };
      await registerMessage(db, { ...address, kind: "panel" }, now);
      const bound = await db.prepare(`UPDATE forecast_runtime_panels SET message_id=?,state='bound',attempts=0,error_code=NULL
        WHERE environment=? AND lease_token=? AND generation=? AND lease_until>?`)
        .bind(messageId, lease.environment, lease.token, lease.generation, Date.now()).run();
      if (!bound.meta.changes) return false;
      panel = (await readPanel(db, options.environment))!;
    } catch (error) {
      await panelFailure(db, lease, now, errorCode(error, "publication"), error instanceof PanelHttpError ? error.retryAfterMs : 0,
        error instanceof PanelHttpError && error.status >= 400 && error.status < 500 && error.status !== 429);
      return false;
    }
  }
  const address = { environment: options.environment, channelId: panel.channel_id!, messageId: panel.message_id! };
  if (await isMessageTerminal(db, address)) return false;
  const active = await readActive(db, options.environment);
  const ids: string[] = [];
  const direct = `panel:${panel.generation}`;
  const rollback = await createPreviousRollbackReview(db, active, now, direct, coverage, panel.generation);
  if (rollback) ids.push(rollback);
  if (active.candidate_id) ids.push(await createReview(db, active, "off", null, null, now, direct, panel.generation));
  if (ids.length) await db.batch(ids.map((id) => db.prepare(`UPDATE forecast_runtime_outbox SET state='sent',channel_id=?,message_id=?,lease_token=NULL,lease_until=NULL,error_code=NULL
    WHERE outbox_id=? AND state IN ('pending','sending')
      AND EXISTS(SELECT 1 FROM forecast_runtime_panels WHERE environment=? AND generation=? AND lease_token=? AND lease_until>? AND message_id=? AND channel_id=?)
      AND EXISTS(SELECT 1 FROM forecast_runtime_active WHERE environment=? AND sequence=? AND candidate_id IS ?)`)
    .bind(address.channelId, address.messageId, `review:${id}`, lease.environment, lease.generation, lease.token, Date.now(), address.messageId, address.channelId,
      active.environment, active.sequence, active.candidate_id)));
  return withMessageEdit(db, address, now, async () => payload(""), (message) => patchMessage(options, address, message), lease);
}

/** Promotion is possible only after the replacement was sent, bound and still admissible. */
export async function selectRepresentative(
  db: PublicationDatabase, lease: EnvironmentLease, now: number,
  coverage: readonly CertifiedEvidenceCoverage[] = CERTIFIED_EVIDENCE_COVERAGE,
): Promise<void> {
  if (!await renewEnvironmentLease(db, lease, now)) return;
  const eligible = await rows<{ reviewId: string; candidateId: string; hash: string; channelId: string; messageId: string }>(db,
    `SELECT json_object('reviewId',r.review_id,'candidateId',r.candidate_id,'hash',r.payload_hash,'channelId',o.channel_id,'messageId',o.message_id) row
      FROM forecast_runtime_reviews r JOIN forecast_runtime_outbox o ON o.review_id=r.review_id AND o.kind='review'
      JOIN forecast_runtime_active a ON a.environment=r.environment AND a.sequence=r.expected_sequence AND a.candidate_id IS r.previous_candidate_id
      JOIN forecast_candidates c ON c.candidate_id=r.candidate_id
      WHERE r.environment=? AND r.action='approve' AND r.expires_at>? AND o.state='sent' AND o.message_id IS NOT NULL AND o.channel_id IS NOT NULL
        AND c.state IN ('crosschecked','x_unavailable','proposed')
        AND NOT EXISTS(SELECT 1 FROM forecast_runtime_activation_history h WHERE h.review_id=r.review_id)
        AND NOT EXISTS(SELECT 1 FROM forecast_runtime_message_lifecycle l WHERE l.environment=o.environment AND l.channel_id=o.channel_id AND l.message_id=o.message_id AND l.state!='open')
      ORDER BY r.created_at DESC,r.review_id DESC`, [lease.environment, now]);
  for (const selected of eligible) {
    try {
      const sealed = await readSealedCandidate(db, selected.candidateId);
      if (sealed.hash !== selected.hash || candidateCoverageError(sealed.candidate, coverage)) continue;
    } catch { continue; }
    await db.prepare(`UPDATE forecast_runtime_panels SET representative_review_id=?
      WHERE environment=? AND lease_token=? AND generation=? AND lease_until>?`)
      .bind(selected.reviewId, lease.environment, lease.token, lease.generation, Date.now()).run();
    return;
  }
}

async function pendingEdit(db: PublicationDatabase, row: MessageRow, now: number) {
  if (row.kind === "v2" && await db.prepare(`SELECT 1 FROM forecast_v2_notification_outbox o
    JOIN forecast_v2_decision_results r ON r.decision_id=o.decision_id
    JOIN forecast_v2_decision_requests d ON d.decision_id=r.decision_id AND d.status='resolved'
    WHERE o.state='sent' AND o.channel_id=? AND o.message_id=?
      AND NOT EXISTS(SELECT 1 FROM forecast_v2_admin_commands c WHERE c.decision_id=r.decision_id) LIMIT 1`)
    .bind(row.channel_id, row.message_id).first()) return true;
  return !!await db.prepare(`SELECT 1 FROM forecast_runtime_message_lifecycle l WHERE l.environment=? AND l.channel_id=? AND l.message_id=? AND l.lease_until>?
    UNION ALL SELECT 1 FROM forecast_runtime_commands c JOIN forecast_runtime_outbox o ON o.review_id=c.review_id AND o.kind='review'
      WHERE o.environment=? AND o.channel_id=? AND o.message_id=? AND c.state='pending'
    UNION ALL SELECT 1 FROM forecast_runtime_outbox o WHERE o.environment=? AND o.channel_id=? AND o.message_id=? AND o.state='sending' AND o.lease_until>? LIMIT 1`)
    .bind(...addressArgs(addressOf(row)), now, ...addressArgs(addressOf(row)), ...addressArgs(addressOf(row)), now).first();
}
async function discoverOwnedMessages(db: PublicationDatabase, environment: PublicationEnvironment, now: number) {
  await db.prepare(`INSERT OR IGNORE INTO forecast_runtime_message_lifecycle(environment,channel_id,message_id,kind,rendered_generation,updated_at)
    SELECT DISTINCT environment,channel_id,message_id,'review',1,? FROM forecast_runtime_outbox
    WHERE environment=? AND kind='review' AND state='sent' AND message_id IS NOT NULL AND channel_id IS NOT NULL`).bind(now, environment).run();
  await db.prepare(`INSERT OR IGNORE INTO forecast_runtime_message_lifecycle(environment,channel_id,message_id,kind,rendered_generation,updated_at)
    SELECT environment,channel_id,message_id,'panel',1,? FROM forecast_runtime_panels
    WHERE environment=? AND message_id IS NOT NULL AND channel_id IS NOT NULL`).bind(now, environment).run();
  const v2 = !!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='forecast_v2_notification_outbox'").first();
  if (v2) await db.prepare(`INSERT OR IGNORE INTO forecast_runtime_message_lifecycle(environment,channel_id,message_id,kind,rendered_generation,updated_at)
    SELECT DISTINCT ?,o.channel_id,o.message_id,'v2',1,? FROM forecast_v2_notification_outbox o
    JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
    WHERE o.state='sent' AND o.channel_role='approval' AND o.message_id IS NOT NULL AND o.channel_id IS NOT NULL
      AND json_extract(d.payload_json,'$.env')=?`).bind(environment, now, environment).run();
  return v2;
}
async function reviewClosure(db: PublicationDatabase, row: MessageRow, now: number): Promise<{ reason: string; replacement?: string } | null> {
  const address = addressOf(row);
  const valid = await boundActions(db, address, now);
  if (!valid.length) return { reason: await latestApplied(db, address) ? "processed" : "expired" };
  const panel = await readPanel(db, row.environment);
  const active = await readActive(db, row.environment);
  const ready = panel?.state === "ready" && panel.rendered_generation === panel.desired_generation && panel.rendered_sequence === active.sequence
    && panel.rendered_candidate_id === active.candidate_id && panel.message_id !== row.message_id;
  const readyActions = ready ? JSON.parse(panel!.ready_actions_json) as ReadyAction[] : [];
  let replacement: string | undefined;
  for (const old of valid) {
    if (old.action === "approve") {
      const target = await db.prepare(`SELECT r.review_id FROM forecast_runtime_panels p
        JOIN forecast_runtime_reviews r ON r.review_id=p.representative_review_id
        JOIN forecast_runtime_outbox o ON o.review_id=r.review_id AND o.kind='review'
        JOIN forecast_candidates c ON c.candidate_id=r.candidate_id
        WHERE p.environment=? AND r.review_id!=? AND r.expected_sequence=? AND r.previous_candidate_id IS ?
          AND r.expires_at>? AND o.state='sent' AND c.state IN ('crosschecked','x_unavailable','proposed')
          AND NOT EXISTS(SELECT 1 FROM forecast_runtime_message_lifecycle l WHERE l.environment=o.environment AND l.channel_id=o.channel_id AND l.message_id=o.message_id AND l.state!='open')`)
        .bind(row.environment, old.reviewId, active.sequence, active.candidate_id, now).first<{ review_id: string }>();
      if (!target) return null;
      replacement = target.review_id;
    } else {
      const target = readyActions.find((a) => a.action === old.action && a.candidateId === old.candidateId && a.payloadHash === old.payloadHash);
      if (!target || !panel?.channel_id || !panel.message_id) return null;
      const bound = await boundActions(db, { environment: row.environment, channelId: panel.channel_id, messageId: panel.message_id }, now);
      if (!bound.some((a) => a.reviewId === target.reviewId)) return null;
      replacement ??= target.reviewId;
    }
  }
  return { reason: "replaced", ...(replacement === undefined ? {} : { replacement }) };
}
async function v2Closure(db: PublicationDatabase, row: MessageRow, now: number): Promise<string | null> {
  // All decisions sharing this actual address must be terminal; independent pending work survives.
  const decisions = await rows<{ status: string; expires: string; stale: number; pending: number }>(db, `SELECT json_object('status',d.status,'expires',d.expires_at,
    'pending',EXISTS(SELECT 1 FROM forecast_v2_decision_results r WHERE r.decision_id=d.decision_id AND d.status='resolved'
      AND NOT EXISTS(SELECT 1 FROM forecast_v2_admin_commands c WHERE c.decision_id=d.decision_id)),
    'stale',(d.expected_calendar_revision!=COALESCE((SELECT revision FROM forecast_v2_calendar_heads h WHERE h.event_id=d.event_id),0)
      OR EXISTS(SELECT 1 FROM json_each(d.payload_json,'$.options') option
        WHERE json_extract(option.value,'$.eventId') IS NOT NULL
          AND json_extract(option.value,'$.expectedRevision') IS NOT NULL
          AND json_extract(option.value,'$.expectedRevision')<>COALESCE(
            (SELECT revision FROM forecast_v2_calendar_heads h WHERE h.event_id=json_extract(option.value,'$.eventId')),0))
      OR EXISTS(SELECT 1 FROM json_each(d.payload_json,'$.feedIds') f WHERE NOT EXISTS(SELECT 1 FROM forecast_v2_post_versions v
        WHERE v.feed_id=CAST(f.value AS TEXT) AND v.version_id=json_extract(d.payload_json,'$.sourceVersion')
          AND v.content_hash=json_extract(d.payload_json,'$.sourceHash')
          AND v.version_id=(SELECT latest.version_id FROM forecast_v2_post_versions latest WHERE latest.feed_id=v.feed_id
            ORDER BY julianday(latest.updated_date) DESC,julianday(latest.fetched_at) DESC,latest.version_id DESC LIMIT 1))))) row
    FROM forecast_v2_notification_outbox o JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
    WHERE o.state='sent' AND o.channel_role='approval' AND o.channel_id=? AND o.message_id=? AND json_extract(d.payload_json,'$.env')=?`,
    [row.channel_id, row.message_id, row.environment]);
  if (!decisions.length || decisions.some((d) => d.pending || d.status === "pending" && Date.parse(d.expires) > now && !d.stale)) return null;
  return decisions.some((d) => d.status === "resolved") ? "decision_resolved" : decisions.some((d) => d.stale || d.status === "stale") ? "decision_stale" : "decision_expired";
}

async function renderV2Message(db: PublicationDatabase, address: MessageAddress, now: number): Promise<MessagePayload> {
  const row = await db.prepare(`SELECT o.kind,o.payload_json,o.idempotency_key,d.status,d.expected_calendar_revision,d.expires_at,
    d.payload_json AS decision_json,r.result_json,l.decision_page FROM forecast_v2_notification_outbox o
    JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
    LEFT JOIN forecast_v2_decision_results r ON r.decision_id=d.decision_id
    JOIN forecast_runtime_message_lifecycle l ON l.channel_id=o.channel_id AND l.message_id=o.message_id AND l.environment=?
    WHERE o.channel_id=? AND o.message_id=? AND o.state='sent' AND o.channel_role='approval'
      AND json_extract(d.payload_json,'$.env')=? ORDER BY o.created_at DESC LIMIT 1`)
    .bind(...addressArgs(address), address.environment)
    .first<{ kind: ForecastV2NotificationKind; payload_json: string; idempotency_key: string; status: string;
      expected_calendar_revision: number; expires_at: string; decision_json: string; result_json: string | null; decision_page: number }>();
  if (!row) return payload("확정 요청을 찾지 못했습니다.");
  if (row.result_json && row.status === "resolved") {
    const result = JSON.parse(row.result_json) as { action: string; optionId?: string; startAt?: string; endAt?: string; decidedAt: string };
    return { ...payload(decisionOutcome(JSON.parse(row.decision_json), result)),
      embeds: [{ footer: { text: `ref:${row.idempotency_key}` } }] };
  }
  const stored = await db.prepare(`SELECT * FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=?`)
    .bind(...addressArgs(address)).first<MessageRow>();
  const invalid = stored && await v2Closure(db, stored, now);
  if (invalid || row.status !== "pending") {
    if (invalid) await closeMessage(db, address, invalid, now);
    return payload(`확정 요청이 만료되었거나 원문·달력이 바뀌었습니다.\n${decisionNotice(JSON.parse(row.decision_json))}`);
  }
  return { content: "", ...renderForecastV2Notification(row.kind, JSON.parse(row.payload_json), {
    environment: address.environment, expectedRevision: row.expected_calendar_revision,
    idempotencyKey: row.idempotency_key, decisionPage: row.decision_page, expiresAt: row.expires_at,
  }) };
}
/** At most five DISTINCT owned addresses receive network work per run, including due retries. */
export async function cleanupMessages(db: PublicationDatabase, options: PresentationOptions, now: number, lease: EnvironmentLease): Promise<number> {
  if (!options.enabled) {
    const panel = await readPanel(db, options.environment);
    if (panel?.state === "uncertain") await recoverUncertainPanel(db, options, lease, panel, now);
  }
  const exhausted = await db.prepare(`UPDATE forecast_runtime_message_lifecycle SET state='dead',error_code='publication_delivery_exhausted',
    lease_token=NULL,lease_until=NULL,updated_at=? WHERE environment=? AND state IN ('open','closing') AND attempts>=?
      AND (lease_token IS NULL OR lease_until<=?)`).bind(now, options.environment, MAX_ATTEMPTS, now).run();
  if (exhausted.meta.changes) console.error(JSON.stringify({ event: "publication_message_dead", environment: options.environment, count: exhausted.meta.changes }));
  const hasV2 = await discoverOwnedMessages(db, options.environment, now);
  const candidates = await rows<MessageRow>(db, `SELECT json_object('environment',environment,'channel_id',channel_id,'message_id',message_id,'kind',kind,
    'state',state,'desired_generation',desired_generation,'rendered_generation',rendered_generation,'close_reason',close_reason,
    'replacement_review_id',replacement_review_id,'attempts',attempts,'next_attempt_at',next_attempt_at) row
    FROM forecast_runtime_message_lifecycle WHERE environment=? AND state IN ('open','closing') AND next_attempt_at<=?
      AND (lease_token IS NULL OR lease_until<=?) ORDER BY CASE state WHEN 'closing' THEN 0 ELSE 1 END,updated_at,message_id`, [options.environment, now, now]);
  let processed = 0, closed = 0;
  for (const row of candidates) {
    if (processed >= 5 || !await renewEnvironmentLease(db, lease, Date.now())) break;
    if (await pendingEdit(db, row, now)) continue;
    const address = addressOf(row);
    // Registration records an address, not permission to edit an arbitrary Discord message.
    const owned = row.kind === "panel" || !!await db.prepare(`SELECT 1 FROM forecast_runtime_outbox
      WHERE environment=? AND channel_id=? AND message_id=? AND kind='review' AND state='sent'`)
      .bind(...addressArgs(address)).first() || hasV2 && !!await db.prepare(`SELECT 1 FROM forecast_v2_notification_outbox o
      JOIN forecast_v2_decision_requests d ON d.decision_id=o.decision_id
      WHERE o.channel_id=? AND o.message_id=? AND o.state='sent' AND o.channel_role='approval' AND json_extract(d.payload_json,'$.env')=?`)
      .bind(row.channel_id, row.message_id, row.environment).first();
    if (!owned) continue;
    if (row.state === "open") {
      const panel = await readPanel(db, options.environment);
      const isPanel = panel?.message_id === row.message_id && panel.channel_id === row.channel_id;
      if (options.enabled && isPanel) continue;
      const closure = !options.enabled && (row.kind !== "v2" || options.environment === "staging")
        ? { reason: "publication_off" }
        : row.kind === "v2" ? (hasV2 ? await v2Closure(db, row, now) : null) : await reviewClosure(db, row, now);
      if (closure) await closeMessage(db, address, typeof closure === "string" ? closure : closure.reason, now, typeof closure === "string" ? undefined : closure.replacement);
      else if (row.rendered_generation === row.desired_generation) continue;
    }
    processed++;
    await withMessageEdit(db, address, now, async () => payload(
      `[${environmentName(address.environment)}] 현재 예보를 다시 확인하세요. 누르지 않으면 바뀌지 않습니다.`,
      buttons(address.environment, await boundActions(db, address, now)),
    ), (message) => patchMessage(options, address, message), lease);
    const final = await db.prepare(`SELECT state FROM forecast_runtime_message_lifecycle WHERE environment=? AND channel_id=? AND message_id=?`)
      .bind(...addressArgs(address)).first<{ state: string }>();
    if (final?.state === "closed" || final?.state === "gone") closed++;
    if (final?.state === "closed" || final?.state === "gone") await db.prepare(`UPDATE forecast_runtime_panels SET state=?,updated_at=?
      WHERE environment=? AND channel_id=? AND message_id=? AND lease_token=?`)
      .bind(final.state, now, ...addressArgs(address), lease.token).run();
  }
  return closed;
}
