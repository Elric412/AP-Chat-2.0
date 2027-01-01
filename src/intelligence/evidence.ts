/**
 * Evidence semantics shared by every learning consumer.
 *
 * A run has three independent dimensions and they are not interchangeable:
 *
 *   execution   — how the run ended (completed, failed, aborted, ...)
 *   quality     — what is known about the result (verified, unverified,
 *                 contradicted, inconclusive, not applicable)
 *   provenance  — where that knowledge came from (a test, an independent
 *                 check, research evidence, a tool observation, user feedback)
 *
 * `outcome.ts` remains the single classifier over the persisted record; this
 * module maps that classification into explicit dimensions and turns a set of
 * records into an adoption decision with known sample size, provenance and
 * recency. It never upgrades an unverified record: historical rows without
 * verification metadata stay `unverified`, never `verified`.
 */

import { classifyOutcome, evidenceWeight, type OutcomeEvidence } from './outcome';
import { wilsonInterval } from './rsi/statistics';
import type {
  EvidenceSource,
  ExecutionState,
  ResultQuality,
  RunExperience,
} from './types';

export type { EvidenceSource, ExecutionState, ResultQuality } from './types';

export interface OutcomeDimensions {
  readonly execution: ExecutionState;
  readonly result: ResultQuality;
  readonly evidenceSource: EvidenceSource;
  /** The existing single classifier, kept so there is only one interpretation. */
  readonly outcome: OutcomeEvidence;
}

export interface LearningEvidenceMetadata {
  readonly outcome: OutcomeEvidence;
  readonly verificationState: ResultQuality;
  readonly evidenceSource: EvidenceSource;
  /** 0..1 contribution of this single record to learned confidence. */
  readonly confidence: number;
  readonly sampleCount: number;
  readonly provenanceIds: string[];
  readonly observedAt: number;
}

export interface LearningEvidencePolicy {
  /** Verified, independent runs required before a rule may be adopted. */
  readonly minVerifiedSamples: number;
  /** Lower bound of the 95% Wilson interval on verified share. */
  readonly minWilsonLower: number;
  /** Runs older than this do not count toward adoption. */
  readonly maxAgeDays: number;
  /** Half-life used to weight recency when summarising evidence. */
  readonly halfLifeDays: number;
  /** Recency-weighted verified evidence floor, in effective samples. */
  readonly minRecencyWeightedVerified: number;
}

