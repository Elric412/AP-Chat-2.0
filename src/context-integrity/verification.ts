/**
 * Verification and finalization semantics.
 *
 * Execution completion, requirement satisfaction, factual correctness, artifact
 * validity, creative quality, independent verification and final-response
 * readiness are separate axes. Collapsing them produced confident-sounding
 * footers that hid missing evidence and leaked diagnostics into creative work.
 */

import type { FinalizationSummary, SubtaskAggregate } from '../types/swarm/reliability';
import type { TaskIntent, VerificationAxes } from './types';
import { outputContractFor } from './contracts';

export interface CriterionScoreLike {
  readonly name: string;
  readonly score: number;
  readonly reasoning?: string;
}

export interface VerifierFeedbackInput {
  readonly feedbacks: readonly string[];
  readonly criteriaScores?: readonly CriterionScoreLike[];
  readonly gaps?: readonly string[];
  readonly decision: string;
  readonly overallScore: number;
}

/**
 * Build verifier feedback. Never substitutes a generic success-sounding line
 * for missing evidence: when the model returned no rationale, the summary
 * states what the decision and scores actually show.
 */
export function buildVerifierFeedbackSummary(input: VerifierFeedbackInput): string {
  const real = input.feedbacks.map((entry) => entry.trim()).filter(Boolean);
  if (real.length > 0) return real.join('\n\n');

  const score = Math.round(input.overallScore * 100);
  const parts: string[] = [
    `No verifier rationale was returned; decision: ${input.decision} (overall score ${score}%).`,
  ];
  const weakest = [...(input.criteriaScores ?? [])]
    .filter((criterion) => Number.isFinite(criterion.score))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);
  if (weakest.length > 0) {
    parts.push(
      `Weakest criteria: ${weakest.map((criterion) => `${criterion.name} ${Math.round(criterion.score * 100)}%`).join(', ')}.`,
    );
  }
  if (input.gaps && input.gaps.length > 0) {
    parts.push(`Detected gaps: ${input.gaps.slice(0, 5).join('; ')}.`);
  }
  if (input.decision === 'accept' && weakest.length === 0 && (!input.gaps || input.gaps.length === 0)) {
    parts.push('The verifier accepted the result but supplied no supporting rationale; treat the result as unverified until evidence is inspected.');
  }
  return parts.join(' ');
}

/** Deterministic verifier feedback: describe the checks that actually ran. */
export function buildDeterministicVerifierFeedback(
  checks: ReadonlyArray<{ readonly name: string; readonly passed: boolean; readonly message: string }>,
  gaps: readonly string[],
): string {
  if (gaps.length > 0) return `Verification identified issues: ${gaps.join('; ')}`;
  const passedNames = checks.filter((check) => check.passed).map((check) => check.name).filter(Boolean);
  if (passedNames.length === 0) {
    return 'No deterministic check was executed; the result is unverified.';
  }
  return `Deterministic checks passed (${passedNames.join(', ')}). This covers structural and heuristic checks only, not independent semantic verification.`;
}

export interface AssessVerificationInput {
  readonly intent: TaskIntent;
  readonly executionCompleted: boolean;
  readonly hasDeliverable: boolean;
  readonly aggregate?: Pick<SubtaskAggregate, 'total' | 'verified' | 'unverified' | 'rejected' | 'allRequiredVerified' | 'failed' | 'completed'>;
  readonly finalization?: Pick<FinalizationSummary, 'state' | 'partial' | 'reason'>;
  readonly verificationEvaluated?: boolean;
  readonly artifactInvalid?: boolean;
}

/**
 * Assess each axis independently. A run can execute successfully while its
 * output is unverified; a creative artifact can satisfy the request without
 * technical-style subtask verification.
 */
