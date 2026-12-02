import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { createCertifiedForecastIdentity } from '../../shared/certifiedForecastIdentity.ts';
import { encode } from '../certified/game.ts';
import { validate } from '../certified/validation.ts';
import { certifiedWorkerFixture } from '../certifiedRuntime/integrationFixture.ts';
import { runServiceH14Request } from './controller.ts';
import { SERVICE_H14_NATIVE_PIN } from './loader.ts';
import { SERVICE_H14_PROFILE } from './profile.ts';
import { prepareJointSourcePlan } from './sourcePlan.ts';
import { ServiceH14WorkBudget } from './workBudget.ts';

const readWasm = async () =>
  new Uint8Array(await readFile(new URL(`../../public${SERVICE_H14_NATIVE_PIN.assetPath}`, import.meta.url)));

async function solveCurrent(
  grade: 'R' | 'SR',
  level: number,
  exp: number,
  stock: [number, number, number],
  batchLimit: number,
) {
  const base = await certifiedWorkerFixture();
  const input = {
    ...base,
    grade,
    level,
    exp,
    stock,
    receivedEventIds: [],
    computeWaiting: false,
    computeMinimumWait: false,
    batchLimit,
  };
  const sid = encode(grade, level, exp);
  const started = performance.now();
  const budget = new ServiceH14WorkBudget(input, { deadlineAt: started + 15_000, finalDeadlineAt: started + 15_000 }, started);
  const check = () => budget.checkNumerical();
  const priors = validate(input, check);
  const forecastIdentity = await createCertifiedForecastIdentity(input.snapshot);
  const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, { check, reserve() { check(); }, release() {} });
  return runServiceH14Request(
    {
      type: 'calculate',
      id: 1,
      generation: 1,
      sessionId: `nmax-${grade}${level}-${batchLimit}`,
      input,
      inputSha256: '0'.repeat(64),
      forecastIdentity,
      profile: SERVICE_H14_PROFILE,
      deadlineAt: started + 15_000,
    },
    { forecastIdentity, inputSha256: '0'.repeat(64), plan, priors, workspaceBound: 0, retainedBytes: 0, conditionalUntil: started + 60_000, release() {} },
    budget,
    undefined,
    readWasm,
  );
}

describe('n_max batchLimit integration', () => {
  it('expands SR5 (150/40/15) from blue×10 to blue×15 with identical exact SR15 probability', async () => {
    const cap10 = await solveCurrent('SR', 5, 0, [150, 40, 15], 10);
    const cap15 = await solveCurrent('SR', 5, 0, [150, 40, 15], 15);

    expect(cap10.current?.kit).toBe('blue');
    expect(cap10.current?.uses).toBe(10);
    expect(cap10.current?.pieces).toBe(100);

    expect(cap15.current?.kit).toBe('blue');
    expect(cap15.current?.uses).toBe(15);
    expect(cap15.current?.pieces).toBe(150);
    expect(cap15.current?.value.successP).toEqual(cap10.current?.value.successP);
    expect(cap15.current?.value.expectedTotalConsumptionC).toEqual(cap10.current?.value.expectedTotalConsumptionC);
  });

  it('keeps R0 (200/100/50) purple batch unchanged under batchLimit 15', async () => {
    const cap10 = await solveCurrent('R', 0, 0, [200, 100, 50], 10);
    const cap15 = await solveCurrent('R', 0, 0, [200, 100, 50], 15);

    expect(cap15.current?.kit).toBe('purple');
    expect(cap15.current?.uses).toBe(cap10.current?.uses);
    expect(cap15.current?.uses).toBeLessThanOrEqual(2);
    expect(cap15.current?.value.successP).toEqual(cap10.current?.value.successP);
  });

  it('exercises full 15-day waiting and adaptive scoring with batchLimit 15 on SR5 (150/40/15)', async () => {
    const base = await certifiedWorkerFixture();
    const input = {
      ...base,
      grade: 'SR' as const,
      level: 5,
      exp: 0,
      stock: [150, 40, 15] as [number, number, number],
      receivedEventIds: [],
      computeWaiting: true,
      computeMinimumWait: false,
      batchLimit: 15,
      forecastPublication: { pointer: { statement: '{}', signature: '' }, artifact: { authorization: { statement: '{}', signature: '' }, candidate: '{}' } },
    };
    const sid = encode(input.grade, input.level, input.exp);
    const started = performance.now();
    const budget = new ServiceH14WorkBudget(input, { deadlineAt: started + 20_000, finalDeadlineAt: started + 20_000 }, started);
    const check = () => budget.checkNumerical();
    const priors = validate(input, check);
    const forecastIdentity = await createCertifiedForecastIdentity(input.snapshot);
    const plan = await prepareJointSourcePlan(input, forecastIdentity, sid, priors, { check, reserve() { check(); }, release() {} });
    const res = await runServiceH14Request(
      {
        type: 'calculate',
        id: 2,
        generation: 1,
        sessionId: 'nmax-sr5-adaptive-15',
        input,
        inputSha256: '0'.repeat(64),
        forecastIdentity,
        profile: SERVICE_H14_PROFILE,
        deadlineAt: started + 20_000,
      },
      { forecastIdentity, inputSha256: '0'.repeat(64), plan, priors, workspaceBound: 0, retainedBytes: 0, conditionalUntil: started + 60_000, release() {} },
      budget,
      undefined,
      readWasm,
    );

    expect(res.status).toBe('complete');
    expect(res.records).toHaveLength(15);
    expect(res.current?.kit).toBe('blue');
    expect(res.current?.uses).toBe(15);
    expect(res.records[1]?.batchEvidence?.uses).toBe(15);
    expect(res.adaptive).toBeDefined();
    expect(res.adaptive?.practicalBatchUses).toBeLessThanOrEqual(15);
  });
});