export const DEFAULT_LEARNING_EVIDENCE_POLICY: LearningEvidencePolicy = {
  minVerifiedSamples: 3,
  minWilsonLower: 0.4,
  maxAgeDays: 120,
  halfLifeDays: 30,
  minRecencyWeightedVerified: 2.5,
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function executionStateOf(experience: RunExperience): ExecutionState {
  switch (experience.outcome) {
    case 'failed':
      // A failed execution stays a failed execution; a passing check over a
      // failed run is contradictory evidence and is reported in quality.
      return experience.verificationPassed === true ? 'completed' : 'failed';
    case 'aborted':
      return 'aborted';
    case 'interrupted':
      return 'interrupted';
    case 'partial':
      return 'partial';
    case 'unknown':
      return 'unknown';
    case 'verified':
    case 'completed':
    default:
      return 'completed';
  }
}

export function resultQualityOf(experience: RunExperience): ResultQuality {
  const outcome = classifyOutcome(experience);
  switch (outcome) {
    case 'verified_success':
      return 'verified';
    case 'unverified_success':
      return 'unverified';
    case 'failure':
      return experience.verificationPassed === false ? 'contradicted' : 'inconclusive';
    case 'aborted':
    case 'interrupted':
    case 'partial':
      return experience.verificationPassed === true ? 'verified' : 'not_applicable';
    case 'unknown':
      return 'inconclusive';
  }
}

/**
 * Where the result-quality claim came from. Explicit provenance recorded by the
 * producer wins; otherwise it is derived conservatively from the record shape.
 * A record with no identifiable source reports `none` rather than inventing a
 * stronger source.
 */
export function evidenceSourceOf(experience: RunExperience): EvidenceSource {
  const provenance = experience.provenance;
  if (provenance?.evidenceSource) return provenance.evidenceSource;
  if (experience.feedback === 'correction' || experience.feedback === 'rejection') return 'user_feedback';
  if (provenance?.source === 'research-assessment' || experience.category === 'research' && provenance?.source === 'apni-episode' && experience.outcome === 'verified') {
    return 'research_evidence';
  }
  if (provenance?.source === 'legacy' || provenance?.inferred) return 'other';
  if (provenance?.source === 'execution-kernel') return 'tool_execution';
  if (provenance?.source === 'apni-episode' && provenance.verified === true) return 'independent_validation';
  if (resultQualityOf(experience) === 'verified') return 'automated_tests';
  if (experience.tools.some((tool) => tool.observed !== false && tool.status !== 'unobserved')) return 'tool_execution';
  return 'none';
}

export function outcomeDimensions(experience: RunExperience): OutcomeDimensions {
  return {
    execution: executionStateOf(experience),
    result: resultQualityOf(experience),
    evidenceSource: evidenceSourceOf(experience),
    outcome: classifyOutcome(experience),
  };
}

export function learningEvidenceMetadata(experience: RunExperience): LearningEvidenceMetadata {
  const dimensions = outcomeDimensions(experience);
  return {
    outcome: dimensions.outcome,
    verificationState: dimensions.result,
    evidenceSource: dimensions.evidenceSource,
    confidence: evidenceWeight(experience),
    sampleCount: 1,
    provenanceIds: [experience.id],
    observedAt: experience.finishedAt,
  };
}

/**
 * Content identity of an observation. Distinct records that share a fingerprint
 * ran the same task shape with the same outcome; they are still separate
 * trials, but the count is reported so a caller can see how concentrated the
 * evidence is instead of mistaking it for broad coverage.
 */
export function evidenceFingerprint(experience: RunExperience): string {
  return [
    experience.scope,
    experience.category,
    experience.goalKey,
    experience.sequence.join('>'),
    classifyOutcome(experience),
    experience.verificationPassed === null ? 'unverified' : String(experience.verificationPassed),
    evidenceSourceOf(experience),
  ].join('|');
}

export interface LearningEvidenceSummary {
  /** Distinct experience records considered after deduplication by id. */
  readonly samples: number;
  readonly verifiedSamples: number;
  readonly unverifiedSamples: number;
  readonly failedSamples: number;
  /** Records dropped because the same execution id appeared more than once. */
  readonly duplicateObservations: number;
  /** Distinct content fingerprints among the counted samples. */
  readonly distinctObservations: number;
  /** Samples sharing a fingerprint with an earlier sample. */
  readonly repeatedContentSamples: number;
  /** Records outside the recency window; retained, but not adoption evidence. */
  readonly staleSamples: number;
  readonly wilsonLower: number;
  readonly wilsonUpper: number;
  readonly verifiedShare: number;
  readonly recencyWeightedVerified: number;
  readonly recencyWeightedTotal: number;
  readonly evidenceSources: EvidenceSource[];
  readonly provenanceIds: string[];
  readonly observedFrom: number | null;
  readonly observedTo: number | null;
  readonly adoptionReady: boolean;
  readonly reasons: readonly string[];
}

export interface SummarizeEvidenceOptions {
  /**
   * Wall clock to evaluate recency against. When omitted, the newest
   * observation in the set closes the window, so a batch of historical records
   * is judged relative to its own end; live callers pass the current time.
   */
  readonly now?: number;
  readonly policy?: Partial<LearningEvidencePolicy>;
  /** Restrict the summary to one category/surface/project scope. */
  readonly category?: RunExperience['category'];
}

export function summarizeLearningEvidence(
  experiences: readonly RunExperience[],
  options: SummarizeEvidenceOptions = {},
): LearningEvidenceSummary {
  const policy: LearningEvidencePolicy = { ...DEFAULT_LEARNING_EVIDENCE_POLICY, ...options.policy };
  const seenIds = new Set<string>();
  let duplicateObservations = 0;

  const unique = experiences.filter((experience) => {
    if (options.category && experience.category !== options.category) return false;
    if (seenIds.has(experience.id)) {
      // A replayed or re-imported execution is the same observation, not a
      // second sample. It never raises the sample count or confidence.
      duplicateObservations += 1;
      return false;
    }
    seenIds.add(experience.id);
    return true;
  });

  const newest = unique.reduce<number | null>(
    (latest, experience) => latest === null ? experience.finishedAt : Math.max(latest, experience.finishedAt),
    null,
  );
  const now = options.now ?? newest ?? Date.now();
  const fingerprints = new Map<string, number>();
  for (const experience of unique) {
    const key = evidenceFingerprint(experience);
    fingerprints.set(key, (fingerprints.get(key) ?? 0) + 1);
  }
  const distinctObservations = fingerprints.size;
  const repeatedContentSamples = unique.length - distinctObservations;

  let verifiedSamples = 0;
  let unverifiedSamples = 0;
  let failedSamples = 0;
  let staleSamples = 0;
  let recencyWeightedVerified = 0;
  let recencyWeightedTotal = 0;
  let observedFrom: number | null = null;
  let observedTo: number | null = null;
  const evidenceSources = new Set<EvidenceSource>();
  const provenanceIds: string[] = [];

  for (const experience of unique) {
    const ageDays = Math.max(0, (now - experience.finishedAt) / DAY_MS);
    const stale = ageDays > policy.maxAgeDays;
    if (stale) {
      staleSamples += 1;
      continue;
    }
    const recency = 0.5 ** (ageDays / Math.max(1, policy.halfLifeDays));
    const dimensions = outcomeDimensions(experience);
    evidenceSources.add(dimensions.evidenceSource);
    provenanceIds.push(experience.id);
    observedFrom = observedFrom === null ? experience.finishedAt : Math.min(observedFrom, experience.finishedAt);
    observedTo = observedTo === null ? experience.finishedAt : Math.max(observedTo, experience.finishedAt);
    recencyWeightedTotal += recency;
    if (dimensions.outcome === 'verified_success') {
      verifiedSamples += 1;
      recencyWeightedVerified += recency;
    } else if (dimensions.outcome === 'unverified_success') {
      unverifiedSamples += 1;
    } else if (dimensions.outcome === 'failure') {
      failedSamples += 1;
    }
  }

  const scored = verifiedSamples + unverifiedSamples;
  const [wilsonLower, wilsonUpper] = scored > 0
    ? wilsonInterval(verifiedSamples, scored)
    : [0, 1];
  const verifiedShare = scored > 0 ? verifiedSamples / scored : 0;

  const reasons: string[] = [];
  if (verifiedSamples < policy.minVerifiedSamples) {
    reasons.push(`only ${verifiedSamples} verified sample(s); ${policy.minVerifiedSamples} required`);
  }
  if (failedSamples > 0) reasons.push(`${failedSamples} contradicting failure(s) recorded`);
  if (wilsonLower < policy.minWilsonLower) {
    reasons.push(`verified share lower bound ${wilsonLower.toFixed(3)} is below ${policy.minWilsonLower}`);
  }
  if (recencyWeightedVerified < policy.minRecencyWeightedVerified) {
    reasons.push(`recency-weighted verified evidence ${recencyWeightedVerified.toFixed(2)} is below ${policy.minRecencyWeightedVerified}`);
  }
  if (scored === 0) reasons.push('no verified or unverified outcome is in the evidence window');

  return {
    samples: unique.length,
    verifiedSamples,
    unverifiedSamples,
    failedSamples,
    duplicateObservations,
    distinctObservations,
    repeatedContentSamples,
    staleSamples,
    wilsonLower: Number(wilsonLower.toFixed(3)),
    wilsonUpper: Number(wilsonUpper.toFixed(3)),
    verifiedShare: Number(verifiedShare.toFixed(3)),
    recencyWeightedVerified: Number(recencyWeightedVerified.toFixed(3)),
    recencyWeightedTotal: Number(recencyWeightedTotal.toFixed(3)),
    evidenceSources: [...evidenceSources],
    provenanceIds,
    observedFrom,
    observedTo,
    adoptionReady: reasons.length === 0,
    reasons,
  };
}

/**
 * Snapshot of how a persisted procedure was judged, stored alongside it so an
 * audit can tell verified evidence from repeated unverified observations.
 */
export interface LearningEvidenceBasis {
  readonly verifiedSamples: number;
  readonly unverifiedSamples: number;
  readonly failedSamples: number;
  readonly duplicateObservations: number;
  readonly distinctObservations: number;
  readonly repeatedContentSamples: number;
  readonly staleSamples: number;
  readonly wilsonLower: number;
  readonly recencyWeightedVerified: number;
  readonly evidenceSources: EvidenceSource[];
  readonly observedFrom: number | null;
  readonly observedTo: number | null;
  readonly adoptionReady: boolean;
  readonly reasons: readonly string[];
}

export function toEvidenceBasis(summary: LearningEvidenceSummary): LearningEvidenceBasis {
  return {
    verifiedSamples: summary.verifiedSamples,
    unverifiedSamples: summary.unverifiedSamples,
    failedSamples: summary.failedSamples,
    duplicateObservations: summary.duplicateObservations,
    distinctObservations: summary.distinctObservations,
    repeatedContentSamples: summary.repeatedContentSamples,
    staleSamples: summary.staleSamples,
    wilsonLower: summary.wilsonLower,
    recencyWeightedVerified: summary.recencyWeightedVerified,
    evidenceSources: [...summary.evidenceSources],
    observedFrom: summary.observedFrom,
    observedTo: summary.observedTo,
    adoptionReady: summary.adoptionReady,
    reasons: [...summary.reasons],
  };
}
