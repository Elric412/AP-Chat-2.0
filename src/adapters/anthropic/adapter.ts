/**
 * Anthropic Provider Adapter
 * 
 * Streams completions from the Anthropic Messages API using SSE.
 * Handles thinking blocks, tool use, and prompt caching.
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import type { ProcessedAttachment } from '../../engine/attachment-processor';
import { PROVIDER_META } from '../../constants/provider-meta';
import { classifyProviderFailure } from '../../swarm/providers/provider-failure';
import { assertWireModel, modelProfileFor } from '../../engine/model-profile';
import { parseAndRepairJson } from '../../agent/json-repair';
import { resolveNativeReasoning } from '../reasoning';
import { estimateJsonTokens, estimateTokens } from '../../lib/token-accounting';
import { planPromptCache, withAnthropicCacheBreakpoints } from '../../engine/prompt-cache';
import {
  fetchWithConnectTimeout,
  KeepaliveStallGuard,
  readChunkWithIdleTimeout,
} from '../stream-read';
import { normalizeSystemInstructions } from '../system-instructions';

/** Used only for a thinking model the registry doesn't describe. */
const DEFAULT_THINKING_BUDGET = 8192;
/** Last-resort output ceiling for a model the registry doesn't describe. */
const FALLBACK_MAX_OUTPUT_TOKENS = 8192;

function buildMessages(messages: StreamMessage[], attachments?: ProcessedAttachment[]): {
  system?: string;
  messages: Array<Record<string, unknown>>;
} {
  // Messages API has one top-level system parameter: join every system block
  // in order rather than keeping only the last one.
  const split = normalizeSystemInstructions('anthropic', messages);
  const systemPrompt = split.systemText.trim().length > 0 ? split.systemText : undefined;
  const normalized = split.messages;
  const apiMessages: Array<Record<string, unknown>> = [];

  for (let i = 0; i < normalized.length; i++) {
    const msg = normalized[i];
    const textParts = msg.content.filter((p) => p.type === 'text');
    const text = textParts.map((p) => (p as { type: 'text'; text: string }).text).join('\n');


    // Tool results ride as a user message with tool_result blocks (Anthropic
    // has no 'tool' role). Consecutive tool messages are merged by the API.
    if (msg.role === 'tool' && msg.toolCallId) {
      apiMessages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: msg.toolCallId, content: text }],
      });
      continue;
    }

    // Assistant message that made native tool calls → echo tool_use blocks.
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const contentParts: Array<Record<string, unknown>> = [];
      // Thinking blocks come FIRST, exactly as received. The API rejects a
      // continued tool loop whose thinking block is missing or reordered.
      for (const block of msg.providerBlocks ?? []) {
        if (block.provider === 'anthropic' && block.kind === 'thinking') {
          contentParts.push(block.payload as Record<string, unknown>);
        }
      }
      if (text) contentParts.push({ type: 'text', text });
      for (const tc of msg.toolCalls) {
        let input: unknown = {};
        try { input = JSON.parse(tc.arguments); } catch { /* keep {} */ }
        contentParts.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      apiMessages.push({ role: 'assistant', content: contentParts });
      continue;
    }

    // Last user message with attachments → multimodal
    const isLastUser = msg.role === 'user' && i === messages.length - 1;
    if (isLastUser && attachments?.length) {
      const contentParts: Array<Record<string, unknown>> = [];
      for (const pa of attachments) {
        if (pa.attachment.type === 'image') {
          const base64 = pa.dataUrl.split(',')[1] ?? '';
          contentParts.push({
            type: 'image',
            source: { type: 'base64', media_type: pa.attachment.mimeType, data: base64 },
          });
        } else if (pa.attachment.type === 'document' && pa.attachment.mimeType === 'application/pdf') {
          const base64 = pa.dataUrl.split(',')[1] ?? '';
          contentParts.push({
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: base64 },
          });
        }
      }
      contentParts.push({ type: 'text', text });
      apiMessages.push({ role: 'user', content: contentParts });
    } else {
      apiMessages.push({ role: msg.role, content: text });
    }
  }

  return { system: systemPrompt, messages: apiMessages };
}

