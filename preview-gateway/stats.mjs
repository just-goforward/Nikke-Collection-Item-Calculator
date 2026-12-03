const origin = 'https://nikkecollection.com';
const routes = new Map([
  ['/preview/api/stats', { method: 'GET', upstream: 'https://stats-staging.internal/api/stats' }],
  ['/preview/api/events', { method: 'POST', upstream: 'https://stats-staging.internal/api/events' }],
]);
const responsePolicy = {
  'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Preview-Data': 'staging-stats-only', Vary: 'Origin',
};
const requestHeaders = ['accept', 'origin', 'content-type', 'cf-connecting-ip', 'user-agent',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'if-none-match',
  'access-control-request-method', 'access-control-request-headers'];
const responseHeaders = ['etag', 'retry-after', 'access-control-allow-headers',
  'access-control-allow-methods', 'access-control-max-age'];
const error = (status, code, allow) => Response.json({ error: code }, {
  status, headers: allow ? { ...responsePolicy, Allow: allow } : responsePolicy,
});

// The old receiver supports several event kinds and accepts additional properties.
// Admit only the O/X wire vocabulary; the receiver still authenticates the token,
// validates field values and game transitions, and performs the actual aggregation.
const envelopeKeys = new Set(['version', 'eventId', 'turnstileToken', 'event', 'sourceHost', 'clientTime']);
const resultKeys = new Set(['kind', 'kit', 'recommendedUses', 'strategy', 'outcome', 'successAttempt',
  'start', 'resultState', 'stockBefore', 'stockAfter']);
const stateKeys = new Set(['grade', 'level', 'exp']);
const stockKeys = new Set(['blue', 'purple', 'yellow']);
const stateAndStock = { start: stateKeys, resultState: stateKeys, stockBefore: stockKeys, stockAfter: stockKeys };
function fields(value, keys, nested = {}) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, field]) => keys.has(key) &&
      (Object.hasOwn(nested, key) ? fields(field, nested[key]) : field === null || typeof field !== 'object'));
}

async function readKitResult(request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return error(415, 'json_required');
  const limit = 4096;
  if (Number(request.headers.get('Content-Length')) > limit) return error(413, 'payload_too_large');
  if (!request.body) return error(400, 'invalid_payload');
  const bytes = new Uint8Array(limit);
  let size = 0;
  const reader = request.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > limit - size) {
        await reader.cancel();
        return error(413, 'payload_too_large');
      }
      bytes.set(value, size);
      size += value.length;
    }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (body?.version !== 1 || body.event?.kind !== 'kit_result' ||
        !Object.keys(body).every(k => envelopeKeys.has(k) && (k === 'event' || typeof body[k] !== 'object')) ||
        !fields(body.event, resultKeys, stateAndStock)) return error(400, 'invalid_payload');
    // Re-encode the admitted object; do not relay duplicate JSON keys discarded by JSON.parse.
    return JSON.stringify(body);
  } catch { return error(400, 'invalid_payload'); }
  finally { reader.releaseLock(); }
}

export async function proxyPreviewStats(request, binding, route, origin) {
  const method = request.method;
  if (method !== route.method && method !== 'OPTIONS') return error(405, 'method_not_allowed', route.method + ', OPTIONS');
  const caller = request.headers.get('Origin');
  if (caller !== origin && !(caller === null && method === 'GET')) return error(403, 'origin_not_allowed');
  if (request.headers.get('Service-Worker') === 'script' || request.headers.get('Sec-Fetch-Dest') === 'serviceworker')
    return error(403, 'service_worker_forbidden');
  const preflight = method === 'OPTIONS' && request.headers.get('Access-Control-Request-Method') === route.method &&
    (request.headers.get('Access-Control-Request-Headers') ?? '').split(',')
      .every(s => !s.trim() || s.trim().toLowerCase() === 'content-type');
  if (method !== route.method && !preflight) return error(405, 'method_not_allowed', route.method + ', OPTIONS');
  if (!binding) return error(503, 'service_not_configured');
  const body = method === 'POST' ? await readKitResult(request) : null;
  if (body instanceof Response) return body;
  const headers = new Headers();
  for (const name of requestHeaders) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  // Only Cloudflare's ingress IP is retained. No cookies, authorization, profile selector,
  // caller URL, or forwarded-IP alternatives. The receiver owns quotas, validation and Turnstile.
  try {
    const forwarded = new Request(route.upstream, { method, headers, body, redirect: 'manual', credentials: 'omit' });
    const response = await binding.fetch(forwarded);
    if ((response.status >= 300 && response.status < 400 && response.status !== 304) ||
        (response.body && response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json')) {
      await response.body?.cancel();
      return error(502, 'service_unavailable');
    }
    const out = new Headers(responsePolicy);
    for (const name of responseHeaders) if (response.headers.has(name)) out.set(name, response.headers.get(name));
    if (caller === origin && response.headers.get('Access-Control-Allow-Origin') === origin)
      out.set('Access-Control-Allow-Origin', origin);
    return new Response(response.body, { status: response.status, headers: out });
  } catch { return error(502, 'service_unavailable'); }
}

// The pinned prior's document CSP authorizes only /preview/ and its fixed inline
// hashes. Extend just the six calculator shell URLs, never Worker/forecast/static/legal CSP.
const shell = /^\/preview\/(?:en\/|ja\/)?(?:index\.html)?$/;
const turnstile = 'https://challenges.cloudflare.com';
export function previewStatsGateway(prior) {
  return { async fetch(request, env) {
    const url = new URL(request.url);
    const route = routes.get(url.pathname);
    if (route) {
      if (url.href !== origin + url.pathname) return error(404, 'not_found');
      return proxyPreviewStats(request, env.STATS_STAGING, route, origin);
    }
    const response = await prior.fetch(request, { ASSETS: env.ASSETS, PREVIEW_PUBLICATION: env.PREVIEW_PUBLICATION });
    if (url.origin !== origin || !shell.test(url.pathname) || response.status !== 200 ||
        response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'text/html') return response;
    const headers = new Headers(response.headers);
    const policy = headers.get('Content-Security-Policy');
    if (!policy?.includes(`; script-src ${origin}/preview/ `) || policy.includes('; frame-src ')) {
      await response.body?.cancel();
      return error(503, 'unexpected_shell_policy');
    }
    headers.set('Content-Security-Policy', policy.replace('; script-src ', `; script-src ${turnstile} `) + `; frame-src ${turnstile}`);
    return new Response(response.body, { status: response.status, headers });
  } };
}
