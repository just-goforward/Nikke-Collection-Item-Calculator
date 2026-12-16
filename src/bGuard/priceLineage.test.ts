import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test as nodeTest } from 'node:test';
import { q, toWire } from '../../shared/certifiedRational.ts';
import { isCertifiedEventClaimable } from '../../shared/certifiedSupply.ts';
import type { Triple } from '../certified/types.ts';
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from './profile.ts';
import { B_GUARD_NUMERICAL_CONTRACT, type BGuardInput, type BGuardOutput } from './types.ts';
import type { BGuardWasmRequest } from './wasmBackend.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;
const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from './priceLineage.ts';
    export * from './loader.ts';
    export * from './wasmBackend.ts';
    export { bGuardClaimRequired } from './binding.ts';
    export { priceSeal } from '../serviceH14/priceChain.ts';
    export { admitServiceH14Input } from '../serviceH14/admission.ts';
    export { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
    export * from '../certified/budget.ts';
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false, footer: { js: '//# sourceURL=b-guard-lineage.mjs' },
});
const {
  auditedBGuardPriceParent, assertBGuardPriceChild, bGuardPriceSeal, sameBGuardPriceScope, priceSeal,
  bGuardClaimRequired, admitServiceH14Input, certifiedWorkerFixture, CertifiedLimit, WorkBudget,
  loadBGuardModule, solveBGuardWasm, createBGuardWarmSession,
}: typeof import('./priceLineage.ts') & typeof import('./loader.ts') & typeof import('./wasmBackend.ts')
  & typeof import('./binding.ts') & typeof import('../serviceH14/priceChain.ts') & typeof import('../serviceH14/admission.ts')
  & typeof import('../certifiedRuntime/integrationFixture.ts') & typeof import('../certified/budget.ts') =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString('base64')}`);

const wasm = await loadBGuardModule(() => readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)));
const wire = (n: number, d = 1) => toWire(q(n, d));
const unit = wire(1), zero = wire(0);
const budget = () => new WorkBudget({}, performance.now());
function native(stock: Triple, exp = 0): BGuardWasmRequest {
  return { model: 'B-Guard', grade: 'SR', level: 14, stock, exp, rates: [unit, unit, unit] };
}
const cold = (input: BGuardWasmRequest) => solveBGuardWasm(wasm, input, budget()).current;
const original = native([150, 0, 0]);
const fixture = await certifiedWorkerFixture();
const admission = await admitServiceH14Input(fixture, () => {}, () => {});
const claimable = fixture.snapshot.events.filter(e => isCertifiedEventClaimable(fixture.snapshot, e)).map(e => e.id);
const future = fixture.snapshot.events.find(e => Date.parse(e.at) > Date.parse(fixture.asOf))!;
const [a, b] = claimable;
assert.ok(a && b && future);
const { receivedEventIds: _received, ...unclaimed } = fixture;
const token = { statement: 'opaque authority', signature: crypto.randomUUID() };
const input: BGuardInput = {
  ...unclaimed, stock: original.stock, exp: 0, batchLimit: 10,
  forecastPublication: { pointer: token, artifact: { candidate: '', authorization: token } },
};
const output: BGuardOutput = {
  schemaVersion: 1, numericalContract: B_GUARD_NUMERICAL_CONTRACT, profile: B_GUARD_PROFILE,
  request: { id: 10, generation: 3, sessionId: 'price' }, current: cold(original), status: 'complete',
  inputSha256: admission.inputSha256, forecastIdentity: admission.forecastIdentity,
  elapsedMs: 0, records: [], reason: null, diagnostics: {},
  accuracy: { kind: 'deterministic-bound', confidence: null, maxProbabilityWidth: 0, maxRiskWidth: 0, practical: true, strict: true },
  decision: { status: 'use_now', day: null, waitCertified: false, candidateDays: [], maxW: null, horizon: 14, reason: null },
};
const parent = auditedBGuardPriceParent(input, output)!;
const key = crypto.randomUUID();
const seal = await bGuardPriceSeal(key, parent);
const next = { id: 11, generation: 4, sessionId: 'price' };
const child: BGuardInput = { ...input, stock: [50, 0, 0], exp: 2000, priceParent: seal, priceBasisStock: input.stock };

test('the A-engine seal cannot authorize even an identical physical B-Guard receipt', async () => {
  const other = await priceSeal(key, parent);
  assert.notEqual(other, seal);
  assert.throws(() => assertBGuardPriceChild({ ...child, priceParent: other }, next, parent, seal), /b_guard_price_lineage/);
});

test('a batch may finish normally at maxUses or on any earlier great success', () => {
  assert.equal(parent.maxUses, 10);
  assertBGuardPriceChild(child, next, parent, seal);
  for (let used = 1; used <= 10; used++) {
    assertBGuardPriceChild({ ...child, stock: [150 - 10 * used, 0, 0], level: 15, exp: 0 }, next, parent, seal);
  }
});

const invalid: [string, Partial<BGuardInput>, Partial<typeof next>][] = [
  ['zero uses', { stock: [150, 0, 0], exp: 0 }, {}],
  ['eleven uses in a ten-use batch', { stock: [40, 0, 0], exp: 2200 }, {}],
  ['early normal stop', { stock: [140, 0, 0], exp: 200 }, {}],
  ['fractional use', { stock: [51, 0, 0] }, {}],
  ['skipped request', {}, { id: 12 }],
  ['reused generation', {}, { generation: 3 }],
  ['session switch', {}, { sessionId: 'other' }],
  ['substituted basis', { priceBasisStock: [50, 0, 0] }, {}],
];
for (const [reason, state, request] of invalid) {
  test(`physical lineage rejects ${reason}`, () => {
    assert.throws(() => assertBGuardPriceChild({ ...child, ...state }, { ...next, ...request }, parent, seal),
      /b_guard_price_lineage/);
  });
}

test('a valid blue walk cannot also spend a purple kit', async () => {
  const mixed = { ...parent, stock: [150, 10, 0] as const, basis: [150, 10, 0] as const };
  const mixedSeal = await bGuardPriceSeal(key, mixed);
  const state = { ...child, priceParent: mixedSeal, priceBasisStock: mixed.basis };
  assertBGuardPriceChild({ ...state, stock: [50, 10, 0] }, next, mixed, mixedSeal);
  assert.throws(() => assertBGuardPriceChild(state, next, mixed, mixedSeal), /b_guard_price_lineage/);
});

test('a larger batch limit cannot inherit the old price scope', () => {
  assert.equal(sameBGuardPriceScope(child, parent), true);
  assert.equal(sameBGuardPriceScope({ ...child, batchLimit: 15 }, parent), false);
});

test('empty and reordered receipts normalize; adding a claim changes authority and starts a new basis', () => {
  assert.equal(sameBGuardPriceScope({ ...child, receivedEventIds: [] }, parent), true);
  const claimed = { ...input, receivedEventIds: [a, b] };
  const reordered = { ...claimed, receivedEventIds: [b, a] };
  const issued = auditedBGuardPriceParent(claimed, output)!;
  assert.equal(sameBGuardPriceScope(reordered, issued), true);
  assert.equal(auditedBGuardPriceParent(reordered, output)!.authority, issued.authority);
  const reward = { ...claimed, stock: child.stock, exp: child.exp };
  const rewardOutput: BGuardOutput = { ...output, current: cold(native(reward.stock, reward.exp)) };
  assert.equal(sameBGuardPriceScope(reward, parent), false);
  assert.deepEqual(auditedBGuardPriceParent(reward, rewardOutput)!.basis, child.stock);
});

test('a claim must consume a known, currently claimable ID exactly once', () => {
  const required = (receivedEventIds: string[]) => bGuardClaimRequired({ ...fixture, receivedEventIds }, admission, () => {});
  assert.equal(required([a]), true);
  assert.equal(required(claimable), false);
  for (const ids of [['unknown'], [a, a], [future.id]]) {
    assert.throws(() => required(ids), /b_guard_invalid_received_event_ids/);
  }
  admission.release();
});

const step1: BGuardWasmRequest = { ...native([10, 30, 20], 2300), batchLimit: 1, rates: [wire(30), wire(11), wire(1, 10)] };
const step2: BGuardWasmRequest = { ...step1, stock: [10, 20, 20], exp: 2800 };
test('a purple normal transition keeps the original price basis, changing kit and depletion risk', () => {
  const first = cold(step1);
  assert.equal(first.kit, 'purple');
  assert.equal(first.uses, 1);
  const inherited = cold({ ...step2, basis: step1.stock });
  assert.equal(inherited.kit, 'purple');
  assert.deepEqual(inherited.value.depletionRiskD, zero);
  const reset = cold({ ...step2, basis: step2.stock });
  assert.equal(reset.kit, 'blue');
  assert.deepEqual(reset.value.depletionRiskD, unit);
});

test('D excludes blue already below ten even though the original basis contained a use', () => {
  const state = { ...native([9, 20, 0]), basis: [19, 20, 0] as const };
  const close = cold({ ...state, exp: 2500 }).value;
  assert.deepEqual(close.depletionRiskD, zero);
  assert.deepEqual(close.depletionByColor, [zero, zero, zero]);
  const far = cold(state).value;
  assert.deepEqual(far.depletionRiskD, wire(11, 20));
  assert.deepEqual(far.depletionByColor, [zero, wire(11, 20), zero]);
});

for (const uses of [11, 12, 13, 14, 15]) {
  test(`a 15-use limit lets SR14 run ${uses} blue uses until the normal path completes`, () => {
    const current = cold({ ...native([150, 0, 0], 3000 - 200 * uses), batchLimit: 15 });
    assert.equal(current.kit, 'blue');
    assert.equal(current.uses, uses);
    assert.equal(current.pieces, uses * 10);
    assert.deepEqual(current.value.successP, unit);
  });
}

test('warm WASM equals cold across changing bases, rates, stocks and limits', () => {
  const warm = createBGuardWarmSession(wasm);
  try {
    for (const state of [step1, { ...step2, basis: step1.stock }, step2, original, { ...original, batchLimit: 15 }, step1]) {
      assert.deepEqual(warm.solve(state, budget()).current, cold(state));
    }
  } finally { warm.dispose(); }
});

test('post-solve refusal discards the poisoned instance before another warm solve', () => {
  const warm = createBGuardWarmSession(wasm);
  const expected = cold(step1);
  const Instance = WebAssembly.Instance;
  let created = 0;
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args) { created++; return Reflect.construct(target, args); },
  });
  try {
    warm.solve(step1, budget());
    const refused = budget();
    refused.setWasmPayload = bytes => { if (bytes > 0) throw new CertifiedLimit('managed_payload_ceiling'); };
    assert.throws(() => warm.solve(step2, refused), /managed_payload_ceiling/);
    assert.equal(created, 1);
    assert.equal(refused.managedPayloadBytes, 0);
    assert.deepEqual(warm.solve(step1, budget()).current, expected);
    assert.equal(created, 2);
  } finally {
    WebAssembly.Instance = Instance;
    warm.dispose();
  }
});

test('preserve with p0=0 and adaptive authorizes one-use conditional-progress lineage', async () => {
  const preserveInput: BGuardInput = { ...input, grade: 'R', level: 0, exp: 0, stock: [0, 0, 10], batchLimit: 15 };
  const preserveCurrent = cold({ model: 'B-Guard', grade: 'R', level: 0, exp: 0, stock: [0, 0, 10], rates: [unit, unit, unit], batchLimit: 15 });
  assert.equal(preserveCurrent.status, 'preserve');
  assert.equal(preserveCurrent.value.successP.numerator, '0');
  const basePreserveOut: BGuardOutput = { ...output, current: preserveCurrent };
  assert.equal(auditedBGuardPriceParent(preserveInput, basePreserveOut), undefined);
  const withAdaptive: BGuardOutput = {
    ...basePreserveOut,
    adaptive: {
      mathematical: 'unresolved', actionable: 'unresolved', firstKit: null, practicalFirstKit: null,
      practicalBatchUses: 0, nextDay: 1, nextAt: '2026-10-14T20:00:00.000Z', delta: { lower: -0.001, upper: 0.05 },
    },
  };
  const p = auditedBGuardPriceParent(preserveInput, withAdaptive)!;
  assert.ok(p);
  assert.equal(p.kit, 2);
  assert.equal(p.maxUses, 1);
  assert.equal(p.actionKind, 'conditional-progress');
  const s = await bGuardPriceSeal(key, p);
  // 1 yellow use at R0 has 100% great success -> R5 exp 0; normal R1 must be rejected.
  assertBGuardPriceChild({ ...preserveInput, level: 5, exp: 0, stock: [0, 0, 0], priceParent: s, priceBasisStock: p.basis }, next, p, s);
  assert.throws(
    () => assertBGuardPriceChild({ ...preserveInput, level: 1, exp: 0, stock: [0, 0, 0], priceParent: s, priceBasisStock: p.basis }, next, p, s),
    /b_guard_price_lineage/,
  );
});

test('adaptive proven kit overriding current.kit authorizes follow-up lineage on the shown kit', async () => {
  const mixedInput: BGuardInput = { ...input, grade: 'SR', level: 14, exp: 0, stock: [30, 20, 0], batchLimit: 15 };
  const cur = cold({ model: 'B-Guard', grade: 'SR', level: 14, exp: 0, stock: [30, 20, 0], rates: [unit, unit, unit], batchLimit: 15 });
  assert.equal(cur.status, 'use_certified');
  const altKit = cur.kit === 'blue' ? 'purple' : 'blue';
  const altIndex = altKit === 'blue' ? 0 : 1;
  const adaptiveOut: BGuardOutput = {
    ...output,
    current: cur,
    adaptive: {
      mathematical: 'use_now', actionable: 'no_material_wait', firstKit: altKit, practicalFirstKit: null,
      practicalBatchUses: 1, nextDay: 1, nextAt: '2026-10-14T20:00:00.000Z', delta: { lower: -0.002, upper: -0.001 },
    },
  };
  const p = auditedBGuardPriceParent(mixedInput, adaptiveOut)!;
  assert.ok(p);
  assert.equal(p.kit, altIndex);
  assert.equal(p.maxUses, 1);
  assert.equal(p.actionKind, 'strict');
  const s = await bGuardPriceSeal(key, p);
  const nextStock: Triple = [mixedInput.stock[0] - (altIndex === 0 ? 10 : 0), mixedInput.stock[1] - (altIndex === 1 ? 10 : 0), 0];
  assertBGuardPriceChild({ ...mixedInput, level: 15, exp: 0, stock: nextStock, priceParent: s, priceBasisStock: p.basis }, next, p, s);
  const wrongStock: Triple = [mixedInput.stock[0] - (altIndex === 0 ? 0 : 10), mixedInput.stock[1] - (altIndex === 1 ? 0 : 10), 0];
  assert.throws(
    () => assertBGuardPriceChild({ ...mixedInput, level: 15, exp: 0, stock: wrongStock, priceParent: s, priceBasisStock: p.basis }, next, p, s),
    /b_guard_price_lineage/,
  );
});
