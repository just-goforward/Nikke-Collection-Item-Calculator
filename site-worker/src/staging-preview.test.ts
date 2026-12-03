import { afterEach, expect, it, vi } from "vitest";
import worker from "./staging-preview";

const origin = "https://staging.nikkecollection.com";
const binding = () => ({ fetch: vi.fn(async (_request: Request) => Response.json({ ok: true },
  { headers: { "Access-Control-Allow-Origin": origin } })) });
const env = { ASSETS: binding(), PREVIEW_PUBLICATION: binding(), STATS: binding() };
const accessHeaders = { Cookie: "CF_Authorization=test", "Cf-Access-Jwt-Assertion": "jwt",
  "Cf-Access-Client-Id": "id", "Cf-Access-Client-Secret": "secret" };
const call = (path: string, init?: RequestInit) => {
  const request = new Request(origin + path, init);
  for (const [name, value] of Object.entries(accessHeaders)) request.headers.set(name, value);
  return worker.fetch(request, env);
};
function expectNoAccessHeaders(request: Request) {
  expect([...request.headers.keys()].filter(name => name === "cookie" || name.startsWith("cf-access-"))).toEqual([]);
}
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

it("reads only mapped publication paths and never forwards client credentials", async () => {
  const legacy = binding();
  vi.stubGlobal("fetch", legacy.fetch);
  for (const [path, dest] of [
    ["/api/collected-forecast/timed-v1", "/api/forecast/timed-v1"],
    ["/api/collected-forecast/timed-v1/version", "/api/forecast/timed-v1/version"],
    ["/api/collected-calendar", "/api/calendar"], ["/api/joint-supply/v2", "/api/joint-supply/v2"],
    ["/api/supply", "/api/supply"],
    ["/api/current-forecast/legacy", "https://nikkecollection.com/api/forecast"],
    ["/api/current-forecast/legacy/version", "https://nikkecollection.com/api/forecast/version"],
  ] as const) {
    const response = await call(path);
    expect(await response.json()).toEqual({ ok: true });
    const production = dest.startsWith("https:");
    const [request] = (production ? legacy : env.PREVIEW_PUBLICATION).fetch.mock.lastCall!;
    expect(production ? request.url : new URL(request.url).pathname).toBe(dest);
    expectNoAccessHeaders(request);
  }
  expect((await call("/api/current-forecast/legacy?next=other")).status).toBe(404);
  expect((await call("/api/supply", { method: "POST" })).status).toBe(405);
});

it("forwards only staging kit results and accepts the stats preflight", async () => {
  const post = (kind: string, caller = origin) => call("/api/events", { method: "POST",
    headers: { Origin: caller, "Content-Type": "application/json" }, body: JSON.stringify({ version: 1, event: { kind } }) });
  expect((await post("b_calculation")).status).toBe(400);
  expect((await post("kit_result", "https://nikkecollection.com")).status).toBe(403);
  expect(env.STATS.fetch).not.toHaveBeenCalled();
  const result = await post("kit_result");
  expect(result.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(new URL(env.STATS.fetch.mock.lastCall![0].url).pathname).toBe("/api/events");
  expect((await call("/api/stats", { method: "OPTIONS", headers: { Origin: origin,
    "Access-Control-Request-Method": "GET" } })).status).toBe(200);
  expect((await call("/api/stats")).status).toBe(200);
  expect(new URL(env.STATS.fetch.mock.lastCall![0].url).pathname).toBe("/api/stats");
  for (const [request] of env.STATS.fetch.mock.calls) expectNoAccessHeaders(request);
});

it("does not pass Access credentials to the static asset binding", async () => {
  await call("/proofs/test.bin", { headers: { Range: "bytes=0-15" } });
  const [request] = env.ASSETS.fetch.mock.lastCall!;
  expectNoAccessHeaders(request);
  expect(request.headers.get("Range")).toBe("bytes=0-15");
});

it("disallows crawling without consulting assets", async () => {
  const response = await call("/robots.txt");
  expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
  expect(env.ASSETS.fetch).not.toHaveBeenCalled();
});
