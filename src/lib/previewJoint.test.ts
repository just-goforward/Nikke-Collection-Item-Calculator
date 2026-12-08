import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalPublicationJson } from "../../shared/canonicalPublicationJson";
import { certifiedCohortWeights, type CertifiedSupplySnapshot } from "../../shared/certifiedSupply";
import { toWire } from "../../shared/certifiedRational";
import { GAME_DAY_MS } from "../../shared/gameDay";
import type { PreviewSourceError } from "./previewSourceError";

async function readJointWithStatus(status: number) {
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  vi.stubEnv("VITE_FORECAST_RUNTIME", "staging");
  vi.stubEnv("VITE_PREVIEW_LEGACY_D0", "true");
  vi.stubGlobal("fetch", async () => new Response(null, { status }));
  const { readPreviewJoint } = await import("./previewJoint");
  return readPreviewJoint({} as never, {} as never, new AbortController().signal, {} as never);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("admits the same signed joint without a second fetch or an extended lease", async () => {
  const issuedAt = Date.parse("2026-12-01T00:00:00.000Z");
  const reset = Date.parse("2026-11-30T20:00:00.000Z");
  const keyId = "test-timed";
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const environment = "staging", version = "certified-daily-v4";
  const ruleId = "schedule-kit-v4:documented-physical-supply-v2";
  const refs = [{ lawId: "dispatch-board-v1", count: 1 }];
  const base = {
    asOf: new Date(issuedAt).toISOString(), version, futureLawSemantics: "independent_given_cohort-v1",
    laws: [], coverage: { past: {}, future: {} },
    rules: [{ id: ruleId, effectiveFrom: new Date(reset).toISOString(), effectiveUntil: null,
      dispatch: refs, normalShop: [], weeklyFixed: refs, soloDays: Array.from({ length: 7 }, () => []) }],
  } as unknown as CertifiedSupplySnapshot;
  const basis = { sequence: 10, candidateId: "forecast-test-basis", contentHash: "a".repeat(64), ruleId };
  const publication = { pointer: { statement: JSON.stringify(basis), signature: "legacy" }, artifact: null };
  const timedOff = { pointer: { statement: JSON.stringify({ keyId, environment, mode: "off", sequence: issuedAt }), signature: "timed" }, artifact: null };
  const days = Array.from({ length: 15 }, (_, day) => {
    const at = new Date(reset + day * GAME_DAY_MS).toISOString();
    return { day, gameDay: new Date(reset + (day + 1) * GAME_DAY_MS).toISOString().slice(0, 10), occurrences: [
      { source: "dispatch", at, refs },
      ...([0, 7, 14].includes(day) ? [{ source: "normal-shop", at, refs: [] }] : []),
      ...([1, 8].includes(day) ? [{ source: "weekly", at, refs }] : []),
    ] };
  });
  const statement = canonicalPublicationJson({
    domain: "nikke.preview.conditional-joint-supply.v2", environment, keyId, version,
    futureLawSemantics: base.futureLawSemantics, laws: [], status: "partial",
    cohortPriors: certifiedCohortWeights(undefined, version).map(toWire),
    omissions: ["claim-history", "unannounced-solo", "collaboration-premium", "mail-and-grants"],
    sequence: issuedAt, issuedAt, expiresAt: issuedAt + 60_000, gameDay: "2026-12-01", basis, days,
    events: [{ kind: "cooperation", startsAt: new Date(reset).toISOString(), endsAt: new Date(reset + GAME_DAY_MS).toISOString(),
      sourceUrl: "https://game.naver.com/lounge/nikke/board/detail/1", sourceHash: "b".repeat(64) }],
  });
  const signature = base64(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(statement)));
  const request = vi.fn().mockImplementationOnce(async () => Response.json({ statement, signature, remainingMs: 1000 }))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  vi.stubEnv("VITE_FORECAST_RUNTIME", environment);
  vi.stubEnv("VITE_PREVIEW_LEGACY_D0", "true");
  vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID", keyId);
  vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64", base64(await crypto.subtle.exportKey("raw", keys.publicKey)));
  vi.stubGlobal("fetch", request);
  vi.useFakeTimers({ now: issuedAt, toFake: ["Date", "performance"] });
  const { readPreviewJoint } = await import("./previewJoint");
  const signal = new AbortController().signal;
  const acquired = await readPreviewJoint(base, publication, signal, timedOff);
  vi.advanceTimersByTime(100);
  const admitted = await readPreviewJoint(base, publication, signal, timedOff, true);
  expect(admitted).toMatchObject({ sequence: issuedAt, until: 1000, wallUntil: issuedAt + 1000 });
  expect(admitted?.snapshot).toEqual(acquired?.snapshot);
  expect(request).toHaveBeenCalledTimes(1);
  await expect(readPreviewJoint(base, publication, signal, timedOff, true)).rejects.toMatchObject({ reason: "network", renewable: true });
});

