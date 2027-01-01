import type { SwarmError } from './errors';
import type { AgentId, RunId, TaskId } from './ids';
import type { AgentStatus } from './agent';
import type { ReviewVerdict } from './verification';

export type AgentRunStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type WaitingReason =
  | 'dependency'
  | 'tool'
  | 'approval'
  | 'input'
  | 'resources'
  | 'child';

export type SwarmStage =
  | 'queued'
  | 'planning'
  | 'running'
  | 'validating'
  | 'aggregating'
  | 'synthesizing'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'aborted';

export interface AgentToolActivity {
  callId: string;
  toolName: string;
  summary?: string;
  status: 'assembling' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'denied';
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  resultCount?: number;
}

export interface AgentRunStep {
  id: string;
  kind: 'lifecycle' | 'activity' | 'tool' | 'delegation' | 'verification';
  label: string;
  detail?: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  toolName?: string;
}

export interface AgentVerificationSummary {
  status:
    | 'unverified'
    | 'pending'
    | 'accepted'
    | 'rejected'
    | 'needs_followup'
    | 'needs_replan'
    | 'insufficient_evidence';
  score?: number;
  feedback?: string;
  gaps?: string[];
  artifactId?: string;
  validationState?: string;
  updatedAt?: number;
}

export interface AgentResultSummary {
  summary: string;
  outputPreview?: string;
  artifactId?: string;
  artifactType?: string;
  citationCount?: number;
}

export interface AgentFailureSummary {
  message: string;
  kind?: string;
  retryable?: boolean;
  /** Structured forensic envelope when the original error survived propagation. */
  normalized?: import('../../diagnostics/types').NormalizedError;
}

export interface AgentRunView {
  agentId: string;
  runId: string;
  taskId: string;
  parentAgentId?: string;
  parentTaskId?: string;
  depth: number;
  /** Backward-compatible label; matches displayName for named agents. */
  name: string;
  /** Organizer-assigned display name (primary UI identity). */
  displayName?: string;
  role?: string;
  taskTitle?: string;
  namingSource?: import('./agent-identity').AgentNamingSource;
  namingOutcome?: import('./agent-identity').AgentNamingOutcome;
  identityAssignedAt?: number;
  taskDescription: string;
  /** True only once an actual SubAgent instance was created for this task. */
  spawned: boolean;
  resumedFromCheckpoint?: boolean;
  status: AgentRunStatus;
  rawAgentStatus?: AgentStatus;
  waitingReason?: WaitingReason;
  waitingDetail?: string;
  currentActivity?: string;
  startedAt?: number;
  updatedAt?: number;
  completedAt?: number;
  completedSteps: number;
  totalSteps?: number;
  attempts: number;
  previousAgentIds: string[];
  steps: AgentRunStep[];
  toolCalls: AgentToolActivity[];
  verification?: AgentVerificationSummary;
  resultSubmitted?: boolean;
  result?: AgentResultSummary;
  error?: AgentFailureSummary;
  reasoning?: string;
  tokensUsed?: number;
}

export interface SwarmArtifactRef {
  id: string;
  taskId: string;
  agentId: string;
  type: string;
  validationState: string;
  citationCount: number;
  timestamp: number;
}

export interface SwarmSynthesisState {
  status: 'idle' | 'aggregating' | 'synthesizing' | 'completed' | 'failed';
  startedAt?: number;
  completedAt?: number;
  includedCount: number;
  rejectedCount: number;
  finalAnswer?: string;
  caveats: string[];
  contributedAgentIds: string[];
  failedTaskTitles: string[];
}

export interface SwarmRunsState {
  schemaVersion: 1;
  runId: string;
  rootTask: string;
  stage: SwarmStage;
  planningStatus?: string;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
  lastSequence: number;
  /** Bounded set of processed event ids for idempotent merge. */
  seenEventIds: string[];
  /** Number of tasks planned in the current graph (includes unspawned pending tasks). */
  plannedTaskCount: number;
  /** Number of tasks completed (or terminal-done) in the graph. */
  tasksCompletedCount: number;
  /** Total tasks in the graph (for authoritative task completion progress). */
  tasksTotalCount: number;
  /** Spawned agents only (never planned-only tasks, never duplicate retry attempts). */
  spawnedAgentCount: number;
  queuedCount: number;
  startingCount: number;
  runningCount: number;
  waitingCount: number;
  completedCount: number;
  failedCount: number;
  cancelledCount: number;
  /** Authoritative status map for all tasks in the current graph. */
  taskStatuses: Record<string, import('./task-graph').TaskStatus>;
  /** Agents indexed by logical taskId (so retries update the task's agent run). */
  agentsByTaskId: Record<string, AgentRunView>;
  /** Deterministic order of taskIds to render. */
  agentOrder: string[];
  /** Lookup from any active or historical agentId to its taskId. */
  taskIdByAgentId: Record<string, string>;
  artifacts: SwarmArtifactRef[];
  synthesis: SwarmSynthesisState;
  error?: string;
  cost?: {
    inputTokens: number;
    outputTokens: number;
    totalCost: number;
  };
}

export interface SubAgentRuntimeEvent {
  type:
    | 'agent_status'
    | 'agent_activity'
    | 'agent_reasoning'
    | 'agent_waiting'
    | 'agent_tool_start'
    | 'agent_tool_result'
    | 'agent_usage';
  agentId: AgentId;
  taskId: TaskId;
  status?: AgentStatus;
  toolStatus?: 'assembling' | 'running' | 'waiting_approval';
  activity?: string;
  reasoningDelta?: string;
  tokenUsage?: import('../adapters').TokenUsage;
  stepId?: string;
  waitingReason?: WaitingReason;
  waitingDetail?: string;
  callId?: string;
  toolName?: string;
  summary?: string;
  ok?: boolean;
  durationMs?: number;
  error?: string;
  resultCount?: number;
  timestamp: number;
}

