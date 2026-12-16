import assert from 'node:assert/strict';
import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after as nodeAfter, test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker, workerData } from 'node:worker_threads';
import { fromWire, q, toWire, type Q } from '../../shared/certifiedRational.ts';
import {
  buildCertifiedSupplySnapshot, certifiedCohortWeights, certifiedRecurringRate, isCertifiedEventClaimable,
  viewCertifiedSupplySnapshot, type CertifiedSupplyEvent, type CertifiedSupplySnapshot,
} from '../../shared/certifiedSupply.ts';
import { forecastVersionsForSnapshot } from '../../shared/certifiedVersionPolicy.ts';
import {
  publicationBytesHash, publicationDomains, type ArtifactStatement, type PointerStatement, type PublicationBytes,
} from '../../shared/forecastPublicationBytes.ts';
import { gameDayKey } from '../../shared/gameDay.ts';
import { encode } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import type { BGuardClient, BGuardWorkerPort } from './client.ts';
import type { BGuardInput, BGuardOutput } from './types.ts';
import type { BGuardRuntimeMessage, BGuardRuntimeRequest } from './workerHandler.ts';

const require = createRequire(import.meta.url);
type Fault = 'current-trap' | 'current-refusal' | 'future-trap' | 'future-refusal';
type WorkerOptions = { bGuardEntry: string; counters: SharedArrayBuffer; fault?: Fault };

// Only the isolated test Worker observes file reads / instance creation and injects native ABI failures.
async function launch({ bGuardEntry, counters, fault }: WorkerOptions) {
  const counts = new Int32Array(counters);
  fs.readFile = new Proxy(fs.readFile, {
    apply(target, self, args) {
      if (String(args[0]).endsWith('.wasm')) Atomics.add(counts, 0, 1);
      return Reflect.apply(target, self, args);
    },
  });
  syncBuiltinESMExports();
  WebAssembly.Instance = new Proxy(WebAssembly.Instance, {
    construct(target, args) {
      const instance: WebAssembly.Instance = Reflect.construct(target, args);
      const native = instance.exports;
      Atomics.add(counts, 1, 1);
      if (!('b_guard_solve' in native)) return instance;
      if (fault?.startsWith('current')) {
        return { exports: { ...native,
          b_guard_solve() {
            if (fault === 'current-refusal') return 0;
            throw new WebAssembly.RuntimeError('allocation denied');
          },
          b_guard_allocation_denied: () => 1,
        } };
      }
      if (fault?.startsWith('future')) {
        let acked = false;
        return { exports: { ...native,
          b_guard_h14_joint_ack(day: number, deadline: number, host: number) {
            const status = (native['b_guard_h14_joint_ack'] as (...args: number[]) => number)(day, deadline, host);
            acked = status === 0;
            return status;
          },
          b_guard_input(length: number) {
            if (!acked) return (native['b_guard_input'] as (n: number) => number)(length);
            if (fault === 'future-refusal') return 0;
            throw new WebAssembly.RuntimeError('allocation denied');
          },
          b_guard_allocation_denied: () => 1,
        } };
      }
      return { exports: { ...native,
        b_guard_h14_prepare(deadline: number, host: number) {
          Atomics.add(counts, 2, 1);
          return (native['b_guard_h14_prepare'] as (...args: number[]) => number)(deadline, host);
        },
      } };
    },
  });
  await import(bGuardEntry);
}

