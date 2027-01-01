/**
 * S05 + S09 — SubAgent. Owns isolated context and runs one task as a bounded
 * agentic loop: each turn it may (a) call a TOOL, (b) SPAWN one child, or
 * (c) produce the final answer. Tools and spawning both route back through the
 * orchestrator via injected hooks — a sub-agent never calls another directly.
 *
 * The loop is hard-bounded (maxToolCalls) so a model that keeps calling tools
 * can never hang the swarm. Every turn either makes measurable progress (a
 * fresh observation) or terminates.
 *
 * Tool protocol: sub-agents use the strict sentinel protocol from
 * src/agent/fallback (<<CALL_TOOL name="...">> JSON <<END_CALL>>). For backward
 * compatibility we also recognize the legacy ```tool fence and bare JSON
 * forms. Every recognized block is stripped from the final answer so no tool
 * syntax ever leaks to the user.
 *
 * INVARIANT: this file MUST NOT import any other sub-agent file. All
 * inter-agent communication routes through the orchestrator/message-bus.
 */
import type { StreamMessage } from '../adapters/types';
import type { WebSearchResult } from '../types/messages';
import type {
  ISubAgent,
  AgentRuntime,
  AgentOutput,
  AgentSpec,
  AgentStatus,
  SpawnedChild,
  SpawnHandle,
} from '../types/swarm/agent';
import type { SubAgentRuntimeEvent } from '../types/swarm/agent-runs';
import type { AgentEvent } from '../agent/types';
import type { DesignConstraintSet } from '../types/design-systems';
import { collectWrittenUiArtifacts } from '../design-systems/verify';
import { MAX_AGENT_DEPTH, EMPTY_TOKEN_USAGE } from '../types/swarm/agent';
import type { TaskId, AgentId, Result, RunId } from '../types/swarm/ids';
import { Ok, Err } from '../types/swarm/ids';
import type { SwarmError } from '../types/swarm/errors';
import type { TokenUsage } from '../types/adapters';
import type { SwarmToolCall, SwarmToolObservation } from '../types/swarm/tools';
import { runAgentLLM } from './agent-llm';
import { runAgent } from '../agent/runner';
import { compactTranscriptWithArchive } from '../agent/context-manager';
import { getToolDefinition } from '../tools/registry';
import { supportsNativeToolsFor } from '../agent/catalog';
import { findModel } from '../constants/model-registry';
import type { AgentTool } from '../agent/types';
import type { ToolDefinition } from '../types/tools';
import type { ProviderAdapter } from '../adapters/types';
import { parseToolCall as parseLegacyToolCall, stripToolBlocks } from './tools/tool-registry';
import { parseFallbackToolCall, stripFallbackBlocks } from '../agent/fallback';
import { uuidv7 } from '../lib/uuid';
import { transitionAgentRuntime } from './run-state-machine';
import type { DiagnosticCollector } from '../diagnostics/collector';
import type { NormalizedError, TraceContext } from '../diagnostics/types';
import { createDiagnosticBridge } from '../diagnostics/bridge';
import { classifyErrorCategory, normalizeError } from '../diagnostics/classify';
import { captureImmutableMutation } from '../diagnostics/immutable';
import { computeFingerprint } from '../diagnostics/fingerprint';

export interface SpawnDirective {
  spawnInstruction: string;
  role?: string;
  /** Optional name proposed by the parent; the orchestrator accepts or replaces it. */
  displayName?: string;
}

export interface SpawnHook {
  /** Orchestrator-provided callback. Returns the spawned child metadata or an error. */
  (parentAgentId: AgentId, parentTaskId: TaskId, instruction: string, role?: string, proposedDisplayName?: string): Promise<Result<SpawnedChild, SwarmError>>;
}

export interface SpawnAsyncHook {
  /** Non-blocking orchestrator callback returning a scheduler-owned SpawnHandle immediately. */
  (parentAgentId: AgentId, parentTaskId: TaskId, instruction: string, role?: string, proposedDisplayName?: string): Promise<Result<SpawnHandle, SwarmError>>;
}

export interface ToolHook {
  /** Orchestrator-provided callback: authorize + execute a tool call. */
  (agentId: AgentId, taskId: TaskId, call: SwarmToolCall): Promise<SwarmToolObservation>;
}

/**
 * Delegation contract. Sub-agents can request one or multiple specialist sub-agents
 * using sentinel tags or tool blocks:
 *   <<<SPAWN>>> child sub-task <<<END_SPAWN>>>
 *   <<<SPAWN_AGENTS>>> [{"role": "...", "instruction": "..."}] <<<END_SPAWN_AGENTS>>>
 */
export const SPAWN_TAG_OPEN = '<<<SPAWN>>>';
export const SPAWN_TAG_CLOSE = '<<<END_SPAWN>>>';
export const SPAWN_AGENTS_TAG_OPEN = '<<<SPAWN_AGENTS>>>';
export const SPAWN_AGENTS_TAG_CLOSE = '<<<END_SPAWN_AGENTS>>>';

/** Wall-clock ceiling for one sub-agent run unless the caller overrides it. */
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 180_000;

export interface SubAgentInit {
  spec: AgentSpec;
  /** The caller's provider key (required on the server, where there is no vault). */
  apiKey?: string;
  taskId: TaskId;
  parentAgentId: AgentId | null;
  depth: number;
  /** Optional system message overrides (e.g. recalled memory prepended). */
  primingMessages?: StreamMessage[];
  /** The user-facing instruction this agent must answer. */
  instruction: string;
  /** Optional context from completed dependency tasks. */
  dependencyContext?: string;
  /** Orchestrator callback for spawn requests. */
  spawnHook: SpawnHook;
  /** Optional non-blocking async spawn hook returning a SpawnHandle immediately. */
  spawnAsyncHook?: SpawnAsyncHook;
  /** Orchestrator callback for tool calls. Absent → agent has no tools. */
  toolHook?: ToolHook;
  /** Hard cap on tool+spawn turns before the agent must answer. Default 6. */
  maxToolCalls?: number;
  /**
   * Run this agent on the shared runner with native tool calls instead of the
   * text protocol. Default: on for providers with native function calling.
   */
  nativeRunner?: boolean;
  /** Whether dynamic child delegation is permitted for this agent (default: true). */
  canDelegate?: boolean;
  /** Maximum spawn depth allowed (default: MAX_AGENT_DEPTH). */
  maxDepth?: number;
  /** Wall-clock ceiling for this run in ms (default: DEFAULT_SUBAGENT_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Active design constraints enforced on this sub-agent's written UI files. */
  design?: { constraints: DesignConstraintSet };
  /** Provider edge override. Used to script a provider in tests. */
  adapter?: ProviderAdapter;
  traceContext?: TraceContext;
  diagnosticCollector?: DiagnosticCollector | null;
  onRuntimeEvent?: (event: SubAgentRuntimeEvent) => void;
  /** Compatible fallback models for this worker, selected from configured providers. */
  fallbackModels?: import('./agent-llm').AgentLLMModelTarget[];
  /** Shared-capacity request priority for this worker. */
  priority?: import('../types/swarm/reliability').RequestPriority;
}

const DEFAULT_MAX_TOOL_CALLS = 6;

/**
 * Parse the FIRST tool call out of a sub-agent turn. Recognizes, in order:
 *  1. The strict sentinel protocol (preferred).
 *  2. The legacy ```tool fenced block / bare JSON (backward compat).
 */
export function parseAnyToolCall(text: string): SwarmToolCall | null {
  const fallback = parseFallbackToolCall(text);
  if (fallback) {
    return { id: fallback.id, tool: fallback.toolName, args: fallback.arguments, raw: text };
  }
  const legacy = parseLegacyToolCall(text);
  if (legacy) return legacy;
  return null;
}

/** Remove every recognizable tool block from a final answer. */
export function stripAnyToolBlocks(text: string): string {
  return stripFallbackBlocks(stripToolBlocks(text)).trim();
}

/**
 * Structured sources behind one tool observation.
 *
 * The swarm tool runner nests search hits under `data.result.searchResults`,
 * while older paths used `data.citations`. Reading only the latter is why a
 * successful `web_search` contributed no citations to the artifact and the
 * synthesizer had nothing real to cite.
 */
export function citationsFromObservationData(data: unknown): WebSearchResult[] {
  if (!data || typeof data !== 'object') return [];
  const record = data as Record<string, unknown>;
  const candidates: unknown[] = [];
  if (Array.isArray(record.citations)) candidates.push(...record.citations);
  if (Array.isArray(record.searchResults)) candidates.push(...record.searchResults);
  const nested = record.result;
  if (nested && typeof nested === 'object' && Array.isArray((nested as Record<string, unknown>).searchResults)) {
    candidates.push(...((nested as Record<string, unknown>).searchResults as unknown[]));
  }
  const out: WebSearchResult[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const entry = candidate as Partial<WebSearchResult>;
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!url) continue;
    out.push({
      title: typeof entry.title === 'string' && entry.title.trim() ? entry.title : url,
      url,
      snippet: typeof entry.snippet === 'string' ? entry.snippet : '',
      source: typeof entry.source === 'string' ? entry.source : '',
      fetchedAt: typeof entry.fetchedAt === 'number' ? entry.fetchedAt : Date.now(),
    });
  }
  return out;
}

