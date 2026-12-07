// Offline packaging only: node production-incidents/build-public-compat.mjs /new/path/worker.js
import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {basename, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {build, version} from 'esbuild';

const [out, ...extra] = process.argv.slice(2);
assert(out && !extra.length && basename(out) === 'worker.js', 'expected one output path ending in worker.js');
assert.equal(process.versions.node, '26.14.0', 'wrong Node version');
assert.equal(version, '0.28.2', 'wrong esbuild version');
assert(!process.env.ESBUILD_BINARY_PATH, 'esbuild binary override is not permitted');

const sealedFile = fileURLToPath(new URL('./worker.ts', import.meta.url));
const here = dirname(sealedFile);
// Leave the historical build path (including its Worker entry and private canary) byte-for-byte
// alone. Only this build compiles the following three expression changes into an in-memory copy.
// Pin the whole base, not just the snippets: a change to ingress, SQL or delivery needs review.
function publicSuccessorSource() {
  let source = readFileSync(sealedFile, 'utf8');
  assert.equal(hash('sha256', source), '8f03069c3bdd020c3f510e2b61f025cd5a07eadeae9a37f4e00ef227d3b6e74f', 'sealed receiver source changed');
  for (const [was, now] of [
    ['!(/^[0-9a-f]{64}$/).test(e.INCIDENT_BUILD)||p.build!==e.INCIDENT_BUILD', '!acceptsPublicBuild(e.INCIDENT_BUILD,p.build)'],
    ['bind(fingerprint,now,e.INCIDENT_BUILD,p.reason,p.stage,start)', 'bind(fingerprint,now,p.build,p.reason,p.stage,start)'],
    ['row.build!==e.INCIDENT_BUILD', '!acceptsDeliveryBuild(e.INCIDENT_BUILD,row)'],
  ]) {
    const index = source.indexOf(was);
    assert(index !== -1 && index === source.lastIndexOf(was), `expected exactly one sealed expression: ${was}`);
    source = source.slice(0, index) + now + source.slice(index + was.length);
  }
  return `import {acceptsPublicBuild, acceptsDeliveryBuild} from './public-compat-builds.ts';\n` + source;
}

let adapted = false;
const result = await build({
  absWorkingDir:here, entryPoints:['entry/worker.ts'], outfile:'worker.js',
  bundle:true, format:'esm', platform:'browser', target:'es2022', tsconfigRaw:{},
  define:{INCIDENT_ATTEMPT_LIMIT:'4', INCIDENT_OUTBOUND_REDIRECT:'"manual"'},
  write:false, metafile:true,
  plugins:[{name:'public-compat', setup(ctx) {
    ctx.onLoad({filter:/[/\\]worker\.ts$/}, ({path}) => {
      if (path !== sealedFile) return;
      adapted = true;
      return {contents:publicSuccessorSource(), loader:'ts', resolveDir:here};
    });
  }}],
});
assert(adapted, 'did not compile the successor');
assert.equal(result.outputFiles.length, 1);
assert.deepEqual(result.metafile.outputs['worker.js'].imports, []);
assert.deepEqual(result.metafile.outputs['worker.js'].exports, ['default']);
const bytes = result.outputFiles[0].contents;
writeFileSync(out, bytes, {flag:'wx', mode:0o600});
console.log(`${hash('sha256', bytes)}  worker.js`);
