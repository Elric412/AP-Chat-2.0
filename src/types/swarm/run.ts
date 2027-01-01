import type { TokenCounts, CostEstimate } from '../messages';
import type { ProviderId } from '../models';
import type { GraphId, RunId, TaskId, AgentId, Result } from './ids';
import type { SwarmError } from './errors';
import type { SerializedGraph, TaskStatus } from './task-graph';
import type { AgentStatus } from './agent';
import type { AgentMessage } from './messages';
import type { BlackboardEntry } from './blackboard';
import type { SwarmArtifact } from './artifacts';
import type { OQRConfigInput, SwarmExecutionMode } from './oqr';
import type { ReviewVerdict } from './verification';
import type { AgentNamingOutcome, AgentNamingSource } from './agent-identity';
import type {
  FinalizationSummary,
  SubtaskResult,
  SwarmRunDiagnostics,
} from './reliability';

export type RunStatus =
  | 'queued' | 'planning' | 'running' | 'synthesizing'
  | 'done' | 'failed' | 'aborted';

export interface CostRollup {
  tokenCounts: TokenCounts;
  costEstimate: CostEstimate;
  perAgent: Record<string, TokenCounts>;
}

export interface SwarmRun {
  readonly id: RunId;
  readonly graphId: GraphId;
  rootTask: string;
  status: RunStatus;
  finalAnswer: string | null;
  cost: CostRollup;
  createdAt: number;
  finishedAt: number | null;
  error: SwarmError | null;
  /** Explicit finalization outcome for this run. */
  finalization?: FinalizationSummary;
  /** Structured per-subtask execution + verification contract. */
  subtaskResults?: SubtaskResult[];
  /** Populated run-level diagnostics built from actual run state. */
  diagnostics?: SwarmRunDiagnostics;
}

