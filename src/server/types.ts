import type { ProviderId } from '../types/models';
import type { InferenceParameters } from '../types/parameters';
import type { MessageNode, ContentPart, ToolCall, ToolResult, WebSearchResult } from '../types/messages';
import type { TokenUsage } from '../types/adapters';
import type { SerializedGraph, TaskStatus } from '../types/swarm/task-graph';
import type { AgentStatus } from '../types/swarm/agent';
import type { AgentMessage } from '../types/swarm/messages';
import type { BlackboardEntry } from '../types/swarm/blackboard';
import type { SwarmArtifact } from '../types/swarm/artifacts';
import type { ReviewVerdict } from '../types/swarm/verification';
import type { MemoryRecord } from '../types/swarm/memory';
import type { ProcessedAttachment } from '../engine/attachment-processor';
import type { SerializedContract } from '../execution/contract';
import type { SerializedEnvelope } from '../execution/envelope';

export type RunType = 'chat' | 'agent' | 'research' | 'swarm' | 'comparison' | 'verification';

export type RunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';

export interface RunCost {
  inputCost: number;
  outputCost: number;
  thinkingCost: number;
  cachedDiscount: number;
  totalCost: number;
}

export interface DurableRun {
  id: string;
  userId: string;
  conversationId: string;
  type: RunType;
  status: RunStatus;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
  leaseExpiresAt: number | null;
  workerId: string | null;
  version: number;
  error: string | null;
  /** Stable machine code for a terminal reason (`BUDGET_EXCEEDED`, `CREDENTIALS_MISSING`). */
  errorCode?: string | null;
  cancellationRequested: boolean;
  paused: boolean;
  /** How many times a reaper has requeued this run after a lost worker lease. */
  recoveryAttempts?: number;

  // Configuration
  config: {
    modelId: string;
    providerId: ProviderId;
    /** Selected agent profile. Resolved server-side; it is not a grant. */
    profileId?: string;
    profileMode?: import('../profiles/adaptive/types').ProfileMode;
    profileSnapshot?: import('../profiles/types').AgentProfile;
    taskOverrideProfileId?: string | null;
    previousAdaptiveDecision?: import('../profiles/adaptive/types').AdaptiveDecision | null;
    /** Sparse user overrides; each executor resolves them against its model. */
    parameters: Partial<InferenceParameters>;
    sandboxEnabled?: boolean;
    agentMode?: boolean;
    webSearchEnabled?: boolean;
    /**
     * The user's durable-memory switch. Server runs default to on when the
     * client omits it, but an explicit false must stop recall, the memory
     * tools and the writes compaction makes, exactly like the browser runner.
     */
    memoryEnabled?: boolean;
    /** Versioned immutable snapshot of effective user memory preferences. */
    memoryPolicySnapshot?: import('../memory/policy').MemoryPolicySnapshot;
    /** Validated user memory preferences (auto-learn, profile injection, deep learning, Dream). */
    memoryPreferences?: Partial<import('../memory/policy').MemoryPreferences>;
    /** Character budget for the recalled memory block. */
    memoryMaxChars?: number;
    /**
     * Skill injection mode, kept in step with the browser runner: `progressive`
     * publishes a catalog plus `load_skill`, `inline` inlines selected bodies.
     */
    skillLoadingMode?: 'progressive' | 'inline';
    /** Research runs only: the engine profile this run must execute. */
    researchProfile?: import('../research/types').ResearchProfile;
    systemPrompt?: string;
    /**
     * The user's saved adaptive-intelligence switches. Browser turns already
     * honour them; a durable run needs them on the request or the Settings
     * toggles would only affect the local runner. Values are clamped by the
     * executor, never taken as-is.
     */
    intelligence?: Partial<import('../intelligence/settings').IntelligenceSettings>;
    /** Conversation-scoped project identity used to attach a run to a persistent workspace. */
    projectId?: string;
    /** Browser-owned design-system preferences, validated server-side before use. */
    design?: import('../types/design-systems').DesignSystemSettings;
    designProject?: { id: string; contentHash?: string } | null;
    /** Explicit selection for this run only. */
    designExplicitIds?: string[];
    /** Per-task exclusions; validated and clamped like every other design id. */
    designExcludeIds?: string[];
    comparisonModelIds?: string[];
    swarmConfig?: Record<string, unknown>;
    /** Explicit opt-in adaptive routing policy; without it the user's model choice is authoritative. */
    adaptiveRouting?: boolean;
    /** Per-request API key supplied by the client vault (never persisted). */
    apiKey?: string;
    /** Provider-keyed credential map supplied by the client vault. */
    credentials?: Record<string, string>;
  };

