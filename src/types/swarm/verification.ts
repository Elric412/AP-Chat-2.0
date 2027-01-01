import type { TaskId, AgentId, RunId } from './ids';
import type { ProviderId } from '../models';
import type { TokenUsage } from '../adapters';

export type ReviewVerdictStatus =
  | 'accepted'
  | 'rejected'
  | 'insufficient_evidence'
  | 'contradictory'
  | 'needs_followup'
  | 'needs_replan';

export interface VerificationCheck {
  name: string;
  passed: boolean;
  score: number; // 0..1
  message: string;
  details?: Record<string, unknown>;
}

export type CriterionCategory =
  | 'correctness'
  | 'completeness'
  | 'safety'
  | 'code'
  | 'evidence'
  | 'instruction_following'
  | 'clarity';

export interface VerificationCriterion {
  id: string;
  name: string;
  description: string;
  weight?: number; // default 1.0
  required?: boolean;
  category?: CriterionCategory;
  minimumScore?: number; // per-criterion failure floor
}

export interface CriterionScore {
  criterionId: string;
  name: string;
  score: number; // continuous expected score in [0, 1]
  rawExpectation?: number; // expected raw discrete scale value
  scoreDistribution?: Record<string, number>; // token probability distribution over score levels
  passed: boolean;
  reasoning?: string;
  confidence?: number;
}

/**
 * The one acceptance rule for downstream trust. A high score alone is
 * never enough, and an unverified result is never accepted.
 */
export function isVerifiedAccept(
  verdict: VerificationResult | null | undefined,
): boolean {
  if (!verdict) return false;
  if (verdict.unverified === true) return false;
  return verdict.status === 'accepted' && verdict.decision === 'accept';
}

export type VerificationMode =
  | 'final_result'
  | 'task_artifact'
  | 'candidate_selection'
  | 'progress_tracking'
  | 'adaptive';

export type CandidateSelectionStrategy =
  | 'probabilistic_pivot_tournament'
  | 'pairwise_tournament'
  | 'direct_score';

export type BudgetExhaustedPolicy =
  | 'fail-open'
  | 'fail-closed'
  | 'mark-unverified';

export interface VerificationThresholds {
  acceptThreshold: number; // e.g. 0.75
  followupThreshold: number; // e.g. 0.50
  replanThreshold: number; // e.g. 0.35
}

export interface VerificationConfig {
  enabled: boolean;
  mode?: VerificationMode;
  verifierModel?: { provider: ProviderId; model: string };
  criteria?: VerificationCriterion[];
  evaluationCount?: number; // repeated evaluations for variance reduction (default 1)
  scoreGranularity?: number; // discrete score steps, e.g. 10 or 20 (default 10)
  candidateSelectionStrategy?: CandidateSelectionStrategy;
  thresholds?: VerificationThresholds;
  strictness?: 'permissive' | 'balanced' | 'strict';
  enableDeterministicChecks?: boolean; // combine syntax/regex/bracket heuristics
  enableLogprobs?: boolean; // request token probabilities when supported
  maxVerifierCalls?: number; // max verifier invocations per run
  maxVerifierCost?: number; // max dollar cost budget for verifier
  maxVerifierTokens?: number; // max tokens budget for verifier
  budgetExhaustedPolicy?: BudgetExhaustedPolicy;
  /** Compatible verifier fallback models from user-configured providers. */
  fallbackModels?: Array<{ provider: ProviderId; model: string; apiKey?: string }>;
}

export interface VerificationCandidate {
  id?: string;
  type?: string;
  content: string;
  citations?: Array<{ title?: string; url?: string; snippet?: string }>;
  metadata?: Record<string, unknown>;
}

export interface VerificationContext {
  systemObjective?: string;
  role?: string;
  dependenciesOutputs?: Record<string, string>;
  additionalContext?: string;
}

export interface VerificationInput {
  taskId?: TaskId;
  agentId?: AgentId;
  runId?: RunId;
  problem: string;
  candidate: VerificationCandidate;
  criteria?: VerificationCriterion[];
  context?: VerificationContext;
  options?: Partial<VerificationConfig>;
  signal?: AbortSignal;
}

export type VerificationScoreMethod =
  | 'token_logprob_expectation'
  | 'structured_distribution'
  | 'heuristic_deterministic'
  | 'fallback_calibrated';

export interface VerificationResult {
  id: string;
  taskId?: TaskId;
  agentId?: AgentId;
  runId?: RunId;
  status: ReviewVerdictStatus;
  overallScore: number; // 0..1 continuous expected score
  criteriaScores: CriterionScore[];
  deterministicChecks: VerificationCheck[];
  decision: 'accept' | 'reject' | 'needs_followup' | 'needs_replan';
  feedback: string;
  strengths: string[];
  weaknesses: string[];
  gaps: string[];
  suggestedRemediation?: string;
  verifierModel?: { provider: ProviderId; model: string };
  evaluations: number;
  variance?: number;
  latencyMs: number;
  tokenUsage?: TokenUsage;
  costEstimate?: number;
  scoreMethod: VerificationScoreMethod;
  calibrated: boolean;
  /** Deterministic functional checks passed, independent of semantic review. */
  functionalChecksPassed?: boolean;
  /** Semantic review outcome, distinct from functional correctness. */
  semanticStatus?: 'passed' | 'failed' | 'unavailable' | 'not_run';
  unverified?: boolean;
  cached?: boolean;
  error?: string;
  verifiedAt: number;
}

// Backward-compatible alias for existing ReviewVerdict consumers
export type ReviewVerdict = VerificationResult;

export interface CandidateComparisonInput {
  problem: string;
  candidateA: VerificationCandidate;
  candidateB: VerificationCandidate;
  criteria?: VerificationCriterion[];
  context?: VerificationContext;
  verifierModel?: { provider: ProviderId; model: string };
  signal?: AbortSignal;
}

export interface CandidateComparisonResult {
  preferred: 'A' | 'B' | 'tie';
  preferenceProbabilityA: number; // P(A > B) continuous in [0, 1]
  preferenceProbabilityB: number; // P(B > A) continuous in [0, 1]
  confidence: number;
  reasoning: string;
  criteriaBreakdown?: Array<{
    criterionId: string;
    preferred: 'A' | 'B' | 'tie';
    probA: number;
    probB: number;
    reasoning?: string;
  }>;
  tokenUsage?: TokenUsage;
  costEstimate?: number;
}

export interface RankedCandidate {
  candidate: VerificationCandidate;
  rank: number;
  score: number;
  winRate?: number;
  relativeConfidence?: number;
  verificationResult?: VerificationResult;
}

export interface CandidateSelectionResult {
  winner: VerificationCandidate;
  ranking: RankedCandidate[];
  strategyUsed: CandidateSelectionStrategy;
  totalComparisons: number;
  pivotCount?: number;
  totalTokenUsage?: TokenUsage;
  totalCostEstimate?: number;
  latencyMs: number;
}

export interface ProgressCheckpoint {
  stepIndex: number;
  stepName: string;
  actionTaken: string;
  stateSnapshot: string;
  timestamp: number;
}

export interface ProgressTrackingResult {
  checkpoint: ProgressCheckpoint;
  estimatedProgress: number; // [0, 1]
  progressDelta: number; // progress difference compared to previous checkpoint
  trajectoryStatus: 'on_track' | 'progressing' | 'plateaued' | 'regressing';
  identifiedBlockers: string[];
  suggestedNextAction?: string;
  scoreMethod: VerificationScoreMethod;
}
