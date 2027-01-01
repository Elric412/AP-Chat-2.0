/**
 * Cohere Provider Adapter
 * 
 * Streams completions from Cohere's Chat API v2.
 * Handles tool use, citations, and connectors.
 * Cohere uses its own SSE format (not OpenAI-compatible).
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import { PROVIDER_META } from '../../constants/provider-meta';
import { fetchWithConnectTimeout, readChunkWithIdleTimeout } from '../stream-read';
import { classifyProviderFailure } from '../../swarm/providers/provider-failure';
import { normalizeSystemInstructions } from '../system-instructions';

function buildMessages(messages: StreamMessage[]): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  const normalized = normalizeSystemInstructions('cohere', messages).messages;

  for (const msg of normalized) {
    const textParts = msg.content.filter((p) => p.type === 'text');
    const text = textParts.map((p) => (p as { type: 'text'; text: string }).text).join('\n');

    if (msg.role === 'system') {
      result.push({ role: 'system', content: text });
    } else if (msg.role === 'tool' && msg.toolCallId) {
      result.push({ role: 'tool', tool_call_id: msg.toolCallId, content: [{ type: 'text', text }] });
    } else {
      result.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: text });
    }
  }

  return result;
}

function classifyError(status: number, body: string, headers?: Record<string, string | null>, model?: string): ClassifiedError {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const message = parsed?.message ?? body;
  const failure = classifyProviderFailure({ providerId: 'cohere', model, status, message, body, headers });
  return { ...failure, message, retryAfterMs: failure.retryAfterMs ?? (status === 429 ? 5000 : undefined) };
}

export const cohereAdapter: ProviderAdapter = {
  providerId: 'cohere',

  async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const baseUrl = PROVIDER_META.cohere.baseUrl;

    const body: Record<string, unknown> = {
      model: request.model,
      messages: buildMessages(request.messages),
      stream: true,
    };

    if (request.parameters.temperature !== null) body.temperature = request.parameters.temperature;
    if (request.parameters.topP !== null) body.p = request.parameters.topP;
    if (request.parameters.topK !== null) body.k = request.parameters.topK;
    if (request.parameters.maxOutputTokens !== null) body.max_tokens = request.parameters.maxOutputTokens;
    if (Array.isArray(request.parameters.stopSequences) && request.parameters.stopSequences.length > 0) body.stop_sequences = request.parameters.stopSequences;
    if (request.parameters.frequencyPenalty !== null) body.frequency_penalty = request.parameters.frequencyPenalty;
    if (request.parameters.presencePenalty !== null) body.presence_penalty = request.parameters.presencePenalty;
    if (request.parameters.seed !== null) body.seed = request.parameters.seed;

    // Cohere Chat v2 does not support v1 `connectors`; unified `web_search` tool calls handle search across all Cohere models.

    const { response, cleanup } = await fetchWithConnectTimeout(`${baseUrl}/v2/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });

    if (!response.ok) {
      cleanup();
      const errorBody = await response.text();
      const headerMap: Record<string, string | null> = {};
      response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
      yield { type: 'error', error: classifyError(response.status, errorBody, headerMap, request.model) };
      return;
    }

    yield { type: 'message_start' };

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let finishReason: FinishReason = 'unknown';

    const toFinishReason = (reason: unknown): FinishReason => {
      if (reason === 'MAX_TOKENS' || reason === 'max_tokens') return 'length';
      if (reason === 'TOOL_CALL' || reason === 'tool_calls') return 'tool_calls';
      if (reason === 'COMPLETE' || reason === 'stop' || reason === 'end_turn') return 'stop';
      if (reason === 'ERROR' || reason === 'content_filter') return 'content_filter';
      return reason ? 'unknown' : finishReason;
    };

    // Cohere tool call accumulation
    const pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();

    try {
      while (true) {
        const { done, value } = await readChunkWithIdleTimeout(reader, undefined, request.signal);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);

          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event: ')) continue;
          if (!line.startsWith('data: ')) continue;

          const data = line.slice(6).trim();
          if (data === '[DONE]') {
            yield { type: 'message_end', finishReason };
            return;
          }

          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(data); } catch { continue; }

          const eventType = parsed.type as string;

          switch (eventType) {
            case 'content-delta': {
              const delta = parsed.delta as Record<string, unknown> | undefined;
              const msg = delta?.message as Record<string, unknown> | undefined;
              const content = msg?.content as Record<string, unknown> | undefined;
              const text = content?.text as string | undefined;
              if (text) yield { type: 'delta_text', content: text };
              break;
            }

            case 'tool-call-start': {
              const delta = parsed.delta as Record<string, unknown> | undefined;
              const tc = delta?.tool_call as Record<string, unknown> | undefined;
              if (tc) {
                const idx = (parsed.index as number) ?? pendingToolCalls.size;
                const fn = tc.function as Record<string, unknown> | undefined;
                const initialArgs = typeof fn?.arguments === 'string' ? fn.arguments : '';
                pendingToolCalls.set(idx, {
                  id: (tc.id as string) ?? '',
                  name: (fn?.name as string) ?? '',
                  args: initialArgs,
                });
                const startedId = typeof tc.id === 'string' ? tc.id : '';
                const startedName = typeof fn?.name === 'string' ? fn.name : '';
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    ...(startedId ? { id: startedId } : {}),
                    ...(startedName ? { toolName: startedName } : {}),
                    argumentsDelta: initialArgs,
                    index: idx,
                  },
                };
              }
              break;
            }

            case 'tool-call-delta': {
              // Cohere streams tool call arguments as partial JSON; accumulate
              // until tool-call-end before parsing. Partial JSON is never run.
              const delta = parsed.delta as Record<string, unknown> | undefined;
              const tc = delta?.tool_call as Record<string, unknown> | undefined;
              const idx = (parsed.index as number) ?? (pendingToolCalls.size > 0 ? pendingToolCalls.size - 1 : 0);
              const existing = pendingToolCalls.get(idx);
              if (existing) {
                const fn = tc?.function as Record<string, unknown> | undefined;
                if (typeof fn?.name === 'string' && fn.name) existing.name = fn.name;
                if (typeof tc?.id === 'string' && tc.id) existing.id = tc.id;
                const fragment = typeof fn?.arguments === 'string' ? fn.arguments : '';
                if (fragment) existing.args += fragment;
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    ...(existing.id ? { id: existing.id } : {}),
                    ...(existing.name ? { toolName: existing.name } : {}),
                    argumentsDelta: fragment,
                    index: idx,
                  },
                };
              }
              break;
            }

            case 'tool-call-end': {
              for (const [, tc] of pendingToolCalls) {
                let args: Record<string, unknown> = {};
                try {
                  const parsedArgs: unknown = JSON.parse(tc.args || '{}');
                  if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
                    args = parsedArgs as Record<string, unknown>;
                  }
                } catch {
                  args = {};
                }
                yield {
                  type: 'tool_call',
                  toolCall: {
                    id: tc.id,
                    toolName: tc.name,
                    arguments: args,
                    rawArguments: tc.args,
                    status: 'pending_approval',
                  },
                };
              }
              pendingToolCalls.clear();
              break;
            }

            case 'citation-start': {
              const delta = parsed.delta as Record<string, unknown> | undefined;
              const citation = delta?.message as Record<string, unknown> | undefined;
              const citations = citation?.citations as Array<Record<string, unknown>> | undefined;
              if (citations) {
                for (const c of citations) {
                  const sources = c.sources as Array<Record<string, unknown>> | undefined;
                  if (sources) {
                    for (const src of sources) {
                      if (src.url) {
                        yield {
                          type: 'citation',
                          citation: {
                            url: src.url as string,
                            title: (src.title as string) ?? '',
                            snippet: '',
                            source: src.url as string,
                            fetchedAt: Date.now(),
                          },
                        };
                      }
                    }
                  }
                }
              }
              break;
            }

            case 'message-end': {
              const delta = parsed.delta as Record<string, unknown> | undefined;
              if (delta?.finish_reason) finishReason = toFinishReason(delta.finish_reason);
              const meta = delta?.usage as Record<string, unknown> | undefined;
              const billedUnits = meta?.billed_units as Record<string, number> | undefined;
              const tokens = meta?.tokens as Record<string, number> | undefined;
              totalInputTokens = tokens?.input_tokens ?? billedUnits?.input_tokens ?? 0;
              totalOutputTokens = tokens?.output_tokens ?? billedUnits?.output_tokens ?? 0;
              break;
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (totalInputTokens > 0 || totalOutputTokens > 0) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          thinkingTokens: 0,
          cachedTokens: 0,
          totalTokens: totalInputTokens + totalOutputTokens,
        },
      };
    }

    yield { type: 'message_end', finishReason };
  },

  async validateKey(apiKey: string): Promise<boolean> {
    if (!apiKey) return false;
    try {
      if (typeof window !== 'undefined') {
        const res = await fetch('/api/keys/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId: 'cohere', apiKey }),
        });
        if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
          const data = await res.json();
          return Boolean(data.valid);
        }
      }
      const response = await fetch(`${PROVIDER_META.cohere.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      return response.ok || response.status === 429;
    } catch {
      return false;
    }
  },
};