export function assessVerificationAxes(input: AssessVerificationInput): VerificationAxes {
  const contract = outputContractFor(input.intent);
  const aggregate = input.aggregate;
  const evaluated = input.verificationEvaluated ?? Boolean(aggregate);

  const executionCompleted = input.executionCompleted;
  const rejected = aggregate?.rejected ?? 0;
  const failed = aggregate?.failed ?? 0;
  const allVerified = Boolean(aggregate?.allRequiredVerified) && evaluated && rejected === 0 && failed === 0;

  let requirementsSatisfied: VerificationAxes['requirementsSatisfied'] = 'unknown';
  if (!executionCompleted || !input.hasDeliverable) {
    requirementsSatisfied = 'no';
  } else if (evaluated && aggregate) {
    requirementsSatisfied = rejected === 0 && failed === 0 ? 'yes' : 'no';
  } else if (contract.verificationMode === 'none' || contract.verificationMode === 'creative_quality') {
    requirementsSatisfied = input.hasDeliverable ? 'yes' : 'unknown';
  }

  let factualCorrectness: VerificationAxes['factualCorrectness'];
  if (contract.verificationMode === 'none' || contract.verificationMode === 'creative_quality') {
    factualCorrectness = 'not_applicable';
  } else if (allVerified) {
    factualCorrectness = 'verified';
  } else {
    factualCorrectness = 'unverified';
  }

  let artifactValid: VerificationAxes['artifactValid'];
  if (contract.verificationMode === 'none' || contract.verificationMode === 'creative_quality') {
    artifactValid = 'not_applicable';
  } else if (input.artifactInvalid) {
    artifactValid = 'invalid';
  } else if (!input.hasDeliverable) {
    artifactValid = 'invalid';
  } else {
    artifactValid = evaluated ? (allVerified ? 'valid' : 'unknown') : 'unknown';
  }

  let creativeQuality: VerificationAxes['creativeQuality'];
  if (contract.verificationMode === 'creative_quality') {
    creativeQuality = !input.hasDeliverable
      ? 'needs_revision'
      : evaluated && (rejected > 0 || failed > 0)
        ? 'needs_revision'
        : input.hasDeliverable
          ? 'satisfies_request'
          : 'unknown';
  } else {
    creativeQuality = 'not_applicable';
  }

  const independentlyVerified = evaluated && allVerified && contract.verificationMode !== 'creative_quality' && contract.verificationMode !== 'none';

  const finalizationBlocked = input.finalization
    ? input.finalization.state === 'failed' || input.finalization.state === 'unavailable'
    : false;
  const finalResponseReady = executionCompleted && input.hasDeliverable && !finalizationBlocked;

  return {
    executionCompleted,
    requirementsSatisfied,
    factualCorrectness,
    artifactValid,
    creativeQuality,
    independentlyVerified,
    finalResponseReady,
  };
}

/**
 * Whether a verification/finalization note materially affects the deliverable.
 * Creative and conversational outputs suppress raw diagnostics; a missing
 * deliverable still surfaces the failure.
 */
export function buildMaterialNotice(
  intent: TaskIntent,
  axes: VerificationAxes,
  facts: { readonly hasDeliverable: boolean; readonly incompleteCount?: number; readonly reason?: string },
): string {
  const contract = outputContractFor(intent);
  if (!facts.hasDeliverable) {
    return facts.reason
      ? `The requested ${contract.label.toLowerCase()} could not be produced: ${facts.reason}`
      : 'The requested output could not be produced.';
  }
  if (!contract.allowDiagnosticsFooter) return '';

  const lines: string[] = [];
  if (axes.factualCorrectness === 'unverified' && contract.verificationMode !== 'none') {
    lines.push('Some results were not independently verified; treat provisional findings as provisional.');
  }
  if ((facts.incompleteCount ?? 0) > 0) {
    lines.push(`${facts.incompleteCount} part${facts.incompleteCount === 1 ? '' : 's'} of the work did not finish and ${facts.incompleteCount === 1 ? 'is' : 'are'} not included.`);
  }
  return lines.join(' ');
}
