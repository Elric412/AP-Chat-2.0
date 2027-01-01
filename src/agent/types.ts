/**
 * Agent Framework — shared types.
 *
 * A single, provider-agnostic agent loop used by BOTH normal chat and the
 * swarm. It talks to models through the existing ProviderAdapter interface
 * and, crucially, sends REAL tool schemas to providers that support native
 * function calling — so the model can never hallucinate a `<tool_call>`
 * protocol. When a provider has no native tools, a strict tagged-text
 * fallback is used instead and parsed out of the output.
 */

import type { ContentPart, ToolCall, ToolResult, WebSearchResult } from '../types/messages';
import type { TokenUsage } from '../types/adapters';
import type { ToolDefinition } from '../types/tools';
import type { GymRunConfig, Trajectory, VerificationResult, TrajectoryNode } from './gym/types';
import type { WatchdogConfig, WatchdogHandoff } from './topology/types';
import type { LearningAdvice, LearningRunConfig } from './learning/types';
import type { PlanStep } from '../types/plan';
import type { EffectiveProfile } from '../profiles/types';
import type { DesignConstraintSet, DesignVerificationReport } from '../types/design-systems';

/** A function tool the agent may call, with its executor. */
export interface AgentTool {
  definition: ToolDefinition;
  /** Execute the call. Must never throw — return a ToolResult with isError. */
  execute: (call: ToolCall, ctx: AgentContext) => Promise<ToolResult>;
}

/** One conversational turn: the assistant text + any tool calls it made. */
export interface AgentTurn {
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  usage: TokenUsage | null;
}

/** Events the loop emits so callers can mirror progress into the UI. */
export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  /** A native tool call is being assembled from streamed argument fragments. */
  | { type: 'tool_call_assembling'; callId: string; toolName: string; argumentsChars: number; index?: number }
  | { type: 'tool_result'; callId: string; result: ToolResult }
  | { type: 'tool_approval_required'; call: ToolCall; reason: string }
  | { type: 'citation'; citation: WebSearchResult }
  /** Real web-search/source lifecycle event, forwarded for the activity UI. */
  | { type: 'web_event'; event: import('../web/types').WebEvent }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'turn_end'; turnIndex: number }
  /** A provider request is starting: the observable half of an LLM call. */
  | { type: 'turn_started'; turnIndex: number; provider: string; model: string; toolCount: number }
  /** The provider accepted the request and then went silent. */
  | { type: 'turn_stalled'; attempt: number; stallMs: number; partial: boolean }
  | { type: 'task_progress'; stepId: string; status: string; title: string }
  /** A validated plan was accepted by the executor and is now authoritative. */
  | { type: 'plan_updated'; steps: PlanStep[]; planId?: string; revision?: number }
  | { type: 'trajectory_step'; node: TrajectoryNode }
  | { type: 'watchdog_handoff'; handoff: WatchdogHandoff }
  /** A retryable provider fault; the run is waiting, not failing. */
  | { type: 'provider_retry'; attempt: number; waitMs: number; kind: string }
  | {
      type: 'context_compacted';
      tier: 1 | 2;
      savedTokens: number;
      report?: import('../context/policy').CompactionReport;
      archiveEntryIds?: readonly string[];
    }
  /**
   * Memory, recursive-context and improvement activity. One variant keeps the
   * event stream stable as the intelligence architecture grows, while every
   * consumer can render real activity instead of inventing progress.
   */
  | { type: 'intelligence'; event: import('../intelligence/types').IntelligenceEvent }
  | {
      type: 'model_stage';
      stage: 'request_start' | 'stream_start' | 'first_token' | 'stream_end' | 'request_failed' | 'retry_scheduled' | 'failover';
      turnIndex: number;
      provider: string;
      model: string;
      durationMs?: number;
      attempt?: number;
      finishReason?: string | null;
      httpStatus?: number;
      error?: string;
      usage?: TokenUsage | null;
      executionRoute?: string;
      messageCount?: number;
      toolCount?: number;
    }
  | {
      type: 'tool_stage';
      stage: import('../diagnostics/types').ToolStage;
      turnIndex: number;
      callId: string;
      toolName: string;
      rawToolName?: string;
      argsSummary?: import('../diagnostics/types').PayloadSummary;
      durationMs?: number;
      isError?: boolean;
      error?: string;
      errorDetails?: import('../diagnostics/types').NormalizedError;
      validationStatus?: string;
      failureClass?: import('./recovery').FailureClass;
      protocol?: 'native' | 'text';
      executionRoute?: string;
      attempts?: number;
      reason?: string;
    }
  | {
      type: 'plan_stage';
      stage:
        | 'plan_created'
        | 'plan_adopted'
        | 'step_started'
        | 'step_completed'
        | 'step_failed'
        | 'step_skipped'
        | 'plan_update_failed'
        | 'verification_started'
        | 'verification_passed'
        | 'verification_failed';
      taskId?: string;
      stepId?: string;
      stepTitle?: string;
      revision?: number;
      error?: string;
      issues?: string[];
      stopReason?: string;
    }
  | {
      type: 'context_stage';
      stage: 'assembled' | 'compacted' | 'spill_written' | 'memory_recalled' | 'skill_injected' | 'budget_warning' | 'budget_expanded';
      /** Core prompt identity delivered with the assembled request, e.g. ap-chat-core@1.0.0. */
      promptVersion?: string;
      tokensBefore?: number;
      tokensAfter?: number;
      savedTokens?: number;
      tier?: 1 | 2;
      detail?: string;
      durationMs?: number;
    }
  | {
      type: 'run_stalled';
      classification: import('../diagnostics/types').ProgressClassification;
      stage: string | null;
      stalledMs: number;
      evidence: string[];
      action?: string;
    }
  /**
   * A run that ends without a result object (Stop, or an unrecoverable
   * failure) still reports what it spent and detected, so a cancelled run is
   * not a blind spot in observability.
   */
  | {
      type: 'run_telemetry';
      status: 'cancelled' | 'failed';
      telemetry: import('./execution-budget').ExecutionTelemetry;
    }
  | {
      type: 'recovery_attempt';
      failureClass: import('./recovery').FailureClass;
      strategy: string;
      fingerprint: string;
      outcome: 'selected' | 'recovered' | 'failed' | 'suspended' | 'stopped' | 'skipped';
      reason: string;
      toolName?: string;
      nonIdempotentBlocked?: boolean;
    }
  | {
      type: 'steering_applied';
      deliveries: Array<{ id: string; kind: 'steer' | 'follow-up'; text: string; mode: string }>;
      turnIndex: number;
    };

