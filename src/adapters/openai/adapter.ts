/**
 * OpenAI Provider Adapter
 * 
 * Streams completions from OpenAI-compatible APIs using SSE.
 * Normalizes delta events into NormalizedStreamEvent.
 * Handles tool calls (function calling) and web search.
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import type { ProcessedAttachment } from '../../engine/attachment-processor';
import { buildMultimodalContent } from '../../engine/attachment-processor';
import { PROVIDER_META } from '../../constants/provider-meta';
import { assertWireModel } from '../../engine/model-profile';
import { parseAndRepairJson } from '../../agent/json-repair';
import { ensureJsonArgumentsString } from '../tool-call-args';
import { resolveNativeReasoning } from '../reasoning';
import {
  fetchWithConnectTimeout,
  KeepaliveStallGuard,
  readChunkWithIdleTimeout,
} from '../stream-read';
import { normalizeSystemInstructions } from '../system-instructions';

/** The app's logical top stop is `x-high`; OpenAI's field spells it `xhigh`. */
function buildMessages(
  messages: StreamMessage[],
  attachments?: ProcessedAttachment[]
): Array<Record<string, unknown>> {
  // One merged leading system message: every supported Chat Completions model
  // accepts `system`, and no instruction can be split or dropped.
  const normalized = normalizeSystemInstructions('openai', messages).messages;
  return normalized.map((msg, i) => {
    const textParts = msg.content.filter((p) => p.type === 'text');
    const text = textParts.map((p) => (p as { type: 'text'; text: string }).text).join('\n');
    const hasNonText = msg.content.some((p) => p.type !== 'text');

    if (msg.role === 'tool' && msg.toolCallId) {
      return { role: 'tool', tool_call_id: msg.toolCallId, content: text };
    }

    // Assistant message that made native tool calls → echo the calls back so
    // the provider can match them with the following tool messages.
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

    // For the last user message, inject multimodal attachments
    const isLastUser = msg.role === 'user' && i === normalized.length - 1;
    if (isLastUser && attachments?.length) {
      const parts = buildMultimodalContent(text, attachments);
      return { role: 'user', content: parts };
    }

    // If message has non-text content parts (from history), check for images
    if (hasNonText && msg.role === 'user') {
      const imageParts = msg.content.filter((p) => p.type === 'image');
      if (imageParts.length > 0) {
        // Historical multimodal — we only have references, not data URLs
        // Fall back to text-only for now
        return { role: msg.role, content: text };
      }
    }

    return { role: msg.role, content: text };
  });
}

function classifyError(status: number, body: string): ClassifiedError {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const message = parsed?.error?.message ?? body;

  if (status === 401) return { type: 'auth', message, retryable: false, httpStatus: status, providerId: 'openai' };
  if (status === 429) return { type: 'rate_limit', message, retryable: true, retryAfterMs: 5000, httpStatus: status, providerId: 'openai' };
  if (status === 402) return { type: 'quota', message, retryable: false, httpStatus: status, providerId: 'openai' };
  if (status === 400 && message.includes('context_length')) return { type: 'context_overflow', message, retryable: false, httpStatus: status, providerId: 'openai' };
  if (status >= 500) return { type: 'server', message, retryable: true, retryAfterMs: 2000, httpStatus: status, providerId: 'openai' };
  return { type: 'unknown', message, retryable: false, httpStatus: status, providerId: 'openai' };
}