  // Root input
  input: {
    text: string;
    parentId: string | null;
    rootNodeId: string;
    attachments?: ProcessedAttachment[];
    history?: MessageNode[];
    /** Client-generated placeholder id so the server reuses the same message node. */
    placeholderMessageId?: string;
    /** Pre-queued steering items supplied at run creation. */
    steering?: Array<{ id?: string; kind: 'steer' | 'follow-up'; text: string }>;
  };


  // Aggregated results
  output: {
    text?: string;
    thinking?: string;
    finalMessageId?: string;
    /** Durable Agent Mode task record, including plan steps and verification. */
    taskState?: import('../agent/task-runtime').AgentTaskState;
    toolCalls?: ToolCall[];
    toolResults?: ToolResult[];
    citations?: WebSearchResult[];
    /** Provider-reported prompt-cache totals, when the provider cached input. */
    cache?: import('../lib/cache-metrics').CacheMetrics;
    finalAnswer?: string;
    /** Actual run-level Swarm reliability diagnostics. */
    swarmDiagnostics?: import('../types/swarm/reliability').SwarmRunDiagnostics;
    finalization?: import('../types/swarm/reliability').FinalizationSummary;
    subtaskResults?: import('../types/swarm/reliability').SubtaskResult[];
    comparisonPanes?: Record<string, {
      modelId: string;
      status: string;
      text: string;
      thinking: string;
      latency: number;
      tokenUsage?: TokenUsage;
      error?: string;
    }>;
  };

  // Resolved execution contract snapshot (immutable, secret-free) for resume.
  contractSnapshot?: SerializedContract;
  /** Alias for contractSnapshot. */
  executionContract?: SerializedContract;
  // Unified execution envelope snapshot (immutable, secret-free) for resume.
  executionEnvelopeSnapshot?: SerializedEnvelope;

  // Budget & Usage
  tokenUsage: TokenUsage;
  cost: RunCost;
}