/**
 * A side-effect-free, inspectable record of one tool dispatch. Deliberately
 * excludes raw arguments so credentials or sensitive payloads never reach a
 * log sink; consumers can attach their own redacted summary.
 */
export interface ToolInvocationRecord {
  invocationId: string;
  toolName: string;
  taskId: string | null;
  agentId: string | null;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  status: 'success' | 'reused' | 'error' | 'denied' | 'timeout' | 'cancelled';
  errorCategory?: 'validation' | 'approval' | 'policy' | 'execution' | 'timeout' | 'cancelled' | 'unknown_tool' | 'budget';
  attempts: number;
  outputSummary: string;
}

/**
 * A call that completed before a run was interrupted, identified by its
 * canonical call signature. A resumed run can reuse such an observation
 * instead of repeating a non-idempotent effect that already happened.
 */
export interface PriorToolInvocation {
  signature: string;
  toolName: string;
  output: string;
  isError: boolean;
}

/** Ask a trusted host to approve one consequential tool call. */
export type ToolApprovalRequest = {
  call: ToolCall;
  reason: string;
  timeoutMs: number;
};
export type ToolApprovalHook = (request: ToolApprovalRequest) => Promise<boolean>;

/** Shared context handed to every tool executor. */
export interface AgentContext {
  conversationId: string | null;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
  traceId?: string;
  parentTraceId?: string | null;
  runId?: string | null;
  kernelRunId?: string | null;
  tenantId?: string | null;
  workspaceId?: string | null;
  /** Context Observatory input: links each provider request to its compiled snapshot. */
  observation?: import('./model-observation').RequestObservationContext;
}

/**
 * Progressive tool disclosure for one run.
 *
 * `withholds` names tools that stay authorized and executable but whose schema
 * is not sent until the model discovers them. The runner owns enforcement; an
 * executor only decides which definitions to withhold.
 */
export interface ToolDisclosure {
  withholds: readonly string[];
  /** Reveal matching tools: card text for the model plus the names to expose. */
  discover: (query: string, limit: number) => { text: string; names: string[] };
}

