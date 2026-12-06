import { afterEach, describe, expect, it, vi } from "vitest";
import { PREVIEW_TIMED_FEED, readForecast } from "./forecastRead";
import { publicationDomains } from "../../shared/forecastPublicationBytes";
import { PreviewSourceError } from "./previewSourceError";

const respond = (status: number) => (async () => new Response(status === 204 ? null : "{}", {
  status, headers: { "content-type": "application/json" },
})) as unknown as typeof fetch;

async function failure(status: number) {
  const error = await readForecast(`${PREVIEW_TIMED_FEED}/version`, new AbortController().signal, respond(status), "version")
    .then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PreviewSourceError);
  return error as PreviewSourceError;
}

describe("readForecast HTTP status", () => {
  it("treats 503 as a renewable read failure and 404 as a definitive absence", async () => {
    const unavailable = await failure(503);
    expect(unavailable.reason).toBe("network");
    expect(unavailable.renewable).toBe(true);
    const missing = await failure(404);
    expect(missing.reason).toBe("missing");
    expect(missing.renewable).toBe(false);
  });

  it("does not accept a non-200 success status as a publication", async () => {
    expect((await failure(204)).reason).toBe("invalid");
  });
});

describe("preview primary head admission", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reuses the acquired OFF head once and detects a successor after the lease expires", async () => {
    const issuedAt = Date.parse("2026-12-01T00:00:00.000Z");
    const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
    const keyId = "test-timed";
    const sign = async (sequence: number) => {
      const statement = JSON.stringify({
        domain: publicationDomains("timed-v1").pointer, environment: "staging", keyId,
        sequence, mode: "off", candidateId: null, contentHash: null, operationId: "1", issuedAt,
      });
      return { statement, signature: base64(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(statement))) };
    };
    const pointer = await sign(1), successor = await sign(2);
    let primary = pointer;
    const request = vi.fn(async (path: string) => Response.json({
      pointer: primary, remainingMs: 1000, ...(path.endsWith("/version") ? {} : { artifact: null }),
    }));
    vi.stubGlobal("fetch", request);
    vi.stubEnv("BASE_URL", "/preview/");
    vi.stubEnv("VITE_FORECAST_RUNTIME", "staging");
    vi.stubEnv("VITE_PREVIEW_LEGACY_D0", "true");
    vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID", keyId);
    vi.stubEnv("VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64", base64(await crypto.subtle.exportKey("raw", keys.publicKey)));
    vi.useFakeTimers({ now: issuedAt, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.resetModules();
    const { runtimeForecast } = await import("./runtimeForecast");
    const { previewHeadLease, PREVIEW_TIMED_FEED } = await import("./forecastRead");
    await Promise.all([runtimeForecast.refresh(), runtimeForecast.acquire(new Date().toISOString(), true)]);
    const off = runtimeForecast.peekOff();
    expect(off?.pointer).toEqual(pointer);

    await expect(previewHeadLease(PREVIEW_TIMED_FEED, off!.pointer)).resolves.toMatchObject({ wallUntil: issuedAt + 1000 });
    expect(request.mock.calls.filter(([path]) => path.endsWith("/version"))).toHaveLength(1);

    await runtimeForecast.acquire(new Date().toISOString(), true);
    vi.advanceTimersByTime(1000);
    primary = successor;
    await expect(previewHeadLease(PREVIEW_TIMED_FEED, off!.pointer)).rejects.toThrow("preview_source_advanced");
    expect(request.mock.calls.filter(([path]) => path.endsWith("/version"))).toHaveLength(3);
  });
});
