import type { WireQ } from '../../shared/certifiedRational.ts';
import type { ConditionalActionKind } from '../../shared/conditionalCurrent.ts';
import { GREAT_SUCCESS, KIT_ORDER, REQUIRED_EXP, failOnce, nextBoundary, type CollectionState, type Kit } from '../../shared/game.ts';
import type {
  AdaptiveDecision, ApproxAccuracy, ApproxDeterministicCertificate, ApproxDiagnostics, ApproxRisk, ApproxRunContext,
  BatchEvidence, Bound, JointSourceCertificate, ServiceH14Input, ServiceH14Receipt, ServiceH14Request,
  ServiceH14RequestOptions, ServiceH14WorkerMessage,
} from '../serviceH14/types.ts';

export const B_GUARD_PROFILE_ID = 'service-b-guard-v1';
export const B_GUARD_POLICY = 'b-guard-current-prob-h14-v1';
export const B_GUARD_NUMERICAL_CONTRACT = 'probability-only-h14-v1';

export type BGuardProfile = {
  id: typeof B_GUARD_PROFILE_ID;
  environment: 'isolated-candidate';
  policy: typeof B_GUARD_POLICY;
  horizon: 14;
  currentModel: 'B-Guard';
  h14Mode: 'probability-only-v1';
  h7Mode: 'disabled-b-guard-owns-current';
  numericalContract: typeof B_GUARD_NUMERICAL_CONTRACT;
  nativeSourceHash: string;
  bGuardWasmHash: string;
  h14WasmHash: string;
  codeHash: string;
};

export type BGuardInput = ServiceH14Input;
export type BGuardCurrentValue = {
  successP: WireQ;
  expectedTotalConsumptionC: WireQ;
  depletionRiskD: WireQ;
  expectedConsumed: [WireQ, WireQ, WireQ];
  depletionByColor: [WireQ, WireQ, WireQ];
  display: { successP: number; expectedTotalConsumptionC: number; depletionRiskD: number };
};
export type BGuardCurrent = {
  status: 'use_certified' | 'preserve' | 'complete';
  kit: 'blue' | 'purple' | 'yellow' | null;
  optimalActionMask: number;
  uses: number;
  pieces: number;
  value: BGuardCurrentValue;
  certification: 'b_guard_exact_rational_v1';
  h7Applied: false;
};

export type SignedBound = { estimate: number; lower: number; upper: number };
export type BGuardFuturePBound = { day: number; lower: number; upper: number };
export type BGuardEarlyCertification =
  | { kind: 'terminal_complete'; certifiedThrough: 0 }
  | { kind: 'p0_ceiling'; certifiedThrough: 0 }
  | { kind: 'zero_gain_support'; certifiedThrough: 0 }
  | { kind: 'unreachable_support'; certifiedThrough: 0 }
  | { kind: 'adaptive_d0_bound'; certifiedThrough: 0 }
  | { kind: 'online_tail_bound'; certifiedThrough: number }
  | { kind: 'marginal_1d_envelope'; certifiedThrough: number; futurePBounds: BGuardFuturePBound[] };
export type BGuardH14Date = {
  day: number;
  prefixKey: string;
  equalityKey: string | null;
  p: Bound;
  w: SignedBound;
  risk: ApproxRisk;
  exactP?: WireQ;
  batchEvidence?: BatchEvidence;
};
export type BGuardH14Decision = {
  status: 'wait' | 'use_now' | 'unresolved' | 'no_action' | 'unavailable';
  day: number | null;
  waitCertified: boolean;
  candidateDays: number[];
  maxW: SignedBound | null;
  horizon: number;
  reason: string | null;
};
export type BGuardPrefixDecision = {
  scope: 'prefix-only';
  horizon: number;
  waitCertifiedOnPrefix: boolean;
  candidateDays: number[];
  maxW: SignedBound;
  status: 'wait_witnessed_on_prefix' | 'incomplete_cannot_certify_use_now';
  adaptive?: AdaptiveDecision;
};
export type BGuardAccuracy = Omit<ApproxAccuracy, 'maxPieceWidth'>;
export type BGuardRunContext = Pick<ApproxRunContext, 'sid' | 'p0' | 'budget' | 'endpoints' | 'plan'> & {
  current: BGuardCurrent;
};
export type BGuardComputation = {
  records: BGuardH14Date[];
  accuracy: BGuardAccuracy;
  decision: BGuardH14Decision;
  adaptive?: AdaptiveDecision;
  prefixDecision?: BGuardPrefixDecision;
  earlyCertification?: BGuardEarlyCertification;
  diagnostics: ApproxDiagnostics;
  reason: string | null;
  certificate?: ApproxDeterministicCertificate;
  sourceCertificate?: JointSourceCertificate;
};
export type BGuardRequest = Omit<ServiceH14Request, 'profile'> & { profile: BGuardProfile };
export type BGuardOutput = BGuardComputation & {
  schemaVersion: 1;
  numericalContract: typeof B_GUARD_NUMERICAL_CONTRACT;
  profile: BGuardProfile;
  inputSha256: string;
  forecastIdentity: BGuardRequest['forecastIdentity'];
  request: Pick<BGuardRequest, 'id' | 'generation' | 'sessionId'>;
  current: BGuardCurrent | null;
  status: 'complete' | 'incomplete' | 'withheld' | 'claim_required' | 'error';
  elapsedMs: number;
};
export function isBGuardOutput(value: unknown): value is BGuardOutput {
  return typeof value === 'object' && value !== null &&
    (value as { profile?: { id?: unknown } }).profile?.id === B_GUARD_PROFILE_ID;
}
export type BGuardWorkerMessage = Omit<ServiceH14WorkerMessage, 'output'> & { output: BGuardOutput };
export type BGuardReceipt = ServiceH14Receipt;
export type BGuardClientResult = { output: BGuardOutput; receipt: BGuardReceipt };
export type BGuardRequestOptions = Omit<ServiceH14RequestOptions, 'onCurrent'> & {
  onCurrent?: (output: BGuardOutput) => void;
};

