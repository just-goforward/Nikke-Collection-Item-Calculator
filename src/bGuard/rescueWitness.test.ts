import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fromWire, mul, q, qInterval } from '../../shared/certifiedRational.ts';
import {
  buildCertifiedSupplySnapshot, certifiedCohortWeights, isCertifiedEventClaimable, type CertifiedSupplySnapshot,
} from '../../shared/certifiedSupply.ts';
import { forecastVersionsForSnapshot } from '../../shared/certifiedVersionPolicy.ts';
import {
  publicationBytesHash, publicationDomains, type ArtifactStatement, type PointerStatement, type PublicationBytes,
} from '../../shared/forecastPublicationBytes.ts';
import { GAME_DAY_MS } from '../../shared/gameDay.ts';
import { EDGES, encode, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { ServiceH14Admission } from '../serviceH14/admission.ts';
import type { BGuardAuditWorkerPort, BGuardAuditWorkRequest, BGuardAuditWorkResponse } from './auditWorkerHandler.ts';
import type { BGuardWorkerPort } from './client.ts';
import { prepareH14Fixture } from './h14TestFixture.ts';
import { B_GUARD_NATIVE_PIN, B_GUARD_PROFILE } from './profile.ts';
import type { ForcedBatchStep } from './rescueWitness.ts';
import type { BGuardInput, BGuardRequest } from './types.ts';
import type { BGuardRuntimeMessage, BGuardRuntimeRequest } from './workerHandler.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;

const domains = publicationDomains('timed-v1');
const keyId = 'test-rescue-audit';
const textEncoder = new TextEncoder();
const signingKeys = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
const signingPublicKey = Buffer.from(await crypto.subtle.exportKey('raw', signingKeys.publicKey)).toString('base64');
const runtimeEnvDefine = {
  'import.meta.env': JSON.stringify({
    VITE_FORECAST_RUNTIME: 'staging',
    VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID: keyId,
    VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64: signingPublicKey,
  }),
};

async function signPublication(snapshot: CertifiedSupplySnapshot): Promise<PublicationBytes> {
  async function sign(value: ArtifactStatement | PointerStatement) {
    const statement = JSON.stringify(value);
    const bytes = await crypto.subtle.sign('Ed25519', signingKeys.privateKey, textEncoder.encode(statement));
    return { statement, signature: Buffer.from(bytes).toString('base64') };
  }
  const candidateId = `forecast-${snapshot.revision}`;
  const candidate = JSON.stringify({
    candidateId, ...forecastVersionsForSnapshot(snapshot.version), sourceStatus: 'crosschecked', certifiedSnapshot: snapshot,
  });
  const target = { environment: 'staging' as const, keyId, candidateId, contentHash: await publicationBytesHash(candidate) };
  return {
    pointer: await sign({ ...target, domain: domains.pointer, sequence: 1, mode: 'active',
      operationId: '1', issuedAt: Date.parse(snapshot.asOf) }),
    artifact: { candidate, authorization: await sign({ ...target, domain: domains.artifact }) },
  };
}

const { build }: typeof import('esbuild') = createRequire(import.meta.url)('esbuild');
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export * from '../../shared/certifiedForecastIdentity.ts';
    export * from './adaptiveDecision.ts';
    export * from './auditWorkerHandler.ts';
    export * from './binding.ts';
    export * from './client.ts';
    export * from './controller.ts';
    export * from './h14Probability.ts';
    export * from './loader.ts';
    export * from './nodeClient.ts';
    export * from './rescueWitness.ts';
    export * from './wasmBackend.ts';
    export * from './workerHandler.ts';
    export * from '../certified/budget.ts';
    export * from '../serviceH14/adaptiveSource.ts';
    export * from '../serviceH14/fusedEndpoint.ts';
    export * from '../serviceH14/numeric.ts';
    export * from '../serviceH14/sourcePlan.ts';
    export * from '../serviceH14/workBudget.ts';
  ` },
  bundle: true, platform: 'node', format: 'esm', write: false, define: runtimeEnvDefine,
  footer: { js: '//# sourceURL=b-guard-rescue-witness.mjs' },
});

const {
  createCertifiedForecastIdentity,
  bGuardAdaptiveDecision, createBGuardAuditWorkerHandler, mayDeferOpeningShift, assertBGuardOutput,
  prepareBGuardAuditMath, validateBGuardAuditMathResponse, BGuardAuditBudgetError,
  BGuardClient, BGuardRuntimeError, runBGuardRequest, bGuardCurrentDate,
  loadBGuardModule, createNodeBGuardClient, computeRescueLowerWitness, createBGuardRequestSession,
  createBGuardWorkerHandler, WorkBudget, createAdaptiveSource, withEndpointBatch,
  down, up, prepareJointSourcePlan, certifyJointSourcePlan, ServiceH14WorkBudget,
}: typeof import('../../shared/certifiedForecastIdentity.ts')
  & typeof import('./adaptiveDecision.ts') & typeof import('./auditWorkerHandler.ts')
  & typeof import('./binding.ts') & typeof import('./client.ts')
  & typeof import('./controller.ts') & typeof import('./h14Probability.ts')
  & typeof import('./loader.ts') & typeof import('./nodeClient.ts')
  & typeof import('./rescueWitness.ts') & typeof import('./wasmBackend.ts')
  & typeof import('./workerHandler.ts') & typeof import('../certified/budget.ts')
  & typeof import('../serviceH14/adaptiveSource.ts') & typeof import('../serviceH14/fusedEndpoint.ts')
  & typeof import('../serviceH14/numeric.ts') & typeof import('../serviceH14/sourcePlan.ts')
  & typeof import('../serviceH14/workBudget.ts') =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.contents).toString('base64')}`);

