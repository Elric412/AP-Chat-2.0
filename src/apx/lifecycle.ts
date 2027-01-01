/**
 * APX lifecycle state machines.
 *
 * Artifacts, plugin instances, invocations and updates move for different
 * reasons, so each gets its own machine. A single enum would force illegal
 * transitions to look legal: an artifact cannot "drain", and an invocation
 * cannot be "staged". Every transition used by the supervisor goes through
 * these guards.
 *
 * Invocation states are a checked projection of the durable kernel's attempt
 * lifecycle — APX never keeps a second execution journal.
 */

import type {
  ArtifactStatus,
  InstanceStatus,
  InvocationStatus,
  UpdateStatus,
} from './types';

const ARTIFACT_TRANSITIONS: Record<ArtifactStatus, ArtifactStatus[]> = {
  DISCOVERED: ['STAGED', 'FAILED', 'QUARANTINED'],
  STAGED: ['VERIFIED', 'INSTALLED', 'FAILED', 'QUARANTINED', 'REMOVAL_PENDING'],
  VERIFIED: ['INSTALLED', 'FAILED', 'QUARANTINED'],
  INSTALLED: ['DISABLED', 'REMOVAL_PENDING', 'QUARANTINED', 'FAILED'],
  DISABLED: ['INSTALLED', 'REMOVAL_PENDING', 'QUARANTINED'],
  REMOVAL_PENDING: ['REMOVED', 'FAILED'],
  REMOVED: [],
  FAILED: ['STAGED', 'QUARANTINED', 'REMOVAL_PENDING'],
  QUARANTINED: ['STAGED', 'REMOVAL_PENDING'],
};

const INSTANCE_TRANSITIONS: Record<InstanceStatus, InstanceStatus[]> = {
  WAITING_FOR_DEPENDENCIES: ['STARTING', 'FAILED', 'QUARANTINED', 'DISPOSED'],
  STARTING: ['ACTIVE', 'FAILED', 'DISPOSED'],
  ACTIVE: ['DRAINING', 'WAITING_FOR_DEPENDENCIES', 'FAILED', 'QUARANTINED'],
  DRAINING: ['DISPOSED', 'FAILED'],
  // Re-enabling a disabled plugin starts a new activation under the same
  // stable instance identity; its previous registrations were already disposed.
  DISPOSED: ['STARTING', 'WAITING_FOR_DEPENDENCIES', 'FAILED'],
  FAILED: ['STARTING', 'WAITING_FOR_DEPENDENCIES', 'DISPOSED'],
  QUARANTINED: ['STARTING', 'WAITING_FOR_DEPENDENCIES', 'DISPOSED'],
};

const INVOCATION_TRANSITIONS: Record<InvocationStatus, InvocationStatus[]> = {
  QUEUED: ['ADMITTED', 'CANCELLED', 'FAILED'],
  ADMITTED: ['AUTHORIZED', 'FAILED', 'CANCELLED'],
  AUTHORIZED: ['AWAITING_APPROVAL', 'RUNNING', 'FAILED', 'CANCELLED'],
  AWAITING_APPROVAL: ['RUNNING', 'FAILED', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'CANCELLED', 'OUTCOME_UNKNOWN'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
  OUTCOME_UNKNOWN: ['COMPLETED', 'FAILED'],
};

const UPDATE_TRANSITIONS: Record<UpdateStatus, UpdateStatus[]> = {
  STAGE_CANDIDATE: ['VALIDATE', 'FAILED'],
  VALIDATE: ['PREPARE_ACTIVATION', 'FAILED', 'ROLLED_BACK'],
  PREPARE_ACTIVATION: ['COMMIT_GENERATION', 'FAILED', 'ROLLED_BACK'],
  COMMIT_GENERATION: ['DRAIN_PREVIOUS', 'FAILED'],
  DRAIN_PREVIOUS: ['DISPOSE_PREVIOUS', 'FAILED'],
  DISPOSE_PREVIOUS: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['ROLLED_BACK'],
  ROLLED_BACK: [],
};

export class LifecycleError extends Error {
  constructor(
    public readonly machine: 'artifact' | 'instance' | 'invocation' | 'update',
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`${machine} lifecycle cannot move ${from} -> ${to}`);
    this.name = 'LifecycleError';
  }
}

export function canTransitionArtifact(from: ArtifactStatus, to: ArtifactStatus): boolean {
  return from === to || (ARTIFACT_TRANSITIONS[from] ?? []).includes(to);
}

export function canTransitionInstance(from: InstanceStatus, to: InstanceStatus): boolean {
  return from === to || (INSTANCE_TRANSITIONS[from] ?? []).includes(to);
}

export function canTransitionInvocation(from: InvocationStatus, to: InvocationStatus): boolean {
  return from === to || (INVOCATION_TRANSITIONS[from] ?? []).includes(to);
}

export function canTransitionUpdate(from: UpdateStatus, to: UpdateStatus): boolean {
  return from === to || (UPDATE_TRANSITIONS[from] ?? []).includes(to);
}

export function assertArtifactTransition(from: ArtifactStatus, to: ArtifactStatus): void {
  if (!canTransitionArtifact(from, to)) throw new LifecycleError('artifact', from, to);
}

export function assertInstanceTransition(from: InstanceStatus, to: InstanceStatus): void {
  if (!canTransitionInstance(from, to)) throw new LifecycleError('instance', from, to);
}

export function assertInvocationTransition(from: InvocationStatus, to: InvocationStatus): void {
  if (!canTransitionInvocation(from, to)) throw new LifecycleError('invocation', from, to);
}

export function assertUpdateTransition(from: UpdateStatus, to: UpdateStatus): void {
  if (!canTransitionUpdate(from, to)) throw new LifecycleError('update', from, to);
}

/**
 * Project a durable attempt status onto the invocation lifecycle. This is the
 * only mapping APX is allowed to use; a new kernel state must be added here
 * deliberately rather than silently unrepresented.
 */
export function invocationStatusForAttempt(
  status: 'PREPARED' | 'DISPATCHED' | 'OUTCOME_UNKNOWN' | 'RESULT_PERSISTED' | 'RECONCILING' | 'CLOSED' | 'ABORTED',
  options: { approved: boolean; succeeded: boolean },
): InvocationStatus {
  switch (status) {
    case 'PREPARED':
      return options.approved ? 'AUTHORIZED' : 'AWAITING_APPROVAL';
    case 'DISPATCHED':
      return 'RUNNING';
    case 'RESULT_PERSISTED':
    case 'CLOSED':
      return options.succeeded ? 'COMPLETED' : 'FAILED';
    case 'OUTCOME_UNKNOWN':
    case 'RECONCILING':
      return 'OUTCOME_UNKNOWN';
    case 'ABORTED':
      return 'FAILED';
  }
}