export type RunEvent =
  | { type: 'run_status'; status: RunStatus }
  | { type: 'run_started'; runId: RunId; task: string }
  | { type: 'routing'; strategy: 'single' | 'swarm'; reason: string }
  | { type: 'planning_started' }
  | {
      type: 'planning_progress';
      stage:
        | 'planning_started'
        | 'planning_model_call_started'
        | 'planning_model_call_completed'
        | 'graph_compiled'
        | 'graph_validated'
        | 'workers_queued'
        | 'worker_initialized'
        | 'first_worker_started'
        | 'initial_fanout_completed';
      timestamp: number;
      elapsedMs?: number;
      detail?: string;
      taskId?: TaskId;
      agentId?: AgentId;
    }
  | { type: 'graph_built'; graph: SerializedGraph }
  | { type: 'task_ready'; taskId: TaskId }
  | { type: 'agent_queued'; taskId: TaskId; title: string; role?: string; displayName?: string; namingSource?: AgentNamingSource; reason: 'resources' | 'dependency'; timestamp?: number }
  | {
      type: 'agent_spawned';
      taskId: TaskId;
      agentId: AgentId;
      parentAgentId?: AgentId | null;
      parentTaskId?: TaskId | null;
      name: string;
      displayName?: string;
      namingSource?: AgentNamingSource;
      namingOutcome?: AgentNamingOutcome;
      proposedName?: string;
      fallbackReason?: string;
      identityAssignedAt?: number;
      role?: string;
      taskTitle?: string;
      taskDescription: string;
      attemptIndex: number;
      depth: number;
      timestamp?: number;
    }
  | { type: 'task_started'; taskId: TaskId; agentId: AgentId; attemptIndex: number }
  | { type: 'task_retrying'; taskId: TaskId; attemptIndex: number; error: SwarmError }
  | { type: 'task_failed'; taskId: TaskId; error: SwarmError }
  | { type: 'task_blocked'; taskId: TaskId; reason: string }
  | { type: 'node_status'; taskId: TaskId; status: TaskStatus; result?: string; error?: SwarmError }
  | { type: 'agent_status'; agentId: AgentId; taskId?: TaskId; status: AgentStatus; timestamp?: number }
  | {
      type: 'agent_activity';
      taskId: TaskId;
      agentId: AgentId;
      activity: string;
      stepId?: string;
      status?: 'running' | 'waiting' | 'completed' | 'failed';
      timestamp?: number;
    }
  | {
      type: 'agent_reasoning';
      taskId: TaskId;
      agentId: AgentId;
      delta: string;
      timestamp?: number;
    }
  | {
      type: 'agent_waiting';
      taskId: TaskId;
      agentId?: AgentId;
      reason: 'dependency' | 'tool' | 'approval' | 'input' | 'resources' | 'child';
      detail?: string;
      timestamp?: number;
    }
  | {
      type: 'agent_tool_start';
      taskId: TaskId;
      agentId: AgentId;
      callId: string;
      toolName: string;
      summary?: string;
      status?: 'assembling' | 'running' | 'waiting_approval';
      timestamp?: number;
    }
  | {
      type: 'agent_tool_result';
      taskId: TaskId;
      agentId: AgentId;
      callId: string;
      toolName: string;
      ok: boolean;
      durationMs?: number;
      summary?: string;
      error?: string;
      resultCount?: number;
      timestamp?: number;
    }
  | { type: 'delegation_requested'; parentTaskId: TaskId; instruction: string }
  | { type: 'delegation_accepted'; parentTaskId: TaskId; childTaskId: TaskId; reason: string }
  | { type: 'delegation_rejected'; parentTaskId: TaskId; reason: string }
  | { type: 'child_registered'; parentTaskId: TaskId; parentAgentId: AgentId; childTaskId: TaskId; childExecutionId: string; role: string; deduped: boolean; timestamp?: number }
  | { type: 'child_initialized'; taskId: TaskId; agentId: AgentId; initLatencyMs: number; timestamp?: number }
  | { type: 'dependency_satisfied'; taskId: TaskId; dependencyId: TaskId; timestamp?: number }
  | { type: 'join_completed'; parentTaskId: TaskId; childTaskId: TaskId; waitMs: number; ok: boolean; timestamp?: number }
  | { type: 'artifact_created'; artifact: SwarmArtifact }
  | { type: 'artifact_validated'; artifactId: string; validationState: string }
  | { type: 'result_submitted'; taskId: TaskId; agentId: AgentId; artifactId?: string; summary?: string; timestamp?: number }
  | { type: 'result_aggregated'; taskId?: TaskId; includedCount: number; rejectedCount: number; timestamp?: number }
  | { type: 'verification_started'; taskId: TaskId; candidateId?: string }
  | { type: 'verification_progress'; taskId?: TaskId; stage: string; info?: string }
  | { type: 'verification_completed'; taskId: TaskId; verdict: ReviewVerdict }
  | { type: 'verification_decision'; taskId?: TaskId; decision: 'accept' | 'reject' | 'needs_followup' | 'needs_replan'; verdict: ReviewVerdict }
  | { type: 'verification_failed'; taskId?: TaskId; error: string; fallbackAction: string }
  | { type: 'replan_started'; reason: string }
  | { type: 'replan_completed'; addedTasksCount: number }
  | { type: 'synthesis_started' }
  | { type: 'synthesis_completed' }
  | {
      type: 'planning_decision';
      source: 'oqr' | 'oqr_deterministic' | 'planner' | 'deterministic_fallback';
      degraded: boolean;
      reason: string;
    }
  | { type: 'finalization_status'; finalization: FinalizationSummary }
  | { type: 'subtask_result'; result: SubtaskResult }
  | { type: 'swarm_diagnostics'; diagnostics: SwarmRunDiagnostics }
  | { type: 'oqr_oracles_compiled'; oracleCount: number }
  | { type: 'oqr_oracle_result'; oracleId: string; status: string }
  | { type: 'oqr_exploration_started' }
  | { type: 'oqr_exploration_completed'; regions: number }
  | { type: 'oqr_partition_decision'; decision: 'single' | 'fork'; branches: number; reason: string }
  | { type: 'oqr_query'; kind: string; cacheHit: boolean }
  | { type: 'oqr_contract_created'; contractId: string }
  | { type: 'oqr_belief_updated'; residualRisk: number }
  | { type: 'oqr_action_chosen'; action: string; voiScore: number }
  | { type: 'oqr_conflict'; resource: string; branches: string[]; leaseHolder: string }
  | { type: 'oqr_stop_decision'; residualRisk: number; reason: string }
  | { type: 'message'; message: AgentMessage }
  | { type: 'blackboard'; entry: BlackboardEntry }
  | { type: 'usage'; cost: CostRollup; agentId?: AgentId; taskId?: TaskId }
  | { type: 'final'; answer: string; cost: CostRollup }
  | { type: 'error'; error: SwarmError };

export interface ConcurrencyTelemetry {
  plannedTasks: number;
  registeredTasks: number;
  activeWorkers: number;
  waitingWorkers: number;
  peakActiveWorkers: number;
  poolSize: number;
  queueDepth: number;
  totalPoolWaitMs: number;
  maxPoolWaitMs: number;
  spawnedChildren: number;
  dedupedSpawns: number;
  asyncJoins: number;
  stragglerRatio: number | null;
}