function classifyError(status: number, body: string, headers?: Record<string, string | null>, model?: string): ClassifiedError {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const message = parsed?.error?.message ?? body;
  const failure = classifyProviderFailure({ providerId: 'anthropic', model, status, message, body, headers });
  if (status === 404) {
    return { ...failure, type: 'unknown', message: `Model not found. ${message}`, retryable: false, failureKind: 'model_unavailable' };
  }
  return {
    ...failure,
    type: status === 408 ? 'network' : failure.type,
    message,
    retryAfterMs: failure.retryAfterMs ?? (status === 429 ? 5000 : undefined),
  };
}

export const anthropicAdapter: ProviderAdapter = {
  providerId: 'anthropic',

  async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const baseUrl = PROVIDER_META.anthropic.baseUrl;
    const { system, messages } = buildMessages(request.messages, request.attachments);

    // Send the selected model verbatim. A silent alias to an older model is a
    // capability downgrade the user never asked for.
    const profile = modelProfileFor('anthropic', request.model);
    const modelName = profile.wireId;
    assertWireModel(request.model, modelName, 'anthropic');
    const maxTokens = request.parameters.maxOutputTokens ?? profile.maxOutputTokens ?? FALLBACK_MAX_OUTPUT_TOKENS;

    const body: Record<string, unknown> = {
      model: modelName,
      messages,
      max_tokens: maxTokens,
      stream: true,
    };

    // Native function calling — merge caller-provided tool schemas.
    if (request.tools && request.tools.length > 0) {
      body.tools = [...(body.tools as Array<Record<string, unknown>> ?? []), ...request.tools];
      body.tool_choice = { type: request.toolChoice === 'none' ? 'none' : 'auto' };
    }

    // Web search — Anthropic's server tool (beta). The harness already offers
    // its own `web_search` function; Anthropic rejects duplicate tool names, so
    // only add the server tool when that function is not in the request.
    if (request.webSearchEnabled) {
      const existing = (body.tools as Array<Record<string, unknown>> | undefined) ?? [];
      const alreadyHasSearch = existing.some((tool) => tool.name === 'web_search');
      if (!alreadyHasSearch) {
        body.tools = [...existing, { type: 'web_search_20250305', name: 'web_search', max_uses: 5 }];
      }
    }

    // Prompt-prefix caching. The registry declares it for every Anthropic model
    // and the stream reader already reports `cache_read_input_tokens`, but no
    // request ever carried a breakpoint, so the stable prefix was re-billed in
    // full on every turn. Breakpoints only go out when the prefix is long
    // enough for the provider to cache it.
    const cachePlan = planPromptCache({
      providerId: 'anthropic',
      systemTokens: system ? estimateTokens(system) : 0,
      toolTokens: body.tools ? estimateJsonTokens(body.tools) : 0,
    });
    const cached = withAnthropicCacheBreakpoints(
      system,
      body.tools as Array<Record<string, unknown>> | undefined,
      cachePlan,
    );
    if (cached.system) body.system = cached.system;
    if (cached.tools) body.tools = cached.tools;
    // Anthropic: temperature and top_p are mutually exclusive
    if (request.parameters.temperature !== null) {
      body.temperature = request.parameters.temperature;
    } else if (request.parameters.topP !== null) {
      body.top_p = request.parameters.topP;
    }
    if (request.parameters.topK !== null) body.top_k = request.parameters.topK;
    if (Array.isArray(request.parameters.stopSequences) && request.parameters.stopSequences.length > 0) body.stop_sequences = request.parameters.stopSequences;

    // Extended thinking — the budget this model declares, clamped to its own
    // scale (see adapters/reasoning) AND to the output ceiling. Anthropic
    // requires max_tokens > thinking.budget_tokens, so a budget larger than the
    // model's output limit would make every request invalid.
    if (request.parameters.thinkingEnabled) {
      const native = resolveNativeReasoning(modelName, request.parameters.thinkingLevel);
      // No declared budget means this model exposes no thinking control here;
      // sending a guessed budget would make every request invalid.
      if (native.supported && typeof native.value === 'number') {
        const ceiling = maxTokens;
        const budgetTokens = Math.max(1024, Math.min(native.value, Math.max(1024, ceiling - 1024)));
        // A user-set ceiling below the minimum viable thinking budget is raised
        // only as far as the provider's own rule requires.
        body.max_tokens = Math.max(ceiling, budgetTokens + 1024);
        body.thinking = {
          type: 'enabled',
          budget_tokens: budgetTokens,
        };
        body.temperature = 1;
        // Anthropic rejects requests combining temperature with top_p, and forbids top_k with thinking.
        delete body.top_p;
        delete body.top_k;
      }
    }

    let response: Response;
    let cleanupFetch: () => void;
    try {
      const res = await fetchWithConnectTimeout(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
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
          message: err instanceof Error ? err.message : 'Network error connecting to Anthropic',
          retryable: true,
          providerId: 'anthropic',
        },
      };
      return;
    }

    if (!response.ok) {
      cleanupFetch();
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

    // Tool use accumulation
    let currentToolUseId = '';
    let currentToolUseName = '';
    let currentToolUseArgs = '';
    let inToolUse = false;
  // Extended thinking arrives as a block whose signature is streamed
  // separately; both halves are replayed together on the assistant turn.
  let inThinking = false;
  let thinkingText = '';
  let thinkingSignature = '';

    // Web search results accumulation
    const webSearchResults: Array<{ url: string; title: string; snippet: string }> = [];

    // Track input tokens reported at message_start to avoid double counting on cumulative message_delta
    let startInputTokens = 0;
    let finishReason: FinishReason = 'unknown';
    const keepaliveGuard = new KeepaliveStallGuard();

    const toFinishReason = (reason: string | undefined): FinishReason => {
      if (reason === 'max_tokens') return 'length';
      // A paused server-tool turn is not the end of the answer: the run resumes
      // it once with the same transcript instead of treating it as complete.
      if (reason === 'pause_turn') return 'pause';
      if (reason === 'tool_use') return 'tool_calls';
      if (reason === 'end_turn' || reason === 'stop_sequence' || reason === 'stop') return 'stop';
      if (reason === 'refusal') return 'content_filter';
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
              message: err instanceof Error ? err.message : 'Anthropic stream timed out',
              retryable: true,
              providerId: 'anthropic',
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
                  message: err instanceof Error ? err.message : 'Anthropic stream stalled',
                  retryable: true,
                  providerId: 'anthropic',
                },
              };
              return;
            }
            continue;
          }
          if (line.startsWith('event: ')) continue;
          if (!line.startsWith('data: ')) continue;

          const data = line.slice(6).trim();
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(data); } catch { continue; }

          const eventType = parsed.type as string;
          if (eventType && eventType !== 'ping') keepaliveGuard.touch();

          switch (eventType) {
            case 'content_block_start': {
              const block = parsed.content_block as Record<string, unknown>;
              const blockType = block?.type as string;

              if (blockType === 'thinking') {
                inThinking = true;
                thinkingText = typeof block.thinking === 'string' ? block.thinking : '';
                thinkingSignature = typeof block.signature === 'string' ? block.signature : '';
              }

              if (blockType === 'tool_use') {
                inToolUse = true;
                currentToolUseId = (block.id as string) ?? '';
                currentToolUseName = (block.name as string) ?? '';
                currentToolUseArgs = '';
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    ...(currentToolUseId ? { id: currentToolUseId } : {}),
                    toolName: currentToolUseName,
                    argumentsDelta: '',
                  },
                };
              }

              // Handle web_search_tool_result for extracting citations
              if (blockType === 'web_search_tool_result') {
                const searchResults = block.content as Array<Record<string, unknown>> | undefined;
                if (searchResults) {
                  for (const result of searchResults) {
                    if (result.type === 'web_search_result') {
                      const url = (result.url as string) ?? '';
                      const title = (result.title as string) ?? '';
                      // encrypted_content is an opaque blob, useless as a citation
                      // excerpt. Use the readable metadata the API does return.
                      const pageAge = typeof result.page_age === 'string' ? result.page_age : '';
                      const snippet = typeof result.page_content === 'string'
                        ? result.page_content
                        : (pageAge ? `Published ${pageAge}` : '');
                      if (url && !webSearchResults.some(r => r.url === url)) {
                        webSearchResults.push({ url, title, snippet });
                        yield {
                          type: 'citation',
                          citation: {
                            url,
                            title,
                            snippet,
                            source: url,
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

            case 'content_block_delta': {
              const delta = parsed.delta as Record<string, unknown>;
              if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
                yield { type: 'delta_text', content: delta.text };
              }
              if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                thinkingText += delta.thinking;
                yield { type: 'delta_thinking', content: delta.thinking };
              }
              if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
                thinkingSignature += delta.signature;
              }
              // Tool use input accumulation
              if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                currentToolUseArgs += delta.partial_json;
                yield {
                  type: 'tool_call_delta',
                  toolCall: {
                    ...(currentToolUseId ? { id: currentToolUseId } : {}),
                    ...(currentToolUseName ? { toolName: currentToolUseName } : {}),
                    argumentsDelta: delta.partial_json,
                  },
                };
              }
              break;
            }

            case 'content_block_stop': {
              if (inThinking) {
                yield {
                  type: 'provider_block',
                  providerBlock: {
                    provider: 'anthropic',
                    kind: 'thinking',
                    payload: { type: 'thinking', thinking: thinkingText, signature: thinkingSignature },
                    opaque: true,
                  },
                };
                inThinking = false;
                thinkingText = '';
                thinkingSignature = '';
              }
              if (inToolUse) {
                const res = parseAndRepairJson(currentToolUseArgs);
                const parsedArgs = (res.success && res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed))
                  ? (res.parsed as Record<string, unknown>)
                  : {};
                yield {
                  type: 'tool_call',
                  toolCall: {
                    id: currentToolUseId,
                    toolName: currentToolUseName,
                    arguments: parsedArgs,
                    rawArguments: currentToolUseArgs,
                    status: 'pending_approval',
                  },
                };
                inToolUse = false;
                currentToolUseId = '';
                currentToolUseName = '';
                currentToolUseArgs = '';
              }
              break;
            }

            case 'message_delta': {
              const delta = parsed.delta as Record<string, unknown> | undefined;
              if (typeof delta?.stop_reason === 'string') {
                finishReason = toFinishReason(delta.stop_reason);
              }
              const usageObj = parsed.usage as Record<string, number> | undefined;
              if (usageObj) {
                const rawInput = usageObj.input_tokens ?? 0;
                const deltaInput = Math.max(0, rawInput - startInputTokens);
                const outputTokens = usageObj.output_tokens ?? 0;
                yield {
                  type: 'usage',
                  usage: {
                    inputTokens: deltaInput,
                    outputTokens,
                    thinkingTokens: 0,
                    cachedTokens: 0,
                    totalTokens: deltaInput + outputTokens,
                  },
                };
              }
              break;
            }

            case 'message_start': {
              const msg = parsed.message as Record<string, unknown> | undefined;
              const startUsage = msg?.usage as Record<string, number> | undefined;
              if (startUsage) {
                startInputTokens = startUsage.input_tokens ?? 0;
                yield {
                  type: 'usage',
                  usage: {
                    inputTokens: startInputTokens,
                    outputTokens: 0,
                    thinkingTokens: 0,
                    cachedTokens: startUsage.cache_read_input_tokens ?? 0,
                    totalTokens: startInputTokens,
                  },
                };
              }
              break;
            }

            case 'message_stop':
              yield { type: 'message_end', finishReason };
              return;

            case 'error': {
              const err = parsed.error as Record<string, string> | undefined;
              yield {
                type: 'error',
                error: {
                  type: 'server',
                  message: err?.message ?? 'Stream error',
                  retryable: true,
                  providerId: 'anthropic',
                },
              };
              return;
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
      cleanupFetch();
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
          body: JSON.stringify({ providerId: 'anthropic', apiKey }),
        });
        if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
          const data = await res.json();
          return Boolean(data.valid);
        }
      }
      const response = await fetch(`${PROVIDER_META.anthropic.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true',
        },
        body: JSON.stringify({
          model: 'claude-3-5-haiku-20241022',
          max_tokens: 1,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      return response.status !== 401 && response.status !== 403;
    } catch {
      return false;
    }
  },
};
