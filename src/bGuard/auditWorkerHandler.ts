import type { Q } from '../../shared/certifiedRational.ts';
import { CertifiedLimit, WorkBudget, evidenceBudgetView } from '../certified/budget.ts';
import { KIT_INDICES, type KitIndex, type StateId } from '../certified/game.ts';
import type { Triple } from '../certified/types.ts';
import { exchangeUpper } from '../serviceH14/adaptiveExchange.ts';
import { ServiceH14DeadlineError } from '../serviceH14/deadline.ts';
import { certifyJointSourcePlan } from '../serviceH14/sourcePlan.ts';
import type { JointSourcePlan } from '../serviceH14/types.ts';
import { compute1DMarginalBounds } from './earlyCertification.ts';
import { computeRescueLowerWitness, type ForcedBatchStep, type RescueLowerWitness } from './rescueWitness.ts';
import type { BGuardFuturePBound } from './types.ts';

export type BGuardCertifiedPlanPatch = {
  hostWork: { hostScalarOps: number; hostStateVisits: number; hostIntegerOps: number };
  hostPerformedWork: number;
  days: { day: number; window: Triple; sourceL1Upper: number; positiveZeroKitCohort: number | null }[];
};

export type BGuardAuditWorkRequest = {
  type: 'auditMath';
  id: number;
  deadlineAt: number;
  maxManagedPayloadBytes: number;
  sid: StateId;
  stock: Triple;
  plan: JointSourcePlan;
  priors: readonly Q[];
  p0: Q;
  horizon: number;
  firstDay: number | null;
  tollHiByDay: readonly number[] | null;
  curKit: KitIndex | null;
  batchPath: readonly ForcedBatchStep[];
  needCertifyPlan: boolean;
  needRescue: boolean;
  needExchange: boolean;
  needMarginalBounds: boolean;
};

export type BGuardAuditWorkResponse =
  | {
      type: 'auditMathResult';
      id: number;
      certifiedPlan: BGuardCertifiedPlanPatch | undefined;
      rescue: RescueLowerWitness | null;
      exchange: Partial<Record<KitIndex, number>>;
      marginalBounds: BGuardFuturePBound[] | null | undefined;
      peakBytes: number;
    }
  | {
      type: 'auditMathError';
      id: number;
      code: 'deadline' | 'memory' | 'error';
      message: string;
    };

export type BGuardAuditWorkerPort = {
  runtime: 'browser' | 'node';
  postMessage(message: BGuardAuditWorkRequest): void;
  listen(message: (value: BGuardAuditWorkResponse) => void, error: (error: unknown) => void): () => void;
  terminate(): unknown;
};

export function createBGuardAuditWorkerHandler(post: (message: BGuardAuditWorkResponse) => void) {
  let closed = false;
  function handle(req: BGuardAuditWorkRequest): void {
    if (closed) return;
    if (!req || typeof req !== 'object' || req.type !== 'auditMath' || !Number.isSafeInteger(req.id)) {
      post({ type: 'auditMathError', id: 0, code: 'error', message: 'b_guard_audit_worker_request' });
      return;
    }
    const { id } = req;
    try {
      const remaining = req.deadlineAt - Date.now();
      if (!Number.isFinite(req.deadlineAt) || remaining <= 0) {
        throw new ServiceH14DeadlineError('b_guard_binding_original_deadline');
      }
      if (!Number.isSafeInteger(req.maxManagedPayloadBytes) || req.maxManagedPayloadBytes <= 0) {
        throw new CertifiedLimit('managed_payload_ceiling');
      }
      const now = performance.now();
      const base = new WorkBudget({
        requestDurationMs: 20_000,
        deadlineAt: now + remaining,
        maxManagedPayloadBytes: req.maxManagedPayloadBytes,
      }, now);
      const baseView = evidenceBudgetView(base);
      const budget = {
        check() {
          if (closed) throw new Error('b_guard_audit_worker_closed');
          baseView.check();
          if (Date.now() >= req.deadlineAt) throw new ServiceH14DeadlineError('b_guard_binding_original_deadline');
        },
        reserve: (bytes: number) => baseView.reserve(bytes),
        release: (bytes: number) => baseView.release(bytes),
      };
      budget.check();

      let certifiedPlan: BGuardCertifiedPlanPatch | undefined;
      if (req.needCertifyPlan) {
        certifyJointSourcePlan(req.plan, req.priors, budget);
        certifiedPlan = {
          hostWork: {
            hostScalarOps: req.plan.hostWork.hostScalarOps,
            hostStateVisits: req.plan.hostWork.hostStateVisits,
            hostIntegerOps: req.plan.hostWork.hostIntegerOps,
          },
          hostPerformedWork: req.plan.hostPerformedWork,
          days: req.plan.dates.slice(1, 15).map(d => ({
            day: d.day,
            window: [d.window[0], d.window[1], d.window[2]],
            sourceL1Upper: d.sourceL1Upper,
            positiveZeroKitCohort: d.positiveZeroKitCohort ?? null,
          })),
        };
      }
      let rescue: RescueLowerWitness | null = null;
      if (req.needRescue && req.firstDay !== null && req.tollHiByDay !== null) {
        rescue = computeRescueLowerWitness(
          req.sid, req.stock, req.plan, req.priors, req.horizon, req.firstDay,
          req.tollHiByDay, req.curKit, req.batchPath, budget,
        );
      }
      const exchange: Partial<Record<KitIndex, number>> = {};
      if (req.needExchange) {
        for (const k of KIT_INDICES) {
          if (req.stock[k] < 10) continue;
          const bound = exchangeUpper(req.sid, k, budget);
          exchange[k] = bound;
          if (bound === 0) break;
        }
      }
      const marginalBounds = req.needMarginalBounds
        ? compute1DMarginalBounds(req.plan, req.priors, req.sid, req.p0, budget)
        : undefined;
      budget.check();
      post({
        type: 'auditMathResult',
        id,
        certifiedPlan,
        rescue,
        exchange,
        marginalBounds,
        peakBytes: base.managedPayloadPeakBytes,
      });
    } catch (error) {
      if (closed) return;
      const code = error instanceof ServiceH14DeadlineError ||
        (error instanceof CertifiedLimit && error.reason === 'request_budget_exhausted')
        ? 'deadline'
        : error instanceof CertifiedLimit && error.reason === 'managed_payload_ceiling'
          ? 'memory'
          : 'error';
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
      post({ type: 'auditMathError', id, code, message });
    }
  }
  return { handle, close() { closed = true; } };
}
