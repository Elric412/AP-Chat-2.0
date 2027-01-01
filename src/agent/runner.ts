/**
 * Agent Runner — THE unified agentic loop.
 *
 * One bounded think → act → observe loop shared by normal chat AND the swarm:
 *
 *   loop:
 *     1. stream one assistant turn (with REAL tool schemas when nativeTools)
 *     2. collect the model's structured tool calls (or parse fallback blocks)
 *     3. validate → authorize → execute → record → feed results back
 *   until the model stops calling tools or the iteration budget is exhausted.
 *
 * Reliability guarantees enforced HERE (not per tool, not per provider):
 *  - Argument validation/repair happens before dispatch; invalid calls are
 *    reported back to the model with the schema instead of crashing the run.
 *  - Tools marked `requiresApproval` are never executed unless a trusted host
 *    approval hook approves them.
 *  - Per-tool timeouts come from the registry and cancel the underlying work.
 *  - Retries are bounded and only for tools the registry marks retryable AND
 *    idempotent, so a side-effecting call is never replayed blindly.
 *  - Every dispatch produces a redacted ToolInvocationRecord.
 *  - Fallback-protocol scaffolding is stripped from user-visible text.
 */

import type { StreamMessage } from '../adapters/types';
import { getAdapter } from '../adapters/registry';
import { getProviderCircuit } from '../engine/resilience';
import { credentialScope, governorFor } from '../engine/provider-governor';
import { backoffMs, classifyProviderFault } from '../adapters/error-taxonomy';
import { ensureJsonArgumentsString } from '../adapters/tool-call-args';
import { compactTranscriptWithArchive } from './context-manager';
import { emitPluginLifecycleEvent } from '../plugin/runtime';
import { beginModelRequestObservation } from './model-observation';
import type { ToolCall, ToolResult } from '../types/messages';
import type { TokenUsage, FinishReason, ClassifiedError } from '../types/adapters';
import type { ToolDefinition } from '../types/tools';
import { getToolSpec, mayReuseOnResume, rendersToolCallsAsText } from '../tools/registry';
import { findModel } from '../constants/model-registry';
import { calculateCost } from '../engine/cost-calculator';
import { authorizeToolDispatch } from '../execution/tool-authority';
import {
  EMPTY_USAGE,
  contentText,
  mergeUsage,
  toolFailureText,
  toolResultText,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentTool,
  type ToolInvocationRecord,
  type PriorToolInvocation,
} from './types';
import { LearningEngine } from './learning/engine';
import { isStandaloneTemplateCall, parseFallbackToolCall, stripFallbackBlocks } from './fallback';
import { compileProposal, proposalToValidationResult } from './proposal';
import { RecoveryController, classifyFailure } from './recovery';
import type { FailureClass, FailureEvidence, RecoveryDecision, StrategyKind } from './recovery';
import { ExecutionBudget, type ExecutionTelemetry } from './execution-budget';
import { RunStateMachine } from './run-state';
import { AntiLoopDetector, outputSignature, type ToolEffect } from './anti-loop';
import { classifyComplexity } from './task-control/complexity';
import { harnessHooks, harnessEvent } from '../harness/wiring';
import { effectivenessContextFromContract, planScaffoldFor } from '../execution/effectiveness';
import { summarizePayload } from '../diagnostics/redact';
import { toMutableDto } from '../diagnostics/immutable';
import { normalizeError } from '../diagnostics/classify';
import { getToolContract } from '../tools/tool-contract';
import { ToolScheduler, ToolReadCoordinator, type ScheduledToolTask } from '../tools/scheduler';
import { claimNudge, findUnverifiedClaims, unverifiedSuffix } from './verify-claims';
import { StreamingToolCallParser, ToolCallTextGate } from './streaming-tool-parser';
import { normalizeAndValidateToolCall, recordRepairExecutionOutcome, clampToolOutput, callSignature, type RepairContext } from './validate';
import { candidateTableFromDefinitions } from '../tools/capability-resolver';
import { DISCOVERY_TOOL_DEFINITION, DISCOVERY_TOOL_NAME, withheldToolMessage } from '../tools/disclosure';
import { spillToolOutput } from '../tools/spill';
import { uuidv7 } from '../lib/uuid';
import { parsePlanSteps, type PlanStep } from '../types/plan';
import { GymEnvironment } from './gym/environment';
import { classifyToolCall } from './gym/actions';
import { collectWrittenUiArtifacts, renderDesignVerificationNudge } from '../design-systems/verify';
import { verifyDesignArtifactsWithRender } from '../design-systems/render';
import type { DesignVerificationReport } from '../types/design-systems';
import { isFailoverWorthy, WatchdogRing } from './topology/watchdog';
import type { RoleModel, WatchdogHandoff } from './topology/types';
import { formatSteeringContext, type TurnBoundary } from '../session/steering';

function hookScope(req: AgentRunRequest): { sessionId: string; tenantId: string; workspaceId: string; runId: string } {
  const sessionId = req.context.conversationId ?? 'unknown-session';
  const runId = req.context.runId ?? req.context.kernelRunId ?? sessionId;
  return { sessionId, tenantId: req.context.tenantId ?? 'local', workspaceId: req.context.workspaceId ?? 'local', runId };
}

async function dispatchRunnerHook(req: AgentRunRequest, name: Parameters<typeof harnessEvent>[0], detail?: Record<string, string | number | boolean>): Promise<boolean> {
  const scope = hookScope(req);
  const outcome = await harnessHooks().dispatch(harnessEvent(name, scope.sessionId, scope.tenantId, scope.workspaceId, { provider: req.provider, model: req.model }, scope.runId, {
    taskId: req.taskId ?? undefined,
    agentId: req.agentId ?? undefined,
    detail,
  }), req.signal);
  return outcome.decision !== 'deny' && outcome.decision !== 'request_approval';
}

/**
 * Guidance for a call to a tool this run was not offered.
 *
 * The old message was "Only call tools from the provided list", which tells the
 * model it was wrong without telling it what to do instead — and a weaker model
 * would often repeat the same name. Naming the closest available tools is
 * deterministic (shared name tokens and a shared prefix), so it cannot invent a
 * tool either.
 */
export function unknownToolMessage(requested: string, tools: readonly AgentTool[]): string {
  const available = tools.map((tool) => tool.definition.name);
  const score = (candidate: string): number => {
    const left = requested.toLowerCase();
    const right = candidate.toLowerCase();
    const rightTokens = new Set(right.split(/[^a-z0-9]+/).filter(Boolean));
    let total = 0;
    for (const token of left.split(/[^a-z0-9]+/).filter(Boolean)) {
      if (rightTokens.has(token)) total += 2;
    }
    if (left.includes(right) || right.includes(left)) total += 2;
    let prefix = 0;
    while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix += 1;
    if (prefix >= 3) total += 1;
    return total;
  };
  const ranked = available
    .map((name) => ({ name, value: score(name) }))
    .filter((entry) => entry.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 3)
    .map((entry) => entry.name);
  return [
    `Unknown tool "${requested}". Nothing was executed.`,
    ranked.length > 0
      ? `Closest available tools: ${ranked.join(', ')}. Call one of them if it does what you meant.`
      : 'No available tool is similar; use one from the list below instead of repeating this name.',
    `Available tools: ${available.slice(0, 20).join(', ') || '(none)'}.`,
  ].join('\n');
}

class AgentAbort extends Error {
  constructor() { super('Agent run aborted'); this.name = 'AgentAbort'; }
}

class ProviderStreamError extends Error {
  public readonly status?: number;
  public readonly retryAfterMs?: number;
  public readonly retryable?: boolean;
  public readonly errorType?: ClassifiedError['type'];
  public readonly classified: ClassifiedError;

  constructor(classified: ClassifiedError) {
    super(classified.message || 'Provider stream error');
    this.name = 'ProviderStreamError';
    this.status = classified.httpStatus;
    this.retryAfterMs = classified.retryAfterMs;
    this.retryable = classified.retryable;
    this.errorType = classified.type;
    this.classified = classified;
  }
}

function isCircuitOpenErr(err: unknown): err is Error & { retryAfterMs?: number } {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'CircuitOpenError');
}

/**
 * Telemetry carried by a run that ended without a result object (Stop, or an
 * unrecoverable failure). The host gets the same numbers a completed run
 * returns, instead of losing them with the error.
 */
export function telemetryOfRunError(error: unknown): ExecutionTelemetry | null {
  if (!error || typeof error !== 'object' || !('telemetry' in error)) return null;
  return (error as { telemetry?: ExecutionTelemetry }).telemetry ?? null;
}

/** Fallback ceiling when a registry spec declares no timeout. */
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
/** Consecutive turns that produce nothing before the run stops and answers. */
const MAX_FAILING_TURNS = 3;
/** Failed calls since the last success before the run stops. */
const MAX_FAILED_CALLS = 6;
/** How long a timed-out tool gets to observe the abort and settle. */
const ABORT_GRACE_MS = 2_000;
const NON_RETRYABLE_TOOL_FAILURES: ReadonlySet<FailureClass> = new Set<FailureClass>([
  'PERMISSION_DENIED',
  'AUTHENTICATION_ERROR',
  'SCHEMA_ERROR',
  'MISSING_ARGUMENT',
  'SEMANTIC_ARGUMENT_ERROR',
  'WRONG_TOOL',
  'PRECONDITION_MISSING',
  'CAPABILITY_MISSING',
  'RESOURCE_LIMIT',
  'FORMAT_ERROR',
  'SECURITY_OR_INJECTION_SUSPECTED',
]);
/**
 * How long one provider attempt may go without a single stream event.
 *
 * A provider can accept a request and then send nothing at all — no token, no
 * error, no close. Without this ceiling the run waits for the lifecycle's idle
 * kill (five minutes for Agent runs), which fails the whole plan and discards
 * the work. The watchdog only covers this when a failover ring is configured,
 * and server runs configure none, so every attempt is bounded here instead.
 */
const TURN_STALL_MS = 120_000;
/** Reasoning models legitimately emit nothing while they think. */
const THINKING_TURN_STALL_MS = 300_000;

/**
 * Total time one turn may spend waiting between provider attempts. The old
 * retry made two attempts 800 ms and 2 s apart, so a per-minute rate limit
 * (Gemini: "retry in 23.4s") was a hard failure. A turn now keeps retrying
 * retryable faults inside this window and surfaces the wait to the UI.
 */
const TURN_RETRY_WINDOW_MS = 120_000;

async function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new AgentAbort();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AgentAbort());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function summarizeToolArgs(args: unknown): { chars: number; hash: string; excerpt: string } {
  try {
    return summarizePayload(JSON.stringify(args ?? {}));
  } catch {
    return summarizePayload(String(args ?? ''));
  }
}

function toObservationUsage(usage: TokenUsage | null, finishReason: FinishReason | null): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  finishReason: string | null;
} | null {
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: typeof usage.cachedTokens === 'number' ? usage.cachedTokens : null,
    finishReason: finishReason ?? null,
  };
}

/** Map runner fault kinds to provider-failure observation kinds. */
function observerFailureKind(faultKind: string): string {
  switch (faultKind) {
    case 'context_overflow':
      return 'context_length';
    case 'rate_limited':
      return 'rate_limit';
    case 'quota_exhausted':
      return 'insufficient_credits';
    case 'safety_block':
      return 'safety';
    case 'overloaded':
    case 'timeout':
    case 'network':
      return 'transient_server';
    case 'auth':
      return 'auth';
    case 'bad_request':
      return 'bad_request';
    default:
      return 'unknown';
  }
}

