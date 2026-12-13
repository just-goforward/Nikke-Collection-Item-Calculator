import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test as nodeTest } from 'node:test';
import { fromWire, q, toWire, type Q } from '../../shared/certifiedRational.ts';
import { buildCertifiedSupplySnapshot, certifiedCohortWeights } from '../../shared/certifiedSupply.ts';
import { gameDayKey } from '../../shared/gameDay.ts';
import { encode } from '../certified/game.ts';
import type { CertifiedEvidenceBudget, Triple } from '../certified/types.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { rationalBound } from '../serviceH14/numeric.ts';
import type { Bound, JointSource } from '../serviceH14/types.ts';
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from './profile.ts';
import type { BGuardCurrent, BGuardH14Date, BGuardInput, BGuardOutput, BGuardRequest } from './types.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;

// Node strips test types but cannot strip the production graph's parameter properties.
const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from '../../shared/certifiedForecastIdentity.ts';
    export * from './h14Probability.ts';
    export * from './binding.ts';
    export * from './controller.ts';
    export * from '../certified/budget.ts';
    export * from '../certified/wasmBackend.ts';
    export * from '../serviceH14/fusedEndpoint.ts';
    export * from '../serviceH14/sourcePlan.ts';
    export * from '../serviceH14/source.ts';
    export * from '../serviceH14/loader.ts';
    export * from '../serviceH14/workBudget.ts';
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false,
  footer: { js: '//# sourceURL=b-guard-probability.mjs' },
});
const {
  createCertifiedForecastIdentity, aggregateBGuardH14Probability, bGuardCurrentDate, classifyProbabilityOnlyH14, classifyProbabilityPrefixH14,
  computeWBound, assertBGuardOutput, runBGuardRequest, CertifiedLimit, WorkBudget, WasmKernel,
  createFusedEndpointSolver, prepareJointSourcePlan, openJointSource, loadServiceH14Module, SERVICE_H14_NATIVE_PIN, ServiceH14WorkBudget,
}: typeof import('../../shared/certifiedForecastIdentity.ts') & typeof import('./h14Probability.ts') & typeof import('./binding.ts') & typeof import('./controller.ts')
  & typeof import('../certified/budget.ts') & typeof import('../certified/wasmBackend.ts')
  & typeof import('../serviceH14/fusedEndpoint.ts') & typeof import('../serviceH14/sourcePlan.ts')
  & typeof import('../serviceH14/source.ts') & typeof import('../serviceH14/loader.ts') & typeof import('../serviceH14/workBudget.ts') =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString('base64')}`);

const zero = toWire(q(0)), one = toWire(q(1)), ten = toWire(q(10));
function curve(p0: Q, ...future: (Q | Bound)[]) {
  const current: BGuardCurrent = {
    status: 'use_certified', kit: 'blue', optimalActionMask: 1, uses: 1, pieces: 10,
    certification: 'b_guard_exact_rational_v1', h7Applied: false,
    value: {
      successP: toWire(p0), expectedTotalConsumptionC: ten, depletionRiskD: one,
      expectedConsumed: [ten, zero, zero], depletionByColor: [one, zero, zero],
      display: { successP: Number(p0.n) / Number(p0.d), expectedTotalConsumptionC: 10, depletionRiskD: 1 },
    },
  };
  const d0 = bGuardCurrentDate(current, p0, 'd0');
  const records: BGuardH14Date[] = [d0];
  for (let day = 1; day <= 14; day++) {
    const value = future[Math.min(day, future.length) - 1]!;
    const exact = 'n' in value ? value : undefined;
    const p = 'n' in value ? rationalBound(value) : value;
    records.push({
      day, prefixKey: `d${day}`, equalityKey: null, p, w: computeWBound(p, p0, day, exact),
      risk: { ...d0.risk, meanSuccessP: p }, ...(exact ? { exactP: toWire(exact) } : {}),
    });
  }
  return { records, current, decision: classifyProbabilityOnlyH14(records, current, null) };
}

test('exact W1 = 1/200 does not become a wait through binary64 subtraction', () => {
  const { decision, records } = curve(q(1, 4), q(103, 400));
  assert.equal(records[1]!.w.estimate, 1 / 200);
  assert.equal(decision.status, 'use_now');
  assert.equal(decision.waitCertified, false);
});

test('exact W1 = W2 = 11/2000 selects the earlier day even when floats favor D2', () => {
  const { decision, records } = curve(q(1, 4), q(129, 500), q(521, 2000));
  assert.deepEqual(records.slice(1, 3).map(r => r.w.estimate), [11 / 2000, 11 / 2000]);
  assert.equal(decision.status, 'wait');
  assert.equal(decision.day, 1);
  assert.deepEqual(decision.candidateDays, [1]);
});

test('attainment at D14 is not selection when W14 exactly equals the threshold', () => {
  const { decision, records } = curve(q(24, 25), ...Array<Q>(13).fill(q(24, 25)), q(1));
  assert.equal(records[14]!.w.estimate, 1 / 200);
  assert.equal(decision.status, 'use_now');
  assert.equal(decision.day, null);
});

test('a probability interval crossing the threshold certifies neither action', () => {
  const { decision } = curve(q(1, 4), { lower: 0.257499, estimate: 0.2575, upper: 0.257501 });
  assert.equal(decision.status, 'unresolved');
  assert.equal(decision.waitCertified, false);
  assert.equal(decision.reason, 'threshold_unresolved');
  assert.equal(decision.day, null);
});

test('overlapping argmax intervals certify a wait but not the day', () => {
  const { decision } = curve(q(1, 4), { lower: 0.25799, estimate: 0.258, upper: 0.25801 },
    { lower: 0.26049, estimate: 0.2605, upper: 0.26051 });
  assert.equal(decision.status, 'unresolved');
  assert.equal(decision.waitCertified, true);
  assert.equal(decision.reason, 'argmax_day_unresolved');
  assert.equal(decision.day, null);
  assert.deepEqual(decision.candidateDays, [1, 2]);
});

test('preserve Current with no material gain over H14 returns no_action, not use_now', () => {
  const preserve: BGuardCurrent = {
    status: 'preserve', kit: null, optimalActionMask: 0, uses: 0, pieces: 0,
    certification: 'b_guard_exact_rational_v1', h7Applied: false,
    value: {
      successP: { numerator: '0', denominator: '1' },
      expectedTotalConsumptionC: { numerator: '0', denominator: '1' },
      depletionRiskD: { numerator: '0', denominator: '1' },
      expectedConsumed: [{ numerator: '0', denominator: '1' }, { numerator: '0', denominator: '1' }, { numerator: '0', denominator: '1' }],
      depletionByColor: [{ numerator: '0', denominator: '1' }, { numerator: '0', denominator: '1' }, { numerator: '0', denominator: '1' }],
      display: { successP: 0, expectedTotalConsumptionC: 0, depletionRiskD: 0 },
    },
  };
  const zero = q(0);
  const records = [
    bGuardCurrentDate(preserve, zero, 'd0'),
    ...Array.from({ length: 14 }, (_, i) => {
      const day = i + 1;
      const p = { estimate: 0, lower: 0, upper: 0 };
      const z = { estimate: 0, lower: 0, upper: 0 };
      const one = { estimate: 1, lower: 1, upper: 1 };
      return {
        day, prefixKey: `d${day}`, equalityKey: `point:0:0,0,0`, p, w: computeWBound(p, zero, day, zero),
        exactP: { numerator: '0', denominator: '1' },
        risk: { meanSuccessP: p, insufficientGainMass: one, noFurtherWaitCertifiedMass: z, renewedWaitUpperBound: one },
      };
    }),
  ];
  const decision = classifyProbabilityOnlyH14(records, preserve, null);
  assert.equal(decision.status, 'no_action');
  assert.equal(decision.day, null);
  assert.equal(decision.waitCertified, false);
});

for (const wait of [true, false]) {
  test(`D3 prefix ${wait ? 'witnesses wait only locally' : 'cannot certify use_now'}`, () => {
    const { records, current } = curve(q(1, 4), wait ? q(129, 500) : q(103, 400));
    const partial = records.slice(0, 4);
    const prefix = classifyProbabilityPrefixH14(partial, current, 'managed_payload_ceiling');
    assert.equal(prefix?.scope, 'prefix-only');
    assert.equal(prefix.horizon, 3);
    assert.equal(prefix.waitCertifiedOnPrefix, wait);
    assert.equal(prefix.status, wait ? 'wait_witnessed_on_prefix' : 'incomplete_cannot_certify_use_now');
    assert.equal(classifyProbabilityOnlyH14(partial, current, null).status, 'unavailable');
    assert.equal(classifyProbabilityPrefixH14(partial, current, 'b_guard_wasm_allocation_trap'), undefined);
  });
}

const asOf = '2026-09-30T08:00:00.000Z';
const base = buildCertifiedSupplySnapshot({
  asOf, revision: 'integer-days', sourceHash: 'a'.repeat(64), soloPeriods: [], collaborationPeriods: [], sourceStatus: 'healthy',
});
const loaders = {
  readBGuardWasmBytes: () => readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)),
  readH14WasmBytes: () => readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`),
};
type Arrival = [hours: number, bluePieces: number];
async function scenario(stock: Triple, arrivals: Arrival[], level = 14) {
  const input: BGuardInput = {
    grade: 'SR', level, exp: 0, stock, asOf,
    snapshot: {
      ...base, version: 'certified-daily-v2', warnings: [], soloRounds: [],
      rules: [{ id: 'daily', effectiveFrom: base.coverage.from, effectiveUntil: null, provenance: [],
        dispatch: [{ lawId: 'deterministic:1,1,1', count: 1 }], normalShop: [], collaborationShop: [], soloDays: [] }],
      events: arrivals.map(([hours, blue]) => {
        const at = Date.parse(asOf) + hours * 3_600_000, gameDate = gameDayKey(at);
        return { id: `dispatch:${gameDate}`, gameDate, at: new Date(at).toISOString(), ruleId: 'daily',
          status: 'confirmed', kind: 'dispatch', refs: [{ lawId: `deterministic:${blue},0,0`, count: 1 }] };
      }),
    },
  };
  const forecastIdentity = await createCertifiedForecastIdentity(input.snapshot);
  const inputSha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const priors = certifiedCohortWeights(undefined, input.snapshot.version);
  const sid = encode(input.grade, level, 0);
  const budget = new WorkBudget({}, performance.now());
  const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, budget);
  const admission: ServiceH14Admission = {
    priors, forecastIdentity, inputSha256, plan, retainedBytes: budget.managedPayloadBytes, release() {},
  };
  const request: BGuardRequest = {
    type: 'calculate', id: 1, generation: 1, sessionId: 'integer', input, inputSha256, forecastIdentity,
    profile: B_GUARD_PROFILE, deadlineAt: Date.now() + 15_000,
  };
  let checkpoint: BGuardOutput | undefined;
  const output = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()),
    value => { checkpoint = value; }, loaders);
  assert.equal(output.status, 'complete', output.reason ?? 'incomplete H14');
  assert.ok(checkpoint);
  return { request, admission, output, checkpoint };
}

