/**
 * APNI learning bridge for Failure Intelligence.
 *
 * Only confirmed diagnoses become learning events. A hypothesis, however
 * plausible, never teaches APNI. Promotion is idempotent (persistent
 * idempotency key in the operational store plus the learning-event dedupe),
 * carries evidence provenance, confidence, sample size and correction
 * attribution, and never changes governance on its own.
 */

import {
  createLearningEvent,
  type CreateLearningEventInput,
  type LearningEligibilitySnapshot,
  type LearningEvent,
} from './learning-events';
import type { FailureDiagnosis } from './failure-diagnosis';
import type { OperationalStore, StoredDiagnosis, StoredLearningRecord } from './operational-store';

export interface DiagnosisLearningOptions {
  readonly eligibility?: LearningEligibilitySnapshot;
  readonly userCorrected?: boolean;
  readonly remediationSucceeded?: boolean | null;
  readonly sampleSize?: number;
  readonly now?: number;
  /** Optional existing learning sink (e.g. dispatcher); receives only promoted events. */
  readonly dispatch?: (event: LearningEvent) => void | Promise<void>;
}

export type DiagnosisLearningResult =
  | {
      readonly promoted: true;
      readonly record: StoredLearningRecord;
      readonly event: LearningEvent;
    }
  | {
      readonly promoted: false;
      readonly reason:
        | 'diagnosis_not_found'
        | 'not_confirmed'
        | 'rejected_by_confirmation'
        | 'no_primary_cause'
        | 'ineligible_outcome'
        | 'learning_not_permitted'
        | 'duplicate'
        | 'rejected_by_learning_event';
      readonly detail: string;
    };

const OBSERVE_ONLY: LearningEligibilitySnapshot = {
  observe: true,
  retrieve: false,
  recordExperience: false,
  extractLessons: false,
  personalizedRsi: false,
};

/**
 * Promote one stored diagnosis into a learning event.
 *
 * Preconditions:
 * - the diagnosis exists and carries an explicit confirmation record;
 * - the confirmation accepted the diagnosis (a corrected category replaces the
 *   primary category and is marked as a correction with provenance);
 * - the outcome is a real failure or uncertain outcome, not a verified success;
 * - eligibility permits at least observation; experience recording is only
 *   marked when the supplied eligibility grants it.
 */
export function promoteDiagnosisLearning(
  operational: OperationalStore,
  diagnosisId: string,
  options: DiagnosisLearningOptions = {},
): DiagnosisLearningResult {
  const stored = operational.getDiagnosis<FailureDiagnosis>(diagnosisId);
  if (!stored) {
    return { promoted: false, reason: 'diagnosis_not_found', detail: 'No stored diagnosis has this id.' };
  }
  return promoteStoredDiagnosis(operational, stored, options);
}

