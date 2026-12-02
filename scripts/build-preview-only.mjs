import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE_LOCALES } from '../shared/siteLocales.ts';
import trust from '../preview-gateway/trust.json' with { type: 'json' };
import { portablePath,portablePins } from '../src/serviceH14/portablePins.ts';
import legacy from '../site-worker/production-forecast.proposed.json' with {type:'json'};

// This command has no deployment capability. It imports only public trust bytes.
const root = fileURLToPath(new URL('../', import.meta.url));
assert.equal(resolve(process.cwd()), resolve(root));
assert.equal(process.version, 'v26.13.1');
const stats = process.argv[3] === '--staging-stats';
assert.equal(process.argv.length, stats ? 4 : 3, 'Usage: build-preview-only.mjs <candidate identity receipt> [--staging-stats]');
const expected=JSON.parse(await readFile(process.argv[2],'utf8'));
const synthetic = trust.keyId === 'adaptive-smoke-ephemeral';
if (stats) assert(!synthetic, 'staging stats require the collected preview trust');
if (!synthetic) assert.deepEqual(trust, {environment:'staging',channel:'timed-v1',
  keyId:'preview-collected-timed-v1',publicKeyBase64:'vcdhuMhEy5YvAeBe623ptckFODhwZJc+qdOLWOFJczQ='});
// All deployed locale documents match the mobile-swap release, not the bare
// e9379b92 revision string in its HTML. The stats successor changes the solver.
const predecessor = {
  serviceCodeHash: '48dabaa008117fea46d3d9eb535b0d08195383292acba0e446857ebce7be79a3',
  nativeWasmSha256: '9d1f05f5bfee2b2e317c778741aedbaab179f1897a645770d9854d3bc6be8bc5',
};
const { cleanStatsSource } = stats ? await import('./root-stats-product.mjs') : {};
const source = stats ? cleanStatsSource(root) : 'e9379b92d6ab18d91b0ab46fb59cbd8048660c7a';
await mkdir(join(root, '.artifacts'), {recursive:true});
const run = await mkdtemp(join(root, '.artifacts/service-h14-run.'));
const build = join(run, 'build');
const output = join(run, 'dist-preview');
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, SERVICE_H14_RUN: run,
  GITHUB_SHA: stats ? source : 'e9379b92-preview', VITE_SERVICE_CERTIFIED_SOLVER: 'true', VITE_FORECAST_RUNTIME: 'staging',
  VITE_PREVIEW_LEGACY_D0: 'true', VITE_FORECAST_PUBLIC_KEY_ID: legacy.keyId, VITE_FORECAST_PUBLIC_KEY_BASE64: legacy.publicKeyBase64,
  VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID: trust.keyId, VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64: trust.publicKeyBase64,
};
function invoke(args) {
  const child = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw Error(child.stdout + child.stderr);
  return child.stdout;
}
const identity = stats ? await (await import('./service-h14-integrity.ts')).assertServiceH14Build(resolve(root))
  : JSON.parse(invoke(['scripts/service-h14-build.ts', '--identity']));
assert.equal(expected.status,'NONDEPLOYABLE_SERVICE_CANDIDATE');
assert.equal(expected.policy,'adaptive-next-batch-balanced-v1');
assert.equal(identity.policy,expected.policy);
assert.equal(identity.codeHash,expected.codeHash);
const wasmHash = expected.exactWasmHash;
if (stats) {
  assert.equal(wasmHash, '982dd1d71bc3ac1c2cbeb0a208ab8519c92dbd55a9fd5e154b198ac4cf881b38');
  assert.equal(identity.nativeSourceHash, 'bf81e2a640a53bfc0e88f2d193fc9e865d90db7e8efb4b1bd49e1df2aaebc2d2');
} else {
  assert.equal(wasmHash, predecessor.nativeWasmSha256);
}
assert.equal(identity.nativeSourceHash,expected.nativeSourceHash);
assert.equal(identity.exactWasmHash, wasmHash);
await writeFile(join(run, 'vite.log'), invoke(['node_modules/vite/bin/vite.js', 'build', '--configLoader', 'native',
  ...(stats ? ['--mode', 'preview-staging-stats'] : []), '--outDir', build]));