/** Stream a single assistant turn, emitting deltas and collecting tool calls. */
async function streamTurn(
  req: AgentRunRequest,
  messages: StreamMessage[],
  toolsForWire: Record<string, unknown>[],
  /** This model has shown it puts calls in prose; read them out of the text. */
  inlineTextCalls: boolean,
  attachments?: AgentRunRequest['attachments'],
  onActivity?: () => void,
  toolChoice: 'auto' | 'none' = 'auto',
  turnIndex = 0,
): Promise<{
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  /** Opaque provider content to replay on this assistant turn. */
  providerBlocks: import('../types/adapters').ProviderBlock[];
  usage: TokenUsage | null;
  /** Why the provider stopped this turn, when it reported a reason. */
  finishReason: FinishReason | null;
  /** Fallback-protocol call completed mid-stream, before the turn ended. */
  earlyFallbackCall?: ToolCall;
}> {
  const observation = beginModelRequestObservation(req.context.observation, {
    providerId: req.provider,
    modelId: req.model,
    turnIndex,
  });
  const apiKey = req.resolveApiKey
    ? await req.resolveApiKey()
    : typeof window !== 'undefined'
      ? await (await import('../vault/vault-manager')).getDecryptedKey(req.provider)
      : null;
  if (!apiKey && req.provider !== 'ollama' && req.provider !== 'google') {
    observation?.fail({ phase: 'pre_dispatch', kind: 'auth', message: `No API key available for ${req.provider}.`, uncertain: false });
    throw new Error(`No API key available for ${req.provider}. Unlock the vault and add a key.`);
  }

  const adapter = req.adapter ?? getAdapter(req.provider);
  // Scoped per credential: one tenant's bad key must not open a breaker for
  // everyone else on the same provider.
  const scope = credentialScope(req.provider, apiKey ?? '');
  const circuit = getProviderCircuit(scope);
  // Shared with every other call spending this credential (swarm nodes, the
  // research writer): AIMD adapts concurrency instead of stampeding.
  const governor = governorFor(scope);
  const modelGate = await dispatchRunnerHook(req, 'model.before_request');
  if (!modelGate) {
    observation?.fail({ phase: 'pre_dispatch', kind: null, message: 'Blocked by a lifecycle hook before the model request.', uncertain: false });
    throw new Error('Blocked by a lifecycle hook before the model request.');
  }

  let text = '';
  let thinking = '';
  let usage: TokenUsage | null = null;
  let finishReason: FinishReason | null = null;
  const toolCalls: ToolCall[] = [];
  /** Opaque provider content (e.g. Anthropic thinking) for this assistant turn. */
  const providerBlocks: import('../types/adapters').ProviderBlock[] = [];
  // Native providers stream structured calls; the fallback path has to parse
  // them out of text, so it uses the incremental parser to start early. It also
  // runs for a native provider that renders calls as text (Ollama templates),
  // where stopping at the closing tag saves the rest of the generation.
  // Native calls are the contract. Text parsing is active for a text-protocol
  // model, for a model whose family renders templates as text, and for a
  // native model actually observed rendering a call. The decision follows the
  // model, not the router that happens to serve it.
  const readInlineCalls = toolChoice !== 'none' && (
    !req.nativeTools
    || inlineTextCalls
    || rendersToolCallsAsText(req.provider, req.model)
  );
  const fallbackParser = readInlineCalls ? new StreamingToolCallParser() : null;
  const textGate = req.tools.length > 0 && toolChoice !== 'none' ? new ToolCallTextGate() : null;
  const assemblingCalls = new Map<string, { name: string; chars: number }>();
  let earlyFallbackCall: ToolCall | null = null;
  let emittedCitation = false;
  const turnStart = Date.now();

  const thinkingEnabled =
    (req.parameters as { thinkingEnabled?: boolean } | undefined)?.thinkingEnabled === true;
  const stallMs = thinkingEnabled
    ? Math.max(req.turnStallMs ?? TURN_STALL_MS, THINKING_TURN_STALL_MS)
    : (req.turnStallMs ?? TURN_STALL_MS);

  let finalAttemptStart = turnStart;
  const runAttempts = async (): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    let stalled = false;
    let streamStarted = false;
    const attemptStart = Date.now();
    finalAttemptStart = attemptStart;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    // The attempt gets its own signal so a stall can cancel this request
    // without cancelling the run: the loop decides whether to retry or to keep
    // what already streamed.
    const attemptController = new AbortController();
    const forwardAbort = () => attemptController.abort(req.signal.reason);
    if (req.signal.aborted) attemptController.abort(req.signal.reason);
    else req.signal.addEventListener('abort', forwardAbort, { once: true });
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        attemptController.abort(new DOMException('Provider stream stalled', 'TimeoutError'));
      }, stallMs);
    };
    armStall();

    req.context.emit({
      type: 'model_stage',
      stage: 'request_start',
      turnIndex,
      provider: req.provider,
      model: req.model,
      attempt: attempt + 1,
      messageCount: messages.length,
      toolCount: toolsForWire.length,
    });

    try {
      const release = await governor.acquire(req.signal);
      try {
        // Provider request DTO: the agent transcript/tool schemas can be shared
        // with frozen domain snapshots. The adapter owns a mutable copy so a
        // provider SDK can normalize its request without touching AP-Chat state.
        const requestDto = toMutableDto({
          messages,
          parameters: req.parameters,
          ...(toolsForWire.length > 0 ? { tools: toolsForWire } : {}),
          ...((attachments?.length ?? 0) > 0 ? { attachments } : {}),
        });
        observation?.dispatch({
          messages: requestDto.messages as unknown as readonly { readonly role: string; readonly content?: unknown }[],
          ...(toolsForWire.length > 0 ? { tools: toolsForWire } : {}),
          attempt,
        });
        const gen = adapter.stream(apiKey ?? '', {
          model: req.model,
          messages: requestDto.messages,
          parameters: requestDto.parameters,
          signal: attemptController.signal,
          webSearchEnabled: req.webSearchEnabled ?? false,
          attachments: requestDto.attachments ?? attachments,
          ...(requestDto.tools && requestDto.tools.length > 0 ? { tools: requestDto.tools } : {}),
          ...(toolChoice === 'none' ? { toolChoice: 'none' as const } : {}),
        });
        streamLoop: for await (const ev of gen) {
          if (req.signal.aborted) throw new AgentAbort();
          if (!streamStarted) {
            streamStarted = true;
            req.context.emit({
              type: 'model_stage',
              stage: 'stream_start',
              turnIndex,
              provider: req.provider,
              model: req.model,
              attempt: attempt + 1,
            });
          }
          // Any event, including a keep-alive, is evidence the request is alive.
          armStall();
          switch (ev.type) {
            case 'delta_text':
              if (ev.content) {
                text += ev.content;
                const visible = textGate ? textGate.push(ev.content) : ev.content;
                if (visible) req.context.emit({ type: 'text_delta', text: visible });
                const completed = fallbackParser?.push(ev.content) ?? [];
                const first = completed.find((call) =>
                  req.tools.some((tool) => tool.definition.name === call.toolName));
                if (first) {
                  earlyFallbackCall = {
                    id: uuidv7(),
                    toolName: first.toolName,
                    arguments: first.arguments,
                    rawArguments: first.rawArguments,
                    status: 'pending_approval',
                  };
                  // The arguments are closed; stop generating and act on them
                  // instead of waiting for a sentinel the model may never emit.
                  break streamLoop;
                }
              }
              break;
            case 'provider_block':
              if (ev.providerBlock) providerBlocks.push(ev.providerBlock);
              break;
            case 'delta_thinking':
              if (ev.content) {
                thinking += ev.content;
                req.context.emit({ type: 'thinking_delta', text: ev.content });
              }
              break;
            case 'tool_call_delta':
              // Arguments arrive in fragments. Report structured assembly
              // progress once per call (and when the tool name arrives), never
              // as assistant prose and never by executing partial JSON.
              if (ev.toolCall && toolChoice !== 'none') {
                const index = typeof ev.toolCall.index === 'number' ? ev.toolCall.index : 0;
                const id = typeof ev.toolCall.id === 'string' && ev.toolCall.id.trim()
                  ? ev.toolCall.id.trim()
                  : `pending:${index}`;
                const deltaLength = typeof ev.toolCall.argumentsDelta === 'string' ? ev.toolCall.argumentsDelta.length : 0;
                const name = ev.toolCall.toolName ?? '';
                const seen = assemblingCalls.get(id);
                if (!seen || (name && seen.name !== name && seen.name === '')) {
                  const chars = (seen?.chars ?? 0) + deltaLength;
                  assemblingCalls.set(id, { name: name || seen?.name || 'tool', chars });
                  req.context.emit({
                    type: 'tool_call_assembling',
                    callId: id,
                    toolName: name || 'tool',
                    argumentsChars: chars,
                    ...(typeof ev.toolCall.index === 'number' ? { index: ev.toolCall.index } : {}),
                  });
                }
              }
              break;
            case 'tool_call':
              if (ev.toolCall && toolChoice !== 'none') {
                assemblingCalls.delete(typeof ev.toolCall.id === 'string' ? ev.toolCall.id : `pending:0`);
                const call: ToolCall = {
                  // `??` does not catch an empty id, which some compatible
                  // providers send; an empty id cannot be paired with its result.
                  id: typeof ev.toolCall.id === 'string' && ev.toolCall.id.trim()
                    ? ev.toolCall.id
                    : `call_${toolCalls.length}_${Date.now()}`,
                  toolName: ev.toolCall.toolName ?? 'unknown',
                  arguments: ev.toolCall.arguments ?? {},
                  // Provider protocol state must survive the loop verbatim. Gemini
                  // refuses to replay a functionCall without its thoughtSignature.
                  ...(ev.toolCall.rawArguments !== undefined ? { rawArguments: ev.toolCall.rawArguments } : {}),
                  ...(ev.toolCall.thoughtSignature ? { thoughtSignature: ev.toolCall.thoughtSignature } : {}),
                  status: 'executing',
                };
                toolCalls.push(call);
                req.context.emit({
                  type: 'tool_stage',
                  stage: 'detected',
                  turnIndex,
                  callId: call.id,
                  toolName: call.toolName,
                  rawToolName: ev.toolCall.toolName,
                  argsSummary: summarizeToolArgs(call.arguments),
                  protocol: 'native',
                });
              }
              break;
            case 'citation':
              if (ev.citation) {
                emittedCitation = true;
                req.context.emit({
                  type: 'citation',
                  citation: {
                    title: ev.citation.title ?? '',
                    url: ev.citation.url ?? '',
                    snippet: ev.citation.snippet ?? '',
                    source: ev.citation.source ?? '',
                    fetchedAt: ev.citation.fetchedAt ?? Date.now(),
                  },
                });
              }
              break;
            case 'usage':
              if (ev.usage) {
                usage = usage ? mergeUsage(usage, ev.usage) : ev.usage;
                req.context.emit({ type: 'usage', usage });
              }
              break;
            case 'message_end':
              if (ev.finishReason) finishReason = ev.finishReason;
              break;
            case 'error':
              if (ev.error) throw new ProviderStreamError(ev.error);
              break;
            default:
              break;
          }
          onActivity?.();
        }
      governor.onSuccess();
      void dispatchRunnerHook(req, 'model.after_response', { durationMs: Date.now() - turnStart, chars: text.length }).catch(() => undefined);
      } finally {
        release();
      }
      break;
    } catch (err) {
      const emittedCommitOutput =
        text.length > 0 || toolCalls.length > 0 || emittedCitation;
      const emittedAnyOutput = emittedCommitOutput || thinking.length > 0;
      // A stall is reported as itself, not as the generic abort error the
      // provider adapter raises when its signal fires.
      const failure = stalled && !req.signal.aborted
        ? new Error(`Provider stream timed out after ${Math.round(stallMs / 1000)}s with no output`)
        : err;
      const message = failure instanceof Error ? failure.message : String(failure);
      const status = (failure as { status?: number; httpStatus?: number } | null)?.status
        ?? (failure as { httpStatus?: number } | null)?.httpStatus;
      const baseFault = classifyProviderFault({ status, message });
      const explicitRetryable = (failure as { retryable?: unknown } | null)?.retryable;
      const explicitRetryAfterMs = (failure as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      const fault = {
        ...baseFault,
        ...(explicitRetryable === false ? { retryable: false } : {}),
        ...(typeof explicitRetryAfterMs === 'number' && baseFault.retryAfterMs === undefined
          ? { retryAfterMs: explicitRetryAfterMs }
          : {}),
      };
      if (fault.kind === 'rate_limited') governor.onRateLimited(fault.retryAfterMs);
      const attemptElapsedMs = Date.now() - attemptStart;
      // Measure total turn wall time (including attempt stalls), not only backoff sleep,
      // so a 300s timeout never chains into a 1000s+ retry cascade.
      const remaining = TURN_RETRY_WINDOW_MS - (Date.now() - turnStart);
      const preferFailover = req.watchdog?.enabled === true
        && (fault.kind === 'rate_limited' || fault.kind === 'overloaded' || fault.kind === 'timeout');
      // A full stream stall (>= 30s) is not a transient blip; fail or fail over instead of re-waiting.
      const nonTransientTimeout = (stalled || fault.kind === 'timeout') && attemptElapsedMs >= 30_000;
      // Allow one bounded retry when a slow attempt drops with a transient upstream/network error before committing visible output.
      const allowSlowTransientRetry =
        attempt === 0
        && !emittedCommitOutput
        && (fault.kind === 'overloaded' || fault.kind === 'network')
        && !stalled;
      if (stalled && emittedAnyOutput && !req.signal.aborted) {
        req.context.emit({ type: 'turn_stalled', attempt: attempt + 1, stallMs, partial: true });
        break;
      }
      if (!fault.retryable || preferFailover || nonTransientTimeout || emittedCommitOutput || req.signal.aborted || (remaining <= 0 && !allowSlowTransientRetry)) {
        void dispatchRunnerHook(req, 'model.request_failed', { durationMs: attemptElapsedMs }).catch(() => undefined);
        req.context.emit({
          type: 'model_stage',
          stage: 'request_failed',
          turnIndex,
          provider: req.provider,
          model: req.model,
          attempt: attempt + 1,
          durationMs: attemptElapsedMs,
          httpStatus: status,
          error: message,
        });
        observation?.fail({
          phase: 'provider',
          kind: observerFailureKind(fault.kind),
          message,
          uncertain: ['network', 'timeout', 'unknown', 'overloaded'].includes(fault.kind),
        });
        throw failure;
      }
      if (stalled) {
        req.context.emit({ type: 'turn_stalled', attempt: attempt + 1, stallMs, partial: false });
      }
      const retryBudgetMs = remaining > 0 ? remaining : 5_000;
      const waitMs = Math.min(backoffMs(attempt, fault), retryBudgetMs);
      if (emittedAnyOutput) {
        thinking = '';
      }
      req.context.emit({ type: 'provider_retry', attempt: attempt + 1, waitMs, kind: fault.kind });
      req.context.emit({
        type: 'model_stage',
        stage: 'retry_scheduled',
        turnIndex,
        provider: req.provider,
        model: req.model,
        attempt: attempt + 1,
        durationMs: waitMs,
      });
      usage = null;
      finishReason = null;
      providerBlocks.length = 0;
      await waitAbortable(waitMs, req.signal);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      req.signal.removeEventListener('abort', forwardAbort);
    }
  }
  };

  // Wrap the whole turn (not each retry) so transient retries never trip the breaker mid-turn.
  let circuitWaits = 0;
  for (;;) {
    try {
      await circuit.execute(runAttempts);
      break;
    } catch (err) {
      if (!isCircuitOpenErr(err) || req.watchdog?.enabled === true || req.signal.aborted || circuitWaits >= 1) {
        observation?.fail({ phase: 'provider', kind: null, message: err instanceof Error ? err.message : String(err), uncertain: true });
        throw err;
      }
      const remaining = TURN_RETRY_WINDOW_MS - (Date.now() - turnStart);
      const cooldownMs = Math.max(50, (typeof err.retryAfterMs === 'number' ? err.retryAfterMs : 20_000) + 50);
      if (cooldownMs > remaining) {
        observation?.fail({ phase: 'provider', kind: 'transient_server', message: err instanceof Error ? err.message : String(err), uncertain: true });
        throw err;
      }
      circuitWaits += 1;
      req.context.emit({ type: 'provider_retry', attempt: 1, waitMs: cooldownMs, kind: 'overloaded' });
      req.context.emit({
        type: 'model_stage',
        stage: 'retry_scheduled',
        turnIndex,
        provider: req.provider,
        model: req.model,
        attempt: 1,
        durationMs: cooldownMs,
      });
      await waitAbortable(cooldownMs, req.signal);
    }
  }

  // Release the harmless tail (a partial tag that turned out to be prose) but
  // never an unfinished call body.
  const visibleTail = textGate?.finish() ?? '';
  if (visibleTail) req.context.emit({ type: 'text_delta', text: visibleTail });

  req.context.emit({
    type: 'model_stage',
    stage: 'stream_end',
    turnIndex,
    provider: req.provider,
    model: req.model,
    durationMs: Date.now() - finalAttemptStart,
    finishReason,
    usage,
  });
  observation?.respond({ usage: toObservationUsage(usage, finishReason) });

  return {
    text,
    thinking,
    toolCalls,
    providerBlocks,
    usage,
    finishReason,
    earlyFallbackCall: earlyFallbackCall ?? undefined,
  };
}

interface CallOutcome {
  result: ToolResult;
  record: ToolInvocationRecord;
}

/** The last failed call this turn, with the evidence recovery classifies. */
interface TurnFailure {
  toolName: string;
  args: Record<string, unknown>;
  evidence: FailureEvidence;
}

type PreparedCall =
  | { kind: 'invalid'; call: ToolCall; text: string; summary: string; errorDetail: string }
  | { kind: 'reuse'; call: ToolCall; result: ToolResult; sig: string; fromResume: boolean }
  | { kind: 'refused'; call: ToolCall; result: ToolResult; category: 'validation' | 'budget'; summary: string; sig?: string }
  | { kind: 'dispatch'; call: ToolCall; tool: AgentTool | undefined; priorCount: number; sig: string; repairContext?: RepairContext | null; validationNotes?: readonly string[] };

function truncateWords(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > Math.floor(max * 0.5) ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function summarizeOutput(result: ToolResult): string {
  const text = clampToolOutput(toolResultText(result), 500).replace(/\s+/g, ' ').trim();
  return text || '(empty tool result)';
}

function formatSummarySnippet(result: ToolResult): string {
  const raw = toolResultText(result).trim();
  if (!raw) return '(empty tool result)';
  if (result.isError) {
    const stripped = raw
      .replace(/^\[tool_validation_error[^\]]*\]\s*/i, '')
      .split(/\n\s*Expected schema for\s+"/)[0]
      .replace(/Please correct your arguments and call the tool again[\s\S]*$/i, '')
      .trim();
    return truncateWords(stripped || raw, 160);
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (typeof parsed.path === 'string' && ('bytes' in parsed || 'lines' in parsed || 'created' in parsed || 'updated' in parsed)) {
        const verb = parsed.updated === true ? 'updated' : 'wrote';
        const linesInfo = typeof parsed.lines === 'number' ? ` (${parsed.lines} lines)` : '';
        return `${verb} ${parsed.path}${linesInfo}`;
      }
      if (typeof parsed.path === 'string' && ('applied' in parsed || 'editsApplied' in parsed)) {
        return `edited ${parsed.path}`;
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return truncateWords(parsed.message, 160);
      }
    } catch {
      // Fall through to plain-text formatting when output is not JSON.
    }
  }
  return truncateWords(raw, 160);
}

/** Files a structured or PTC tool result reports changing. */
function changedFilesFromResult(result: ToolResult): string[] {
  const output = result.output;
  if (typeof output === 'string') {
    const match = /<changed_files>\n([\s\S]*?)\n<\/changed_files>/.exec(output);
    if (!match) return [];
    return match[1].split('\n').map((line) => line.trim()).filter(Boolean);
  }
  if (!output || typeof output !== 'object') return [];
  const files = (output as { changedFiles?: unknown }).changedFiles;
  return Array.isArray(files) ? files.filter((file): file is string => typeof file === 'string') : [];
}

/** Argument keys that name a path, so a mutation can be tied to what it changed. */
const PATH_ARGUMENT_KEYS = ['path', 'file_path', 'filepath', 'file', 'target', 'files', 'paths'] as const;

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** Paths named by a call's arguments; empty when the call names none. */
function pathsFromArguments(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const found: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) found.push(normalizePath(value));
  };
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = args[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object') add((item as { path?: unknown }).path);
        else add(item);
      }
    } else {
      add(value);
    }
  }
  return [...new Set(found)];
}

/** True when two paths are the same file or one contains the other. */
function pathsOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** Structured result payload, when a tool returned an object. Prose is never parsed for "exact" counts. */
function structuredResultObject(result: ToolResult): Record<string, unknown> | null {
  const output = result.output;
  if (output && typeof output === 'object' && !Array.isArray(output)) return output as Record<string, unknown>;
  return null;
}

/**
 * Collect compaction-safe facts from a finished call: shell task ids, read
 * continuation offsets/revisions, spill ids. Ids and numbers only — never
 * command text, file content, or arguments. Exact counts come only from
 * structured payloads; output prose is never guessed at.
 */
export function collectCompactionFacts(
  call: ToolCall,
  result: ToolResult,
  rawText: string,
  into: { shellTaskIds: Set<string>; readStateByPath: Map<string, string>; spillRefs: Set<string> },
): void {
  if (!result.isError) {
    const obj = structuredResultObject(result);
    if (call.toolName === 'run_shell_background' && obj && typeof obj.taskId === 'string' && obj.taskId) {
      into.shellTaskIds.add(obj.taskId);
    }
    if ((call.toolName === 'read_file' || call.toolName === 'view_file') && obj && typeof obj.path === 'string') {
      const next = typeof obj.nextOffset === 'number' ? obj.nextOffset : null;
      const rev = typeof obj.revision === 'string' && obj.revision ? obj.revision : null;
      const label = `${obj.path}@${next ?? 'end'}${rev ? `#${rev}` : ''}`;
      into.readStateByPath.set(obj.path, label);
    }
    // view_file reports continuation in prose; the only exact continuation
    // is the "Call view_file with offset=N" footer, so read that token only.
    if (call.toolName === 'view_file' && !obj) {
      const m = /Call view_file with offset=(\d+)/.exec(rawText);
      const pathArg = typeof call.arguments?.path === 'string' ? call.arguments.path : null;
      if (m && pathArg) into.readStateByPath.set(pathArg, `${pathArg}@${m[1]}`);
    }
  }
  for (const m of rawText.matchAll(/\[spilled: ([^,\]]+),/g)) {
    if (m[1]) into.spillRefs.add(m[1]);
  }
}

async function approvalDecision(
  tool: AgentTool,
  call: ToolCall,
  req: AgentRunRequest,
): Promise<{ approved: boolean; reason: string }> {
  const reason = getToolSpec(tool.definition.name)?.approvalReason
    ?? `Tool "${call.toolName}" can have consequential side effects.`;
  if (!req.requestApproval) {
    return {
      approved: false,
      reason: `${reason} No approval channel is available for this run, so the tool was NOT executed.`,
    };
  }
  req.context.emit({ type: 'tool_approval_required', call, reason });
  try {
    const approved = await req.requestApproval({ call, reason, timeoutMs: 300_000 });
    return {
      approved: approved === true,
      reason: approved === true ? reason : `${reason} The user denied this tool call, so it was NOT executed.`,
    };
  } catch (error) {
    return {
      approved: false,
      reason: `${reason} Approval failed (${error instanceof Error ? error.message : String(error)}), so the tool was NOT executed.`,
    };
  }
}

