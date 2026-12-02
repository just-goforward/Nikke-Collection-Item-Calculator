import { afterEach, describe, expect, it, vi } from "vitest";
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
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