export interface OrchestratorConfig {
  maxConcurrency: number;
  maxDepth: 3;
  decomposeModel: { provider: ProviderId; model: string };
  synthesizeModel: { provider: ProviderId; model: string };
  routingStrategy: 'heuristic' | 'llm' | 'hybrid';
  forceSwarm?: boolean;
  executionMode?: SwarmExecutionMode;
  oqr?: OQRConfigInput;
  nodeBudget?: number; // soft cap on total nodes (incl. spawned)
  /** Hard cap on total run wall-clock time in ms. Default 5 min. */
  runTimeoutMs?: number;
  /** Max retries per task before failing. Default 2. */
  maxRetriesPerTask?: number;
  /** Max adaptive replan passes. Default 2. */
  maxReplanCount?: number;
  /** Enable adaptive replanning when verification rejects a task. Default false. */
  enableAdaptiveReplanning?: boolean;
  /** Enable task verification. Default true. */
  enableVerification?: boolean;
  /** Detailed run-level verification policy. */
  verification?: import('./verification').VerificationConfig;
  /** Max token budget across entire swarm run. */
  maxTotalTokens?: number;
  /**
   * Capabilities (tools) granted to sub-agents for this run. Conservative by
   * default: empty → pure-reasoning swarm with no tool access.
   */
  capabilities?: ReadonlyArray<import('./tools').SwarmCapability>;
  /**
   * Sandbox conversation id. Required for code/files tools (each conversation
   * maps 1:1 to a sandbox session). Null → those tools are unavailable.
   */
  conversationId?: string | null;
  /** Max tool+spawn turns per sub-agent before it must answer. Default 6. */
  maxToolCallsPerAgent?: number;
  /** Optional target specialist count requested by user preferences (2..8). */
  targetAgentCount?: number;
  /** Optional per-provider API keys for multi-provider planner/worker assignments. */
  providerKeys?: Partial<Record<ProviderId, string>>;
  /**
   * Provider API key for every LLM call this run makes (planner, sub-agents,
   * verifier, synthesizer). Required on the server, where there is no vault.
   */
  apiKey?: string;
  /**
   * The parent run's explicit inference overrides. Sub-agents inherit only the
   * reasoning fields (`thinkingEnabled`, `thinkingLevel`) from this set, so the
   * user's selected effort follows the swarm while every role-specific default
   * stays intact.
   */
  parameters?: Partial<import('../parameters').InferenceParameters>;
  /**
   * The user's compiled personality and instructions. Every sub-agent prompt
   * carries it, so a swarm answer follows the same traits as a chat answer.
   * It is guidance, never a grant: capabilities stay in `capabilities`.
   */
  personalization?: string | null;
  /**
   * Resolved design-system constraints for this run. Selected once by the
   * parent and shared by every sub-agent; a sub-agent never picks a competing
   * brand on its own.
   */
  designContext?: string | null;
  /** Typed design constraints passed to every UI-producing sub-agent. */
  design?: { constraints: import('../design-systems').DesignConstraintSet } | null;
  /** Bounded projection of the parent Working Set, shared by every sub-agent. */
  sharedContext?: string | null;
  /** Explicit user-configured fallback models (optional). Never hardcoded. */
  fallbackModels?: Array<{ provider: ProviderId; model: string }>;
}

export interface IOrchestrator {
  run(task: string, signal: AbortSignal): AsyncGenerator<RunEvent, Result<SwarmRun, SwarmError>>;
  abort(): void;
  getRun(): SwarmRun;
}

export interface IAgentPool {
  readonly size: number;
  readonly inFlight: number;
  submit<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
  drain(): Promise<void>;
  abortAll(): void;
}

export const EMPTY_COST: CostRollup = {
  tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
  costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
  perAgent: {},
};

export function emptyCostRollup(): CostRollup {
  return {
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 },
    costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    perAgent: {},
  };
}

export function cloneCostRollup(cost: CostRollup): CostRollup {
  const perAgent: CostRollup['perAgent'] = {};
  for (const [agentId, counts] of Object.entries(cost.perAgent ?? {})) {
    perAgent[agentId as AgentId] = {
      input: counts?.input ?? 0,
      output: counts?.output ?? 0,
      thinking: counts?.thinking ?? 0,
      cached: counts?.cached ?? 0,
    };
  }
  return {
    tokenCounts: {
      input: cost.tokenCounts?.input ?? 0,
      output: cost.tokenCounts?.output ?? 0,
      thinking: cost.tokenCounts?.thinking ?? 0,
      cached: cost.tokenCounts?.cached ?? 0,
    },
    costEstimate: {
      inputCost: cost.costEstimate?.inputCost ?? 0,
      outputCost: cost.costEstimate?.outputCost ?? 0,
      thinkingCost: cost.costEstimate?.thinkingCost ?? 0,
      cachedDiscount: cost.costEstimate?.cachedDiscount ?? 0,
      totalCost: cost.costEstimate?.totalCost ?? 0,
    },
    perAgent,
  };
}