/** Run one tool call with approval, timeout, bounded retry, and recording. */
async function executeCall(
  tool: AgentTool | undefined,
  call: ToolCall,
  req: AgentRunRequest,
  turnIndex = 0,
): Promise<CallOutcome> {
  const startedAt = Date.now();
  const protocol = req.nativeTools ? 'native' as const : 'text' as const;
  const baseRecord: ToolInvocationRecord = {
    invocationId: call.id,
    toolName: call.toolName,
    taskId: req.taskId ?? null,
    agentId: req.agentId ?? null,
    startedAt,
    finishedAt: startedAt,
    durationMs: 0,
    status: 'error',
    attempts: 0,
    outputSummary: '',
  };

  const finish = (
    result: ToolResult,
    patch: Partial<ToolInvocationRecord>,
  ): CallOutcome => {
    const finishedAt = Date.now();
    return {
      result,
      record: {
        ...baseRecord,
        ...patch,
        finishedAt,
        durationMs: finishedAt - startedAt,
        outputSummary: summarizeOutput(result),
      },
    };
  };

  if (!tool) {
    const result: ToolResult = {
      toolCallId: call.id,
      output: unknownToolMessage(call.toolName, req.tools),
      isError: true,
    };
    req.context.emit({
      type: 'tool_stage',
      stage: 'failed',
      turnIndex,
      callId: call.id,
      toolName: call.toolName,
      isError: true,
      failureClass: 'WRONG_TOOL',
      error: `Unknown tool "${call.toolName}".`,
      protocol,
      durationMs: 0,
    });
    return finish(result, { status: 'error', errorCategory: 'unknown_tool' });
  }
  if (req.signal.aborted) {
    return finish(
      { toolCallId: call.id, output: 'Aborted before execution.', isError: true },
      { status: 'cancelled', errorCategory: 'cancelled' },
    );
  }

  // Final dispatch authorization: the execution contract is the upper bound and
  // the profile may only narrow it. Approval never substitutes for this check.
  const dispatchAuth = authorizeToolDispatch({
    contract: req.executionContract,
    profile: req.effectiveProfile,
    toolName: call.toolName,
    spec: getToolSpec(tool.definition.name),
  });
  if (!dispatchAuth.allowed) {
    req.context.emit({
      type: 'tool_stage',
      stage: 'authorized',
      turnIndex,
      callId: call.id,
      toolName: call.toolName,
      isError: true,
      reason: dispatchAuth.reason,
      failureClass: 'PERMISSION_DENIED',
      error: dispatchAuth.reason,
      protocol,
    });
    req.context.emit({
      type: 'tool_stage',
      stage: 'failed',
      turnIndex,
      callId: call.id,
      toolName: call.toolName,
      isError: true,
      failureClass: 'PERMISSION_DENIED',
      error: dispatchAuth.reason,
      protocol,
      durationMs: Date.now() - startedAt,
    });
    return finish(
      { toolCallId: call.id, output: dispatchAuth.reason, isError: true },
      { status: 'denied', errorCategory: 'policy' },
    );
  }

  // ── Approval boundary ─────────────────────────────────────────────
  let approvalReason: string | null = null;
  const contractRequiresApproval = !!req.executionContract?.capabilities.requireApproval?.includes(tool.definition.name);
  if (tool.definition.requiresApproval || contractRequiresApproval) {
    const decision = await approvalDecision(tool, call, req);
    req.context.emit({
      type: 'tool_stage',
      stage: 'authorized',
      turnIndex,
      callId: call.id,
      toolName: call.toolName,
      isError: !decision.approved,
      reason: decision.reason,
      ...(decision.approved ? {} : { failureClass: 'PERMISSION_DENIED' as const, error: decision.reason }),
      protocol,
    });
    if (!decision.approved) {
      req.context.emit({
        type: 'tool_stage',
        stage: 'failed',
        turnIndex,
        callId: call.id,
        toolName: call.toolName,
        isError: true,
        failureClass: 'PERMISSION_DENIED',
        error: decision.reason,
        protocol,
        durationMs: Date.now() - startedAt,
      });
      return finish(
        { toolCallId: call.id, output: decision.reason, isError: true },
        { status: 'denied', errorCategory: 'approval' },
      );
    }
    approvalReason = decision.reason;
  } else {
    req.context.emit({
      type: 'tool_stage',
      stage: 'authorized',
      turnIndex,
      callId: call.id,
      toolName: call.toolName,
      reason: 'auto_authorized',
      protocol,
    });
  }

  req.context.emit({
    type: 'tool_stage',
    stage: 'dispatched',
    turnIndex,
    callId: call.id,
    toolName: call.toolName,
    protocol,
  });

  const spec = getToolSpec(tool.definition.name);
  // The contract hash is part of a failure's fingerprint: recovery will not
  // retry a strategy it has already tried against this contract. Passing an
  // empty hash made two different tools' failures indistinguishable.
  const contract = getToolContract(tool.definition.name);
  const timeoutMs = tool.definition.timeoutMs ?? spec?.definition.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const policy = tool.definition.retryPolicy ?? spec?.definition.retryPolicy;
  const maxAttempts = policy?.retryable && policy?.idempotent ? Math.max(1, policy.maxAttempts) : 1;

  let lastResult: ToolResult | null = null;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    if (attempt === 1) {
      req.context.emit({
        type: 'tool_stage',
        stage: 'started',
        turnIndex,
        callId: call.id,
        toolName: call.toolName,
        argsSummary: summarizeToolArgs(call.arguments),
        protocol,
      });
    }
    const controller = new AbortController();
    const onRunAbort = () => controller.abort(req.signal.reason);
    if (req.signal.aborted) controller.abort(req.signal.reason);
    else req.signal.addEventListener('abort', onRunAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let detachAbort: (() => void) | undefined;
    let timedOut = false;
    const timeout = new Promise<ToolResult>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        // Abort cooperatively first: the tool receives the signal and can stop
        // its own work instead of being abandoned mid-flight (audit M-08).
        controller.abort(new DOMException('Tool timed out', 'TimeoutError'));
        graceTimer = setTimeout(() => {
          resolve({
            toolCallId: call.id,
            output: `Tool "${call.toolName}" timed out after ${Math.round(timeoutMs / 1000)}s and was cancelled. Try a smaller/faster variant of this call, or continue without it.`,
            isError: true,
          });
        }, ABORT_GRACE_MS);
      }, timeoutMs);
    });

    /**
     * Stop must not wait for a tool that ignores its signal. The race settles
     * the instant the run is stopped; the abandoned execution stays attached
     * to a handler so it cannot surface as an unhandled rejection, and its
     * eventual result is discarded rather than reported as a success.
     */
    const cancelled = new Promise<ToolResult>((resolve) => {
      const onAbort = () => resolve({
        toolCallId: call.id,
        output: 'Cancelled during tool execution. The run was stopped.',
        isError: true,
      });
      detachAbort = () => req.signal.removeEventListener('abort', onAbort);
      if (req.signal.aborted) {
        onAbort();
        return;
      }
      req.signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      // Revalidate immediately before every execution attempt (including
      // retries and the attempt after approval). Context changes between the
      // first check and dispatch must fail closed, not reuse stale authority.
      const recheck = authorizeToolDispatch({
        contract: req.executionContract,
        profile: req.effectiveProfile,
        toolName: call.toolName,
        spec: getToolSpec(tool.definition.name),
      });
      if (!recheck.allowed) {
        req.context.emit({
          type: 'tool_stage',
          stage: 'failed',
          turnIndex,
          callId: call.id,
          toolName: call.toolName,
          isError: true,
          failureClass: 'PERMISSION_DENIED',
          error: recheck.reason,
          protocol,
          durationMs: Date.now() - startedAt,
        });
        return finish(
          { toolCallId: call.id, output: recheck.reason, isError: true },
          { status: 'denied', errorCategory: 'policy', attempts },
        );
      }
      const toolContext = { ...req.context, signal: controller.signal };
      const execution = tool.execute(call, toolContext);
      execution.catch(() => undefined);
      const result = await Promise.race([execution, timeout, cancelled]);
      lastResult = result;
      if (req.signal.aborted) {
        return finish(result, { status: 'cancelled', errorCategory: 'cancelled', attempts });
      }
      if (!result.isError) {
        req.context.emit({
          type: 'tool_stage',
          stage: 'completed',
          turnIndex,
          callId: call.id,
          toolName: call.toolName,
          attempts,
          durationMs: Date.now() - startedAt,
          protocol,
        });
        return finish(
          result,
          { status: 'success', attempts, ...(approvalReason ? { outputSummary: `${summarizeOutput(result)} [approved]` } : {}) },
        );
      }
      const errText = toolFailureText(result);
      const failureClass = classifyFailure({
        toolName: call.toolName,
        contractHash: contract?.contractHash ?? '',
        effect: contract?.effects.kind ?? 'read_only',
        timedOut,
        error: errText,
        attempts,
      });
      if (attempt < maxAttempts && !req.signal.aborted && !NON_RETRYABLE_TOOL_FAILURES.has(failureClass)) continue;
      req.context.emit({
        type: 'tool_stage',
        stage: 'failed',
        turnIndex,
        callId: call.id,
        toolName: call.toolName,
        attempts,
        durationMs: Date.now() - startedAt,
        isError: true,
        failureClass,
        error: errText.slice(0, 500),
        protocol,
      });
      return finish(result, {
        status: timedOut ? 'timeout' : 'error',
        errorCategory: timedOut ? 'timeout' : 'execution',
        attempts,
      });
    } catch (e) {
      if (req.signal.aborted) {
        return finish(
          { toolCallId: call.id, output: 'Cancelled during tool execution.', isError: true },
          { status: 'cancelled', errorCategory: 'cancelled', attempts },
        );
      }
      const message = e instanceof Error ? e.message : String(e);
      const errorDetails = normalizeError(e, {
        component: 'agent-runner',
        operation: `tool.${call.toolName}.execute`,
        stage: 'tool_execution',
        branch: 'tool',
        details: {
          taskId: req.taskId ?? null,
          toolName: call.toolName,
          toolCallId: call.id,
          agentId: req.agentId ?? null,
          attempts,
          timedOut,
          effect: contract?.effects.kind ?? 'read_only',
        },
        recoveryContext: { category: 'tool' },
      });
      lastResult = { toolCallId: call.id, output: `Tool threw: ${message}`, isError: true };
      if (attempt < maxAttempts) continue;
      const failureClass = classifyFailure({
        toolName: call.toolName,
        contractHash: contract?.contractHash ?? '',
        effect: contract?.effects.kind ?? 'read_only',
        timedOut,
        error: message,
        attempts,
      });
      req.context.emit({
        type: 'tool_stage',
        stage: 'failed',
        turnIndex,
        callId: call.id,
        toolName: call.toolName,
        attempts,
        durationMs: Date.now() - startedAt,
        isError: true,
        failureClass,
        error: message.slice(0, 500),
        errorDetails,
        protocol,
      });
      return finish(lastResult, {
        status: timedOut ? 'timeout' : 'error',
        errorCategory: timedOut ? 'timeout' : 'execution',
        attempts,
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      detachAbort?.();
      req.signal.removeEventListener('abort', onRunAbort);
    }
  }

  // Unreachable in practice (the loop always returns), but never fabricate success.
  return finish(lastResult ?? {
    toolCallId: call.id,
    output: `Tool "${call.toolName}" did not execute.`,
    isError: true,
  }, { status: 'error', errorCategory: 'execution', attempts });
}

/**
 * Feed an observation back into the transcript in the right wire shape.
 *
 * Oversized output is stored and replaced by a preview plus a `read_spill`
 * marker, so one huge result cannot evict the conversation from the window
 * (audit M-04). A missing spill store falls back to clamping.
 */
async function pushObservation(
  transcript: StreamMessage[],
  nativeTools: boolean,
  call: ToolCall,
  conversationId: string | null,
  result: ToolResult,
): Promise<void> {
  const body = await spillToolOutput(toolResultText(result), { conversationId });
  if (nativeTools) {
    transcript.push({ role: 'tool', toolCallId: call.id, toolName: call.toolName, content: [{ type: 'text', text: body }] });
  } else {
    transcript.push({
      role: 'user',
      content: [{
        type: 'text',
        text: `[tool_result name="${call.toolName}" ${result.isError ? 'error' : 'ok'}]\n${body}\n\nContinue: call another tool with the same <<CALL_TOOL>> protocol if needed, or give the final answer with no tool block.`,
      }],
    });
  }
}

/**
 * Re-render a native tool transcript as plain turns.
 *
 * Used once, after a provider rejected the assistant-tool/tool-result shape it
 * was sent. Only calls recovered from text are converted: a genuinely native
 * call belongs in its provider's own shape, and rewriting it would break the
 * conversation that was already working. The observation is preserved verbatim
 * as a user turn, because the model must still see the real result.
 */
function relaxTranscriptForTextCalls(
  transcript: StreamMessage[],
  recoveredIds: ReadonlySet<string>,
): StreamMessage[] {
  const names = new Map<string, string>();
  for (const message of transcript) {
    if (message.role !== 'assistant' || !message.toolCalls) continue;
    for (const call of message.toolCalls) {
      if (recoveredIds.has(call.id)) names.set(call.id, call.name);
    }
  }

  return transcript.map((message) => {
    if (message.role === 'tool' && message.toolCallId && recoveredIds.has(message.toolCallId)) {
      const name = message.toolName ?? names.get(message.toolCallId) ?? 'tool';
      return {
        role: 'user' as const,
        content: [{
          type: 'text' as const,
          text: `[tool_result name="${name}"]\n${contentText(message.content)}`,
        }],
      };
    }
    if (message.role === 'assistant' && message.toolCalls?.some((call) => recoveredIds.has(call.id))) {
      const kept = message.toolCalls.filter((call) => !recoveredIds.has(call.id));
      const notes = message.toolCalls
        .filter((call) => recoveredIds.has(call.id))
        .map((call) => `[tool_call name="${call.name}"] ${call.arguments}`);
      const text = [contentText(message.content).trim(), ...notes]
        .filter((part) => part.length > 0)
        .join('\n\n');
      return {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text }],
        ...(kept.length > 0 ? { toolCalls: kept } : {}),
      };
    }
    return message;
  });
}

/**
 * One concrete instruction per strategy. "Try something else" is not recovery:
 * the mechanism has to be named for the model to change it.
 */
const RECOVERY_INSTRUCTION: Readonly<Record<StrategyKind, string>> = {
  repair_arguments: 'Fix only the structural or format problem the validator reported and re-emit the same call.',
  repair_execution: 'The code or command itself failed. Fix the failing line using the error message, or use a different approach; re-running it unchanged will fail the same way.',
  alternate_protocol: 'Stop emitting a nested JSON argument object for this call; use the simplest flat form the protocol accepts.',
  slot_fill: 'Ask the user for the specific missing value instead of guessing it, or call the tool with only the fields you actually have.',
  insert_prerequisite: 'A prerequisite is missing. Do the step that creates it first, then retry the original call once.',
  exclude_candidate: 'That capability is the wrong one for this request. Do not call it again.',
  resolve_alternative: 'Use a different eligible capability that serves the same intent.',
  backoff_retry: 'The failure looked transient. Retry once, unchanged; if it fails again, report it instead of looping.',
  alternate_provider: 'Retry the same capability through a different qualified path.',
  reconcile: 'The outcome is unknown. Establish the current state first, before any further change.',
  recompile_plan: 'The plan assumed state that does not exist or did not satisfy the goal. Revise the plan instead of repeating it.',
  shrink_action_space: 'Use the smallest possible action: one simple tool call with flat arguments.',
  request_authorization: 'This needs authorization you do not have. Stop and say exactly what approval is required.',
  abstain: 'Stop acting. Report the blocker honestly and state what would unblock it.',
};

/**
 * Turn a recovery decision into the nudge the model receives. A decision to stop
 * is stated as a stop: re-asking the model to "try differently" after every
 * strategy has been spent is how a loop becomes a budget sink.
 */
/** How many times a truncated turn is continued before the run stops honestly. */
const MAX_LENGTH_NUDGES = 2;

/**
 * Tell the model its turn was cut, and what to change so the next one fits.
 * "Continue" alone repeats the same oversized output and is cut again.
 */
function truncationNudge(cutCall: boolean): string {
  if (cutCall) {
    return [
      '[output_limit] Your previous turn was cut off by the output-token limit while writing a tool call, so that call did not run and nothing from it was executed.',
      'Re-send it in a smaller form: for update_plan, send at most six steps with titles under 60 characters and no prose around the block;',
      'for write_file, write the file in parts — write the first section, then add the rest with edit_file — instead of one very large content value.',
    ].join(' ');
  }
  return '[output_limit] Your previous answer was cut off by the output-token limit. Continue from exactly where it stopped: do not restart, and do not repeat what is already written.';
}

/**
 * The assistant turn as the model gets it back. A turn cut off mid-call must not
 * be replayed verbatim: the model reads its own partial markup as an answer and
 * repeats it instead of sending a complete call.
 */
function assistantProse(text: string): string {
  return /<tool_call|<function=|<parameter=|<<CALL_TOOL/i.test(text) ? stripFallbackBlocks(text) : text;
}

/**
 * A rendered call is dispatchable only when the block that opened it also
 * closed. At the output-token limit the parser still recovers the arguments
 * that were written, which for `write_file` means running it with the content
 * missing — a file the model was still writing, half-built and reported as
 * success. The close must follow *this* opener, so a later closed block cannot
 * vouch for an earlier truncated one.
 */
function textCallClosed(text: string): boolean {
  const open = text.search(/<tool_call|<<call_tool/i);
  if (open === -1) return false;
  const close = text.search(/<\/tool_call\s*>|<<end_call>>|<\/function\s*>/i);
  return close > open;
}

/**
 * One prompt for a run that is failing the same way every turn: name the
 * failure, name the alternatives, and say that the next turn without progress
 * is the last one.
 */
function stuckNudge(last: { toolName: string; error: string } | null): string {
  const target = last ? `"${last.toolName}"` : 'the last tool call';
  const detail = last ? last.error.replace(/\s+/g, ' ').slice(0, 300) : 'no error text was returned';
  return `[stuck] Your last two turns produced no successful tool call or answer. ${target} failed: ${detail}. `
    + 'A variation of the same call will fail the same way. Either use a different tool that reaches the same outcome, '
    + 'do the prerequisite step the error names, or stop and answer with what you have plus a "## Not finished" section. '
    + 'One more turn without progress ends the run.';
}

