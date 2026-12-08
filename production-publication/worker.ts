import { type CalendarProjection, CalendarShadowMismatch, type PublisherSession, readCalendarLease, readCalendarLeaseWithShadow } from "../preview-publication/src/calendar.ts";
import {
  legacyHeadDeadline,
  prepareSupply,
  type PublicationBasis,
  type PublicationFetcher,
  type PublicationSigner,
} from "../preview-publication/src/supplyPublication.ts";
import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import { encodeBase64, importPublicationSigningKey } from "../shared/forecastPublication.ts";
import { GAME_DAY_MS, gameDayKey, gameDayStartMs } from "../shared/gameDay.ts";
import {
  assertUsageAllowed,
  readUsageGuardState,
  UsageGuardError,
  usageGuardLeaseDeadlineMs,
} from "../shared/usageGuard.ts";

export const KEY_ID = "production-conditional-v1";
type PublisherDatabase = { withSession(constraint: "first-primary"): PublisherSession };
type UsageGuardDatabase = Parameters<typeof assertUsageAllowed>[0];
const shadowSnapshots = new WeakMap<PublisherDatabase, Awaited<ReturnType<typeof readCalendarLeaseWithShadow>>>();
export type Env = {
  CALENDAR_SHADOW_MODE?: string;
  CONDITIONAL_PUBLIC_KEY: string;
  CONDITIONAL_SIGNING_KEY: string;
  PRODUCTION_SOURCE_DB: PublisherDatabase;
  PUBLICATION_DB: PublisherDatabase;
  PUBLICATION_ENABLED: string;
  USAGE_GUARD_DB: UsageGuardDatabase;
};
type ConditionalHead = PublicationBasis & {
  sequence: number;
  expires_at: number;
  calendar_json: string;
  joint_json: string | null;
};

export async function documents(
  previous: PublicationBasis | null, projection: CalendarProjection | null, slot: number, expires: number,
  key: CryptoKey, fetcher: PublicationFetcher, clock: () => number,
) {
  const sign: PublicationSigner = async doc => {
    const statement = canonicalPublicationJson(doc);
    return {
      statement,
      signature: encodeBase64(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(statement)))),
    };
  };
  const next = await prepareSupply(previous, projection, slot, expires, sign, fetcher, clock, "production");
  const calendar = await sign({
    domain: "nikke.production.collected-calendar.v1", environment: "production", keyId: KEY_ID,
    sequence: slot, issuedAt: slot, expiresAt: expires, gameDay: gameDayKey(slot),
    status: projection?.facts.length ? "partial" : "unavailable", events: projection?.facts ?? [],
  });
  return { next, calendar };
}

