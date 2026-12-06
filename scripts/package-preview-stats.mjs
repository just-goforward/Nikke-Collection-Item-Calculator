// Offline. The predecessor's signed-fixture modules and absolute asset locations
// are private inputs, never public source or served static files.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';
import { cleanStatsSource } from './root-stats-product.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = bytes => hash('sha256', bytes);
const pin = bytes => ({ bytes: bytes.length, sha256: sha(bytes) });
const manifestSha = 'a46cb985403ff3cd7024ba964e1240cc589a9bf0b5247b7a01859d28095e75d6';
const predecessorModules = {
  'worker.mjs': 'd6d38011a8861e6bc7625f9874ccb371e9c555b14143bf321f4e6da1d2eaf035',
  'collected.mjs': 'a645d97014821a614c8ea73214b509b3a50dedd9fa3354ad86719f788388bbbd',
  'prior.mjs': 'ecb4d89175580c94aab984671c29d9a718aad55a21e2508281815c1e89f8de7e',
};
const allowedDocuments = /^\/preview\/(?:en\/|ja\/)?(?:index|privacy|terms|licenses)\.html$/;
const newAsset = /^\/preview\/(?:assets\/[\w-]+-[\w-]+\.(?:js|css)|wasm\/service-fused-h14-[0-9a-f]{64}\.wasm|proofs\/[\w-]+-[0-9a-f]{64}\.bin)$/;

async function readRegular(path, maximum) {
  const st = await lstat(path);
  assert(st.isFile() && st.size <= maximum, `invalid input: ${path}`);
  const bytes = await readFile(path);
  assert.equal(bytes.length, st.size, 'input changed during packaging');
  return bytes;
}

// Cloudflare GET /content/v2 returns multipart form-data. Do not execute the
// export or guess the entry point. Pin all three raw module bytes independently.
async function predecessorFiles(path) {
  const bytes = await readRegular(path, 512 * 1024);
  const firstLine = bytes.indexOf('\r\n');
  assert(firstLine > 2 && firstLine <= 72);
  const boundary = bytes.toString('ascii', 0, firstLine);
  assert.match(boundary, /^--[A-Za-z0-9_-]+$/);
  const form = await new Response(bytes, { headers: {
    'Content-Type': `multipart/form-data; boundary=${boundary.slice(2)}`,
  } }).formData();
  assert.deepEqual([...form.keys()].sort(), Object.keys(predecessorModules).sort());
  const result = {};
  for (const [name, digest] of Object.entries(predecessorModules)) {
    const part = form.get(name);
    assert(part instanceof File && part.name === name && part.type === 'application/javascript+module', name);
    result[name] = Buffer.from(await part.arrayBuffer());
    assert.equal(sha(result[name]), digest, `wrong active module: ${name}`);
  }
  return result;
}

function htmlScripts(bytes) {
  const inline = [], modules = [], nodes = [parse(bytes.toString('utf8'))];
  for (const node of nodes) {
    if (node.childNodes) nodes.push(...node.childNodes);
    if (node.tagName !== 'script') continue;
    const attr = key => node.attrs.find(a => a.name === key)?.value;
    if (attr('src') === undefined) inline.push(node.childNodes.map(n => n.value).join(''));
    else if (attr('type') === 'module') modules.push(attr('src'));
  }
  return { inline, modules };
}

const [former, content, enrolled] = process.argv.slice(2);
assert(process.argv.length === 5, 'pass private prior preview-assets.json, content/v2 multipart, and enrolled preview-assets.json');
assert.equal(process.version, 'v26.14.0');
const source = cleanStatsSource(root);
const previousBytes = await readRegular(former, 2 ** 20);
assert.equal(sha(previousBytes), manifestSha, 'not the frozen 584-file November 22 preview closure');
const previous = JSON.parse(previousBytes);
const nextBytes = await readRegular(enrolled, 2 ** 20), next = JSON.parse(nextBytes);
assert.equal(next.profile, 'preview-staging-aggregate-b-v1');
assert.equal(next.uploadAuthorized, false);
assert.equal(next.baseCommit, source, 'the gateway and enrolled client must come from the same clean source');
assert.deepEqual(next.stats, { read: '/preview/api/stats', write: '/preview/api/events', eventKinds: ['kit_result'], detailedReports: false });
assert.deepEqual(next.predecessor, { serviceCodeHash: previous.serviceCodeHash, nativeWasmSha256: previous.nativeWasmSha256 });
assert.equal(next.nativeWasmSha256, 'd1a1fee60eb45aba1a7b34871667850abe5d2f39e424adc025d3c0a7d2ef3e61');
assert.equal(next.files[`/preview/wasm/service-fused-h14-${next.nativeWasmSha256}.wasm`]?.sha256, next.nativeWasmSha256);
assert.match(next.entry, /^\/preview\/assets\/[\w-]+\.js$/);
assert(Object.hasOwn(next.files, next.entry));
for (const key of ['scope', 'environment', 'syntheticForecast', 'publication', 'calendarRead', 'timedRead',
  'runtime', 'currentOnly', 'conditionalJoint', 'conditionalSupply', 'policy']) assert.deepEqual(next[key], previous[key], key);