function recoveryNudge(decision: RecoveryDecision | null, toolName: string | null): string {
  const target = toolName ? `"${toolName}"` : 'the last tool call';
  if (!decision) {
    return '[replan] At least two tool calls failed. Do not repeat the same approach unchanged. Inspect the failure categories, choose a different tool or smaller scope, and only then continue. If the capability is genuinely unavailable, stop and report the blocker honestly.';
  }
  switch (decision.action) {
    case 'recover':
      return `[recovery:${decision.strategy.kind}] ${target} failed. ${RECOVERY_INSTRUCTION[decision.strategy.kind]} Do not repeat the identical call; ${decision.remaining.attempts} recovery attempt(s) used.`;
    case 'reconcile':
      return `[recovery:reconcile] The outcome of ${target} is unknown. ${RECOVERY_INSTRUCTION.reconcile}`;
    case 'suspend':
      return `[recovery:suspended] ${decision.reason}. Report this as an unresolved external outcome; do not retry the write.`;
    case 'stop':
      return `[recovery:stop] ${decision.reason}. Stop retrying ${target}; state the blocker and what would unblock it instead.`;
  }
}

/**
 * Ask the model to verify its own changes. Derived from the trajectory, not a
 * generic reminder: names what changed and states the one condition the gate
 * accepts, so "done" cannot pass for a verified state.
 */
function verificationNudge(gym: GymEnvironment, hasWorkspaceExec = false): string {
  const changed = [...new Set(gym.snapshot.nodes.flatMap((node) => node.observation.changedFiles))];
  const trace = gym.renderTrace({ keepRecent: 4, maxSummaryChars: 160 });
  const guidance = hasWorkspaceExec
    ? 'Verify the change using the available workspace execution/shell tools (for example, run targeted tests, typecheck, or build commands) or run_code to read the changed file back and assert its contents. One passing check is enough. If the change is not runtime-checkable, say so and finish.'
    : 'Verify with run_code (Python or JavaScript): read the changed file back and assert its contents, or run the program and assert its output. The browser sandbox has no package manager, compiler or network, so do not run npm, tsc, pytest or project build/test commands — they cannot succeed here. One passing check is enough. If the change is not runtime-checkable, say so and finish.';
  return [
    '[verification required] This run changed the workspace, but no verification has passed since the last change, so it is not complete yet.',
    changed.length > 0 ? `Changed files: ${changed.slice(0, 10).join(', ')}` : '',
    trace ? `Actions so far:\n${trace}` : '',
    guidance,
  ].filter((line) => line.length > 0).join('\n\n');
}

/**
 * Single-request chat turn.
 *
 * Chat is a conversation, not a task run. When a turn offers no tools there is
 * nothing to plan, dispatch, observe, verify, learn from or fail over to, so
 * the agent apparatus is pure overhead on the path to the user's first token.
 * This sends exactly one provider request, streams it through the same adapter
 * surface, and returns the same result shape as the loop so callers keep one
 * contract.
 *
 * A turn that offers tools must not use this path: dispatching them is the
 * loop's job. Callers choose the path from the mode profile
 * (`src/lib/mode-runtime.ts`).
 */
export async function runChatTurn(req: AgentRunRequest): Promise<AgentRunResult> {
  if (req.tools.length > 0) {
    throw new Error('runChatTurn is the tool-less chat path; call runAgent when this turn offers tools.');
  }

  const turn = await streamTurn(req, req.messages, [], false, req.attachments);

  // With no tool schemas on the wire a provider cannot emit a valid tool call,
  // so the model's text is the whole turn. There is no token ceiling to report
  // from a single request, and no claim that a tool could have confirmed.
  const text = req.nativeTools ? turn.text : stripFallbackBlocks(turn.text);

  return {
    text,
    thinking: turn.thinking,
    usage: turn.usage ?? { ...EMPTY_USAGE },
    toolInvocations: [],
    invocations: [],
    iterations: 1,
    ...(turn.finishReason ? { finishReason: turn.finishReason } : {}),
  };
}

/**
 * Run the agent loop to completion. Resolves with the final grounded answer.
 * Throws on provider/abort errors (callers map these to their error surface).
 */
