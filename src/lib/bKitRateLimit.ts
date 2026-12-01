// B detail and public settlement share the same per-IP, per-minute event limiter.
// Page RAM only: the ordinary outbox still owns each envelope and its original expiry.
let notBefore = 0;

export function noteBKitRateLimit(retryAfter: string | null) {
  const now = Date.now();
  const until = retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000
    : retryAfter ? Date.parse(retryAfter) : NaN;
  notBefore = Math.max(notBefore, now + 60_000, Number.isNaN(until) ? 0 : until);
}

export function bKitRateLimited(kind: string) {
  return kind === "kit_result" && Date.now() < notBefore;
}