test('12-hour arrival pays a full day: the small SR14 gain stays below threshold', async () => {
  const { output } = await scenario([30, 40, 0], [[12, 10]]);
  assert.deepEqual(output.records[0]!.exactP, toWire(q(149326711, 160000000)));
  assert.deepEqual(output.records[1]!.exactP, toWire(q(1503940399, 1600000000)));
  assert.equal(output.records[1]!.w.estimate, 0.004170805625);
  assert.equal(output.decision.status, 'use_now');
});

test('12-hour arrival makes a second blue use available on D1, W1 = 7/80', async () => {
  const { output } = await scenario([10, 0, 0], [[12, 10]]);
  assert.deepEqual(output.records.slice(0, 2).map(r => r.exactP), [toWire(q(1, 10)), toWire(q(19, 100))]);
  assert.equal(output.records[1]!.w.estimate, 7 / 80);
  assert.equal(output.decision.status, 'wait');
  assert.equal(output.decision.day, 1);
});

test('D1 keeps one raw piece for the nine-piece receipt at the D2 cutoff', async () => {
  const { output } = await scenario([10, 0, 0], [[24, 1], [48, 9]]);
  assert.deepEqual(output.records.slice(0, 3).map(r => r.exactP),
    [toWire(q(1, 10)), toWire(q(1, 10)), toWire(q(19, 100))]);
  assert.equal(output.decision.status, 'wait');
  assert.equal(output.decision.day, 2);
});

