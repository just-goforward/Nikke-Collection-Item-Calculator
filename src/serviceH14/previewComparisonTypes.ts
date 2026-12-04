import type { CertifiedSupplySnapshot } from '../../shared/certifiedSupply.ts';
import type { CollectionState, Kit, Stock } from '../types.ts';

export type PreviewComparisonStopPolicy = 'allowed' | 'only-when-no-action';
export type PreviewComparisonEpsilon = '0' | '1/400';

export type PreviewComparisonContext = {
  start: CollectionState;
  stock: Stock;
  asOf: string;
  baseSnapshot: CertifiedSupplySnapshot;
  jointSnapshot?: CertifiedSupplySnapshot;
  mode: 'conditional-joint' | 'timed' | 'legacy-d0';
};

export type PreviewComparisonOptions = {
  stopPolicy: PreviewComparisonStopPolicy;
  recourseEpsilon: PreviewComparisonEpsilon;
  heldBoxes?: { regular: number; boxII: number };
  horizonGap?: {
    enabled: true;
    horizonDays?: 14 | 28 | 56;
    mode?: 'auto' | 'rigorous' | 'statistical';
    sampleBudget?: number;
    seed?: number;
    evaluateIfOpened?: boolean;
  };
};

export type PreviewComparisonAction =
  | { kind: 'use'; kit: Kit; count: number }
  | { kind: 'wait' }
  | { kind: 'stop' };

export type PreviewComparisonBatchRow = {
  cap: 10 | 'n_max';
  action: PreviewComparisonAction;
  p15: number;
  expectedPieces: number;
  confirmations: number;
  wastedExp: number;
};

export type PreviewComparisonRecourseSummary =
  | {
      available: true;
      scope: 'first-epoch-exact';
      certifiedFullTree: false;
      nextReceiptAt: string;
      firstReceiptCount: number;
      mathematical: 'wait' | 'use-now' | 'ambiguous';
      actionable: 'wait' | 'no-material-wait' | 'ambiguous';
      nowP: number;
      waitP: number | null;
      nowB: number;
      waitB: number | null;
      nowC: number;
      waitC: number | null;
      economicOnlyWait: boolean;
      stateCount: number;
      cacheHit: boolean;
      elapsedMs: number;
    }
  | {
      available: false;
      reason: string;
    };

export type PreviewComparisonM2Summary =
  | {
      available: true;
      scope: 'single-stage-log-residual';
      certifiedFullTree: false;
      action: PreviewComparisonAction;
      p15: number;
      expectedLoss: number | null;
      expectedPieces: number;
      yellowDepletion: number;
      elapsedMs: number;
    }
  | {
      available: false;
      reason: string;
    };

export type PreviewComparisonAdaptiveWaitSummary =
  | {
      available: true;
      scope: 'multi-epoch-outer-bound';
      certifiedFullTree: false;
      method: string;
      deltaLower: number;
      deltaUpper: number;
      mathematical: 'wait' | 'use_now' | 'unresolved';
      practical: 'wait' | 'use_now' | 'within_tolerance' | 'unresolved';
      actionable: 'wait' | 'no_material_wait' | 'unresolved';
      roundingAllowance: number;
      omittedMass: number;
      endpointCells: number;
      epochsUsed: number;
      elapsedMs: number;
    }
  | {
      available: false;
      reason: string;
    };

export type PreviewComparisonReactivePolicySummary =
  | {
      available: true;
      scope: 'sampled-saa' | 'parameterized-cem';
      certifiedFullTree: false;
      action: PreviewComparisonAction;
      transitions: number;
      capped?: boolean;
      completedGenerations?: number;
      endpointCells?: number;
      selectedFollowUpEpoch?: number;
      elapsedMs: number;
    }
  | {
      available: false;
      reason: string;
    };

type HorizonInterval = [number, number];
export type PreviewComparisonHorizonGapSummary =
  | {
      available: true;
      certifiedFullTree: false;
      clockContract: 'fixedFailureClockV1';
      modeUsed: 'rigorous' | 'statistical';
      status: 'certified' | 'statistical' | 'within_tolerance' | 'statistical_within_tolerance' | 'unresolved' | 'open_boxes_first';
      bestAction: 'WAIT' | 'USE(0)' | 'USE(1)' | 'USE(2)' | 'OPEN_BOXES_FIRST' | 'DONE';
      actions: Record<string, {
        interval: HorizonInterval; lower: number; upper: number; reachCost: HorizonInterval;
        evidence: 'rigorous' | 'statistical';
      }>;
      gap: HorizonInterval | null;
      samples: number;
      work: number;
      memoRows: number;
      omittedMass: number;
      elapsedMs: number;
      expectedOptimalReach?: number;
      meanPlugInReach?: number;
      endpointActionDistribution?: Record<string, number>;
      actionDistribution?: Record<string, number>;
      certifiedActionMass?: number;
      evaluationStatus?: 'unresolved';
      reason?: string;
    }
  | { available: false; reason: string };

export type PreviewComparisonResult = {
  contextKey: string;
  forecastRevision: string;
  mode: PreviewComparisonContext['mode'];
  asOf: string;
  raidClock: {
    round: number;
    cutoffAt: string;
    cutoffStatus?: 'confirmed' | 'estimated';
    scopedConditional?: boolean;
    preCutoffEpochs: number;
    gRaid: readonly [number, number, number];
  } | null;
  stopPolicy: PreviewComparisonStopPolicy;
  recourseEpsilon: PreviewComparisonEpsilon;
  batch: {
    scope: 'current-stock-exact';
    cap10: PreviewComparisonBatchRow;
    nMax: PreviewComparisonBatchRow;
    elapsedMs: number;
  };
  recourse: PreviewComparisonRecourseSummary;
  adaptiveWait?: PreviewComparisonAdaptiveWaitSummary;
  horizonGap?: PreviewComparisonHorizonGapSummary;
  m2: PreviewComparisonM2Summary;
  saa: PreviewComparisonReactivePolicySummary;
  saaRb?: PreviewComparisonReactivePolicySummary;
  cem: PreviewComparisonReactivePolicySummary;
  cemFixed?: PreviewComparisonReactivePolicySummary;
  cache: {
    recourseHit: boolean;
    v4SupplyHit: boolean;
  };
  totalElapsedMs: number;
};

export type PreviewComparisonWorkerRequest =
  | {
      type: 'previewComparison';
      id: number;
      context: PreviewComparisonContext;
      options: PreviewComparisonOptions;
      wasmModule?: WebAssembly.Module;
    }
  | {
      type: 'previewComparisonClear';
      id: number;
    };

export type PreviewComparisonWorkerResponse =
  | { type: 'previewComparisonResult'; id: number; result: PreviewComparisonResult }
  | { type: 'previewComparisonError'; id: number; message: string }
  | { type: 'previewComparisonCleared'; id: number };
