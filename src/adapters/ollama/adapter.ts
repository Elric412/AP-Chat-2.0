/**
 * Ollama Provider Adapter
 *
 * Local inference via Ollama's native `/api/chat` endpoint.
 *
 * The OpenAI-compatible `/v1/chat/completions` surface cannot receive
 * `num_ctx`, so Ollama silently ran every request at its default window
 * (4096 tokens) while the app budgeted history for the model's declared
 * window. Everything older than that was dropped without an error. The native
 * endpoint is the only one that accepts `num_ctx`, so this adapter speaks it.
 *
 * No authentication is required for a local daemon; a key is still forwarded
 * when the user points the adapter at a protected remote Ollama.
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import type { ProcessedAttachment } from '../../engine/attachment-processor';
import { PROVIDER_META } from '../../constants/provider-meta';
import { findModel } from '../../constants/model-registry';
import { uuidv7 } from '../../lib/uuid';

/** Ollama's own default when neither the client nor the daemon sets one. */
const DEFAULT_NUM_CTX = 4096;

function textOf(message: StreamMessage): string {
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => (part as { type: 'text'; text: string }).text)
    .join('\n');
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to an empty object; validation reports the malformed call.
  }
  return {};
}

function imagePayloads(attachments: ProcessedAttachment[] | undefined): string[] {
  if (!attachments?.length) return [];
  return attachments
    .filter((attachment) => attachment.attachment.type === 'image')
    .map((attachment) => attachment.dataUrl.replace(/^data:[^;]+;base64,/, ''))
    .filter((base64) => base64.length > 0);
}

function buildMessages(
  messages: StreamMessage[],
  attachments: ProcessedAttachment[] | undefined,
): Array<Record<string, unknown>> {
  return messages.map((msg, index) => {
    const text = textOf(msg);

    // Ollama matches tool results by `tool_name`, not by the OpenAI call id the
    // harness knows; the name is what lets it pair the result with the call.
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        content: text,
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
      };
    }

    // Replay assistant tool calls in Ollama's object-argument shape.
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: 'assistant',
        content: text,
        tool_calls: msg.toolCalls.map((call) => ({
          function: { name: call.name, arguments: parseArguments(call.arguments) },
        })),
      };
    }

    const isLastUser = msg.role === 'user' && index === messages.length - 1;
    const images = isLastUser ? imagePayloads(attachments) : [];
    return images.length > 0
      ? { role: msg.role, content: text, images }
      : { role: msg.role, content: text };
  });
}

function classifyError(status: number, body: string): ClassifiedError {
  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const message = parsed?.error ?? body;
  const lower = String(message).toLowerCase();

  if (status === 401 || status === 403) return { type: 'auth', message, retryable: false, httpStatus: status, providerId: 'ollama' };
  if (status === 404) return { type: 'malformed_request', message, retryable: false, httpStatus: status, providerId: 'ollama' };
  if (status === 429) return { type: 'rate_limit', message, retryable: true, retryAfterMs: 5000, httpStatus: status, providerId: 'ollama' };
  if (status === 400 && (lower.includes('context') || lower.includes('too large'))) {
    return { type: 'context_overflow', message, retryable: false, httpStatus: status, providerId: 'ollama' };
  }
  if (status >= 500) return { type: 'server', message, retryable: true, retryAfterMs: 2000, httpStatus: status, providerId: 'ollama' };
  return { type: 'unknown', message, retryable: false, httpStatus: status, providerId: 'ollama' };
}

/** `done_reason` is Ollama's stop reason; `tool_calls` wins when tools fired. */
function toFinishReason(reason: string | undefined, hadToolCalls: boolean): FinishReason {
  if (hadToolCalls) return 'tool_calls';
  if (reason === 'length') return 'length';
  if (reason === 'stop' || reason === 'unload') return 'stop';
  if (reason === 'content_filter') return 'content_filter';
  return 'unknown';
}

