import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse } from 'parse5';
import { PRIVACY_POLICY } from '../shared/legal/privacy.ts';
import { legalPageFile, renderLegalPage } from './legal-pages.ts';

// Compare the authored configuration (not evaluated JavaScript) with the existing
// public production endpoint and Turnstile widget. No token or secret is an input.
const config = 'window.COLLECTION_STATS_CONFIG={endpoint:"https://nikkecollection.com",turnstileSiteKey:"0x4AAAAAADJiF42vmIlh7EOp"};';
const locales = ['index.html', 'en/index.html', 'ja/index.html'];
const detailedReportHeadings = {
  ko: '선택 사항: B 상세 결과 기록',
  en: 'Optional detailed B result reports',
  ja: '任意のB詳細結果レポート',
};
const privacyFiles = Object.keys(detailedReportHeadings).map(locale => legalPageFile('privacy', locale));
const replaced = new Set([...locales, ...privacyFiles].map(file => 'dist/' + file));
const attr = (node, name) => node.attrs?.find(a => a.name === name)?.value;

export async function assertRootStatsAssets(dist, manifest) {
  const entry = manifest['index.html'];
  assert(entry?.isEntry, 'root stats module entry missing');
  for (const file of locales) {
    const tree = parse(await readFile(join(dist, file), 'utf8'));
    const nodes = [tree], configs = [], entries = [], bases = [];
    for (const node of nodes) {
      if (node.childNodes) nodes.push(...node.childNodes);
      if (node.tagName === 'meta') assert(!/^content-security-policy(?:-report-only)?$/i.test(attr(node, 'http-equiv') ?? ''), `unexpected root meta CSP: ${file}`);
      if (node.tagName === 'base') bases.push(attr(node, 'href'));
      if (node.tagName !== 'script') continue;
      const body = node.childNodes.map(n => n.value ?? '').join('').trim();
      if (body.includes('COLLECTION_STATS_CONFIG')) {
        assert(!attr(node, 'src') && !attr(node, 'type'), `inactive root stats config: ${file}`);
        configs.push(body);
      }
      if (attr(node, 'type') === 'module') entries.push(attr(node, 'src'));
    }
    assert.deepEqual(bases, ['/'], file);
    assert.deepEqual(configs, [config], file);
    assert.deepEqual(entries, ['/' + entry.file], file);
  }

  // Follow the page's emitted manifest, not worker/orphan JS or retained bytes
  // from the predecessor. This asserts inclusion, not the timing/semantics of O/X.
  const missing = new Set(['/api/events', 'b-outcome-v1', 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit']);
  const reachable = new Set(['index.html']);
  for (const id of reachable) {
    const chunk = manifest[id];
    assert(chunk && /^assets\/[\w-]+\.js$/.test(chunk.file), `invalid root chunk: ${id}`);
    const code = await readFile(join(dist, chunk.file), 'utf8');
    for (const marker of missing) if (code.includes(marker)) missing.delete(marker);
    for (const child of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) reachable.add(child);
  }
  assert.deepEqual([...missing], [], 'missing root stats transport in emitted page graph');
}

export async function assertRootStatsPrivacy(dist) {
  for (const [locale, heading] of Object.entries(detailedReportHeadings)) {
    const path = legalPageFile('privacy', locale);
    const bytes = await readFile(join(dist, path), 'utf8');
    const expected = renderLegalPage('privacy', locale, { npmLicensesMarkdown: '', rustCrates: [] });
    // Only the enclosing document's preview URL, robots and theme policy change
    // during production packaging. The entire visible legal article must survive.
    const article = text => text.match(/<article>[\s\S]*?<\/article>/g) ?? [];
    const articles = article(bytes);
    assert.equal(articles.length, 1, path);
    assert.deepEqual(articles, article(expected.replaceAll('/preview/', '/')), path);
    const rows = PRIVACY_POLICY[locale].sections.flatMap(section => section.blocks)
      .filter(block => block.type === 'table').flatMap(table => table.rows)
      .filter(row => row[0] === heading);
    assert.equal(rows.length, 1, `missing unique detailed-report disclosure: ${locale}`);
    assert.equal(rows[0].length, 4, path);
    const nodes = [parse(articles[0])], displayed = [];
    for (const node of nodes) {
      if (node.childNodes) nodes.push(...node.childNodes);
      if (node.tagName === 'tr') {
        const cells = node.childNodes.filter(n => n.tagName === 'th' || n.tagName === 'td')
          .map(cell => cell.childNodes.map(n => n.value).join(''));
        if (cells[0] === heading) displayed.push(cells);
      }
    }
    assert.deepEqual(displayed, rows, `incomplete raw-stock/retention disclosure: ${path}`);
  }
}

// This hash identifies read-only predecessor bytes, never approval for a successor.
const predecessorSha = 'a05360424413f53bf0e93bed17178edef74fa38774a089f017c7ddc30571e25a';
const workerFile = 'worker/worker.js';
const configFile = 'source/site-worker/production.wrangler.toml';
const digest = bytes => hash('sha256', bytes);

export async function readStatsPredecessor(directory) {
  const dir = await realpath(directory);
  const file = join(dir, 'manifest.json');
  assert.equal(await realpath(file), file);
  const stat = await lstat(file);
  assert(stat.isFile() && stat.size <= 2 * 1024 * 1024);
  const bytes = await readFile(file);
  assert.equal(digest(bytes), predecessorSha, 'wrong predecessor: expected the original forward manifest');
  const { files, role, uploadAuthorized } = JSON.parse(bytes);
  assert(role === 'forward' && uploadAuthorized === false);
  return { dir, files };
}

export function cleanStatsSource(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const head = git('rev-parse', 'HEAD');
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'clean successor checkout with current generated identities required');
  return head;
}

export async function finishStatsProduct({root, prior, source, identity, product, manifest, worker}) {
  const files = Object.fromEntries(Object.entries(manifest).map(([url, pin]) => ['dist' + url, pin]));
  for (const name of [workerFile, configFile, 'dist/.assetsignore', 'dist/_headers', ...replaced]) {
    assert(Object.hasOwn(prior.files, name), `missing predecessor file: ${name}`);
    if (replaced.has(name)) {
      assert(files[name] && files[name].sha256 !== prior.files[name].sha256, `missing successor document: ${name}`);
    }
  }
  // Never copy the old private receipts, source tree or provenance material.
  // Keep every previously served URL, including lazy assets of already-open B tabs.
  for (const [name, pin] of Object.entries(prior.files)) {
    if (!(name === workerFile || name === configFile || (name.startsWith('dist/') && !name.startsWith('dist/.vite/')))) continue;
    const from = join(prior.dir, name);
    assert.equal(await realpath(from), from);
    const stat = await lstat(from);
    assert(stat.isFile() && stat.size === pin.bytes && stat.size <= 64 * 1024 * 1024, name);
    const bytes = await readFile(from);
    assert.equal(digest(bytes), pin.sha256, name);
    if (files[name]) {
      if (!replaced.has(name)) assert.deepEqual(files[name], pin, `fixed URL collision: ${name}`);
      continue;
    }
    if (name === configFile) assert(bytes.equals(await readFile(join(root, name.slice('source/'.length)))), 'Site config drift');
    const dest = join(product, name);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, bytes, { flag: 'wx' });
    files[name] = pin;
  }
  assert.equal(cleanStatsSource(root), source, 'successor source changed during build');
  const receipt = Buffer.from(JSON.stringify({
    profile: 'production-b-stats-product-v1', source, uploadAuthorized: false,
    predecessorManifestSha256: predecessorSha, worker, serviceCodeHash: identity.codeHash,
    nativeSourceHash: identity.nativeSourceHash, nativeWasmSha256: identity.exactWasmHash,
    files: Object.fromEntries(Object.entries(files).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)),
  }, null, 2) + '\n');
  await writeFile(join(product, 'product.json'), receipt, { flag: 'wx' });
  console.log(JSON.stringify({ product, productSha256: digest(receipt), uploadAuthorized: false }));
}
