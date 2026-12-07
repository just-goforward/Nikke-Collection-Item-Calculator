import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { legalPageFile, renderLegalPage } from './legal-pages.ts';
import { assertRootStatsAssets, assertRootStatsPrivacy, readStatsPredecessor } from './root-stats-product.mjs';

const page = '<base href="/"><script>window.COLLECTION_STATS_CONFIG={endpoint:"https://nikkecollection.com",turnstileSiteKey:"0x4AAAAAADJiF42vmIlh7EOp"};</script><script type="module" src="/assets/root.js"></script>';

test('stats config must be active in each locale; transport in a retained orphan does not count', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'root-stats-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const sub of ['assets', 'en', 'ja']) await mkdir(join(dir, sub));
  for (const path of ['index.html', 'en/index.html', 'ja/index.html']) await writeFile(join(dir, path), page);
  const transport = '"/api/events";';
  const rootJs = join(dir, 'assets/root.js');
  await writeFile(rootJs, transport + 'import(`./widget.js`);');
  await writeFile(join(dir, 'assets/widget.js'), '"https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";');
  const orphan = 'previewCalendar-00000000.js';
  const root = { isEntry: true, file: 'assets/root.js', dynamicImports: ['widget', 'calendar'] };
  const map = { 'index.html': root, widget: { file: 'assets/widget.js' }, calendar: { file: 'assets/' + orphan } };
  await assertRootStatsAssets(dir, map, [orphan]);
  await assert.rejects(assertRootStatsAssets(dir, map), { code: 'ENOENT' });
  await writeFile(rootJs, transport + `import('./${orphan}');import('./widget.js');`);
  await assert.rejects(assertRootStatsAssets(dir, map, [orphan]), /reachable omitted chunk/);
  await writeFile(rootJs, transport + '/* import("./widget.js") */');
  await assert.rejects(assertRootStatsAssets(dir, map, [orphan]), /missing root stats transport/);
  await writeFile(rootJs, transport + 'export * from "./widget.js";');
  await assertRootStatsAssets(dir, map, [orphan]);
  await writeFile(rootJs, transport + '"/api/events?profile=b-outcome-v1";export * from "./widget.js";');
  await assert.rejects(assertRootStatsAssets(dir, map, [orphan]), /retired root stats transport present/);
  await writeFile(rootJs, transport + 'export * from "./widget.js";');
  for (const invalid of [page.replace('https://nikkecollection.com', 'https://other.invalid'), page.replace('<script>', '<script type="application/json">'), page + '<meta http-equiv="Content-Security-Policy" content="script-src none">']) {
    await writeFile(join(dir, 'ja/index.html'), invalid);
    await assert.rejects(assertRootStatsAssets(dir, map), /ja\/index\.html/);
  }
});

test('a plausible direction/receipt does not substitute for the pinned predecessor bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'root-stats-predecessor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ role: 'forward', uploadAuthorized: false, files: {} }));
  await assert.rejects(readStatsPredecessor(dir), /wrong predecessor/);
});

test('every emitted privacy article must include result-stats retention text and omit retired detailed-report row', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'root-stats-privacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const sub of ['en', 'ja']) await mkdir(join(dir, sub));
  for (const locale of ['ko', 'en', 'ja']) {
    const html = renderLegalPage('privacy', locale, { npmLicensesMarkdown: '', rustCrates: [] });
    await writeFile(join(dir, legalPageFile('privacy', locale)), html.replaceAll('/preview/', '/'));
  }
  await assertRootStatsPrivacy(dir);
  const en = renderLegalPage('privacy', 'en', { npmLicensesMarkdown: '', rustCrates: [] });
  const missingRetention = en.replace(/(<tr><th scope="row">Result statistics submission<\/th><td>[^<]+<\/td><td>[^<]+<\/td><td>)[^<]+/, '$1');
  assert.notEqual(missingRetention, en);
  await writeFile(join(dir, 'en/privacy.html'), missingRetention);
  await assert.rejects(assertRootStatsPrivacy(dir), /en\/privacy\.html/);
});
