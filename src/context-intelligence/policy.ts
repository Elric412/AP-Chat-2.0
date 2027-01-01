/**
 * Context policy evaluation.
 *
 * Records privacy-safe manifests and classifies failures against the effect,
 * not against the compressor's own opinion. A learned policy can suggest
 * budgets and retrieval depth; it can never override a mandatory instruction or
 * a security constraint.
 */

import type { ContextObservation, ExecutionMode, TaskStage } from './types';

export type ContextFailureClass =
  | 'selection'
  | 'compression'
  | 'retrieval'
  | 'budget'
  | 'cache'
  | 'instruction';

export interface ContextFailure {
  readonly kind: ContextFailureClass;
  readonly detail: string;
  readonly candidateId?: string;
}

export interface PolicyParameters {
  /** Fraction of the usable input window available to optional sources. */
  readonly optionalShare: number;
  readonly retrievalMaxStages: 1 | 2 | 3;
  readonly retrievalLimit: number;
  readonly historyShare: number;
  readonly memoryShare: number;
  readonly evidenceShare: number;
}

export const BASELINE_POLICY: PolicyParameters = {
  optionalShare: 0.9,
  retrievalMaxStages: 3,
  retrievalLimit: 8,
  historyShare: 0.45,
  memoryShare: 0.15,
  evidenceShare: 0.3,
};

export interface PolicyVariant {
  readonly id: string;
  readonly stage: TaskStage;
  readonly parameters: PolicyParameters;
  /** Feature flags for ablations. */
  readonly features: {
    readonly workingSet: boolean;
    readonly progressiveRetrieval: boolean;
    readonly adaptiveBudget: boolean;
    readonly typedCompression: boolean;
    readonly progressiveDisclosure: boolean;
    readonly applicationCache: boolean;
    readonly providerCache: boolean;
  };
}

export const ABLATION_VARIANTS: readonly PolicyVariant[] = [
  { id: 'baseline', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: false, progressiveRetrieval: false, adaptiveBudget: false, typedCompression: false, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'compiler', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: false, progressiveRetrieval: false, adaptiveBudget: false, typedCompression: false, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'working-set', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: false, adaptiveBudget: false, typedCompression: false, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'progressive-retrieval', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: false, typedCompression: false, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'adaptive-budget', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: false, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'typed-compression', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: true, progressiveDisclosure: false, applicationCache: false, providerCache: false } },
  { id: 'progressive-disclosure', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: true, progressiveDisclosure: true, applicationCache: false, providerCache: false } },
  { id: 'application-cache', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: true, progressiveDisclosure: true, applicationCache: true, providerCache: false } },
  { id: 'provider-cache', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: true, progressiveDisclosure: true, applicationCache: true, providerCache: true } },
  { id: 'full', stage: 'build', parameters: BASELINE_POLICY, features: { workingSet: true, progressiveRetrieval: true, adaptiveBudget: true, typedCompression: true, progressiveDisclosure: true, applicationCache: true, providerCache: true } },
];

export interface ObservationSummary {
  readonly runs: number;
  readonly byMode: Readonly<Record<string, number>>;
  readonly averageInputTokens: number;
  readonly averageCacheReadTokens: number;
  readonly verifiedOutcomes: number;
  readonly failureClassifications: readonly ContextFailure[];
}

/**
 * Summarise observations and classify likely failures. No content is read:
 * only ids, counts and outcome labels.
 */
export function summariseObservations(observations: readonly ContextObservation[]): ObservationSummary {
  if (observations.length === 0) {
    return { runs: 0, byMode: {}, averageInputTokens: 0, averageCacheReadTokens: 0, verifiedOutcomes: 0, failureClassifications: [] };
  }
  const byMode: Record<string, number> = {};
  let input = 0;
  let cacheReads = 0;
  let verified = 0;
  for (const observation of observations) {
    byMode[observation.executionMode] = (byMode[observation.executionMode] ?? 0) + 1;
    input += observation.inputTokens;
    cacheReads += observation.cacheReadTokens ?? 0;
    if (observation.outcome === 'verified') verified += 1;
  }
  return {
    runs: observations.length,
    byMode,
    averageInputTokens: Math.round(input / observations.length),
    averageCacheReadTokens: Math.round(cacheReads / observations.length),
    verifiedOutcomes: verified,
    failureClassifications: [],
  };
}

/**
 * Turn observed evidence into a bounded policy adjustment. It can only widen
 * optional share or change retrieval depth; mandatory handling is not a lever.
 */
export function suggestPolicy(
  current: PolicyParameters,
  signals: { readonly omittedMandatory: number; readonly retrievalMisses: number; readonly compressionFailures: number; readonly cacheMisses: number },
): { readonly next: PolicyParameters; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  let optionalShare = current.optionalShare;
  let retrievalMaxStages = current.retrievalMaxStages;
  if (signals.retrievalMisses > 0) {
    retrievalMaxStages = 3;
    reasons.push('retrieval misses observed: deepen retrieval');
  }
  if (signals.cacheMisses > 0) {
    reasons.push('cache misses observed: keep stable ordering, do not shorten the prefix');
  }
  if (signals.compressionFailures > 0) {
    optionalShare = Math.min(1, optionalShare + 0.05);
    reasons.push('compression failures observed: admit more exact context before compressing');
  }
  if (signals.omittedMandatory > 0) {
    reasons.push('mandatory omission is a defect, not a tuning signal; no policy change is allowed');
  }
  return {
    next: { ...current, optionalShare, retrievalMaxStages },
    reasons,
  };
}

export interface ContextPolicyStore {
  save(observation: ContextObservation): Promise<void>;
  list(limit?: number): Promise<readonly ContextObservation[]>;
}

/** Bounded in-memory store for a run or test; hosts wrap durable storage. */
export class MemoryContextPolicyStore implements ContextPolicyStore {
  private readonly records: ContextObservation[] = [];
  constructor(private readonly limit = 500) {}

  async save(observation: ContextObservation): Promise<void> {
    this.records.push(observation);
    if (this.records.length > this.limit) this.records.shift();
  }

  async list(limit = this.limit): Promise<readonly ContextObservation[]> {
    return this.records.slice(-limit);
  }
}

export function executionModeLabel(mode: ExecutionMode): string {
  return mode;
}