export interface DurableTask {
  id: string;
  runId: string;
  parentTaskId: string | null;
  name: string;
  description: string;
  status: TaskStatus;
  assignedAgentId: string | null;
  assignedAgentRole?: string;
  assignedModelId?: string;
  attempt: number;
  maxAttempts: number;
  workerId: string | null;
  leaseExpiresAt: number | null;
  dependencies: string[];
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type RunEventType =
  | 'run_started'
  | 'run_status'
  | 'run_progress'
  | 'run_paused'
  | 'run_resumed'
  | 'run_cancelled'
  | 'run_completed'
  | 'run_failed'
  | 'planning_started'
  | 'message_start'
  | 'text_delta'
  | 'thinking_delta'
  | 'message_complete'
  | 'tool_call_start'
  | 'plan_updated'
  | 'tool_call_chunk'
  | 'tool_call_result'
  | 'citation'
  | 'usage'
  | 'task_created'
  | 'task_ready'
  | 'task_started'
  | 'task_retrying'
  | 'task_blocked'
  | 'task_progress'
  | 'task_completed'
  | 'task_failed'
  | 'agent_queued'
  | 'agent_spawned'
  | 'agent_status'
  | 'agent_activity'
  | 'agent_reasoning'
  | 'agent_waiting'
  | 'agent_tool_start'
  | 'agent_tool_result'
  | 'delegation_requested'
  | 'delegation_accepted'
  | 'delegation_rejected'
  | 'graph_updated'
  | 'blackboard_updated'
  | 'agent_message'
  | 'artifact_created'
  | 'artifact_validated'
  | 'result_submitted'
  | 'result_aggregated'
  | 'verification_started'
  | 'verification_completed'
  | 'replan_started'
  | 'replan_completed'
  | 'synthesis_started'
  | 'synthesis_completed'
  | 'planning_decision'
  | 'finalization_status'
  | 'subtask_result'
  | 'swarm_diagnostics'
  | 'tool_approval_required'
  | 'tool_approval_resolved'
  | 'skills_selected'
  | 'design_systems_selected'
  | 'extensions_planned'
  | 'routing_trace'
  | 'design_systems_verified'
  | 'comparison_pane_delta'
  | 'artifact'
  | 'comparison_pane_complete'
  | 'steering_status'
  /** Memory / recursive-context / improvement activity from the intelligence runtime. */
  | 'intelligence';


export interface RunEventPayloadMap {
  intelligence: { runId: string; intelligence: import('../intelligence/types').IntelligenceEvent };
  run_started: { runId: string; status: RunStatus; timestamp?: number };
  run_status: { runId: string; status: string; timestamp?: number };
  run_progress: { runId: string; progress: number; message?: string };
  run_paused: { runId: string };
  run_resumed: { runId: string };
  run_cancelled: { runId: string };
  run_completed: { runId: string; output?: unknown };
  run_failed: { runId: string; error?: string };
  planning_started: { runId: string; timestamp?: number };
  message_start: { runId: string; messageId: string; role: string; modelId: string; timestamp: number };
  // Deltas carry only the new chunk: replaying the accumulated text per chunk
  // made the event log grow quadratically.
  text_delta: { runId: string; messageId?: string; delta: string; finalAnswer?: boolean };
  thinking_delta: { runId: string; messageId?: string; delta: string };
  message_complete: { runId: string; message: unknown };
  tool_call_start: { runId: string; toolCall: unknown };
  plan_updated: { runId: string; steps: unknown };
  tool_call_chunk: { runId: string; toolCallId: string; delta: string };
  tool_call_result: { runId: string; toolCallId: string; result: unknown };
  citation: { runId: string; citation: unknown };
  usage: { runId: string; usage: unknown };
  task_created: { taskId: string; title: string };
  task_ready: { runId: string; taskId: string; timestamp?: number };
  task_started: { runId?: string; taskId: string; agentId?: string; attempt?: number; attemptIndex?: number; timestamp?: number };
  task_retrying: { runId: string; taskId: string; attemptIndex: number; error?: unknown; timestamp?: number };
  task_blocked: { runId: string; taskId: string; reason: string; timestamp?: number };
  task_progress: { runId?: string; taskId: string; progress?: number; status?: TaskStatus; result?: string; error?: unknown };
  task_completed: { taskId: string; output?: unknown };
  task_failed: { runId?: string; taskId: string; error?: unknown };
  agent_queued: { runId: string; taskId: string; title?: string; role?: string; displayName?: string; namingSource?: string; reason: string; timestamp?: number };
  agent_spawned: {
    runId: string;
    taskId: string;
    agentId: string;
    parentAgentId?: string | null;
    parentTaskId?: string | null;
    name: string;
    displayName?: string;
    namingSource?: string;
    namingOutcome?: string;
    proposedName?: string;
    fallbackReason?: string;
    identityAssignedAt?: number;
    role?: string;
    taskTitle?: string;
    taskDescription: string;
    attemptIndex: number;
    depth: number;
    timestamp?: number;
  };
  agent_status: { runId: string; agentId: string; taskId?: string; status: AgentStatus; timestamp?: number };
  agent_activity: {
    runId: string;
    taskId: string;
    agentId: string;
    activity: string;
    stepId?: string;
    status?: string;
    timestamp?: number;
  };
  agent_reasoning: { runId: string; taskId: string; agentId: string; delta: string; timestamp?: number };
  agent_waiting: { runId: string; taskId: string; agentId?: string; reason: string; detail?: string; timestamp?: number };
  agent_tool_start: {
    runId: string;
    taskId: string;
    agentId: string;
    callId: string;
    toolName: string;
    summary?: string;
    status?: string;
    timestamp?: number;
  };
  agent_tool_result: {
    runId: string;
    taskId: string;
    agentId: string;
    callId: string;
    toolName: string;
    ok: boolean;
    durationMs?: number;
    summary?: string;
    error?: string;
    resultCount?: number;
    timestamp?: number;
  };
  delegation_requested: { runId: string; parentTaskId: string; instruction?: string; timestamp?: number };
  delegation_accepted: { runId: string; parentTaskId: string; childTaskId: string; reason?: string; timestamp?: number };
  delegation_rejected: { runId: string; parentTaskId: string; reason?: string; timestamp?: number };
  graph_updated: { runId?: string; graph: unknown };
  blackboard_updated: { runId?: string; key?: string; value?: unknown; entry?: unknown };
  agent_message: { runId?: string; message: unknown };
  artifact_created: { runId?: string; artifact: unknown };
  artifact_validated: { runId: string; artifactId: string; validationState: string; timestamp?: number };
  result_submitted: { runId: string; taskId: string; agentId: string; artifactId?: string; summary?: string; timestamp?: number };
  result_aggregated: { runId: string; taskId?: string; includedCount: number; rejectedCount: number; timestamp?: number };
  verification_started: { runId: string; taskId?: string; candidateId?: string };
  verification_completed: { runId: string; taskId?: string; verdict?: unknown; result?: unknown };
  replan_started: { runId: string; reason: string };
  replan_completed: { runId: string; addedTasksCount: number };
  synthesis_started: { runId: string; timestamp?: number };
  synthesis_completed: { runId: string; timestamp?: number };
  planning_decision: { runId: string; source: string; degraded: boolean; reason: string; timestamp?: number };
  finalization_status: { runId: string; finalization: unknown; timestamp?: number };
  subtask_result: { runId: string; result: unknown; timestamp?: number };
  swarm_diagnostics: { runId: string; diagnostics: unknown; timestamp?: number };
  tool_approval_required: { runId: string; toolCallId: string; toolName: string; reason: string; expiresAt: number };
  tool_approval_resolved: {
    runId: string;
    toolCallId: string;
    approved: boolean;
    /** Why the wait ended; anything but 'approved' means the tool never ran. */
    outcome: 'approved' | 'denied' | 'timeout' | 'aborted' | 'superseded' | 'cancelled' | 'paused';
  };
  skills_selected: {
    runId: string;
    mode?: 'progressive' | 'inline';
    selected: Array<{ id: string; name: string; hash: string }>;
    rejected: Array<{ id: string; reason: string }>;
    errors: Array<{ dir: string; error: string }>;
    reasoning: string;
    composition?: {
      order: string[];
      phases: Array<{
        id: string;
        name: string;
        phase: string;
        score: number;
        confidence?: number;
        matchKind?: string;
        matchedCues?: string[];
        reasons: string[];
        explicit?: boolean;
        tokens?: number;
      }>;
      conflicts: Array<{ skillIds: [string, string]; topic: string; resolution: string; keptBoth: boolean }>;
      omitted: Array<{ id: string; name: string; reason: string; score: number }>;
      sharedResources: string[];
      tokenEstimate: number;
      tokenBudget?: number;
    } | null;
  };
  design_systems_selected: {
    runId: string;
    intent: string;
    surface?: string | null;
    secondarySurfaces?: string[];
    selected: Array<{
      id: string;
      name: string;
      hash: string;
      intent: string;
      sections: string[];
      confidence?: number;
      loadScope?: string;
      reasonCodes?: string[];
      matchedAlias?: string;
      matchedAxes?: string[];
      fuzzyMatch?: boolean;
    }>;
    excluded: Array<{ designSystemId: string; reason: string }>;
    antiTargets?: string[];
    omittedSections?: Record<string, string[]>;
    needsClarification?: boolean;
    recommendations?: Array<{ id: string; name: string; category?: string; score: number; matchedTerms: string[] }>;
    reasonCodes: string[];
    tokenEstimate: number;
    routeMs: number;
    explanation: string;
    /** Representative palette colours shown in the active design cue. */
    palette?: string[];
    /** One-line summary of the enforced constraints. */
    constraintSummary?: string;
  };
  design_systems_verified: {
    runId: string;
    verdict: 'pass' | 'needs_changes' | 'skipped';
    findings: number;
    summary: string;
  };
  comparison_pane_delta: { runId: string; modelId: string; textDelta?: string; thinkingDelta?: string };
  artifact: { runId: string; artifact: unknown };
  comparison_pane_complete: { runId: string; modelId: string; pane: unknown };
  steering_status: {
    runId: string;
    itemId: string;
    kind: 'steer' | 'follow-up' | 'aside';
    status: 'queued' | 'delivered' | 'deferred' | 'cancelled';
    text?: string;
    note?: string;
    mode?: string;
    turnIndex?: number;
  };
}

export interface RunEvent<K extends RunEventType = RunEventType> {
  schemaVersion: 1;
  id: string;
  runId: string;
  parentId?: string;
  sequence: number;
  type: K;
  payload: [RunEventType] extends [K]
    ? Record<string, unknown>
    : K extends keyof RunEventPayloadMap
      ? RunEventPayloadMap[K]
      : Record<string, unknown>;
  createdAt: number;
}


export interface DurableArtifact {
  id: string;
  runId: string;
  taskId?: string;
  conversationId?: string;
  messageNodeId?: string;
  type: string;
  title: string;
  content: string;
  language?: string;
  version: number;
  /** Sandbox-relative path, when this artifact came from a file. */
  path?: string;
  mimeType?: string;
  /** Byte size on disk. */
  size?: number;
  /** `content` is text, or base64 for a binary file. */
  encoding?: 'utf8' | 'base64';
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface CreateRunRequest {
  id?: string;
  userId?: string;
  conversationId: string;
  type: RunType;
  config: DurableRun['config'];
  input: DurableRun['input'];
  idempotencyKey?: string;
  credentials?: Record<string, string>;
}