export type AgentRunsNormalizedEvent =
  | { type: 'run_started'; runId?: string; task?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'run_status'; runId?: string; status: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'planning_started'; runId?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'planning_progress'; runId?: string; message: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'graph_updated'; runId?: string; graph: import('./task-graph').SerializedGraph; timestamp?: number; id?: string; sequence?: number }
  | { type: 'task_ready'; runId?: string; taskId: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_queued'; runId?: string; taskId: string; title?: string; role?: string; displayName?: string; namingSource?: import('./agent-identity').AgentNamingSource; reason: WaitingReason; timestamp?: number; id?: string; sequence?: number }
  | {
      type: 'agent_spawned';
      runId?: string;
      taskId: string;
      agentId: string;
      parentAgentId?: string | null;
      parentTaskId?: string | null;
      name: string;
      displayName?: string;
      namingSource?: import('./agent-identity').AgentNamingSource;
      namingOutcome?: import('./agent-identity').AgentNamingOutcome;
      proposedName?: string;
      fallbackReason?: string;
      identityAssignedAt?: number;
      role?: string;
      taskTitle?: string;
      taskDescription: string;
      attemptIndex: number;
      depth: number;
      timestamp?: number;
      id?: string;
      sequence?: number;
    }
  | { type: 'task_started'; runId?: string; taskId: string; agentId?: string; attemptIndex?: number; attempt?: number; timestamp?: number; id?: string; sequence?: number }
  | { type: 'task_retrying'; runId?: string; taskId: string; attemptIndex?: number; error?: SwarmError | string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'task_failed'; runId?: string; taskId: string; error?: SwarmError | string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'task_blocked'; runId?: string; taskId: string; reason?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'task_progress'; runId?: string; taskId: string; status: import('./task-graph').TaskStatus; result?: string; error?: SwarmError | string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_status'; runId?: string; taskId?: string; agentId: string; status: AgentStatus; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_activity'; runId?: string; taskId?: string; agentId: string; activity: string; stepId?: string; status?: 'running' | 'waiting' | 'completed' | 'failed'; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_reasoning'; runId?: string; taskId?: string; agentId: string; delta: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_waiting'; runId?: string; taskId?: string; agentId?: string; reason: WaitingReason; detail?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_tool_start'; runId?: string; taskId?: string; agentId: string; callId: string; toolName: string; summary?: string; status?: 'assembling' | 'running' | 'waiting_approval'; timestamp?: number; id?: string; sequence?: number }
  | { type: 'agent_tool_result'; runId?: string; taskId?: string; agentId: string; callId: string; toolName: string; ok: boolean; durationMs?: number; summary?: string; error?: string; resultCount?: number; timestamp?: number; id?: string; sequence?: number }
  | { type: 'delegation_requested'; runId?: string; parentTaskId: string; instruction?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'delegation_accepted'; runId?: string; parentTaskId: string; childTaskId: string; reason?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'delegation_rejected'; runId?: string; parentTaskId: string; reason?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'artifact_created'; runId?: string; artifact: import('./artifacts').SwarmArtifact; timestamp?: number; id?: string; sequence?: number }
  | { type: 'artifact_validated'; runId?: string; artifactId: string; validationState: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'verification_started'; runId?: string; taskId?: string; candidateId?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'verification_completed'; runId?: string; taskId: string; verdict: ReviewVerdict; timestamp?: number; id?: string; sequence?: number }
  | { type: 'result_submitted'; runId?: string; taskId: string; agentId: string; artifactId?: string; summary?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'result_aggregated'; runId?: string; taskId?: string; includedCount: number; rejectedCount: number; timestamp?: number; id?: string; sequence?: number }
  | { type: 'synthesis_started'; runId?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'synthesis_completed'; runId?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'planning_decision'; runId?: string; source?: string; degraded?: boolean; reason?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'finalization_status'; runId?: string; finalization?: import('./reliability').FinalizationSummary; timestamp?: number; id?: string; sequence?: number }
  | { type: 'subtask_result'; runId?: string; result?: import('./reliability').SubtaskResult; timestamp?: number; id?: string; sequence?: number }
  | { type: 'swarm_diagnostics'; runId?: string; diagnostics?: import('./reliability').SwarmRunDiagnostics; timestamp?: number; id?: string; sequence?: number }
  | { type: 'text_delta'; runId?: string; delta?: string; finalAnswer?: boolean; timestamp?: number; id?: string; sequence?: number }
  | { type: 'run_completed'; runId?: string; output?: { finalAnswer?: string; text?: string }; timestamp?: number; id?: string; sequence?: number }
  | { type: 'run_failed'; runId?: string; error?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'run_cancelled'; runId?: string; timestamp?: number; id?: string; sequence?: number }
  | { type: 'usage'; runId?: string; agentId?: string; inputTokens?: number; outputTokens?: number; totalCost?: number; cost?: import('./run').CostRollup; timestamp?: number; id?: string; sequence?: number };

export function isTerminalAgentRunStatus(status: AgentRunStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

export function isActiveAgentRunStatus(status: AgentRunStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting' || status === 'queued';
}

export type { RunId, TaskId, AgentId };
