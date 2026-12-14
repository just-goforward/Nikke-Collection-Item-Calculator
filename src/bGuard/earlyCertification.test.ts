import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test as nodeTest } from 'node:test';
import { fromWire, type Q } from '../../shared/certifiedRational.ts';
import {
  buildCertifiedSupplySnapshot, certifiedCohortWeights, isCertifiedEventClaimable, type CertifiedSupplySnapshot,
} from '../../shared/certifiedSupply.ts';
import { gameDayKey } from '../../shared/gameDay.ts';
import { encode } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from './profile.ts';
import type { BGuardFuturePBound, BGuardInput, BGuardRequest } from './types.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;

const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from '../../shared/certifiedForecastIdentity.ts';
    export * from './earlyCertification.ts';
    export * from './h14Probability.ts';
    export * from './binding.ts';
    export * from './controller.ts';
    export * from '../certified/budget.ts';
    export * from '../certified/wasmBackend.ts';
    export * from '../serviceH14/fusedEndpoint.ts';
    export * from '../serviceH14/numeric.ts';
    export * from '../serviceH14/sourcePlan.ts';
    export * from '../serviceH14/source.ts';
    export * from '../serviceH14/loader.ts';
    export * from '../serviceH14/workBudget.ts';
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false,
  footer: { js: '//# sourceURL=b-guard-early-certification.mjs' },
});
const {
  createCertifiedForecastIdentity, compute1DMarginalBounds,
  assertBGuardOutput, runBGuardRequest, WorkBudget, WasmKernel, createFusedEndpointSolver, withEndpointBatch,
  down, up, prepareJointSourcePlan, openJointSource, loadServiceH14Module, SERVICE_H14_NATIVE_PIN, ServiceH14WorkBudget,
}: typeof import('../../shared/certifiedForecastIdentity.ts') & typeof import('./earlyCertification.ts')
  & typeof import('./h14Probability.ts') & typeof import('./binding.ts') & typeof import('./controller.ts')
  & typeof import('../certified/budget.ts') & typeof import('../certified/wasmBackend.ts')
  & typeof import('../serviceH14/fusedEndpoint.ts') & typeof import('../serviceH14/numeric.ts') & typeof import('../serviceH14/sourcePlan.ts')
  & typeof import('../serviceH14/source.ts') & typeof import('../serviceH14/loader.ts') & typeof import('../serviceH14/workBudget.ts') =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString('base64')}`);

const loaders = {
  readBGuardWasmBytes: () => readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)),
  readH14WasmBytes: () => readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`),
};

const asOf = '2026-10-13T08:00:00.000Z';

function buildSnapshot(soloDays: number): CertifiedSupplySnapshot {
  const soloPeriods = soloDays > 0
    ? [{
        effectiveFrom: '2026-10-13T03:00:00.000Z',
        effectiveUntil: new Date(Date.parse('2026-10-13T03:00:00.000Z') + soloDays * 86_400_000).toISOString(),
        scheduleStatus: 'confirmed' as const,
      }]
    : [];
  const snapshot = buildCertifiedSupplySnapshot({
    asOf, revision: `early-solo-${soloDays}d`, sourceHash: 'e'.repeat(64),
    soloPeriods, collaborationPeriods: [], sourceStatus: 'healthy',
  });
  return { ...snapshot, warnings: [] };
}

async function runCase(grade: 'R' | 'SR', level: number, stock: Triple, snapshot: CertifiedSupplySnapshot) {
  const input: BGuardInput = {
    grade, level, exp: 0, stock, asOf: snapshot.asOf, snapshot,
    receivedEventIds: snapshot.events.filter(e => isCertifiedEventClaimable(snapshot, e, snapshot.asOf)).map(e => e.id),
    computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
  };
  const forecastIdentity = await createCertifiedForecastIdentity(input.snapshot);
  const inputSha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const priors = certifiedCohortWeights(undefined, input.snapshot.version);
  const sid = encode(grade, level, 0);
  const planBudget = new WorkBudget({}, performance.now());
  const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, planBudget);
  const admission: ServiceH14Admission = {
    priors, forecastIdentity, inputSha256, plan, retainedBytes: planBudget.managedPayloadBytes, release() {},
  };
  const request: BGuardRequest = {
    type: 'calculate', id: 1, generation: 1, sessionId: 'early-cert', input, inputSha256, forecastIdentity,
    profile: B_GUARD_PROFILE, deadlineAt: Date.now() + 30_000,
  };
  const output = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
  assertBGuardOutput(output, { ...request, deadlineAt: Date.now() + 30_000 }, admission, 'final', new WorkBudget({}, performance.now()));
  return { input, request, admission, output };
}

