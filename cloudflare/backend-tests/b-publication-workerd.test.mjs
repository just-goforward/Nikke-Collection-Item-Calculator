import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Miniflare, Response } from 'miniflare';
import { experimental_readRawConfig } from 'wrangler';
import { signedBPrimaries } from './b-publication-fixture.ts';

const joint = 'https://nikkecollection.com/api/joint-supply/v2';
const base = 'https://nikkecollection.com/api/forecast';
const alternate = 'https://redirect.invalid/otherwise-valid-document';

test('native Stats fetch verifies signed primaries without following either redirect', async t => {
  const now = Date.parse('2026-11-01T12:00:00Z');
  const fixture = await signedBPrimaries(now);
  const { rawConfig } = experimental_readRawConfig({ config: path.resolve(import.meta.dirname, '../wrangler.toml') });
  assert.ok(rawConfig.compatibility_date);
  const bundle = await build({ absWorkingDir: import.meta.dirname, entryPoints: ['b-publication-workerd.fixture.mjs'],
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', write: false });

  let redirectFrom;
  const calls = [];
  const documents = new Map([[joint, fixture.joint], [base, fixture.base]]);
  const runtime = new Miniflare({
    host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, unsafeRuntimeEnv: {},
    workers: [{
      config: {
        name: 'stats-resolver-test', compatibilityDate: rawConfig.compatibility_date,
        compatibilityFlags: rawConfig.compatibility_flags ?? [],
        manifest: { mainModule: 'worker.js', modulesRoot: import.meta.dirname,
          modules: { 'worker.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
      },
      dev: { unsafeRegisterWorker: false, outboundService: { type: 'fetcher', handler(request) {
        calls.push(request.url);
        assert.equal(request.method, 'GET');
        if (request.url === redirectFrom) return Response.redirect(alternate, 302);
        // Following the redirect would yield authentic bytes, not a convenient 404.
        const document = documents.get(request.url === alternate ? redirectFrom : request.url);
        assert.ok(document, `unexpected outbound request: ${request.url}`);
        return Response.json(document);
      } } },
    }],
  });
  t.after(() => runtime.dispose());
  const resolve = (reset = false) => runtime.dispatchFetch('http://localhost/', { method: 'POST',
    body: JSON.stringify({ reference: fixture.reference, trust: fixture.trust, now, reset }) });

  const accepted = await resolve();
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { contentHash: fixture.reference.publicationContentHash,
    statementHash: fixture.reference.conditionalStatementHash });
  assert.deepEqual(calls, [joint, base]);

  for (redirectFrom of [joint, base]) {
    calls.length = 0;
    const refused = await resolve(true);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: 'b_supply_basis_unverified' });
    assert.deepEqual(calls, redirectFrom === joint ? [joint] : [joint, base]);
  }
});