export async function runAgent(req: AgentRunRequest): Promise<AgentRunResult> {
  const startedAt = Date.now();
  void emitPluginLifecycleEvent('agent.execution.started', {
    taskId: req.taskId ?? null,
    branchId: req.branchId ?? null,
    model: req.model ?? null,
    toolCount: req.tools.length,
  }).catch(() => undefined);
  const runState = new RunStateMachine();
  try { runState.transition('receiving'); } catch { /* ignore */ }
  /** When the caller asked to stop; reported in the run's telemetry. */
  let cancelRequestedAt: number | null = null;
  const noteCancellation = () => { cancelRequestedAt ??= Date.now(); };
  if (req.signal.aborted) noteCancellation();
  else req.signal.addEventListener('abort', noteCancellation, { once: true });
  const promptGate = await dispatchRunnerHook(req, 'user.prompt.submit', { chars: req.messages.reduce((n, m) => n + (m.content?.length ?? 0), 0) });
  if (!promptGate) throw new Error('Blocked by a lifecycle hook before the prompt was submitted.');
  const startGate = await dispatchRunnerHook(req, 'agent.before_start', { tools: req.tools.length });
  if (!startGate) throw new Error('Blocked by a lifecycle hook before the agent started.');
  // Consume the resolved execution contract/envelope (Phase 2): validate and
  // apply its budgets as ceilings where the request did not set its own.
  if (req.executionContract) {
    try {
      const { validateExecutionContract } = await import('../execution/contract');
      validateExecutionContract(req.executionContract);
    } catch (error) {
      throw new Error(`Invalid execution contract: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (req.maxIterations == null && req.executionContract.budget.maxIterations > 0) req.maxIterations = req.executionContract.budget.maxIterations;
    if (req.maxToolCalls == null && req.executionContract.budget.maxToolCalls > 0) req.maxToolCalls = req.executionContract.budget.maxToolCalls;
    if (req.maxTotalTokens == null && req.executionContract.budget.maxTotalTokens > 0) req.maxTotalTokens = req.executionContract.budget.maxTotalTokens;
    if (req.maxWallMs == null && req.executionContract.budget.softMs > 0) req.maxWallMs = req.executionContract.budget.softMs + (req.executionContract.budget.graceMs ?? 0);
    // Enforce contract tool authority: narrow the offered toolset to the
    // contract's allowed tools. An empty capability list means no capabilities,
    // never unrestricted access.
    const allowed = new Set(req.executionContract.capabilities.tools);
    req.tools = req.tools.filter((tool) => allowed.has(tool.definition.name));
    // Learning eligibility: contract is authoritative; disable learning when
    // the contract says it is not eligible (memory consent, mode, etc.).
    if (!req.executionContract.learning.recordExperience) {
      req.learning = undefined;
    }
    // Verification policy: adopt the contract's policy when the caller did
    // not set one explicitly.
    if (!req.gym && req.executionContract.verification && req.executionContract.verification !== 'off') {
      req.gym = { policy: req.executionContract.verification };
    }
    // Planning workflow: an adaptive APNI planning strategy seeds the actual
    // task plan when the caller did not supply one.
    if (!req.taskPlan && !req.intelligence?.taskPlan && req.executionContract.apni.planStrategy) {
      const scaffold = planScaffoldFor(req.executionContract.apni.planStrategy);
      if (scaffold) req.taskPlan = scaffold;
    }
    // Approval requirements: merge contract-required approvals into tool
    // definitions' requiresApproval is handled at execution time via the
    // contract; store the list on the request's contract (already present).
    // Cancellation: nothing to do here; req.signal is the host's signal and
    // the contract's cancellation group id is propagated via the envelope.
  }
  if (req.executionEnvelope) {
    try {
      const { validateExecutionEnvelope } = await import('../execution/envelope');
      validateExecutionEnvelope(req.executionEnvelope);
    } catch (error) {
      throw new Error(`Invalid execution envelope: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const goalText = [...req.messages]
    .reverse()
    .find((message) => message.role === 'user')
    ?.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('\n') ?? '';

  // Intelligence prepares BEFORE tools are resolved: recursive context tools
  // are per-run, so they must join the same toolset the loop validates and
  // serializes rather than travelling a second execution path.
  const intelligence = req.intelligence?.runtime ?? null;
  const contractEffectiveness = req.executionContract
    ? effectivenessContextFromContract(req.executionContract)
    : null;
  // Execution mode is separate from learning consent: an Agent run must stay
  // an Agent run even when experience recording is disabled.
  const explicitMode = req.executionMode ?? req.executionContract?.mode;
  const resolvedExecutionMode: 'chat' | 'agent' = explicitMode
    ? (explicitMode === 'chat' ? 'chat' : 'agent')
    : (req.taskId || req.agentId || req.gym || req.maxIterations > 12 ? 'agent' : 'chat');
  const preparation = intelligence
    ? await intelligence.prepare({
      goal: goalText,
      ...(req.intelligence?.historyText ? { historyText: req.intelligence.historyText } : {}),
      ...(req.intelligence?.documents ? { documents: req.intelligence.documents } : {}),
      toolNames: req.tools.map((tool) => tool.definition.name),
      mode: resolvedExecutionMode,
      taskPlan: req.intelligence?.taskPlan ?? req.taskPlan ?? null,
      ...(req.intelligence?.appliedArtifacts?.length ? { appliedArtifacts: req.intelligence.appliedArtifacts } : {}),
      ...(contractEffectiveness ? { effectiveness: contractEffectiveness } : {}),
    }).catch((error) => {
      // The intelligence layer must never take down a turn.
      console.warn('[intelligence] prepare failed', error);
      return null;
    })
    : null;
  try { runState.transition('preparing'); } catch { /* ignore */ }
  // Dynamically injected tools pass the exact same contract + profile gate as
  // originally registered tools. Prep tools are never a second authority path.
  const authorizedPrepTools = preparation && preparation.tools.length > 0
    ? preparation.tools.filter((tool) => authorizeToolDispatch({
      contract: req.executionContract,
      profile: req.effectiveProfile,
      toolName: tool.definition.name,
      spec: getToolSpec(tool.definition.name),
    }).allowed)
    : [];
  const tools: AgentTool[] = authorizedPrepTools.length > 0
    ? [...req.tools, ...authorizedPrepTools]
    : req.tools;

  /*
   * Progressive disclosure. `tools` stays the complete authorized set, so a
   * revealed tool never becomes newly *eligible* — eligibility is still the
   * gate's decision. Only the schemas on the wire are withheld, and a call to a
   * tool that has not been revealed yet is refused with the way to reveal it.
   */
  const disclosure = req.disclosure ?? null;
  const withheld = new Set(disclosure?.withholds ?? []);
  const visible = new Set(
    tools.map((tool) => tool.definition.name).filter((name) => !withheld.has(name)),
  );
  if (disclosure) visible.add(DISCOVERY_TOOL_NAME);
  const modelTools: AgentTool[] = disclosure
    ? [
      ...tools,
      {
        definition: DISCOVERY_TOOL_DEFINITION,
        execute: async (call: ToolCall): Promise<ToolResult> => {
          const args = (call.arguments ?? {}) as { query?: unknown; limit?: unknown };
          const query = typeof args.query === 'string' ? args.query : '';
          const limit = typeof args.limit === 'number' ? args.limit : 8;
          const found = disclosure.discover(query, limit);
          let added = false;
          for (const name of found.names) {
            if (!visible.has(name)) {
              visible.add(name);
              added = true;
            }
          }
          // Only invalidate cached wire schemas when the offered toolset actually grew.
          if (added) wireCache.clear();
          return { toolCallId: call.id, output: found.text, isError: false };
        },
      },
    ]
    : tools;

  const toolByName = new Map(modelTools.map((t) => [t.definition.name, t]));
  const availableToolDefs = modelTools.map((t) => t.definition);
  const fallbackTable = req.nativeTools ? null : candidateTableFromDefinitions(availableToolDefs);
  /** What the model can see right now; grows as discovery reveals tools. */
  const offeredToolNames = (): string[] => [...visible];
  let transcript: StreamMessage[] = [...req.messages];
  const invocations: Array<{ call: ToolCall; result: ToolResult }> = [];
  const records: ToolInvocationRecord[] = [];
  const toolsUsedSet = new Set<string>();
  const failedCallNames: string[] = [];
  /** Structured facts that must survive tier-2 compaction (ids/offsets only, never arguments or output). */
  const shellTaskIds = new Set<string>();
  const readStateByPath = new Map<string, string>();
  const spillRefs = new Set<string>();
  const pendingOpNames = new Set<string>();
  const latestSuccessBySig = new Map<string, { call: ToolCall; result: ToolResult }>();
  const checkpointRecords: PriorToolInvocation[] | null = req.onCheckpoint ? [] : null;
  const pushInvocation = (
    call: ToolCall,
    result: ToolResult,
    sig?: string,
    precomputedText?: string,
  ): void => {
    invocations.push({ call, result });
    toolsUsedSet.add(call.toolName);
    if (result.isError) {
      failedCallNames.push(call.toolName);
    } else if (sig) {
      latestSuccessBySig.set(sig, { call, result });
    }
    if (checkpointRecords) {
      checkpointRecords.push({
        signature: sig ?? callSignature(call.toolName, call.arguments ?? {}),
        toolName: call.toolName,
        output: precomputedText ?? toolResultText(result),
        isError: result.isError === true,
      });
    }
  };
  /*
   * One learning engine per run.
   *
   * The legacy engine and the intelligence runtime each collected their own
   * experience record and each decided for themselves whether a run succeeded,
   * then both appended guidance to the same prompt. When the intelligence
   * runtime is present it is the canonical path — one ledger, one outcome
   * definition, one source of learned guidance — so the duplicate is not also
   * run. The legacy engine still serves surfaces without the runtime.
   */
  const learning = req.learning && !intelligence
    ? new LearningEngine(req.learning.store, {
      scope: req.learning.scope,
      minSamples: req.learning.minSamples,
      apply: req.learning.apply,
    })
    : null;
  const learnedAdvice = learning
    ? await learning.advise(goalText, tools.map((tool) => tool.definition.name))
    : null;

  // The plan and the learned prior are context, not permissions. Append them
  // to the system turn so they survive compaction and every later turn sees
  // the same contract.
  const agentContext = [
    req.taskPlan ? `## Active task plan\n${req.taskPlan}` : '',
    learnedAdvice?.prompt ?? '',
    // Memory, harness policy, working state and RLM posture. All of it is
    // context, not authorization: tool gates still decide what may run.
    preparation?.promptBlock ?? '',
  ].filter((block) => block.trim().length > 0);
  if (agentContext.length > 0) {
    const block = agentContext.join('\n\n');
    const systemIndex = transcript.findIndex((message) => message.role === 'system');
    if (systemIndex >= 0) {
      transcript[systemIndex] = {
        ...transcript[systemIndex],
        content: [...transcript[systemIndex].content, { type: 'text', text: `\n\n${block}` }],
      };
    } else {
      transcript.unshift({ role: 'system', content: [{ type: 'text', text: block }] });
    }
  }

  // Native tools: serialize schemas per provider. A watchdog handoff can change
  // the provider mid-run, so schemas are resolved on demand and cached.
  const { providerToolSchemas } = req.nativeTools && tools.length > 0
    ? await import('../tools/registry')
    : { providerToolSchemas: null };
  const wireCache = new Map<AgentRunRequest['provider'], Record<string, unknown>[]>();
  const wireToolsFor = (provider: AgentRunRequest['provider']): Record<string, unknown>[] => {
    if (!providerToolSchemas) return [];
    const cached = wireCache.get(provider);
    if (cached) return cached;
    const schemas = providerToolSchemas(
      provider,
      modelTools
        .filter((tool) => visible.has(tool.definition.name))
        .map((tool) => tool.definition),
    ) ?? [];
    wireCache.set(provider, schemas);
    return schemas;
  };

  let finalText = '';
  let finalThinking = '';
  let finishReason: FinishReason | null = null;
  let usage: TokenUsage = { ...EMPTY_USAGE };
  let iterations = 0;
  /** How many records have been reported to the intelligence runtime. */
  let trackedRecordCount = 0;
  /**
   * One adaptive budget and one anti-loop detector per run. They are created
   * together because they are read together: a budget expansion has to be
   * earned by progress, and progress is what the detector measures.
   */
  // Agent surfaces pass a task/agent identity; a swarm sub-agent passes neither
  // but always gets an allowance far larger than a chat turn's. Either is
  // evidence the run is agent work, not a conversation.
  const runMode = resolvedExecutionMode;
  const budget = new ExecutionBudget({
    mode: runMode,
    configured: {
      maxIterations: req.maxIterations,
      ...(req.maxToolCalls !== undefined ? { maxToolCalls: req.maxToolCalls } : {}),
    },
    strategy: classifyComplexity(goalText).strategy,
  });
  /** The allowance in force now; re-read so a granted expansion applies. */
  const iterationLimit = (): number => budget.limits().maxIterations;
  const antiLoop = new AntiLoopDetector();
  /*
   * Mutations expire earlier observations of what they changed. A read served
   * from before an edit describes content that no longer exists, so the guard
   * must not answer it from memory: the model would act on a file it already
   * replaced. Epochs make that decision a comparison instead of a scan.
   */
  /** Advanced by every dispatched mutation. */
  let mutationEpoch = 0;
  /** Epoch at which each path last changed. */
  const pathMutatedAt = new Map<string, number>();
  /** Latest mutation whose targets could not be identified (a shell command). */
  let opaqueMutationEpoch = 0;
  /** Epoch at which each call signature's latest result was observed. */
  const observedAtEpoch = new Map<string, number>();
  /** Whether the observation behind a signature still describes current state. */
  const observationIsFresh = (
    signature: string,
    args: Record<string, unknown> | undefined,
  ): boolean => {
    const observed = observedAtEpoch.get(signature);
    if (observed === undefined) return false;
    if (opaqueMutationEpoch > observed) return false;
    const paths = pathsFromArguments(args);
    // A repeatable call that names no path may read anything, so any mutation
    // makes its earlier answer unusable.
    if (paths.length === 0) return mutationEpoch <= observed;
    for (const [path, at] of pathMutatedAt) {
      if (at > observed && paths.some((candidate) => pathsOverlap(candidate, path))) return false;
    }
    return true;
  };
  /** Budget, loop and Stop timing for this run, recorded whether it finishes or not. */
  const executionTelemetry = (): ExecutionTelemetry => ({
    budget: budget.telemetry(),
    loop: antiLoop.telemetry(),
    cancellation: {
      requestedAt: cancelRequestedAt,
      completedAt: cancelRequestedAt !== null ? Date.now() : null,
      aborted: req.signal.aborted,
      latencyMs: cancelRequestedAt !== null ? Date.now() - cancelRequestedAt : null,
    },
  });
  /** Set when anti-loop has decided the run cannot make further progress. */
  let loopTerminated = false;
  /** Signature of every result this run has produced, for progress detection. */
  const seenOutputs = new Set<string>();
  let dispatchedCalls = 0;
  /** True when the loop exits with tools still pending an answer turn. */
  let endedOnToolTurn = false;
  /** Bounded strategy-change prompts emitted after clustered failures. */
  let replans = 0;
  /** Failed calls since the last successful one; zeroed by progress. */
  let failedCalls = 0;
  /** Consecutive turns with no successful call and no prose. */
  let failingTurns = 0;
  /** Consecutive turns that only replayed identical cached tool results. */
  let reuseOnlyTurns = 0;
  /** The progress watchdog's single strategy-change prompt. */
  let stuckNudged = false;
  /** The most recent tool failure, named when the run reports itself stuck. */
  let lastFailure: { toolName: string; error: string } | null = null;
  /** Formal rollout + reward gate, only when the caller opted in. */
  const gym = req.gym && (req.gym.policy ?? 'when-mutated') !== 'off'
    ? new GymEnvironment({ policy: req.gym.policy ?? 'when-mutated' })
    : null;
  const maxVerificationNudges = req.gym?.maxEvaluations ?? 1;
  let verificationNudges = 0;
  let designVerification: DesignVerificationReport | null = null;
  let designVerificationNudges = 0;
  /**
   * One recovery controller per run. It classifies the failure the loop last
   * observed, hands back a strategy that has not been tried, and spends a
   * bounded attempt budget — so clustered failures escalate to a different
   * mechanism or stop honestly instead of respending turns on the same one.
   */
  const recovery = new RecoveryController();
  /** Active provider/model; a watchdog handoff updates both. */
  let active: RoleModel = { provider: req.provider, model: req.model };
  const watchdog = req.watchdog ? new WatchdogRing(req.watchdog) : null;
  /** Files changed so far, reported when a handoff happens. */
  const changedFiles = new Set<string>();
  /** Observations recorded before this run resumed, keyed by call signature. */
  const priorBySignature = new Map<string, PriorToolInvocation>();
  for (const prior of req.priorInvocations ?? []) priorBySignature.set(prior.signature, prior);
  /**
   * Calls that came out of the model's prose rather than a structured field.
   * Their native assistant/tool transcript is a guess about the provider's
   * protocol, so a continuation failure is repaired from these ids once.
   */
  const textRecoveredCallIds = new Set<string>();
  let continuationRepairUsed = false;
  /**
   * Set once this model is seen rendering a call as text. From then on its
   * inline blocks are read as actions for the rest of the run — behavior, not
   * the provider's identity, is what earns the parser.
   */
  let observedTextRendering = false;

  /**
   * Stream one turn, failing over to the watchdog ring on a transient provider
   * fault. The transcript is untouched, so completed tool calls survive the
   * handoff; the alternate model continues from the same observations.
   */
  const streamGuarded = async (turnIndex: number, inlineTextCalls: boolean) => {
    for (;;) {
      const controller = new AbortController();
      const forwardAbort = () => controller.abort(req.signal.reason);
      if (req.signal.aborted) controller.abort(req.signal.reason);
      else req.signal.addEventListener('abort', forwardAbort, { once: true });

      let timer: ReturnType<typeof setTimeout> | undefined;
      let rejectStall: ((error: Error) => void) | null = null;
      const stall = new Promise<never>((_, reject) => { rejectStall = reject; });
      const arm = () => {
        if (!watchdog?.enabled) return;
        if (timer) clearTimeout(timer);
        // A reasoning turn legitimately produces no deltas while the model
        // thinks (often for minutes). Judging it by the plain-response stall
        // window aborted long agent runs that were working correctly.
        const thinking = (req.parameters as { thinkingEnabled?: boolean } | undefined)?.thinkingEnabled === true;
        const stallMs = thinking ? Math.max(watchdog.stallMs, 300_000) : watchdog.stallMs;
        timer = setTimeout(() => {
          controller.abort(new DOMException('Provider stream stalled', 'TimeoutError'));
          rejectStall?.(new Error(`Provider stream timed out after ${stallMs}ms with no output`));
        }, stallMs);
      };
      arm();

      try {
        try { runState.transition('requesting_model'); } catch { /* ignore */ }
        return await Promise.race([
          streamTurn(
            { ...req, provider: active.provider, model: active.model, signal: controller.signal },
            transcript,
            wireToolsFor(active.provider),
            inlineTextCalls,
            turnIndex === 0 ? req.attachments : undefined,
            arm,
            iterationLimit() > 0 && turnIndex >= iterationLimit() ? 'none' : 'auto',
            turnIndex,
          ),
          stall,
        ]);
      } catch (error) {
        if (req.signal.aborted) throw error;
        // A stall aborts the attempt with a generic abort error; report the
        // real cause so the ring can classify it as transient.
        const failure = controller.signal.aborted
          ? new Error(`Provider stream timed out after ${watchdog?.stallMs ?? 0}ms with no output`)
          : error;
        const next = watchdog?.pick(active, {
          requireNativeTools: req.nativeTools,
          // The host's resolver is provider-bound; a cross-provider alternate
          // would be called with the wrong credential.
          sameProviderOnly: Boolean(req.resolveApiKey),
        }) ?? null;
        if (!watchdog || !next || !isFailoverWorthy(failure)) throw failure;
        const handoff: WatchdogHandoff = {
          from: active,
          to: next,
          reason: failure instanceof Error ? failure.message : String(failure),
          changedFiles: [...changedFiles],
          at: Date.now(),
        };
        watchdog.record(handoff);
        req.context.emit({ type: 'watchdog_handoff', handoff });
        active = next;
      } finally {
        if (timer) clearTimeout(timer);
        req.signal.removeEventListener('abort', forwardAbort);
      }
    }
  };

  let pausedOnce = false;
  let budgetStop: { spent: number; ceiling: number } | null = null;
  let stopReason: NonNullable<AgentRunResult['stopReason']> = 'done';
  let lastNudgedAt = 0;
  let claimNudges = 0;
  let planNudges = 0;
  /** One reminder is a request; the second says what the verdict will be. */
  const maxPlanNudges = 2;
  let activePlanSteps: PlanStep[] | null = null;
  /** Bounded continuations after the provider hit its output-token limit. */
  let lengthNudges = 0;
  /** The next turn continues the previous answer instead of replacing it. */
  let continuingAnswer = false;
  let unverifiedClaims: string[] = [];
  let pendingContinuationCall: { id: string; toolName: string } | null = null;
  let pendingRecovery: {
    failureClass: FailureClass;
    strategy: string;
    fingerprint: string;
    toolName: string;
  } | null = null;

  const buildToolFallbackSummary = (closingError?: unknown): string => {
    const formatted = invocations.slice(-6).map(({ call, result }) => ({
      toolName: call.toolName,
      status: result.isError ? 'failed' : 'completed',
      snippet: formatSummarySnippet(result),
    }));
    const collapsed: Array<{ toolName: string; status: string; snippet: string; count: number }> = [];
    for (const entry of formatted) {
      const prev = collapsed[collapsed.length - 1];
      if (
        prev
        && entry.status === 'failed'
        && prev.status === 'failed'
        && prev.toolName === entry.toolName
        && prev.snippet === entry.snippet
      ) {
        prev.count += 1;
      } else {
        collapsed.push({ ...entry, count: 1 });
      }
    }
    const lines = collapsed.map((entry) => {
      const countTag = entry.count > 1 ? ` x${entry.count}` : '';
      return `- ${entry.toolName} (${entry.status}${countTag}): ${entry.snippet}`;
    });
    const filesNote = changedFiles.size > 0
      ? `\n\nChanged files: ${[...changedFiles].join(', ')}`
      : '';
    const blockedNote = stopReason === 'stuck'
      ? `\n\n## Not finished\nStopped after repeated failures${lastFailure ? ` in "${lastFailure.toolName}": ${truncateWords(lastFailure.error, 180)}` : ''}.`
      : (stopReason === 'wrap_up' || stopReason === 'iterations' || stopReason === 'tool_calls' || stopReason === 'budget')
        ? `\n\n## Not finished\nStopped after reaching the run limit (${stopReason}).`
        : '';
    const errorNote = closingError
      ? `\n\nFinal summary generation interrupted (${closingError instanceof Error ? closingError.message : String(closingError)}).`
      : '';
    return `Completed tool execution summary:\n${lines.join('\n')}${filesNote}${blockedNote}${errorNote}`;
  };

  const applySteeringAtBoundary = async (turnIndex: number, boundary: TurnBoundary): Promise<boolean> => {
    if (!req.drainSteering) return false;
    const rawDeliveries = await req.drainSteering(boundary);
    const deliveries = rawDeliveries.filter(
      (entry): entry is typeof entry & { item: typeof entry.item & { kind: 'steer' | 'follow-up' } } =>
        entry.item.kind !== 'aside' && entry.item.text.trim().length > 0,
    );
    if (deliveries.length === 0) return false;
    const block = formatSteeringContext(deliveries, { midRun: true });
    if (!block) return false;
    const lastMsg = transcript[transcript.length - 1];
    if (lastMsg && lastMsg.role === 'user') {
      transcript[transcript.length - 1] = {
        ...lastMsg,
        content: [...lastMsg.content, { type: 'text', text: `\n\n${block}` }],
      };
    } else {
      transcript.push({ role: 'user', content: [{ type: 'text', text: block }] });
    }
    req.context.emit({
      type: 'steering_applied',
      turnIndex,
      deliveries: deliveries.map((entry) => ({
        id: entry.item.id,
        kind: entry.item.kind,
        text: entry.item.text,
        mode: entry.mode,
      })),
    });
    return true;
  };

  try {
  for (let iter = 0; iter <= iterationLimit(); iter++) {
    if (req.signal.aborted) throw new AgentAbort();
    const effectiveMaxWallMs = req.maxWallMs ?? req.effectiveProfile?.budgets.maxWallMs ?? null;
    if (effectiveMaxWallMs && iter > 0 && Date.now() - startedAt >= effectiveMaxWallMs) {
      stopReason = 'budget';
      endedOnToolTurn = true;
      break;
    }
    if (req.wrapUp?.aborted) {
      // Soft budget: stop exploring, but fall through to the closing turn so
      // the work already done becomes an answer instead of being discarded.
      stopReason = 'wrap_up';
      endedOnToolTurn = true;
      break;
    }
    iterations = iter + 1;
    budget.spendIteration();
    req.context.emit({
      type: 'turn_started',
      turnIndex: iter,
      provider: active.provider,
      model: active.model,
      toolCount: tools.length,
    });
    await applySteeringAtBoundary(iter, {
      atSafeBoundary: true,
      sideEffectInFlight: false,
      settled: false,
      canAnswerAside: false,
    });

    // Fit the transcript before paying for a turn the provider would reject.
    if (req.contextWindow && req.contextWindow > 0) {
      const priorVerification = gym?.verification();
      const completedOperations = invocations.flatMap(({ call, result }) => {
        const definition = toolByName.get(call.toolName)?.definition ?? getToolSpec(call.toolName)?.definition;
        if (!definition) return [];
        if (definition.idempotentPoll) return [];
        const sideEffect = definition.sideEffect ?? 'none';
        const idempotent = definition.retryPolicy?.idempotent === true;
        if (sideEffect === 'none' && idempotent) return [];
        return [{
          id: call.id,
          toolName: call.toolName,
          outcome: (result.isError ? 'failed' : 'completed') as 'completed' | 'failed',
          sideEffect,
        }];
      }).slice(-20);
      const fit = await compactTranscriptWithArchive(transcript, {
        contextWindow: req.contextWindow,
        reserveTokens: Math.max(4096, Math.floor(req.contextWindow * 0.12)),
        ...(req.context.conversationId ? { sessionId: req.context.conversationId } : {}),
        ...(req.branchId ? { branchId: req.branchId } : {}),
        modelKey: `${req.provider}/${req.model}`,
        providerId: req.provider,
        ...(req.workspaceRevision ? { workspaceRevision: req.workspaceRevision } : {}),
        ...(req.pluginGeneration ? { pluginGeneration: req.pluginGeneration } : {}),
        ...(req.compactionFocusInstructions ? { focusInstructions: req.compactionFocusInstructions } : {}),
        ...(req.archiveStore ? { archiveStore: req.archiveStore } : {}),
        trigger: 'automatic',
        // Everything here is derived from what actually happened in this run, so
        // the note cannot invent a step, a file or a failure.
        facts: {
          taskPlan: req.taskPlan ?? null,
          changedFiles: [...changedFiles].slice(0, 12),
          toolsUsed: [...toolsUsedSet],
          failedCalls: failedCallNames,
          shellTasks: [...shellTaskIds],
          readState: [...readStateByPath.values()],
          spillRefs: [...spillRefs],
          pendingOps: [...pendingOpNames],
          ...(completedOperations.length > 0 ? { completedOperations } : {}),
          verification: priorVerification
            ? [{
                check: 'agent verification gate',
                status: priorVerification.passed ? 'passed' as const : 'failed' as const,
              }]
            : [{ check: 'agent verification gate', status: 'unverified' as const }],
          ...(priorVerification?.passed && priorVerification.evidenceNodeId
            ? { verifiedFacts: [{ fact: 'The run verification gate most recently passed.', evidence: [`trajectory:${priorVerification.evidenceNodeId}`] }] }
            : {}),
          ...(priorVerification && !priorVerification.passed && priorVerification.issues.length > 0
            ? { unverifiedClaims: priorVerification.issues.slice(0, 8).map((issue) => ({ claim: issue.slice(0, 600), confidence: 'low' as const })) }
            : {}),
        },
      });
      if (fit.tier === 1 || fit.tier === 2) {
        transcript = fit.messages;
        req.context.emit({
          type: 'context_compacted',
          tier: fit.tier,
          savedTokens: fit.savedTokens,
          ...(fit.report ? { report: fit.report } : {}),
          ...(fit.archivedEntries ? { archiveEntryIds: fit.archivedEntries.map((entry) => entry.id) } : {}),
        });
      }
    }

    // Attachments (images/docs) belong to the initial user message — only
    // the first turn carries them; follow-up turns are text-only.
    // Continuation watchdog: a text-rendered call is carried to the provider in
    // native shape, which some upstreams reject outright. The observation is
    // already durable, so re-sending the SAME turn with the recovered call and
    // its result rendered as text is bounded and cannot repeat a side effect.
    const inlineTextCallsThisTurn = !req.nativeTools || observedTextRendering;
    if (pendingContinuationCall) {
      req.context.emit({
        type: 'tool_stage',
        stage: 'continuation_started',
        turnIndex: iter,
        callId: pendingContinuationCall.id,
        toolName: pendingContinuationCall.toolName,
        protocol: req.nativeTools ? 'native' : 'text',
      });
      pendingContinuationCall = null;
    }
    let turn: Awaited<ReturnType<typeof streamGuarded>>;
    try {
      turn = await streamGuarded(iter, inlineTextCallsThisTurn);
    } catch (error) {
      if (
        continuationRepairUsed
        || textRecoveredCallIds.size === 0
        || req.signal.aborted
        || req.wrapUp?.aborted
      ) {
        throw error;
      }
      continuationRepairUsed = true;
      transcript = relaxTranscriptForTextCalls(transcript, textRecoveredCallIds);
      turn = await streamGuarded(iter, inlineTextCallsThisTurn);
    }
    usage = mergeUsage(usage, turn.usage);
    intelligence?.recordUsage(usage);
    // A turn that finished streaming after Stop was accepted must not lead to
    // another dispatch or another provider request.
    if (req.signal.aborted) throw new AgentAbort();
    /*
     * A later turn can legitimately produce no prose — the model wrote its
     * answer, then made a tool call, then ended. Overwriting the answer with
     * that empty turn left the whole run with nothing to show, even though the
     * text had already streamed to the client. Keep the last turn that actually
     * said something.
     */
    // A continued answer is the second half of the same message: replacing the
    // first half with it dropped everything the model had already said.
    if (turn.text.trim().length > 0 || finalText.length === 0) {
      finalText = continuingAnswer ? `${finalText}${turn.text}` : turn.text;
    }
    continuingAnswer = false;
    finalThinking = turn.thinking;
    finishReason = turn.finishReason;

    const effectiveMaxTokens = req.maxTotalTokens ?? req.effectiveProfile?.budgets.maxTokens ?? null;
    if (effectiveMaxTokens && usage) {
      const spent = usage.inputTokens + usage.outputTokens;
      if (spent > effectiveMaxTokens) {
        budgetStop = { spent, ceiling: effectiveMaxTokens };
        stopReason = 'budget';
        finalText = `${finalText}\n\n[Stopped at this turn's ${effectiveMaxTokens.toLocaleString()}-token ceiling after using about ${spent.toLocaleString()}. The answer above covers only the work completed.]`;
        req.context.emit({ type: 'turn_end', turnIndex: iter });
        break;
      }
    }

    const effectiveMaxCostUsd = req.maxCostUsd ?? req.effectiveProfile?.budgets.maxCostUsd ?? null;
    if (effectiveMaxCostUsd && usage) {
      const pricing = findModel(active.model)?.pricing;
      if (pricing) {
        const estimatedCost = calculateCost(
          {
            input: usage.inputTokens,
            output: usage.outputTokens,
            thinking: usage.thinkingTokens ?? 0,
            cached: usage.cachedTokens ?? 0,
          },
          pricing,
        ).totalCost;
        if (estimatedCost > effectiveMaxCostUsd) {
          stopReason = 'budget';
          finalText = `${finalText}\n\n[Stopped at this profile's $${effectiveMaxCostUsd.toFixed(2)} cost ceiling after spending about $${estimatedCost.toFixed(3)}.]`;
          req.context.emit({ type: 'turn_end', turnIndex: iter });
          break;
        }
      }
    }

    // Resolve which calls to run this turn before recording the assistant
    // turn: a call recovered from text must be attached to that message, or
    // its tool result has no call to answer and the provider rejects the
    // transcript.
    let calls: ToolCall[] = [];
    /** The chosen calls were parsed out of the model's text, not a wire field. */
    let callsRecoveredFromText = false;
    if (req.nativeTools) {
      // Preserve tool execution on the single turn when maxIterations is 0.
      calls = iterationLimit() === 0 || iter < iterationLimit() ? turn.toolCalls : [];
      // A model can render the call with its chat template even when the
      // provider has a native field. A text-template family is read anywhere in
      // the turn; any other model gets the unambiguous whole-answer template
      // form, because an open model behind a compatible endpoint has nowhere
      // else to put its call.
      const textCall = calls.length === 0
        && iter < iterationLimit()
        && (turn.finishReason !== 'length' || textCallClosed(turn.text))
        && (inlineTextCallsThisTurn
          || rendersToolCallsAsText(req.provider, req.model)
          || isStandaloneTemplateCall(turn.text))
        ? (turn.earlyFallbackCall ?? parseFallbackToolCall(turn.text))
        : null;
      if (textCall && toolByName.has(textCall.toolName)) {
        calls = [textCall];
        callsRecoveredFromText = true;
      }
    } else {
      // Fallback protocol: at most one parsed call per turn, and only while
      // budget remains (last turn is answer-only).
      const parsed = iter < iterationLimit()
        && (turn.finishReason !== 'length' || textCallClosed(turn.text))
        ? (turn.earlyFallbackCall ?? parseFallbackToolCall(turn.text))
        : null;
      if (parsed) calls = [parsed];
    }
    if (callsRecoveredFromText) {
      observedTextRendering = true;
      for (const call of calls) textRecoveredCallIds.add(call.id);
    }

    const callProtocol = callsRecoveredFromText || !req.nativeTools ? ('text' as const) : ('native' as const);
    if (calls.length > 0) {
      for (const c of calls) {
        if (callProtocol === 'text') {
          req.context.emit({
            type: 'tool_stage',
            stage: 'detected',
            turnIndex: iter,
            callId: c.id,
            toolName: c.toolName,
            argsSummary: summarizeToolArgs(c.arguments),
            protocol: 'text',
          });
        }
        req.context.emit({
          type: 'tool_stage',
          stage: 'parsed',
          turnIndex: iter,
          callId: c.id,
          toolName: c.toolName,
          argsSummary: summarizeToolArgs(c.arguments),
          protocol: callProtocol,
        });
      }
    } else if (
      iter < iterationLimit()
      && turn.finishReason !== 'length'
      && /<tool_call|<function=|<<CALL_TOOL/i.test(turn.text)
    ) {
      // Distinguish malformed/unparsable tool markup from "model never called a tool".
      const parseFailId = uuidv7();
      req.context.emit({
        type: 'tool_stage',
        stage: 'detected',
        turnIndex: iter,
        callId: parseFailId,
        toolName: 'unknown',
        protocol: 'text',
      });
      req.context.emit({
        type: 'tool_stage',
        stage: 'parsed',
        turnIndex: iter,
        callId: parseFailId,
        toolName: 'unknown',
        protocol: 'text',
        isError: true,
        failureClass: 'FORMAT_ERROR',
        error: 'Model emitted tool-call markup that could not be parsed into a structured call.',
      });
      req.context.emit({
        type: 'tool_stage',
        stage: 'failed',
        turnIndex: iter,
        callId: parseFailId,
        toolName: 'unknown',
        protocol: 'text',
        isError: true,
        failureClass: 'FORMAT_ERROR',
        error: 'Model emitted tool-call markup that could not be parsed into a structured call.',
      });
    }

    // Record the assistant turn so the model sees its own actions. When the
    // provider made native tool calls, attach their normalized form so the
    // adapter can rebuild the exact assistant→tool transcript the API requires.
    if (req.nativeTools && calls.length > 0) {
      transcript.push({
        role: 'assistant',
        // The recovered markup is scaffolding; replaying it as assistant prose
        // alongside the structured call gives the provider contradictory input.
        content: [{ type: 'text', text: callsRecoveredFromText ? stripFallbackBlocks(turn.text) : turn.text }],
        toolCalls: calls.map((c) => ({
          id: c.id,
          name: c.toolName,
          // Preserve valid JSON verbatim; repair/fallback malformed raw bytes so
          // subsequent turns never fail with invalid function.arguments.
          arguments: ensureJsonArgumentsString(c.rawArguments, c.arguments),
          ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
        })),
        ...(turn.providerBlocks.length > 0 ? { providerBlocks: turn.providerBlocks } : {}),
      });
    } else {
      transcript.push({ role: 'assistant', content: [{ type: 'text', text: assistantProse(turn.text) }] });
    }

    // A server-tool turn can pause (`pause_turn`). That is not an answer: the
    // same transcript is sent once more so the provider can finish the turn,
    // and a second pause is treated as the end so this cannot loop.
    if (turn.finishReason === 'pause' && !pausedOnce) {
      pausedOnce = true;
      continue;
    }

    /*
     * An output-token cut is not an answer.
     *
     * It used to be treated as one: the half-written call was dropped by the
     * parser, no prose remained, the loop ended on "the model is finished" and
     * the run failed verification with nothing to show. The model is told what
     * was cut and how to send it smaller — a plan with fewer, shorter steps, or
     * a file written in parts — and gets a bounded number of continuations.
     */
    if (
      turn.finishReason === 'length'
      && calls.length === 0
      && lengthNudges < MAX_LENGTH_NUDGES
      && iter < iterationLimit()
      && !req.signal.aborted
    ) {
      lengthNudges += 1;
      const cutCall =
        /<(?:tool_call|function=|parameter=)|<<CALL_TOOL/i.test(turn.text)
        || (req.nativeTools && turn.text.trim().length === 0);
      continuingAnswer = !cutCall;
      transcript.push({ role: 'user', content: [{ type: 'text', text: truncationNudge(cutCall) }] });
      req.context.emit({ type: 'turn_end', turnIndex: iter });
      continue;
    }

    if (calls.length === 0) {
      // The model wants to finish. A claim that names an action with no
      // confirming tool result is asked about once before it is accepted.
      if (claimNudges < 1 && iter < iterationLimit() && !req.signal.aborted) {
        const unverified = findUnverifiedClaims(turn.text, invocations, offeredToolNames());
        if (unverified.length > 0) {
          claimNudges += 1;
          unverifiedClaims = unverified;
          transcript.push({ role: 'user', content: [{ type: 'text', text: claimNudge(unverified) }] });
          req.context.emit({ type: 'turn_end', turnIndex: iter });
          continue;
        }
      }

      // A changed workspace with no passing check since the last mutation is
      // not a completed task either: ask once for the verification step.
      const pending = gym?.verification();
      if (
        gym && pending?.required && !pending.passed
        && verificationNudges < maxVerificationNudges
        && iter < iterationLimit()
        && !req.signal.aborted
      ) {
        verificationNudges += 1;
        const hasWorkspaceExec = req.tools.some((tool) =>
          tool.definition.name === 'workspace_execute'
          || tool.definition.name === 'workspace_run_task'
          || tool.definition.name === 'execute_command',
        );
        transcript.push({ role: 'user', content: [{ type: 'text', text: verificationNudge(gym, hasWorkspaceExec) }] });
        req.context.emit({ type: 'turn_end', turnIndex: iter });
        continue;
      }

      // UI work with active design constraints is inspected on the actual
      // written files and, for HTML, on a real rendered layout; concrete
      // findings get one round to fix.
      if (req.design && iter < iterationLimit() && !req.signal.aborted) {
        const artifacts = collectWrittenUiArtifacts(invocations);
        if (artifacts.length > 0) {
          const report = await verifyDesignArtifactsWithRender({
            constraints: req.design.constraints,
            artifacts,
            render: req.design.render,
          });
          designVerification = report;
          if (report.verdict === 'needs_changes' && designVerificationNudges < 1) {
            designVerificationNudges += 1;
            transcript.push({ role: 'user', content: [{ type: 'text', text: renderDesignVerificationNudge(report) }] });
            req.context.emit({ type: 'turn_end', turnIndex: iter });
            continue;
          }
        }
      }

      // Only nudge on unfinished plan steps when running under task/agent verification tracking.
      const trackPlanGate = Boolean(req.taskId || req.gym || resolvedExecutionMode === 'agent');
      const unfinishedPlanSteps = activePlanSteps?.filter((step) => step.status === 'pending' || step.status === 'active') ?? [];
      const hasWorkToolCalls = invocations.some(
        (entry) => !entry.result.isError && entry.call.toolName !== 'update_plan' && entry.call.toolName !== 'ptc_status',
      );
      if (
        trackPlanGate
        && offeredToolNames().includes('update_plan')
        && unfinishedPlanSteps.length > 0
        && planNudges < maxPlanNudges
        && iter < iterationLimit()
        && !req.signal.aborted
      ) {
        planNudges += 1;
        const stepList = unfinishedPlanSteps.map((step) => `${step.id} (${step.title}) [${step.status}]`).join(', ');
        // A model that ignored the first reminder will not notice a cosmetically
        // identical second one, so the second states the consequence instead.
        const closing = planNudges > 1
          ? ' This is the final reminder: the run will finish with these steps reported as unfinished.'
          : '';
        transcript.push({
          role: 'user',
          content: [{
            type: 'text',
            text: (hasWorkToolCalls
              ? `[plan incomplete] The plan still has unfinished steps: ${stepList}. Complete or verify any remaining work, then call update_plan to mark every finished step "done" (or "blocked" with a reason) before giving your final answer.`
              : `[plan incomplete] The plan still has unfinished steps (${stepList}) and no execution tools ran yet. Execute any required tool work and call update_plan to mark finished steps "done" (or "blocked" if not applicable) before giving your final answer.`) + closing,
          }],
        });
        req.context.emit({ type: 'turn_end', turnIndex: iter });
        continue;
      }

      if (iter < iterationLimit() && !req.signal.aborted) {
        const steered = await applySteeringAtBoundary(iter, {
          atSafeBoundary: true,
          sideEffectInFlight: false,
          settled: false,
          canAnswerAside: false,
        });
        if (steered) {
          req.context.emit({ type: 'turn_end', turnIndex: iter });
          continue;
        }
      }

      req.context.emit({ type: 'turn_end', turnIndex: iter });
      endedOnToolTurn = false;
      break; // Model answered directly — done.
    }
    endedOnToolTurn = true;

    // Normalize and prepare every call before dispatching. Preparation is
    // deliberately sequential: loop guards, resume dedupe and the global tool
    // budget must be decided in the model's call order. Only execution fans
    // out, and only for tools that explicitly declare themselves parallel-safe.
    const prepared: PreparedCall[] = [];
    /** Latest failure in this turn, which is what recovery is asked about. */
    let turnFailure: TurnFailure | null = null;
    /** Anti-loop advisory text for calls that were allowed through with a warning. */
    const warnedCalls = new Map<string, string>();

    for (const rawCall of calls) {
      // A stop request must not be followed by even one more dispatched call.
      if (req.signal.aborted) throw new AgentAbort();
      // A malformed call never reaches execution, so its repetition is tracked
      // here: the same bytes cannot produce a different validation error.
      const invalidLoop = antiLoop.checkInvalid(rawCall.toolName, (rawCall.arguments ?? {}) as Record<string, unknown>);
      if (invalidLoop.blocked) {
        const reason = `[anti-loop:reparation_loop] This exact malformed call to "${rawCall.toolName}" has been rejected ${invalidLoop.attempts} time(s) with the same error${invalidLoop.lastError ? ` (${invalidLoop.lastError.slice(0, 200)})` : ''}. Re-sending the same arguments cannot succeed; change the arguments, use a different tool, or answer directly.`;
        req.context.emit({
          type: 'tool_stage',
          stage: 'failed',
          turnIndex: iter,
          callId: rawCall.id,
          toolName: rawCall.toolName,
          isError: true,
          failureClass: 'SCHEMA_ERROR',
          error: reason.slice(0, 500),
          protocol: callProtocol,
        });
        prepared.push({
          kind: 'refused',
          call: rawCall,
          result: { toolCallId: rawCall.id, output: reason, isError: true },
          category: 'validation',
          summary: 'refused repeated invalid call',
        });
        continue;
      }
      const repairContext: RepairContext = { provider: active.provider, model: active.model };
      const outcome = fallbackTable
        ? proposalToValidationResult(
            compileProposal({ calls: [rawCall], table: fallbackTable, availableTools: availableToolDefs, repairContext }),
            availableToolDefs,
          )
        : normalizeAndValidateToolCall({ ...rawCall, context: repairContext }, availableToolDefs);
      const call = outcome.canonicalCall;

      if (!outcome.ok) {
        // Validation/repair failed — do NOT execute the tool.
        const failedName = outcome.toolDefinition?.name ?? outcome.originalToolName;
        const failedContract = getToolContract(failedName);
        const failureClass = classifyFailure({
          toolName: failedName,
          contractHash: failedContract?.contractHash ?? '',
          effect: failedContract?.effects.kind ?? 'read_only',
          validationStatus: outcome.status,
          error: outcome.errors.join('; '),
        });
        if (outcome.status === 'rejected_unknown_tool') {
          req.context.emit({
            type: 'tool_stage',
            stage: 'resolved',
            turnIndex: iter,
            callId: call.id,
            toolName: failedName,
            rawToolName: rawCall.toolName,
            validationStatus: outcome.status,
            isError: true,
            failureClass,
            error: outcome.errors.join('; '),
            protocol: callProtocol,
          });
        } else {
          req.context.emit({
            type: 'tool_stage',
            stage: 'resolved',
            turnIndex: iter,
            callId: call.id,
            toolName: failedName,
            rawToolName: rawCall.toolName,
            protocol: callProtocol,
          });
          req.context.emit({
            type: 'tool_stage',
            stage: 'validated',
            turnIndex: iter,
            callId: call.id,
            toolName: failedName,
            validationStatus: outcome.status,
            isError: true,
            failureClass,
            error: outcome.errors.join('; '),
            protocol: callProtocol,
          });
        }
        req.context.emit({
          type: 'tool_stage',
          stage: 'failed',
          turnIndex: iter,
          callId: call.id,
          toolName: failedName,
          validationStatus: outcome.status,
          isError: true,
          failureClass,
          error: outcome.errors.join('; '),
          protocol: callProtocol,
        });
        turnFailure = {
          toolName: failedName,
          args: rawCall.arguments ?? {},
          evidence: {
            toolName: failedName,
            contractHash: failedContract?.contractHash ?? '',
            effect: failedContract?.effects.kind ?? 'read_only',
            validationStatus: outcome.status,
            error: outcome.errors.join('; '),
          },
        };
        antiLoop.recordInvalid(failedName, (rawCall.arguments ?? {}) as Record<string, unknown>, outcome.errors.join('; '));
        const text = [
          `[tool_validation_error tool="${outcome.originalToolName}"]`,
          `Validation failed (${outcome.errorCategory || 'schema'}):`,
          ...outcome.errors.map((e) => `  - ${e}`),
          '',
          `Expected schema for "${outcome.toolDefinition?.name ?? outcome.originalToolName}":`,
          outcome.schemaHint,
          'Please correct your arguments and call the tool again with valid arguments, or answer directly.',
        ].join('\n');
        const errorDetail = outcome.errors.join('; ') || `invalid arguments for ${failedName}`;
        prepared.push({
          kind: 'invalid',
          call,
          text,
          summary: `validation failed: ${outcome.errors[0] ?? 'invalid arguments'}`,
          errorDetail,
        });
        continue;
      }

      // Authorized but not advertised: refuse without executing and name the
      // discovery tool, so the model has a concrete next step, not a dead end.
      if (disclosure && withheld.has(call.toolName) && !visible.has(call.toolName)) {
        req.context.emit({
          type: 'tool_stage',
          stage: 'resolved',
          turnIndex: iter,
          callId: call.id,
          toolName: call.toolName,
          isError: true,
          failureClass: 'CAPABILITY_MISSING',
          error: `Tool "${call.toolName}" is withheld by progressive disclosure.`,
          protocol: callProtocol,
        });
        prepared.push({
          kind: 'invalid',
          call,
          text: withheldToolMessage(call.toolName),
          summary: `withheld: ${call.toolName}`,
          errorDetail: `Tool "${call.toolName}" is withheld by progressive disclosure.`,
        });
        continue;
      }

      req.context.emit({
        type: 'tool_stage',
        stage: 'resolved',
        turnIndex: iter,
        callId: call.id,
        toolName: call.toolName,
        rawToolName: rawCall.toolName,
        protocol: callProtocol,
      });
      req.context.emit({
        type: 'tool_stage',
        stage: 'validated',
        turnIndex: iter,
        callId: call.id,
        toolName: call.toolName,
        validationStatus: outcome.status,
        protocol: callProtocol,
      });

      // ── Anti-loop guard ───────────────────────────────────────
      const sig = callSignature(call.toolName, call.arguments ?? {});
      // Pure reads and declared polls are legitimately repeated; the guard is
      // for a model retrying an operation that cannot produce new information.
      const repeatableDefinition =
        toolByName.get(call.toolName)?.definition ?? getToolSpec(call.toolName)?.definition;
      const repeatable = repeatableDefinition?.idempotentPoll === true
        || repeatableDefinition?.sideEffect === 'none';
      const effect: ToolEffect = repeatable ? 'read_only' : repeatableDefinition ? 'write' : 'unknown';
      // The state this call last observed changed under it: expire that history
      // so the guard treats this as a fresh observation instead of reusing a
      // pre-edit result or calling an honest re-read a loop.
      if (repeatable && !observationIsFresh(sig, call.arguments ?? {})) {
        antiLoop.expire(call.toolName, call.arguments ?? {});
      }
      const loop = antiLoop.check({ toolName: call.toolName, args: call.arguments ?? {}, effect, repeatable });
      const priorCount = loop.occurrences;
      if (loop.intervention === 'terminate') {
        // Every strategy has already failed the same way: stop after this turn
        // instead of spending the rest of the budget on it.
        loopTerminated = true;
        prepared.push({
          kind: 'refused',
          call,
          result: { toolCallId: call.id, output: `[anti-loop:${loop.kind}] ${loop.reason}`, isError: true },
          category: 'validation',
          summary: loop.reason,
          sig,
        });
        continue;
      }
      if (loop.intervention === 'block') {
        prepared.push({
          kind: 'refused',
          call,
          result: {
            toolCallId: call.id,
            output: `Refused: ${loop.reason} Change the arguments meaningfully, use a different tool, or give your final answer now.`,
            isError: true,
          },
          category: 'validation',
          summary: 'refused duplicate call',
          sig,
        });
        continue;
      }
      if (loop.intervention === 'reuse') {
        const previous = latestSuccessBySig.get(sig);
        if (previous) {
          const reused: ToolResult = {
            ...previous.result,
            toolCallId: call.id,
            output: `${toolResultText(previous.result)}\n\n[anti-loop] ${loop.reason} The earlier observation is reused and nothing was executed.`,
          };
          prepared.push({ kind: 'reuse', call, result: reused, sig, fromResume: false });
          continue;
        }
      }
      if (loop.intervention === 'warn' || loop.intervention === 'request_replan') {
        warnedCalls.set(call.id, loop.reason);
      }

      // ── Resume dedupe ─────────────────────────────────────────
      const prior = priorBySignature.get(sig);
      const priorDefinition = toolByName.get(call.toolName)?.definition ?? getToolSpec(call.toolName)?.definition;
      if (prior && mayReuseOnResume(priorDefinition)) {
        const result: ToolResult = {
          toolCallId: call.id,
          output: `${prior.output}\n\n[resumed] This call already ran before the interruption and was NOT executed again.`,
          isError: prior.isError,
        };
        prepared.push({ kind: 'reuse', call, result, sig, fromResume: true });
        continue;
      }

      // ── Tool budget ───────────────────────────────────────────
      if (dispatchedCalls >= budget.limits().maxToolCalls) {
        const limit = budget.limits().maxToolCalls;
        const result: ToolResult = {
          toolCallId: call.id,
          output: `Tool budget exhausted after ${limit} calls. Use the observations already returned and answer now.`,
          isError: true,
        };
        prepared.push({
          kind: 'refused',
          call,
          result,
          category: 'budget',
          summary: 'tool budget exhausted',
          sig,
        });
        continue;
      }
      dispatchedCalls += 1;
      budget.spendToolCall();
      prepared.push({ kind: 'dispatch', call, tool: toolByName.get(call.toolName), priorCount, sig, repairContext, validationNotes: outcome.notes ?? [] });
    }

    const dispatches = prepared.filter(
      (item): item is Extract<PreparedCall, { kind: 'dispatch' }> => item.kind === 'dispatch',
    );
    if (req.drainSteering && dispatches.length > 0) {
      const hasMutatingDispatch = dispatches.some((item) => {
        const def = item.tool?.definition;
        if (!def) return false;
        if (def.sideEffect !== undefined) return def.sideEffect !== 'none';
        return (getToolContract(item.call.toolName)?.effects.kind ?? 'read_only') !== 'read_only';
      });
      if (hasMutatingDispatch) {
        await req.drainSteering({
          atSafeBoundary: false,
          sideEffectInFlight: true,
          settled: false,
          canAnswerAside: false,
        });
      }
    }
    const parallelLimit = Math.max(1, req.maxParallelToolCalls ?? 12);
    const outcomes = new Map<string, CallOutcome>();
    const readCoordinator = new ToolReadCoordinator(0);
    const toolScheduler = new ToolScheduler(
      {
        maxConcurrent: parallelLimit,
        perDomainLimits: { 'net:web': Math.min(parallelLimit, 8) },
      },
      readCoordinator,
    );
    let linearBarrierFailure: { toolName: string; path?: string; error: string } | null = null;

    const scheduledTasks: Array<ScheduledToolTask<CallOutcome>> = dispatches.map((item) => {
      const def = item.tool?.definition;
      return {
        id: item.call.id,
        toolName: item.call.toolName,
        args: item.call.arguments,
        sideEffect: def?.sideEffect,
        parallelSafe: def?.parallelSafe,
        requiresApproval: def?.requiresApproval,
        cacheKey: def?.sideEffect === 'none' && def?.parallelSafe === true ? item.sig : undefined,
        signal: req.signal,
        rebind: (shared, callId) => ({
          result: { ...shared.result, toolCallId: callId },
          record: { ...shared.record, invocationId: callId, attempts: 0 },
        }),
        execute: async (): Promise<CallOutcome> => {
          const outcome = await executeCall(item.tool, item.call, req, iter);
          if (outcome.result.isError && def?.parallelSafe !== true) {
            const failedPath = typeof item.call.arguments?.path === 'string' ? item.call.arguments.path : undefined;
            if (item.call.toolName === 'write_file' || item.call.toolName === 'edit_file' || item.call.toolName === 'run_code' || item.call.toolName === 'run_shell') {
              linearBarrierFailure = {
                toolName: item.call.toolName,
                ...(failedPath ? { path: failedPath } : {}),
                error: toolResultText(outcome.result).slice(0, 200),
              };
            }
          }
          return outcome;
        },
      };
    });

    const dispatchById = new Map(dispatches.map((d) => [d.call.id, d]));
    const batchResults = await toolScheduler.runBatch(scheduledTasks, {
      signal: req.signal,
      shouldAbort: () => req.signal.aborted,
      onStart: (task) => {
        const item = dispatchById.get(task.id);
        if (!item) return;
        req.context.emit({ type: 'tool_call', call: item.call });
        pendingOpNames.add(item.call.toolName);
      },
      shouldSkip: (task) => {
        if (!linearBarrierFailure) return undefined;
        const item = dispatchById.get(task.id);
        if (!item) return undefined;
        const targetPath = typeof item.call.arguments?.path === 'string' ? item.call.arguments.path : undefined;
        const dependsOnFailedFile = Boolean(targetPath && linearBarrierFailure.path && targetPath === linearBarrierFailure.path);
        const dependsOnFailedMutation =
          (item.call.toolName === 'run_code' || item.call.toolName === 'run_shell')
          && (linearBarrierFailure.toolName === 'write_file' || linearBarrierFailure.toolName === 'edit_file');
        if (!dependsOnFailedFile && !dependsOnFailedMutation) return undefined;
        const skipMsg = `Skipped "${item.call.toolName}" because earlier linear step "${linearBarrierFailure.toolName}" failed: ${linearBarrierFailure.error}`;
        return {
          result: { toolCallId: item.call.id, output: skipMsg, isError: true },
          record: {
            invocationId: item.call.id,
            toolName: item.call.toolName,
            taskId: req.taskId ?? null,
            agentId: req.agentId ?? null,
            startedAt: Date.now(),
            finishedAt: Date.now(),
            durationMs: 0,
            status: 'error' as const,
            errorCategory: 'validation' as const,
            attempts: 0,
            outputSummary: skipMsg.slice(0, 200),
          },
        };
      },
    });
    for (const [callId, outcome] of batchResults) {
      outcomes.set(callId, outcome);
    }

    let executionFailures = 0;
    /** Calls this turn that were rejected before dispatch (validation/refusal). */
    let turnBlocked = 0;
    /** Dispatches this turn that returned a usable result. */
    let turnSuccesses = 0;
    /** A successful call returned output this run had not seen before. */
    let turnNewInformation = false;
    for (const item of prepared) {
      if (item.kind === 'invalid') {
        turnBlocked += 1;
        lastFailure = { toolName: item.call.toolName, error: item.errorDetail };
        req.context.emit({ type: 'tool_call', call: { ...item.call, status: 'failed' } });
        const result: ToolResult = {
          toolCallId: item.call.id,
          output: item.text,
          isError: true,
        };
        pushInvocation(item.call, result, undefined, item.text);
        records.push({
          invocationId: item.call.id,
          toolName: item.call.toolName,
          taskId: req.taskId ?? null,
          agentId: req.agentId ?? null,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          durationMs: 0,
          status: 'error',
          errorCategory: 'validation',
          attempts: 0,
          outputSummary: item.summary,
        });
        req.context.emit({ type: 'tool_result', callId: item.call.id, result });

        if (req.nativeTools) {
          transcript.push({
            role: 'tool',
            toolCallId: item.call.id,
            toolName: item.call.toolName,
            content: [{ type: 'text', text: item.text }],
          });
        } else {
          transcript.push({
            role: 'user',
            content: [{
              type: 'text',
              text: `[tool_validation_error name="${item.call.toolName}" error]\n${item.text}\n\nContinue: call the tool again with corrected arguments using the <<CALL_TOOL>> protocol, or give the final answer.`,
            }],
          });
        }
        continue;
      }

      if (item.kind === 'refused') {
        turnBlocked += 1;
        const refusedText = toolResultText(item.result);
        lastFailure = { toolName: item.call.toolName, error: refusedText || item.summary };
        req.context.emit({ type: 'tool_call', call: { ...item.call, status: 'failed' } });
        pushInvocation(item.call, item.result, item.sig, refusedText);
        records.push({
          invocationId: item.call.id,
          toolName: item.call.toolName,
          taskId: req.taskId ?? null,
          agentId: req.agentId ?? null,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          durationMs: 0,
          status: 'error',
          errorCategory: item.category,
          attempts: 0,
          outputSummary: item.summary,
        });
        req.context.emit({ type: 'tool_result', callId: item.call.id, result: item.result });
        await pushObservation(transcript, req.nativeTools, item.call, req.context.conversationId, item.result);
        continue;
      }

      if (item.kind === 'reuse') {
        const reusedText = toolResultText(item.result);
        req.context.emit({ type: 'tool_call', call: item.call });
        pushInvocation(item.call, item.result, item.sig, reusedText);
        records.push({
          invocationId: item.call.id,
          toolName: item.call.toolName,
          taskId: req.taskId ?? null,
          agentId: req.agentId ?? null,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          durationMs: 0,
          status: 'reused',
          attempts: 0,
          outputSummary: `${item.fromResume ? 'reused pre-resume result' : 'reused identical observation'}: ${clampToolOutput(reusedText, 200)}`,
        });
        req.context.emit({ type: 'tool_result', callId: item.call.id, result: item.result });
        await pushObservation(transcript, req.nativeTools, item.call, req.context.conversationId, item.result);
        continue;
      }

      const outcome = outcomes.get(item.call.id);
      if (!outcome) { pendingOpNames.delete(item.call.toolName); continue; }
      pendingOpNames.delete(item.call.toolName);
      // A repaired call counts as executed only when the tool actually ran.
      recordRepairExecutionOutcome(item.call.toolName, item.repairContext ?? null, !outcome.result.isError);
      const { result, record } = outcome;
      // Measure the result before any harness advisory is prepended: an
      // advisory changes the text, and treating that as new information would
      // mask the very repetition the advisory is about.
      const rawResultText = toolResultText(result);
      const resultSig = outputSignature(rawResultText);
      const seenKey = `${item.call.toolName}:${resultSig}`;
      const newInformation = !result.isError && !seenOutputs.has(seenKey);
      if (newInformation) {
        seenOutputs.add(seenKey);
        turnNewInformation = true;
      }
      // The executor above validated the complete plan. One state-change event
      // is what the plan panel listens to, on both run routes.
      if (item.call.toolName === 'update_plan' && !result.isError) {
        const plan = parsePlanSteps(item.call.arguments?.steps, { singleActive: true });
        if (plan.ok) {
          activePlanSteps = plan.steps;
          req.context.emit({ type: 'plan_updated', steps: plan.steps });
        }
        // Rewriting the checklist is not doing the work: a plan that oscillates
        // or is republished unchanged is reported as a planning loop.
        const planLoop = antiLoop.observePlan(callSignature('update_plan', item.call.arguments ?? {}));
        if (planLoop && (planLoop.intervention === 'warn' || planLoop.intervention === 'request_replan')) {
          transcript.push({
            role: 'user',
            content: [{ type: 'text', text: `[anti-loop:planning_loop] ${planLoop.reason} Execute a step now; do not revise the plan again until work has been completed and verified.` }],
          });
        }
      }
      for (const file of changedFilesFromResult(result)) changedFiles.add(file);
      collectCompactionFacts(item.call, result, rawResultText, { shellTaskIds, readStateByPath, spillRefs });
      // Informational validation notes (e.g. an applied default) ride the
      // model-visible result; they never change what executed.
      if (item.validationNotes && item.validationNotes.length > 0 && typeof result.output === 'string') {
        result.output = [...item.validationNotes.map((note) => `[note] ${note}`), result.output].join('\n\n');
      }
      /*
       * Record what this call observed. A mutation advances the epoch and
       * stamps every path it reports or names, which is what makes earlier
       * reads of those paths stale; every dispatched result stamps the epoch
       * it saw, so a read taken after the edit stays reusable.
       */
      const definition = item.tool?.definition;
      const mutating = definition !== undefined && (
        (definition.sideEffect !== undefined && definition.sideEffect !== 'none')
        || (definition.sideEffect === undefined
          && (getToolContract(item.call.toolName)?.effects.kind ?? 'read_only') !== 'read_only')
      );
      if (mutating && record.status !== 'cancelled') {
        mutationEpoch += 1;
        const touched = [...new Set([
          ...changedFilesFromResult(result).map(normalizePath),
          ...pathsFromArguments(item.call.arguments ?? {}),
        ])];
        if (touched.length === 0) opaqueMutationEpoch = mutationEpoch;
        for (const path of touched) pathMutatedAt.set(path, mutationEpoch);
      }
      observedAtEpoch.set(item.sig, mutationEpoch);
      // Advisory before the hard refusal: tell the model it is repeating itself
      // while it can still choose to reuse the earlier observation. The trigger
      // point is the harness policy's `retry.repeat_advice` knob, so a promoted
      // policy value changes what happens here instead of only being stored.
      const advisoryAt = preparation?.policy.repeatAdviceAt ?? 2;
      const loopWarning = warnedCalls.get(item.call.id);
      let advisoryPrepended = false;
      if (loopWarning && typeof result.output === 'string') {
        result.output = `[anti-loop] ${loopWarning}\n\n${result.output}`;
        advisoryPrepended = true;
        intelligence?.recordRepeatWarning();
      } else if (item.priorCount + 1 >= advisoryAt && typeof result.output === 'string') {
        result.output = `[advisory] This is identical call #${item.priorCount + 1} with the same arguments; its result has not changed. Reuse the earlier result instead of calling again.\n\n${result.output}`;
        advisoryPrepended = true;
        intelligence?.recordRepeatWarning();
      }
      if (gym) {
        const node = gym.observeToolResult(classifyToolCall(item.call), result, {
          actionId: item.call.id,
          durationMs: record.durationMs,
        });
        req.context.emit({ type: 'trajectory_step', node });
      }
      const checkpointText = advisoryPrepended && typeof result.output === 'string' ? result.output : rawResultText;
      pushInvocation(item.call, result, item.sig, checkpointText);
      records.push(record);
      if (record.status === 'success' || record.status === 'reused') turnSuccesses += 1;
      // Report the executed outcome to anti-loop. Progress is a successful
      // call that produced output this run has not seen, or a changed file —
      // a legitimately iterative run keeps resetting its repetition streak.
      antiLoop.record({
        toolName: item.call.toolName,
        args: item.call.arguments ?? {},
        success: !result.isError,
        outputSignature: resultSig,
        ...(result.isError ? { errorSignature: rawResultText } : {}),
        progress: changedFilesFromResult(result).length > 0 || newInformation,
      });
      req.context.emit({ type: 'tool_result', callId: item.call.id, result });
      await pushObservation(transcript, req.nativeTools, item.call, req.context.conversationId, result);
      req.context.emit({
        type: 'tool_stage',
        stage: 'added_to_context',
        turnIndex: iter,
        callId: item.call.id,
        toolName: item.call.toolName,
        protocol: callProtocol,
      });
      pendingContinuationCall = { id: item.call.id, toolName: item.call.toolName };
      if (record.status === 'error' || record.status === 'timeout') {
        executionFailures += 1;
        lastFailure = { toolName: item.call.toolName, error: toolFailureText(result) };
        const failedContract = getToolContract(item.call.toolName);
        turnFailure = {
          toolName: item.call.toolName,
          args: item.call.arguments ?? {},
          evidence: {
            toolName: item.call.toolName,
            contractHash: failedContract?.contractHash ?? '',
            effect: failedContract?.effects.kind ?? 'read_only',
            error: toolFailureText(result),
            timedOut: record.status === 'timeout',
            attempts: record.attempts,
          },
        };
      }
    }

    if (pendingRecovery) {
      if (turnSuccesses > 0) {
        req.context.emit({
          type: 'recovery_attempt',
          failureClass: pendingRecovery.failureClass,
          strategy: pendingRecovery.strategy,
          fingerprint: pendingRecovery.fingerprint,
          outcome: 'recovered',
          reason: `Turn succeeded after recovery strategy "${pendingRecovery.strategy}".`,
          toolName: pendingRecovery.toolName,
        });
        pendingRecovery = null;
      } else if (executionFailures + turnBlocked > 0) {
        req.context.emit({
          type: 'recovery_attempt',
          failureClass: pendingRecovery.failureClass,
          strategy: pendingRecovery.strategy,
          fingerprint: pendingRecovery.fingerprint,
          outcome: 'failed',
          reason: `Subsequent turn failed without recovery after "${pendingRecovery.strategy}".`,
          toolName: pendingRecovery.toolName,
        });
        pendingRecovery = null;
      }
    }

    // The budget only grows for a run that can show progress, and the growth is
    // bounded by its hard ceiling. A failing or repetitive turn grows nothing.
    const expansion = budget.observeTurn({
      successes: turnSuccesses,
      failures: executionFailures + turnBlocked,
      newInformation: turnNewInformation,
    });
    budget.spendFailures(executionFailures + turnBlocked);
    if (expansion) {
      req.context.emit({
        type: 'context_stage',
        stage: 'budget_expanded',
        detail: `step budget ${expansion.from.maxIterations}→${expansion.to.maxIterations}, tool budget ${expansion.from.maxToolCalls}→${expansion.to.maxToolCalls}: ${expansion.reason}`,
      });
    }

    // Report every dispatch this turn to the intelligence runtime, so a run
    // that later fails still produces a learnable experience (RSI depends on
    // failure trajectories, not only successful ones).
    if (intelligence) {
      for (const record of records.slice(trackedRecordCount)) {
        intelligence.recordInvocation({
          toolName: record.toolName,
          status: record.status,
          ...(record.errorCategory ? { errorCategory: record.errorCategory } : {}),
          durationMs: record.durationMs,
          attempts: record.attempts,
        });
      }
      trackedRecordCount = records.length;
    }

    // Persist reusable observations after every turn, so a reclaimed run can
    // resume instead of re-running side-effect-free tools from a cold start.
    if (req.onCheckpoint) {
      const lastCall = invocations[invocations.length - 1]?.call;
      try {
        req.onCheckpoint({
          // Keep turns already spent before a resume so budget recovery stays honest.
          turn: (req.initialTurn ?? 0) + iter,
          invocations: checkpointRecords ? [...checkpointRecords] : [],
        });
        if (lastCall) {
          req.context.emit({
            type: 'tool_stage',
            stage: 'persisted',
            turnIndex: iter,
            callId: lastCall.id,
            toolName: lastCall.toolName,
            protocol: callProtocol,
          });
        }
      } catch (error) {
        console.warn('[runner] checkpoint hook failed', error);
        const errorDetails = normalizeError(error, {
          component: 'agent-runner',
          operation: 'checkpoint.persist',
          stage: 'tool_execution',
          branch: 'checkpoint',
          details: {
            taskId: req.taskId ?? null,
            agentId: req.agentId ?? null,
            toolCallId: lastCall?.id ?? null,
            toolName: lastCall?.toolName ?? null,
          },
          recoveryContext: { category: 'checkpoint' },
        });
        if (lastCall) {
          req.context.emit({
            type: 'tool_stage',
            stage: 'persisted',
            turnIndex: iter,
            callId: lastCall.id,
            toolName: lastCall.toolName,
            isError: true,
            error: error instanceof Error ? error.message : String(error),
            errorDetails,
            protocol: callProtocol,
          });
        }
      }
    }

    // A run that keeps failing the same way should change strategy, not spend
    // the remaining budget on identical retries. The controller classifies the
    // failure deterministically and returns a mechanism that has not been tried;
    // the model still chooses the tool, but not the same failing mechanism.
    if ((executionFailures + turnBlocked) >= 2 && replans < 2 && iterationLimit() - iter > 2 && !req.signal.aborted) {
      const failure = turnFailure;
      const decision = failure
        ? recovery.next(failure.evidence, {
            toolName: failure.toolName,
            contractHash: failure.evidence.contractHash,
            protocol: req.nativeTools ? 'native' : 'framed_text',
            argsHash: callSignature(failure.toolName, failure.args),
          })
        : null;
      if (failure && decision) {
        const failureClass = classifyFailure(failure.evidence);
        const strategy = decision.action === 'recover' ? decision.strategy.kind : decision.action;
        const fingerprint = 'fingerprint' in decision ? decision.fingerprint : '';
        const outcome = decision.action === 'recover'
          ? 'selected'
          : decision.action === 'suspend'
            ? 'suspended'
            : decision.action === 'stop'
              ? 'stopped'
              : 'skipped';
        const reason = decision.action === 'recover'
          ? decision.strategy.reason
          : decision.action === 'reconcile'
            ? 'non-idempotent or unknown effect requires reconciliation'
            : decision.reason;
        req.context.emit({
          type: 'recovery_attempt',
          failureClass,
          strategy,
          fingerprint,
          outcome,
          reason,
          toolName: failure.toolName,
        });
        if (decision.action === 'recover') {
          pendingRecovery = { failureClass, strategy, fingerprint, toolName: failure.toolName };
        }
      }
      replans += 1;
      // A nudge buys one model call. Charging it keeps "recovery is a bounded
      // strategy search" true instead of an unbounded source of extra turns.
      recovery.charge({ llmCalls: 1 });
      transcript.push({
        role: 'user',
        content: [{ type: 'text', text: recoveryNudge(decision, failure?.toolName ?? null) }],
      });
    }

    /*
     * ── Progress watchdog ─────────────────────────────────────────
     *
     * The recovery controller reads clustered failures — two in one turn. A run
     * that fails once per turn is never clustered, so it could spend its entire
     * step and tool budget on differently-worded calls that fail the same way
     * and only then fail verification: minutes of work, no answer, a red plan.
     *
     * Progress is a usable tool result or prose. Two turns without either earns
     * one prompt naming what is blocked; a third — or six failed calls since the
     * last success — stops the loop, so the closing turn reports the stuck step
     * while there is still something to report.
     */
    const turnFailures = executionFailures + turnBlocked;
    const turnFailed = turnFailures > 0 && turnSuccesses === 0 && !turn.text.trim();
    if (turnFailed) failingTurns += 1;
    else failingTurns = 0;
    if (turnSuccesses > 0) failedCalls = 0;
    else failedCalls += turnFailures;

    if (turnFailed && !stuckNudged && failingTurns >= 2) {
      stuckNudged = true;
      transcript.push({ role: 'user', content: [{ type: 'text', text: stuckNudge(lastFailure) }] });
    }
    if (failingTurns >= MAX_FAILING_TURNS || failedCalls >= MAX_FAILED_CALLS) {
      stopReason = 'stuck';
      req.context.emit({ type: 'turn_end', turnIndex: iter });
      break;
    }

    if (loopTerminated) {
      // The anti-loop layer has seen every strategy fail the same way. Report
      // the stuck step while there is still something to report.
      stopReason = 'stuck';
      req.context.emit({ type: 'turn_end', turnIndex: iter });
      break;
    }

    const turnReuseOnly = prepared.length > 0 && dispatches.length === 0 && turnBlocked === 0 && !turn.text.trim();
    if (turnReuseOnly) reuseOnlyTurns += 1;
    else reuseOnlyTurns = 0;
    if (reuseOnlyTurns >= 3) {
      req.context.emit({ type: 'turn_end', turnIndex: iter });
      break;
    }

    // ── Budget awareness ─────────────────────────────────────────
    // Warn at 75% and 90% so the model plans a finish, instead of discovering
    // the cap only when the loop stops accepting calls.
    const used = ((req.initialTurn ?? 0) + iter + 1) / Math.max(1, iterationLimit());
    if (used >= 0.75 && lastNudgedAt < 75) {
      lastNudgedAt = 75;
      req.context.emit({
        type: 'context_stage',
        stage: 'budget_warning',
        detail: '75% of step budget used',
      });
      transcript.push({
        role: 'user',
        content: [{
          type: 'text',
          text: '[system] About three quarters of the step budget is used. Start converging: prefer one batched tool call over several, and plan to write the final answer soon.',
        }],
      });
    } else if (used >= 0.9 && lastNudgedAt < 90) {
      lastNudgedAt = 90;
      req.context.emit({
        type: 'context_stage',
        stage: 'budget_warning',
        detail: '90% of step budget used',
      });
      transcript.push({
        role: 'user',
        content: [{
          type: 'text',
          text: '[system] The step budget is nearly used. Do not start new lines of work; finish with what you have and state what remains.',
        }],
      });
    }

    req.context.emit({ type: 'turn_end', turnIndex: iter });
  }

  // ── Forced answer turn ───────────────────────────────────────
  // The loop can exhaust its budget on a turn that only made tool calls,
  // leaving the user with tool cards and no answer. Run one final tools-off
  // turn so the run always ends in grounded prose.
  if (stopReason === 'done') {
    if (req.wrapUp?.aborted) stopReason = 'wrap_up';
    else if (dispatchedCalls >= budget.limits().maxToolCalls) stopReason = 'tool_calls';
    else if (iterations > iterationLimit() && (endedOnToolTurn || !stripFallbackBlocks(finalText).trim())) {
      stopReason = 'iterations';
    }
  }
  // A token-ceiling stop already produced its answer and its notice; asking
  // for another turn there would spend exactly the budget it just refused to
  // exceed (and overwrite the notice).
  const needsClosingAnswer = endedOnToolTurn
    || stopReason === 'wrap_up' || stopReason === 'iterations' || stopReason === 'tool_calls'
    || stopReason === 'stuck'
    || (!stripFallbackBlocks(finalText).trim() && (invocations.length > 0 || finalThinking.trim().length > 0));

  if (needsClosingAnswer && !req.signal.aborted) {
    const budgetSpent = stopReason === 'wrap_up' || stopReason === 'iterations' || stopReason === 'tool_calls'
      || (stopReason === 'budget' && !budgetStop);
    transcript.push({
      role: 'user',
      content: [{
        type: 'text',
        text: stopReason === 'stuck'
          ? `The run stopped because it was not making progress: ${failedCalls} call(s) failed without a success in between${lastFailure ? `, most recently "${lastFailure.toolName}" (${lastFailure.error.replace(/\s+/g, ' ').slice(0, 240)})` : ''}. Do not retry it. Using only the results above, give the best complete answer you can, then a "## Not finished" section naming the exact step that is blocked and what would unblock it. Do not claim work you did not verify.`
          : budgetSpent
            ? 'Your working budget for this run is used up. Do not call tools. Using only the results above, give the best complete answer you can. Then add a section "## Not finished" listing concrete remaining steps. Do not say you are unable to help — report what was done and what is left.'
            : invocations.length > 0
              ? 'Tool use is now disabled for this turn. Using only the tool results above, give the complete final answer to the original request. Report any tool failure honestly instead of claiming success.'
              : 'Provide your concise final answer directly to the user now.',
      }],
    });
    const closingTurnIndex = iterations;
    req.context.emit({
      type: 'turn_started',
      turnIndex: closingTurnIndex,
      provider: active.provider,
      model: active.model,
      toolCount: 0,
    });
    const closingWireTools = req.nativeTools ? wireToolsFor(active.provider) : [];

    if (pendingContinuationCall) {
      req.context.emit({
        type: 'tool_stage',
        stage: 'continuation_started',
        turnIndex: closingTurnIndex,
        callId: pendingContinuationCall.id,
        toolName: pendingContinuationCall.toolName,
        protocol: req.nativeTools ? 'native' : 'text',
      });
      pendingContinuationCall = null;
    }

    try {
      const closing = await streamTurn(
        {
          ...req,
          parameters: {
            ...req.parameters,
            ...(req.parameters?.thinkingEnabled ? { thinkingLevel: 'low' as const } : {}),
          },
          provider: active.provider,
          model: active.model,
          nativeTools: req.nativeTools && closingWireTools.length > 0,
        },
        transcript,
        closingWireTools,
        false,
        undefined,
        undefined,
        'none',
        closingTurnIndex,
      );
      usage = mergeUsage(usage, closing.usage);
      intelligence?.recordUsage(usage);
      const cleanClosing = stripFallbackBlocks(closing.text);
      if (cleanClosing.trim()) {
        finalText = cleanClosing;
      } else if (invocations.length > 0 && (!stripFallbackBlocks(finalText).trim() || stopReason === 'stuck')) {
        const summary = buildToolFallbackSummary();
        const prefix = stripFallbackBlocks(finalText).trim();
        const delta = prefix ? `\n\n${summary}` : summary;
        finalText = prefix ? `${prefix}${delta}` : summary;
        req.context.emit({ type: 'text_delta', text: delta });
      }
      if (closing.thinking) finalThinking = closing.thinking;
      finishReason = closing.finishReason;
      iterations += 1;
    } catch (closingError) {
      if (req.signal.aborted || invocations.length === 0) throw closingError;
      if (!stripFallbackBlocks(finalText).trim() || stopReason === 'stuck') {
        const summary = buildToolFallbackSummary(closingError);
        const prefix = stripFallbackBlocks(finalText).trim();
        const delta = prefix ? `\n\n${summary}` : summary;
        finalText = prefix ? `${prefix}${delta}` : summary;
        req.context.emit({ type: 'text_delta', text: delta });
      }
      iterations += 1;
    } finally {
      req.context.emit({ type: 'turn_end', turnIndex: closingTurnIndex });
    }
  }
  } catch (error) {
    /*
     * A failed run is the most informative experience there is, and it used to
     * be discarded: the executor recorded "failed" with no trajectory, so the
     * improvement loop could only ever learn from what already worked. Record
     * the real tool records and usage here, before the error leaves the loop.
     */
    await intelligence?.finishUnsuccessful(req.signal.aborted ? 'aborted' : 'failed', {
      iterations,
      replans,
      invocations: records.map((record) => ({
        toolName: record.toolName,
        status: record.status,
        ...(record.errorCategory ? { errorCategory: record.errorCategory } : {}),
        durationMs: record.durationMs,
        attempts: record.attempts,
      })),
      usage,
      reason: error instanceof Error ? error.message : String(error),
    }).catch((finishError: unknown) => {
      console.warn('[intelligence] failed-run collection failed', finishError);
    });
    /*
     * A run that stops or fails used to leave nothing behind but an error: the
     * budget it spent, the loops it detected and how long Stop took to reach
     * execution were all discarded with the throw. Record them here — through
     * the event stream for observability, and on the error for the host — so a
     * cancelled run is measurable instead of a blind spot.
     */
    const telemetry = executionTelemetry();
    req.context.emit({
      type: 'run_telemetry',
      status: req.signal.aborted ? 'cancelled' : 'failed',
      telemetry,
    });
    if (error && typeof error === 'object') {
      (error as { telemetry?: ExecutionTelemetry }).telemetry = telemetry;
    }
    throw error;
  }

  // Strip fallback markup before final emptiness fallback so a call-only reply still yields a grounded summary.
  finalText = stripFallbackBlocks(finalText);
  if (!finalText.trim() && invocations.length > 0) {
    finalText = buildToolFallbackSummary();
    req.context.emit({ type: 'text_delta', text: finalText });
  }

  // Still unconfirmed after the follow-up: mark it partial rather than letting
  // an unsupported claim read as a completed action.
  const remainingClaims = findUnverifiedClaims(finalText, invocations, offeredToolNames());
  if (remainingClaims.length > 0) {
    unverifiedClaims = remainingClaims;
    finalText = `${finalText}${unverifiedSuffix(remainingClaims)}`;
  }

  const telemetry: ExecutionTelemetry = executionTelemetry();

  const result: AgentRunResult = {
    text: finalText,
    stopReason,
    thinking: finalThinking,
    usage,
    toolInvocations: invocations,
    invocations: records,
    iterations,
    ...(finishReason ? { finishReason } : {}),
    ...(gym ? { trajectory: gym.snapshot, verification: gym.verification() } : {}),
    ...(designVerification ? { designVerification } : {}),
    ...(watchdog && watchdog.all.length > 0 ? { handoffs: [...watchdog.all] } : {}),
    ...(budgetStop ? { budgetStop } : {}),
    ...(unverifiedClaims.length > 0 ? { unverifiedClaims } : {}),
    telemetry,
  };

  if (learning) {
    const experience = await learning.record({
      goal: goalText,
      invocations: records,
      iterations,
      verification: result.verification ? { passed: result.verification.passed } : null,
      startedAt,
    });
    result.learning = {
      advice: learnedAdvice,
      experienceId: experience?.id ?? null,
      policyVersion: learnedAdvice?.policyVersion ?? null,
    };
  }
  if (replans > 0) result.replans = replans;

  if (intelligence) {
    const outcome = result.verification
      ? (result.verification.passed ? 'verified' as const : 'failed' as const)
      : 'completed' as const;
    await intelligence.finish({
      goal: goalText,
      outcome,
      verificationPassed: result.verification ? result.verification.passed : null,
      iterations,
      replans,
      invocations: records.map((record) => ({
        toolName: record.toolName,
        status: record.status,
        ...(record.errorCategory ? { errorCategory: record.errorCategory } : {}),
        durationMs: record.durationMs,
        attempts: record.attempts,
      })),
      usage,
      startedAt,
    }).catch((error) => {
      console.warn('[intelligence] finish failed', error);
    });
  }

  try { runState.transition('completed'); } catch { /* ignore */ }
  void emitPluginLifecycleEvent('execution.finalized', {
    taskId: req.taskId ?? null,
    branchId: req.branchId ?? null,
    stopReason,
    iterations,
    toolInvocations: invocations.length,
    durationMs: Date.now() - startedAt,
  }).catch(() => undefined);
  return result;
}

// Keep uuid import available for future invocation ids without duplicating the
// generator; records currently use the provider/tool call id as invocation id.
export const _invocationIdFactory = () => uuidv7();
export type { ToolDefinition };
