/**
 * Shared helper to invoke an LLM via the existing ProviderAdapter + resilience layer.
 * Aggregates streamed tokens into a single text + TokenUsage. Reused by sub-agents,
 * the decomposer, the verifier, and the synthesizer.
 *
 * Every real provider call is coordinated by the shared per-credential scheduler,
 * classified into an actionable failure kind, and recorded for diagnostics.
 * Callers may pass compatible fallback models; the helper only tries candidates
 * that the caller selected from user-configured providers.
 */
import type { StreamMessage } from '../adapters/types';
import { isServerGeminiConfigured, isServerGeminiProxyAvailable } from '../adapters/provider-fetch';
import { getAdapter } from '../adapters/registry';
import { getProviderCircuit } from '../engine/resilience';
import { credentialScope } from '../engine/provider-governor';
import type { ProviderId } from '../types/models';
import type { InferenceParameters } from '../types/parameters';
import type { TokenUsage, ClassifiedError } from '../types/adapters';
import type { Result } from '../types/swarm/ids';
import { Ok, Err, assertNever } from '../types/swarm/ids';
import type { SwarmError } from '../types/swarm/errors';
import type { RequestPriority } from '../types/swarm/reliability';
import { EMPTY_TOKEN_USAGE } from '../types/swarm/agent';
import { getDecryptedKey } from '../vault/vault-manager';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { findModel } from '../constants/model-registry';
import { resolveParameters } from '../engine/parameter-resolver';
import { toMutableDto } from '../diagnostics/immutable';
import { normalizeError } from '../diagnostics/classify';
import type { NormalizedError } from '../diagnostics/types';
import { classifyProviderFailure, isFallbackEligibleFailure } from './providers/provider-failure';
import { attachFallbackDecision, recordProviderCall, schedulerFor } from './providers/model-request-scheduler';
import type { Lease } from './providers/model-request-scheduler';
import { uuidv7 } from '../lib/uuid';

export interface AgentLLMModelTarget {
  provider: ProviderId;
  model: string;
  apiKey?: string;
}

export interface AgentLLMRequest {
  provider: ProviderId;
  model: string;
  parameters: Partial<InferenceParameters>;
  messages: StreamMessage[];
  signal: AbortSignal;
  apiKey?: string;
  userId?: string;
  onDelta?: (text: string) => void;
  onThinking?: (delta: string) => void;
  onUsage?: (usage: TokenUsage) => void;
  /**
   * Hard per-call timeout in ms. Defaults to 300s. Guarantees a stuck
   * upstream stream cannot hang the swarm forever.
   */
  timeoutMs?: number;
  /**
   * Watchdog for stalled streams: if no text, thinking, tool call, or usage
   * event is received within this window, the call is aborted. Defaults to 120s.
   */
  stallMs?: number;
  /** Enable provider-native web search / grounding for this call. */
  webSearchEnabled?: boolean;
  /** Shared-capacity priority; workers leave room for planning/verification/finalization. */
  priority?: RequestPriority;
  /** Compatible fallback candidates, already filtered by user configuration. */
  fallbackModels?: AgentLLMModelTarget[];
  /** Maximum provider attempts across fallbacks for critical calls. Default 1. */
  maxAttempts?: number;
  /** Structured location for diagnostics/capture; never changes the request. */
  diagnostics?: {
    component?: string;
    operation?: string;
    stage?: string;
    runId?: string | null;
    taskId?: string | null;
    agentId?: string | null;
  };
}

const DEFAULT_TIMEOUT_MS = 300_000;
// A specialist that reasons before answering emits nothing for a while; 45 s
// cut long swarm steps off mid-thought.
const DEFAULT_STALL_MS = 120_000;

export const PLANNING_TIMEOUT_MS = 60_000;
export const PLANNING_STALL_MS = 45_000;

export interface AgentLLMResult {
  text: string;
  tokenUsage: TokenUsage;
  tokenLogprobs?: import('../types/adapters').TokenLogprob[];
  /** Model that actually answered (may differ from the requested primary). */
  modelUsed?: { provider: ProviderId; model: string };
  /** True when a compatible fallback model answered the request. */
  fallbackUsed?: boolean;
}

