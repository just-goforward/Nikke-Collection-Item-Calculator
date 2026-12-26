import { readFile } from "node:fs/promises";
import { afterEach, expect, test, vi } from "vitest";
import { loadBGuardModule } from "./loader.ts";
import { B_GUARD_NATIVE_PIN } from "./profile.ts";

const bytes = await readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url));

afterEach(() => vi.unstubAllGlobals());

test("the content-addressed engine permits normal cache reuse and is checked on each load", async () => {
  const damaged = Uint8Array.from(bytes);
  damaged[damaged.length - 1] = bytes[bytes.length - 1]! ^ 1;
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(Uint8Array.from(bytes)))
    .mockResolvedValueOnce(new Response(damaged));
  vi.stubGlobal("fetch", request);
  await expect(loadBGuardModule()).resolves.toBeInstanceOf(WebAssembly.Module);
  await expect(loadBGuardModule()).rejects.toThrow("b_guard_wasm_hash_mismatch");
  expect(request).toHaveBeenCalledTimes(2);
  for (const [url, options] of request.mock.calls) {
    expect(url.pathname).toContain(B_GUARD_NATIVE_PIN.sha256);
    expect(options).toEqual({ cache: "default", credentials: "omit", redirect: "error" });
  }
});

test("truncated, oversized and failed engine responses never trigger a second fetch", async () => {
  for (const [body, reason] of [
    [new Response(Uint8Array.from(bytes.subarray(1))), "b_guard_wasm_hash_mismatch"],
    [new Response(new Uint8Array(bytes.length + 1)), "b_guard_wasm_hash_mismatch"],
    [new Response(null, { status: 503 }), "b_guard_wasm_fetch_failed"],
  ] as const) {
    const request = vi.fn().mockResolvedValueOnce(body);
    vi.stubGlobal("fetch", request);
    await expect(loadBGuardModule()).rejects.toThrow(reason);
    expect(request).toHaveBeenCalledTimes(1);
  }
});
