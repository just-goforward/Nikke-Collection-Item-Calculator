import { SERVICE_H14_PROFILE } from '../serviceH14/profile.ts';
import native from './generated/native.json' with { type: 'json' };
import { B_GUARD_ABI_VERSION } from './moduleContract.ts';
import { B_GUARD_NUMERICAL_CONTRACT, B_GUARD_POLICY, B_GUARD_PROFILE_ID, type BGuardProfile } from './types.ts';

const { sha256, byteLength, relativePath } = native.wasm;
if (native.schemaVersion !== 1 || native.profileId !== B_GUARD_PROFILE_ID || native.abi.base !== B_GUARD_ABI_VERSION ||
    !/^[a-f0-9]{64}$/.test(native.sourceHash) || !/^[a-f0-9]{64}$/.test(sha256) ||
    !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > 32 * 1024 * 1024 ||
    relativePath !== `./b-guard-${sha256}.wasm`) throw new Error('b_guard_wasm_pin_mismatch');

export const B_GUARD_NATIVE_PIN = Object.freeze({
  sha256, byteLength, relativePath: `./generated/${relativePath.slice(2)}`, sourceHash: native.sourceHash,
  abiBase: B_GUARD_ABI_VERSION,
});

export const B_GUARD_PROFILE: Readonly<BGuardProfile> = Object.freeze({
  id: B_GUARD_PROFILE_ID, environment: 'isolated-candidate', policy: B_GUARD_POLICY, horizon: 14,
  currentModel: 'B-Guard', h14Mode: 'probability-only-v1', h7Mode: 'disabled-b-guard-owns-current',
  numericalContract: B_GUARD_NUMERICAL_CONTRACT, nativeSourceHash: B_GUARD_NATIVE_PIN.sourceHash,
  bGuardWasmHash: B_GUARD_NATIVE_PIN.sha256, h14WasmHash: SERVICE_H14_PROFILE.exactWasmHash, codeHash: '',
});

export function assertBGuardProfile(profile: unknown): asserts profile is BGuardProfile {
  if (!profile || typeof profile !== 'object' || Object.getPrototypeOf(profile) !== Object.prototype ||
      Reflect.ownKeys(profile).length !== Object.keys(B_GUARD_PROFILE).length)
    throw new TypeError('b_guard_profile_mismatch');
  for (const [key, expected] of Object.entries(B_GUARD_PROFILE)) {
    const descriptor = Object.getOwnPropertyDescriptor(profile, key);
    if (!descriptor?.enumerable || !('value' in descriptor) || descriptor.value !== expected)
      throw new TypeError('b_guard_profile_mismatch');
  }
}
