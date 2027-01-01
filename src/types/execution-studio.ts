/**
 * Client view of the durable execution kernel.
 *
 * These are read models for the Studio, not a second contract: every field is
 * produced by `/api/execution/*` from the authoritative SQLite state. Run
 * status and verification verdict stay deliberately separate.
 */

export type ExecutionRunStatus =
  | 'CREATED'
  | 'READY'
  | 'RUNNING'
  | 'WAITING'
  | 'SUSPENDED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'NEEDS_ATTENTION';

export type ExecutionVerdict =
  | 'VERIFIED'
  | 'PARTIALLY_VERIFIED'
  | 'FAILED'
  | 'UNVERIFIED'
  | 'INCONCLUSIVE'
  | 'BLOCKED';

export interface ExecutionRunSummary {
  id: string;
  status: ExecutionRunStatus;
  verdict: ExecutionVerdict | null;
  createdAt: number;
  updatedAt: number;
  objective: string;
  parentRunId: string | null;
  error: string | null;
}

export interface ExecutionCriterion {
  id: string;
  requirementId: string;
  description: string;
  criterionClass: string;
  mandatory: boolean;
  check?: { type: string; [key: string]: unknown };
}

export interface ExecutionRequirement {
  id: string;
  text: string;
  kind: string;
  mandatory: boolean;
}

export interface ExecutionIntent {
  id: string;
  originalRequest: string;
  normalizedObjective: string;
  requirements: ExecutionRequirement[];
  acceptanceCriteria: ExecutionCriterion[];
  ambiguities: Array<{ id: string; question: string; impact: string; resolved: boolean }>;
  riskClass: string;
  verificationRequirement: string;
}

export interface ExecutionVerdictReport {
  verdict: ExecutionVerdict;
  criteria: Array<{
    criterionId: string;
    state: string;
    detail: string;
    evidenceIds: string[];
  }>;
  reasons: string[];
  executionComplete: boolean;
  checkedAt: number;
}

export interface ExecutionRun {
  id: string;
  userId: string;
  status: ExecutionRunStatus;
  intent: ExecutionIntent;
  verdict: ExecutionVerdict | null;
  verdictReport: ExecutionVerdictReport | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  parentRunId: string | null;
  parentNodeId: string | null;
}

export interface ExecutionNode {
  id: string;
  kind: string;
  title: string;
  tool?: string;
  dependencies: string[];
  input?: Record<string, unknown>;
  risk?: string;
}

export interface ExecutionAttempt {
  id: string;
  nodeId: string;
  toolId: string;
  status: string;
  iteration: number;
  effect: { kind: string };
  dispatch: { state: string; at: number | null; externalRef: string | null };
  result: { state: string; output: unknown };
  failure: { class: string; message: string } | null;
  preparedAt: number;
  updatedAt: number;
}

export interface ExecutionEvidence {
  id: string;
  nodeId: string;
  criterionId: string | null;
  source: string;
  observationType: string;
  expected: string | null;
  observed: string | null;
  method: string;
  verifierId: string;
  result: 'pass' | 'fail' | 'unknown';
  observedAt: number;
}

export interface ExecutionArtifact {
  path: string;
  sha256: string;
  bytes: number;
  mime: string;
}

export interface ExecutionApproval {
  id: string;
  nodeId: string;
  attemptId: string | null;
  toolId: string;
  target: string;
  paramsHash: string;
  expiresAt: number;
  consumedAt: number | null;
  decision: 'approved' | 'denied' | null;
  decidedBy: string | null;
}

export interface ExecutionJournalEntry {
  runSeq: number;
  ts: number;
  kind: string;
  nodeId: string | null;
  attemptId: string | null;
  payload: Record<string, unknown>;
}

export interface ExecutionSnapshot {
  run: ExecutionRun;
  revision: { id: string; revision: number; reason: string; createdAt: number };
  graph: { nodes: ExecutionNode[] };
  nodeStates: Record<string, string>;
  attempts: ExecutionAttempt[];
  journal: ExecutionJournalEntry[];
  evidence: ExecutionEvidence[];
  artifacts: ExecutionArtifact[];
  approvals: ExecutionApproval[];
  spans: Array<{ spanId: string; kind: string; name: string; status: string }>;
}

export interface ExecutionTimelineEntry {
  runSeq: number;
  ts: number;
  kind: string;
  nodeId: string | null;
  attemptId: string | null;
  parentRunSeq: number | null;
  payload?: Record<string, unknown>;
}

export interface ExecutionTrace {
  compatibility: {
    status: 'compatible' | 'requires_migration' | 'incompatible';
    reasons: string[];
    runtimeVersion?: string | null;
    appliedMigrations?: string[];
  };
  timeline: ExecutionTimelineEntry[];
  spans: Array<{ spanId: string; kind: string; name: string; status: string }>;
  text: string;
}

export interface ExecutionSimulation {
  runId: string;
  compatible: boolean;
  verdict: ExecutionVerdict;
  missing: string[];
  reasons: string[];
  executedToolCalls: number;
  nodes: Array<{ nodeId: string; source: string; status: string }>;
}

export interface CreateExecutionRunInput {
  request: string;
  deliverables?: Array<{ path: string; content: string; criterion?: string }>;
  approvalsRequired?: boolean;
  riskClass?: 'low' | 'moderate' | 'high' | 'critical';
  /** Opt in to model-drafted content for paths the compiler reports missing. */
  synthesize?: boolean;
}
