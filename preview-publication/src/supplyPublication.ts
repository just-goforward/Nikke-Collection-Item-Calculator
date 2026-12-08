import { readBoundedJson } from "../../shared/boundedHttp.ts";
import { canonicalPublicationJson } from "../../shared/canonicalPublicationJson.ts";
import { toWire } from "../../shared/certifiedRational.ts";
import { certifiedCohortWeights } from "../../shared/certifiedSupply.ts";
import {
  type PublicationBytes,
  type PublicationByteTrust,
  type SignedPublicationBytes,
  verifyPublicationBytes,
} from "../../shared/forecastPublicationBytes.ts";
import { gameDayKey } from "../../shared/gameDay.ts";
import type { CalendarProjection } from "./calendar.ts";
import { conditionalTimeline, SUPPLY_RULE } from "./supply.ts";

const origin = "https://nikkecollection.com/api/forecast";
const trust = {
  channel: "legacy",
  environment: "production",
  keyId: "production-v1",
  publicKeyBase64: "BJAu/55jE5vGF7axWWKIp3RbjZyjm1QPY4IuqSzMf9Y=",
} satisfies Omit<PublicationByteTrust, "minimumSequence" | "onPointer">;
const initialHash = "b864b3864756c47317cd4d1b910bc120e351e83040be51d2dd929f7b9adc1c70";
const omissions = ["claim-history", "unannounced-solo", "collaboration-premium", "mail-and-grants"];

export type PublicationBasis = { basis_sequence: number; basis_pointer: string | null };
export type PublicationFetcher = (request: Request) => Promise<Response>;
export type PublicationSigner = (doc: unknown) => Promise<SignedPublicationBytes>;
type Clock = () => number;
class LegacyUnavailable extends Error {}

async function legacy(version2: boolean, fetcher: PublicationFetcher, clock: Clock) {
  const start = clock();
  const request = new Request(origin + (version2 ? "/version" : ""), {
    method: "GET", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8e3),
  });
  let response: Response;
  try {
    response = await fetcher(request);
  } catch {
    throw new LegacyUnavailable();
  }
  if (response.status >= 500 || response.status === 429) {
    await response.body?.cancel();
    throw new LegacyUnavailable();
  }
  if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json") {
    await response.body?.cancel();
    throw Error("legacy_unavailable");
  }
  const data = await readBoundedJson(response, version2 ? 4096 : 768 * 1024, "legacy_size");
  if (!data || typeof data !== "object" ||
    Object.keys(data).sort().join(",") !== (version2 ? "pointer,remainingMs" : "artifact,pointer,remainingMs") ||
    !("pointer" in data) || !("remainingMs" in data) || typeof data.remainingMs !== "number" ||
    !Number.isSafeInteger(data.remainingMs) || data.remainingMs <= 0 || data.remainingMs > 6e4) throw Error("legacy_wire");
  return { data, deadline: start + data.remainingMs };
}

export async function prepareSupply(
  previous: PublicationBasis | null, projection: CalendarProjection | null, slot: number, expiresAt: number,
  sign: PublicationSigner, fetcher: PublicationFetcher, clock: Clock, scope: "preview" | "production" = "preview",
) {
  let sequence = previous?.basis_sequence ?? 10, pointerWire = previous?.basis_pointer ?? null;
  const absent = () => ({ sequence, pointerWire, supply: null, joint: null, timed: null, deadline: expiresAt, transient: false });
  const response = await legacy(false, fetcher, clock).catch(err => ({ transient: err instanceof LegacyUnavailable }));
  if ("transient" in response) return { ...absent(), transient: response.transient };
  const { data, deadline } = response;
  const { pointer: signedPointer, artifact } = data as typeof data & PublicationBytes;
  const verified = await (async () => {
    const wire = canonicalPublicationJson(signedPointer);
    return verifyPublicationBytes({ pointer: signedPointer, artifact }, {
      ...trust, minimumSequence: sequence,
      onPointer(s) {
        if (s === sequence && pointerWire && pointerWire !== wire) throw Error("legacy_equivocation");
        if (s === 10 && JSON.parse(signedPointer.statement).contentHash !== initialHash) throw Error("legacy_bootstrap_identity");
        sequence = s;
        pointerWire = wire;
      },
    });
  })().catch(() => null);
  if (!verified) return absent();
  const { pointer, snapshot } = verified;
  if (!snapshot || !projection || pointer.issuedAt > clock()) return absent();
  const built = (() => {
    try {
      const timeline = conditionalTimeline(snapshot, projection.facts, slot);
      return { timeline, today: scope === "production" ? timeline.today() : null };
    } catch (error) {
      if (scope === "production") return null;
      throw error;
    }
  })();
  if (!built) return absent();
  const { timeline } = built;
  const production = scope === "production";
  const common = {
    environment: production ? "production" : "staging",
    keyId: production ? "production-conditional-v1" : "preview-collected-timed-v1",
    sequence: slot,
    issuedAt: slot,
    expiresAt,
    gameDay: gameDayKey(slot),
    status: "partial",
    basis: { sequence, candidateId: pointer.candidateId, contentHash: pointer.contentHash, ruleId: SUPPLY_RULE },
    events: projection.facts,
  };
  const supply = production ? null :
    JSON.stringify(await sign({ ...common, domain: "nikke.preview.conditional-supply.v1", days: timeline.summary }));
  if (projection.disputed)
    return { sequence, pointerWire, supply, joint: null, timed: null, deadline, transient: false };
  const model = {
    ...common,
    version: snapshot.version,
    futureLawSemantics: snapshot.futureLawSemantics,
    laws: snapshot.laws,
    cohortPriors: certifiedCohortWeights(undefined, snapshot.version).map(toWire),
  };
  const joint = production ? null : JSON.stringify(await sign({
    ...model, domain: "nikke.preview.conditional-joint-supply.v1", omissions: ["current-day", ...omissions], days: timeline.days,
  }));
  const timed = JSON.stringify(await sign({
    ...model,
    domain: production ? "nikke.production.conditional-joint-supply.v2" : "nikke.preview.conditional-joint-supply.v2",
    omissions,
    days: [built.today ?? timeline.today(), ...timeline.days],
  }));
  return { sequence, pointerWire, supply, joint, timed, deadline, transient: false };
}

export async function legacyHeadDeadline(pointerWire: string, fetcher: PublicationFetcher, clock: Clock) {
  const { data, deadline } = await legacy(true, fetcher, clock);
  if (canonicalPublicationJson(data.pointer) !== pointerWire) throw Error("legacy_changed");
  return deadline;
}