const loaders = {
  readBGuardWasmBytes: () => readFile(new URL(B_GUARD_NATIVE_PIN.relativePath, import.meta.url)),
};
const module = await loadBGuardModule(loaders.readBGuardWasmBytes);
const asOf = '2026-10-13T08:00:00.000Z';
const admittedPublication = {
  pointer: { statement: '{}', signature: '' },
  artifact: { candidate: '{}', authorization: { statement: '{}', signature: '' } },
};
const LAMBDA = q(1, 400);

function buildSnapshot(soloDays: number): CertifiedSupplySnapshot {
  const soloPeriods = soloDays > 0
    ? [{
        effectiveFrom: '2026-10-13T03:00:00.000Z',
        effectiveUntil: new Date(Date.parse('2026-10-13T03:00:00.000Z') + soloDays * 86_400_000).toISOString(),
        scheduleStatus: 'confirmed' as const,
      }]
    : [];
  const snapshot = buildCertifiedSupplySnapshot({
    asOf, revision: `rescue-solo-${soloDays}d`, sourceHash: 'c'.repeat(64),
    soloPeriods, collaborationPeriods: [], sourceStatus: 'healthy',
  });
  return { ...snapshot, warnings: [] };
}

async function prepareAdaptiveCase(grade: 'R' | 'SR', level: number, stock: Triple, soloDays: number) {
  const snapshot = buildSnapshot(soloDays);
  const input: BGuardInput = {
    grade, level, exp: 0, stock, asOf, snapshot,
    forecastPublication: admittedPublication,
    receivedEventIds: snapshot.events.filter(e => isCertifiedEventClaimable(snapshot, e, asOf)).map(e => e.id),
    computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
  };
  const forecastIdentity = await createCertifiedForecastIdentity(snapshot);
  const priors = certifiedCohortWeights(undefined, snapshot.version);
  const sid = encode(grade, level, 0) as StateId;
  const planBudget = new WorkBudget({}, performance.now());
  const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, planBudget);
  const inputSha256 = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const admission: ServiceH14Admission = {
    priors, forecastIdentity, inputSha256, plan, retainedBytes: planBudget.managedPayloadBytes, release() {},
  };
  const request: BGuardRequest = {
    type: 'calculate', id: 1, generation: 1, sessionId: `rescue-${grade}${level}-${stock.join('_')}-${soloDays}`,
    input, inputSha256, forecastIdentity, profile: B_GUARD_PROFILE, deadlineAt: Date.now() + 60_000,
  };
  return { input, sid, admission, request };
}