for (const path of Object.keys(previous.files).filter(p => !newAsset.test(p)))
  assert(Object.hasOwn(next.files, path), `missing fixed predecessor URL: ${path}`);
const dist = await realpath(next.output);
assert.equal(dirname(await realpath(enrolled)), dirname(dist), 'receipt must accompany the private preview build');
const modules = await predecessorFiles(content);
const artifacts = join(root, '.artifacts');
await mkdir(artifacts, { recursive: true });
const product = await mkdtemp(join(artifacts, 'preview-stats-package.'));
try {
  const files = {};
  async function add(name, bytes) {
    const path = join(product, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
    files[name] = pin(bytes);
  }
  for (const [name, bytes] of Object.entries(modules)) await add('worker/' + name, bytes);
  for (const name of ['enrolled.mjs', 'stats.mjs', 'stats.wrangler.json'])
    await add(name.endsWith('.json') ? name : 'worker/' + name, await readFile(join(root, 'preview-gateway', name)));
  const replaced = [];
  for (const path of [...new Set([...Object.keys(previous.files), ...Object.keys(next.files)])].sort()) {
    assert(/^\/preview\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(path), 'non-preview asset path');
    const was = previous.files[path], now = next.files[path];
    let prior, bytes;
    if (was) {
      assert(isAbsolute(previous.locations[path]));
      prior = await readRegular(previous.locations[path], 64 * 1024 * 1024);
      assert.deepEqual(pin(prior), was, `lost predecessor bytes: ${path}`);
    }
    if (now) {
      const input = resolve(dist, '.' + path);
      assert.equal(await realpath(input), input, `symlinked candidate asset: ${path}`);
      bytes = await readRegular(input, 64 * 1024 * 1024);
      assert.deepEqual(pin(bytes), now, `wrong candidate bytes: ${path}`);
      if (!was) assert(newAsset.test(path), `unapproved new URL: ${path}`);
      else if (was.sha256 !== now.sha256) {
        assert(allowedDocuments.test(path) || path === '/preview/third-party-licenses.md', `fixed URL collision: ${path}`);
        replaced.push(path);
      }
      if (allowedDocuments.test(path)) {
        const scripts = htmlScripts(bytes);
        assert.deepEqual(scripts.inline, htmlScripts(prior).inline, `deployed inline CSP hashes would change: ${path}`);
        if (path.endsWith('/index.html')) assert.deepEqual(scripts.modules, [next.entry], path);
      }
    }
    await add('dist' + path, bytes ?? prior);
  }
  assert.equal(cleanStatsSource(root), source, 'gateway source changed during packaging');
  const receipt = Buffer.from(JSON.stringify({ profile: next.profile, source, uploadAuthorized: false,
    mainModule: 'enrolled.mjs', predecessorVersion: 'dfafd5bd-af99-4855-a23b-d52d7eacc5e0',
    predecessorDeployment: '00a1d820-3183-4116-81c5-3f910a71f534', predecessorManifestSha256: manifestSha,
    candidateReceiptSha256: sha(nextBytes), serviceCodeHash: next.serviceCodeHash, nativeWasmSha256: next.nativeWasmSha256,
    entry: next.entry, replaced, files,
  }, null, 2) + '\n');
  await writeFile(join(product, 'product.json'), receipt, { flag: 'wx' });
  console.log(JSON.stringify({ product, receiptSha256: sha(receipt), uploadAuthorized: false }));
} catch (cause) { await rm(product, { recursive: true, force: true }); throw cause; }