/** Dedupe sources by URL so the artifact carries one entry per real source. */
function mergeCitations(into: WebSearchResult[], incoming: readonly WebSearchResult[]): void {
  for (const citation of incoming) {
    if (!citation.url || into.some((existing) => existing.url === citation.url)) continue;
    into.push(citation);
  }
}

/** Delegation as a native tool, so a sub-agent never writes a sentinel block. */
const SPAWN_TOOL: ToolDefinition = {
  name: 'spawn_subagents',
  description:
    'Delegate independent parts of your task to specialist sub-agents that run in parallel. Use it only when the parts can be answered without each other, and give each a self-contained instruction. Not for work you can finish yourself, and not for a single follow-up. Fails when no valid instruction is provided or every child fails. The output is each child\'s answer, labelled by role, so you can synthesise them.',
  parameters: {
    type: 'object',
    properties: {
      agents: {
        type: 'array',
        description: 'One entry per independent sub-task.',
        items: {
          type: 'object',
          properties: {
            role: { type: 'string', description: 'Specialist role, e.g. researcher or reviewer.' },
            displayName: { type: 'string', description: 'Optional short display name for this specialist. The orchestrator accepts it if it is unique and appropriate, otherwise assigns one.' },
            instruction: { type: 'string', description: 'A self-contained task for that sub-agent.' },
          },
          required: ['instruction'],
        },
      },
    },
    required: ['agents'],
  },
  requiresApproval: false,
  sideEffect: 'none',
  parallelSafe: false,
  timeoutMs: 180_000,
};

/** Internal sentinel used to reject the wall-clock timeout race. */
class SubAgentTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`sub-agent timed out after ${timeoutMs}ms`);
    this.name = 'SubAgentTimeoutError';
  }
}

export class SubAgent implements ISubAgent {
  readonly runtime: AgentRuntime;
  private readonly spawnHook: SpawnHook;
  private readonly spawnAsyncHook: SpawnAsyncHook | null;
  private readonly toolHook: ToolHook | null;
  private readonly maxToolCalls: number;
  private readonly timeoutMs: number;
  private readonly apiKey?: string;
  private readonly fallbackModels?: import('./agent-llm').AgentLLMModelTarget[];
  private readonly priority: import('../types/swarm/reliability').RequestPriority;
  private readonly nativeRunner: boolean;
  private readonly canDelegate: boolean;
  private readonly maxDepth: number;
  private readonly design?: { constraints: DesignConstraintSet };
  private readonly adapter?: ProviderAdapter;
  private readonly traceContext?: TraceContext;
  private readonly diagnosticCollector: DiagnosticCollector | null;
  private readonly onRuntimeEvent?: (event: SubAgentRuntimeEvent) => void;
  private aborter = new AbortController();
  private linkedSignal: AbortSignal | null = null;
  private activeChildCount = 0;
  private preChildStatus: AgentStatus = 'thinking';
  private activeToolNames = new Map<string, string>();
  private activeToolStarts = new Map<string, number>();
  private reasoningBuffer = '';
  private reasoningTimer: ReturnType<typeof setTimeout> | null = null;
  private currentTurnUsage: TokenUsage = { ...EMPTY_TOKEN_USAGE };
  private completedTurnsUsage: TokenUsage = { ...EMPTY_TOKEN_USAGE };
  private reportedUsage: TokenUsage = { ...EMPTY_TOKEN_USAGE };

  constructor(init: SubAgentInit) {
    const ctx: StreamMessage[] = [];
    if (init.spec.systemPrompt) {
      ctx.push({ role: 'system', content: [{ type: 'text', text: init.spec.systemPrompt }] });
    }
    if (init.primingMessages) ctx.push(...init.primingMessages);
    const userText = init.dependencyContext
      ? `Context from prior sub-tasks:\n${init.dependencyContext}\n\nYour instruction:\n${init.instruction}`
      : init.instruction;
    ctx.push({ role: 'user', content: [{ type: 'text', text: userText }] });

    this.runtime = {
      spec: init.spec,
      taskId: init.taskId,
      parentAgentId: init.parentAgentId,
      depth: init.depth,
      status: 'idle',
      contextMessages: ctx,
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
      childAgentIds: [],
      startedAt: null,
      finishedAt: null,
    };
    this.spawnHook = init.spawnHook;
    this.spawnAsyncHook = init.spawnAsyncHook ?? null;
    this.toolHook = init.toolHook ?? null;
    this.maxToolCalls = init.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
    this.timeoutMs = Number.isFinite(init.timeoutMs) && (init.timeoutMs ?? 0) > 0
      ? (init.timeoutMs as number)
      : DEFAULT_SUBAGENT_TIMEOUT_MS;
    this.apiKey = init.apiKey;
    this.fallbackModels = init.fallbackModels;
    this.priority = init.priority ?? 'worker';
    // Opt-in on purpose: the text protocol is still the fallback for providers
    // without native function calling, and the orchestrator decides per run.
    // Native only when THIS model can render structured calls; a provider that
    // serves mixed models (OpenRouter, Ollama) is not enough on its own.
    this.nativeRunner = init.nativeRunner === true && supportsNativeToolsFor({
      providerId: init.spec.provider,
      capabilities: findModel(init.spec.model)?.capabilities ?? null,
    });
    this.canDelegate = init.canDelegate !== false;
    this.maxDepth = Number.isFinite(init.maxDepth) ? Math.max(0, init.maxDepth!) : MAX_AGENT_DEPTH;
    this.design = init.design;
    this.adapter = init.adapter;
    this.traceContext = init.traceContext;
    this.diagnosticCollector = init.diagnosticCollector ?? null;
    this.onRuntimeEvent = init.onRuntimeEvent;
  }

  private setStatus(status: AgentStatus): boolean {
    const ok = transitionAgentRuntime(this.runtime, status);
    if (ok) {
      this.onRuntimeEvent?.({
        type: 'agent_status',
        agentId: this.runtime.spec.id,
        taskId: this.runtime.taskId,
        status,
        timestamp: Date.now(),
      });
    }
    return ok;
  }

  private emitActivity(activity: string, stepId?: string): void {
    this.onRuntimeEvent?.({
      type: 'agent_activity',
      agentId: this.runtime.spec.id,
      taskId: this.runtime.taskId,
      activity,
      ...(stepId ? { stepId } : {}),
      timestamp: Date.now(),
    });
  }

  private queueReasoning(delta: string): void {
    if (!delta) return;
    this.reasoningBuffer += delta;
    if (this.reasoningTimer) return;
    this.reasoningTimer = setTimeout(() => {
      this.flushReasoning();
    }, 80);
  }

  private flushReasoning(): void {
    if (this.reasoningTimer) {
      clearTimeout(this.reasoningTimer);
      this.reasoningTimer = null;
    }
    if (!this.reasoningBuffer) return;
    const delta = this.reasoningBuffer;
    this.reasoningBuffer = '';
    this.onRuntimeEvent?.({
      type: 'agent_reasoning',
      agentId: this.runtime.spec.id,
      taskId: this.runtime.taskId,
      reasoningDelta: delta,
      timestamp: Date.now(),
    });
  }

  private emitUsageSnapshot(cumulativeTotal: TokenUsage): void {
    const delta: TokenUsage = {
      inputTokens: Math.max(0, cumulativeTotal.inputTokens - this.reportedUsage.inputTokens),
      outputTokens: Math.max(0, cumulativeTotal.outputTokens - this.reportedUsage.outputTokens),
      thinkingTokens: Math.max(0, cumulativeTotal.thinkingTokens - this.reportedUsage.thinkingTokens),
      cachedTokens: Math.max(0, cumulativeTotal.cachedTokens - this.reportedUsage.cachedTokens),
      totalTokens: Math.max(0, cumulativeTotal.totalTokens - this.reportedUsage.totalTokens),
    };
    if (
      delta.inputTokens === 0
      && delta.outputTokens === 0
      && delta.thinkingTokens === 0
      && delta.cachedTokens === 0
    ) {
      return;
    }
    this.reportedUsage = mergeUsage(this.reportedUsage, delta);
    this.onRuntimeEvent?.({
      type: 'agent_usage',
      agentId: this.runtime.spec.id,
      taskId: this.runtime.taskId,
      tokenUsage: delta,
      timestamp: Date.now(),
    });
  }

  private beginTurnUsage(): void {
    this.completedTurnsUsage = mergeUsage(this.completedTurnsUsage, this.currentTurnUsage);
    this.currentTurnUsage = { ...EMPTY_TOKEN_USAGE };
  }

