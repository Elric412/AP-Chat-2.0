/**
 * Shared evidence and provenance vocabulary.
 *
 * Failure Intelligence, the Context Observatory and Reversible Workspaces all
 * describe the same execution. They reuse the kernel's run, revision, node,
 * attempt, evidence and artifact identifiers, and add only the relations the
 * kernel does not already record (provider request, workspace change set).
 *
 * Nothing here stores data; it is the shape every subsystem references.
 */

import type { RunRow } from './store';

export const PROVENANCE_SCHEMA_VERSION = 1;

export type ExecutionSurface =
  | 'browser-chat'
  | 'browser-agent'
  | 'browser-research'
  | 'browser-swarm'
  | 'server-chat'
  | 'server-agent'
  | 'server-research'
  | 'server-swarm'
  | 'server-job'
  | 'mission'
  | 'kernel'
  | 'sandbox';

export type EvidenceKind =
  | 'run'
  | 'journal'
  | 'attempt'
  | 'span'
  | 'evidence'
  | 'artifact'
  | 'verification'
  | 'context_request'
  | 'change_set'
  | 'workspace_revision'
  | 'provider_failure'
  | 'recovery'
  | 'diagnosis';

/**
 * The identity every operational record carries. `runId` is the physical run
 * the kernel or executor knows; `logicalRunId` groups requests that belong to
 * one user intent (one logical turn can issue several provider requests).
 */
export interface ExecutionIdentity {
  readonly schemaVersion: number;
  readonly runId: string;
  readonly logicalRunId: string;
  readonly objective: string;
  readonly userId: string;
  readonly conversationId: string | null;
  readonly surface: ExecutionSurface;
  readonly mode: string;
  readonly parentRunId: string | null;
  readonly parentNodeId: string | null;
}

export interface EvidenceReference {
  readonly kind: EvidenceKind;
  readonly id: string;
  readonly runId?: string;
  readonly detail?: string;
}

export function evidenceRef(kind: EvidenceKind, id: string, extra: { runId?: string; detail?: string } = {}): EvidenceReference {
  return {
    kind,
    id,
    ...(extra.runId ? { runId: extra.runId } : {}),
    ...(extra.detail ? { detail: extra.detail } : {}),
  };
}

export function logicalRunIdFor(identity: { surface: ExecutionSurface; runId: string }): string {
  return `${identity.surface}:${identity.runId}`;
}

export function identityFromKernelRun(run: RunRow, surface: ExecutionSurface = 'kernel'): ExecutionIdentity {
  return {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    runId: run.id,
    logicalRunId: logicalRunIdFor({ surface, runId: run.id }),
    objective: run.intent.normalizedObjective || run.intent.originalRequest,
    userId: run.userId,
    conversationId: null,
    surface,
    mode: 'kernel',
    parentRunId: run.parentRunId,
    parentNodeId: run.parentNodeId,
  };
}

export interface IdentityInput {
  readonly runId: string;
  readonly objective: string;
  readonly userId: string;
  readonly surface: ExecutionSurface;
  readonly mode: string;
  readonly conversationId?: string | null;
  readonly logicalRunId?: string;
  readonly parentRunId?: string | null;
  readonly parentNodeId?: string | null;
  readonly parentExecutionId?: string | null;
}

export function createIdentity(input: IdentityInput): ExecutionIdentity {
  return {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    runId: input.runId,
    logicalRunId: input.logicalRunId ?? logicalRunIdFor({ surface: input.surface, runId: input.runId }),
    objective: input.objective.slice(0, 500),
    userId: input.userId,
    conversationId: input.conversationId ?? null,
    surface: input.surface,
    mode: input.mode,
    parentRunId: input.parentRunId ?? null,
    parentNodeId: input.parentNodeId ?? null,
  };
}

/**
 * Causation and correlation fields for a journal entry. Existing kernel
 * entries already carry both; operational events that need to point at a
 * provider request or change set use the same fields instead of adding a
 * second clock or sequence.
 */
export interface JournalLink {
  readonly causationId?: string | null;
  readonly correlationId?: string | null;
}

export function linkFor(kind: EvidenceKind, id: string, parent?: string | null): JournalLink {
  return {
    causationId: parent ?? null,
    correlationId: `${kind}:${id}`,
  };
}

/** A compact, serialisable link graph stored beside operational records. */
export interface ProvenanceBundle {
  readonly schemaVersion: number;
  readonly identity: ExecutionIdentity;
  readonly providerRequestId?: string;
  readonly contextSnapshotId?: string;
  readonly changeSetIds?: readonly string[];
  readonly evidence?: readonly EvidenceReference[];
}

export function bundleFor(identity: ExecutionIdentity, extra: Omit<ProvenanceBundle, 'schemaVersion' | 'identity'> = {}): ProvenanceBundle {
  return {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    identity,
    ...(extra.providerRequestId ? { providerRequestId: extra.providerRequestId } : {}),
    ...(extra.contextSnapshotId ? { contextSnapshotId: extra.contextSnapshotId } : {}),
    ...(extra.changeSetIds && extra.changeSetIds.length > 0 ? { changeSetIds: [...extra.changeSetIds] } : {}),
    ...(extra.evidence && extra.evidence.length > 0 ? { evidence: [...extra.evidence] } : {}),
  };
}