const runtime = JSON.parse(await readFile(join(build,'.vite/forecast-runtime.json')));
assert.equal(runtime.mode,'staging');
assert.deepEqual(runtime.timedV1, { keyId: trust.keyId, publicKeyBase64: trust.publicKeyBase64 });
assert.equal(runtime.keyId,'production-v1'); assert.equal(runtime.publicKeyBase64,legacy.publicKeyBase64);
const graph = JSON.parse(await readFile(join(build,'.vite/worker-boundary/src_serviceH14_browserWorker.ts.json')));
for(const path of ['workerHandler','controller','source','aggregate','fusedEndpoint','adaptiveSource','adaptiveDecision','binding'])assert(graph.modules.includes(`src/serviceH14/${path}.ts`),`candidate Worker graph missing ${path}`);
for(const name of ['forecastRead','runtimeForecastConfig','certifiedForecastTrust'])assert(graph.modules.includes(`src/lib/${name}.ts`),`candidate Worker trust graph missing ${name}`);
assert(graph.modules.includes('shared/conditionalSupplyDocument.ts'),'conditional document validator missing from preview Worker');
// Vite emits the legacy Worker during source transformation of a module whose
// shared error class is used; its Worker constructor is subsequently tree-shaken.
// Refuse the package if any executable in the actual output refers to that file.
const emitted = await readdir(join(build,'assets'));
const orphans = emitted.filter(name=>/^worker-[\w-]+\.js$/.test(name));
const assets = emitted.filter(name=>!orphans.includes(name));
for (const file of ['index.html', ...assets.map(name=>`assets/${name}`)]) {
  const text = await readFile(join(build,file),'utf8');
  for (const orphan of orphans) assert(!text.includes(orphan),`legacy Worker reachable from ${file}`);
}
assert.deepEqual(assets.filter(s=>/^(?:browserWorker-|worker-)/.test(s)),[graph.entryFile.slice('assets/'.length)]);
assert(!assets.some(s=>/^(?:AccountEntry-|CertifiedCalculator-)/.test(s)));
// Package the complete original unicode-range map, not only the subsets used by today's UI.
const fontFiles = [];
for (const { fontStylesheet } of Object.values(SITE_LOCALES)) {
  assert(fontStylesheet.startsWith('/preview/fonts/'));
  const sheet = fontStylesheet.slice('/preview/'.length), directory = dirname(sheet);
  const css = await readFile(join(build, sheet), 'utf8');
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)];
  assert(urls.length > 0, `No web fonts in ${sheet}`);
  fontFiles.push(sheet, join(directory, 'LICENSE.txt'));
  for (const [, url] of urls) {
    assert(/^\.\/woff2-dynamic-subset\/Pretendard(?:Std|JP)?Variable\.subset\.\d+\.woff2$/.test(url), `Unexpected font URL: ${url}`);
    fontFiles.push(join(directory, url));
  }
}
const files = [ ...assets.map(s=>`assets/${s}`), ...['','en/','ja/'].flatMap(dir=>['index','privacy','terms','licenses'].map(page=>`${dir}${page}.html`)),
  ...['ko','en','ja'].map(locale=>`og/collection-calculator-${locale}.png`),...fontFiles,'favicon-32.png','icon-192.png','third-party-licenses.md',
  `wasm/service-fused-h14-${wasmHash}.wasm`, ...portablePins.map(portablePath) ];
const manifest = {};
// Own a fresh output directory. A partial tree has no verified receipt.
await mkdir(output);
for (const file of [...new Set(files)].sort()) {
  const src = join(build,file), dest = join(output,'preview',file);
  const data = await readFile(src), sha256 = createHash('sha256').update(data).digest('hex');
  if (file.endsWith('.wasm')) assert.equal(sha256, wasmHash);
  if(file.endsWith('.bin'))assert.equal(sha256,portablePins.find(pin=>portablePath(pin)===file)?.sha256);
  await mkdir(dirname(dest),{recursive:true});
  await writeFile(dest,data,{flag:'wx'});
  manifest[`/preview/${file}`] = { bytes:data.length, sha256 };
}
// Verify the paths the browser will read after every file is in place.
for (const [path,expectedFile] of Object.entries(manifest)) {
  const bytes = await readFile(join(output,path));
  assert.equal(bytes.length,expectedFile.bytes,path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),expectedFile.sha256,path);
}
let enrollment;
if (stats) {
  const vite = JSON.parse(await readFile(join(build,'.vite/manifest.json')));
  const entry = '/preview/' + vite['index.html'].file;
  assert(vite['index.html'].isEntry && Object.hasOwn(manifest, entry), 'missing preview stats entry');
  for (const dir of ['', 'en/', 'ja/']) {
    const html = await readFile(join(output,'preview',dir,'index.html'),'utf8');
    assert(html.includes(`src="${entry}"`) && !html.includes('COLLECTION_STATS_CONFIG'), dir);
  }
  assert.equal(cleanStatsSource(root), source, 'preview stats source changed during packaging');
  enrollment = { profile:'preview-staging-aggregate-b-v1', uploadAuthorized:false, entry, predecessor,
    stats:{ read:'/preview/api/stats', write:'/preview/api/events', eventKinds:['kit_result'], detailedReports:false } };
}
const receipt = { ...enrollment, baseCommit:source,scope:'/preview/',environment:'staging',syntheticForecast:synthetic,
  publication:synthetic?'local-disposable-signature-only':'collected-preview-only', calendarRead:'/preview/api/collected-calendar', timedRead:'/preview/api/collected-forecast/timed-v1', runtime,
  conditionalJoint:{read:'/preview/api/joint-supply/v2',domain:'nikke.preview.conditional-joint-supply.v2',status:'partial',solverAuthority:'scoped-model-only'},
  conditionalSupply:{read:'/preview/api/supply',domain:'nikke.preview.conditional-supply.v1',solverAuthority:false},
  currentOnly:{environment:'production',channel:'legacy',keyId:legacy.keyId,publicKeyBase64:legacy.publicKeyBase64,read:'/preview/api/current-forecast/legacy'},
  policy:identity.policy,serviceCodeHash:identity.codeHash,nativeWasmSha256:wasmHash,worker:graph.entryFile, files:manifest, output, run };
await writeFile(join(run,'preview-assets.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
console.log(JSON.stringify({output,receipt:join(run,'preview-assets.json'),count:Object.keys(manifest).length,serviceCodeHash:identity.codeHash}));