export function promoteStoredDiagnosis(
  operational: OperationalStore,
  stored: StoredDiagnosis<FailureDiagnosis>,
  options: DiagnosisLearningOptions = {},
): DiagnosisLearningResult {
  const confirmation = stored.confirmation;
  if (!confirmation) {
    return {
      promoted: false,
      reason: 'not_confirmed',
      detail: 'Diagnosis has not been confirmed; hypotheses are not taught to APNI.',
    };
  }
  if (!confirmation.confirmed) {
    return {
      promoted: false,
      reason: 'rejected_by_confirmation',
      detail: 'The user rejected this diagnosis; it is not promoted to APNI.',
    };
  }
  const diagnosis = stored.payload;
  if (diagnosis.outcomeKind === 'verified_success') {
    return {
      promoted: false,
      reason: 'ineligible_outcome',
      detail: 'Verified successes are handled by the outcome learning path, not diagnosis promotion.',
    };
  }
  const primaryCategory = confirmation.correctedPrimaryCategory ?? diagnosis.primaryCause?.categoryId ?? null;
  if (!primaryCategory) {
    return {
      promoted: false,
      reason: 'no_primary_cause',
      detail: 'Diagnosis has no primary or corrected category to learn from.',
    };
  }
  const eligibility = options.eligibility ?? OBSERVE_ONLY;
  if (!eligibility.observe && !eligibility.recordExperience) {
    return {
      promoted: false,
      reason: 'learning_not_permitted',
      detail: 'Learning eligibility denies observation and experience recording.',
    };
  }

  const idempotencyKey = `diagnosis:${diagnosis.id}:${primaryCategory}`;
  const existing = operational.getLearningRecordByKey(idempotencyKey);
  if (existing) {
    return {
      promoted: false,
      reason: 'duplicate',
      detail: `Learning record ${existing.id} already exists for this confirmed diagnosis.`,
    };
  }

  const now = options.now ?? Date.now();
  const confidence = diagnosis.confidence;
  const attributes: Readonly<Record<string, unknown>> = {
    source: 'failure_intelligence',
    diagnosisId: diagnosis.id,
    taxonomyVersion: diagnosis.taxonomyVersion,
    categoryId: primaryCategory,
    originalCategoryId: diagnosis.primaryCause?.categoryId ?? null,
    confidence,
    confirmedBy: confirmation.confirmedBy,
    confirmedAt: confirmation.confirmedAt,
    corrected: confirmation.correctedPrimaryCategory !== null,
    note: confirmation.note,
    userCorrected: options.userCorrected === true || confirmation.correctedPrimaryCategory !== null,
    remediationSucceeded: options.remediationSucceeded ?? null,
    sampleSize: Math.max(1, options.sampleSize ?? 1),
    contextSnapshotIds: diagnosis.boundaryLinks.contextSnapshotIds,
    providerRequestIds: diagnosis.boundaryLinks.providerRequestIds,
    changeSetIds: diagnosis.boundaryLinks.changeSetIds,
  };

  const eventInput: CreateLearningEventInput = {
    runId: diagnosis.runId,
    logicalRunId: `kernel:${diagnosis.runId}`,
    executionMode: 'diagnosis',
    contractFingerprint: `failure-diagnosis:${diagnosis.taxonomyVersion}`,
    outcome: diagnosis.outcomeKind === 'failure' ? 'failure' : 'unverified',
    eligibility,
    ...(diagnosis.boundaryLinks.contextSnapshotIds[0] ? { contextSnapshotId: diagnosis.boundaryLinks.contextSnapshotIds[0] } : {}),
    evidenceRefs: [
      `diagnosis:${diagnosis.id}`,
      ...diagnosis.hypotheses
        .filter((hypothesis) => hypothesis.categoryId === primaryCategory || hypothesis.id === diagnosis.primaryCause?.id)
        .flatMap((hypothesis) => hypothesis.evidence.map((item) => `evidence:${item.ref.kind}:${item.ref.id}`)),
    ],
    createdAt: now,
    idempotencyKey,
    attributes,
  };

  let event: LearningEvent;
  try {
    event = createLearningEvent(eventInput);
  } catch (error) {
    return {
      promoted: false,
      reason: 'rejected_by_learning_event',
      detail: error instanceof Error ? error.message : 'learning event rejected',
    };
  }

  const { record, created } = operational.insertLearningRecord({
    idempotencyKey,
    runId: diagnosis.runId,
    diagnosisId: diagnosis.id,
    createdAt: now,
    event: { ...event },
  });
  if (!created) {
    return { promoted: false, reason: 'duplicate', detail: `Learning record ${record.id} already exists for this confirmed diagnosis.` };
  }
  try {
    void options.dispatch?.(event);
  } catch {
    // The durable learning record already exists; a sink failure is retriable
    // from that record and does not undo promotion.
  }
  return { promoted: true, record, event };
}

/**
 * Sample-size and confirmation counters for one category. Counts only; never
 * promotes anything.
 */
export function diagnosisLearningStats(
  operational: OperationalStore,
  categoryId: string,
): { promoted: number; corrected: number; observed: number; experience: number } {
  const records = operational.listLearningRecords();
  let promoted = 0;
  let corrected = 0;
  let observed = 0;
  let experience = 0;
  for (const record of records) {
    const event = record.event as { attributes?: Record<string, unknown>; eligibility?: LearningEligibilitySnapshot };
    if (event.attributes?.categoryId !== categoryId) continue;
    promoted += 1;
    if (event.attributes?.corrected === true) corrected += 1;
    if (event.eligibility?.observe) observed += 1;
    if (event.eligibility?.recordExperience) experience += 1;
  }
  return { promoted, corrected, observed, experience };
}
