/**
 * Downstream adapters over the deterministic research outcome.
 *
 * Every learning/intelligence consumer receives its signals from these
 * functions so completion and verification can never drift apart per surface,
 * and execution success is never presented as verified research quality.
 */

import type { ResearchOutcomeAssessment } from './outcome';

export interface ResearchConsumerContext {
  /** Whether the research engine produced a result (`outcome.ok`). */
  executedOk: boolean;
  aborted: boolean;
}

export type ResearchSkillSignal = 'skill_verified' | 'skill_completed' | 'skill_failed';

export type ResearchEffectivenessOutcome = 'verified' | 'completed' | 'failed' | 'aborted';

export type ResearchApniLifecycle = 'completed' | 'failed' | 'aborted' | 'partial';

export type ResearchVerificationMethod = 'source_backed' | 'none';

export type ResearchLearningOutcome = 'verified' | 'unverified' | 'failure' | 'aborted';

export function researchExecutionCompleted(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): boolean {
  return context.executedOk && !context.aborted && assessment.executionCompleted;
}

export function researchVerificationSatisfied(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): boolean {
  return context.executedOk && !context.aborted && assessment.verificationSatisfied;
}

export function researchSkillSignal(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): ResearchSkillSignal {
  if (researchVerificationSatisfied(assessment, context)) return 'skill_verified';
  return researchExecutionCompleted(assessment, context) ? 'skill_completed' : 'skill_failed';
}

export function researchEffectivenessOutcome(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): ResearchEffectivenessOutcome {
  if (context.aborted) return 'aborted';
  if (!context.executedOk) return 'failed';
  return researchVerificationSatisfied(assessment, context) ? 'verified' : 'completed';
}

export function researchApniSignals(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): {
  completed: boolean;
  verified: boolean;
  verificationMethod: ResearchVerificationMethod;
  lifecycle: ResearchApniLifecycle;
} {
  const completed = researchExecutionCompleted(assessment, context);
  const verified = researchVerificationSatisfied(assessment, context);
  const lifecycle: ResearchApniLifecycle = context.aborted
    ? 'aborted'
    : !completed
      ? 'failed'
      : assessment.completion.evaluated && !assessment.completion.complete
        ? 'partial'
        : 'completed';
  return {
    completed,
    verified,
    verificationMethod: verified ? 'source_backed' : 'none',
    lifecycle,
  };
}

export function researchRlmSignals(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): { verified: boolean; completed: boolean } {
  return {
    verified: researchVerificationSatisfied(assessment, context),
    completed: researchExecutionCompleted(assessment, context),
  };
}

export function researchLearningOutcome(
  assessment: ResearchOutcomeAssessment,
  context: ResearchConsumerContext,
): ResearchLearningOutcome {
  if (context.aborted) return 'aborted';
  if (!researchExecutionCompleted(assessment, context)) return 'failure';
  return researchVerificationSatisfied(assessment, context) ? 'verified' : 'unverified';
}

/**
 * Report-facing evidence quality: independently verified findings weigh fully,
 * provisional support weighs half and can never reach the verified ceiling.
 */
export function researchEvidenceQuality(assessment: ResearchOutcomeAssessment): number {
  const total = assessment.claims.total;
  if (total === 0) return 0;
  return Math.round(((assessment.claims.independentlyVerified + assessment.claims.supported * 0.5) / total) * 100) / 100;
}