export const ollamaAdapter: ProviderAdapter = {
  providerId: 'ollama',

  async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const model = findModel(request.model);
    const contextWindow = model?.contextWindow ?? DEFAULT_NUM_CTX;

    // The window history was budgeted against and the window the daemon is
    // asked to allocate are now the same number. Without this they silently
    // diverge at Ollama's 4096-token default.
    const options: Record<string, unknown> = { num_ctx: contextWindow };

    const params = request.parameters;
    if (params.temperature !== null) options.temperature = params.temperature;
    if (params.topP !== null) options.top_p = params.topP;
    if (params.topK !== null) options.top_k = params.topK;
    if (params.maxOutputTokens !== null) options.num_predict = params.maxOutputTokens;
    if (params.seed !== null) options.seed = params.seed;
    if (params.repetitionPenalty !== null) options.repeat_penalty = params.repetitionPenalty;
    if (params.frequencyPenalty !== null) options.frequency_penalty = params.frequencyPenalty;
    if (params.presencePenalty !== null) options.presence_penalty = params.presencePenalty;
    if (Array.isArray(params.stopSequences) && params.stopSequences.length > 0) {
      options.stop = params.stopSequences;
    }

    const body: Record<string, unknown> = {
      model: request.model,
      messages: buildMessages(request.messages, request.attachments),
      stream: true,
      options,
    };

    if (params.responseFormat === 'json') body.format = 'json';

    // Only thinking-capable models accept `think`; sending it to a plain model
    // is a hard error, so the registry decides rather than the switch alone.
    if (model?.capabilities.supportsThinking) {
      if (params.thinkingEnabled) {
        body.think = true;
      } else if (params.thinkingEnabled === false) {
        body.think = false;
      }
    }

    // Native function calling — Ollama uses the OpenAI tool schema shape.
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
    }

    let response: Response;
    try {
      response = await fetch(`${PROVIDER_META.ollama.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (err: unknown) {
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: {
          type: 'network',
          message: err instanceof Error ? err.message : 'Could not reach Ollama',
          retryable: true,
          providerId: 'ollama',
        },
      };
      return;
    }

    if (!response.ok) {
      yield { type: 'error', error: classifyError(response.status, await response.text()) };
      return;
    }

    if (!response.body) {
      yield {
        type: 'error',
        error: { type: 'provider_outage', message: 'Ollama returned an empty stream', retryable: true, providerId: 'ollama' },
      };
      return;
    }

    yield { type: 'message_start' };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishReason: FinishReason = 'unknown';
    let inputTokens = 0;
    let outputTokens = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) continue;

          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(line); } catch { continue; }

          // A daemon-side failure can arrive mid-stream with HTTP 200.
          if (typeof parsed.error === 'string') {
            yield {
              type: 'error',
              error: { type: 'server', message: parsed.error, retryable: false, providerId: 'ollama' },
            };
            return;
          }

          const message = parsed.message as Record<string, unknown> | undefined;
          if (message) {
            if (typeof message.thinking === 'string' && message.thinking.length > 0) {
              yield { type: 'delta_thinking', content: message.thinking };
            }
            if (typeof message.content === 'string' && message.content.length > 0) {
              yield { type: 'delta_text', content: message.content };
            }

            const calls = message.tool_calls as Array<Record<string, unknown>> | undefined;
            if (calls?.length) {
              for (const call of calls) {
                const fn = call.function as Record<string, unknown> | undefined;
                if (!fn || typeof fn.name !== 'string') continue;
                const rawArguments = typeof fn.arguments === 'string'
                  ? fn.arguments
                  : JSON.stringify(fn.arguments ?? {});
                const callId = uuidv7();
                yield {
                  type: 'tool_call_delta',
                  toolCall: { id: callId, toolName: fn.name, argumentsDelta: rawArguments },
                };
                yield {
                  type: 'tool_call',
                  toolCall: {
                    id: callId,
                    toolName: fn.name,
                    arguments: parseArguments(rawArguments),
                    rawArguments,
                    status: 'pending_approval',
                  },
                };
                finishReason = 'tool_calls';
              }
            }
          }

          if (typeof parsed.prompt_eval_count === 'number') inputTokens = parsed.prompt_eval_count;
          if (typeof parsed.eval_count === 'number') outputTokens = parsed.eval_count;

          if (parsed.done === true) {
            const reason = typeof parsed.done_reason === 'string' ? parsed.done_reason : undefined;
            const resolved = toFinishReason(reason, finishReason === 'tool_calls');
            yield {
              type: 'usage',
              usage: {
                inputTokens,
                outputTokens,
                thinkingTokens: 0,
                cachedTokens: 0,
                totalTokens: inputTokens + outputTokens,
              },
            };
            yield { type: 'message_end', finishReason: resolved };
            return;
          }
        }
      }

      // The stream closed without a `done` line; still close the message.
      yield { type: 'message_end', finishReason };
    } finally {
      reader.releaseLock();
    }
  },

  async validateKey(): Promise<boolean> {
    // A local daemon has no key to validate; reaching /api/tags is the check.
    try {
      const response = await fetch(`${PROVIDER_META.ollama.baseUrl}/api/tags`, { method: 'GET' });
      return response.ok;
    } catch {
      return false;
    }
  },
};
