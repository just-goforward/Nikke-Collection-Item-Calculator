import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { assertBGuardModule, B_GUARD_ABI_VERSION } from '../src/bGuard/moduleContract.ts';

export const B_GUARD_ROOT = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
export const B_GUARD_GENERATED = 'src/bGuard/generated';
export const B_GUARD_TOOLCHAIN = {
  rust: '1.100.1', node: '26.14.0', target: 'wasm32-unknown-unknown', profile: 'release', offline: true, locked: true,
} as const;
const crate = 'rust/b-guard';
const machinePath = /\/(?:Users|home|Volumes|tmp|var\/folders)\/|[A-Za-z]:\\|\.artifacts|research-stock-utility-solver|stock-hybrid/;
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Source = { path: string; sha256: string };

export function bGuardPath(root: string, path: string): string {
  if (isAbsolute(path) || path.includes('\\')) throw new Error(`b_guard_native_path_escape:${path}`);
  let current = root;
  if (lstatSync(current).isSymbolicLink()) throw new Error('b_guard_native_symlink');
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error(`b_guard_native_path_escape:${path}`);
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`b_guard_native_symlink:${path}`);
  }
  return current;
}

export function bGuardNativeSources(root: string): Source[] {
  const paths = ['scripts/b-guard-native-build.ts', 'scripts/b-guard-native-integrity.ts', 'src/bGuard/moduleContract.ts'];
  const visit = (directory: string) => {
    for (const entry of readdirSync(bGuardPath(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isSymbolicLink()) throw new Error(`b_guard_native_symlink:${path}`);
      if (entry.isDirectory()) {
        if (path !== `${crate}/target`) visit(path);
      } else if (entry.isFile()) paths.push(path);
      else throw new Error(`b_guard_native_nonfile:${path}`);
    }
  };
  visit(crate);
  return paths.sort().map(path => {
    const bytes = readFileSync(bGuardPath(root, path));
    if (path.startsWith(`${crate}/`)) {
      const text = bytes.toString('utf8');
      if (machinePath.test(text)) throw new Error(`b_guard_native_donor_reference:${path}`);
      if (path.endsWith('.toml') && /\bpath['"]?\s*=/.test(text)) throw new Error(`b_guard_native_path_dependency:${path}`);
      if (path.endsWith('.rs') && /\b(?:path\s*=|include(?:_str|_bytes)?\s*!)/.test(text))
        throw new Error(`b_guard_native_source_redirect:${path}`);
    }
    return { path, sha256: sha256(bytes) };
  });
}

function wasmName(hash: string): string {
  return `b-guard-${hash}.wasm`;
}

export function bGuardNativeMetadata(sources: Source[], bytes: Uint8Array) {
  const hash = sha256(bytes);
  return {
    schemaVersion: 1, profileId: 'service-b-guard-v1', status: 'ISOLATED_B_GUARD_CANDIDATE', publicationApproved: false,
    abi: { base: B_GUARD_ABI_VERSION }, sourceHash: sha256(JSON.stringify(sources)), sources,
    wasm: { sha256: hash, byteLength: bytes.byteLength, relativePath: `./${wasmName(hash)}` },
    toolchain: B_GUARD_TOOLCHAIN,
  } as const;
}

export type BGuardNative = ReturnType<typeof bGuardNativeMetadata>;

export async function assertBGuardNativeAbi(bytes: Uint8Array, paths: string[] = []): Promise<void> {
  const buffer = Buffer.from(bytes);
  if (machinePath.test(buffer.toString('latin1')) || [B_GUARD_ROOT, homedir(), process.env['CARGO_HOME'], ...paths]
    .some(prefix => prefix && buffer.includes(prefix))) throw new Error('b_guard_native_machine_path_embedded');
  const module = await WebAssembly.compile(new Uint8Array(bytes));
  assertBGuardModule(module);
  const instance = new WebAssembly.Instance(module, { b_guard: { now_ms: () => performance.now() } });
  const version = instance.exports['b_guard_abi_version'];
  if (typeof version !== 'function' || version() !== B_GUARD_ABI_VERSION) throw new Error('b_guard_native_abi_mismatch');
}

export async function assertBGuardNative(root = B_GUARD_ROOT): Promise<BGuardNative> {
  const native = JSON.parse(readFileSync(bGuardPath(root, `${B_GUARD_GENERATED}/native.json`), 'utf8')) as BGuardNative;
  const hash = native?.wasm?.sha256;
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('b_guard_native_metadata_invalid');
  const bytes = readFileSync(bGuardPath(root, `${B_GUARD_GENERATED}/${wasmName(hash)}`));
  const expected = bGuardNativeMetadata(bGuardNativeSources(root), bytes);
  if (!isDeepStrictEqual(native, expected)) throw new Error('b_guard_native_integrity_mismatch');
  await assertBGuardNativeAbi(bytes, [root]);
  return expected;
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('b_guard_native_integrity_unknown_arguments');
  const { sourceHash, wasm } = await assertBGuardNative();
  console.log(JSON.stringify({ sourceHash, wasm }));
}
