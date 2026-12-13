export const B_GUARD_ABI_VERSION = 1;

const functions = [
  'b_guard_abi_version', 'b_guard_input', 'b_guard_solve', 'b_guard_output', 'b_guard_reset',
  'b_guard_heap_live', 'b_guard_heap_peak', 'b_guard_allocation_denied', 'b_guard_heap_limit', 'b_guard_reset_heap_peak',
];

export function assertBGuardModule(module: WebAssembly.Module): void {
  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 1 || imports[0]?.module !== 'b_guard' || imports[0].name !== 'now_ms' || imports[0].kind !== 'function')
    throw new Error('b_guard_wasm_import_contract');
  const exports = new Map(WebAssembly.Module.exports(module).map(item => [item.name, item.kind]));
  if (exports.size !== functions.length + 1 || exports.get('memory') !== 'memory' ||
      functions.some(name => exports.get(name) !== 'function'))
    throw new Error('b_guard_wasm_export_contract');
}