function runFullH14Oracle(
  input: BGuardInput,
  admission: ServiceH14Admission,
) {
  const budget = new ServiceH14WorkBudget(input, {}, performance.now());
  const session = createBGuardRequestSession(module, budget);
  try {
    const { current, endpoints, source } = prepareH14Fixture(session, input, admission.priors, admission.plan);
    const p0 = fromWire(current.value.successP);
    try {
      const kit = current.status === 'use_certified' ? current.kit : null;
      const axis = ['blue', 'purple', 'yellow'].indexOf(kit ?? '');
      const fullRecords = [bGuardCurrentDate(current, p0, admission.plan.dates[0]!.prefixKey)];
      let day = 0, expectedRows = 0, datePrunedMass = 0, pSum = 0, pLo = 0, pHi = 0;
      let mSum = 0, mLo = 0, mHi = 0, massSum = 0, massLo = 0, massHi = 0, done = false;
      while (!done) {
        const read = source.read(event => {
          if (event.kind === 'error') throw new Error(`oracle_source_error:${event.reason}`);
          if (event.kind === 'done') { done = true; return; }
          if (event.kind === 'date_begin') { day = event.day; return; }
          if (event.kind === 'mixture_begin') {
            expectedRows = event.rowCount;
            datePrunedMass = pSum = pLo = pHi = mSum = mLo = mHi = massSum = massLo = massHi = 0;
            return;
          }
          if (event.kind === 'rows') {
            const units: Triple[] = [], masses: number[] = [];
            for (const r of event.rows) {
              const nextPruned = up(datePrunedMass + r.mass);
              if (nextPruned <= 1e-6) { datePrunedMass = nextPruned; continue; }
              units.push(r.units);
              masses.push(r.mass);
            }
            if (units.length) withEndpointBatch(endpoints, units, rows => {
              const regrets = kit ? endpoints.batchRegrets(units, day, axis, current.uses, admission.plan.dates[day]!.thresholdTicks) : null;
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
            const datePlan = admission.plan.dates[day]!;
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
      return { current, fullAdaptive };
    } finally {
      source.dispose();
      endpoints.dispose();
    }
  } finally {
    session.dispose();
  }
}

function buildTollHi(input: BGuardInput, admission: ServiceH14Admission, horizon: number) {
  const budget = new WorkBudget({}, performance.now());
  const source = createAdaptiveSource(input, admission, budget, horizon);
  try {
    const asOfMs = Date.parse(input.asOf);
    const firstDay = source.epochs[0]!.day;
    const attained = Array(horizon + 1).fill(q(0, 1));
    for (const ep of source.epochs) attained[ep.day] = q(ep.at - asOfMs, GAME_DAY_MS);
    for (let d = 1; d <= horizon; d++) if (!attained[d]!.n) attained[d] = attained[d - 1]!;
    const tollHiByDay = Array<number>(horizon + 1).fill(0);
    for (let d = firstDay; d <= horizon; d++) tollHiByDay[d] = qInterval(mul(LAMBDA, attained[d]!)).hi;
    return { firstDay, tollHiByDay };
  } finally {
    source.release();
  }
}

test('computeRescueLowerWitness satisfies prefix monotonicity, 1-use identity, and D0 gain invariants', async () => {
  const cases: { grade: 'R' | 'SR'; level: number; stock: Triple; soloDays: number; expectAboveP0: boolean }[] = [
    { grade: 'R', level: 0, stock: [350, 200, 40], soloDays: 0, expectAboveP0: true },
    { grade: 'R', level: 0, stock: [350, 200, 40], soloDays: 2, expectAboveP0: true },
    { grade: 'R', level: 0, stock: [357, 204, 49], soloDays: 2, expectAboveP0: true },
    { grade: 'R', level: 0, stock: [250, 150, 30], soloDays: 2, expectAboveP0: true },
    { grade: 'SR', level: 10, stock: [20, 10, 0], soloDays: 2, expectAboveP0: false },
    { grade: 'SR', level: 13, stock: [10, 0, 0], soloDays: 2, expectAboveP0: false },
  ];

  for (const tc of cases) {
    const { input, sid, admission } = await prepareAdaptiveCase(tc.grade, tc.level, tc.stock, tc.soloDays);
    const { firstDay, tollHiByDay } = buildTollHi(input, admission, 14);
    const curKit = (tc.stock[1] >= 10 ? 1 : 0) as KitIndex;
    const batchPath: ForcedBatchStep[] = [];
    let s: StateId = sid;
    const nextLevel = sid + (sid < 150 ? 10 : 30);
    const cap = Math.min(5, Math.floor(tc.stock[curKit] / 10));
    for (let step = 0; step < cap;) {
      const edge = EDGES[s][curKit];
      batchPath.push({ state: s, edge });
      step++;
      if (edge[0] === 1000 || edge[2] >= nextLevel) break;
      s = edge[2] as StateId;
    }

    const budget = new WorkBudget({}, performance.now());
    const witness = computeRescueLowerWitness(
      sid, tc.stock, admission.plan, admission.priors, 14, firstDay, tollHiByDay, curKit, batchPath, budget,
    );
    assert.ok(witness !== null, `${tc.grade}${tc.level} [${tc.stock.join(',')}] should produce witness`);
    assert.equal(budget.managedPayloadBytes, 0, 'witness must release all temporary reservations');

    for (let k = 0; k < 3; k++) {
      const v: number = witness.firstLower[k as KitIndex];
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1, `firstLower[${k}] out of [0,1]: ${v}`);
      if (tc.stock[k]! < 10) assert.equal(v, 0, `unavailable kit ${k} must have firstLower = 0`);
    }
    assert.equal(witness.batchLower.length, batchPath.length + 1);
    assert.equal(witness.batchLower[1], witness.firstLower[curKit], '1-use batchLower must equal 1-use firstLower');
    for (let n = 2; n <= batchPath.length; n++) {
      assert.ok(
        witness.batchLower[n]! <= witness.batchLower[n - 1]!,
        `longer forced batch cannot beat shorter prefix (${n}: ${witness.batchLower[n]} > ${witness.batchLower[n - 1]})`,
      );
    }
    if (tc.expectAboveP0) {
      assert.ok(witness.firstLower[curKit] > 0.9, `expected strong rescue witness lower bound, got ${witness.firstLower[curKit]}`);
    }
  }
});

const d0CertCases: {
  label: string;
  stock: Triple;
  soloDays: number;
  expectMath: 'use_now' | 'unresolved';
}[] = [
  { label: 'R0 [350,200,40] quiet', stock: [350, 200, 40], soloDays: 0, expectMath: 'use_now' },
  { label: 'R0 [350,200,40] solo2d', stock: [350, 200, 40], soloDays: 2, expectMath: 'unresolved' },
  { label: 'R0 [357,204,49] solo2d with leftover pieces', stock: [357, 204, 49], soloDays: 2, expectMath: 'use_now' },
];

for (const tc of d0CertCases) {
  test(`rescue witness certifies ${tc.label} at D0 without H14 and encloses forced full 15-day H14`, async () => {
    const { input, admission, request } = await prepareAdaptiveCase('R', 0, tc.stock, tc.soloDays);
    const out = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
    assert.equal(out.status, 'complete', `${tc.label}: ${out.reason}`);
    assert.equal(out.records.length, 1, `${tc.label}: should certify at D0`);
    assert.equal(out.diagnostics['h14Loaded'], false, `${tc.label}: H14 must not load`);
    assert.equal(out.diagnostics['h14WasmLinearBytes'], 0, `${tc.label}: H14 linear memory must stay 0`);
    assert.ok(out.adaptive !== undefined, `${tc.label}: adaptive decision required`);
    assert.equal(out.adaptive.actionable, 'no_material_wait');
    assert.equal(out.adaptive.mathematical, tc.expectMath);
    assert.ok(out.current !== null && out.current.status === 'use_certified');
    assert.equal(out.adaptive.practicalBatchUses, out.current.uses, `${tc.label}: full batch should certify at D0`);
    assertBGuardOutput(out, { ...request, deadlineAt: Date.now() + 60_000 }, admission, 'final', new WorkBudget({}, performance.now()));

    const { current, fullAdaptive } = runFullH14Oracle(input, admission);
    assert.deepEqual(current, out.current);
    assert.ok(fullAdaptive !== undefined);
    assert.equal(out.adaptive.actionable, fullAdaptive.actionable);
    assert.equal(out.adaptive.mathematical, fullAdaptive.mathematical);
    assert.ok(out.adaptive.delta.lower <= fullAdaptive.delta.lower + 1e-15, `${tc.label}: lower enclosure violated`);
    assert.ok(out.adaptive.delta.upper + 1e-15 >= fullAdaptive.delta.upper, `${tc.label}: upper enclosure violated`);
  });
}

test('computeRescueLowerWitness deterministically falls back when stock grid exceeds cap without leaking budget', async () => {
  const { input, sid, admission, request } = await prepareAdaptiveCase('R', 0, [600, 600, 300], 2);
  const { firstDay, tollHiByDay } = buildTollHi(input, admission, 14);
  const budget = new WorkBudget({}, performance.now());
  const witness = computeRescueLowerWitness(
    sid, input.stock, admission.plan, admission.priors, 14, firstDay, tollHiByDay, 0, [{ state: sid, edge: EDGES[sid][0] }], budget,
  );
  assert.equal(witness, null);
  assert.equal(budget.managedPayloadBytes, 0);

  const out = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
  assert.equal(out.status, 'complete');
  assertBGuardOutput(out, { ...request, deadlineAt: Date.now() + 60_000 }, admission, 'final', new WorkBudget({}, performance.now()));
});

test('computeRescueLowerWitness releases attempted budget reservations when reserve refuses at each stage', async () => {
  const { input, sid, admission } = await prepareAdaptiveCase('R', 0, [350, 200, 40], 2);
  const { firstDay, tollHiByDay } = buildTollHi(input, admission, 14);
  const batchPath: ForcedBatchStep[] = [{ state: sid, edge: EDGES[sid][1] }];

  // Refuse on each of the 3 reserve stages (1: marginals, 2: supply sweep, 3: stock sweep)
  // using a budget whose ceiling drops below the attempted reservation on that exact call.
  for (const failOnCall of [1, 2, 3]) {
    let calls = 0;
    const base = new WorkBudget({}, performance.now());
    const staged = {
      check: () => base.check(),
      release: (bytes: number) => base.release(bytes),
      reserve: (bytes: number) => {
        calls++;
        if (calls === failOnCall) {
          const tight = new WorkBudget({ maxManagedPayloadBytes: Math.max(0, bytes - 1) }, performance.now());
          base.reserve(bytes);
          tight.reserve(bytes);
        }
        base.reserve(bytes);
      },
    };
    assert.throws(
      () => computeRescueLowerWitness(sid, input.stock, admission.plan, admission.priors, 14, firstDay, tollHiByDay, 1, batchPath, staged),
      /managed_payload_ceiling/,
    );
    assert.equal(calls, failOnCall);
    assert.equal(base.managedPayloadBytes, 0, `stage ${failOnCall} leaked reserved bytes`);
  }
});

test('computeRescueLowerWitness rejects curKit === null with non-empty batchPath without leaking budget', async () => {
  const { input, sid, admission } = await prepareAdaptiveCase('R', 0, [350, 200, 40], 2);
  const { firstDay, tollHiByDay } = buildTollHi(input, admission, 14);
  const budget = new WorkBudget({}, performance.now());
  const witness = computeRescueLowerWitness(
    sid, input.stock, admission.plan, admission.priors, 14, firstDay, tollHiByDay,
    null, [{ state: sid, edge: EDGES[sid][1] }], budget,
  );
  assert.equal(witness, null);
  assert.equal(budget.managedPayloadBytes, 0);
});

test('independent Node audit worker matches sync audit across adaptive D0 and marginal envelope cases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'b-guard-audit-worker-test-'));
  try {
    const workerOut = await build({
      entryPoints: [join(import.meta.dirname, 'nodeWorker.ts')],
      bundle: true, platform: 'node', format: 'esm', write: false, define: runtimeEnvDefine,
    });
    const auditOut = await build({
      entryPoints: [join(import.meta.dirname, 'nodeAuditWorker.ts')],
      bundle: true, platform: 'node', format: 'esm', write: false,
    });
    const workerPath = join(dir, 'nodeWorker.mjs');
    const auditPath = join(dir, 'nodeAuditWorker.mjs');
    await writeFile(workerPath, workerOut.outputFiles[0]!.contents);
    await writeFile(auditPath, auditOut.outputFiles[0]!.contents);

    const client = createNodeBGuardClient(pathToFileURL(workerPath), { auditWorkerUrl: pathToFileURL(auditPath) });
    try {
      // 1. Adaptive D0 quiet (delta.upper <= 0 -> skips exchangeUpper cleanly)
      const quietSnap = buildSnapshot(0);
      const quietInput: BGuardInput = {
        grade: 'R', level: 0, exp: 0, stock: [350, 200, 40], asOf, snapshot: quietSnap,
        forecastPublication: await signPublication(quietSnap),
        receivedEventIds: quietSnap.events.filter(e => isCertifiedEventClaimable(quietSnap, e, asOf)).map(e => e.id),
        computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
      };
      const quietRes = await client.request(quietInput, { sessionId: 'audit-quiet' });
      assert.equal(quietRes.output.status, 'complete');
      assert.equal(quietRes.output.diagnostics['h14Loaded'], false);
      assert.equal(quietRes.output.adaptive?.mathematical, 'use_now');
      assert.equal(quietRes.output.adaptive?.practicalBatchUses, 2);

      // 2. Adaptive D0 solo2d (delta.upper > 0 -> exercises rescue + exchangeUpper on audit worker)
      const soloSnap = buildSnapshot(2);
      const soloInput: BGuardInput = {
        grade: 'R', level: 0, exp: 0, stock: [350, 200, 40], asOf, snapshot: soloSnap,
        forecastPublication: await signPublication(soloSnap),
        receivedEventIds: soloSnap.events.filter(e => isCertifiedEventClaimable(soloSnap, e, asOf)).map(e => e.id),
        computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
      };
      const soloRes = await client.request(soloInput, { sessionId: 'audit-solo' });
      assert.equal(soloRes.output.status, 'complete');
      assert.equal(soloRes.output.diagnostics['h14Loaded'], false);
      assert.equal(soloRes.output.adaptive?.actionable, 'no_material_wait');
      assert.equal(soloRes.output.adaptive?.practicalBatchUses, 2);

      // 3. Direct audit worker test for needMarginalBounds (compute1DMarginalBounds off main thread)
      const probSnap = buildSnapshot(0);
      const probInput: BGuardInput = {
        grade: 'R', level: 10, exp: 0, stock: [350, 200, 40], asOf, snapshot: probSnap,
        forecastPublication: await signPublication(probSnap),
        receivedEventIds: probSnap.events.filter(e => isCertifiedEventClaimable(probSnap, e, asOf)).map(e => e.id),
        computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
      };
      const probRes = await client.request(probInput, { sessionId: 'audit-r10' });
      assert.equal(probRes.output.status, 'complete');
      assert.equal(probRes.output.diagnostics['h14Loaded'], false);
      assert.ok(probRes.output.earlyCertification !== undefined);
    } finally {
      await client.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('off-main-thread audit worker still rejects solver forgeries, handles memory refusal, recovers from crash, and terminates on abort', async () => {
  const snap = buildSnapshot(2);
  const input: BGuardInput = {
    grade: 'R', level: 0, exp: 0, stock: [350, 200, 40], asOf, snapshot: snap,
    forecastPublication: await signPublication(snap),
    receivedEventIds: snap.events.filter(e => isCertifiedEventClaimable(snap, e, asOf)).map(e => e.id),
    computeWaiting: true, computeMinimumWait: false, batchLimit: 15, riskSummary: true,
  };

  function createInProcessSolverPort(tamper?: (msg: BGuardRuntimeMessage) => BGuardRuntimeMessage): BGuardWorkerPort {
    let onMsg: ((value: BGuardRuntimeMessage) => void) | undefined;
    const handler = createBGuardWorkerHandler((msg) => {
      const out = tamper ? tamper(structuredClone(msg)) : structuredClone(msg);
      queueMicrotask(() => onMsg?.(out));
    }, loaders);
    return {
      runtime: 'node',
      postMessage(req: BGuardRuntimeRequest) { queueMicrotask(() => { void handler.handle(structuredClone(req)); }); },
      listen(message) { onMsg = message; return () => { onMsg = undefined; }; },
      terminate() { handler.close(); },
    };
  }

  let auditSpawns = 0;
  let auditTerminations = 0;
  let auditMode: 'normal' | 'memory' | 'corrupt' | 'hang' = 'normal';
  let onAuditReceive: (() => void) | undefined;
  const createAuditWorker = (): BGuardAuditWorkerPort => {
    auditSpawns++;
    let onMsg: ((value: BGuardAuditWorkResponse) => void) | undefined;
    let onErr: ((err: unknown) => void) | undefined;
    const handler = createBGuardAuditWorkerHandler((res) => {
      queueMicrotask(() => onMsg?.(structuredClone(res)));
    });
    return {
      runtime: 'node',
      postMessage(req: BGuardAuditWorkRequest) {
        onAuditReceive?.();
        if (auditMode === 'hang') return;
        if (auditMode === 'memory') {
          queueMicrotask(() => onMsg?.({ type: 'auditMathError', id: req.id, code: 'memory', message: 'b_guard_audit_workspace' }));
          return;
        }
        if (auditMode === 'corrupt') {
          queueMicrotask(() => onMsg?.({ type: 'auditMathResult', id: req.id, certifiedPlan: undefined, rescue: { firstLower: [2, 0, 0], batchLower: [0] }, exchange: {}, marginalBounds: undefined, peakBytes: 0 }));
          return;
        }
        queueMicrotask(() => handler.handle(structuredClone(req)));
      },
      listen(message, error) { onMsg = message; onErr = error; return () => { onMsg = undefined; onErr = undefined; }; },
      terminate() { auditTerminations++; handler.close(); void onErr; },
    };
  };

  // 1. Solver forges delta.upper = -0.01 to try bypassing exchangeUpper hint: must still be rejected!
  const forgeClient = new BGuardClient({
    createWorker: () => createInProcessSolverPort((msg) => {
      if (msg.type === 'result' && msg.output.adaptive) {
        msg.output.adaptive.delta.upper = -0.01;
        msg.output.adaptive.mathematical = 'use_now';
      }
      return msg;
    }),
    createAuditWorker,
  });
  try {
    await assert.rejects(
      forgeClient.request(input, { sessionId: 'forge' }),
      (err: unknown) => err instanceof BGuardRuntimeError && err.code === 'binding' && err.stage === 'client-audit',
    );
  } finally {
    await forgeClient.dispose();
  }

  // 2. Audit worker memory refusal preserves validated current with interruption: 'memory'
  const resilienceClient = new BGuardClient({
    createWorker: () => createInProcessSolverPort(),
    createAuditWorker,
  });
  try {
    auditMode = 'memory';
    const memRes = await resilienceClient.request(input, { sessionId: 'mem-refusal' });
    assert.equal(memRes.receipt.interruption, 'memory');
    assert.equal(memRes.receipt.outputMode, 'current');
    assert.ok(memRes.output.current !== null);

    // 3. Corrupted audit worker fails closed, retires worker, and next request recovers with fresh worker
    const spawnsBeforeCorrupt = auditSpawns;
    auditMode = 'corrupt';
    await assert.rejects(
      resilienceClient.request(input, { sessionId: 'corrupt' }),
      (err: unknown) => err instanceof BGuardRuntimeError && err.code === 'binding' && err.stage === 'client-audit',
    );
    auditMode = 'normal';
    const recovered = await resilienceClient.request(input, { sessionId: 'recovered' });
    assert.equal(recovered.output.status, 'complete');
    assert.equal(recovered.output.adaptive?.actionable, 'no_material_wait');
    assert.ok(auditSpawns > spawnsBeforeCorrupt, 'corrupted audit worker must be retired and replaced');

    // 4. Aborting while audit worker is hung terminates the audit worker and preserves current
    const termsBeforeAbort = auditTerminations;
    auditMode = 'hang';
    const ac = new AbortController();
    onAuditReceive = () => {
      onAuditReceive = undefined;
      queueMicrotask(() => ac.abort());
    };
    const aborted = await resilienceClient.request(input, {
      sessionId: 'abort-audit',
      signal: ac.signal,
    });
    assert.equal(aborted.receipt.interruption, 'aborted');
    assert.ok(auditTerminations > termsBeforeAbort, 'aborting during audit must terminate hung audit worker');
  } finally {
    onAuditReceive = undefined;
    await resilienceClient.dispose();
  }
});

test('prepareBGuardAuditMath keeps client transientBytes at zero when reserve refuses and audit worker treats zero headroom as memory', async () => {
  const { input, admission, request } = await prepareAdaptiveCase('R', 0, [350, 200, 40], 2);
  const output = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);

  // Simulate BGuardClient's raw budget: reserve throws before incrementing, release always subtracts.
  let transientBytes = 0;
  let reserveCalls = 0;
  const ceiling = 4_096; // Smaller than createAdaptiveSource's ~10.6 KB first reservation
  const clientLikeBudget = {
    check() {},
    reserve(bytes: number) {
      reserveCalls++;
      if (transientBytes + bytes > ceiling) throw new BGuardAuditBudgetError();
      transientBytes += bytes;
    },
    release(bytes: number) {
      transientBytes -= bytes;
    },
  };

  assert.throws(
    () => prepareBGuardAuditMath(output, request, admission, 'final', clientLikeBudget),
    (err: unknown) => err instanceof BGuardAuditBudgetError,
  );
  assert.ok(reserveCalls >= 1, 'createAdaptiveSource should have attempted a reservation');
  assert.equal(transientBytes, 0, 'refused reservation must not under-count client transientBytes');

  // Verify audit worker maps maxManagedPayloadBytes: 0 to code: "memory" (not "error").
  const plan = prepareBGuardAuditMath(output, request, admission, 'final', {
    check() {},
    reserve() {},
    release() {},
  });
  assert.ok(plan !== null);
  const replies: BGuardAuditWorkResponse[] = [];
  const handler = createBGuardAuditWorkerHandler((res) => { replies.push(res); });
  handler.handle({ ...plan.request, id: 7, maxManagedPayloadBytes: 0 });
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.type, 'auditMathError');
  if (replies[0]?.type === 'auditMathError') {
    assert.equal(replies[0].id, 7);
    assert.equal(replies[0].code, 'memory');
  }
});

test('off-main-thread certifyJointSourcePlan matches sync certification, rejects sourceCertificate forgery, and rejects corrupt plan patches', async () => {
  const { input, sid, admission, request } = await prepareAdaptiveCase('R', 0, [200, 100, 20], 2);
  const syncPlan = await prepareJointSourcePlan(input, admission.forecastIdentity, sid, admission.priors, new WorkBudget({}, performance.now()));
  const workerPlan = await prepareJointSourcePlan(input, admission.forecastIdentity, sid, admission.priors, new WorkBudget({}, performance.now()));
  const syncAdmission: ServiceH14Admission = { ...admission, plan: syncPlan };
  const workerAdmission: ServiceH14Admission = { ...admission, plan: workerPlan };
  const output = await runBGuardRequest(request, admission, new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
  assert.equal(output.records.length, 15, 'R0 [200,100,20] solo2d should produce a full 15-day trajectory');
  assert.equal(workerAdmission.plan.spectralCertified, false);

  const unlimitedBudget = { check() {}, reserve() {}, release() {} };
  const plan = prepareBGuardAuditMath(output, request, workerAdmission, 'final', unlimitedBudget);
  assert.ok(plan !== null);
  assert.equal(plan.request.needCertifyPlan, true);

  const replies: BGuardAuditWorkResponse[] = [];
  const auditHandler = createBGuardAuditWorkerHandler((res) => { replies.push(res); });
  auditHandler.handle({ ...plan.request, id: 11, maxManagedPayloadBytes: 64 * 1024 * 1024 });
  assert.equal(replies.length, 1);
  const reply = replies[0]!;
  assert.equal(reply.type, 'auditMathResult');
  if (reply.type !== 'auditMathResult') throw new Error('expected auditMathResult');
  assert.ok(reply.certifiedPlan !== undefined);
  assert.throws(
    () => validateBGuardAuditMathResponse(plan, 11, { ...reply, shifted: 'deferred' }, 64 * 1024 * 1024),
    /b_guard_audit_worker_shifted/,
  );

  const precomputed = validateBGuardAuditMathResponse(plan, 11, reply, 64 * 1024 * 1024);
  assert.ok(precomputed.certifiedPlan !== undefined);
  assertBGuardOutput(output, request, workerAdmission, 'final', unlimitedBudget, precomputed);
  assert.equal(workerAdmission.plan.spectralCertified, true);

  // Compare against synchronous certifyJointSourcePlan on identical uncertified input.
  certifyJointSourcePlan(syncAdmission.plan, syncAdmission.priors, unlimitedBudget);
  assert.deepEqual(workerAdmission.plan.hostWork, syncAdmission.plan.hostWork);
  assert.equal(workerAdmission.plan.hostPerformedWork, syncAdmission.plan.hostPerformedWork);
  for (let day = 1; day <= 14; day++) {
    assert.deepEqual(workerAdmission.plan.dates[day]!.window, syncAdmission.plan.dates[day]!.window);
    assert.equal(workerAdmission.plan.dates[day]!.sourceL1Upper, syncAdmission.plan.dates[day]!.sourceL1Upper);
    assert.equal(workerAdmission.plan.dates[day]!.positiveZeroKitCohort, syncAdmission.plan.dates[day]!.positiveZeroKitCohort);
  }

  // Corrupt certifiedPlan patches must fail closed before reaching assertBGuardOutput.
  const badL1Reply: BGuardAuditWorkResponse = structuredClone(reply);
  badL1Reply.certifiedPlan!.days[0]!.sourceL1Upper = 3;
  assert.throws(
    () => validateBGuardAuditMathResponse(plan, 11, badL1Reply, 64 * 1024 * 1024),
    /b_guard_audit_worker_plan/,
  );

  const badWorkReply: BGuardAuditWorkResponse = structuredClone(reply);
  badWorkReply.certifiedPlan!.hostPerformedWork += 1;
  assert.throws(
    () => validateBGuardAuditMathResponse(plan, 11, badWorkReply, 64 * 1024 * 1024),
    /b_guard_audit_worker_plan/,
  );

  // Full BGuardClient seam: solver forging certificate.sourceL1UpperByDay on a 15-day run must still be rejected.
  function createTamperedSolverPort(): BGuardWorkerPort {
    let onMsg: ((value: BGuardRuntimeMessage) => void) | undefined;
    const handler = createBGuardWorkerHandler((msg) => {
      const out = structuredClone(msg);
      if (out.type === 'result' && out.output.certificate) {
        out.output.certificate.sourceL1UpperByDay[1] = 0.999999;
      }
      queueMicrotask(() => onMsg?.(out));
    }, loaders);
    return {
      runtime: 'node',
      postMessage(req: BGuardRuntimeRequest) { queueMicrotask(() => { void handler.handle(structuredClone(req)); }); },
      listen(message) { onMsg = message; return () => { onMsg = undefined; }; },
      terminate() { handler.close(); },
    };
  }
  const createAuditWorker = (): BGuardAuditWorkerPort => {
    let onMsg: ((value: BGuardAuditWorkResponse) => void) | undefined;
    const handler = createBGuardAuditWorkerHandler((res) => { queueMicrotask(() => onMsg?.(structuredClone(res))); });
    return {
      runtime: 'node',
      postMessage(req: BGuardAuditWorkRequest) { queueMicrotask(() => handler.handle(structuredClone(req))); },
      listen(message) { onMsg = message; return () => { onMsg = undefined; }; },
      terminate() { handler.close(); },
    };
  };
  const forgeClient = new BGuardClient({ createWorker: createTamperedSolverPort, createAuditWorker });
  const signedInput: BGuardInput = { ...input, forecastPublication: await signPublication(input.snapshot) };
  try {
    await assert.rejects(
      forgeClient.request(signedInput, { sessionId: 'forge-15d-cert' }),
      (err: unknown) => err instanceof BGuardRuntimeError && err.code === 'binding' && err.stage === 'client-audit',
    );
  } finally {
    await forgeClient.dispose();
  }
});

test('audit shift deferral compares the exact first delay and the audited lower bound', () => {
  const start = Date.parse(asOf);
  // A 9/16 day wait and one more day's tolerance equal 1/256 exactly.
  const at = start + 9 * GAME_DAY_MS / 16;
  const cut = 255 / 256;
  assert.equal(mayDeferOpeningShift(true, start, at, cut), true);
  assert.equal(mayDeferOpeningShift(true, start, at, down(cut)), false);
  assert.equal(mayDeferOpeningShift(true, start, at, up(cut)), true);
  assert.equal(mayDeferOpeningShift(true, start, at - 1, cut), false);
  assert.equal(mayDeferOpeningShift(true, start, at + 1, cut), true);
  assert.equal(mayDeferOpeningShift(false, start, at, 1), false);
  for (const t of [undefined, NaN, Infinity, start, start - 1, at + 0.5, start + GAME_DAY_MS + 1]) {
    assert.equal(mayDeferOpeningShift(true, start, t, 1), false);
  }
  for (const lower of [undefined, NaN, Infinity, -0.1, up(1)]) {
    assert.equal(mayDeferOpeningShift(true, start, at, lower), false);
  }
  for (let i = 1; i <= 1024; ++i) {
    const dt = Math.floor(i * GAME_DAY_MS / 1024);
    const floor = 1 - (GAME_DAY_MS + dt) / (400 * GAME_DAY_MS);
    for (const v of [down(floor), floor, up(floor)]) {
      // Near one each binary64 value is an integer multiple of 2^-53.
      const ticks = BigInt((1 - v) * 2 ** 53);
      const fits = 400n * BigInt(GAME_DAY_MS) * ticks <= (BigInt(GAME_DAY_MS + dt) << 53n);
      assert.equal(mayDeferOpeningShift(true, start, start + dt, v), fits);
    }
  }
});

test('a deferred opening shift is never cached as absence of a proof', async () => {
  const { input, request, admission } = await prepareAdaptiveCase('SR', 11, [34, 48, 66], 0);
  const output = await runBGuardRequest(request, admission,
    new ServiceH14WorkBudget(input, {}, performance.now()), undefined, loaders);
  assert.equal(output.earlyCertification?.kind, 'adaptive_d0_bound');
  const budget = { check() {}, reserve() {}, release() {} };
  const plan = prepareBGuardAuditMath(output, request, admission, 'final', budget);
  assert.ok(plan?.request.shiftSchedule?.openingOnly);
  const replies: BGuardAuditWorkResponse[] = [];
  const handler = createBGuardAuditWorkerHandler(r => replies.push(r));
  const limit = 64 * 1024 * 1024;
  handler.handle({ ...plan.request, id: 17, maxManagedPayloadBytes: limit });
  const reply = replies[0]!;
  assert.equal(reply.type, 'auditMathResult');
  if (reply.type !== 'auditMathResult') throw new Error('audit reply missing');
  assert.equal(reply.shifted, 'deferred');
  const checked = validateBGuardAuditMathResponse(plan, 17, reply, limit);
  assert.equal(checked.shiftMemo, undefined);
  assertBGuardOutput(output, request, admission, 'final', budget, checked);
  const tampered = structuredClone(output);
  tampered.adaptive!.delta.upper = -0.05;
  assert.throws(() => assertBGuardOutput(tampered, request, admission, 'final', budget, checked),
    /b_guard_binding_adaptive_decision/);
});