function llmErrorDetails(req: AgentLLMRequest, model?: string, provider?: ProviderId): Record<string, unknown> {
  return {
    provider: provider ?? req.provider,
    model: model ?? req.model,
    ...(req.diagnostics?.runId ? { runId: req.diagnostics.runId } : {}),
    ...(req.diagnostics?.taskId ? { taskId: req.diagnostics.taskId } : {}),
    ...(req.diagnostics?.agentId ? { agentId: req.diagnostics.agentId } : {}),
  };
}

function llmNormalized(req: AgentLLMRequest, error: unknown, model?: string, provider?: ProviderId): NormalizedError {
  return normalizeError(error, {
    component: req.diagnostics?.component ?? 'swarm-agent-llm',
    operation: req.diagnostics?.operation ?? 'model.call',
    stage: req.diagnostics?.stage ?? 'model',
    details: llmErrorDetails(req, model, provider),
  });
}

function isParamRejectionError(err: ClassifiedError): boolean {
  if (err.type === 'auth' || err.type === 'quota' || err.type === 'rate_limit' || err.type === 'context_overflow' || err.type === 'content_policy' || err.type === 'server' || err.type === 'network' || err.type === 'provider_outage') {
    return false;
  }
  if (err.httpStatus !== undefined && err.httpStatus !== 400 && err.httpStatus !== 422) {
    return false;
  }
  return /response_format|json_object|json mode|responsemimetype|response_mime_type|temperature|top_p|topp|top_k|topk|frequency_penalty|presence_penalty|repetition_penalty|seed|logprobs|thinking|reasoning_effort|unsupported param|unknown parameter|invalid parameter|not supported/i.test(err.message);
}

function stripRejectedParameters(params: InferenceParameters, errMessage: string): { next: InferenceParameters; changed: boolean } {
  const next: InferenceParameters = { ...params };
  let changed = false;
  const msg = errMessage.toLowerCase();

  if (next.responseFormat === 'json' && /response_format|json_object|json mode|responsemimetype|response_mime_type|structured output|json/.test(msg)) {
    next.responseFormat = 'text';
    changed = true;
  }
  if (next.temperature !== null && /temperature/.test(msg)) {
    next.temperature = null;
    changed = true;
  }
  if (next.topP !== null && /top_p|topp/.test(msg)) {
    next.topP = null;
    changed = true;
  }
  if (next.topK !== null && /top_k|topk/.test(msg)) {
    next.topK = null;
    changed = true;
  }
  if (next.frequencyPenalty !== null && /frequency_penalty|frequencypenalty/.test(msg)) {
    next.frequencyPenalty = null;
    changed = true;
  }
  if (next.presencePenalty !== null && /presence_penalty|presencepenalty/.test(msg)) {
    next.presencePenalty = null;
    changed = true;
  }
  if (next.repetitionPenalty !== null && /repetition_penalty|repetitionpenalty/.test(msg)) {
    next.repetitionPenalty = null;
    changed = true;
  }
  if (next.seed !== null && /\bseed\b/.test(msg)) {
    next.seed = null;
    changed = true;
  }
  if (next.logprobs && /logprobs/.test(msg)) {
    next.logprobs = false;
    changed = true;
  }
  if (next.thinkingEnabled && /thinking|reasoning_effort|reasoningeffort/.test(msg)) {
    next.thinkingEnabled = false;
    changed = true;
  }
  if (!changed && /unsupported|unknown parameter|invalid parameter|not supported/.test(msg)) {
    if (next.responseFormat === 'json') {
      next.responseFormat = 'text';
      changed = true;
    }
    if (next.temperature !== null) {
      next.temperature = null;
      changed = true;
    }
    if (next.topP !== null) {
      next.topP = null;
      changed = true;
    }
    if (next.frequencyPenalty !== null) {
      next.frequencyPenalty = null;
      changed = true;
    }
    if (next.presencePenalty !== null) {
      next.presencePenalty = null;
      changed = true;
    }
  }
  return { next, changed };
}

async function resolveApiKeyFor(provider: ProviderId, explicit?: string): Promise<string | null> {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  if (typeof window !== 'undefined' && typeof indexedDB !== 'undefined') {
    try {
      return await getDecryptedKey(provider);
    } catch {
      return null;
    }
  }
  return null;
}

