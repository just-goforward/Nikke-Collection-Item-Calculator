import { assertWasmAssetBytes, fetchVerifiedWasmAsset } from '../../shared/wasmAssetBytes.ts';
import { reserveTargetPayload, type WorkBudget } from '../certified/budget.ts';
import { assertBGuardModule } from './moduleContract.ts';
import { B_GUARD_NATIVE_PIN } from './profile.ts';

export async function loadBGuardModule(readWasmBytes?: () => Promise<Uint8Array>, budget?: WorkBudget): Promise<WebAssembly.Module> {
  const pin = B_GUARD_NATIVE_PIN;
  const owned = 65_536 + pin.byteLength * 4;
  budget?.checkNumerical();
  if (budget) reserveTargetPayload(budget, owned);
  try {
    const asset = { sha256: pin.sha256, bytes: pin.byteLength };
    let bytes: Uint8Array;
    if (readWasmBytes) {
      const supplied = await readWasmBytes();
      if (supplied.byteLength !== pin.byteLength) throw new Error('b_guard_wasm_hash_mismatch');
      bytes = await assertWasmAssetBytes(new Uint8Array(supplied), asset, 'b_guard_wasm');
    } else {
      // Static literal required so Vite emits and rewrites the WASM asset in production bundles.
      const wasmUrl = new URL('./generated/b-guard-5b6541d4d4ff9459e8345b8e5623537403e42f8758bed4afa9e28c018a4e35f1.wasm', import.meta.url);
      if (!wasmUrl.pathname.includes(pin.sha256) || !wasmUrl.pathname.endsWith('.wasm'))
        throw new Error('b_guard_wasm_asset_pin_mismatch');
      bytes = await fetchVerifiedWasmAsset(
        wasmUrl,
        asset, 'b_guard_wasm',
        { cache: 'no-cache', credentials: 'omit', redirect: 'error' },
      );
    }
    budget?.checkNumerical();
    const module = await WebAssembly.compile(new Uint8Array(bytes));
    assertBGuardModule(module);
    budget?.checkNumerical();
    return module;
  } finally { budget?.release(owned); }
}
