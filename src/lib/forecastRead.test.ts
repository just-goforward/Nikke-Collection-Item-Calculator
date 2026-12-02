import { describe, expect, it } from "vitest";
import { PREVIEW_TIMED_FEED, readForecast } from "./forecastRead";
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
