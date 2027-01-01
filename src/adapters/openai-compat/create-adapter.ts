/**
 * OpenAI-Compatible Adapter Factory
 * 
 * Mistral, Groq, Together AI, and Ollama all expose OpenAI-compatible
 * /chat/completions endpoints. This factory creates a ProviderAdapter
 * with correct headers, error classification, and key validation for each.
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import type { ProviderId } from '../../types/models';
import type { ProcessedAttachment } from '../../engine/attachment-processor';
import { buildMultimodalContent } from '../../engine/attachment-processor';
import { parseAndRepairJson } from '../../agent/json-repair';
import { ensureJsonArgumentsString } from '../tool-call-args';
import { resolveNativeReasoning } from '../reasoning';
import { providerFetch } from '../provider-fetch';
import { classifyProviderFailure } from '../../swarm/providers/provider-failure';
import {
  fetchWithConnectTimeout,
  KeepaliveStallGuard,
  readChunkWithIdleTimeout,
} from '../stream-read';
import { normalizeSystemInstructions } from '../system-instructions';

interface OpenAICompatConfig {
  providerId: ProviderId;
  baseUrl: string;
  /** Build the Authorization header value from the API key */
  authHeader: (key: string) => Record<string, string>;
  /** Extra body fields to inject (e.g. safe_prompt for Mistral) */
  extraBody?: Record<string, unknown>;
  /** Whether this provider supports vision/multimodal */
  supportsVision?: boolean;
  /** Custom validation endpoint — defaults to /models */
  validatePath?: string;
  /** Skip key validation entirely (e.g. Ollama has no auth) */
  skipValidation?: boolean;
}

function buildMessages(
  messages: StreamMessage[],
  attachments: ProcessedAttachment[] | undefined,
  supportsVision: boolean,
): Array<Record<string, unknown>> {
  return messages.map((msg, i) => {
    const textParts = msg.content.filter((p) => p.type === 'text');
    const text = textParts.map((p) => (p as { type: 'text'; text: string }).text).join('\n');

    if (msg.role === 'tool' && msg.toolCallId) {
      return { role: 'tool', tool_call_id: msg.toolCallId, content: text };
    }

    // Assistant message that made native tool calls → echo them back so the
    // provider can match them with the following tool messages.
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: text || null,
        tool_calls: msg.toolCalls.map((tc, idx) => ({
          id: tc.id,
          type: 'function',
          index: idx,
          function: { name: tc.name, arguments: ensureJsonArgumentsString(tc.arguments) },
        })),
      };
    }

    const isLastUser = msg.role === 'user' && i === messages.length - 1;
    if (isLastUser && attachments?.length && supportsVision) {
      const parts = buildMultimodalContent(text, attachments);
      return { role: 'user', content: parts };
    }

    return { role: msg.role, content: text };
  });
}

function classifyError(
  status: number,
  body: string,
  providerId: ProviderId,
  retryAfterHeader?: string | null,
  headers?: Record<string, string | null | undefined>,
  model?: string,
): ClassifiedError {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const baseMessage = parsed?.error?.message ?? parsed?.message ?? body;
  const rawDetail = parsed?.error?.metadata?.raw;
  const message = typeof rawDetail === 'string' && rawDetail.trim() && baseMessage === 'Provider returned error'
    ? `${baseMessage}: ${rawDetail.trim()}`
    : baseMessage;
  const headerMap = { ...(headers ?? {}) };
  if (retryAfterHeader && !headerMap['retry-after'] && !headerMap['Retry-After']) headerMap['retry-after'] = retryAfterHeader;
  const classification = classifyProviderFailure({
    providerId,
    model,
    status,
    message,
    body,
    headers: headerMap,
    raw: parsed ?? body.slice(0, 2000),
  });
  return {
    type: classification.failureKind === 'transient_server' && status === 408 ? 'network' : classification.type,
    message,
    retryable: classification.retryable,
    ...(classification.retryAfterMs !== undefined ? { retryAfterMs: classification.retryAfterMs } : {}),
    httpStatus: status,
    providerId,
    failureKind: classification.failureKind,
    retryDomain: classification.retryDomain,
    ...(classification.providerCode ? { providerCode: classification.providerCode } : {}),
    ...(classification.retryDeadline !== undefined ? { retryDeadline: classification.retryDeadline } : {}),
    ...(classification.raw !== undefined ? { raw: classification.raw } : {}),
  };
}

