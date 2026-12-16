const STAGING_ORIGIN = "https://staging.nikkecollection.com";

type Binding = { fetch(request: Request): Promise<Response> };
export type BGuardStagingEnv = {
  ASSETS: Binding;
  PREVIEW_PUBLICATION: Binding;
};

const PUBLICATION_ROUTES = new Map<string, string>([
  ["/api/collected-forecast/timed-v1", "/api/forecast/timed-v1"],
  ["/api/collected-forecast/timed-v1/version", "/api/forecast/timed-v1/version"],
  ["/api/collected-calendar", "/api/calendar"],
  ["/api/joint-supply/v2", "/api/joint-supply/v2"],
]);

const LEGACY_ROUTES = new Map<string, string>([
  ["/api/current-forecast/legacy", "/api/forecast"],
  ["/api/current-forecast/legacy/version", "/api/forecast/version"],
]);

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
} as const;

const errorResponse = (status: number) => new Response(null, { status, headers: SECURITY_HEADERS });

export default {
  async fetch(request: Request, env: BGuardStagingEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (url.origin !== STAGING_ORIGIN) return errorResponse(404);
    if (path === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n", {
        headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    if (path !== "/api" && !path.startsWith("/api/")) {
      const asset = new Request(request);
      for (const name of [...asset.headers.keys()]) {
        const lower = name.toLowerCase();
        if (lower === "cookie" || lower.startsWith("cf-access-")) asset.headers.delete(name);
      }
      return env.ASSETS.fetch(asset);
    }
    if (url.href !== STAGING_ORIGIN + path) return errorResponse(404);
    const collected = PUBLICATION_ROUTES.get(path);
    const production = LEGACY_ROUTES.get(path);
    if (!collected && !production) return errorResponse(404);
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { ...SECURITY_HEADERS, Allow: "GET" } });
    }
    const upstream = new Request(
      collected
        ? `https://preview-publication.internal${collected}`
        : `https://nikkecollection.com${production}`,
      { headers: { Accept: "application/json" }, redirect: "manual" },
    );
    try {
      const response = collected ? await env.PREVIEW_PUBLICATION.fetch(upstream) : await fetch(upstream);
      if (
        response.status !== 200 ||
        response.headers.get("Content-Type")?.split(";")[0]?.trim() !== "application/json"
      ) {
        await response.body?.cancel();
        return errorResponse(response.status >= 400 ? response.status : 502);
      }
      return new Response(response.body, {
        headers: { ...SECURITY_HEADERS, "Content-Type": "application/json" },
      });
    } catch {
      return errorResponse(502);
    }
  },
};