function classifySwarmProviderError(req: AgentLLMRequest, error: ClassifiedError, provider: ProviderId, model: string): ClassifiedError {
  if (error.failureKind && error.retryDomain) return error;
  const classified = classifyProviderFailure({
    providerId: provider,
    model,
    status: error.httpStatus,
    message: error.message,
    body: typeof error.raw === 'string' ? error.raw : undefined,
  });
  void req;
  return {
    ...error,
    type: error.type === 'unknown' ? classified.type : error.type,
    retryable: error.retryable ?? classified.retryable,
    retryAfterMs: error.retryAfterMs ?? classified.retryAfterMs,
    failureKind: classified.failureKind,
    retryDomain: classified.retryDomain,
    ...(classified.providerCode ? { providerCode: classified.providerCode } : {}),
    ...(classified.retryDeadline ? { retryDeadline: classified.retryDeadline } : {}),
  };
}

async function invokeTarget(
  req: AgentLLMRequest,
  target: AgentLLMModelTarget,
  attemptIndex: number,
): Promise<{ result: Result<AgentLLMResult, SwarmError>; retryAfterMs?: number; failureKind?: string }> {
  const provider = target.provider;
  const model = target.model;
  const priority: RequestPriority = req.priority ?? 'worker';
  const apiKey = await resolveApiKeyFor(provider, target.apiKey);

  const canUseBrowserGeminiProxy =
    !apiKey
    && provider === 'google'
    && typeof window !== 'undefined'
    && (await isServerGeminiProxyAvailable().catch(() => false))
    && (await isServerGeminiConfigured().catch(() => false));

  if (!apiKey && provider !== 'ollama' && !canUseBrowserGeminiProxy) {
    return {
      result: Err({
        kind: 'provider_error',
        classified: {
          type: 'auth',
          message: `No API key available for ${provider}. Add your key in Settings → API Keys.`,
          retryable: false,
          providerId: provider,
          failureKind: 'auth',
          retryDomain: 'none',
        },
      }),
    };
  }

  const scope = credentialScope(provider, apiKey ?? '');
  const scheduler = schedulerFor(scope);
  const requestId = uuidv7();
  const startedAt = Date.now();
  let lease: Lease;
  try {
    lease = await scheduler.acquire({ priority, signal: req.signal, provider, model, scope });
  } catch (error) {
    const classified = classifyProviderFailure({
      providerId: provider,
      model,
      message: error instanceof Error ? error.message : String(error),
    });
    recordProviderCall({
      runId: req.diagnostics?.runId ?? undefined,
      taskId: req.diagnostics?.taskId ?? undefined,
      agentId: req.diagnostics?.agentId ?? undefined,
      phase: req.diagnostics?.stage ?? req.diagnostics?.operation ?? 'model.call',
      provider,
      model,
      requestId,
      attempt: attemptIndex,
      startedAt,
      endedAt: Date.now(),
      queueWaitMs: 0,
      durationMs: 0,
      errorCategory: classified.failureKind,
      providerCode: classified.providerCode,
      failureKind: classified.failureKind,
      retryable: classified.retryable,
      fallbackDecision: 'scheduler_rejected',
    });
    return {
      result: Err({
        kind: 'provider_error',
        classified,
        normalized: llmNormalized(req, error, model, provider),
      }),
      failureKind: classified.failureKind,
    };
  }

  const adapter = getAdapter(provider);
  const circuit = getProviderCircuit(scope);

  // Combined signal: user abort ∪ overall timeout ∪ stall watchdog.
  const combo = new AbortController();
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const stallMs = req.stallMs ?? DEFAULT_STALL_MS;
  let timedOutReason: 'timeout' | 'stall' | null = null;
  const overallTimer = setTimeout(() => {
    timedOutReason = 'timeout';
    combo.abort();
  }, timeoutMs);
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStall = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      timedOutReason = 'stall';
      combo.abort();
    }, stallMs);
  };
  const onUserAbort = () => combo.abort();
  req.signal.addEventListener('abort', onUserAbort, { once: true });
  resetStall();

  const streamOnce = async (safeParameters: InferenceParameters): Promise<Result<AgentLLMResult, SwarmError>> => {
    let text = '';
    let usage: TokenUsage = { ...EMPTY_TOKEN_USAGE };
    const tokenLogprobs: import('../types/adapters').TokenLogprob[] = [];
    const requestDto = toMutableDto({
      messages: req.messages,
      parameters: safeParameters,
    });
    const gen = adapter.stream(apiKey ?? '', {
      model,
      messages: requestDto.messages,
      parameters: requestDto.parameters,
      signal: combo.signal,
      webSearchEnabled: req.webSearchEnabled,
    });
    for await (const ev of gen) {
      if (combo.signal.aborted) {
        if (timedOutReason) {
          return Err({
            kind: 'provider_error',
            classified: {
              type: 'network',
              message: timedOutReason === 'stall'
                ? `Model stream stalled — no output for ${Math.round(stallMs / 1000)}s.`
                : `Model call exceeded ${Math.round(timeoutMs / 1000)}s timeout.`,
              retryable: true,
              providerId: provider,
              failureKind: 'transient_server',
              retryDomain: 'upstream',
            },
          });
        }
        return Err({ kind: 'aborted', runId: '' as never });
      }
      switch (ev.type) {
        case 'delta_text':
          if (ev.content) {
            resetStall();
            text += ev.content;
            req.onDelta?.(ev.content);
          }
          if (ev.logprob) {
            tokenLogprobs.push(ev.logprob);
          }
          break;
        case 'delta_thinking':
          if (ev.content) {
            resetStall();
            req.onThinking?.(ev.content);
          }
          break;
        case 'usage':
          if (ev.usage) {
            resetStall();
            usage = ev.usage;
            req.onUsage?.(ev.usage);
          }
          break;
        case 'tool_call':
          resetStall();
          break;
        case 'error':
          if (ev.error) {
            const nonOutageTypes = [
              'auth',
              'rate_limit',
              'quota',
              'context_overflow',
              'content_policy',
              'malformed_request',
              'unsupported_capability',
            ];
            const enriched = classifySwarmProviderError(req, ev.error, provider, model);
            throw Object.assign(new Error(enriched.message || 'Provider stream error'), {
              status: enriched.httpStatus,
              errorType: enriched.type,
              classified: enriched,
              countsAgainstCircuit: enriched.retryable !== false && !nonOutageTypes.includes(enriched.type),
            });
          }
          break;
        case 'message_start':
        case 'citation':
        case 'message_end':
          break;
        default:
          break;
      }
    }
    return Ok<AgentLLMResult>({
      text,
      tokenUsage: usage,
      tokenLogprobs: tokenLogprobs.length > 0 ? tokenLogprobs : undefined,
      modelUsed: { provider, model },
    });
  };

  try {
    const result = await circuit.execute(async () => {
      const modelEntry = findModel(model);
      const safeParameters: InferenceParameters = {
        ...(modelEntry
          ? resolveParameters(req.parameters ?? {}, modelEntry)
          : { ...DEFAULT_PARAMETERS, ...(req.parameters || {}) }),
        stopSequences: Array.isArray(req.parameters?.stopSequences) ? req.parameters.stopSequences : [],
      };
      try {
        return await streamOnce(safeParameters);
      } catch (err) {
        const classified = err && typeof err === 'object' && 'classified' in err
          ? (err as { classified?: ClassifiedError }).classified
          : undefined;
        if (classified && !combo.signal.aborted && isParamRejectionError(classified)) {
          const stripped = stripRejectedParameters(safeParameters, classified.message);
          if (stripped.changed) {
            resetStall();
            return await streamOnce(stripped.next);
          }
        }
        throw err;
      }
    });

    const endedAt = Date.now();
    if (result.ok) {
      scheduler.recordSuccess({ scope, provider, model });
      recordProviderCall({
        runId: req.diagnostics?.runId ?? undefined,
        taskId: req.diagnostics?.taskId ?? undefined,
        agentId: req.diagnostics?.agentId ?? undefined,
        phase: req.diagnostics?.stage ?? req.diagnostics?.operation ?? 'model.call',
        provider,
        model,
        requestId,
        attempt: attemptIndex,
        startedAt,
        endedAt,
        queueWaitMs: Number.isFinite(lease.queueWaitMs) ? Math.round(lease.queueWaitMs) : 0,
        durationMs: Math.max(0, endedAt - startedAt),
        inputTokens: result.value.tokenUsage.inputTokens,
        outputTokens: result.value.tokenUsage.outputTokens,
      });
      return { result };
    }
    if (result.error.kind === 'provider_error') {
      const classified = classifySwarmProviderError(req, result.error.classified, provider, model);
      const retryDeadline = scheduler.recordFailure({
        scope,
        provider,
        model,
        retryAfterMs: classified.retryAfterMs,
        failureKind: classified.failureKind,
        retryable: classified.retryable,
      });
      recordProviderCall({
        runId: req.diagnostics?.runId ?? undefined,
        taskId: req.diagnostics?.taskId ?? undefined,
        agentId: req.diagnostics?.agentId ?? undefined,
        phase: req.diagnostics?.stage ?? req.diagnostics?.operation ?? 'model.call',
        provider,
        model,
        requestId,
        attempt: attemptIndex,
        startedAt,
        endedAt,
        queueWaitMs: Number.isFinite(lease.queueWaitMs) ? Math.round(lease.queueWaitMs) : 0,
        durationMs: Math.max(0, endedAt - startedAt),
        errorCategory: classified.failureKind,
        httpStatus: classified.httpStatus,
        providerCode: classified.providerCode,
        failureKind: classified.failureKind,
        retryable: classified.retryable,
        ...(retryDeadline > 0 ? { retryDeadline } : {}),
      });
      return {
        result: Err({
          ...result.error,
          classified: {
            ...classified,
            ...(retryDeadline > 0 ? { retryDeadline } : {}),
          },
        }),
        retryAfterMs: classified.retryAfterMs,
        failureKind: classified.failureKind,
      };
    }
    return { result };
  } catch (e) {
    if (timedOutReason) {
      const classified: ClassifiedError = {
        type: 'network',
        message: timedOutReason === 'stall'
          ? `Model stream stalled — no output for ${Math.round(stallMs / 1000)}s.`
          : `Model call exceeded ${Math.round(timeoutMs / 1000)}s timeout.`,
        retryable: true,
        providerId: provider,
        failureKind: 'transient_server',
        retryDomain: 'upstream',
      };
      const retryDeadline = scheduler.recordFailure({ scope, provider, model, failureKind: 'transient_server', retryable: true });
      recordProviderCall({
        runId: req.diagnostics?.runId ?? undefined,
        taskId: req.diagnostics?.taskId ?? undefined,
        agentId: req.diagnostics?.agentId ?? undefined,
        phase: req.diagnostics?.stage ?? req.diagnostics?.operation ?? 'model.call',
        provider,
        model,
        requestId,
        attempt: attemptIndex,
        startedAt,
        endedAt: Date.now(),
        queueWaitMs: Number.isFinite(lease.queueWaitMs) ? Math.round(lease.queueWaitMs) : 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        failureKind: classified.failureKind,
        retryable: true,
        ...(retryDeadline > 0 ? { retryDeadline } : {}),
      });
      return { result: Err({ kind: 'provider_error', classified, normalized: llmNormalized(req, e, model, provider) }), failureKind: 'transient_server' };
    }
    if (e instanceof DOMException && e.name === 'AbortError') {
      return { result: Err({ kind: 'aborted', runId: '' as never }) };
    }
    if (e && typeof e === 'object' && 'classified' in e && (e as { classified?: ClassifiedError }).classified) {
      const classified = classifySwarmProviderError(req, (e as { classified: ClassifiedError }).classified, provider, model);
      const retryDeadline = scheduler.recordFailure({
        scope,
        provider,
        model,
        retryAfterMs: classified.retryAfterMs,
        failureKind: classified.failureKind,
        retryable: classified.retryable,
      });
      const observed: ClassifiedError = { ...classified, ...(retryDeadline > 0 ? { retryDeadline } : {}) };
      recordProviderCall({
        runId: req.diagnostics?.runId ?? undefined,
        taskId: req.diagnostics?.taskId ?? undefined,
        agentId: req.diagnostics?.agentId ?? undefined,
        phase: req.diagnostics?.stage ?? req.diagnostics?.operation ?? 'model.call',
        provider,
        model,
        requestId,
        attempt: attemptIndex,
        startedAt,
        endedAt: Date.now(),
        queueWaitMs: Number.isFinite(lease.queueWaitMs) ? Math.round(lease.queueWaitMs) : 0,
        durationMs: Math.max(0, Date.now() - startedAt),
        errorCategory: classified.failureKind,
        httpStatus: classified.httpStatus,
        providerCode: classified.providerCode,
        failureKind: classified.failureKind,
        retryable: classified.retryable,
        ...(retryDeadline > 0 ? { retryDeadline } : {}),
      });
      return { result: Err({ kind: 'provider_error', classified: observed, normalized: llmNormalized(req, e, model, provider) }), retryAfterMs: classified.retryAfterMs, failureKind: classified.failureKind };
    }
    if (e && typeof e === 'object' && (e as { name?: unknown }).name === 'CircuitOpenError') {
      const retryAfterMs = (e as { retryAfterMs?: unknown }).retryAfterMs;
      return {
        result: Err({
          kind: 'provider_error',
          classified: {
            type: 'provider_outage',
            message: e instanceof Error ? e.message : String(e),
            retryable: true,
            ...(typeof retryAfterMs === 'number' ? { retryAfterMs } : {}),
            providerId: provider,
            failureKind: 'transient_server',
            retryDomain: 'account',
          },
          normalized: llmNormalized(req, e, model, provider),
        }),
        retryAfterMs: typeof retryAfterMs === 'number' ? retryAfterMs : undefined,
        failureKind: 'transient_server',
      };
    }
    const normalized = llmNormalized(req, e, model, provider);
    return { result: Err({ kind: 'internal', message: normalized.message, normalized }) };
  } finally {
    clearTimeout(overallTimer);
    if (stallTimer) clearTimeout(stallTimer);
    req.signal.removeEventListener('abort', onUserAbort);
    lease.release();
    void provider;
  }
}