export const openaiAdapter: ProviderAdapter = {
  providerId: 'openai',

  async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const baseUrl = PROVIDER_META.openai.baseUrl;

    const modelName = request.model.replace(/^openai\//, '');
    assertWireModel(request.model.replace(/^openai\//, ''), modelName, 'openai');
    const body: Record<string, unknown> = {
      model: modelName,
      messages: buildMessages(request.messages, request.attachments),
      stream: true,
      stream_options: { include_usage: true },
    };

    const isOSeriesReasoning = /^o[134](?:$|[-.])/.test(modelName);
    if (!isOSeriesReasoning) {
      if (request.parameters.temperature !== null) body.temperature = request.parameters.temperature;
      if (request.parameters.topP !== null) body.top_p = request.parameters.topP;
      if (request.parameters.frequencyPenalty !== null) body.frequency_penalty = request.parameters.frequencyPenalty;
      if (request.parameters.presencePenalty !== null) body.presence_penalty = request.parameters.presencePenalty;
    }
    if (request.parameters.maxOutputTokens !== null) body.max_completion_tokens = request.parameters.maxOutputTokens;
    if (request.parameters.seed !== null) body.seed = request.parameters.seed;
    if (Array.isArray(request.parameters.stopSequences) && request.parameters.stopSequences.length > 0) body.stop = request.parameters.stopSequences;
    if (request.parameters.responseFormat === 'json') body.response_format = { type: 'json_object' };
    if (request.parameters.logprobs) {
      body.logprobs = true;
      body.top_logprobs = request.parameters.topLogprobs ?? 5;
    }

    // Native function calling — merge caller-provided tool schemas.
    if (request.tools && request.tools.length > 0) {
      body.tools = [...(body.tools as Array<Record<string, unknown>> ?? []), ...request.tools];
      body.tool_choice = request.toolChoice ?? 'auto';
    }

    // No server-side web-search tool is injected here: `web_search_preview`
    // belongs to the Responses API, not Chat Completions, where it is rejected
    // as a malformed tool. The harness's own `web_search` function is sent in
    // `tools` when search is enabled, so OpenAI gets a real, executable search.

    // Thinking (o-series and GPT-5 series) — the highest level this model
    // declares. A model with no declared effort control is sent no parameter:
    // an unsupported enum value would be rejected or silently ignored.
    if (request.parameters.thinkingEnabled) {
      const native = resolveNativeReasoning(modelName, request.parameters.thinkingLevel);
      if (native.supported && native.wireValue !== null) {
        body.reasoning_effort = String(native.wireValue);
      }
    }

    let response: Response;
    let cleanupFetch: () => void;
    try {
      const res = await fetchWithConnectTimeout(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
      response = res.response;
      cleanupFetch = res.cleanup;
    } catch (err: unknown) {
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: {
          type: 'network',
          message: err instanceof Error ? err.message : 'Network error connecting to OpenAI',
          retryable: true,
          providerId: 'openai',
        },
      };
      return;
    }

    if (!response.ok) {
      cleanupFetch();
      const errorBody = await response.text();
      yield { type: 'error', error: classifyError(response.status, errorBody) };
      return;
    }

    yield { type: 'message_start' };

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const pendingToolCalls = new Map<string, { key: string; id: string; name: string; args: string; order: number }>();
    let callOrder = 0;
    let finishReason: FinishReason = 'unknown';
    const keepaliveGuard = new KeepaliveStallGuard();

    const toFinishReason = (reason: unknown): FinishReason => {
      if (reason === 'length') return 'length';
      if (reason === 'tool_calls' || reason === 'function_call') return 'tool_calls';
      if (reason === 'stop') return 'stop';
      if (reason === 'content_filter') return 'content_filter';
      return reason ? 'unknown' : finishReason;
    };

    try {
      let eof = false;
      while (!eof) {
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await readChunkWithIdleTimeout(reader, undefined, request.signal);
        } catch (err: unknown) {
          if (request.signal?.aborted) return;
          yield {
            type: 'error',
            error: {
              type: 'network',
              message: err instanceof Error ? err.message : 'OpenAI stream timed out',
              retryable: true,
              providerId: 'openai',
            },
          };
          return;
        }
        const { done, value } = readResult;
        if (done) {
          eof = true;
          buffer += decoder.decode();
        } else {
          buffer += decoder.decode(value, { stream: true });
        }

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1 || (eof && buffer.length > 0)) {
          const line = newlineIdx === -1 ? buffer.trim() : buffer.slice(0, newlineIdx).trim();
          buffer = newlineIdx === -1 ? '' : buffer.slice(newlineIdx + 1);

          if (!line || line.startsWith(':')) {
            try {
              keepaliveGuard.check();
            } catch (err: unknown) {
              yield {
                type: 'error',
                error: {
                  type: 'network',
                  message: err instanceof Error ? err.message : 'OpenAI stream stalled',
                  retryable: true,
                  providerId: 'openai',
                },
              };
              return;
            }
            continue;
          }
          if (!line.startsWith('data: ')) continue;

          const data = line.slice(6).trim();
          if (data === '[DONE]') {
            // Emit any accumulated tool calls
            for (const [, tc] of pendingToolCalls) {
              const res = parseAndRepairJson(tc.args);
              const parsedArgs = (res.success && res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed))
                ? (res.parsed as Record<string, unknown>)
                : {};
              yield {
                type: 'tool_call',
                toolCall: {
                  id: tc.id,
                  toolName: tc.name,
                  arguments: parsedArgs,
                  rawArguments: tc.args,
                  status: 'pending_approval',
                },
              };
            }
            yield { type: 'message_end', finishReason };
            return;
          }

          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(data); } catch { continue; }

          if (parsed.error) {
            const errObj = parsed.error as { code?: number | string; status?: number };
            const status = typeof errObj.code === 'number'
              ? errObj.code
              : typeof errObj.status === 'number'
                ? errObj.status
                : 500;
            yield { type: 'error', error: classifyError(status, JSON.stringify(parsed)) };
            return;
          }

          const choice = (parsed.choices as Array<Record<string, unknown>>)?.[0];

          if (choice) {
            finishReason = toFinishReason(choice.finish_reason);
            const delta = choice.delta as Record<string, unknown> | undefined;

            // Text content
            if (delta?.content && typeof delta.content === 'string') {
              keepaliveGuard.touch();
              let tokenLogprob: import('../../types/adapters').TokenLogprob | undefined;
              const logprobData = choice.logprobs as Record<string, unknown> | undefined;
              const contentLogprobs = logprobData?.content as Array<Record<string, unknown>> | undefined;
              if (contentLogprobs && contentLogprobs.length > 0) {
                const first = contentLogprobs[0];
                const topList = first.top_logprobs as Array<Record<string, unknown>> | undefined;
                tokenLogprob = {
                  token: (first.token as string) ?? delta.content,
                  logprob: (first.logprob as number) ?? 0,
                  topLogprobs: topList?.map((t) => ({
                    token: (t.token as string) ?? '',
                    logprob: (t.logprob as number) ?? 0,
                    bytes: (t.bytes as number[] | null) ?? null,
                  })),
                };
              }
              yield { type: 'delta_text', content: delta.content, logprob: tokenLogprob };
            }

            // Annotations (web_search_preview citations)
            const annotations = delta?.annotations as Array<Record<string, unknown>> | undefined;
            if (annotations) {
              keepaliveGuard.touch();
              for (const ann of annotations) {
                if (ann.type === 'url_citation') {
                  yield {
                    type: 'citation',
                    citation: {
                      url: (ann.url as string) ?? '',
                      title: (ann.title as string) ?? '',
                      snippet: '',
                      source: (ann.url as string) ?? '',
                      fetchedAt: Date.now(),
                    },
                  };
                }
              }
            }

            // Reasoning/thinking content (o-series / compat proxies)
            if (delta?.reasoning_content && typeof delta.reasoning_content === 'string') {
              keepaliveGuard.touch();
              yield { type: 'delta_thinking', content: delta.reasoning_content };
            } else if (delta?.reasoning && typeof delta.reasoning === 'string') {
              keepaliveGuard.touch();
              yield { type: 'delta_thinking', content: delta.reasoning };
            }

            // Tool calls (function calling)
            const toolCalls = delta?.tool_calls as Array<Record<string, unknown>> | undefined;
            if (toolCalls) {
              keepaliveGuard.touch();
              for (const tc of toolCalls) {
                const fnObj = tc.function as Record<string, unknown> | undefined;
                const rawId = typeof tc.id === 'string' ? tc.id.trim() : '';
                const name = typeof fnObj?.name === 'string' ? fnObj.name : '';
                const hasIndex = typeof tc.index === 'number' && Number.isFinite(tc.index);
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
                if (fnObj?.arguments && typeof fnObj.arguments === 'string') {
                  existing.args += fnObj.arguments;
                }
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    ...(existing.id ? { id: existing.id } : {}),
                    ...(existing.name ? { toolName: existing.name } : {}),
                    argumentsDelta: typeof fnObj?.arguments === 'string' ? fnObj.arguments : '',
                    index: hasIndex ? (tc.index as number) : existing.order,
                  },
                };
              }
            }
          }

          // Usage in final chunk
          const usage = parsed.usage as Record<string, number> | undefined;
          if (usage) {
            keepaliveGuard.touch();
            const completionDetails = (usage as Record<string, unknown>).completion_tokens_details as Record<string, number> | undefined;
            const promptDetails = (usage as Record<string, unknown>).prompt_tokens_details as Record<string, number> | undefined;
            yield {
              type: 'usage',
              usage: {
                inputTokens: usage.prompt_tokens ?? 0,
                outputTokens: usage.completion_tokens ?? 0,
                thinkingTokens: completionDetails?.reasoning_tokens ?? 0,
                cachedTokens: promptDetails?.cached_tokens ?? 0,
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

    // Some providers omit the trailing [DONE]; flush any tool calls we
    // accumulated so a native call is never silently dropped at EOF.
    for (const [, tc] of pendingToolCalls) {
      const res = parseAndRepairJson(tc.args);
      const parsedArgs = (res.success && res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed))
        ? (res.parsed as Record<string, unknown>)
        : {};
      yield {
        type: 'tool_call',
        toolCall: { id: tc.id, toolName: tc.name, arguments: parsedArgs, rawArguments: tc.args, status: 'pending_approval' },
      };
    }
    pendingToolCalls.clear();

    yield { type: 'message_end', finishReason };
  },

  async validateKey(apiKey: string): Promise<boolean> {
    if (!apiKey) return false;
    try {
      if (typeof window !== 'undefined') {
        const res = await fetch('/api/keys/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId: 'openai', apiKey }),
        });
        if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
          const data = await res.json();
          return Boolean(data.valid);
        }
      }
      const response = await fetch(`${PROVIDER_META.openai.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      return response.ok || response.status === 429;
    } catch {
      return false;
    }
  },
};
