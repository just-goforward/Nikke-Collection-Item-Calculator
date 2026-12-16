import { afterEach, expect, it, vi } from "vitest";
import worker from "./worker";

const origin = "https://staging.nikkecollection.com";
const binding = () => ({
  fetch: vi.fn(async (_request: Request) => Response.json({ ok: true })),
});
const env = { ASSETS: binding(), PREVIEW_PUBLICATION: binding() };
const accessHeaders = {
  Cookie: "CF_Authorization=test",
  "Cf-Access-Jwt-Assertion": "jwt",
  "Cf-Access-Client-Id": "id",
  "Cf-Access-Client-Secret": "secret",
};

const call = (path: string, init?: RequestInit, hostOrigin = origin) => {
  const request = new Request(hostOrigin + path, init);
  for (const [name, value] of Object.entries(accessHeaders)) request.headers.set(name, value);
  return worker.fetch(request, env);
};

function expectNoAccessHeaders(request: Request) {
  expect(
    [...request.headers.keys()].filter((name) => name === "cookie" || name.startsWith("cf-access-")),
  ).toEqual([]);
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("reads only mapped publication and legacy paths and never forwards Access credentials", async () => {
  const legacy = binding();
  vi.stubGlobal("fetch", legacy.fetch);
  for (const [path, dest] of [
    ["/api/collected-forecast/timed-v1", "/api/forecast/timed-v1"],
    ["/api/collected-forecast/timed-v1/version", "/api/forecast/timed-v1/version"],
    ["/api/collected-calendar", "/api/calendar"],
    ["/api/joint-supply/v2", "/api/joint-supply/v2"],
    ["/api/current-forecast/legacy", "https://nikkecollection.com/api/forecast"],
    ["/api/current-forecast/legacy/version", "https://nikkecollection.com/api/forecast/version"],
  ] as const) {
    const response = await call(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
    const isLegacy = dest.startsWith("https:");
    const [request] = (isLegacy ? legacy : env.PREVIEW_PUBLICATION).fetch.mock.lastCall!;
    expect(isLegacy ? request.url : new URL(request.url).pathname).toBe(dest);
    expectNoAccessHeaders(request);
  }
  expect((await call("/api/current-forecast/legacy?next=other")).status).toBe(404);
  expect((await call("/api/collected-calendar", { method: "POST" })).status).toBe(405);
  expect((await call("/api/supply")).status).toBe(404);
  expect((await call("/api/collected-forecast/timed-v1", undefined, "https://nikkecollection.com")).status).toBe(404);
});

it("blocks stats and event endpoints while B-Guard staging has stats disabled", async () => {
  expect((await call("/api/stats")).status).toBe(404);
  expect((await call("/api/events", { method: "POST", body: "{}" })).status).toBe(404);
  expect(env.PREVIEW_PUBLICATION.fetch).not.toHaveBeenCalled();
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});

it("rejects non-JSON or non-200 upstream responses", async () => {
  env.PREVIEW_PUBLICATION.fetch.mockResolvedValueOnce(
    new Response("<html>error</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  );
  expect((await call("/api/collected-forecast/timed-v1")).status).toBe(502);

  env.PREVIEW_PUBLICATION.fetch.mockResolvedValueOnce(
    new Response("not found", { status: 404, headers: { "Content-Type": "application/json" } }),
  );
  expect((await call("/api/collected-forecast/timed-v1")).status).toBe(404);
});

it("strips Access credentials before forwarding to static assets", async () => {
  await call("/assets/b-guard-test.wasm", { headers: { Range: "bytes=0-15" } });
  const [request] = env.ASSETS.fetch.mock.lastCall!;
  expectNoAccessHeaders(request);
  expect(request.headers.get("Range")).toBe("bytes=0-15");
});

it("disallows crawling on /robots.txt without consulting assets", async () => {
  const response = await call("/robots.txt");
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});