it("accepts a signed empty-fact recurring-only joint statement", async () => {
  const issuedAt = Date.parse("2026-12-25T05:05:00+09:00");
  const reset = Date.parse("2026-12-25T05:00:00+09:00");
  const keyId = "test-timed";
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const environment = "staging", version = "certified-daily-v4";
  const ruleId = "schedule-kit-v4:documented-physical-supply-v2";
  const refs = [{ lawId: "dispatch-board-v1", count: 1 }];
  const base = {
    asOf: new Date(issuedAt).toISOString(), version, futureLawSemantics: "independent_given_cohort-v1",
    laws: [], coverage: { past: {}, future: {} },
    rules: [{ id: ruleId, effectiveFrom: new Date(reset).toISOString(), effectiveUntil: null,
      dispatch: refs, normalShop: refs, weeklyFixed: refs, soloDays: Array.from({ length: 7 }, () => []) }],
  } as unknown as CertifiedSupplySnapshot;
  const basis = { sequence: 10, candidateId: "forecast-test-basis", contentHash: "a".repeat(64), ruleId };
  const publication = { pointer: { statement: JSON.stringify(basis), signature: "legacy" }, artifact: null };
  const timedOff = { pointer: { statement: JSON.stringify({ keyId, environment, mode: "off", sequence: issuedAt }), signature: "timed" }, artifact: null };
  const days = Array.from({ length: 15 }, (_, day) => {
    const at = new Date(reset + day * GAME_DAY_MS).toISOString();
    const gameDay = new Date(reset + (day + 1) * GAME_DAY_MS).toISOString().slice(0, 10);
    const weekday = new Date(reset + day * GAME_DAY_MS + 9 * 3_600_000).getUTCDay();
    return { day, gameDay, occurrences: [
      { source: "dispatch", at, refs },
      ...(weekday === 2 ? [{ source: "normal-shop", at, refs }] : []),
      ...(weekday === 3 ? [{ source: "weekly", at, refs }] : []),
    ] };
  });
  const statement = canonicalPublicationJson({
    domain: "nikke.preview.conditional-joint-supply.v2", environment, keyId, version,
    futureLawSemantics: base.futureLawSemantics, laws: [], status: "partial",
    cohortPriors: certifiedCohortWeights(undefined, version).map(toWire),
    omissions: ["claim-history", "unannounced-solo", "collaboration-premium", "mail-and-grants"],
    sequence: issuedAt, issuedAt, expiresAt: issuedAt + 60_000, gameDay: "2026-12-25", basis, days,
    events: [],
  });
  const signature = base64(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(statement)));
  vi.resetModules();
  vi.stubEnv("BASE_URL", "/preview/");
  vi.stubEnv("VITE_FORECAST_RUNTIME", environment);
  vi.stubEnv("VITE_PREVIEW_LEGACY_D0", "true");
  vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID", keyId);
  vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64", base64(await crypto.subtle.exportKey("raw", keys.publicKey)));
  vi.stubGlobal("fetch", async () => Response.json({ statement, signature, remainingMs: 1000 }));
  vi.useFakeTimers({ now: issuedAt, toFake: ["Date", "performance"] });
  const { readPreviewJoint } = await import("./previewJoint");
  const acquired = await readPreviewJoint(base, publication, new AbortController().signal, timedOff);
  expect(acquired?.sequence).toBe(issuedAt);
  expect(acquired?.snapshot.events.filter(event => event.kind === "dispatch")).toHaveLength(15);
  expect(acquired?.snapshot.events.filter(event => event.kind === "shop")).toHaveLength(2);
  expect(acquired?.snapshot.events.filter(event => event.kind === "weekly-kits")).toHaveLength(2);
  expect(acquired?.snapshot.events.filter(event => event.kind === "solo")).toHaveLength(0);
});

describe("readPreviewJoint HTTP status", () => {
  it("reports no joint model only for 404", async () => {
    await expect(readJointWithStatus(404)).resolves.toBeNull();
  });

  it("surfaces 503 as a renewable joint read failure instead of a D0-only downgrade", async () => {
    const error = await readJointWithStatus(503).then(() => null, (reason: unknown) => reason);
    expect((error as PreviewSourceError).source).toBe("joint");
    expect((error as PreviewSourceError).reason).toBe("network");
    expect((error as PreviewSourceError).renewable).toBe(true);
  });
});