test('preserve at zero inventory still permits a certified D1 wait', async () => {
  const { output } = await scenario([0, 0, 0], [[24, 10]]);
  assert.equal(output.current?.status, 'preserve');
  assert.deepEqual(output.records.slice(0, 2).map(r => r.exactP), [zero, toWire(q(1, 10))]);
  assert.equal(output.decision.status, 'wait');
  assert.equal(output.decision.day, 1);
});

test('terminal SR15 has no action even with future arrivals', async () => {
  const { output } = await scenario([10, 0, 0], [[24, 10]], 15);
  assert.equal(output.current?.status, 'complete');
  assert.equal(output.decision.status, 'no_action');
});

async function stream(failure: 'ack' | 'binding') {
  const { request: { input }, admission: { priors, plan }, checkpoint } = await scenario([10, 0, 0], [[24, 10]]);
  const { sid } = plan, current = checkpoint.current!, p0 = fromWire(current.value.successP);
  const budget = new ServiceH14WorkBudget(input, {}, performance.now());
  const kernel = new WasmKernel(await loadServiceH14Module(loaders.readH14WasmBytes), budget);
  const pricing = kernel.prepare(input, sid, priors);
  kernel.initialize(pricing.weights.map(fromWire) as [Q, Q, Q]);
  kernel.current(sid, input);
  const endpoints = createFusedEndpointSolver(kernel, sid, plan.maxUnits);
  const source = openJointSource(kernel, plan);
  const baseline = budget.managedPayloadBytes;
  let acknowledged = 0, committed = 0;
  const interrupted: JointSource = {
    ...source,
    read(consume) {
      if (failure === 'binding' && acknowledged === 1) {
        consume({ kind: 'error', lastAckedDay: 2, reason: 'joint_source_work_limit' });
        return 'done';
      }
      return source.read(event => {
        const before = budget.managedPayloadBytes;
        consume(event);
        if (event.kind === 'date_begin' && event.day === 1) committed = budget.managedPayloadBytes - before;
      });
    },
    ackDate(day) {
      if (day === 2) throw new CertifiedLimit('joint_source_work_limit');
      source.ackDate(day);
      acknowledged = day;
    },
  };
  try {
    const result = aggregateBGuardH14Probability({ sid, current, p0, budget, endpoints, plan }, interrupted, checkpoint.records);
    assert.equal(acknowledged, 1);
    assert.ok(committed > 0);
    assert.equal(budget.managedPayloadBytes, baseline + committed, 'only D1 can retain a date reservation');
    return result;
  } finally {
    source.dispose();
    endpoints.dispose();
    kernel.finishSourceRequest();
    kernel.dispose();
  }
}

