import type { WireQ } from '../../shared/certifiedRational.ts';
import type {
  ApproxAccuracy, ApproxDeterministicCertificate, ApproxDiagnostics, ApproxRisk, ApproxRunContext,
  Bound, JointSourceCertificate, ServiceH14Input, ServiceH14Receipt, ServiceH14Request,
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
};
export type BGuardAccuracy = Omit<ApproxAccuracy, 'maxPieceWidth'>;
export type BGuardRunContext = Pick<ApproxRunContext, 'sid' | 'p0' | 'budget' | 'endpoints' | 'plan'> & {
  current: BGuardCurrent;
};
export type BGuardComputation = {
  records: BGuardH14Date[];
  accuracy: BGuardAccuracy;
  decision: BGuardH14Decision;
  prefixDecision?: BGuardPrefixDecision;
  earlyCertification?: BGuardEarlyCertification;
  diagnostics: ApproxDiagnostics;
  reason: string | null;
  certificate?: ApproxDeterministicCertificate;
  sourceCertificate?: JointSourceCertificate;
};
export type BGuardRequest = Omit<ServiceH14Request, 'profile' | 'portableTollReady'> & { profile: BGuardProfile };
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
  adaptive?: undefined;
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