const domains = publicationDomains('timed-v1');
const keyId = 'test-b-guard';
const encoder = new TextEncoder();
async function publish(snapshot: CertifiedSupplySnapshot, signingKey: CryptoKey): Promise<PublicationBytes> {
  async function sign(value: ArtifactStatement | PointerStatement) {
    const statement = JSON.stringify(value);
    const bytes = await crypto.subtle.sign('Ed25519', signingKey, encoder.encode(statement));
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

function period(number: 1 | 2): CertifiedSupplySnapshot {
  const asOf = number === 1 ? '2026-10-13T08:00:00.000Z' : '2026-10-20T08:00:00.000Z';
  const base = buildCertifiedSupplySnapshot({
    asOf, revision: `b-guard-period-${number}`, sourceHash: String(number).repeat(64),
    soloPeriods: [], collaborationPeriods: [], sourceStatus: 'healthy',
  });
  const rule = base.rules[0]!;
  const fixed = 'deterministic:10,10,0', regular = 'regular-box-v1', box = 'box-ii-v1';
  const ref = (lawId: string, count: number) => ({ lawId, count });
  const at = Date.parse(asOf) + (number === 1 ? 1 : 36) * 3_600_000;
  const gameDate = gameDayKey(at);
  const reward: CertifiedSupplyEvent = {
    id: `dispatch:${gameDate}`, gameDate, at: new Date(at).toISOString(), ruleId: rule.id,
    status: 'confirmed', kind: 'dispatch', refs: [number === 1 ? ref(regular, 1) : ref(box, 4)],
  };
  const snapshot = {
    ...base, warnings: [], soloRounds: [],
    events: [...base.events.filter(event => event.kind === 'weekly-kits'), reward],
  };
  if (number === 2) return snapshot;
  // Allowed laws only. Per day: 2027/2200 fixed, 349/44 regular, 1/2 box II.
  return {
    ...snapshot,
    cadence: {
      version: 'observed-mean-thursday-v1', numerator: 15400, denominator: 1, rounds: 2, intervals: 1,
      fromGameDate: '1980-01-03', untilGameDate: '2022-03-03', minimumDays: 15400, maximumDays: 15400,
      sourceStatuses: { as_announced: 2, rescheduled: 0, schedule_changed: 0, reconstructed: 0 }, sourceUrls: [],
    },
    rules: [{
      ...rule, dispatch: [ref(regular, 7)], normalShop: [ref(fixed, 5), ref(regular, 6), ref(box, 3)],
      soloDays: Array.from({ length: 20 }, (_, i) => [
        ref(fixed, i === 0 ? 58 : 49), ref(regular, i < 10 ? 58 : 57), ref(box, 55),
      ]),
    }],
  };
}

type Observations = {
  counters: Int32Array;
  exited: boolean;
  keyed?: boolean;
  parentBasis?: Triple;
  requestBasis?: Triple;
  final?: { price: boolean; prefix: boolean; reason: string | null };
};
type Controls = {
  fault?: Fault;
  send?: (request: BGuardRuntimeRequest) => BGuardRuntimeRequest;
  deliver?: (message: BGuardRuntimeMessage, receive: (message: BGuardRuntimeMessage) => void) => void;
};
const session = { sessionId: 'walk' };
const wire = (n: number, d = 1) => toWire(q(n, d));
function child(input: BGuardInput): BGuardInput {
  return { ...input, stock: [10, 20, 20], exp: 2800 };
}
function noH14(output: BGuardOutput, worker: Observations) {
  assert.equal(output.diagnostics['h14Loaded'], false);
  assert.equal(output.diagnostics['h14WasmLinearBytes'], 0);
  assert.deepEqual([...worker.counters], [1, 1, 0], 'one WASM read and instance without H14 preparation');
  assert.equal(output.records.length, 1);
  assert.equal(output.decision.status, 'unavailable');
}

async function registerTests() {
  const vitest = process.env['VITEST'] ? await import('vitest') : undefined;
  const test: (name: string, body: () => Promise<void>) => void = vitest?.test ?? nodeTest;
  const after = vitest?.afterAll ?? nodeAfter;
  const keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64');
  const directory = await mkdtemp(join(tmpdir(), 'b-guard-'));
  after(() => rm(directory, { recursive: true, force: true }));
  const url = (name: string) => pathToFileURL(join(directory, `${name}.mjs`));
  const { build }: typeof import('esbuild') = require('esbuild');
  const options = {
    bundle: true, platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' }, outdir: directory,
  } as const;
  await build({
    ...options, entryPoints: ['src/bGuard/client.ts', 'src/bGuard/nodeWorker.ts'],
    define: { 'import.meta.env': JSON.stringify({
      VITE_FORECAST_RUNTIME: 'staging', VITE_FORECAST_TIMED_V1_PUBLIC_KEY_ID: keyId,
      VITE_FORECAST_TIMED_V1_PUBLIC_KEY_BASE64: publicKey,
    }) },
  });
  await build({
    ...options, stdin: { resolveDir: import.meta.dirname, sourcefile: 'oracle.ts', contents: `
      export { WasmKernel } from '../certified/wasmBackend.ts';
      export { ServiceH14WorkBudget } from '../serviceH14/workBudget.ts';
      export { loadServiceH14Module, SERVICE_H14_NATIVE_PIN } from '../serviceH14/loader.ts';
      export { classifyProbabilityOnlyH14 } from './h14Probability.ts';
    ` },
  });
  const { BGuardClient, BGuardRuntimeError }: typeof import('./client.ts') = await import(url('client').href);
  const { WasmKernel, ServiceH14WorkBudget, loadServiceH14Module, SERVICE_H14_NATIVE_PIN, classifyProbabilityOnlyH14 }:
    typeof import('../certified/wasmBackend.ts') & typeof import('../serviceH14/workBudget.ts')
    & typeof import('../serviceH14/loader.ts') & typeof import('./h14Probability.ts') = await import(url('stdin').href);
  const oracle = await loadServiceH14Module(() => readFile(`public${SERVICE_H14_NATIVE_PIN.assetPath}`));
  function primary(input: BGuardInput) {
    const kernel = new WasmKernel(oracle, new ServiceH14WorkBudget(input, {}, performance.now()));
    const sid = encode(input.grade, input.level, input.exp);
    try {
      const pricing = kernel.prepare(input, sid, certifiedCohortWeights(undefined, input.snapshot.version));
      kernel.initialize(pricing.weights.map(fromWire) as [Q, Q, Q]);
      return kernel.current(sid, input).value.successP;
    } finally { kernel.dispose(); }
  }
  async function signed(snapshot: CertifiedSupplySnapshot): Promise<BGuardInput> {
    return {
      grade: 'SR', level: 14, exp: 2300, stock: [10, 30, 20], batchLimit: 1, asOf: snapshot.asOf,
      computeWaiting: true, computeMinimumWait: false, snapshot: viewCertifiedSupplySnapshot(snapshot, snapshot.asOf),
      forecastPublication: await publish(snapshot, keys.privateKey),
    };
  }
  const first = await signed(period(1)), second = await signed(period(2));
  const withheld = await signed({ ...period(1), revision: 'b-guard-uncertain', sourceStatus: 'uncertain' });
  const rewardAt = '2026-10-13T10:00:00.000Z';
  const claim = { ...first, asOf: rewardAt, snapshot: viewCertifiedSupplySnapshot(first.snapshot, rewardAt) };
  const receivedEventIds = claim.snapshot.events.filter(e => isCertifiedEventClaimable(claim.snapshot, e)).map(e => e.id);
  assert.equal(receivedEventIds.length, 1);
  const claimed = { ...claim, receivedEventIds };
  const runtime = (code: string) => (error: unknown) => error instanceof BGuardRuntimeError && error.code === code;

  async function run(check: (client: BGuardClient, workers: Observations[]) => Promise<void>, controls: Controls = {}) {
    const workers: Observations[] = [];
    const client = new BGuardClient({
      createWorker(): BGuardWorkerPort {
        const counters = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
        const state: Observations = { counters: new Int32Array(counters), exited: false };
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { bGuardEntry: url('nodeWorker').href, counters, fault: workers.length ? undefined : controls.fault },
        });
        workers.push(state);
        worker.once('exit', () => { state.exited = true; });
        return {
          runtime: 'node',
          postMessage(request) {
            if (request.type === 'init') {
              state.keyed = !!request.priceKey;
              if (request.priceParent) state.parentBasis = request.priceParent.basis;
            } else if (request.input.priceBasisStock) state.requestBasis = request.input.priceBasisStock;
            worker.postMessage(controls.send ? controls.send(request) : request);
          },
          terminate: () => worker.terminate(),
          listen(receive, error) {
            const deliver = (message: BGuardRuntimeMessage) => {
              if (message.type === 'result') state.final = {
                price: !!message.priceSeal, prefix: !!message.prefixSeal, reason: message.output.reason,
              };
              if (controls.deliver) controls.deliver(message, receive);
              else receive(message);
            };
            const exited = (code: number) => error(new Error(`unexpected worker exit ${code}`));
            worker.on('message', deliver).on('error', error).on('messageerror', error).on('exit', exited);
            return () => {
              worker.off('message', deliver).off('error', error).off('messageerror', error).off('exit', exited);
            };
          },
        };
      },
    });
    try { await check(client, workers); }
    finally {
      await client.dispose();
      assert.ok(workers.every(worker => worker.exited));
      assert.equal(client.memory().totalPayloadBytes, 0);
    }
  }

  for (const input of [first, second]) {
    test(`signed ${input.snapshot.revision} binds D0, W and the early checkpoint`, () => run(async (client, workers) => {
      const state: BGuardInput = { ...input, stock: [10, 0, 0], exp: 0 };
      const order: string[] = [];
      let partial: BGuardOutput | undefined;
      const { output, receipt } = await client.request(state, {
        ...session, onCurrent(value) { order.push('current'); partial = value; },
      });
      order.push('result');
      assert.deepEqual(order, ['current', 'result']);
      assert.equal(receipt.interruption, null);
      assert.equal(output.status, 'complete', output.reason ?? 'incomplete H14');
      assert.equal(output.current?.h7Applied, false);
      assert.equal(output.diagnostics['h7Applied'], false);
      assert.ok(Number(output.diagnostics['bGuardLinearBytes']) > 0);
      // Both signed SR14 fixtures certify immediately at D0 via adaptive_d0_bound (SR14 lastLevel theorem).
      assert.equal(output.earlyCertification?.kind, 'adaptive_d0_bound');
      assert.equal(output.records.length, 1);
      assert.equal(output.diagnostics['h14Loaded'], false);
      assert.deepEqual([...workers[0]!.counters], [1, 1, 0]);
      assert.equal(output.adaptive?.mathematical, 'use_now');
      assert.equal(output.adaptive?.actionable, 'no_material_wait');
      assert.equal(output.adaptive?.firstKit, 'blue');
      assert.ok(output.adaptive && output.adaptive.practicalBatchUses >= 1);
      assert.deepEqual(output.records[0]!.exactP, primary(state));
      assert.deepEqual(output.records[0]!.exactP, wire(1, 10));
      assert.deepEqual(output.current.value.successP, output.records[0]!.exactP);
      assert.deepEqual(output.decision, classifyProbabilityOnlyH14(output.records, output.current, null, output.earlyCertification));
      assert.equal(partial?.records.length, 1);
      assert.deepEqual(partial.current, output.current);
      assert.deepEqual(partial.records[0], output.records[0]);
    }));
  }

  for (const boundary of ['client', 'worker']) {
    test(`a changed signed statement fails Ed25519 verification at the ${boundary}`, async () => {
      const bad = structuredClone(first);
      bad.forecastPublication!.artifact!.authorization.statement += ' ';
      await run(async client => {
        await assert.rejects(client.request(boundary === 'client' ? bad : first, session),
          e => e instanceof BGuardRuntimeError && e.code === 'binding' && e.stage === `${boundary}-admission`
            && e.message.includes('publication_invalid_signature'));
      }, {
        send: req => boundary === 'worker' && req.type === 'calculate' ? { ...req, input: bad } : req,
      });
    });
  }

  for (const [input, status, reason] of [
    [{ ...first, computeWaiting: false }, 'incomplete', 'waiting_not_requested'],
    [claim, 'claim_required', 'current_claimable_unreceived'],
    [withheld, 'withheld', 'forecast_source_withheld'],
  ] as const) {
    test(`${reason} returns real Current without preparing H14`, () => run(async (client, workers) => {
      const { output } = await client.request(input, session);
      assert.equal(output.status, status);
      assert.equal(output.reason, reason);
      assert.equal(output.current?.kit, 'purple');
      noH14(output, workers[0]!);
    }));
  }

  test('the stock Node client independently admits the bundled prepareCertifiedForecast fixture', async () => {
    const { build: viteBuild }: typeof import('vite') = require('vite');
    const outDir = join(directory, 'bundled');
    await viteBuild({
      configFile: false, publicDir: false, logLevel: 'error', cacheDir: join(directory, 'cache'),
      build: { outDir, ssr: true, rollupOptions: {
        input: ['src/bGuard/nodeClient.ts', 'src/bGuard/nodeWorker.ts', 'src/certifiedRuntime/integrationFixture.ts'],
        output: { entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' },
      } },
    });
    const { createNodeBGuardClient }: typeof import('./nodeClient.ts') = await import(url('bundled/nodeClient').href);
    const { certifiedWorkerFixture }: typeof import('../certifiedRuntime/integrationFixture.ts') =
      await import(url('bundled/integrationFixture').href);
    const client = createNodeBGuardClient(url('bundled/nodeWorker'));
    try {
      const { output } = await client.request(await certifiedWorkerFixture(false), session);
      assert.equal(output.status, 'withheld');
      assert.equal(output.current?.kit, 'blue');
      assert.deepEqual(output.records[0]?.exactP, wire(1));
      assert.equal(output.diagnostics['h14Loaded'], false);
    } finally { await client.dispose(); }
  });

  test('a replacement Worker inherits the prior basis; a later claim clears the chain', () => run(async (client, workers) => {
    assert.deepEqual(certifiedRecurringRate(first.snapshot).map(toWire), [wire(30), wire(11), wire(1, 10)]);
    const one = await client.request(first, session);
    assert.equal(one.output.status, 'complete');
    assert.equal(one.output.current?.kit, 'purple');
    assert.equal(one.output.current.uses, 1);
    assert.equal(workers[0]!.exited, true);
    const two = await client.request(child(first), { ...session, parentInputHash: one.output.inputSha256 });
    assert.equal(two.receipt.generation, one.receipt.generation + 1);
    assert.equal(workers[1]!.keyed, true);
    assert.deepEqual(workers[1]!.parentBasis, first.stock);
    assert.deepEqual(workers[1]!.requestBasis, first.stock);
    assert.equal(two.output.status, 'complete');
    assert.equal(two.output.current?.kit, 'purple');
    assert.deepEqual(two.output.current.value.depletionRiskD, wire(0));
    const end: BGuardInput = { ...claimed, stock: [10, 10, 20], level: 15, exp: 0 };
    const three = await client.request(end, { ...session, parentInputHash: two.output.inputSha256 });
    assert.equal(three.output.current?.status, 'complete');
    assert.equal(workers[2]!.parentBasis, undefined);
    assert.equal(workers[2]!.requestBasis, undefined);
  }));

  for (const reset of ['receipt', 'limit', 'session']) {
    test(`changing ${reset} starts fresh prices and selects blue instead of purple`, () => run(async (client, workers) => {
      const one = await client.request(first, session);
      const input = child(reset === 'receipt' ? claimed : first);
      if (reset === 'limit') input.batchLimit = 15;
      const options = reset === 'session' ? { sessionId: 'new' } : { ...session, parentInputHash: one.output.inputSha256 };
      const two = await client.request(input, options);
      assert.equal(two.output.status, 'complete');
      assert.equal(workers[1]!.parentBasis, undefined);
      assert.equal(workers[1]!.requestBasis, undefined);
      assert.equal(two.output.current?.kit, 'blue');
      assert.deepEqual(two.output.current.value.depletionRiskD, wire(1));
    }));
  }

  test('callers cannot inject a basis or parent, lie about the predecessor, or replay across sessions', () => run(async client => {
    await assert.rejects(client.request({ ...first, priceBasisStock: first.stock }, session), /b_guard_injected_price_basis/);
    await assert.rejects(client.request({ ...first, priceParent: 'injected' }, session), /b_guard_injected_price_basis/);
    await client.request(first, session);
    await assert.rejects(client.request(child(first), { ...session, parentInputHash: '0'.repeat(64) }), /b_guard_price_parent_mismatch/);
    const one = await client.request(first, session);
    await assert.rejects(client.request(child(first), { sessionId: 'new', parentInputHash: one.output.inputSha256 }),
      /b_guard_price_lineage/);
  }));

  for (const interruption of ['aborted', 'deadline'] as const) {
    for (const phase of ['before', 'after']) {
      test(`${interruption} ${phase} Current retires the Worker and preserves only validated evidence`, async () => {
        const abort = new AbortController();
        const { mock }: typeof import('node:test') = require('node:test');
        const deadline = 3000;
        const interrupt = () => interruption === 'aborted' ? abort.abort() : mock.timers.tick(deadline);
        const checkpoints: BGuardOutput[] = [];
        await run(async (client, workers) => {
          if (interruption === 'deadline') mock.timers.enable({ apis: ['setTimeout'] });
          try {
            const pending = client.request(first, {
              ...session, signal: abort.signal, totalDeadlineMs: deadline,
              onCurrent(output) {
                checkpoints.push(structuredClone(output));
                output.current = null;
                output.records.length = 0;
                if (phase === 'after') interrupt();
              },
            });
            if (phase === 'before') {
              await assert.rejects(pending, runtime(interruption));
              assert.equal(checkpoints.length, 0);
            } else {
              const result = await pending;
              assert.equal(result.receipt.interruption, interruption);
              assert.equal(result.receipt.outputMode, 'current');
              assert.equal(checkpoints.length, 1);
              assert.deepEqual(result.output, checkpoints[0]);
              assert.equal(result.output.current?.kit, 'purple');
            }
          } finally { if (interruption === 'deadline') mock.timers.reset(); }
          const recovered = await client.request(first, session);
          assert.equal(recovered.output.status, 'complete');
          assert.equal(recovered.receipt.generation, 2);
          assert.equal(workers[0]!.exited, true);
        }, {
          deliver(message, receive) {
            receive(message);
            if (message.generation === 1 && message.type === 'computeStarted' && phase === 'before') interrupt();
          },
        });
      });
    }
  }

  test('superseding a running request rejects the predecessor, not its replacement', async () => {
    let notify!: () => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    await run(async client => {
      const old = client.request(first, session);
      await Promise.race([started, old.then(() => assert.fail('no computeStarted'))]);
      const rejected = assert.rejects(old, runtime('superseded'));
      const next = client.request(second, session);
      await rejected;
      const result = await next;
      assert.equal(result.output.status, 'complete');
      assert.equal(result.output.forecastIdentity.snapshotRevision, second.snapshot.revision);
    }, {
      deliver(message, receive) {
        receive(message);
        if (message.type === 'computeStarted') notify();
      },
    });
  });

  const h14First: BGuardInput = { ...second, grade: 'SR', level: 13, stock: [0, 30, 0], exp: 0 };
  const h14Child = (input: BGuardInput): BGuardInput => ({ ...input, stock: [0, 20, 0], exp: 500 });

  test('p0 = 1 certifies immediately at D0 without preparing H14', () => run(async (client, workers) => {
    const { output, receipt } = await client.request(first, session);
    assert.equal(receipt.interruption, null);
    assert.equal(output.status, 'complete');
    assert.equal(output.records.length, 1);
    assert.equal(output.decision.status, 'use_now');
    assert.equal(output.decision.horizon, 14);
    assert.equal(output.earlyCertification?.kind, 'p0_ceiling');
    assert.equal(output.adaptive?.actionable, 'no_material_wait');
    assert.equal(output.adaptive?.mathematical, 'use_now');
    assert.equal(output.diagnostics['h14Loaded'], false);
    assert.equal(output.diagnostics['h14WasmLinearBytes'], 0);
    assert.deepEqual([...workers[0]!.counters], [1, 1, 0]);
  }));

  test('non-SR14 H14 stream emits B-Guard batchEvidence and audited adaptive verdict, rejecting adaptive/batch/portable forgeries', async () => {
    let captured: BGuardOutput | undefined;
    await run(async (client, workers) => {
      const { output, receipt } = await client.request(h14First, session);
      captured = output;
      assert.equal(receipt.interruption, null);
      assert.equal(output.status, 'complete');
      assert.equal(output.diagnostics['h14Loaded'], true);
      assert.ok(output.records.length >= 2);
      assert.ok(output.records.slice(1).every(r => r.batchEvidence?.kit === 'purple' && r.batchEvidence.uses === 1));
      assert.ok(output.adaptive !== undefined);
      assert.deepEqual([...workers[0]!.counters], [1, 1, 1], 'D0 and H14 must share a single module and instance');
    });
    assert.ok(captured?.adaptive);
    for (const mutate of [
      (out: BGuardOutput) => { out.adaptive!.actionable = out.adaptive!.actionable === 'wait' ? 'no_material_wait' : 'wait'; },
      (out: BGuardOutput) => { out.records[1]!.batchEvidence!.mean.lower = Math.min(1, out.records[1]!.batchEvidence!.mean.upper + 0.01); },
      (out: BGuardOutput) => { out.diagnostics['portableToll'] = true; },
    ]) {
      await run(async client => {
        await assert.rejects(client.request(h14First, session),
          e => e instanceof BGuardRuntimeError && e.code === 'binding' && e.stage === 'client-audit');
      }, {
        deliver(message, receive) {
          if (message.type === 'result') {
            const forged = structuredClone(message);
            mutate(forged.output);
            receive(forged);
            return;
          }
          receive(message);
        },
      });
    }
  });

  for (const kind of ['throw', 'reject']) {
    test(`observer ${kind} and mutation cannot change validated Current`, () => run(async client => {
      const result = await client.request(h14First, {
        ...session, onCurrent(output) {
          output.current!.kit = 'yellow';
          output.records.length = 0;
          if (kind === 'throw') throw new Error('observer');
          return Promise.reject(new Error('observer'));
        },
      });
      assert.equal(result.receipt.observerCallbackFailureCount, 1);
      assert.equal(result.output.status, 'complete');
      assert.equal(result.output.current?.kit, 'purple');
      assert.equal(result.output.diagnostics['h14Loaded'], true);
      assert.ok(result.output.records.length >= 2);
      assert.ok(result.output.adaptive !== undefined);
    }));
  }

  test('late retired-port, stale-generation and wrong-ID replies cannot replace the active parent', async () => {
    let retired: ((message: BGuardRuntimeMessage) => void) | undefined;
    let injected = false;
    await run(async client => {
      await client.request(second, session);
      const valid = await client.request(first, session);
      assert.ok(injected);
      assert.equal(valid.output.status, 'complete');
      const next = await client.request(child(first), { ...session, parentInputHash: valid.output.inputSha256 });
      assert.equal(next.output.current?.kit, 'purple');
      assert.deepEqual(next.output.current.value.depletionRiskD, wire(0));
    }, {
      deliver(message, receive) {
        if (message.generation === 1) retired = receive;
        if (message.generation === 2 && message.type === 'current') {
          const forged = { ...message, type: 'result' as const, output: { ...message.output, current: null } };
          retired!(forged);
          receive({ ...forged, generation: 1 });
          receive({ ...forged, id: message.id - 1 });
          injected = true;
        }
        receive(message);
      },
    });
  });

  for (const fault of ['current-trap', 'current-refusal', 'future-trap', 'future-refusal'] as const) {
    test(`${fault} terminates cleanly; only a committed orderly prefix carries price authority`, () => run(async (client, workers) => {
      const reason = fault.endsWith('-trap') ? 'b_guard_wasm_allocation_trap' : 'managed_payload_ceiling';
      const pending = client.request(h14First, session);
      const authorized = fault === 'future-refusal';
      let hash: string | undefined;
      if (fault.startsWith('current')) {
        await assert.rejects(pending, e => runtime('memory')(e) && e instanceof Error && e.message === reason);
      } else {
        const result = await pending;
        hash = result.output.inputSha256;
        assert.equal(result.receipt.interruption, 'memory');
        assert.equal(result.receipt.interruptionReason, reason);
        assert.equal(result.receipt.outputMode, authorized ? 'result' : 'current');
        assert.deepEqual(result.output.records.map(r => r.day), authorized ? [0, 1] : [0]);
        assert.equal(result.output.decision.status, 'unavailable');
        assert.equal(result.output.prefixDecision?.scope, authorized ? 'prefix-only' : undefined);
      }
      assert.equal(workers[0]!.exited, true);
      assert.deepEqual(workers[0]!.final, { price: authorized, prefix: authorized, reason });
      if (!authorized && hash) {
        await assert.rejects(client.request(h14Child(h14First), { ...session, parentInputHash: hash }), /b_guard_price_parent_mismatch/);
      }
      const recovered = authorized && hash
        ? await client.request(h14Child(h14First), { ...session, parentInputHash: hash })
        : await client.request(h14First, session);
      assert.equal(recovered.receipt.generation, 2);
      assert.equal(recovered.receipt.interruption, null);
      assert.equal(recovered.output.status, 'complete');
      assert.equal(recovered.output.current?.kit, 'purple');
    }, { fault }));
  }

  test('browser runtime retains retired payload bytes until replacement Worker initComplete', async () => {
    const workers: Worker[] = [];
    const client = new BGuardClient({
      createWorker(): BGuardWorkerPort {
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { bGuardEntry: url('nodeWorker').href, counters: new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT) },
        });
        workers.push(worker);
        return {
          runtime: 'browser',
          postMessage: message => worker.postMessage(message),
          terminate: () => { void worker.terminate(); },
          listen(receive, error) {
            const exited = (code: number) => error(new Error(`unexpected worker exit ${code}`));
            worker.on('message', receive).on('error', error).on('messageerror', error).on('exit', exited);
            return () => {
              worker.off('message', receive).off('error', error).off('messageerror', error).off('exit', exited);
            };
          },
        };
      },
    });
    try {
      const done = await client.request({ ...first, computeWaiting: false }, session);
      assert.equal(done.output.current?.kit, 'purple');
      await new Promise(resolve => setImmediate(resolve));
      // Browser terminate() is not a reclamation ack: retired bytes stay held until replacement initComplete.
      assert.ok(client.memory().retiredPayloadBytes > 0);
      assert.equal(client.memory().reservedResponseCapacityBytes, 0);
      let retiredDuringSecond: number | undefined;
      const next = await client.request({ ...first, computeWaiting: false }, {
        ...session,
        onCurrent() { retiredDuringSecond = client.memory().retiredPayloadBytes; },
      });
      assert.equal(next.receipt.generation, 2);
      assert.equal(retiredDuringSecond, 0);
      assert.ok(client.memory().retiredPayloadBytes > 0);
    } finally {
      await client.dispose();
      await Promise.allSettled(workers.map(w => w.terminate()));
    }
  });
}

if (workerData?.bGuardEntry) await launch(workerData);
else await registerTests();