test('failed D2 ACK rolls back only D2, releasing its workspace without promoting D1', async () => {
  const result = await stream('ack');
  assert.deepEqual(result.records.map(r => r.day), [0, 1]);
  assert.equal(result.sourceCertificate?.completedThrough, 1);
  assert.equal(result.reason, 'joint_source_work_limit');
  assert.equal(result.decision.status, 'unavailable');
  assert.equal(result.prefixDecision?.horizon, 1);
});

test('source failure cannot attest an unacknowledged day', async () => {
  await assert.rejects(stream('binding'), /b_guard_source_ack_binding/);
});

const valid = await scenario([10, 0, 0], [[12, 10]]);
function audit(output: BGuardOutput, mode: 'current' | 'final', budget: CertifiedEvidenceBudget = new WorkBudget({}, performance.now())) {
  assertBGuardOutput(output, { ...valid.request, deadlineAt: Date.now() + 15_000 }, valid.admission, mode, budget);
}

test('both the Current and the final response bind to the same certified D0', () => {
  audit(valid.checkpoint, 'current');
  audit(valid.output, 'final');
});

const corruptions: [string, (output: BGuardOutput) => void, RegExp][] = [
  ['D0 risk', o => { o.records[0]!.risk.insufficientGainMass = rationalBound(q(0)); }, /binding_current_d0/],
  ['missing D0', o => { o.records.shift(); }, /binding_current_d0/],
  ['risk from a different day', o => { o.records[1]!.risk = o.records[0]!.risk; }, /binding_risk/],
  ['date prefix', o => { o.records[2]!.prefixKey = o.records[1]!.prefixKey; }, /binding_date/],
  ['W', o => { o.records[1]!.w.estimate = 0; }, /binding_w/],
  ['risk mean', o => { o.records[1]!.risk.meanSuccessP = rationalBound(q(1)); }, /binding_risk/],
  ['renewed wait', o => { o.records[1]!.risk.renewedWaitUpperBound = rationalBound(q(0)); }, /binding_risk/],
  ['profile hash', o => { o.profile.bGuardWasmHash = '0'.repeat(64); }, /binding_contract/],
  ['H7', o => { Object.assign(o.current!, { h7Applied: true }); }, /binding_current_status/],
  ['unusable purple depletion', o => { o.current!.value.depletionByColor[1] = one; }, /binding_current_depletion/],
  ['depletion sum below risk', o => { o.current!.value.depletionByColor[0] = zero; }, /binding_current_algebra/],
  ['consumption sum', o => { o.current!.value.expectedTotalConsumptionC = one; }, /binding_current_algebra/],
  ['unreduced WireQ', o => { o.current!.value.successP = { numerator: '2', denominator: '20' }; }, /rational_canonical/],
];
for (const key of ['b', 'c', 'batchEvidence']) {
  corruptions.push([`fixed-price ${key}`, o => { Object.assign(o.records[1]!, { [key]: {} }); }, /binding_key/]);
}
for (const [name, mutate, error] of corruptions) {
  test(`output audit rejects ${name}`, () => {
    const forged = structuredClone(valid.output);
    mutate(forged);
    assert.throws(() => audit(forged, 'final'), error);
  });
}