export interface AgentRunRequest {
  provider: import('../types/models').ProviderId;
  model: string;
  parameters: import('../types/parameters').InferenceParameters;
  messages: import('../adapters/types').StreamMessage[];
  tools: AgentTool[];
  context: AgentContext;
  /** Hard cap on tool iterations before the model must answer. */
  maxIterations: number;
  /** Whether the provider supports native function calling. */
  nativeTools: boolean;
  /** Multimodal attachments for the initial user message (first turn only). */
  attachments?: import('../engine/attachment-processor').ProcessedAttachment[];
  /** Provider-side web search / grounding for this run. Off unless asked for. */
  webSearchEnabled?: boolean;
  /**
   * Trusted host approval boundary for tools whose definition sets
   * requiresApproval. When absent, such a tool is refused (never executed)
   * rather than silently allowed.
   */
  requestApproval?: ToolApprovalHook;
  /**
   * Resolve the provider key for this run. The server has no browser vault, so
   * it injects its own credential resolution here.
   */
  resolveApiKey?: () => Promise<string | null>;
  /** Hard cap on dispatched tool calls across the whole run. */
  maxToolCalls?: number;
  /** Progressive disclosure for this run; see src/tools/disclosure.ts. */
  disclosure?: ToolDisclosure;
  /**
   * Input + output token ceiling for the run. The run stops after the call that
   * crosses it and says so, instead of continuing silently.
   */
  maxTotalTokens?: number;
  maxWallMs?: number;
  maxCostUsd?: number;
  effectiveProfile?: EffectiveProfile;
  /** Recorded results from before an interruption, reused per resume policy. */
  priorInvocations?: PriorToolInvocation[];
  /**
   * Provider edge override. Used to record or replay provider transcripts and
   * to script a provider in tests; defaults to the registered adapter.
   */
  adapter?: import('../adapters/types').ProviderAdapter;
  /** Task/agent identifiers attached to tool invocation records. */
  taskId?: string | null;
  agentId?: string | null;
  /**
   * Resolved execution contract for this run (Phase 2). When present, the
   * runner enforces its capabilities, budgets and memory/learning policy.
   */
  executionContract?: import('../execution/contract').ResolvedExecutionContract;
  /** Unified execution envelope composing the contract with context/evidence. */
  executionEnvelope?: import('../execution/envelope').ExecutionEnvelope;
  /** Alias for executionContract. */
  contract?: import('../execution/contract').ResolvedExecutionContract;
  /**
   * Opt into formal rollout tracking. When present, every dispatched tool call
   * becomes a trajectory node and completion is gated on a passing
   * verification that ran after the last mutation.
   */
  gym?: GymRunConfig;
  /**
   * Provider/model failover ring. A transient stall or rate limit hands the
   * next turn to an alternate without discarding completed tool calls.
   */
  watchdog?: WatchdogConfig;
  /** Durable task plan rendered into the model's context, when one exists. */
  taskPlan?: string;
  /** Explicit execution mode, independent of learning consent. */
  executionMode?: 'chat' | 'agent' | 'research' | 'swarm';
  /** Enable experience retrieval and outcome recording for this run. */
  learning?: LearningRunConfig;
  /** Active design constraints; written UI files are verified against them before finish. */
  design?: {
    constraints: DesignConstraintSet;
    /** Optional renderer override for HTML visual checks (tests or a headless host). */
    render?: import('../design-systems/render').DesignHtmlRenderer | null;
  };
  /**
   * Recursive context exploration, multi-layer memory and self-improvement.
   * One runtime serves both execution surfaces; the loop only exposes its
   * tools, appends its prompt block and reports the run back to it.
   */
  intelligence?: AgentIntelligenceConfig;
  /** Upper bound for independently parallel-safe tool calls in one turn. */
  maxParallelToolCalls?: number;
  /**
   * Soft-deadline signal from the run lifecycle. When it aborts, stop
   * exploring and answer from what has already been observed.
   */
  wrapUp?: AbortSignal;
  /** The model's context window; when set, the transcript is compacted in-loop. */
  contextWindow?: number;
  /** Branch and durable bindings for in-loop compaction and archive retrieval. */
  branchId?: string;
  workspaceRevision?: string;
  pluginGeneration?: string;
  compactionFocusInstructions?: readonly string[];
  /** Archive store; defaults to the active context archive (memory or host-provided). */
  archiveStore?: import('../context/archive').ContextArchiveStore;
  /**
   * Inactivity ceiling for one provider attempt, in milliseconds. A stalled
   * request is retried when it produced nothing and closed when it produced a
   * partial answer, so one silent connection cannot fail the run.
   */
  turnStallMs?: number;
  /** Called after each completed turn so a resumed run can reuse observations. */
  onCheckpoint?: (checkpoint: { turn: number; invocations: PriorToolInvocation[] }) => void;
  /**
   * Turns already spent before this loop started, from a persisted checkpoint.
   * Used only for progress reporting, so a resumed run does not tell the model
   * it has a fresh budget when most of it is gone. The loop still starts at 0.
   */
  initialTurn?: number;
  /** Drain mid-run user steering at safe turn boundaries or defer during side effects. */
  drainSteering?: (
    boundary: import('../session/steering').TurnBoundary,
  ) => Promise<import('../session/steering').Delivery[]> | import('../session/steering').Delivery[];
  signal: AbortSignal;
}

