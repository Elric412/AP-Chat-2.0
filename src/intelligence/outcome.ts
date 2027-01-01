/**
 * One definition of what a run's outcome means.
 *
 * Every layer used to answer "did this run succeed?" for itself, and the
 * answers disagreed: the learning layer counted any run without a tool error as
 * a success, the RSI monitor counted any run that did not fail, and the
 * procedure learner counted both — so an unverified completion could be
 * promoted into permanent guidance. This module is the single interpretation,
 * and it separates two claims that are not interchangeable:
 *
 *   verified success   — something checked that the goal was achieved
 *   clean completion    — the run ended without an execution error, nothing more
 *
 * Only verified evidence may justify a learned rule, a procedure or a
 * promotion. Clean completion is a throughput metric for monitoring, never
 * evidence that a task was solved.
 */

import type { RunExperience } from './types';

export type OutcomeEvidence =
  | 'verified_success'
  | 'unverified_success'
  | 'failure'
  | 'aborted'
  | 'interrupted'
  | 'partial'
  | 'unknown';

type OutcomeInput = Pick<RunExperience, 'outcome' | 'verificationPassed'>;

/**
 * Classify a run. Terminal interruption states are kept distinct from failure.
 * `verificationPassed` is authoritative for completed work because it comes
 * from a check that ran after the run's last mutation; it is never inferred
 * from a task label.
 */
export function classifyOutcome(experience: OutcomeInput): OutcomeEvidence {
  if (experience.outcome === 'aborted') return 'aborted';
  if (experience.outcome === 'interrupted') return 'interrupted';
  if (experience.outcome === 'unknown') return 'unknown';
  if (experience.outcome === 'partial') return 'partial';
  if (experience.verificationPassed === true) return 'verified_success';
  if (experience.verificationPassed === false) return 'failure';
  if (experience.outcome === 'failed') return 'failure';
  if (experience.outcome === 'verified') return 'verified_success';
  return 'unverified_success';
}

export function isVerifiedSuccess(experience: OutcomeInput): boolean {
  return classifyOutcome(experience) === 'verified_success';
}

export function isFailure(experience: OutcomeInput): boolean {
  const evidence = classifyOutcome(experience);
  return evidence === 'failure' || evidence === 'aborted';
}

/**
 * Operational definition used by monitoring and latency/cost accounting: the
 * run ended without failing and without a tool error. NOT success evidence.
 */
export function isCleanCompletion(
  experience: OutcomeInput & Pick<RunExperience, 'failures'>,
): boolean {
  const evidence = classifyOutcome(experience);
  return (evidence === 'verified_success' || evidence === 'unverified_success') && experience.failures === 0;
}

/**
 * Weight a run's contribution to learned confidence. Verified evidence counts
 * in full, an unverified clean run counts half, and a failure counts zero
 * positive weight. Nothing here lets an unverified run act like a verified one.
 */
export function evidenceWeight(experience: OutcomeInput & Pick<RunExperience, 'failures'>): number {
  switch (classifyOutcome(experience)) {
    case 'verified_success':
      return 1;
    case 'unverified_success':
      return experience.failures === 0 ? 0.5 : 0;
    default:
      return 0;
  }
}

export function cleanRate(experiences: readonly RunExperience[]): number {
  if (experiences.length === 0) return 0;
  return Number((experiences.filter(isCleanCompletion).length / experiences.length).toFixed(3));
}

export function verifiedRate(experiences: readonly RunExperience[]): number {
  if (experiences.length === 0) return 0;
  return Number((experiences.filter(isVerifiedSuccess).length / experiences.length).toFixed(3));
}

/**
 * The metric a candidate should be judged on. Verification-affecting changes
 * are judged on verified success; everything else on clean completion, because
 * demanding verification from a task that has no verification step would
 * simply measure task composition rather than the change.
 */
export function metricFor(knob: string): 'verified' | 'clean' {
  return knob === 'prompt.verification' ? 'verified' : 'clean';
}

export function rateFor(
  metric: 'verified' | 'clean',
  experiences: readonly RunExperience[],
): number {
  return metric === 'verified' ? verifiedRate(experiences) : cleanRate(experiences);
}

/** Human label for an outcome class, for events and reports. */
export function describeEvidence(evidence: OutcomeEvidence): string {
  switch (evidence) {
    case 'verified_success':
      return 'verified success';
    case 'unverified_success':
      return 'unverified completion';
    case 'failure':
      return 'failure';
    case 'aborted':
      return 'cancelled run';
    case 'interrupted':
      return 'interrupted run';
    case 'partial':
      return 'partially successful run';
    case 'unknown':
      return 'unobserved outcome';
  }
}
