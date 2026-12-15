import { toWire, type Q } from '../../shared/certifiedRational.ts';
import { certifiedRecurringRate } from '../../shared/certifiedSupply.ts';
import type { ExactTriple } from '../certified/types.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import type { BGuardInput } from './types.ts';
import type { createBGuardRequestSession } from './wasmBackend.ts';

export function prepareH14Fixture(session: ReturnType<typeof createBGuardRequestSession>, input: BGuardInput,
  priors: readonly Q[], plan: JointSourcePlan, expected?: ExactTriple) {
  const [b, p, y] = certifiedRecurringRate(input.snapshot, input.cohortWeights);
  const rates: ExactTriple = [toWire(b), toWire(p), toWire(y)];
  const { current } = session.solveCurrent({
    model: 'B-Guard', grade: input.grade, level: input.level, exp: input.exp, stock: input.stock,
    basis: input.priceBasisStock ?? input.stock, batchLimit: input.batchLimit ?? 10, rates,
  });
  return { current, ...session.openH14(input, plan.sid, priors, plan, expected ?? rates) };
}