export interface AgentIntelligenceConfig {
  runtime: import('../intelligence/runtime').IntelligenceRuntime;
  /** Full transcript, externalized for recursive inspection (never auto-injected in full). */
  historyText?: string;
  /** Documents, files or research material the host wants inspectable. */
  documents?: import('../intelligence/types').ContextSource[];
  taskPlan?: string | null;
  appliedArtifacts?: import('../intelligence/types').AppliedArtifactRef[];
}

export interface AgentRunResult {
  text: string;
  /**
   * Why the loop stopped. Anything but `done` means the answer is the best
   * available, not a complete result, and the run carries a handoff.
   */
  /** `stuck` means the watchdog stopped a run that was failing every turn. */
  stopReason?: 'done' | 'iterations' | 'tool_calls' | 'wrap_up' | 'budget' | 'stuck';
  /** Set when the token ceiling stopped the run; the text names it. */
  budgetStop?: { spent: number; ceiling: number };
  /** Claims still unconfirmed by a tool result; the text is marked partial. */
  unverifiedClaims?: string[];
  thinking: string;
  usage: TokenUsage;
  /** Provider stop reason for the final turn; `length` means it was cut off. */
  finishReason?: import('../types/adapters').FinishReason;
  /** Every tool call + result that fired, in order. */
  toolInvocations: Array<{ call: ToolCall; result: ToolResult }>;
  /** Redacted, structured observability records for every dispatch attempt. */
  invocations: ToolInvocationRecord[];
  iterations: number;
  /** Rollout that produced this answer, when gym tracking was enabled. */
  trajectory?: Trajectory;
  /** Reward-gate outcome. `passed: false` means the answer is unverified. */
  verification?: VerificationResult;
  /** Design-aware verification of written UI files, when constraints were active. */
  designVerification?: DesignVerificationReport;
  /** Provider handoffs made by the watchdog ring, in order. */
  handoffs?: WatchdogHandoff[];
  /** Learned advice applied to this run, and the experience it produced. */
  learning?: {
    advice: LearningAdvice | null;
    experienceId: string | null;
    policyVersion: string | null;
  };
  /** Number of times the loop asked the model to change strategy. */
  replans?: number;
  /** Budgets, loop interventions and cancellation timing for this run. */
  telemetry?: import('./execution-budget').ExecutionTelemetry;
}

export const EMPTY_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
};

export function mergeUsage(a: TokenUsage, b: TokenUsage | null): TokenUsage {
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

export function contentText(content: ContentPart[]): string {
  return content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

/** Serialize a tool result for the provider transcript. */
export function toolResultText(result: ToolResult): string {
  if (typeof result.output === 'string') return result.output;
  try {
    return JSON.stringify(result.output);
  } catch {
    return String(result.output);
  }
}

/**
 * The failure message for diagnostics and recovery, not for the transcript.
 *
 * Structured sandbox results carry `status`, `stdout`, `stderr` and a real
 * `error`. Serializing the whole object made every diagnostic read like a JSON
 * blob and hid the one actionable line, so prefer the underlying error (then
 * stderr) and only fall back to the serialized shape when neither exists.
 */
export function toolFailureText(result: ToolResult): string {
  if (typeof result.output === 'string') return result.output;
  if (result.output && typeof result.output === 'object') {
    const output = result.output as Record<string, unknown>;
    if (typeof output.error === 'string' && output.error.trim()) return output.error.trim();
    if (typeof output.stderr === 'string' && output.stderr.trim()) return output.stderr.trim();
  }
  return toolResultText(result);
}
