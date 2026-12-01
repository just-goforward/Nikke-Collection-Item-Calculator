import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';

// Local product-flow regression, independent of the sealed release-policy suites.
// No browser request is forwarded, including requests addressed to production.
const origin = 'https://nikkecollection.com';
const detailPath = '/api/events?profile=b-outcome-v1';
const previewStatsPath = '/preview/api/stats';
const previewEventsPath = '/preview/api/events';
const root = fileURLToPath(new URL('..', import.meta.url));
const productionAlias = fileURLToPath(new URL('../src/lib/productionRootOrigin.ts', import.meta.url));
const solverFixture = fileURLToPath(new URL('./b-confirmed-stats-solver.fixture.ts', import.meta.url));
const catalog = await readFile(new URL('../public/decision-production-catalog.json', import.meta.url));
const profiles = {
  public: { path: '/en/', root: true, enabled: true },
  sealedRoot: { path: '/en/', root: true, enabled: false },
  preview: { path: '/preview/en/', root: false, enabled: false },
  previewStats: { path: '/preview/en/', root: false, enabled: false, previewStats: true },
};
const bundles = new Map();
let browser;

before(async () => {
  await Promise.all(Object.values(profiles).map(async profile => {
    const { outputFiles } = await build({
      absWorkingDir: root, entryPoints: ['src/main.tsx'], bundle: true, write: false,
      format: 'esm', jsx: 'automatic', loader: { '.css': 'empty' },
      define: {
        'process.env.NODE_ENV': '"production"',
        'import.meta.env': JSON.stringify({ BASE_URL: profile.root ? '/' : '/preview/', PROD: true,
          VITE_SERVICE_CERTIFIED_SOLVER: 'true', VITE_FORECAST_RUNTIME: profile.root ? 'bundled' : 'staging' }),
        __APP_REVISION__: '"b-stats-regression"', __ISOLATED_ROOT_CANDIDATE__: 'false',
        __PRODUCTION_ROOT_SITE__: String(profile.root), __PRODUCTION_B_STATS_ENABLED__: String(profile.enabled),
        __PREVIEW_B_STATS_ENABLED__: String(profile.previewStats === true),
        __STATS_DELIVERY_HEALTH_EMIT_ENABLED__: 'false',
      },
      plugins: [{ name: 'b-stats-fixture', setup(plugin) {
        if (profile.root) plugin.onResolve({ filter: /^(?:\.\/|\.\.\/lib\/|\.\/lib\/)rootCandidate(?:\.ts)?$/ },
          () => ({ path: productionAlias }));
        plugin.onResolve({ filter: /^\.\/serviceCertifiedAdapter$/ }, () => ({ path: solverFixture }));
      } }],
    });
    bundles.set(profile, outputFiles[0].text);
  }));
  browser = await chromium.launch({ chromiumSandbox: true,
    ...(process.env.B_STATS_BROWSER_CHANNEL === 'chrome' ? { channel: 'chrome' } : {}),
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

const turnstile = `(() => {
  const widgets = new Map();
  window.testStatsSiteKeys = [];
  let sequence = 0;
  window.turnstile = {
    render(_node, options) {
      window.testStatsSiteKeys.push(options.sitekey);
      widgets.set(options.action, options.callback);
      return options.action;
    },
    execute(action) { queueMicrotask(() => widgets.get(action)('local-b-stats-test-token-' + ++sequence + ':' + action)); },
    reset() {}, remove(action) { widgets.delete(action); },
  };
})();`;

function statsResponse(updated) {
  const events = updated ? 3 : 2, attempts = updated ? 9 : 5;
  return {
    windowDays: 7, today: '2030-01-01', byKit: [], segmentStats: [],
    summary: { events, attempts, greatSuccesses: 1, greatSuccessRate: 1 / attempts,
      todayEvents: Number(updated), todayAttempts: updated ? 4 : 0, todayGreatSuccesses: 0,
      mostUsedKit: 'blue', mostUsedKitPieces: attempts * 10 },
  };
}

function previewStatsResponse(settled) {
  const { summary, ...response } = statsResponse(false);
  const events = 7 + settled, attempts = [13, 17, 19][settled], greatSuccesses = settled === 2 ? 3 : 2;
  return { ...response, summary: { ...summary, events, attempts, greatSuccesses,
    greatSuccessRate: greatSuccesses / attempts, todayEvents: settled, todayAttempts: attempts - 13,
    todayGreatSuccesses: greatSuccesses - 2, mostUsedKitPieces: attempts * 10 } };
}

async function withProfile(profile, scenario, { retry = false, fixedTime, respondToSettlement,
  respondToDetail = () => ({ json: { ok: true, duplicate: false } }) } = {}) {
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block',
    reducedMotion: 'reduce', viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  if (fixedTime !== undefined) await page.clock.setFixedTime(new Date(fixedTime));
  if (profile.previewStats) await context.addCookies([{ name: 'private-preview-session', value: 'fixture', url: origin }]);
  const posts = [], settlements = [], calculations = [], details = [], reads = [], violations = [], errors = [];
  const forecasts = [];
  let previewSettled = 0;
  let updated = false, tokenScriptLoads = 0;
  page.on('pageerror', error => errors.push(error.message));
  await context.routeWebSocket('**/*', socket => { violations.push('WebSocket'); socket.close(); });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    if (method === 'GET' && url.href === 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit') {
      tokenScriptLoads++;
      return route.fulfill({ contentType: 'text/javascript', body: turnstile });
    }
    if (!profile.previewStats && url.href === origin + detailPath && method === 'POST') {
      const body = request.postDataJSON();
      posts.push(body);
      details.push(body);
      const response = respondToDetail(body, details.length);
      return response ? route.fulfill(response) : route.abort('connectionreset');
    }
    if (url.origin === origin && !url.search && !url.hash) {
      if (profile.previewStats && method === 'POST' && url.pathname === previewEventsPath) {
        const body = request.postDataJSON();
        const headers = await request.allHeaders();
        if (body?.event?.kind !== 'kit_result' || headers.origin !== origin ||
            !headers['content-type']?.startsWith('application/json') || headers.cookie || headers.authorization) {
          violations.push('preview POST must be a same-origin credential-free kit_result');
          return route.abort();
        }
        posts.push(body);
        settlements.push(body);
        const response = await respondToSettlement(body, settlements.length);
        if ((response.status ?? 200) === 200 && response.json?.ok === true) previewSettled++;
        return route.fulfill(response);
      }
      if (!profile.previewStats && method === 'POST' && url.pathname === '/api/events') {
        const body = request.postDataJSON();
        posts.push(body);
        if (body?.event?.kind === 'b_calculation') {
          calculations.push(body);
          return route.fulfill({ json: { ok: true } });
        }
        if (body?.event?.kind === 'kit_result') {
          settlements.push(body);
          if (respondToSettlement) {
            const response = respondToSettlement(body, settlements.length);
            if ((response.status ?? 200) === 200 && response.json?.ok === true) updated = true;
            return route.fulfill(response);
          }
          if (retry && settlements.length === 1) return route.fulfill({ status: 503,
            json: { error: 'storage_unavailable', retryable: true } });
          if (retry && settlements.length === 2) return route.fulfill({ json: { ok: false } });
          updated = true;
          return route.fulfill({ json: retry ? { ok: true, duplicate: true } : { ok: true } });
        }
      }
      if (method === 'GET') {
        if (url.pathname === profile.path) return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
          <html lang="en"><head><meta charset="utf-8"><script>
          window.COLLECTION_STATS_CONFIG={endpoint:${JSON.stringify(origin)},turnstileSiteKey:'local-stats-key'};
          </script><script type="module" src="/calculator.js"></script></head><body><div id="app"></div></body></html>` });
        if (url.pathname === '/calculator.js') return route.fulfill({ contentType: 'text/javascript', body: bundles.get(profile) });
        if (url.pathname === '/decision-production-catalog.json') return route.fulfill({ contentType: 'application/json', body: catalog });
        if (url.pathname === (profile.previewStats ? previewStatsPath : '/api/stats')) {
          const headers = await request.allHeaders();
          if (profile.previewStats && (headers.accept !== 'application/json' || headers.cookie || headers.authorization)) {
            violations.push('preview GET must be credential-free and request JSON');
            return route.abort();
          }
          reads.push(url.pathname);
          return route.fulfill({ json: profile.previewStats ? previewStatsResponse(previewSettled) : statsResponse(updated) });
        }
        if ((profile === profiles.preview || profile.previewStats) && ['/preview/api/collected-calendar',
          '/preview/api/collected-forecast/timed-v1/version'].includes(url.pathname)) {
          forecasts.push(url.pathname);
          return route.fulfill({ status: 503, json: { error: 'preview_feed_unavailable' } });
        }
        if (/^\/(?:preview\/)?fonts\/[\w./-]+\.css$/.test(url.pathname))
          return route.fulfill({ contentType: 'text/css', body: '' });
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 404 });
      }
    }
    violations.push(`${method} ${url.origin}${url.pathname}`);
    return route.abort();
  });
  try {
    await page.goto(origin + profile.path);
    await expect(page.locator('#calculateButton')).toBeVisible();
    await scenario({ page, posts, settlements, calculations, details, reads, forecasts, tokenScriptLoads: () => tokenScriptLoads });
  } finally {
    await context.close();
    assert.deepEqual(violations, [], 'no unrecognized network activity');
    assert.deepEqual(errors, [], 'no uncaught browser errors');
  }
}

const batchStock = { blue: 50, purple: 20, yellow: 10 };
const waitStock = { blue: 0, purple: 0, yellow: 30 };
const batchStart = { grade: 'R', level: 0, exp: 0 };
const waitStart = { grade: 'R', level: 14, exp: 800 };
const result = page => page.locator('#resultBox');
const panel = page => result(page).locator('.outcome-panel');
const modal = page => page.getByRole('dialog');
const detailConsent = page => page.getByTestId('b-relational-consent');
const confirmation = (page, success) => panel(page).getByRole('button', {
  name: success ? 'Confirm Success' : 'Confirm Failure', exact: true,
});
const stageOutcome = (page, success) => result(page).locator(success ? '.success-button' : '.fail-button').click();

async function calculate(page, { grade, level, exp }, stock) {
  const gradeButton = page.locator(`[data-grade="${grade}"]`);
  if (await gradeButton.getAttribute('aria-pressed') !== 'true') await gradeButton.click();
  const levelButton = page.locator(`[data-level="${level}"]`);
  if (await levelButton.getAttribute('aria-pressed') !== 'true') await levelButton.click();
  for (const [id, value] of Object.entries({ currentExp: exp, blueStock: stock.blue, purpleStock: stock.purple, yellowStock: stock.yellow })) {
    const input = page.locator('#' + id);
    await input.fill(String(value));
    await input.blur();
  }
  await page.locator('#calculateButton').click();
  await expect(page.getByTestId('preview-verification')).toContainText('D0–D14');
  await expect(result(page).locator('.success-button')).toBeEnabled();
}

// Allow callbacks, fetch initiation and Playwright route notifications to drain
// before checking that an already-rendered/cancelled/duplicate action is silent.
async function expectPostCount(page, posts, count) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(posts.length, count);
}

function expectedEvent(start, kit, count, attempt, stockBefore, stockAfter, resultState) {
  return {
    kind: 'kit_result', start, kit, recommendedUses: count,
    outcome: attempt === null ? 'no_great_success' : 'great_success',
    successAttempt: attempt, stockBefore, stockAfter, resultState,
  };
}

function assertEnvelope(envelope, event) {
  assert.match(envelope.eventId, /^[a-zA-Z0-9-]{16,80}$/);
  assert.match(envelope.turnstileToken, /^local-b-stats-test-token-\d+:[\w-]+$/);
  assert.ok(envelope.turnstileToken.endsWith(':' + event.kind), 'fresh token for the public event action');
  assert.deepEqual(envelope, { version: 1, eventId: envelope.eventId,
    ...(event.kind === 'kit_result' ? { sourceHost: 'direct' } : {}), turnstileToken: envelope.turnstileToken, event });
}

async function expectCalculations(page, calculations, ...expected) {
  await expect.poll(() => calculations.length).toBe(expected.length);
  for (const [index, [level, kit, recommendedUses]] of expected.entries()) {
    assertEnvelope(calculations[index], {
      kind: 'b_calculation', locale: 'en', grade: 'R', level, kit, recommendedUses,
      engineProfile: 'service-fused-h14-v1', forecastStatus: 'uncertain', solveMsBucket: '0_50',
    });
  }
  assert.equal(new Set(calculations.map(({ eventId }) => eventId)).size, expected.length);
  await expectPostCount(page, calculations, expected.length);
}

test('B declines details by default; WAIT and confirmed O still record anonymous statistics', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, settlements, calculations, details }) => {
    await expect(detailConsent(page)).toBeVisible();
    await expect(detailConsent(page)).not.toBeChecked();
    await calculate(page, waitStart, waitStock);
    await expect(page.getByTestId('waiting-metric').locator('time')).toHaveAttribute('datetime', '2030-01-02T03:00:00.000Z');
    await expectCalculations(page, calculations, [14, 'yellow', 1]);
    await expectPostCount(page, settlements, 0);
    await stageOutcome(page, true);
    await expect(confirmation(page, true)).toBeVisible();
    await expectPostCount(page, settlements, 0);
    await confirmation(page, true).click();
    await expect(page.locator('#yellowStock')).toHaveValue('20');
    await expect(result(page).locator('.convert-button')).toBeVisible();
    await expectCalculations(page, calculations, [14, 'yellow', 1], [15, null, 0]);
    await expect.poll(() => settlements.length).toBe(1);
    assertEnvelope(settlements[0], expectedEvent(waitStart, 'yellow', 1, 1, waitStock, { ...waitStock, yellow: 20 },
      { grade: 'R', level: 15, exp: 0 }));
    await expectPostCount(page, settlements, 1);
    await expectPostCount(page, details, 0);
  });
});

test('B does not record either cancel; confirmed O attempt two settles once at the original batch size', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, settlements, calculations }) => {
    await calculate(page, batchStart, batchStock);
    await expect(result(page).locator('.action-chip-count')).toHaveText('4 uses');
    await expectCalculations(page, calculations, [0, 'blue', 4]);
    await stageOutcome(page, false);
    await panel(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirmation(page, false)).toHaveCount(0);
    await expectPostCount(page, settlements, 0);

    await stageOutcome(page, true);
    await confirmation(page, true).click();
    await expect(modal(page)).toBeVisible();
    await expectPostCount(page, settlements, 0);
    await modal(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(modal(page)).toHaveCount(0);
    await expect(page.locator('#blueStock')).toHaveValue('50');
    await expectPostCount(page, settlements, 0);
    await expectPostCount(page, calculations, 1);

    await stageOutcome(page, true);
    await confirmation(page, true).click();
    const choices = modal(page).locator('.attempt-choice-button');
    await expect(choices).toHaveCount(4);
    await choices.nth(1).evaluate(button => { button.click(); button.click(); });
    await expect(modal(page)).toHaveCount(0);
    await expect(page.locator('#blueStock')).toHaveValue('30');
    await expect(page.getByTestId('preview-verification')).toContainText('D0–D14');
    await expectCalculations(page, calculations, [0, 'blue', 4], [5, 'blue', 1]);
    await expect.poll(() => settlements.length).toBe(1);
    assertEnvelope(settlements[0], expectedEvent(batchStart, 'blue', 4, 2, batchStock, { ...batchStock, blue: 30 },
      { grade: 'R', level: 5, exp: 0 }));
    await expectPostCount(page, settlements, 1);
  });
});

test('B confirmed X retries one legacy identity; the stats panel refreshes after acknowledgement', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, settlements, calculations, details, reads }) => {
    const stats = page.locator('#globalStatsPanel');
    const showStats = () => page.locator('#desktop-tab-stats').click();
    await showStats();
    await expect(stats).toContainText('5 attempts / 2 result records · 1 Super Successes');
    await page.locator('#desktop-tab-calc').click();
    await calculate(page, batchStart, batchStock);
    await expectCalculations(page, calculations, [0, 'blue', 4]);
    await expectPostCount(page, settlements, 0);
    await stageOutcome(page, false);
    const failed = page.waitForEvent('console', { predicate: message => message.type() === 'warning' &&
      message.text().startsWith('Statistics event was not submitted.') });
    await confirmation(page, false).evaluate(button => { button.click(); button.click(); });
    await failed;
    await expect(page.locator('#blueStock')).toHaveValue('10');
    await expect(page.locator('#currentExp')).toHaveValue('800');
    await expect(page.getByTestId('preview-verification')).toContainText('D0–D14');
    await expectCalculations(page, calculations, [0, 'blue', 4], [0, 'blue', 1]);
    await expectPostCount(page, settlements, 2); // one immediate retry, not another confirmation
    await showStats();
    await expect(stats).toContainText('5 attempts / 2 result records · 1 Super Successes');
    assert.equal(reads.length, 1, 'calculation ACKs and failed result attempts do not refresh statistics');

    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => settlements.length).toBe(3);
    await expect(stats).toContainText('9 attempts / 3 result records · 1 Super Successes');
    assert.equal(reads.length, 2);
    for (const post of settlements) assertEnvelope(post, expectedEvent(batchStart, 'blue', 4, null, batchStock,
      { ...batchStock, blue: 10 }, { grade: 'R', level: 0, exp: 800 }));
    assert.equal(new Set(settlements.map(post => post.eventId)).size, 1);
    assert.equal(new Set(settlements.map(post => post.turnstileToken)).size, 3);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expectPostCount(page, settlements, 3); // acknowledged duplicate removed from the in-memory outbox
    await expectPostCount(page, details, 0);
  }, { retry: true });
});

const waitForDetailResponse = (page, status) => page.waitForResponse(response =>
  response.url() === origin + detailPath && response.status() === status);

function detailPayload(request) {
  const { turnstileToken, sourceHost, ...payload } = request;
  if (sourceHost !== undefined) {
    assert.equal(sourceHost, 'direct');
    assert.notEqual(payload.data.legacySettlement, null);
  }
  assert.deepEqual(Object.keys(payload).sort(), ['data', 'kind', 'operation', 'reportId', 'version']);
  assert.match(turnstileToken, /^local-b-stats-test-token-\d+:decision_outcome_v4$/);
  assert.match(payload.reportId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(payload.version, 4);
  assert.equal(payload.kind, 'confirmed_outcome');
  return sourceHost === undefined ? payload : { ...payload, sourceHost };
}

function expectBatchCommit(request, outcome, legacySettlement, attemptCount = null) {
  const payload = detailPayload(request);
  assert.equal(payload.operation, 'commit');
  const { supplyReference, ...data } = payload.data;
  assert.deepEqual(data, {
    producerVersion: 'service-fused-h14-v1', producerCodeHash: 'a'.repeat(64),
    holdings: batchStock, recommendedCurrent: 'use_blue', chosenMethod: 'use_blue',
    recommendedUses: 4, waitRecommended: false, outcome, attemptCount, legacySettlement,
  });
  assert.deepEqual(supplyReference, {
    projectionPolicyVersion: 'b-conditional-joint-v1',
    publicationContentHash: '641b555bc1f6594fb6b096418b9a2ff8beecaba933ea6d9fd09e2cd7fe478913',
    conditionalStatementHash: 'b8c2af20ec460e773f339f16ddb15bc9d83fc0eabde303b130b1d582dbc809d9',
    gameDay: '2026-10-22',
    slotStart: '2026-10-21T20:00:00.000Z',
    slotEnd: '2026-10-21T20:10:00.000Z',
  });
  return payload;
}

const batchFailure = expectedEvent(batchStart, 'blue', 4, null, batchStock,
  { ...batchStock, blue: 10 }, { grade: 'R', level: 0, exp: 800 });
const batchSuccess = expectedEvent(batchStart, 'blue', 4, 2, batchStock,
  { ...batchStock, blue: 30 }, { grade: 'R', level: 5, exp: 0 });

test('B approved X retries the same detailed report without separately posting a public result', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, details, settlements, calculations }) => {
    await detailConsent(page).check();
    await calculate(page, batchStart, batchStock);
    await expectCalculations(page, calculations, [0, 'blue', 4]);
    await expectPostCount(page, details, 0);
    await stageOutcome(page, false);
    await expectPostCount(page, details, 0);
    await Promise.all([
      waitForDetailResponse(page, 200),
      confirmation(page, false).evaluate(button => { button.click(); button.click(); }),
    ]);
    await expect(page.locator('#blueStock')).toHaveValue('10');
    await expectCalculations(page, calculations, [0, 'blue', 4], [0, 'blue', 1]);
    await expect.poll(() => details.length).toBe(2);
    const first = expectBatchCommit(details[0], 'no_great', batchFailure);
    assert.deepEqual(detailPayload(details[1]), first);
    assert.notEqual(details[0].turnstileToken, details[1].turnstileToken);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expectPostCount(page, details, 2);
    await expectPostCount(page, settlements, 0);
  }, { respondToDetail: (_body, count) => count === 1
    ? { status: 503, json: { error: 'outcome_unavailable', retryable: true } }
    : { json: { ok: true, duplicate: true } } });
});

test('B approved O cancels silently and a known attempt commits once with its public settlement', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, details, settlements, calculations }) => {
    await detailConsent(page).check();
    await calculate(page, batchStart, batchStock);
    await expectCalculations(page, calculations, [0, 'blue', 4]);
    await stageOutcome(page, true);
    await expectPostCount(page, details, 0);
    await confirmation(page, true).click();
    await expect(modal(page)).toBeVisible();
    await modal(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(modal(page)).toHaveCount(0);
    await expect(page.locator('#blueStock')).toHaveValue('50');
    await expectPostCount(page, details, 0);
    await expectPostCount(page, settlements, 0);
    await stageOutcome(page, true);
    await confirmation(page, true).click();
    await expectPostCount(page, details, 0);
    const choices = modal(page).locator('.attempt-choice-button');
    await expect(choices).toHaveCount(4);
    await choices.nth(1).evaluate(button => { button.click(); button.click(); });
    await expect(page.locator('#blueStock')).toHaveValue('30');
    await expectCalculations(page, calculations, [0, 'blue', 4], [5, 'blue', 1]);
    await expect.poll(() => details.length).toBe(1);
    expectBatchCommit(details[0], 'great', batchSuccess, 2);
    await expectPostCount(page, details, 1);
    await expectPostCount(page, settlements, 0);
  });
});

for (const explicitlyConfirm of [false, true]) {
  test(`B approved O stock correction ${explicitlyConfirm ? 'records an explicitly confirmed attempt' : 'preserves an unknown attempt'}`,
    { timeout: 20_000 }, async () => {
      await withProfile(profiles.public, async ({ page, details, settlements, calculations }) => {
        await detailConsent(page).check();
        await calculate(page, batchStart, batchStock);
        await expectCalculations(page, calculations, [0, 'blue', 4]);
        await stageOutcome(page, true);
        await confirmation(page, true).click();
        await expectPostCount(page, details, 0);
        const unknown = modal(page).getByTestId('b-attempt-unknown');
        await expect(unknown).toBeVisible();
        await unknown.evaluate(button => { button.click(); button.click(); });
        await expect(modal(page)).toHaveCount(0);
        const stock = page.locator('#blueStock');
        const confirmAttempt = page.getByTestId('b-confirm-corrected-attempt');
        await expect(stock).toHaveValue('50');
        await expect(confirmAttempt).toBeHidden();
        await expect.poll(() => details.length).toBe(1);
        const { reportId } = expectBatchCommit(details[0], 'great', null);
        await expectPostCount(page, calculations, 1);
        await expectPostCount(page, settlements, 0);

        await stock.fill('30');
        await stock.blur();
        await expect(confirmAttempt).toBeVisible();
        await expect(confirmAttempt).not.toBeChecked();
        if (explicitlyConfirm) await confirmAttempt.check();
        await expectPostCount(page, details, 1);
        await page.locator('#calculateButton').click();
        await expectCalculations(page, calculations, [0, 'blue', 4], [5, 'blue', 1]);
        await expect.poll(() => details.length).toBe(2);
        const patch = detailPayload(details[1]);
        assert.equal(patch.operation, 'attempt_patch');
        assert.equal(patch.reportId, reportId);
        assert.deepEqual(patch.data, { attemptCount: explicitlyConfirm ? 2 : null, legacySettlement: batchSuccess });
        assert.notEqual(details[0].turnstileToken, details[1].turnstileToken);
        await expectPostCount(page, details, 2);
        await expectPostCount(page, settlements, 0);
      });
    });
}

const denied = (status, error, retryable = false) => ({ status, json: { error, retryable } });
const authRetry = denied(403, 'turnstile_failed', true);
const ambiguous = denied(503, 'outcome_unavailable', true);
const detailAck = { status: 200, json: { ok: true, duplicate: true } };
const unavailable = denied(404, 'feature_unavailable');
const quota = denied(503, 'telemetry_budget_disabled');
const actionMismatch = denied(403, 'turnstile_action_mismatch');
const rateLimit = denied(429, 'rate_limited');

async function confirmDetailedFailure(page) {
  await detailConsent(page).check();
  await calculate(page, batchStart, batchStock);
  await stageOutcome(page, false);
  await confirmation(page, false).evaluate(button => { button.click(); button.click(); });
  await expect(page.locator('#blueStock')).toHaveValue('10');
}

for (const [label, responses, publicCount] of [
  ['feature unavailable', [unavailable], 1],
  ['nonretryable Turnstile refusal', [denied(403, 'turnstile_failed')], 1],
  ['action mismatch', [actionMismatch], 1],
  ['hostname mismatch', [denied(403, 'turnstile_hostname_mismatch')], 1],
  ['usage guard', [quota], 1],
  ['retryable auth recovers on detail', [authRetry, detailAck], 0],
  ['only auth refusals before exhaustion', [authRetry, authRetry, authRetry], 1],
  ['ambiguous then unavailable', [ambiguous, unavailable], 0],
  ['lost ACK between definite refusals', [authRetry, null, actionMismatch], 0],
  ['lost ACK then authenticated duplicate', [null, detailAck], 0],
  ['wrong status is not evidence', [denied(503, 'turnstile_failed')], 0],
  ['wrong retry flag is not evidence', [denied(403, 'turnstile_action_mismatch', true), actionMismatch], 0],
]) {
  test(`B detail ownership: ${label}`, { timeout: 20_000 }, async () => {
    await withProfile(profiles.public, async ({ page, details, settlements, calculations }) => {
      await confirmDetailedFailure(page);
      await expectCalculations(page, calculations, [0, 'blue', 4], [0, 'blue', 1]);
      await expect.poll(() => details.length).toBe(responses.length);
      const commit = expectBatchCommit(details[0], 'no_great', batchFailure);
      for (const post of details.slice(1)) assert.deepEqual(detailPayload(post), commit);
      assert.equal(new Set(details.map(post => post.turnstileToken)).size, responses.length);
      if (publicCount) {
        await expect.poll(() => settlements.length).toBe(1);
        assertEnvelope(settlements[0], batchFailure);
        assert.equal(settlements[0].eventId, commit.reportId);
      }
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expectPostCount(page, details, responses.length);
      await expectPostCount(page, settlements, publicCount);
    }, { respondToDetail: (_body, n) => n <= responses.length ? responses[n - 1] : detailAck });
  });
}

for (const [label, commitResponse, patchResponses, publicCount] of [
  ['rejected raw-only commit', quota, [], 1],
  ['confirmed raw-only commit and refused patch', detailAck, [authRetry, actionMismatch], 1],
  ['uncertain settlement patch followed by auth refusal', detailAck, [ambiguous, actionMismatch], 0],
]) {
  test(`B stock correction: ${label}`, { timeout: 20_000 }, async () => {
    await withProfile(profiles.public, async ({ page, details, settlements, calculations }) => {
      await detailConsent(page).check();
      await calculate(page, batchStart, batchStock);
      await stageOutcome(page, true);
      await confirmation(page, true).click();
      await Promise.all([waitForDetailResponse(page, commitResponse.status), modal(page).getByTestId('b-attempt-unknown').click()]);
      const { reportId } = expectBatchCommit(details[0], 'great', null);
      await expectPostCount(page, settlements, 0);
      const stock = page.locator('#blueStock');
      await stock.fill('30');
      await stock.blur();
      await page.locator('#calculateButton').click();
      await expectCalculations(page, calculations, [0, 'blue', 4], [5, 'blue', 1]);
      await expect.poll(() => details.length).toBe(1 + patchResponses.length);
      for (const request of details.slice(1)) {
        const patch = detailPayload(request);
        assert.equal(patch.reportId, reportId);
        assert.equal(patch.operation, 'attempt_patch');
        assert.deepEqual(patch.data, { attemptCount: null, legacySettlement: batchSuccess });
      }
      assert.equal(new Set(details.map(request => request.turnstileToken)).size, details.length);
      if (publicCount) {
        await expect.poll(() => settlements.length).toBe(1);
        assertEnvelope(settlements[0], batchSuccess);
        assert.equal(settlements[0].eventId, reportId);
      }
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expectPostCount(page, settlements, publicCount);
    }, { respondToDetail: (_body, n) => n === 1 ? commitResponse : patchResponses[n - 2] ?? detailAck });
  });
}

const baselineStats = '5 attempts / 2 result records · 1 Super Successes';
async function primeStats(page) {
  await page.locator('#desktop-tab-stats').click();
  await expect(page.locator('#globalStatsPanel')).toContainText(baselineStats);
  await page.locator('#desktop-tab-calc').click();
}
const wakeOutbox = page => page.evaluate(() => {
  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
});

for (const refusal of [quota, actionMismatch]) {
  test(`B public ${refusal.json.error} denial is final and does not acknowledge a result`, { timeout: 20_000 }, async () => {
    await withProfile(profiles.public, async ({ page, details, settlements, reads }) => {
      await primeStats(page);
      const rejected = page.waitForEvent('console', { predicate: message =>
        message.type() === 'warning' && message.text().startsWith('Statistics event was not submitted.') });
      await confirmDetailedFailure(page);
      await rejected;
      assertEnvelope(settlements[0], batchFailure);
      assert.equal(settlements[0].eventId, details[0].reportId);
      await wakeOutbox(page);
      await page.locator('#desktop-tab-stats').click();
      await expect(page.locator('#globalStatsPanel')).toContainText(baselineStats);
      await expectPostCount(page, reads, 1);
      await expectPostCount(page, settlements, 1);
    }, { respondToDetail: () => refusal, respondToSettlement: () => refusal });
  });
}

test('B public fallback renews a retryable Turnstile token without changing the report ID', { timeout: 20_000 }, async () => {
  await withProfile(profiles.public, async ({ page, details, settlements, reads }) => {
    await primeStats(page);
    await confirmDetailedFailure(page);
    await expect.poll(() => settlements.length).toBe(2);
    await page.locator('#desktop-tab-stats').click();
    await expect(page.locator('#globalStatsPanel')).toContainText('9 attempts / 3 result records · 1 Super Successes');
    await wakeOutbox(page);
    await expectPostCount(page, reads, 2);
    await expectPostCount(page, settlements, 2);
    for (const post of settlements) {
      assertEnvelope(post, batchFailure);
      assert.equal(post.eventId, details[0].reportId);
    }
    assert.notEqual(settlements[0].turnstileToken, settlements[1].turnstileToken);
  }, { respondToDetail: () => actionMismatch, respondToSettlement: (_body, n) => n === 1 ? authRetry : { json: { ok: true } } });
});

for (const expire of [false, true]) {
  test(`B rate-limited public settlement ${expire ? 'expires in RAM without a POST' : 'waits for both limiter windows and acknowledges once'}`,
    { timeout: 20_000 }, async () => {
      const start = Date.UTC(2030, 0, 1);
      await withProfile(profiles.public, async ({ page, details, settlements, calculations, reads }) => {
        const wakeAt = async ms => {
          await page.clock.setFixedTime(new Date(start + ms));
          await wakeOutbox(page);
        };
        await primeStats(page);
        await Promise.all([waitForDetailResponse(page, 429).then(response => response.finished()), confirmDetailedFailure(page)]);
        await expectCalculations(page, calculations, [0, 'blue', 4], [0, 'blue', 1]);
        const { reportId } = expectBatchCommit(details[0], 'no_great', batchFailure);
        await page.locator('#desktop-tab-stats').click();
        await wakeAt(59_999);
        await expectPostCount(page, settlements, 0);
        await expectPostCount(page, reads, 1);
        if (expire) {
          await wakeAt(14 * 60_000); // detail Retry-After extends beyond the original TTL
          await expectPostCount(page, settlements, 0);
          await wakeAt(15 * 60_000);
          await wakeAt(21 * 60_000);
          await expectPostCount(page, settlements, 0);
          await expectPostCount(page, reads, 1);
          return;
        }
        const limited = page.waitForEvent('console', { predicate: message =>
          message.type() === 'warning' && message.text().startsWith('Statistics event was not submitted.') });
        await wakeAt(60_000);
        await limited;
        await wakeAt(149_999); // public Retry-After: 90, not the default minute
        await expectPostCount(page, settlements, 1);
        await expectPostCount(page, reads, 1);
        await expect(page.locator('#globalStatsPanel')).toContainText(baselineStats);
        await wakeAt(150_000);
        await expect(page.locator('#globalStatsPanel')).toContainText('9 attempts / 3 result records · 1 Super Successes');
        assert.equal(reads.length, 2);
        await wakeOutbox(page);
        await expectPostCount(page, settlements, 2);
        for (const post of settlements) {
          assert.equal(post.eventId, reportId);
          assertEnvelope(post, batchFailure);
        }
        assert.notEqual(settlements[0].turnstileToken, settlements[1].turnstileToken);
      }, { fixedTime: start, respondToDetail: () => expire ? { ...rateLimit, headers: { 'Retry-After': '1200' } } : rateLimit,
        respondToSettlement: (_body, n) => n === 1 ? { ...rateLimit, headers: { 'Retry-After': '90' } } : { json: { ok: true } } });
    });
}

for (const [label, profile] of [['preview', profiles.preview], ['older root profile', profiles.sealedRoot]]) {
  test(`${label} never submits O or X, even with statistics settings present`, { timeout: 20_000 }, async () => {
    await withProfile(profile, async ({ page, posts, tokenScriptLoads }) => {
      await expect(detailConsent(page)).toHaveCount(0);
      await calculate(page, batchStart, batchStock);
      await stageOutcome(page, false);
      await confirmation(page, false).click();
      await expect(page.locator('#blueStock')).toHaveValue('10');
      await expect(page.getByTestId('preview-verification')).toContainText('D0–D14');
      await expectPostCount(page, posts, 0);
      await page.reload();
      await calculate(page, waitStart, waitStock);
      await stageOutcome(page, true);
      await confirmation(page, true).click();
      await expect(page.locator('#yellowStock')).toHaveValue('20');
      await expect(result(page).locator('.convert-button')).toBeVisible();
      await expectPostCount(page, posts, 0);
      assert.equal(tokenScriptLoads(), 0, 'no Turnstile transport even for a settled action');
    });
  });
}

test('enrolled preview reads staging totals and refreshes only after confirmed X and O are acknowledged',
  { timeout: 20_000 }, async () => {
    const xAck = Promise.withResolvers();
    const oAck = Promise.withResolvers();
    try {
      await withProfile(profiles.previewStats, async ({ page, posts, settlements, reads, forecasts, tokenScriptLoads }) => {
        const stats = page.locator('#globalStatsPanel');
        const showStats = () => Promise.all([
          page.waitForResponse(response => response.url() === origin + previewStatsPath && response.status() === 200),
          page.locator('#desktop-tab-stats').click(),
        ]);
        const showCalculator = () => page.locator('#desktop-tab-calc').click();
        const before = '13 attempts / 7 result records · 2 Super Successes';
        await expect(detailConsent(page)).toHaveCount(0);
        await showStats();
        await expect(stats).toContainText(before);
        await showCalculator();
        await expect.poll(() => forecasts).toContain('/preview/api/collected-calendar');
        await calculate(page, batchStart, batchStock);
        await stageOutcome(page, false);
        await expect(confirmation(page, false)).toBeVisible();
        await expectPostCount(page, posts, 0);
        assert.equal(tokenScriptLoads(), 0, 'calculation and unconfirmed X never load the submission transport');
        await confirmation(page, false).click();
        await expect.poll(() => settlements.length).toBe(2); // invalid HTTP 200 ACK, then retry
        assert.deepEqual(await page.evaluate(() => window.testStatsSiteKeys), ['0x4AAAAAADW5XM4osvVaOofe']);
        await expect(page.locator('#blueStock')).toHaveValue('10');
        for (const post of settlements) assertEnvelope(post, batchFailure);
        assert.equal(settlements[0].eventId, settlements[1].eventId);
        assert.notEqual(settlements[0].turnstileToken, settlements[1].turnstileToken);
        await expectPostCount(page, reads, 1);
        await showStats();
        await expect(stats).toContainText(before);
        await expectPostCount(page, reads, 2); // reopening preview statistics always reads; the X retry is still pending

        xAck.resolve({ json: { ok: true, duplicate: true } });
        const afterX = '17 attempts / 8 result records · 2 Super Successes';
        await expect(stats).toContainText(afterX);
        await expectPostCount(page, reads, 3);
        await showCalculator();
        await calculate(page, batchStart, batchStock);
        await stageOutcome(page, true);
        await confirmation(page, true).click();
        const choices = modal(page).locator('.attempt-choice-button');
        await expect(choices).toHaveCount(4);
        await expectPostCount(page, posts, 2); // confirming O without an attempt choice is not a settlement
        await choices.nth(1).click();
        await expect(page.locator('#blueStock')).toHaveValue('30');
        await expect.poll(() => settlements.length).toBe(3);
        assertEnvelope(settlements[2], batchSuccess);
        assert.notEqual(settlements[2].eventId, settlements[1].eventId);
        await expectPostCount(page, reads, 3);
        await showStats();
        await expect(stats).toContainText(afterX);
        await expectPostCount(page, reads, 4); // tab reopen reads the prior totals until O is acknowledged
        oAck.resolve({ json: { ok: true } });
        await expect(stats).toContainText('19 attempts / 9 result records · 3 Super Successes');
        await wakeOutbox(page);
        await expectPostCount(page, posts, 3);
        assert.deepEqual(reads, Array(5).fill(previewStatsPath));
      }, { respondToSettlement: (_body, count) => count === 1 ? { json: { ok: false } }
        : count === 2 ? xAck.promise : oAck.promise });
    } finally {
      xAck.resolve({ json: { ok: true, duplicate: true } });
      oAck.resolve({ json: { ok: true } });
    }

    await withProfile(profiles.public, async ({ page, posts, reads }) => {
      await page.locator('#desktop-tab-stats').click();
      await expect(page.locator('#globalStatsPanel')).toContainText(baselineStats);
      assert.deepEqual(reads, ['/api/stats']);
      await expectPostCount(page, posts, 0);
    });
  });