test('R0 [400, 250, 50] certifies use_now at D0 via p0_ceiling without loading H14 WASM', async () => {
  const { output } = await runCase('R', 0, [400, 250, 50], buildSnapshot(2));
  assert.equal(output.status, 'complete');
  assert.equal(output.decision.status, 'use_now');
  assert.equal(output.decision.horizon, 14);
  assert.equal(output.records.length, 1);
  assert.equal(output.earlyCertification?.kind, 'p0_ceiling');
  assert.equal(output.earlyCertification.certifiedThrough, 0);
  assert.equal(output.diagnostics['h14Loaded'], false);
  assert.equal(output.diagnostics['h14WasmLinearBytes'], 0);
});

test('zero_gain_support and unreachable_support certify at D0 without loading H14 WASM', async () => {
  const emptyBase = buildCertifiedSupplySnapshot({
    asOf, revision: 'no-events', sourceHash: 'f'.repeat(64), soloPeriods: [], collaborationPeriods: [], sourceStatus: 'healthy',
  });
  const noFuture: CertifiedSupplySnapshot = {
    ...emptyBase, version: 'certified-daily-v2', warnings: [], soloRounds: [], events: [],
    rules: [{ id: 'daily', effectiveFrom: emptyBase.coverage.from, effectiveUntil: null, provenance: [],
      dispatch: [{ lawId: 'deterministic:1,1,1', count: 1 }], normalShop: [], collaborationShop: [], soloDays: [] }],
  };

  const zeroGain = await runCase('SR', 14, [10, 0, 0], noFuture);
  assert.equal(zeroGain.output.status, 'complete');
  assert.equal(zeroGain.output.decision.status, 'use_now');
  assert.equal(zeroGain.output.earlyCertification?.kind, 'zero_gain_support');
  assert.equal(zeroGain.output.diagnostics['h14Loaded'], false);

  const tinyAt = Date.parse(asOf) + 24 * 3_600_000;
  const unreachableSnap: CertifiedSupplySnapshot = {
    ...noFuture,
    events: [{
      id: `dispatch:${gameDayKey(tinyAt)}`, gameDate: gameDayKey(tinyAt), at: new Date(tinyAt).toISOString(),
      ruleId: noFuture.rules[0]!.id, status: 'confirmed', kind: 'dispatch',
      refs: [{ lawId: 'deterministic:10,0,0', count: 1 }],
    }],
  };
  const unreachable = await runCase('R', 0, [0, 0, 0], unreachableSnap);
  assert.equal(unreachable.output.status, 'complete');
  assert.equal(unreachable.output.decision.status, 'no_action');
  assert.equal(unreachable.output.earlyCertification?.kind, 'unreachable_support');
  assert.equal(unreachable.output.diagnostics['h14Loaded'], false);
});

test('R10 [350, 200, 40] on quiet schedule certifies use_now at D0 via schedule-aware 1D marginal envelope', async () => {
  const { output } = await runCase('R', 10, [350, 200, 40], buildSnapshot(0));
  assert.equal(output.status, 'complete');
  assert.equal(output.decision.status, 'use_now');
  assert.equal(output.decision.horizon, 14);
  assert.equal(output.records.length, 1);
  assert.equal(output.earlyCertification?.kind, 'marginal_1d_envelope');
  assert.equal(output.earlyCertification.certifiedThrough, 0);
  assert.equal(output.diagnostics['h14Loaded'], false);
});

test('R0 [350, 200, 40] with active solo raid stops early with certified wait before D14', async () => {
  const { output } = await runCase('R', 0, [350, 200, 40], buildSnapshot(2));
  assert.equal(output.status, 'complete');
  assert.equal(output.decision.status, 'wait');
  assert.equal(output.decision.horizon, 14);
  assert.ok(output.decision.day !== null && output.decision.day >= 1 && output.decision.day <= 6);
  assert.ok(output.records.length < 15, `expected early stop, got ${output.records.length} records`);
  assert.ok(
    output.earlyCertification?.kind === 'online_tail_bound' || output.earlyCertification?.kind === 'marginal_1d_envelope',
    `unexpected kind: ${output.earlyCertification?.kind}`,
  );
});

