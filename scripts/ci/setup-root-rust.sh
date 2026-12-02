#!/usr/bin/env bash
set -euo pipefail

# Host build scripts and proc macros affect Cargo's target crate identities.
# Root source verification and protected preparation must use the same host.
toolchain=1.100.1-x86_64-unknown-linux-gnu
target=wasm32-unknown-unknown
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]]
rustup toolchain install "$toolchain" --profile minimal --target "$target"
rustc=$(rustup which --toolchain "$toolchain" rustc)
cargo=$(rustup which --toolchain "$toolchain" cargo)
# The native generator resolves these via the short toolchain name.
[[ $(rustup which --toolchain 1.100.1 rustc) == "$rustc" && $(rustup which --toolchain 1.100.1 cargo) == "$cargo" ]]
sysroot=$("$rustc" --print sysroot)
printf '%s  %s\n' \
  4b5fa0c9e8728ad557ac46724cfeee63b8e5849dd3c3e93f9f21ff32967730df "$rustc" \
  f5feea24962b670205ff7e8d9d465e4a2444f8e5b741beb063d3060d09c40f7f "$cargo" \
  120244daa0405182e67b8057e49b553695f9f44f9aff09e885d82c305e32ff61 "$sysroot/lib/rustlib/x86_64-unknown-linux-gnu/bin/rust-lld" | sha256sum --strict --check
node --input-type=module - "$sysroot/lib/rustlib/$target/lib" <<'JS'
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.argv[2];
const digests = readdirSync(dir).sort().map(name => hash('sha256', readFileSync(join(dir, name))));
assert.equal(hash('sha256', digests.join('\n')), '4454a66dc46c7befa4979dbcd1752b2c9ba8c0c6192799247c9520011da36080');
JS
cargo +"$toolchain" fetch --locked --manifest-path rust/service-h14/Cargo.toml
