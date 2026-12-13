import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  assertBGuardNativeAbi, B_GUARD_GENERATED, B_GUARD_ROOT, B_GUARD_TOOLCHAIN,
  bGuardNativeMetadata, bGuardNativeSources, bGuardPath, type BGuardNative,
} from './b-guard-native-integrity.ts';

const { rust, node, target, profile } = B_GUARD_TOOLCHAIN;

function rustToolchain(cargoHome: string) {
  const env = {
    HOME: homedir(), RUSTUP_AUTO_INSTALL: '0', RUSTUP_HOME: process.env['RUSTUP_HOME'],
    PATH: [join(cargoHome, 'bin'), join(homedir(), '.cargo', 'bin'), process.env['PATH']].join(delimiter),
  };
  const which = (tool: 'cargo' | 'rustc') => {
    const path = execFileSync('rustup', ['which', '--toolchain', rust, tool], { env, encoding: 'utf8' }).trim();
    if (!isAbsolute(path)) throw new Error(`b_guard_native_toolchain_missing:${tool}`);
    const executable = realpathSync(path);
    const version = execFileSync(executable, ['--version'], { env, encoding: 'utf8' });
    if (version.split(/\s+/)[1] !== rust) throw new Error(`b_guard_native_toolchain_mismatch:${tool}`);
    return executable;
  };
  const rustc = which('rustc'), cargo = which('cargo');
  if (dirname(rustc) !== dirname(cargo)) throw new Error('b_guard_native_toolchain_split');
  return { rustc, cargo };
}

export async function buildBGuardNative(): Promise<BGuardNative> {
  if (process.version !== `v${node}`) throw new Error(`b_guard_native_node_${node}_required`);
  const root = B_GUARD_ROOT;
  const sources = bGuardNativeSources(root);
  const home = process.env['CARGO_HOME'] ?? join(homedir(), '.cargo');
  if (!isAbsolute(home)) throw new Error('b_guard_native_cargo_home_absolute_required');
  const cargoHome = realpathSync(home);
  const { cargo, rustc } = rustToolchain(cargoHome);
  const directory = mkdtempSync(join(realpathSync('/tmp'), 'b-guard-native.'));
  try {
    const env = {
      HOME: homedir(), PATH: [dirname(rustc), '/usr/bin', '/bin'].join(delimiter), TMPDIR: directory,
      // Direct cargo bypasses rustup's libLLVM lookup path for rust-objcopy on macOS.
      DYLD_FALLBACK_LIBRARY_PATH: join(dirname(rustc), '..', 'lib'),
      RUSTC: rustc, RUSTUP_TOOLCHAIN: rust, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: directory,
      CARGO_ENCODED_RUSTFLAGS: [`--remap-path-prefix=${root}=/checkout`, `--remap-path-prefix=${cargoHome}=/cargo-home`].join('\x1f'),
    };
    const args = ['build', '--manifest-path', 'rust/b-guard/Cargo.toml', '--offline', '--locked', '--release', '--target', target, '--lib', '-j1'];
    execFileSync(cargo, args, { cwd: root, env, stdio: 'inherit' });
    if (!isDeepStrictEqual(bGuardNativeSources(root), sources)) throw new Error('b_guard_native_sources_changed_during_build');
    const bytes = readFileSync(bGuardPath(directory, `${target}/${profile}/b_guard.wasm`));
    await assertBGuardNativeAbi(bytes, [cargoHome, directory]);
    const native = bGuardNativeMetadata(sources, bytes);
    mkdirSync(bGuardPath(root, B_GUARD_GENERATED), { recursive: true });
    const asset = bGuardPath(root, `${B_GUARD_GENERATED}/${native.wasm.relativePath.slice(2)}`);
    const metadata = bGuardPath(root, `${B_GUARD_GENERATED}/native.json`);
    if (existsSync(asset)) {
      if (!readFileSync(asset).equals(bytes)) throw new Error('b_guard_native_content_address_collision');
    } else writeFileSync(asset, bytes, { flag: 'wx' });
    writeFileSync(metadata, JSON.stringify(native, null, 2) + '\n');
    return native;
  } finally {
    rmSync(directory, { recursive: true });
  }
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('b_guard_native_build_unknown_arguments');
  const { sourceHash, wasm } = await buildBGuardNative();
  console.log(JSON.stringify({ sourceHash, wasm }));
}