const soundnessCases: { grade: 'R' | 'SR'; level: number; stock: Triple; soloDays: number }[] = [
  { grade: 'SR', level: 14, stock: [10, 0, 0], soloDays: 0 },
  { grade: 'SR', level: 14, stock: [30, 10, 0], soloDays: 2 },
  { grade: 'SR', level: 10, stock: [100, 50, 10], soloDays: 0 },
  { grade: 'R', level: 10, stock: [150, 80, 20], soloDays: 2 },
];
const sharedH14Module = await loadServiceH14Module(loaders.readH14WasmBytes);
for (const tc of soundnessCases) {
  test(`1D marginal Union Bound encloses exact H14 probabilities for ${tc.grade}${tc.level} solo=${tc.soloDays}d`, async () => {
    const snap = buildSnapshot(tc.soloDays);
    const input: BGuardInput = {
      grade: tc.grade, level: tc.level, exp: 0, stock: tc.stock, asOf: snap.asOf, snapshot: snap,
      receivedEventIds: snap.events.filter(e => isCertifiedEventClaimable(snap, e, snap.asOf)).map(e => e.id),
      computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
    };
    const forecastIdentity = await createCertifiedForecastIdentity(input.snapshot);
    const priors = certifiedCohortWeights(undefined, input.snapshot.version);
    const sid = encode(tc.grade, tc.level, 0);
    const planBudget = new WorkBudget({}, performance.now());
    const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, planBudget);
    const budget = new ServiceH14WorkBudget(input, {}, performance.now());
    const kernel = new WasmKernel(sharedH14Module, budget);
    try {
      const pricing = kernel.prepare(input, sid, priors);
      kernel.initialize(pricing.weights.map(fromWire) as [Q, Q, Q]);
      const exactCurrent = kernel.current(sid, input);
      const p0 = fromWire(exactCurrent.value.successP);
      const bounds: BGuardFuturePBound[] | null = compute1DMarginalBounds(plan, priors, sid, p0, new WorkBudget({}, performance.now()));
      assert.ok(bounds && bounds.length === 14);
      const endpoints = createFusedEndpointSolver(kernel, sid, plan.maxUnits);
      const source = openJointSource(kernel, plan);
      try {
        // Consume every H14 date D1..D14 directly (no early stop) so all 14 bounds are verified.
        let currentDay = 0;
        let expectedRows = 0;
        let pLo = 0;
        let pHi = 0;
        let checkedDays = 0;
        let done = false;
        while (!done) {
          const read = source.read((event) => {
            if (event.kind === 'done') {
              done = true;
              return;
            }
            if (event.kind === 'date_begin') {
              currentDay = event.day;
              return;
            }
            if (event.kind === 'mixture_begin') {
              expectedRows = event.rowCount;
              pLo = 0;
              pHi = 0;
              return;
            }
            if (event.kind === 'rows') {
              const units = event.rows.map((r) => r.units);
              const masses = event.rows.map((r) => r.mass);
              withEndpointBatch(endpoints, units, (rows) => {
                for (let i = 0; i < rows.length; i++) {
                  const p = rows[i]!.p;
                  const w = masses[i]!;
                  pLo = down(pLo + down(w * p.lower));
                  pHi = up(pHi + up(w * p.upper));
                }
              });
              return;
            }
            if (event.kind === 'date_end') {
              const nu = up((8 * expectedRows + 64) * 2 ** -53);
              const gamma = up(nu / down(1 - nu));
              const slack = up(up(plan.dates[currentDay]!.sourceL1Upper + gamma));
              const exactLo = Math.max(0, down(pLo - slack));
              const exactHi = Math.min(1, up(pHi + slack));
              const bound: BGuardFuturePBound = bounds[currentDay - 1]!;
              assert.equal(bound.day, currentDay);
              assert.ok(bound.lower <= exactHi, `lower bound violated at ${tc.grade}${tc.level} D${currentDay}: ${bound.lower} > ${exactHi}`);
              assert.ok(bound.upper >= exactLo, `upper bound violated at ${tc.grade}${tc.level} D${currentDay}: ${bound.upper} < ${exactLo}`);
              checkedDays++;
              source.ackDate(currentDay);
            }
          });
          if (read === 'done' && !done) throw new Error('unexpected_eof');
        }
        assert.equal(checkedDays, 14, `expected all 14 days checked for ${tc.grade}${tc.level}, got ${checkedDays}`);
      } finally {
        source.dispose();
        endpoints.dispose();
      }
    } finally {
      kernel.finishSourceRequest();
      kernel.dispose();
    }
  });
}

test('compute1DMarginalBounds releases attempted budget reservations when reserve refuses', async () => {
  const snap = buildSnapshot(0);
  const input: BGuardInput = {
    grade: 'R', level: 10, exp: 0, stock: [350, 200, 40], asOf, snapshot: snap,
    receivedEventIds: snap.events.filter(e => isCertifiedEventClaimable(snap, e, asOf)).map(e => e.id),
    computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
  };
  const fi = await createCertifiedForecastIdentity(input.snapshot);
  const priors = certifiedCohortWeights(undefined, input.snapshot.version);
  const sid = encode('R', 10, 0);
  const plan = await prepareJointSourcePlan(input, fi, sid, priors, new WorkBudget({}, performance.now()));
  // Case 1: refuse on initial marginal workspace reserve (512 KiB).
  const tight1 = new WorkBudget({ maxManagedPayloadBytes: 256 * 1024 }, performance.now());
  assert.throws(() => compute1DMarginalBounds(plan, priors, sid, { n: 0n, d: 1n }, tight1), /managed_payload_ceiling/);
  assert.equal(tight1.managedPayloadBytes, 0);
  // Case 2: pass workspace reserve (512 KiB), refuse on DP grid reserve.
  const tight2 = new WorkBudget({ maxManagedPayloadBytes: 768 * 1024 }, performance.now());
  assert.throws(() => compute1DMarginalBounds(plan, priors, sid, { n: 0n, d: 1n }, tight2), /managed_payload_ceiling/);
  assert.equal(tight2.managedPayloadBytes, 0);
});
