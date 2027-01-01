import { z } from 'zod';
import type { TokenUsage } from '../adapters';
import type { AgentId, GraphId, RunId, TaskId, Result } from './ids';
import type { SwarmError } from './errors';
import type { SwarmCapability } from './tools';
import type { ArtifactType } from './artifacts';
import type { AgentNameAssignment } from './agent-identity';

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'waiting'
  | 'retrying'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'skipped'
  | 'done'; // 'done' maintained for full backward compatibility (alias to succeeded)

export type EdgeKind = 'depends_on' | 'spawned';

export interface TaskRetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export interface TaskBudget {
  maxRetries?: number;
  maxToolCalls?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface TaskProvenance {
  createdBy: 'planner' | 'agent' | 'verifier' | 'replanner';
  reason?: string;
  depth: number;
}

export interface TaskContract {
  objective: string;
  role: string;
  inputs?: Record<string, unknown>;
  dependencyArtifactTypes?: ArtifactType[];
  capabilities?: SwarmCapability[];
  constraints?: string[];
  expectedOutputSchema?: string;
  successCriteria?: string[];
  budget?: TaskBudget;
  retryPolicy?: TaskRetryPolicy;
  parentTaskId?: TaskId | null;
  provenance?: TaskProvenance;
  fingerprint?: string;
}

export interface TaskAttempt {
  attemptIndex: number;
  agentId: AgentId;
  startedAt: number;
  finishedAt: number | null;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  output: string | null;
  artifactId?: string | null;
  error: SwarmError | null;
  tokenUsage: TokenUsage;
  toolCallsCount: number;
}

export interface TaskNode {
  readonly id: TaskId;
  readonly runId: RunId;
  title: string;
  instruction: string;
  status: TaskStatus;
  depth: number;
  dependsOn: TaskId[];
  assignedAgentId: AgentId | null;
  suggestedSkillId: string | null;
  /** Specialist role label produced by the roster planner (e.g. "Researcher"). */
  agentRole: string | null;
  /** Organizer-assigned display name and naming provenance (separate from role and title). */
  agentName?: AgentNameAssignment;
  /** Custom system prompt the orchestrator should hand to this sub-agent. */
  agentSystemPrompt: string | null;
  result: string | null;
  error: SwarmError | null;
  tokenUsage: TokenUsage | null;
  startedAt: number | null;
  finishedAt: number | null;

  /**
   * Verification outcome for this node's result, separate from execution
   * status. `done` means the worker stopped; trust comes only from here.
   */
  verificationState?: 'unverified' | 'accepted' | 'rejected' | 'provisional' | 'insufficient_evidence' | 'contradictory' | 'needs_followup' | 'needs_replan';
  verificationVerdictId?: string | null;
  /** Rich adaptive execution runtime properties */
  contract?: TaskContract;
  attempts?: TaskAttempt[];
  finalArtifactId?: string | null;
  fingerprint?: string;
  /** Scheduling priority (higher runs first); defaults to 0. */
  priority?: number;
  /** Optional rough duration hint for straggler-aware scheduling. */
  estimatedDurationMs?: number;
  /** Resource profile used for fair scheduling decisions. */
  resourceProfile?: 'cpu' | 'io' | 'llm' | 'mixed';
  /** Parent ownership link, distinct from dependsOn execution dependencies. */
  ownerParentTaskId?: TaskId | null;
}

export interface TaskEdge {
  readonly from: TaskId;
  readonly to: TaskId;
  readonly kind: EdgeKind;
}

export interface SerializedGraph {
  id: GraphId;
  runId: RunId;
  nodes: TaskNode[];
  edges: TaskEdge[];
}

export interface GraphMutation {
  type: 'add_task' | 'add_dependency' | 'retry_task' | 'cancel_task';
  node?: TaskNode;
  edge?: TaskEdge;
  taskId?: TaskId;
  /** Dependencies to attach when adding a task. */
  dependencies?: TaskId[];
  /** Human-readable rationale for the mutation (audit/trace). */
  reason?: string;
}

export interface ITaskGraph {
  readonly id: GraphId;
  readonly runId: RunId;
  addNode(node: TaskNode): Result<TaskId, SwarmError>;
  addEdge(edge: TaskEdge): Result<void, SwarmError>;
  getNode(id: TaskId): TaskNode | undefined;
  getAllNodes(): TaskNode[];
  getReadyNodes(): TaskNode[];
  getRunningNodes(): TaskNode[];
  getBlockedNodes(): TaskNode[];
  getCompletedNodes(): TaskNode[];
  topologicalOrder(): Result<TaskId[], SwarmError>;
  markStatus(id: TaskId, status: TaskStatus): void;
  updateNode(id: TaskId, patch: Partial<TaskNode>): void;
  recordAttempt(id: TaskId, attempt: TaskAttempt): void;
  attachArtifact(id: TaskId, artifactId: string): void;
  mutateGraph(mutation: GraphMutation): Result<TaskId[], SwarmError>;
  findDuplicateNode(fingerprint: string): TaskNode | undefined;
  isComplete(): boolean;
  toJSON(): SerializedGraph;
}

/**
 * Schema the decomposer LLM output is validated against.
 * Capped at 20 nodes to prevent runaway plans.
 */
export const DecomposedNodeSchema = z.object({
  tempId: z.string().min(1),
  title: z.string().min(1).max(200),
  instruction: z.string().min(1).max(4000),
  dependsOn: z.array(z.string()).default([]),
  suggestedSkillId: z.string().nullable().default(null),
  /** Specialist role label (e.g. "Researcher", "Code Critic"). */
  agentRole: z.string().min(1).max(80).nullable().default(null),
  /** Planner-proposed display name. The orchestrator validates and reserves it. */
  displayName: z.string().max(80).nullable().optional(),
  /** Custom system prompt for this specialist agent. */
  agentSystemPrompt: z.string().min(1).max(2000).nullable().default(null),
  expectedArtifactType: z.string().nullable().default(null),
  capabilities: z.array(z.string()).nullable().default(null),
});

export const DecomposedPlanSchema = z.object({
  nodes: z.array(DecomposedNodeSchema).min(1).max(20),
});

export type DecomposedPlan = z.infer<typeof DecomposedPlanSchema>;
export type DecomposedNode = z.infer<typeof DecomposedNodeSchema>;