for (const mode of ['current', 'final'] as const) {
  test(`prefix evidence cannot be attached to ${mode === 'current' ? 'a checkpoint' : 'a non-prefix stop'}`, () => {
    const output = structuredClone(mode === 'current' ? valid.checkpoint : valid.output);
    const prefix = classifyProbabilityPrefixH14(valid.output.records.slice(0, 4), output.current, 'managed_payload_ceiling');
    assert.ok(prefix);
    if (mode === 'final') {
      output.status = 'incomplete';
      output.reason = 'b_guard_wasm_allocation_trap';
      output.decision = classifyProbabilityOnlyH14(output.records, output.current, output.reason);
    }
    audit(output, mode);
    output.prefixDecision = prefix;
    assert.throws(() => audit(output, mode), mode === 'current' ? /binding_current_mode/ : /binding_prefix_decision/);
  });
}

test('a refused audit reservation never releases unowned scratch or nested certificate bytes', () => {
  let attempts = 0;
  audit(valid.output, 'final', { check() {}, reserve() { attempts++; }, release() {} });
  assert.ok(attempts > 1);
  for (let failAt = 1; failAt <= attempts; failAt++) {
    let calls = 0, held = 0;
    const refused = new Error('audit refusal');
    assert.throws(() => audit(valid.output, 'final', {
      check() {},
      reserve(bytes) {
        if (++calls === failAt) throw refused;
        held += bytes;
      },
      release(bytes) {
        assert.ok(bytes > 0 && bytes <= held);
        held -= bytes;
      },
    }), error => error === refused);
    assert.equal(held, 0);
  }
});
