import { pathToFileURL } from 'node:url';

const site = 'https://nikkecollection.com';
const probes = {
  site: `${site}/`,
  interactions: 'https://collection-kit-forecast-interactions.tbvj159.workers.dev/health',
  forecast: `${site}/api/forecast`,
  calendar: `${site}/api/calendar`,
  joint: `${site}/api/joint-supply/v2`,
  guard: 'https://collection-kit-usage-guard.tbvj159.workers.dev/health',
};

const text = value => typeof value === 'string' && value.trim() !== '';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function classify(name, body, headers, now) {
  if (!object(body)) return 'invalid_json';
  if (name === 'guard') {
    const age = body.telemetryAgeMinutes;
    if (!Number.isFinite(age) || age < 0) return 'telemetry_age_invalid';
    if (age >= 30) return 'telemetry_stale';
    if (body.ok === false && body.sampledMeasurementDeferred === true &&
        body.effectiveAction === 'normal' && body.state?.action === 'normal' &&
        body.latestRun?.status === 'failure' && body.latestRun.error_code === 'usage_guard_interval_sampled' &&
        body.telemetryOnlyDegraded === false && body.telemetryWarning === false && body.degradationReason === 'none') {
      return 'sampled_pending';
    }
    if (body.ok !== true) return 'guard_unhealthy';
    if (body.effectiveAction !== 'normal' && body.effectiveAction !== 'warning') return 'guard_action';
    return 'ok';
  }
  if (!Number.isInteger(body.remainingMs) || body.remainingMs <= 0 || body.remainingMs > 60_000) {
    return 'invalid_remaining_ms';
  }
  if (name === 'forecast' && !headers.get('cache-control')?.toLowerCase().split(',')
    .some(directive => directive.trim() === 'no-store')) return 'missing_no_store';
  const envelope = name === 'forecast' ? body.pointer : body;
  if (!text(envelope?.statement) || !text(envelope.signature)) return 'invalid_envelope';
  let statement;
  try { statement = JSON.parse(envelope.statement); } catch { return 'invalid_statement'; }
  if (!object(statement)) return 'invalid_statement';
  if (name === 'calendar') {
    if (!Array.isArray(statement.events)) return 'invalid_events';
    if (statement.status === 'unavailable') {
      return statement.events.length ? 'invalid_events' : { detail: 'calendar_unavailable', sequence: statement.sequence };
    }
    if (statement.status !== 'partial') return 'invalid_calendar_status';
    return statement.events.length ? 'partial' : 'invalid_events';
  }
  if (name === 'joint') {
    if (!Number.isSafeInteger(statement.expiresAt)) return 'invalid_expiry';
    if (statement.expiresAt <= now()) return 'joint_expired';
    if (statement.status !== 'partial') return 'invalid_joint_status';
    if (!Array.isArray(statement.events)) return 'invalid_events';
    if (!statement.events.length) return { detail: 'partial_empty', sequence: statement.sequence };
  }
  return 'ok';
}

async function probe(name, url, fetchImpl, now) {
  let status = null;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
      signal: AbortSignal.timeout(10_000),
    });
    status = response.status;
    if (status !== 200) {
      let detail = `http_${status}`;
      if (status === 503 && name === 'joint' && (await response.json().catch(() => null))?.error === 'conditional_unavailable') {
        detail = 'conditional_unavailable';
      }
      return { name, status, ok: false, detail };
    }
    let verdict = 'ok';
    if (name !== 'site' && name !== 'interactions') {
      verdict = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
        ? classify(name, await response.json().catch(() => null), response.headers, now)
        : 'invalid_content_type';
    }
    const fields = typeof verdict === 'string' ? { detail: verdict } : verdict;
    const ok = ['ok', 'partial', 'partial_empty'].includes(fields.detail) ||
      (name === 'guard' && fields.detail === 'sampled_pending');
    return { name, status, ok, ...fields };
  } catch {
    return { name, status, ok: false, detail: 'request_failed' };
  } finally {
    await response?.body?.cancel().catch(() => {});
  }
}

export async function runHealthcheck({ fetchImpl = fetch, now = Date.now } = {}) {
  const results = await Promise.all(Object.entries(probes).map(([name, url]) => probe(name, url, fetchImpl, now)));
  const joint = results.find(result => result.name === 'joint');
  return results.map(({ sequence, ...result }) => {
    if (result.detail === 'calendar_unavailable' && joint.detail === 'partial_empty' &&
      Number.isSafeInteger(sequence) && sequence === joint.sequence) {
      return { ...result, ok: true, detail: 'verified_empty' };
    }
    return result;
  });
}

async function notify(env, content, drill, fetchImpl) {
  let url, authorization;
  if (env.DISCORD_ALERT_WEBHOOK_URL) {
    url = env.DISCORD_ALERT_WEBHOOK_URL;
    if (!/^https:\/\/discord\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url)) return 'invalid_webhook';
  } else if (!drill && env.DISCORD_BOT_TOKEN && /^\d{17,20}$/.test(env.DISCORD_ALERT_CHANNEL_ID ?? '')) {
    url = `https://discord.com/api/v10/channels/${env.DISCORD_ALERT_CHANNEL_ID}/messages`;
    authorization = `Bot ${env.DISCORD_BOT_TOKEN}`;
  } else {
    return drill ? 'drill_requires_env_webhook' : 'not_configured';
  }
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', ...(authorization && { authorization }) },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    });
    await response.body?.cancel().catch(() => {});
    return response.ok ? 'sent' : `discord_http_${response.status}`;
  } catch {
    return 'discord_request_failed';
  }
}

export async function main(argv, { env = process.env, fetchImpl = fetch, now = Date.now, log = console.log } = {}) {
  if (argv.length > 1 || (argv.length && !['--dry-run', '--drill-alert'].includes(argv[0]))) {
    log('Usage: node external-healthcheck.mjs [--dry-run | --drill-alert]');
    return 2;
  }
  if (argv[0] === '--drill-alert') {
    const delivery = await notify(env, '[External healthcheck DRILL] Discord failure-delivery test; no outage asserted.', true, fetchImpl);
    log(`Drill: ${delivery}`);
    return delivery === 'sent' ? 0 : 1;
  }
  const results = await runHealthcheck({ fetchImpl, now });
  for (const { name, status, detail } of results) log(`${name}: ${status ?? 'ERR'} ${detail}`);
  const failures = results.filter(result => !result.ok);
  if (!failures.length) return 0;
  if (argv[0] !== '--dry-run') {
    const summary = failures.map(({ name, status, detail }) => `${name}: ${status ?? 'ERR'} ${detail}`).join('\n');
    log(`Discord: ${await notify(env, `[External healthcheck]\n${summary}`, false, fetchImpl)}`);
  }
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