export async function runAgentLLM(req: AgentLLMRequest): Promise<Result<AgentLLMResult, SwarmError>> {
  const targets: AgentLLMModelTarget[] = [
    { provider: req.provider, model: req.model, apiKey: req.apiKey },
    ...(req.fallbackModels ?? []).filter((f) => !(f.provider === req.provider && f.model === req.model)),
  ];
  const maxAttempts = Math.max(1, Math.min(4, req.maxAttempts ?? 1));
  let last: Result<AgentLLMResult, SwarmError> = Err({ kind: 'internal', message: 'No model target was attempted.' });
  let totalAttempt = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let retryableFailure = false;
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]!;
      totalAttempt += 1;
      const { result, failureKind } = await invokeTarget(req, target, attempt + 1);
      if (result.ok) {
        return Ok({
          ...result.value,
          modelUsed: { provider: target.provider, model: target.model },
          ...(index > 0 || attempt > 0 ? { fallbackUsed: true } : {}),
        });
      }
      last = result;
      if (result.error.kind === 'aborted') return result;
      if (result.error.kind !== 'provider_error') return result;
      const classified = result.error.classified;
      const eligible = isFallbackEligibleFailure(classified);
      if (!eligible) return result;
      retryableFailure = classified.retryable !== false;
      const nextTarget = targets[index + 1];
      if (nextTarget) {
        attachFallbackDecision(req.diagnostics?.runId ?? undefined, target.provider, target.model, `fallback:${nextTarget.provider}/${nextTarget.model}`);
      }
    }
    if (!retryableFailure) break;
    if (attempt + 1 >= maxAttempts) break;
    // Let the shared scheduler's cooldown gate the next attempt; no private sleep race.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(5_000, 250 * 2 ** attempt));
      timer.unref?.();
    });
  }
  return last;
}

/** Build a minimal StreamMessage list: optional system + user instruction. */
export function buildSimpleMessages(systemPrompt: string, userText: string): StreamMessage[] {
  const out: StreamMessage[] = [];
  if (systemPrompt.trim()) {
    out.push({ role: 'system', content: [{ type: 'text', text: systemPrompt }] });
  }
  out.push({ role: 'user', content: [{ type: 'text', text: userText }] });
  return out;
}

// Keep import live for tree-shake clarity in case future branches use it.
void assertNever;