export type BGuardActionChoice = {
  kit: Kit;
  uses: number;
  kind: ConditionalActionKind;
};

export function bGuardConditionalAction(
  output: BGuardOutput,
  board: CollectionState,
  stock: readonly [number, number, number],
  options: { final?: boolean; verifiedPrefix?: boolean; batchLimit?: number } = {},
): BGuardActionChoice | null {
  const current = output.current;
  const ready = options.final ?? (output.status === 'complete' || options.verifiedPrefix === true);
  if (
    !ready ||
    output.profile.id !== B_GUARD_PROFILE_ID ||
    output.profile.policy !== B_GUARD_POLICY ||
    !current ||
    current.status === 'complete' ||
    board.level >= 15
  ) {
    return null;
  }
  const maxBatch = options.batchLimit ?? 15;
  const adaptive = output.status === 'complete' && output.reason === null ? output.adaptive : undefined;
  const strict = adaptive?.mathematical === 'use_now' ? adaptive.firstKit : null;
  const proven = adaptive?.actionable === 'no_material_wait' ? (strict ?? adaptive.practicalFirstKit) : null;
  const kit = proven ?? (current.status === 'use_certified' ? current.kit : null);
  if (kit) {
    const prefix = proven ? adaptive!.practicalBatchUses : 0;
    if (proven && (!Number.isSafeInteger(prefix) || prefix < 1)) {
      throw new Error('b_guard_ui_action_contract');
    }
    const matches = current.status === 'use_certified' && kit === current.kit;
    const uses = matches ? Math.max(current.uses, prefix) : prefix || 1;
    const index = KIT_ORDER.indexOf(kit);
    if (
      !Number.isSafeInteger(uses) ||
      uses < 1 ||
      uses > maxBatch ||
      index < 0 ||
      stock[index]! < 10 * uses ||
      (matches &&
        (current.pieces !== 10 * current.uses ||
          !(current.optimalActionMask & (1 << index)) ||
          !Number.isSafeInteger(current.uses) ||
          current.uses < 1))
    ) {
      throw new Error('b_guard_ui_action_contract');
    }
    return { kit, uses, kind: proven && prefix === uses ? (strict ? 'strict' : 'practical') : 'conditional-current' };
  }
  if (!adaptive || current.status !== 'preserve' || current.value.successP.numerator !== '0') return null;
  const required = REQUIRED_EXP[board.grade];
  const greatGain = (nextBoundary(board.level) - board.level) * required - board.exp;
  let best: Kit | undefined;
  let score = -1;
  for (const [k, color] of KIT_ORDER.entries()) {
    if (stock[k]! < 10) continue;
    const rate = Math.round(10 * GREAT_SUCCESS[board.grade][color][board.level]!);
    const normal = failOnce(board, color);
    const normalGain = (normal.level - board.level) * required + normal.exp - board.exp;
    const progress = rate * greatGain + (1000 - rate) * normalGain;
    if (progress > score) {
      best = color;
      score = progress;
    }
  }
  return best === undefined ? null : { kit: best, uses: 1, kind: 'conditional-progress' };
}