export function createOpenAICompatAdapter(config: OpenAICompatConfig): ProviderAdapter {
  const {
    providerId,
    baseUrl,
    authHeader,
    extraBody = {},
    supportsVision = false,
    validatePath = '/models',
    skipValidation = false,
  } = config;

  return {
    providerId,

    async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
      // Compatible servers vary in how they treat system messages; one merged
      // leading `system` message is the form every supported endpoint accepts.
      const normalized = normalizeSystemInstructions(providerId, request.messages).messages;
      const body: Record<string, unknown> = {
        model: request.model,
        messages: buildMessages([...normalized], request.attachments, supportsVision),
        stream: true,
        ...extraBody,
      };

      const bareModel = request.model.split('/').pop() ?? request.model;
      const isOSeriesReasoning = /^o[134](?:$|[-.])/.test(bareModel);
      if (!isOSeriesReasoning) {
        if (request.parameters.temperature !== null) body.temperature = request.parameters.temperature;
        if (request.parameters.topP !== null) body.top_p = request.parameters.topP;
        if (request.parameters.frequencyPenalty !== null) body.frequency_penalty = request.parameters.frequencyPenalty;
        if (request.parameters.presencePenalty !== null) body.presence_penalty = request.parameters.presencePenalty;
      }
      if (request.parameters.maxOutputTokens !== null) body.max_tokens = request.parameters.maxOutputTokens;
      if (Array.isArray(request.parameters.stopSequences) && request.parameters.stopSequences.length > 0) body.stop = request.parameters.stopSequences;
      if (request.parameters.responseFormat === 'json') body.response_format = { type: 'json_object' };
      if (request.parameters.seed !== null) body.seed = request.parameters.seed;
      if (request.parameters.repetitionPenalty !== null) body.repetition_penalty = request.parameters.repetitionPenalty;

      // OpenAI-compatible surfaces understand `reasoning_effort` and nothing
      // else. Budget-style declarations belong to other providers and are
      // omitted rather than translated into a field this API does not have.
      if (request.parameters.thinkingEnabled) {
        const native = resolveNativeReasoning(request.model, request.parameters.thinkingLevel);
        if (
          native.supported
          && native.parameterName === 'reasoning_effort'
          && native.wireValue !== null
        ) {
          body.reasoning_effort = String(native.wireValue);
        }
      }

      // Native function calling — merge caller-provided tool schemas.
      if (request.tools && request.tools.length > 0) {
        body.tools = [...(body.tools as Array<Record<string, unknown>> ?? []), ...request.tools];
        body.tool_choice = request.toolChoice ?? 'auto';
      }

      let response: Response;
      let cleanupFetch: () => void;
      try {
        const res = await fetchWithConnectTimeout(
          `${baseUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...authHeader(apiKey),
            },
            body: JSON.stringify(body),
            signal: request.signal,
          },
          { fetcher: providerFetch },
        );
        response = res.response;
        cleanupFetch = res.cleanup;
      } catch (err: unknown) {
        if (request.signal?.aborted) return;
        yield {
          type: 'error',
          error: {
            type: 'network',
            message: err instanceof Error ? err.message : 'Network error connecting to provider',
            retryable: true,
            providerId,
          },
        };
        return;
      }

      if (!response.ok) {
        cleanupFetch();
        const retryAfterHeader = response.headers.get('Retry-After');
        const headerMap: Record<string, string | null> = {};
        response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
        const errorBody = await response.text();
        yield { type: 'error', error: classifyError(response.status, errorBody, providerId, retryAfterHeader, headerMap, request.model) };
        return;
      }

      yield { type: 'message_start' };

      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      interface PendingCompatCall { key: string; id: string; name: string; args: string; order: number }
      const pendingToolCalls = new Map<string, PendingCompatCall>();
      let callOrder = 0;
      let finishReason: FinishReason = 'unknown';
      const keepaliveGuard = new KeepaliveStallGuard();

      /** Resolve every accumulated call, with a real id even when none was sent. */
      const finalizeCalls = (): Array<{
        id: string;
        toolName: string;
        arguments: Record<string, unknown>;
        rawArguments: string;
      }> => [...pendingToolCalls.values()].map((tc) => {
        const res = parseAndRepairJson(tc.args);
        const parsedArgs = (res.success && res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed))
          ? (res.parsed as Record<string, unknown>)
          : {};
        return {
          id: tc.id || `call_${tc.order}`,
          toolName: tc.name,
          arguments: parsedArgs,
          rawArguments: tc.args,
        };
      });

      const toFinishReason = (reason: unknown): FinishReason => {
        if (reason === 'length') return 'length';
        if (reason === 'tool_calls' || reason === 'function_call') return 'tool_calls';
        if (reason === 'stop') return 'stop';
        if (reason === 'content_filter') return 'content_filter';
        return reason ? 'unknown' : finishReason;
      };

      try {
        while (true) {
          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await readChunkWithIdleTimeout(reader, undefined, request.signal);
          } catch (err: unknown) {
            if (request.signal?.aborted) return;
            yield {
              type: 'error',
              error: {
                type: 'network',
                message: err instanceof Error ? err.message : 'Stream timed out',
                retryable: true,
                providerId,
              },
            };
            return;
          }
          const { done, value } = readResult;
          if (done) break;

          buffer += decoder.decode(value, { stream: true });

          let newlineIdx: number;
          while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIdx).trim();
            buffer = buffer.slice(newlineIdx + 1);

            if (!line || line.startsWith(':')) {
              try {
                keepaliveGuard.check();
              } catch (err: unknown) {
                yield {
                  type: 'error',
                  error: {
                    type: 'network',
                    message: err instanceof Error ? err.message : 'Provider stream stalled',
                    retryable: true,
                    providerId,
                  },
                };
                return;
              }
              continue;
            }
            if (!line.startsWith('data: ')) continue;

            const data = line.slice(6).trim();
            if (data === '[DONE]') {
              for (const call of finalizeCalls()) {
                yield { type: 'tool_call', toolCall: { ...call, status: 'pending_approval' } };
              }
              yield { type: 'message_end', finishReason };
              return;
            }

            let parsed: Record<string, unknown>;
            try { parsed = JSON.parse(data); } catch { continue; }

            if (parsed.error) {
              const errObj = parsed.error as { message?: string; code?: number | string; status?: number };
              const rawCode = errObj.code ?? errObj.status;
              const status = typeof rawCode === 'number'
                ? rawCode
                : typeof rawCode === 'string' && /^\d{3}$/.test(rawCode)
                  ? Number(rawCode)
                  : 500;
              yield { type: 'error', error: classifyError(status, JSON.stringify(parsed), providerId, null, undefined, request.model) };
              return;
            }

            const choice = (parsed.choices as Array<Record<string, unknown>>)?.[0];
            if (choice) {
              finishReason = toFinishReason(choice.finish_reason);
              const delta = choice.delta as Record<string, unknown> | undefined;

              if (delta?.content && typeof delta.content === 'string') {
                keepaliveGuard.touch();
                yield { type: 'delta_text', content: delta.content };
              }

              // DeepSeek-style providers use `reasoning_content`; OpenRouter
              // (and routed models like Nex N2 Pro) stream reasoning under
              // `reasoning` or `reasoning_details`.
              if (delta?.reasoning_content && typeof delta.reasoning_content === 'string') {
                keepaliveGuard.touch();
                yield { type: 'delta_thinking', content: delta.reasoning_content };
              } else if (delta?.reasoning && typeof delta.reasoning === 'string') {
                keepaliveGuard.touch();
                yield { type: 'delta_thinking', content: delta.reasoning };
              } else if (Array.isArray(delta?.reasoning_details)) {
                for (const detail of delta.reasoning_details as Array<Record<string, unknown>>) {
                  const text = typeof detail?.text === 'string'
                    ? detail.text
                    : typeof detail?.summary === 'string'
                      ? detail.summary
                      : '';
                  if (text) {
                    keepaliveGuard.touch();
                    yield { type: 'delta_thinking', content: text };
                  }
                }
              }

              const toolCalls = delta?.tool_calls as Array<Record<string, unknown>> | undefined;
              if (toolCalls) {
                keepaliveGuard.touch();
                for (const tc of toolCalls) {
                  const fnObj = tc.function as Record<string, unknown> | undefined;
                  const rawId = typeof tc.id === 'string' ? tc.id.trim() : '';
                  const name = typeof fnObj?.name === 'string' ? fnObj.name : '';
                  const hasIndex = typeof tc.index === 'number' && Number.isFinite(tc.index);
                  // Key on index when present, else id, else a new anonymous
                  // call for a named fragment. Without this, two calls that omit
                  // `index` shared one slot and their arguments fused into
                  // invalid JSON. Argument-only fragments continue the last call.
                  const key = hasIndex
                    ? `index:${tc.index}`
                    : rawId
                      ? `id:${rawId}`
                      : name
                        ? `anon:${callOrder}`
                        : (Array.from(pendingToolCalls.values()).pop()?.key ?? `anon:${callOrder}`);
                  let existing = pendingToolCalls.get(key);
                  if (!existing) {
                    existing = { key, id: rawId, name, args: '', order: callOrder };
                    callOrder += 1;
                    pendingToolCalls.set(key, existing);
                  }
                  if (rawId) existing.id = rawId;
                  if (name) existing.name = name;
                  if (fnObj?.arguments && typeof fnObj.arguments === 'string') existing.args += fnObj.arguments;
                  yield {
                    type: 'tool_call_delta',
                    toolCall: {
                      ...(existing.id ? { id: existing.id } : {}),
                      ...(existing.name ? { toolName: existing.name } : {}),
                      argumentsDelta: typeof fnObj?.arguments === 'string' ? fnObj.arguments : '',
                      ...(hasIndex ? { index: tc.index as number } : {}),
                    },
                  };
                }
              }
            }

            const usage = parsed.usage as Record<string, number> | undefined;
            if (usage) {
              keepaliveGuard.touch();
              yield {
                type: 'usage',
                usage: {
                  inputTokens: usage.prompt_tokens ?? 0,
                  outputTokens: usage.completion_tokens ?? 0,
                  thinkingTokens: 0,
                  cachedTokens: 0,
                  totalTokens: usage.total_tokens ?? 0,
                },
              };
            }
          }
        }
      } finally {
        reader.releaseLock();
        cleanupFetch();
      }

      // Some providers omit the trailing [DONE]; flush any accumulated tool
      // calls so a native call is never silently dropped at EOF.
      for (const call of finalizeCalls()) {
        yield { type: 'tool_call', toolCall: { ...call, status: 'pending_approval' } };
      }
      pendingToolCalls.clear();

      yield { type: 'message_end', finishReason };
    },

    async validateKey(apiKey: string): Promise<boolean> {
      if (skipValidation) return true;
      if (!apiKey) return false;
      try {
        if (typeof window !== 'undefined') {
          const res = await fetch('/api/keys/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ providerId, apiKey }),
          });
          if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
            const data = await res.json();
            return Boolean(data.valid);
          }
        }
        const response = await providerFetch(`${baseUrl}${validatePath}`, {
          headers: authHeader(apiKey),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
