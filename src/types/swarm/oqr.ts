import type { TaskId } from './ids';

export type SwarmExecutionMode = 'legacy' | 'oqr';

export type OracleKind = 'criterion' | 'invariant' | 'static_check' | 'evidence_rubric' | 'tool_check';
export type OracleStatus = 'unrun' | 'passed' | 'failed' | 'error';

export interface OracleEvidence {
  source: string;
  detail: string;
  timestamp: number;
}

export interface Oracle {
  id: string;
  kind: OracleKind;
  description: string;
  weight: number;
  required: boolean;
  /** True only after the runtime has established an executable deterministic check. */
  deterministic: boolean;
  /** True only when Phase 1 has a real runner for this oracle. */
  runnable: boolean;
  expectedBaseline: 'pass' | 'fail' | 'unknown';
  baselineSuspicious?: boolean;
  status: OracleStatus;
  evidence: OracleEvidence[];
  linkedTaskIds: TaskId[];
}

export interface OracleSet {
  specDigest: string;
  oracles: Oracle[];
  hiddenOracles?: Oracle[];
  createdAt: number;
}

export interface RegionProposal {
  id: string;
  title: string;
  objective: string;
  workScore: number;
}

export interface BoundaryProposal {
  fromRegionId: string;
  toRegionId: string;
  description: string;
  contractable: boolean;
}

export interface ExplorationResult {
  summary: string;
  regions: RegionProposal[];
  boundaries: BoundaryProposal[];
  unresolvedQuestions: string[];
}

export interface ExecutableContract {
  id: string;
  boundary: string;
  description: string;
  providerChecks: string[];
  consumerChecks: string[];
  version: number;
}

export type PartitionDecision =
  | { kind: 'single'; reason: string }
  | { kind: 'fork'; regions: RegionProposal[]; contracts: ExecutableContract[]; reason: string };

export interface OracleBelief {
  oracleId: string;
  weight: number;
  probabilityPass: number;
  required: boolean;
  source: 'prior' | 'oracle_run' | 'verification' | 'task_result';
  deterministicFailure: boolean;
}

export type OQRActionKind = 'task' | 'oracle' | 'review';

export interface OQRAction {
  id: string;
  kind: OQRActionKind;
  expectedRiskReduction: number;
  expectedCost: number;
  admissible: boolean;
  mandatory: boolean;
}

export interface ConflictResource {
  kind: 'file' | 'symbol' | 'contract';
  key: string;
}

export interface ConflictEvent {
  resource: ConflictResource;
  branches: string[];
  leaseHolder: string;
}

export interface OQRConfig {
  oracleCompilation: {
    enabled: boolean;
    maxOracles: number;
  };
  queryCache: {
    enabled: boolean;
    maxEntries: number;
  };
  partition: {
    enabled: boolean;
    maxBranches: number;
    minWorkScorePerBranch: number;
  };
  belief: {
    residualRiskThreshold: number;
    marginalVOIThreshold: number;
  };
  conflictRadar: {
    enabled: boolean;
  };
}

export interface OQRConfigInput {
  oracleCompilation?: Partial<OQRConfig['oracleCompilation']>;
  queryCache?: Partial<OQRConfig['queryCache']>;
  partition?: Partial<OQRConfig['partition']>;
  belief?: Partial<OQRConfig['belief']>;
  conflictRadar?: Partial<OQRConfig['conflictRadar']>;
}

export const DEFAULT_OQR_CONFIG: OQRConfig = {
  oracleCompilation: { enabled: true, maxOracles: 8 },
  queryCache: { enabled: true, maxEntries: 256 },
  partition: { enabled: true, maxBranches: 8, minWorkScorePerBranch: 2 },
  belief: { residualRiskThreshold: 0.05, marginalVOIThreshold: 0.01 },
  conflictRadar: { enabled: true },
};

export function resolveOQRConfig(config?: OQRConfigInput): OQRConfig {
  return {
    oracleCompilation: { ...DEFAULT_OQR_CONFIG.oracleCompilation, ...config?.oracleCompilation },
    queryCache: { ...DEFAULT_OQR_CONFIG.queryCache, ...config?.queryCache },
    partition: { ...DEFAULT_OQR_CONFIG.partition, ...config?.partition },
    belief: { ...DEFAULT_OQR_CONFIG.belief, ...config?.belief },
    conflictRadar: { ...DEFAULT_OQR_CONFIG.conflictRadar, ...config?.conflictRadar },
  };
}