export async function publish(env: Env, slot: number, clock = Date.now, fetcher: PublicationFetcher = fetch) {
  if (env.PUBLICATION_ENABLED !== "true") return;
  const now = clock(), expires = Math.min(slot + 9e5, gameDayStartMs(slot) + GAME_DAY_MS);
  if (!Number.isSafeInteger(slot) || now < slot || now >= expires) return;
  try {
    await assertUsageAllowed(env.USAGE_GUARD_DB, "production_forecast_automation", now);
  } catch (error) {
    if (error instanceof UsageGuardError) return;
    throw error;
  }
  const db = env.PUBLICATION_DB.withSession("first-primary");
  const previous = await db.prepare("SELECT * FROM conditional_head WHERE singleton=1").first<ConditionalHead>();
  if (previous && previous.sequence >= slot) return;
  const binding = env.PRODUCTION_SOURCE_DB;
  let source: { projection: CalendarProjection; freshUntil: number } | null;
  if (env.CALENDAR_SHADOW_MODE === "true") {
    const shadow = await readCalendarLeaseWithShadow(binding.withSession("first-primary"), now, shadowSnapshots.get(binding)).catch(error => {
      if (error instanceof CalendarShadowMismatch) console.warn("calendar_projection_shadow", error.shadowParity);
      return null;
    });
    if (shadow) {
      shadowSnapshots.set(binding, shadow);
      console.info("calendar_projection_shadow", shadow.shadowParity);
    } else {
      shadowSnapshots.delete(binding);
    }
    source = shadow;
  } else {
    source = await readCalendarLease(binding.withSession("first-primary"), now).catch(() => null);
  }
  const validUntil = Math.min(expires, source?.freshUntil ?? expires);
  const key = await importPublicationSigningKey(env.CONDITIONAL_SIGNING_KEY);
  const { next, calendar } = await documents(previous, source?.projection ?? null, slot, validUntil, key, fetcher, clock);
  const verify = await crypto.subtle.importKey("raw", Uint8Array.from(atob(env.CONDITIONAL_PUBLIC_KEY), ch => ch.charCodeAt(0)), "Ed25519", false, ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", verify, Uint8Array.from(atob(calendar.signature), ch => ch.charCodeAt(0)), new TextEncoder().encode(calendar.statement)))
    throw Error("conditional_key_mismatch");
  await db.prepare(`INSERT INTO conditional_head(singleton,sequence,expires_at,basis_sequence,basis_pointer,calendar_json,joint_json)
    VALUES(1,?,?,?,?,?,CASE WHEN round((julianday('now')-2440587.5)*86400000) < ? THEN ? ELSE NULL END)
    ON CONFLICT(singleton) DO UPDATE SET sequence=excluded.sequence,expires_at=excluded.expires_at,basis_sequence=excluded.basis_sequence,basis_pointer=excluded.basis_pointer,calendar_json=excluded.calendar_json,joint_json=excluded.joint_json
    WHERE excluded.sequence>conditional_head.sequence AND (excluded.basis_sequence>conditional_head.basis_sequence OR (excluded.basis_sequence=conditional_head.basis_sequence AND (conditional_head.basis_pointer IS NULL OR excluded.basis_pointer IS conditional_head.basis_pointer)))`)
    .bind(slot, validUntil, next.sequence, next.pointerWire, JSON.stringify(calendar), Math.min(validUntil, next.deadline), next.timed).run();
}

const json = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

export async function serve(request: Request, env: Env, clock = Date.now, fetcher: PublicationFetcher = fetch) {
  const url = new URL(request.url), calendar = url.pathname === "/api/calendar";
  if (url.origin !== "https://nikkecollection.com" || url.search || !calendar && url.pathname !== "/api/joint-supply/v2")
    return json({ error: "not_found" }, 404);
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  try {
    if (env.PUBLICATION_ENABLED !== "true") throw Error();
    const now = clock();
    const guardState = await readUsageGuardState(env.USAGE_GUARD_DB);
    const guardDeadline = usageGuardLeaseDeadlineMs(guardState, "production_forecast_automation", now);
    if (guardDeadline <= now) throw Error();
    const row = await env.PUBLICATION_DB.withSession("first-primary")
      .prepare("SELECT * FROM conditional_head WHERE singleton=1").first<ConditionalHead>();
    const wire = calendar ? row?.calendar_json : row?.joint_json;
    if (!row || !wire || now < row.sequence || now >= row.expires_at || gameDayKey(now) !== gameDayKey(row.sequence)) throw Error();
    const envelope = JSON.parse(wire), statement = JSON.parse(envelope.statement);
    if (statement.sequence !== row.sequence || statement.expiresAt !== row.expires_at) throw Error();
    const deadline = calendar ? row.expires_at : row.basis_pointer ? await legacyHeadDeadline(row.basis_pointer, fetcher, clock) : 0;
    const remainingMs = Math.min(6e4, Math.min(row.expires_at, deadline, guardDeadline) - clock());
    if (remainingMs <= 0) throw Error();
    return json({ ...envelope, remainingMs }, 200);
  } catch {
    return json({ error: "conditional_unavailable" }, 503);
  }
}

export default {
  scheduled(event: { scheduledTime: number }, env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }) {
    ctx.waitUntil(publish(env, event.scheduledTime));
  },
  fetch(request: Request, env: Env) {
    return serve(request, env);
  },
};