  private handleNativeAgentEvent(event: AgentEvent): void {
    const now = Date.now();
    switch (event.type) {
      case 'turn_started':
        if (event.turnIndex > 0) this.beginTurnUsage();
        this.emitActivity(
          event.turnIndex === 0 ? 'Analyzing task and context' : `Working on step ${event.turnIndex + 1}`,
          `turn:${this.runtime.spec.id}:${event.turnIndex}`,
        );
        break;
      case 'thinking_delta':
        if (event.text) this.queueReasoning(event.text);
        break;
      case 'usage':
        if (event.usage) {
          this.currentTurnUsage = event.usage;
          this.emitUsageSnapshot(mergeUsage(this.completedTurnsUsage, this.currentTurnUsage));
        }
        break;
      case 'tool_call_assembling':
        this.flushReasoning();
        this.activeToolNames.set(event.callId, event.toolName);
        if (!this.activeToolStarts.has(event.callId)) {
          this.activeToolStarts.set(event.callId, now);
        }
        this.onRuntimeEvent?.({
          type: 'agent_tool_start',
          agentId: this.runtime.spec.id,
          taskId: this.runtime.taskId,
          callId: event.callId,
          toolName: event.toolName,
          summary: `Preparing ${formatToolLabel(event.toolName)}`,
          toolStatus: 'assembling',
          timestamp: now,
        });
        break;
      case 'tool_call':
        this.flushReasoning();
        this.activeToolNames.set(event.call.id, event.call.toolName);
        this.activeToolStarts.set(event.call.id, now);
        this.onRuntimeEvent?.({
          type: 'agent_tool_start',
          agentId: this.runtime.spec.id,
          taskId: this.runtime.taskId,
          callId: event.call.id,
          toolName: event.call.toolName,
          summary: summarizeToolOperation(event.call.toolName, event.call.arguments ?? {}),
          toolStatus: 'running',
          timestamp: now,
        });
        break;
      case 'tool_approval_required':
        this.onRuntimeEvent?.({
          type: 'agent_waiting',
          agentId: this.runtime.spec.id,
          taskId: this.runtime.taskId,
          waitingReason: 'approval',
          waitingDetail: `Waiting for approval: ${event.call.toolName}`,
          timestamp: now,
        });
        break;
      case 'tool_result': {
        const toolName = this.activeToolNames.get(event.callId) ?? 'tool';
        const started = this.activeToolStarts.get(event.callId);
        this.activeToolStarts.delete(event.callId);
        const durationMs = started !== undefined ? Math.max(0, now - started) : undefined;
        const resultCount = Array.isArray(event.result.searchResults) ? event.result.searchResults.length : undefined;
        this.onRuntimeEvent?.({
          type: 'agent_tool_result',
          agentId: this.runtime.spec.id,
          taskId: this.runtime.taskId,
          callId: event.callId,
          toolName,
          ok: !event.result.isError,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(resultCount !== undefined ? { resultCount } : {}),
          summary: event.result.isError
            ? safeResultError(event.result.output)
            : resultCount !== undefined
              ? `${resultCount} source${resultCount === 1 ? '' : 's'} retrieved`
              : `${formatToolLabel(toolName)} finished`,
          ...(event.result.isError ? { error: safeResultError(event.result.output) } : {}),
          timestamp: now,
        });
        break;
      }
      case 'provider_retry':
        this.onRuntimeEvent?.({
          type: 'agent_waiting',
          agentId: this.runtime.spec.id,
          taskId: this.runtime.taskId,
          waitingReason: 'resources',
          waitingDetail: `Retrying model request (attempt ${event.attempt})`,
          timestamp: now,
        });
        break;
      case 'turn_stalled':
        this.emitActivity(`Waiting on model response (attempt ${event.attempt})`);
        break;
      default:
        break;
    }
  }

