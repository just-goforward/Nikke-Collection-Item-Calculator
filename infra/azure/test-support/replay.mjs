// Evaluate the checked-in Logic Apps expressions offline. No network or credentials.
// Only the small WDL subset used by the receipt path is supported.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const fixture = name => JSON.parse(readFileSync(new URL(`../healthcheck-${name}.json`, import.meta.url)));
export const flow = fixture('lifecycle');
const reasonCodes = fixture('reasons');
const labels = fixture('labels');
const notice = fixture('notice');
const compiled = new Map();

function compile(expression) {
  if (compiled.has(expression)) return compiled.get(expression);
  const tokens = expression.slice(1).match(/'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_]*|\d+|\?\[|./g);
  let i = 0;
  const take = expected => assert.equal(tokens[i++], expected, expression);
  function read() {
    const symbol = tokens[i++];
    if (symbol.startsWith("'")) return () => symbol.slice(1, -1).replaceAll("''", "'");
    if (/^\d+$/.test(symbol)) return () => Number(symbol);
    if (symbol === 'null') return () => null;
    if (symbol === 'true' || symbol === 'false') return () => symbol === 'true';
    take('(');
    const args = [];
    while (tokens[i] !== ')') {
      if (args.length) take(',');
      args.push(read());
    }
    take(')');
    const path = [];
    while (tokens[i] === '.' || tokens[i] === '?[') {
      if (tokens[i++] === '.') {
        const property = tokens[i++];
        path.push(() => property);
      } else {
        path.push(read());
        take(']');
      }
    }
    return context => {
      const result = symbol === 'if'
        ? args[args[0](context) ? 1 : 2](context)
        : context[symbol](...args.map(arg => arg(context)));
      return path.reduce((obj, key) => obj?.[key(context)] ?? null, result);
    };
  }
  const f = read();
  assert.equal(i, tokens.length, expression);
  compiled.set(expression, f);
  return f;
}

const healthy = { site: 'ok', interactions: 'ok', calendar: 'partial', joint: 'ok', forecast: 'ok', stats: 'ok', guard: 'ok' };
const refs = name => ({ date: '2026-12-24T11:03:39.258Z', code: `usage_guard_interval_${name}` });
export const fault = (name = 'sampled') => ({ verdicts: { guard: 'guard_unhealthy' }, ...refs(name) });

export function createReplay(definition = flow) {
  let blob;
  let version = 0;
  let time = Date.parse('2026-12-24T11:06:56Z');
  return function run(input = {}) {
    time = input.at ? Date.parse(input.at) : time + (input.delay ?? 600) * 1000;
    const steps = {};
    const writes = [];
    const result = (k, outputs, status = 'Succeeded') => { steps[k] = { outputs, status }; };
    const ctx = {
      utcNow: () => new Date(time).toISOString(),
      ticks: v => (Date.parse(v) / 1000 + 62135596800) * 1e7,
      addSeconds: (s, n) => new Date(Date.parse(s) + n * 1000).toISOString(),
      formatDateTime: (s, f) => f === 'R' ? new Date(s).toUTCString() : new Date(s).toISOString(),
      decodeUriComponent: decodeURIComponent,
      parameters: p => ({ reasonCodes, guardLabels: input.guardLabels ?? labels, stateUri: 'https://storage.invalid/health/current.json' })[p],
      equals: isDeepStrictEqual,
      json: JSON.parse,
      body: k => steps[k]?.outputs?.body ?? null,
      outputs: k => steps[k]?.outputs ?? null,
      actions: k => steps[k] ?? { status: 'Skipped' },
      coalesce: (...values) => values.find(v => v != null),
      createArray: (...args) => args,
      contains: (a, b) => a.includes(b),
      length: a => a.length,
      greater: (a, b) => a > b,
      greaterOrEquals: (a, b) => a >= b,
      div: (a, b) => Math.trunc(a / b),
      concat: (...a) => a.join(''),
      string: v => Array.isArray(v) ? JSON.stringify(v) : String(v),
      empty: v => v == null || v.length === 0,
      not: a => !a,
      and: (...values) => values.every(Boolean),
      or: (...values) => values.some(Boolean),
    };
    function evalInput(x) {
      if (Array.isArray(x)) return x.map(evalInput);
      if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, evalInput(v)]));
      return typeof x === 'string' && x.startsWith('@') ? compile(x)(ctx) : x;
    }
    for (const [k, v] of Object.entries({ ...healthy, ...input.verdicts })) {
      const statusCode = input.http?.[k] ?? (['http_failure', 'conditional_unavailable'].includes(v) ? 503 : 200);
      result(`get_${k}`, { statusCode });
      result(`result_${k}`, v, v === null ? 'Failed' : 'Succeeded');
    }
    result('parse_guard', { body: {
      ok: input.ok ?? !input.code,
      degradationReason: input.degradation ?? 'none',
      telemetryAgeMinutes: input.age ?? 15,
      telemetryIncident: input.telemetryIncident,
      latestRun: { started_at: input.date, error_code: input.code },
      state: { observedAt: input.observed || '2026-12-24T10:48:39.408Z' },
      effectiveAction: input.action ?? 'normal',
    } }, input.guardMalformed ? 'Failed' : 'Succeeded');
    const guard = definition.guard_context;
    if (!input.guardMalformed) {
      try { result('guard_context', evalInput(guard.inputs)); }
      catch (err) {
        if (!(err instanceof RangeError)) throw err;
        result('guard_context', null, 'Failed');
      }
    }
    result('safe_guard', evalInput(definition.safe_guard.inputs));
    const etag = () => `"${version}"`;
    const readCode = input.read ?? (blob ? 200 : 404);
    const source = input.corrupt ? { v: 1, sent: 'not an array' } : blob;
    result('read_receipt', { statusCode: readCode, headers: { ETag: etag() }, body: source },
      readCode === 200 ? 'Succeeded' : 'Failed');
    result('check_receipt', { body: source }, readCode === 200 && !input.corrupt && blob ? 'Succeeded' : 'Skipped');
    result('previous', evalInput(definition.previous.inputs));
    for (const k of ['current_faults', 'new_faults']) {
      const query = definition[k].inputs;
      const filtered = evalInput(query.from).filter(item => {
        ctx.item = () => item;
        return evalInput(query.where);
      });
      result(k, { body: filtered });
    }
    for (const k of ['decision', 'claim']) result(k, evalInput(definition[k].inputs));
    function put(name, action, response = 201) {
      const { method, headers, body } = evalInput(action.inputs);
      assert.equal(method, 'PUT');
      if (blob) assert.equal(headers['If-Match'], etag());
      else assert.equal(headers['If-None-Match'], '*');
      if (response === 201) {
        blob = structuredClone(body);
        writes.push(name);
        version++;
      }
      result(name, { statusCode: response, headers: { ETag: etag() } }, response === 201 ? 'Succeeded' : 'Failed');
      return response === 201;
    }
    let reserved = true;
    if (evalInput(definition.reserve.expression)) {
      const branch = definition.reserve.actions.first_receipt;
      const first = evalInput(branch.expression);
      const name = first ? 'create_receipt' : 'update_receipt';
      reserved = put(name, (first ? branch : branch.else).actions[name], input.reserve);
    }
    result('reserve', null, reserved ? 'Succeeded' : 'Failed');
    result('reservation', evalInput(definition.reservation.inputs));
    const deliver = evalInput(definition.deliver_change.expression);
    let recorded = false;
    if (deliver) {
      const statusCode = input.delivery ?? 204;
      result('notify_discord', { statusCode }, statusCode < 300 ? 'Succeeded' : 'Failed');
      const ack = definition.deliver_change.actions.acknowledged;
      if (evalInput(ack.expression)) recorded = put('save_delivery', ack.actions.save_delivery, input.save);
    }
    result('deliver_change', null, !deliver || recorded ? 'Succeeded' : 'Failed');
    // The checked-in WDL fragments are joined with per-endpoint lines at deployment.
    const content = definition.deliver_change.actions.notify_discord?.inputs.body.content ??
      [notice.headline + ' · ' + notice.impact, notice.reads, notice.guard + notice.reason, notice.scope].join('\n');
    const message = deliver && content
      ? content.replace(/@\{([^{}]+)\}/g, (_, expr) => String(evalInput(`@${expr}`)))
      : null;
    return {
      message,
      decision: ctx.outputs('decision'),
      notice: deliver ? ctx.outputs('decision') : null,
      faults: ctx.body('current_faults'),
      failed: evalInput(definition.check_results.expression),
      guard: ctx.outputs('safe_guard'),
      writes,
      blob: structuredClone(blob),
      recorded,
    };
  };
}
