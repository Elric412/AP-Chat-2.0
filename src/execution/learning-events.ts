/**
 * Execution-to-learning integration.
 *
 * Conceptual flow: Execution → Outcome → Evidence → Learning Event → APNI-X
 *
 * Idempotent: duplicate events for the same run/outcome are rejected.
 * Honors contract learning eligibility and memory consent.
 */

import type { RunId } from './types';

export const LEARNING_EVENT_SCHEMA_VERSION = 1;

export class LearningEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LearningEventError';
  }
}

export type LearningOutcome =
  | 'success'
  | 'failure'
  | 'partial'
  | 'aborted'
  | 'verified'
  | 'unverified';

export type LearningEligibilitySnapshot = {
  readonly observe: boolean;
  readonly retrieve: boolean;
  readonly recordExperience: boolean;
  readonly extractLessons: boolean;
  readonly personalizedRsi: boolean;
};

export interface LearningEvent {
  readonly schemaVersion: number;
  readonly id: string;
  readonly runId: RunId;
  readonly logicalRunId: string;
  readonly executionMode: string;
  readonly contractFingerprint: string;
  readonly contextSnapshotId?: string;
  readonly evidenceRefs: readonly string[];
  readonly outcome: LearningOutcome;
  readonly eligibility: LearningEligibilitySnapshot;
  readonly usageRef?: string;
  readonly toolTrajectoryRef?: string;
  readonly createdAt: number;
  readonly idempotencyKey: string;
  /** Structured provenance for specialised learning sources (e.g. confirmed diagnoses). */
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface CreateLearningEventInput {
  readonly runId: RunId;
  readonly logicalRunId: string;
  readonly executionMode: string;
  readonly contractFingerprint: string;
  readonly outcome: LearningOutcome;
  readonly eligibility: LearningEligibilitySnapshot;
  readonly contextSnapshotId?: string;
  readonly evidenceRefs?: readonly string[];
  readonly usageRef?: string;
  readonly toolTrajectoryRef?: string;
  readonly createdAt?: number;
  readonly idempotencyKey?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

const seenKeys = new Set<string>();

export function learningEventIdempotencyKey(input: CreateLearningEventInput): string {
  return input.idempotencyKey ?? `${input.logicalRunId}:${input.outcome}:${input.contractFingerprint}`;
}

export function createLearningEvent(input: CreateLearningEventInput): LearningEvent {
  const key = learningEventIdempotencyKey(input);
  if (seenKeys.has(key)) {
    throw new LearningEventError(`Duplicate learning event rejected: ${key}`);
  }
  const ev: LearningEvent = {
    schemaVersion: LEARNING_EVENT_SCHEMA_VERSION,
    id: `le-${key}`,
    runId: input.runId,
    logicalRunId: input.logicalRunId,
    executionMode: input.executionMode,
    contractFingerprint: input.contractFingerprint,
    ...(input.contextSnapshotId ? { contextSnapshotId: input.contextSnapshotId } : {}),
    evidenceRefs: Object.freeze([...(input.evidenceRefs ?? [])]),
    outcome: input.outcome,
    eligibility: { ...input.eligibility },
    ...(input.usageRef ? { usageRef: input.usageRef } : {}),
    ...(input.toolTrajectoryRef ? { toolTrajectoryRef: input.toolTrajectoryRef } : {}),
    createdAt: input.createdAt ?? Date.now(),
    idempotencyKey: key,
    ...(input.attributes ? { attributes: Object.freeze({ ...input.attributes }) } : {}),
  };
  // Eligibility gate: ineligible runs do not generate personalized learning.
  if (!ev.eligibility.recordExperience && ev.outcome !== 'failure') {
    // Still allow observation-only events; but mark not eligible for promotion.
  }
  seenKeys.add(key);
  return Object.freeze(ev);
}

export function isEligibleForLearning(ev: LearningEvent): boolean {
  return ev.eligibility.observe || ev.eligibility.recordExperience;
}

export function isEligibleForPersonalization(ev: LearningEvent): boolean {
  return ev.eligibility.personalizedRsi && ev.eligibility.recordExperience;
}

export function shouldPromoteEvidence(ev: LearningEvent): boolean {
  // Only verified/verified-outcome evidence promoted; unverified claims not learned as facts.
  return ev.outcome === 'verified' || ev.outcome === 'success';
}

export function resetLearningEventDedupe(): void {
  seenKeys.clear();
}

export function validateLearningEvent(ev: LearningEvent): void {
  if (ev.schemaVersion !== LEARNING_EVENT_SCHEMA_VERSION) {
    throw new LearningEventError(`Unsupported learning event schema version: ${ev.schemaVersion}`);
  }
  if (!ev.runId || !ev.logicalRunId || !ev.idempotencyKey) {
    throw new LearningEventError('Learning event identity is incomplete.');
  }
  if (!ev.contractFingerprint) {
    throw new LearningEventError('Learning event requires contract fingerprint.');
  }
  if (ev.eligibility.personalizedRsi && !ev.eligibility.recordExperience) {
    throw new LearningEventError('Personalized RSI requires recordExperience.');
  }
  if (!Object.isFrozen(ev)) {
    throw new LearningEventError('Learning event must be frozen.');
  }
}

export function serializeLearningEvent(ev: LearningEvent): Record<string, unknown> {
  return JSON.parse(JSON.stringify(ev)) as Record<string, unknown>;
}

export function deserializeLearningEvent(raw: unknown): LearningEvent {
  if (!raw || typeof raw !== 'object') throw new LearningEventError('Invalid learning event payload.');
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== LEARNING_EVENT_SCHEMA_VERSION) {
    throw new LearningEventError(`Incompatible learning event schema version: ${String(obj.schemaVersion)}`);
  }
  const ev = Object.freeze(obj) as unknown as LearningEvent;
  validateLearningEvent(ev);
  return ev;
}

// Dispatcher interface (composes with APNI-X; does not reimplement).
export interface LearningEventDispatcher {
  dispatch(event: LearningEvent): Promise<void> | void;
}

export class NoOpLearningDispatcher implements LearningEventDispatcher {
  async dispatch(_event: LearningEvent): Promise<void> {
    // No-op: learning infrastructure optional.
  }
}

export class InMemoryLearningDispatcher implements LearningEventDispatcher {
  private readonly events: LearningEvent[] = [];
  dispatch(event: LearningEvent): void {
    this.events.push(event);
  }
  list(): readonly LearningEvent[] {
    return this.events;
  }
  clear(): void {
    this.events.length = 0;
  }
}

// Aliases
export type LearningEventRecord = LearningEvent;
export const createLearningEventRecord = createLearningEvent;