  async run(signal: AbortSignal): Promise<Result<AgentOutput, SwarmError>> {
    this.linkedSignal = signal;
    const combo = new AbortController();
    const onAbort = () => combo.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    this.aborter.signal.addEventListener('abort', onAbort, { once: true });

    this.setStatus('thinking');

    // Native path: the sub-agent is an ordinary run of the shared agent loop,
    // so it gets the same validation, approval, retry and spill behaviour as a
    // chat turn instead of a second, text-based tool protocol.
    const execution: Promise<Result<AgentOutput, SwarmError>> = this.nativeRunner
      ? this.runNative(combo.signal)
      : this.runText(combo);

    // Wall-clock ceiling. Racing the whole run also bounds an uncooperative
    // model or tool hook that ignores its abort signal.
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          combo.abort();
          reject(new SubAgentTimeoutError(this.timeoutMs));
        }, this.timeoutMs);
      });
      const result = await Promise.race([execution, timeout]);
      if (!result.ok && timedOut && result.error.kind === 'aborted') {
        this.setStatus('failed');
        return this.timeoutResult();
      }
      return result;
    } catch (error) {
      if (error instanceof SubAgentTimeoutError || timedOut) {
        combo.abort();
        this.flushReasoning();
        this.setStatus('failed');
        return this.timeoutResult();
      }
      this.setStatus('failed');
      return Err({
        kind: 'internal',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      signal.removeEventListener('abort', onAbort);
      this.aborter.signal.removeEventListener('abort', onAbort);
      // The losing side of the race must not surface as an unhandled rejection.
      void execution.catch(() => undefined);
    }
  }

  private timeoutResult(): Result<AgentOutput, SwarmError> {
    return Err({
      kind: 'timeout',
      timeoutMs: this.timeoutMs,
      agentId: this.runtime.spec.id,
      taskId: this.runtime.taskId,
      message: `Sub-agent "${this.runtime.spec.name}" timed out after ${this.timeoutMs}ms.`,
    });
  }

  private async runText(combo: AbortController): Promise<Result<AgentOutput, SwarmError>> {
    const grantedTools = new Set(this.runtime.spec.toolNames);
    let usage: TokenUsage = { ...this.runtime.tokenUsage };
    let finalText = '';
    // Budget across BOTH tool calls and spawns so neither can loop forever.
    let budget = this.maxToolCalls;
    const toolResults: import('../types/messages').ToolResult[] = [];
    const citations: import('../types/messages').WebSearchResult[] = [];
    const workerStartTime = Date.now();
    let workerOutcome: 'ok' | 'error' | 'cancelled' = 'ok';
    let workerError: unknown = null;

    this.emitWorkerSpan('running', workerStartTime);
    this.emitWorkerRecord('info', 'runtime', 'worker.started', `Worker "${this.runtime.spec.name}" started.`);

    try {
      // Bounded think -> act -> observe loop.
      // +1 so the agent always gets a final turn after exhausting its budget.
      for (let turn = 0; turn <= this.maxToolCalls; turn++) {
        if (combo.signal.aborted) {
          workerOutcome = 'cancelled';
          this.setStatus('cancelled');
          return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
        }
        this.emitActivity(
          turn === 0 ? 'Analyzing task and context' : `Synthesizing observations (step ${turn + 1})`,
          `turn:${this.runtime.spec.id}:${turn}`,
        );
        this.beginTurnUsage();
        const pass = await this.invokeLLM(combo.signal);
        this.flushReasoning();
        if (!pass.ok) {
          workerOutcome = pass.error.kind === 'aborted' ? 'cancelled' : 'error';
          workerError = pass.error.normalized ?? pass.error;
          this.setStatus(pass.error.kind === 'aborted' ? 'cancelled' : 'failed');
          return Err(pass.error);
        }
        usage = mergeUsage(usage, pass.value.tokenUsage);
        this.emitUsageSnapshot(usage);
        finalText = pass.value.text;

        // Record the assistant turn so subsequent turns see their own actions.
        this.runtime.contextMessages.push({
          role: 'assistant',
          content: [{ type: 'text', text: pass.value.text }],
        });

        // 1) Tool call?
        // Parsing must NOT depend on the tool hook: a delegation call has to be
        // recognized even when the run granted no tools (toolHook === null),
        // otherwise the agent's spawn form is silently swallowed and the swarm
        // never fans out.
        const toolCall = budget > 0 ? parseAnyToolCall(pass.value.text) : null;
        const isSpawnTool = toolCall && (
          toolCall.tool === 'spawn_subagents' ||
          toolCall.tool === 'spawn_subagent' ||
          toolCall.tool === 'delegate_task'
        );

        if (toolCall && !isSpawnTool && this.toolHook) {
          budget--;
          this.setStatus('calling_tool');
          const toolSummary = summarizeToolOperation(toolCall.tool, toolCall.args);
          this.onRuntimeEvent?.({
            type: 'agent_tool_start',
            agentId: this.runtime.spec.id,
            taskId: this.runtime.taskId,
            callId: toolCall.id,
            toolName: toolCall.tool,
            summary: toolSummary,
            timestamp: Date.now(),
          });
          // A failing tool must degrade to an observation the agent can react
          // to, not unwind the whole sub-agent turn.
          let observation: SwarmToolObservation;
          try {
            // Isolation: the text protocol must enforce the agent's granted
            // tool set before reaching the host hook, exactly like native calls.
            observation = grantedTools.has(toolCall.tool)
              ? await this.toolHook!(this.runtime.spec.id, this.runtime.taskId, toolCall)
              : {
                  callId: toolCall.id,
                  tool: toolCall.tool,
                  ok: false,
                  summary: `Tool "${toolCall.tool}" is not granted to this sub-agent.`,
                  truncated: false,
                  durationMs: 0,
                };
          } catch (err) {
            observation = {
              callId: toolCall.id,
              tool: toolCall.tool,
              ok: false,
              summary: `Tool execution failed: ${err instanceof Error ? err.message : String(err)}`,
              truncated: false,
              durationMs: 0,
              data: { category: 'execution', attempts: 1 },
            };
          }

          const toolCitations = citationsFromObservationData(observation.data);
          this.onRuntimeEvent?.({
            type: 'agent_tool_result',
            agentId: this.runtime.spec.id,
            taskId: this.runtime.taskId,
            callId: observation.callId,
            toolName: observation.tool,
            ok: observation.ok,
            durationMs: observation.durationMs,
            ...(toolCitations.length > 0 ? { resultCount: toolCitations.length } : {}),
            summary: observation.ok
              ? (toolCitations.length > 0 ? `${toolCitations.length} source${toolCitations.length === 1 ? '' : 's'} retrieved` : `${formatToolLabel(observation.tool)} finished`)
              : safeResultError(observation.summary),
            ...(observation.ok ? {} : { error: safeResultError(observation.summary) }),
            timestamp: Date.now(),
          });

          toolResults.push({
            toolCallId: toolCall.id,
            output: observation.summary,
            isError: !observation.ok,
          });
          this.emitWorkerRecord(
            observation.ok ? 'info' : 'error',
            observation.ok ? 'tool' : classifyErrorCategory({ branch: 'tool', message: observation.summary }),
            observation.ok ? 'worker.tool_completed' : 'worker.tool_failed',
            observation.ok
              ? `Worker tool "${observation.tool}" completed.`
              : `Worker tool "${observation.tool}" failed: ${observation.summary}`,
            {
              toolName: observation.tool,
              toolCallId: observation.callId,
              durationMs: observation.durationMs,
              ...(observation.ok ? {} : { error: normalizeError(observation.summary) }),
            },
          );

          mergeCitations(citations, toolCitations);

          this.runtime.contextMessages.push({
            role: 'user',
            content: [{
              type: 'text',
              text: `[tool:${observation.tool} ${observation.ok ? 'ok' : 'error'}]\n${observation.summary}\n\nContinue: call another tool if needed, or give the final answer with no tool block.`,
            }],
          });
          this.setStatus('thinking');
          continue;
        }

        // 2) Spawn one or multiple sub-agents?
        let spawnDirectives: SpawnDirective[] = [];
        if (budget > 0) {
          if (isSpawnTool && toolCall) {
            if (toolCall.tool === 'spawn_subagents' && Array.isArray(toolCall.args.agents)) {
              for (const a of toolCall.args.agents as Array<Record<string, unknown>>) {
                const instr = String(a.instruction || a.task || a.spawnInstruction || '').trim();
                if (instr) {
                  spawnDirectives.push({
                    spawnInstruction: instr,
                    role: typeof a.role === 'string' ? a.role.trim() : undefined,
                    ...(typeof a.displayName === 'string' && a.displayName.trim() ? { displayName: a.displayName.trim() } : {}),
                    ...(typeof a.name === 'string' && a.name.trim() ? { displayName: a.name.trim() } : {}),
                  });
                }
              }
            } else {
              const instr = String(toolCall.args.instruction || toolCall.args.task || toolCall.args.spawnInstruction || '').trim();
              if (instr) {
                spawnDirectives.push({
                  spawnInstruction: instr,
                  role: typeof toolCall.args.role === 'string' ? toolCall.args.role.trim() : undefined,
                  ...(typeof toolCall.args.displayName === 'string' && toolCall.args.displayName.trim() ? { displayName: toolCall.args.displayName.trim() } : {}),
                  ...(typeof toolCall.args.name === 'string' && toolCall.args.name.trim() ? { displayName: toolCall.args.name.trim() } : {}),
                });
              }
            }
          }
          if (spawnDirectives.length === 0) {
            spawnDirectives = parseSpawnDirectives(pass.value.text);
          }
        }

        if (spawnDirectives.length > 0 && budget > 0) {
          // Collapse duplicate instructions: models often re-emit the same
          // delegation twice, which spends two child runs for one answer.
          const seen = new Set<string>();
          const toSpawn = spawnDirectives
            .filter((d) => {
              const key = d.spawnInstruction.trim().toLowerCase();
              if (!key || seen.has(key)) return false;
              seen.add(key);
              return true;
            })
            .slice(0, Math.min(budget, 6));
          if (toSpawn.length === 0) break;
          budget -= toSpawn.length;
          transitionAgentRuntime(this.runtime, 'thinking');

          // Spawn all requested sub-agents concurrently. allSettled, not all:
          // one child throwing used to reject the batch and discard every
          // sibling's completed work.
          const results: Array<Result<SpawnedChild, SwarmError>> = this.spawnAsyncHook
            ? await this.spawnAndJoinBatch(toSpawn)
            : (await Promise.allSettled(
                toSpawn.map((d) => this.spawnChild(d.spawnInstruction, d.role, d.displayName)),
              )).map((entry) => {
                if (entry.status === 'fulfilled') return entry.value;
                const failure: SwarmError = {
                  kind: 'internal',
                  message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
                };
                return Err(failure);
              });

          const okCount = results.filter((r) => r.ok).length;
          if (okCount === 0) {
            // A failed spawn is recoverable: tell the agent and let it answer
            this.runtime.contextMessages.push({
              role: 'user',
              content: [{
                type: 'text',
                text: `[spawn denied] ${formatErr(results[0].error)}\nAnswer your instruction directly without delegating.`,
              }],
            });
            transitionAgentRuntime(this.runtime, 'thinking');
            continue;
          }

          if (results.length === 1 && results[0].ok) {
            this.runtime.contextMessages.push({
              role: 'user',
              content: [{
                type: 'text',
                text: `Child sub-agent result:\n${results[0].value.output}\n\nIncorporate it and answer your original instruction directly. Do not delegate again unless absolutely necessary.`,
              }],
            });
          } else {
            const summaries = results.map((r, idx) => {
              const d = toSpawn[idx];
              const assignedName = r.ok ? r.value.displayName : undefined;
              const tag = assignedName
                ? (d.role ? `${assignedName} · ${d.role}` : assignedName)
                : d.role ? `${d.role}: ${d.spawnInstruction.slice(0, 60)}` : `Sub-agent ${idx + 1}`;
              if (r.ok) {
                return `### [${tag}]\n${r.value.output}`;
              } else {
                return `### [${tag} - Failed]\n${formatErr(r.error)}`;
              }
            }).join('\n\n---\n\n');

            this.runtime.contextMessages.push({
              role: 'user',
              content: [{
                type: 'text',
                text: `Results from ${okCount} spawned sub-agents:\n\n${summaries}\n\nIncorporate these specialist findings and produce your comprehensive final answer.`,
              }],
            });
          }
          this.setStatus('thinking');
          continue;
        }

        // 3) No action requested -> this is the final answer.
        break;
      }

      this.flushReasoning();
      this.runtime.tokenUsage = usage;
      this.emitUsageSnapshot(usage);
      if (!this.setStatus('done')) {
        const isAborted = combo.signal.aborted || this.aborter.signal.aborted;
        workerOutcome = isAborted ? 'cancelled' : 'error';
        if (isAborted) {
          return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
        }
        return Err({ kind: 'internal', message: `Agent could not transition from "${this.runtime.status}" to "done".` });
      }

      const output: AgentOutput = {
        taskId: this.runtime.taskId,
        agentId: this.runtime.spec.id,
        text: stripAnyToolBlocks(stripSpawnDirective(finalText)),
        tokenUsage: usage,
        toolResults,
        citations,
      };
      return Ok(output);
    } catch (error) {
      this.flushReasoning();
      if (combo.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        workerOutcome = 'cancelled';
        workerError = error;
        this.setStatus('cancelled');
        return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
      }
      workerOutcome = 'error';
      workerError = error;
      this.setStatus('failed');
      const normalized = this.captureFailure(error, 'worker.text.execute', 'execute');
      if (
        error &&
        typeof error === 'object' &&
        'classified' in error &&
        (error as { classified?: import('../types/adapters').ClassifiedError }).classified
      ) {
        return Err({
          kind: 'provider_error',
          classified: (error as { classified: import('../types/adapters').ClassifiedError }).classified,
          normalized,
        });
      }
      if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'CircuitOpenError') {
        const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
        return Err({
          kind: 'provider_error',
          classified: {
            type: 'provider_outage',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
            ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
            providerId: this.runtime.spec.provider,
          },
          normalized,
        });
      }
      return Err({ kind: 'internal', message: normalized.message, normalized });
    } finally {
      const endTime = Date.now();
      this.emitWorkerSpan(workerOutcome, workerStartTime, endTime);
      this.emitWorkerRecord(
        workerOutcome === 'error' ? 'error' : 'info',
        workerOutcome === 'error' ? classifyErrorCategory({ error: workerError, branch: 'runtime' }) : 'runtime',
        workerOutcome === 'ok' ? 'worker.completed' : workerOutcome === 'cancelled' ? 'worker.aborted' : 'worker.failed',
        `Worker "${this.runtime.spec.name}" ${workerOutcome}.`,
        {
          durationMs: Math.max(0, endTime - workerStartTime),
          ...(workerOutcome === 'error' && workerError ? { error: normalizeError(workerError, { component: 'swarm-worker', operation: 'worker.text.execute', stage: 'execute' }) } : {}),
        },
      );
    }
  }

  /** Launch a child task without blocking this agent; join only when its output is needed. */
  async spawnAsync(instruction: string, role?: string, proposedDisplayName?: string): Promise<Result<SpawnHandle, SwarmError>> {
    if (!this.canDelegate) {
      return Err({ kind: 'internal', message: 'Dynamic delegation is disabled for this agent.' });
    }
    if (this.runtime.depth + 1 > this.maxDepth) {
      return Err({ kind: 'max_depth', depth: this.runtime.depth + 1, limit: this.maxDepth });
    }
    if (this.linkedSignal?.aborted || this.aborter.signal.aborted) {
      return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
    }
    if (this.spawnAsyncHook) {
      const handleRes = await this.spawnAsyncHook(this.runtime.spec.id, this.runtime.taskId, instruction, role, proposedDisplayName);
      if (handleRes.ok && handleRes.value.childAgentId) {
        this.runtime.childAgentIds.push(handleRes.value.childAgentId);
      }
      return handleRes;
    }
    // Adapt legacy blocking spawnHook into a lazy handle so callers share one API.
    const startedPromise = this.spawnChild(instruction, role, proposedDisplayName);
    const taskId = '' as TaskId;
    const runId = (this.traceContext?.runId ?? '') as RunId;
    let settled: Result<SpawnedChild, SwarmError> | undefined;
    void startedPromise.then((res) => { settled = res; });
    const handle: SpawnHandle = {
      childExecutionId: `legacy-${uuidv7()}`,
      childAgentId: null,
      taskId,
      parentAgentId: this.runtime.spec.id,
      parentTaskId: this.runtime.taskId,
      runId,
      role: role?.trim() || 'Specialist',
      deduped: false,
      inspect: () => ({
        status: !settled ? 'running' : settled.ok ? 'succeeded' : 'failed',
        childAgentId: settled?.ok ? settled.value.agentId : null,
        ...(settled && !settled.ok ? { error: settled.error } : {}),
        ...(settled?.ok ? { output: settled.value.output } : {}),
        startedAt: null,
        finishedAt: null,
      }),
      join: () => startedPromise,
      cancel: () => {},
    };
    return Ok(handle);
  }

  /** Register all requested children immediately so they execute concurrently before any join. */
  async spawnMany(directives: SpawnDirective[]): Promise<Array<Result<SpawnHandle, SwarmError>>> {
    const settled = await Promise.allSettled(
      directives.map((d) => this.spawnAsync(d.spawnInstruction, d.role, d.displayName)),
    );
    return settled.map((entry) => {
      if (entry.status === 'fulfilled') return entry.value;
      return Err({
        kind: 'internal',
        message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
      } as SwarmError);
    });
  }

  /** Explicitly suspend while joining a set of handles, releasing worker capacity via the orchestrator. */
  async joinHandles(
    handleResults: Array<Result<SpawnHandle, SwarmError>>,
    signal?: AbortSignal,
  ): Promise<Array<Result<SpawnedChild, SwarmError>>> {
    const validHandles = handleResults.filter((r): r is { ok: true; value: SpawnHandle } => r.ok);
    if (validHandles.length > 0 && this.activeChildCount === 0) {
      this.preChildStatus = this.runtime.status === 'calling_tool' ? 'calling_tool' : 'thinking';
      this.setStatus('awaiting_child');
    }
    this.activeChildCount += validHandles.length;
    if (validHandles.length > 0) {
      this.onRuntimeEvent?.({
        type: 'agent_waiting',
        agentId: this.runtime.spec.id,
        taskId: this.runtime.taskId,
        waitingReason: 'child',
        waitingDetail: `Waiting for ${validHandles.length} delegated sub-agent${validHandles.length === 1 ? '' : 's'}`,
        timestamp: Date.now(),
      });
    }
    try {
      const joined = await Promise.allSettled(
        handleResults.map((res) => (res.ok ? res.value.join(signal) : Promise.resolve(res))),
      );
      return joined.map((entry) => {
        if (entry.status === 'fulfilled') {
          if (entry.value.ok && !this.runtime.childAgentIds.includes(entry.value.value.agentId)) {
            this.runtime.childAgentIds.push(entry.value.value.agentId);
          }
          return entry.value;
        }
        return Err({
          kind: 'internal',
          message: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
        } as SwarmError);
      });
    } finally {
      this.activeChildCount = Math.max(0, this.activeChildCount - validHandles.length);
      if (this.activeChildCount === 0 && this.runtime.status === 'awaiting_child') {
        this.setStatus(this.preChildStatus);
      }
    }
  }

  private async spawnAndJoinBatch(directives: SpawnDirective[]): Promise<Array<Result<SpawnedChild, SwarmError>>> {
    const handles = await this.spawnMany(directives);
    return this.joinHandles(handles, this.linkedSignal ?? this.aborter.signal);
  }

  async spawnChild(instruction: string, role?: string, proposedDisplayName?: string): Promise<Result<SpawnedChild, SwarmError>> {
    if (this.spawnAsyncHook) {
      const handleRes = await this.spawnAsync(instruction, role, proposedDisplayName);
      if (!handleRes.ok) return handleRes;
      const [joined] = await this.joinHandles([handleRes], this.linkedSignal ?? this.aborter.signal);
      return joined!;
    }
    if (!this.canDelegate) {
      return Err({ kind: 'internal', message: 'Dynamic delegation is disabled for this agent.' });
    }
    if (this.runtime.depth + 1 > this.maxDepth) {
      return Err({ kind: 'max_depth', depth: this.runtime.depth + 1, limit: this.maxDepth });
    }
    if (this.linkedSignal?.aborted || this.aborter.signal.aborted) {
      return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
    }
    // Keep status at awaiting_child across overlapping sibling spawns.
    if (this.activeChildCount === 0) {
      this.preChildStatus = this.runtime.status === 'calling_tool' ? 'calling_tool' : 'thinking';
      if (!this.setStatus('awaiting_child')) {
        const isAborted = this.linkedSignal?.aborted || this.aborter.signal.aborted;
        if (isAborted) {
          return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
        }
        return Err({
          kind: 'internal',
          message: `Cannot spawn sub-agent while parent status is "${this.runtime.status}".`,
        });
      }
    }
    this.activeChildCount++;
    this.onRuntimeEvent?.({
      type: 'agent_waiting',
      agentId: this.runtime.spec.id,
      taskId: this.runtime.taskId,
      waitingReason: 'child',
      waitingDetail: role ? `Waiting for ${role} sub-agent` : 'Waiting for delegated sub-agent',
      timestamp: Date.now(),
    });
    try {
      const result = await this.spawnHook(this.runtime.spec.id, this.runtime.taskId, instruction, role, proposedDisplayName);
      if (result.ok) this.runtime.childAgentIds.push(result.value.agentId);
      return result;
    } finally {
      this.activeChildCount = Math.max(0, this.activeChildCount - 1);
      if (this.activeChildCount === 0 && this.runtime.status === 'awaiting_child') {
        this.setStatus(this.preChildStatus);
      }
    }
  }

  cancel(): void {
    this.aborter.abort();
    this.setStatus('cancelled');
  }

  /**
   * One turn of the shared runner, with tools and delegation both exposed as
   * native functions. The agent never parses a tool block out of prose.
   */
  private async runNative(signal: AbortSignal): Promise<Result<AgentOutput, SwarmError>> {
    const tools: AgentTool[] = [];
    for (const name of this.runtime.spec.toolNames) {
      const definition = getToolDefinition(name);
      if (!definition) continue;
      tools.push({
        definition,
        execute: async (call) => this.observe({
          id: call.id,
          tool: call.toolName,
          args: call.arguments ?? {},
          raw: JSON.stringify(call.arguments ?? {}),
        }),
      });
    }

    // Only expose spawn_subagents when this agent is allowed to delegate further.
    if (this.canDelegate && this.runtime.depth + 1 <= this.maxDepth) {
      tools.push({
        definition: SPAWN_TOOL,
        execute: async (call) => {
          const requested = Array.isArray(call.arguments.agents) ? call.arguments.agents : [];
          const rawDirectives: SpawnDirective[] = [];
          for (const entry of requested) {
            if (!entry || typeof entry !== 'object') continue;
            const record = entry as Record<string, unknown>;
            const instruction = String(record.instruction ?? record.task ?? '').trim();
            if (instruction) {
              const proposedName = typeof record.displayName === 'string'
                ? record.displayName.trim()
                : typeof record.name === 'string' ? record.name.trim() : '';
              rawDirectives.push({
                spawnInstruction: instruction,
                ...(typeof record.role === 'string' ? { role: record.role.trim() } : {}),
                ...(proposedName ? { displayName: proposedName } : {}),
              });
            }
          }
          if (rawDirectives.length === 0) {
            const single = String(call.arguments.instruction ?? call.arguments.task ?? '').trim();
            if (single) {
              const proposedName = typeof call.arguments.displayName === 'string'
                ? call.arguments.displayName.trim()
                : typeof call.arguments.name === 'string' ? call.arguments.name.trim() : '';
              rawDirectives.push({
                spawnInstruction: single,
                ...(typeof call.arguments.role === 'string' ? { role: call.arguments.role.trim() } : {}),
                ...(proposedName ? { displayName: proposedName } : {}),
              });
            }
          }
          const seen = new Set<string>();
          const directives = rawDirectives.filter((d) => {
            const key = d.spawnInstruction.trim().toLowerCase();
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          }).slice(0, 6);
          if (directives.length === 0) {
            return { toolCallId: call.id, output: 'No sub-agent instructions were provided.', isError: true };
          }
          const settled = this.spawnAsyncHook
            ? await this.spawnAndJoinBatch(directives).then((rows) => rows.map((value) => ({ status: 'fulfilled' as const, value })))
            : await Promise.allSettled(
                directives.map((directive) => this.spawnChild(directive.spawnInstruction, directive.role, directive.displayName)),
              );
          const sections = settled.map((entry, index) => {
            const directive = directives[index];
            const assignedName = entry.status === 'fulfilled' && entry.value.ok ? entry.value.value.displayName : undefined;
            const label = assignedName
              ? (directive.role ? `${assignedName} · ${directive.role}` : assignedName)
              : directive.role ? `${directive.role}: ${directive.spawnInstruction.slice(0, 60)}` : `Sub-agent ${index + 1}`;
            if (entry.status === 'fulfilled' && entry.value.ok) {
              return `### ${label}\n${entry.value.value.output}`;
            }
            const reason = entry.status === 'fulfilled' ? formatErr(entry.value.error) : String(entry.reason);
            return `### ${label} (failed)\n${reason}`;
          });
          const succeeded = settled.filter((entry) => entry.status === 'fulfilled' && entry.value.ok).length;
          return {
            toolCallId: call.id,
            output: `${succeeded}/${directives.length} sub-agents finished.\n\n${sections.join('\n\n---\n\n')}`,
            isError: succeeded === 0,
          };
        },
      });
    }

    const diagBridge =
      this.traceContext && this.diagnosticCollector
        ? createDiagnosticBridge({
            traceContext: this.traceContext,
            collector: this.diagnosticCollector,
            component: 'swarm-worker',
            executionRoute: `${this.traceContext.source ?? 'worker'}:swarm-native`,
          })
        : null;
    diagBridge?.startRun({
      provider: this.runtime.spec.provider,
      model: this.runtime.spec.model,
      toolCount: tools.length,
    });
    const startedAt = Date.now();
    this.emitWorkerSpan('running', startedAt);

    try {
      const modelEntry = findModel(this.runtime.spec.model);
      const result = await runAgent({
        executionMode: 'swarm',
        provider: this.runtime.spec.provider,
        model: this.runtime.spec.model,
        parameters: this.runtime.spec.parameters,
        messages: this.runtime.contextMessages,
        tools,
        ...(modelEntry?.contextWindow ? { contextWindow: modelEntry.contextWindow } : {}),
        branchId: String(this.runtime.taskId),
        context: {
          conversationId: `swarm:${this.runtime.taskId}`,
          traceId: this.traceContext?.traceId,
          parentTraceId: this.traceContext?.parentTraceId ?? undefined,
          runId: this.traceContext?.runId ?? undefined,
          kernelRunId: this.traceContext?.kernelRunId ?? undefined,
          signal,
          emit: (event) => {
            diagBridge?.handleEvent(event);
            this.handleNativeAgentEvent(event);
          },
        },
        maxIterations: this.maxToolCalls + 1,
        maxToolCalls: this.maxToolCalls,
        nativeTools: true,
        signal,
        ...(this.design ? { design: this.design } : {}),
        ...(this.apiKey ? { resolveApiKey: async () => this.apiKey ?? null } : {}),
        ...(this.adapter ? { adapter: this.adapter } : {}),
      });

      this.flushReasoning();
      this.runtime.tokenUsage = result.usage;
      this.emitUsageSnapshot(result.usage);
      // Keep the agent's own transcript so the orchestrator and the UI can show
      // what it actually did, without re-parsing prose.
      for (const invocation of result.toolInvocations) {
        this.runtime.contextMessages.push({
          role: 'assistant',
          content: [{ type: 'text', text: `[tool:${invocation.call.toolName}]` }],
        });
        this.runtime.contextMessages.push({
          role: 'user',
          content: [{ type: 'text', text: `[tool result ${invocation.result.isError ? 'error' : 'ok'}]\n${typeof invocation.result.output === 'string' ? invocation.result.output : JSON.stringify(invocation.result.output)}` }],
        });
      }

      if (!this.setStatus('done')) {
        const isAborted = signal.aborted || this.aborter.signal.aborted;
        diagBridge?.finishRun({ status: isAborted ? 'cancelled' : 'error', stopReason: isAborted ? 'cancelled' : 'error', durationMs: Date.now() - startedAt });
        if (isAborted) {
          return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
        }
        return Err({ kind: 'internal', message: `Agent could not transition from "${this.runtime.status}" to "done".` });
      }

      diagBridge?.finishRun({
        status: 'ok',
        stopReason: result.stopReason,
        iterations: result.iterations,
        durationMs: Date.now() - startedAt,
      });
      this.emitWorkerSpan('ok', startedAt, Date.now());

      // The native runner returns the same structured search results on each
      // tool result. Dropping them left grounded work with no citations at all.
      const nativeCitations: WebSearchResult[] = [];
      for (const invocation of result.toolInvocations) {
        mergeCitations(nativeCitations, citationsFromObservationData({
          searchResults: invocation.result.searchResults,
        }));
      }

      const designArtifacts = this.design
        ? collectWrittenUiArtifacts(result.toolInvocations)
        : [];
      return Ok({
        taskId: this.runtime.taskId,
        agentId: this.runtime.spec.id,
        text: stripAnyToolBlocks(stripSpawnDirective(result.text)),
        tokenUsage: result.usage,
        toolResults: result.toolInvocations.map((invocation) => ({
          toolCallId: invocation.call.id,
          output: invocation.result.output,
          isError: invocation.result.isError,
        })),
        citations: nativeCitations,
        ...(designArtifacts.length > 0 ? { designArtifacts } : {}),
      });
    } catch (error) {
      this.flushReasoning();
      if (signal.aborted) {
        diagBridge?.finishRun({ status: 'cancelled', stopReason: 'cancelled', durationMs: Date.now() - startedAt });
        this.setStatus('cancelled');
        return Err({ kind: 'aborted', runId: (this.traceContext?.runId ?? '') as RunId });
      }
      const normalized = this.captureFailure(error, 'worker.native.execute', 'execute');
      diagBridge?.finishRun({ status: 'error', error, durationMs: Date.now() - startedAt });
      this.emitWorkerSpan('error', startedAt, Date.now());
      this.setStatus('failed');
      if (error && typeof error === 'object' && 'classified' in error && (error as { classified?: import('../types/adapters').ClassifiedError }).classified) {
        return Err({
          kind: 'provider_error',
          classified: (error as { classified: import('../types/adapters').ClassifiedError }).classified,
          normalized,
        });
      }
      if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'CircuitOpenError') {
        const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
        return Err({
          kind: 'provider_error',
          classified: {
            type: 'provider_outage',
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
            ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
            providerId: this.runtime.spec.provider,
          },
          normalized,
        });
      }
      return Err({ kind: 'internal', message: normalized.message, normalized });
    }
  }

  /** Route one tool call through the orchestrator's authorization + leases. */
  private async observe(call: SwarmToolCall): Promise<import('../types/messages').ToolResult> {
    if (!this.toolHook) {
      return { toolCallId: call.id, output: 'This agent was not granted any tools.', isError: true };
    }
    this.setStatus('calling_tool');
    try {
      const observation = await this.toolHook(this.runtime.spec.id, this.runtime.taskId, call);
      this.setStatus('thinking');
      return { toolCallId: call.id, output: observation.summary, isError: !observation.ok };
    } catch (error) {
      this.setStatus('thinking');
      return {
        toolCallId: call.id,
        output: `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }

  private captureFailure(error: unknown, operation: string, stage: string): NormalizedError {
    const capture = captureImmutableMutation(error, {
      component: 'swarm-worker',
      operation,
      stage,
      runId: this.traceContext?.runId ?? null,
      taskId: String(this.runtime.taskId),
      agentId: String(this.runtime.spec.id),
      provider: this.runtime.spec.provider,
      model: this.runtime.spec.model,
      boundaries: [
        { label: 'contextMessages', value: this.runtime.contextMessages },
        { label: 'agent.parameters', value: this.runtime.spec.parameters },
        { label: 'agent.spec', value: this.runtime.spec },
      ],
    });
    const normalized = normalizeError(error, {
      component: 'swarm-worker',
      operation,
      stage,
      details: {
        agentId: String(this.runtime.spec.id),
        taskId: String(this.runtime.taskId),
        provider: this.runtime.spec.provider,
        model: this.runtime.spec.model,
        workerStatus: this.runtime.status,
        activeToolCount: this.activeToolNames.size,
        ...(capture ? { immutable: capture } : {}),
      },
    });
    if (capture && this.traceContext && this.diagnosticCollector) {
      try {
        const category = 'immutable_mutation' as const;
        const message = `Agent run failed: ${normalized.message}`;
        this.diagnosticCollector.record({
          level: 'warn',
          category,
          event: 'immutable.boundary_captured',
          message,
          traceId: this.traceContext.traceId,
          spanId: this.traceContext.spanId,
          parentSpanId: this.traceContext.parentSpanId ?? null,
          runId: this.traceContext.runId ?? null,
          taskId: this.traceContext.taskId ?? this.runtime.taskId,
          conversationId: this.traceContext.conversationId ?? null,
          parentTraceId: this.traceContext.parentTraceId ?? null,
          userId: this.traceContext.userId ?? null,
          source: this.traceContext.source ?? 'worker',
          component: 'swarm-worker',
          operation: 'run.finish',
          provider: this.runtime.spec.provider,
          model: this.runtime.spec.model,
          error: normalized,
          fingerprint: computeFingerprint({
            category,
            component: 'swarm-worker',
            operation: 'run.finish',
            errorName: normalized.name,
            message,
          }),
          metadata: {
            immutable: capture,
            safeState: {
              agentId: String(this.runtime.spec.id),
              taskId: String(this.runtime.taskId),
              workerStatus: this.runtime.status,
              activeToolCount: this.activeToolNames.size,
            },
          },
        });
      } catch {
        // Capture must never replace the original execution error.
      }
    }
    return normalized;
  }

  private async invokeLLM(signal: AbortSignal): Promise<Result<AgentOutputLike, SwarmError>> {
    const modelEntry = findModel(this.runtime.spec.model);
    if (modelEntry?.contextWindow) {
      const fit = await compactTranscriptWithArchive(this.runtime.contextMessages, {
        contextWindow: modelEntry.contextWindow,
        reserveTokens: Math.max(2048, Math.floor(modelEntry.contextWindow * 0.12)),
        sessionId: `swarm:${this.runtime.taskId}`,
        branchId: String(this.runtime.taskId),
        modelKey: `${this.runtime.spec.provider}/${this.runtime.spec.model}`,
        providerId: this.runtime.spec.provider,
        trigger: 'automatic',
        facts: {
          taskPlan: null,
          toolsUsed: [...this.activeToolNames.keys()],
        },
      }).catch(() => null);
      if (fit && (fit.tier === 1 || fit.tier === 2)) {
        this.runtime.contextMessages = fit.messages;
        this.handleNativeAgentEvent({
          type: 'context_compacted',
          tier: fit.tier,
          savedTokens: fit.savedTokens,
          ...(fit.report ? { report: fit.report } : {}),
          ...(fit.archivedEntries ? { archiveEntryIds: fit.archivedEntries.map((entry) => entry.id) } : {}),
        });
      }
    }
    return runAgentLLM({
      provider: this.runtime.spec.provider,
      model: this.runtime.spec.model,
      parameters: this.runtime.spec.parameters,
      messages: this.runtime.contextMessages,
      apiKey: this.apiKey,
      signal,
      priority: this.priority,
      ...(this.fallbackModels && this.fallbackModels.length > 0 ? { fallbackModels: this.fallbackModels } : {}),
      diagnostics: {
        component: 'swarm-worker',
        operation: 'swarm.agent.model_call',
        stage: 'model_call',
        runId: this.traceContext?.runId ?? null,
        taskId: String(this.runtime.taskId),
        agentId: String(this.runtime.spec.id),
      },
      onThinking: (delta) => this.queueReasoning(delta),
      onUsage: (turnUsage) => {
        this.currentTurnUsage = turnUsage;
        this.emitUsageSnapshot(mergeUsage(this.completedTurnsUsage, this.currentTurnUsage));
      },
    });
  }

  private emitWorkerSpan(status: 'running' | 'ok' | 'error' | 'cancelled', startTime: number, endTime?: number): void {
    if (!this.traceContext || !this.diagnosticCollector) return;
    try {
      this.diagnosticCollector.recordSpan({
        spanId: this.traceContext.spanId,
        parentSpanId: this.traceContext.parentSpanId ?? null,
        traceId: this.traceContext.traceId,
        runId: this.traceContext.runId ?? null,
        taskId: this.traceContext.taskId ?? this.runtime.taskId,
        conversationId: this.traceContext.conversationId ?? null,
        parentTraceId: this.traceContext.parentTraceId ?? null,
        kernelRunId: this.traceContext.kernelRunId ?? null,
        userId: this.traceContext.userId ?? null,
        source: this.traceContext.source ?? 'worker',
        kind: 'worker',
        name: 'swarm.agent.execute',
        startTime,
        endTime: endTime ?? null,
        durationMs: endTime !== undefined ? Math.max(0, endTime - startTime) : null,
        status,
        attributes: {
          agentId: this.runtime.spec.id,
          provider: this.runtime.spec.provider,
          model: this.runtime.spec.model,
        },
      });
    } catch {
      // Never throw from worker diagnostics.
    }
  }

  private emitWorkerRecord(
    level: 'info' | 'warn' | 'error',
    category: import('../diagnostics/types').ErrorCategory,
    event: string,
    message: string,
    extra: {
      toolName?: string;
      toolCallId?: string;
      durationMs?: number;
      error?: import('../diagnostics/types').NormalizedError;
    } = {},
  ): void {
    if (!this.traceContext || !this.diagnosticCollector) return;
    try {
      this.diagnosticCollector.record({
        level,
        category,
        event,
        message,
        traceId: this.traceContext.traceId,
        spanId: this.traceContext.spanId,
        parentSpanId: this.traceContext.parentSpanId ?? null,
        runId: this.traceContext.runId ?? null,
        taskId: this.traceContext.taskId ?? this.runtime.taskId,
        conversationId: this.traceContext.conversationId ?? null,
        parentTraceId: this.traceContext.parentTraceId ?? null,
        kernelRunId: this.traceContext.kernelRunId ?? null,
        userId: this.traceContext.userId ?? null,
        source: this.traceContext.source ?? 'worker',
        component: 'swarm-worker',
        operation: event,
        provider: this.runtime.spec.provider,
        model: this.runtime.spec.model,
        executionRoute: `${this.traceContext.source ?? 'worker'}:swarm`,
        ...(extra.toolName ? { toolName: extra.toolName } : {}),
        ...(extra.toolCallId ? { toolCallId: extra.toolCallId } : {}),
        ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
        ...(extra.error ? { error: extra.error } : {}),
      });
    } catch {
      // Never throw from worker diagnostics.
    }
  }
}

interface AgentOutputLike {
  text: string;
  tokenUsage: TokenUsage;
}

function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatErr(error: SwarmError | undefined): string {
  if (!error) return 'unknown error';
  if ('message' in error && typeof error.message === 'string') return `${error.kind}: ${error.message}`;
  return error.kind;
}

/**
 * Tolerant multi-spawn directive parser.
 * Supports:
 *  1. Multi-agent structured block: <<<SPAWN_AGENTS>>> [ { "role": "...", "instruction": "..." } ] <<<END_SPAWN_AGENTS>>>
 *  2. Multiple sentinel blocks: <<<SPAWN role="Architect">>> ... <<<END_SPAWN>>>
 *  3. Standard sentinel blocks: <<<SPAWN>>> ... <<<END_SPAWN>>>
 *  4. Legacy bare JSON: {"spawnInstruction":"..."} or [{"spawnInstruction":"..."}] or {"spawnInstructions":[...]}
 */
export function parseSpawnDirectives(text: string): SpawnDirective[] {
  const directives: SpawnDirective[] = [];

  // 1. Structured multi-agent block: <<<SPAWN_AGENTS>>> ... <<<END_SPAWN_AGENTS>>>
  const agentsBlockRe = new RegExp(`${escapeRegExp(SPAWN_AGENTS_TAG_OPEN)}([\\s\\S]*?)${escapeRegExp(SPAWN_AGENTS_TAG_CLOSE)}`, 'gi');
  let agentsMatch: RegExpExecArray | null;
  while ((agentsMatch = agentsBlockRe.exec(text)) !== null) {
    const blockContent = stripFence(agentsMatch[1]).trim();
    try {
      const parsed = JSON.parse(blockContent) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object') {
            const instr = String((item as { instruction?: unknown; spawnInstruction?: unknown; task?: unknown }).instruction
              || (item as { spawnInstruction?: unknown }).spawnInstruction
              || (item as { task?: unknown }).task || '').trim();
            if (instr.length > 0) {
              const role = typeof (item as { role?: unknown }).role === 'string' ? (item as { role: string }).role.trim() : undefined;
              const proposed = typeof (item as { displayName?: unknown; name?: unknown }).displayName === 'string'
                ? (item as { displayName: string }).displayName.trim()
                : typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : '';
              directives.push({ spawnInstruction: instr, role, ...(proposed ? { displayName: proposed } : {}) });
            }
          }
        }
      }
    } catch {
      if (blockContent.length > 0) {
        directives.push({ spawnInstruction: blockContent });
      }
    }
  }

  // 2. Multiple <<<SPAWN ...>>> ... <<<END_SPAWN>>> blocks (supports optional role attribute: <<<SPAWN role="Researcher">>> or <<<SPAWN:Researcher>>>)
  const spawnTagRe = new RegExp(
    `${escapeRegExp(SPAWN_TAG_OPEN).replace('>>>', '')}(?::([a-zA-Z0-9_ -]+)|\\s+role=["']([^"']+)["'])?\\s*>>>([\\s\\S]*?)${escapeRegExp(SPAWN_TAG_CLOSE)}`,
    'gi',
  );
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = spawnTagRe.exec(text)) !== null) {
    const roleAttr = (tagMatch[1] || tagMatch[2] || '').trim() || undefined;
    let instr = tagMatch[3].trim();
    let finalRole = roleAttr;
    const rolePrefixMatch = instr.match(/^\[([a-zA-Z0-9_ -]{2,30})\]\s*:?\s*([\s\S]*)$/);
    if (rolePrefixMatch) {
      if (!finalRole) finalRole = rolePrefixMatch[1].trim();
      instr = rolePrefixMatch[2].trim();
    }
    if (instr.length > 0) {
      directives.push({ spawnInstruction: instr, role: finalRole });
    }
  }

  // Also check standard basic SPAWN_TAG_OPEN if none captured by the extended regex
  if (directives.length === 0) {
    const basicRe = new RegExp(`${escapeRegExp(SPAWN_TAG_OPEN)}([\\s\\S]*?)${escapeRegExp(SPAWN_TAG_CLOSE)}`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = basicRe.exec(text)) !== null) {
      const instr = m[1].trim();
      if (instr.length > 0) {
        directives.push({ spawnInstruction: instr });
      }
    }
  }

  // 3. Legacy JSON format (single object, array, or object with spawnInstructions)
  if (directives.length === 0) {
    const trimmed = stripFence(text).trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === 'object') {
                const instr = String((item as { spawnInstruction?: unknown; instruction?: unknown; task?: unknown }).spawnInstruction
                  || (item as { instruction?: unknown }).instruction
                  || (item as { task?: unknown }).task || '').trim();
                if (instr.length > 0) {
                  const role = typeof (item as { role?: unknown }).role === 'string' ? (item as { role: string }).role.trim() : undefined;
                  const proposed = typeof (item as { displayName?: unknown; name?: unknown }).displayName === 'string'
                    ? (item as { displayName: string }).displayName.trim()
                    : typeof (item as { name?: unknown }).name === 'string' ? (item as { name: string }).name.trim() : '';
                  directives.push({ spawnInstruction: instr, role, ...(proposed ? { displayName: proposed } : {}) });
                }
              }
            }
          } else if ('spawnInstruction' in parsed && typeof (parsed as { spawnInstruction: unknown }).spawnInstruction === 'string') {
            const instr = (parsed as { spawnInstruction: string }).spawnInstruction.trim();
            if (instr.length > 0) {
              const role = typeof (parsed as { role?: unknown }).role === 'string' ? (parsed as unknown as { role: string }).role.trim() : undefined;
              const proposed = typeof (parsed as { displayName?: unknown }).displayName === 'string'
                ? (parsed as unknown as { displayName: string }).displayName.trim() : '';
              directives.push({ spawnInstruction: instr, role, ...(proposed ? { displayName: proposed } : {}) });
            }
          } else if ('spawnInstructions' in parsed && Array.isArray((parsed as { spawnInstructions: unknown[] }).spawnInstructions)) {
            for (const item of (parsed as { spawnInstructions: unknown[] }).spawnInstructions) {
              if (typeof item === 'string' && item.trim().length > 0) {
                directives.push({ spawnInstruction: item.trim() });
              } else if (item && typeof item === 'object') {
                const instr = String((item as { instruction?: unknown; spawnInstruction?: unknown }).instruction || (item as { spawnInstruction?: unknown }).spawnInstruction || '').trim();
                if (instr.length > 0) {
                  const proposed = typeof (item as { displayName?: unknown }).displayName === 'string' ? (item as { displayName: string }).displayName.trim() : '';
                  directives.push({ spawnInstruction: instr, role: (item as { role?: string }).role, ...(proposed ? { displayName: proposed } : {}) });
                }
              }
            }
          }
        }
      } catch {
        /* fall through */
      }
    }
  }

  return directives;
}

export function parseSpawnDirective(text: string): SpawnDirective | null {
  const directives = parseSpawnDirectives(text);
  return directives.length > 0 ? directives[0] : null;
}

function stripFence(text: string): string {
  const fence = text.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fence ? fence[1] : text;
}

/** Remove all spawn directives globally from text so final answers are pristine. */
export function stripSpawnDirective(text: string): string {
  return text
    .replace(new RegExp(`${escapeRegExp(SPAWN_AGENTS_TAG_OPEN)}[\\s\\S]*?${escapeRegExp(SPAWN_AGENTS_TAG_CLOSE)}`, 'gi'), '')
    .replace(new RegExp(`${escapeRegExp(SPAWN_TAG_OPEN).replace('>>>', '')}[\\s\\S]*?${escapeRegExp(SPAWN_TAG_CLOSE)}`, 'gi'), '')
    .replace(new RegExp(`${escapeRegExp(SPAWN_TAG_OPEN)}[\\s\\S]*?${escapeRegExp(SPAWN_TAG_CLOSE)}`, 'gi'), '')
    .trim();
}

function formatToolLabel(toolName: string): string {
  switch (toolName) {
    case 'web_search': return 'Searching the web';
    case 'web_open': return 'Reading source';
    case 'run_code': return 'Running code';
    case 'run_shell': return 'Running command';
    case 'read_file': return 'Reading file';
    case 'write_file': return 'Writing file';
    case 'edit_file': return 'Editing file';
    case 'list_files': return 'Listing files';
    case 'spawn_subagents': return 'Delegating sub-agents';
    default: return toolName.replace(/[_-]+/g, ' ');
  }
}

function clampText(raw: unknown, max = 64): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Only surface safe, redacted operation descriptors (never raw file contents, secrets, or tokens).
function summarizeToolOperation(toolName: string, args: Record<string, unknown>): string {
  const label = formatToolLabel(toolName);
  let target: string | undefined;
  switch (toolName) {
    case 'web_search':
      target = clampText(args.query, 60);
      break;
    case 'web_open':
      target = clampText(args.url, 60);
      break;
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'list_files':
      target = clampText(args.path ?? args.file, 60);
      break;
    case 'run_code':
      target = clampText(args.language ?? 'sandbox', 24);
      break;
    case 'run_shell':
      target = clampText(typeof args.command === 'string' ? args.command.split(/\s+/)[0] : undefined, 32);
      break;
    default:
      target = clampText(args.query ?? args.path ?? args.name, 48);
      break;
  }
  return target ? `${label}: ${target}` : label;
}

function safeResultError(output: unknown): string {
  if (typeof output === 'string') return clampText(output, 110) ?? 'Tool execution failed';
  if (output && typeof output === 'object') {
    const rec = output as Record<string, unknown>;
    return clampText(rec.error ?? rec.stderr ?? rec.message, 110) ?? 'Tool execution failed';
  }
  return 'Tool execution failed';
}

// Keep import referenced for type continuity across the swarm tool layer.
void uuidv7;
