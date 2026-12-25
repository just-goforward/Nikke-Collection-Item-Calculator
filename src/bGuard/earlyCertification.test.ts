import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test as nodeTest } from 'node:test';
import { fromWire } from '../../shared/certifiedRational.ts';
import {
  buildCertifiedSupplySnapshot, certifiedCohortWeights, isCertifiedEventClaimable, type CertifiedSupplySnapshot,
} from '../../shared/certifiedSupply.ts';
import { gameDayKey } from '../../shared/gameDay.ts';
import { encode } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import { prepareH14Fixture } from './h14TestFixture.ts';
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from './profile.ts';
import type { BGuardFuturePBound, BGuardInput, BGuardRequest } from './types.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;

const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from '../../shared/certifiedForecastIdentity.ts';
    export * from './adaptiveDecision.ts';
    export * from './earlyCertification.ts';
    export * from './h14Probability.ts';
    export * from './binding.ts';
    export * from './controller.ts';
    export * from '../certified/budget.ts';
    export * from './wasmBackend.ts';
    export * from './loader.ts';
    export * from '../serviceH14/fusedEndpoint.ts';
    export * from '../serviceH14/numeric.ts';
    export * from '../serviceH14/sourcePlan.ts';
    export * from '../serviceH14/workBudget.ts';
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false,
  footer: { js: '//# sourceURL=b-guard-early-certification.mjs' },
});
const {
  createCertifiedForecastIdentity,
  bGuardAdaptiveDecision, compute1DMarginalBounds, bGuardCurrentDate, prepareBGuardAuditMath, guaranteedCurrentBatch,
  assertBGuardOutput, runBGuardRequest, WorkBudget, createBGuardRequestSession, withEndpointBatch,
  down, up, prepareJointSourcePlan, loadBGuardModule, ServiceH14WorkBudget,
}: typeof import('../../shared/certifiedForecastIdentity.ts')
  & typeof import('./adaptiveDecision.ts') & typeof import('./earlyCertification.ts')
  & typeof import('./h14Probability.ts') & typeof import('./binding.ts') & typeof import('./controller.ts')
  & typeof import('../certified/budget.ts') & typeof import('./wasmBackend.ts')
  & typeof import('../serviceH14/fusedEndpoint.ts') & typeof import('../serviceH14/numeric.ts') & typeof import('../serviceH14/sourcePlan.ts')
  & typeof import('./loader.ts') & typeof import('../serviceH14/workBudget.ts') =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString('base64')}`);

const loaders = {
  readBGuardWasmBytes: () => readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)),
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

test('R0 [400, 250, 50] certifies use_now at D0 via p0_ceiling without preparing H14', async () => {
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

test('zero_gain_support and unreachable_support certify at D0 without preparing H14', async () => {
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
const module = await loadBGuardModule(loaders.readBGuardWasmBytes);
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
    const session = createBGuardRequestSession(module, budget);
    try {
      const { current, endpoints, source } = prepareH14Fixture(session, input, priors, plan);
      const p0 = fromWire(current.value.successP);
      const bounds: BGuardFuturePBound[] | null = compute1DMarginalBounds(plan, priors, sid, p0, new WorkBudget({}, performance.now()));
      assert.ok(bounds && bounds.length === 14);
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
      session.dispose();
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

const adaptiveParityCases: { label: string; grade: 'R' | 'SR'; level: number; stock: Triple; soloDays: number }[] = [
  { label: 'SR14 [40,20,0] quiet', grade: 'SR', level: 14, stock: [40, 20, 0], soloDays: 0 },
  { label: 'R0 one blue opening', grade: 'R', level: 0, stock: [10, 0, 5], soloDays: 0 },
  { label: 'SR0 one blue opening', grade: 'SR', level: 0, stock: [10, 3, 9], soloDays: 0 },
  { label: 'R10 yellow only with other supplies', grade: 'R', level: 10, stock: [6, 5, 31], soloDays: 0 },
  { label: 'R10 yellow only, supply before next action', grade: 'R', level: 10, stock: [6, 5, 31], soloDays: 0 },
  { label: 'SR14 full batch until a great', grade: 'SR', level: 14, stock: [30, 0, 0], soloDays: 0 },
  { label: 'SR13 [100,60,20] quiet (p0_ceiling)', grade: 'SR', level: 13, stock: [100, 60, 20], soloDays: 0 },
  { label: 'SR13 [10,0,0] solo2d', grade: 'SR', level: 13, stock: [10, 0, 0], soloDays: 2 },
  { label: 'exact current success', grade: 'SR', level: 10, stock: [0, 0, 150], soloDays: 2 },
  { label: 'SR10 [20,10,0] solo2d', grade: 'SR', level: 10, stock: [20, 10, 0], soloDays: 2 },
  { label: 'R0 [0,0,10] solo2d preserve p0=0', grade: 'R', level: 0, stock: [0, 0, 10], soloDays: 2 },
];

for (const tc of adaptiveParityCases) {
  test(`early-certified B-Guard adaptiveDecision encloses and agrees with full 15-day H14 (${tc.label})`, async () => {
    const admittedPublication = {
      pointer: { statement: '{}', signature: '' },
      artifact: { candidate: '{}', authorization: { statement: '{}', signature: '' } },
    };
    const oneBlue = tc.label.endsWith('one blue opening');
    const fixedCycle = oneBlue || tc.label === 'R10 yellow only, supply before next action';
    const snapshot = fixedCycle ? buildCertifiedSupplySnapshot({
      asOf, revision: 'yellow-weekly', sourceHash: 'e'.repeat(64), version: 'certified-daily-v4',
      soloPeriods: [], collaborationPeriods: [], sourceStatus: 'healthy',
    }) : buildSnapshot(tc.soloDays);
    // Construct exactly the calendar being certified. Other supply patterns
    // are evaluated separately with the repository's default physical rules.
    const snap: CertifiedSupplySnapshot = fixedCycle
      ? { ...snapshot, events: snapshot.events.filter(e => e.kind !== 'solo'), warnings: [], soloRounds: [] }
      : snapshot;
    const input: BGuardInput = {
      grade: tc.grade, level: tc.level, exp: 0, stock: tc.stock, asOf, snapshot: snap,
      forecastPublication: admittedPublication,
      receivedEventIds: snap.events.filter(e => isCertifiedEventClaimable(snap, e, asOf)).map(e => e.id),
      computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
    };
    const fi = await createCertifiedForecastIdentity(snap);
    const priors = certifiedCohortWeights(undefined, snap.version);
    const sid = encode(input.grade, input.level, 0);
    const plan = await prepareJointSourcePlan(input, fi, sid, priors, new WorkBudget({}, performance.now()));
    const admission: ServiceH14Admission = {
      inputSha256: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      forecastIdentity: fi, priors, plan, retainedBytes: 65_536, release() {},
    };
    const request: BGuardRequest = {
      type: 'calculate', id: 1, generation: 1, sessionId: `planb-parity-${tc.label}`,
      input, inputSha256: admission.inputSha256, forecastIdentity: fi,
      profile: B_GUARD_PROFILE, deadlineAt: Date.now() + 60_000,
    };
    const out = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
    assert.equal(out.status, 'complete', `${tc.label}: ${out.reason}`);
    assert.ok(out.adaptive !== undefined, `${tc.label}: adaptive must be present`);
    assertBGuardOutput(out, request, admission, 'final', new WorkBudget({}, performance.now()));
    if (tc.label === 'exact current success') {
      const output = out;
      const { current, adaptive, earlyCertification: early } = output;
      assert.ok(current && adaptive?.nextAt && early);
      assert.equal(early.kind, 'p0_ceiling');
      const p0 = fromWire(current.value.successP);
      assert.equal(p0.n, p0.d);
      assert.ok(guaranteedCurrentBatch(early, current, p0, 2, current.uses));
      assert.ok(!guaranteedCurrentBatch(early, current, { n: 999999999999999999n, d: 1000000000000000000n }, 2, current.uses));
      assert.ok(!guaranteedCurrentBatch(early, current, p0, 2, current.uses - 1));
      assert.ok(!guaranteedCurrentBatch(undefined, current, p0, 2, current.uses));
      assert.equal(adaptive.mathematical, 'use_now');
      assert.equal(adaptive.practicalBatchUses, current.uses);
      const toll = (Date.parse(request.input.asOf) - Date.parse(adaptive.nextAt)) / (400 * 86400000);
      assert.ok(adaptive.delta.lower <= toll && adaptive.delta.upper >= toll);
      assert.ok(adaptive.delta.upper - adaptive.delta.lower < 1e-15);
      assert.equal(prepareBGuardAuditMath(output, request, admission, 'final', new WorkBudget({}, performance.now())), null);
      const altered = { ...output, adaptive: { ...adaptive, practicalBatchUses: current.uses + 1 } };
      assert.throws(() => assertBGuardOutput(altered, request, admission, 'final', new WorkBudget({}, performance.now())));
    }
    if (tc.label === 'R10 yellow only with other supplies') assert.equal(out.adaptive.actionable, 'unresolved');
    if (oneBlue) {
      assert.equal(out.records.length, 1);
      assert.equal(out.earlyCertification?.kind, 'adaptive_d0_bound');
      assert.equal(out.diagnostics['h14Loaded'], false);
      assert.equal(out.current?.status, 'preserve');
      assert.equal(out.current?.kit, null);
      assert.equal(out.current?.uses, 0);
      assert.equal(out.adaptive.mathematical, 'unresolved');
      assert.equal(out.adaptive.actionable, 'no_material_wait');
      assert.equal(out.adaptive.firstKit, null);
      assert.equal(out.adaptive.practicalFirstKit, null);
      assert.equal(out.adaptive.practicalBatchUses, 0);
      assert.ok(out.adaptive.delta.lower <= 0 && out.adaptive.delta.upper < 1 / 400);
      assert.equal(prepareBGuardAuditMath(out, request, admission, 'final', new WorkBudget({}, performance.now())), null);
      const altered = structuredClone(out);
      altered.adaptive!.delta.upper = 0;
      assert.throws(() => assertBGuardOutput(altered, request, admission, 'final',
        new WorkBudget({}, performance.now())), /adaptive_decision/);
    } else if (fixedCycle) {
      assert.equal(out.records.length, 1);
      assert.equal(out.earlyCertification?.kind, 'adaptive_d0_bound');
      assert.equal(out.diagnostics['h14Loaded'], false);
      assert.equal(out.current?.kit, 'yellow');
      assert.equal(out.current?.uses, 1);
      assert.equal(out.adaptive.actionable, 'wait');
      assert.equal(out.adaptive.mathematical, 'wait');
      assert.equal(out.adaptive.nextDay, 1);
      assert.equal(out.adaptive.firstKit, null);
      assert.equal(out.adaptive.practicalBatchUses, 0);
      assert.ok(out.adaptive.delta.lower > 1 / 400);
      const altered = structuredClone(out);
      altered.adaptive!.nextDay = 2;
      assert.throws(() => assertBGuardOutput(altered, request, admission, 'final',
        new WorkBudget({}, performance.now())), /adaptive_decision/);
    }
    if (tc.grade === 'SR' && tc.level === 14) {
      assert.ok(out.current && out.current.uses > 1);
      assert.equal(out.adaptive.mathematical, 'use_now');
      assert.equal(out.adaptive.actionable, 'no_material_wait');
      assert.equal(out.adaptive.firstKit, out.current.kit);
      assert.equal(out.adaptive.practicalBatchUses, out.current.uses);
    }

    // Force full 15-day H14 stream (disabling early stop) to verify interval enclosure & decision parity.
    const budget = new ServiceH14WorkBudget(input, {}, performance.now());
    const session = createBGuardRequestSession(module, budget);
    try {
      const { current, endpoints, source } = prepareH14Fixture(session, input, priors, plan);
      assert.deepEqual(current, out.current);
      const p0 = fromWire(current.value.successP);
      try {
        const kit = current.status === 'use_certified' ? current.kit : null;
        const axis = ['blue', 'purple', 'yellow'].indexOf(kit ?? '');
        const fullRecords = [bGuardCurrentDate(current, p0, plan.dates[0]!.prefixKey)];
        let day = 0, expectedRows = 0, datePrunedMass = 0, pSum = 0, pLo = 0, pHi = 0, mSum = 0, mLo = 0, mHi = 0, massSum = 0, massLo = 0, massHi = 0, done = false;
        while (!done) {
          const read = source.read(event => {
            if (event.kind === 'error') throw new Error(`oracle_source_error:${event.reason}`);
            if (event.kind === 'done') { done = true; return; }
            if (event.kind === 'date_begin') { day = event.day; return; }
            if (event.kind === 'mixture_begin') { expectedRows = event.rowCount; datePrunedMass = pSum = pLo = pHi = mSum = mLo = mHi = massSum = massLo = massHi = 0; return; }
            if (event.kind === 'rows') {
              const units: Triple[] = [], masses: number[] = [];
              for (const r of event.rows) {
                const nextPruned = up(datePrunedMass + r.mass);
                if (nextPruned <= 1e-6) { datePrunedMass = nextPruned; continue; }
                units.push(r.units);
                masses.push(r.mass);
              }
              if (units.length) withEndpointBatch(endpoints, units, rows => {
                const regrets = kit ? endpoints.batchRegrets(units, day, axis, current.uses, plan.dates[day]!.thresholdTicks) : null;
                for (let i = 0; i < rows.length; i++) {
                  const w = masses[i]!, p = rows[i]!.p;
                  pSum += w * p.estimate; pLo = down(pLo + down(w * p.lower)); pHi = up(pHi + up(w * p.upper));
                  if (regrets) {
                    const r = regrets[i]!, rMass = r.above === null ? 0.5 : r.above ? 1 : 0;
                    mSum += w * ((r.lower + r.upper) / 2); mLo = down(mLo + down(w * r.lower)); mHi = up(mHi + up(w * r.upper));
                    massSum += w * rMass; massLo = down(massLo + down(w * (r.above === true ? 1 : 0))); massHi = up(massHi + up(w * (r.above === false ? 0 : 1)));
                  }
                }
              });
              return;
            }
            if (event.kind === 'date_end') {
              const nu = up((8 * expectedRows + 64) * 2 ** -53);
              const gamma = up(nu / down(1 - nu));
              const datePlan = plan.dates[day]!;
              const slack = up(up(datePlan.sourceL1Upper + 1e-6) + gamma);
              const mk = (s: number, l: number, h: number) => {
                const lo = Math.max(0, down(l - slack)), hi = Math.min(1, up(h + slack));
                return { estimate: Math.max(lo, Math.min(hi, s)), lower: lo, upper: hi };
              };
              const p = mk(pSum, pLo, pHi);
              fullRecords.push({
                day, prefixKey: datePlan.prefixKey, equalityKey: null, p,
                w: { estimate: 0, lower: 0, upper: 0 },
                risk: { meanSuccessP: p, insufficientGainMass: p, noFurtherWaitCertifiedMass: p, renewedWaitUpperBound: p },
                ...(kit ? {
                  batchEvidence: {
                    thresholdTicks: datePlan.thresholdTicks, day, prefixKey: datePlan.prefixKey,
                    kit, uses: current.uses, mean: mk(mSum, mLo, mHi), mass: mk(massSum, massLo, massHi),
                  },
                } : {}),
              });
              source.ackDate(day);
            }
          });
          if (read === 'done' && !done) throw new Error('oracle_unexpected_eof');
        }
        assert.equal(fullRecords.length, 15);
        const fullAdaptive = bGuardAdaptiveDecision(input, admission, fullRecords, current, new WorkBudget({}, performance.now()));
        assert.ok(fullAdaptive !== undefined, `${tc.label}: full adaptive missing`);
        assert.equal(out.adaptive.actionable, fullAdaptive.actionable, `${tc.label}: actionable mismatch`);
        assert.ok(out.adaptive.delta.lower <= fullAdaptive.delta.lower + 1e-15, `${tc.label}: lower enclosure violated`);
        assert.ok(out.adaptive.delta.upper + 1e-15 >= fullAdaptive.delta.upper, `${tc.label}: upper enclosure violated`);
        if (out.adaptive.actionable === 'wait') {
          assert.equal(out.adaptive.mathematical, 'wait');
          assert.equal(out.adaptive.nextDay, fullAdaptive.nextDay);
          assert.equal(out.adaptive.nextAt, fullAdaptive.nextAt);
        }
      } finally {
        source.dispose();
        endpoints.dispose();
      }
    } finally {
      session.dispose();
    }
  });
}
