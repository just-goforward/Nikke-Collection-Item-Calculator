import { STAGING_PREVIEW_ORIGIN as origin } from "../../shared/siteLocales";
import { proxyPreviewStats } from "../../preview-gateway/stats.mjs";

type Binding = { fetch(request: Request): Promise<Response> };
type Env = { ASSETS: Binding; PREVIEW_PUBLICATION: Binding; STATS: Binding };
const publication = new Map([
  ["/api/collected-forecast/timed-v1", "/api/forecast/timed-v1"],
  ["/api/collected-forecast/timed-v1/version", "/api/forecast/timed-v1/version"],
  ["/api/collected-calendar", "/api/calendar"],
  ["/api/joint-supply/v2", "/api/joint-supply/v2"],
  ["/api/supply", "/api/supply"],
]);
const legacy = new Map([
  ["/api/current-forecast/legacy", "/api/forecast"],
  ["/api/current-forecast/legacy/version", "/api/forecast/version"],
]);
const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" };
const error = (status: number) => new Response(null, { status, headers });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url), path = url.pathname;
    if (url.origin !== origin) return error(404);
    if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n",
      { headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
    if (path !== "/api" && !path.startsWith("/api/")) {
      const asset = new Request(request);
      for (const name of [...asset.headers.keys()])
        if (name.toLowerCase() === "cookie" || name.toLowerCase().startsWith("cf-access-")) asset.headers.delete(name);
      return env.ASSETS.fetch(asset);
    }
    if (url.href !== origin + path) return error(404);
    if (path === "/api/stats" || path === "/api/events")
      return proxyPreviewStats(request, env.STATS, { method: path === "/api/stats" ? "GET" : "POST",
        upstream: `https://stats-staging.internal${path}` }, origin);
    const collected = publication.get(path), production = legacy.get(path);
    if (!collected && !production) return error(404);
    if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...headers, Allow: "GET" } });
    const upstream = new Request(collected ? `https://preview-publication.internal${collected}` :
      `https://nikkecollection.com${production}`, { headers: { Accept: "application/json" }, redirect: "manual" });
    try {
      const response = collected ? await env.PREVIEW_PUBLICATION.fetch(upstream) : await fetch(upstream);
      if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json") {
        await response.body?.cancel();
        return error(response.status >= 400 ? response.status : 502);
      }
      return new Response(response.body, { headers: { ...headers, "Content-Type": "application/json" } });
    } catch { return error(502); }
  },
};
