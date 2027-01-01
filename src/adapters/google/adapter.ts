/**
 * Google Gemini Provider Adapter
 * 
 * Streams completions from the Gemini REST API using SSE.
 * Handles thinking blocks, grounding/search results, and function calls.
 */

import type { ProviderAdapter, StreamRequest, StreamMessage } from '../types';
import type { NormalizedStreamEvent, ClassifiedError, FinishReason } from '../../types/adapters';
import type { ProcessedAttachment } from '../../engine/attachment-processor';
import { PROVIDER_META } from '../../constants/provider-meta';
import { resolveModelId } from '../../constants/model-registry';
import { isServerGeminiProxyAvailable } from '../provider-fetch';
import { resolveThinkingValue, toWireReasoningValue } from '../reasoning';
import { assertWireModel, modelProfileFor } from '../../engine/model-profile';
import { classifyProviderFailure } from '../../swarm/providers/provider-failure';
import {
  fetchWithConnectTimeout,
  KeepaliveStallGuard,
  readChunkWithIdleTimeout,
} from '../stream-read';
import { normalizeSystemInstructions } from '../system-instructions';

function toGeminiInlinePart(pa: ProcessedAttachment): Record<string, unknown> | null {
  const mimeType = pa.attachment.mimeType || pa.dataUrl.match(/^data:([^;]+);/)?.[1] || '';
  const isMedia = pa.attachment.type === 'image' || pa.attachment.type === 'audio' || pa.attachment.type === 'video';
  const isPdf = mimeType.toLowerCase() === 'application/pdf';
  if (!isMedia && !isPdf) return null;
  const commaIdx = pa.dataUrl.indexOf(',');
  const base64 = (commaIdx >= 0 ? pa.dataUrl.slice(commaIdx + 1) : pa.dataUrl).trim();
  if (!base64 || !mimeType) return null;
  return {
    inline_data: { mime_type: mimeType, data: base64 },
  };
}


function buildContents(
  messages: StreamMessage[],
  attachments: ProcessedAttachment[] | undefined,
  requireThoughtSignature: boolean,
): {
  systemInstruction?: Record<string, unknown>;
  contents: Array<Record<string, unknown>>;
} {
  // Gemini carries system instructions in systemInstruction.parts; join every
  // system message in order and keep the conversation turns separate.
  const split = normalizeSystemInstructions('google', messages);
  const normalized = split.messages;
  const contents: Array<Record<string, unknown>> = [];

  const pushTurn = (role: 'user' | 'model', parts: Array<Record<string, unknown>>): void => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role && Array.isArray(prev.parts)) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  let i = 0;
  let lastModelHadNativeFunctionCalls = false;
  while (i < normalized.length) {
    const msg = normalized[i];
    const textParts = msg.content.filter((p) => p.type === 'text');
    const text = textParts.map((p) => (p as { type: 'text'; text: string }).text).join('\n');

    // Group consecutive tool responses into one Gemini user turn paired with the prior model turn.
    if (msg.role === 'tool') {
      const functionResponseParts: Array<Record<string, unknown>> = [];
      const textResponseParts: Array<Record<string, unknown>> = [];
      while (i < normalized.length && normalized[i].role === 'tool') {
        const toolMsg = normalized[i];
        const toolText = toolMsg.content
          .filter((p) => p.type === 'text')
          .map((p) => (p as { type: 'text'; text: string }).text)
          .join('\n');
        const name = toolMsg.toolName || (toolMsg as { toolName?: string }).toolName || 'tool';
        let response: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(toolText || '{}');
          response = typeof parsed === 'object' && parsed !== null ? parsed : { result: parsed };
        } catch {
          response = { result: toolText };
        }
        if (lastModelHadNativeFunctionCalls) {
          functionResponseParts.push({
            functionResponse: {
              name,
              response,
              ...(toolMsg.toolCallId ? { id: toolMsg.toolCallId } : {}),
            },
          });
        } else {
          textResponseParts.push({
            text: `[Tool result for "${name}": ${toolText}]`,
          });
        }
        i++;
      }
      if (lastModelHadNativeFunctionCalls && functionResponseParts.length > 0) {
        pushTurn('user', functionResponseParts);
      } else if (textResponseParts.length > 0) {
        pushTurn('user', textResponseParts);
      }
      lastModelHadNativeFunctionCalls = false;
      continue;
    }

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (text) parts.push({ text });
      const turnHasNativeSig = msg.toolCalls.some((tc) => Boolean(tc.thoughtSignature));
      const useNativeCalls = turnHasNativeSig || !requireThoughtSignature;
      for (const tc of msg.toolCalls) {
        let args: unknown = {};
        try { args = JSON.parse(tc.arguments); } catch { /* keep {} */ }
        if (useNativeCalls) {
          parts.push({
            functionCall: {
              name: tc.name,
              args,
              ...(tc.id ? { id: tc.id } : {}),
            },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        } else {
          // Thinking-enabled Gemini models reject unsigned functionCall turns from cross-provider history.
          parts.push({
            text: `[Called tool "${tc.name}" with arguments: ${tc.arguments || '{}'}]`,
          });
        }
      }
      pushTurn('model', parts);
      lastModelHadNativeFunctionCalls = useNativeCalls;
      i++;
      continue;
    }

    lastModelHadNativeFunctionCalls = false;
    const role = msg.role === 'assistant' ? 'model' : 'user';

    const isLastUser = msg.role === 'user' && i === normalized.length - 1;
    if (isLastUser && attachments?.length) {
      const parts: Array<Record<string, unknown>> = [];
      for (const pa of attachments) {
        const inlinePart = toGeminiInlinePart(pa);
        if (inlinePart) parts.push(inlinePart);
      }
      if (text.length > 0 || parts.length === 0) {
        parts.push({ text });
      }
      pushTurn(role, parts);
    } else if (text.length > 0 || contents.length === 0 || role === 'user') {
      pushTurn(role, [{ text }]);
    }
    i++;
  }

  const systemText = split.systemText.trim();
  const systemInstruction = systemText ? { parts: [{ text: systemText }] } : undefined;
  return { systemInstruction, contents };
}

function isHtmlResponseBody(body: string): boolean {
  const trimmed = body.trim();
  return trimmed.startsWith('<!doctype') || trimmed.startsWith('<!DOCTYPE') || trimmed.startsWith('<html');
}

function classifyError(status: number, body: string, headers?: Record<string, string | null>, model?: string): ClassifiedError {
  if (isHtmlResponseBody(body)) {
    if (status === 401 || status === 403) {
      return {
        type: 'auth',
        message: `Server proxy blocked the Gemini request (HTTP ${status}). Add a free Google AI Studio API key in Settings → API Keys to connect directly.`,
        retryable: false,
        httpStatus: status,
        providerId: 'google',
      };
    }
    return {
      type: status >= 500 ? 'server' : 'unknown',
      message: `Gemini endpoint returned an HTML error page (HTTP ${status}).`,
      retryable: status >= 500,
      httpStatus: status,
      providerId: 'google',
    };
  }

  const parsed = (() => { try { return JSON.parse(body); } catch { return null; } })();
  const message = parsed?.error?.message ?? parsed?.message ?? body;
  const lowerMsg = String(message).toLowerCase();
  const failure = classifyProviderFailure({
    providerId: 'google',
    model,
    status: status || undefined,
    message: String(message),
    body,
    headers,
  });
  // Gemini phrases quota errors as RESOURCE_EXHAUSTED with an in-message hint.
  if (failure.failureKind === 'unknown' && /quota|resource_exhausted|rate limit|high demand|exceeded your current quota/.test(lowerMsg)) {
    const retryMs = failure.retryAfterMs ?? 3000;
    return { ...failure, type: 'rate_limit', retryable: true, retryAfterMs: retryMs, failureKind: 'account_rate_limit', retryDomain: 'account' };
  }
  return { ...failure, message: String(message), retryAfterMs: failure.retryAfterMs ?? (status === 429 ? 3000 : undefined) };
}

export const googleAdapter: ProviderAdapter = {
  providerId: 'google',

  async *stream(apiKey: string, request: StreamRequest): AsyncGenerator<NormalizedStreamEvent, void, undefined> {
    const baseUrl = PROVIDER_META.google.baseUrl;
    const profile = modelProfileFor('google', request.model);
    const thinkingActive = Boolean(
      request.parameters.thinkingEnabled && profile.capabilities?.supportsThinking !== false && profile.thinking,
    );
    const { systemInstruction, contents } = buildContents(request.messages, request.attachments, thinkingActive);

    const body: Record<string, unknown> = { contents };

    if (systemInstruction) body.systemInstruction = systemInstruction;

    if (request.tools && request.tools.length > 0) {
      body.tools = [...(body.tools as Array<Record<string, unknown>> ?? []), ...request.tools];
    }

    let modelName = profile.wireId;
    const lowerName = modelName.toLowerCase();
    if (lowerName === 'auto' || lowerName === 'fast') {
      modelName = 'gemini-3.1-flash-lite';
    } else if (lowerName === 'heavy') {
      modelName = 'gemini-3.1-pro-preview';
    } else if (lowerName === 'max') {
      modelName = 'gemini-4-argon';
    } else if (lowerName === 'image') {
      modelName = 'gemini-nano-banana-2.1';
    }

    const isGemini4 =
      modelName.startsWith('gemini-4') || profile.thinking?.parameterName === 'thinkingLevel';
    const isGemini3Or4 = isGemini4 || modelName.startsWith('gemini-3');
    const supportsGeminiXHigh = modelName.includes('hydrogen') || modelName.includes('neon');

    const existingTools = (body.tools as Array<Record<string, unknown>> | undefined) ?? [];
    const declaredNames = new Set<string>();
    let hasMapsTool = false;
    for (const tool of existingTools) {
      if (Object.prototype.hasOwnProperty.call(tool, 'googleMaps')) hasMapsTool = true;
      const decls = tool.functionDeclarations as Array<{ name?: string }> | undefined;
      if (Array.isArray(decls)) {
        for (const decl of decls) {
          if (typeof decl?.name === 'string') declaredNames.add(decl.name);
        }
      }
    }
    const hasFunctionDeclarations = declaredNames.size > 0;
    const isJsonOutput = request.parameters.responseFormat === 'json';
    const allowBuiltins = request.toolChoice !== 'none' && !isJsonOutput && !hasMapsTool;
    const hasUserUrl = request.messages.some(
      (m) => m.role === 'user' && m.content.some((p) => p.type === 'text' && /https?:\/\/\S+/i.test(p.text)),
    );
    const addedBuiltins: Array<Record<string, unknown>> = [];
    if (allowBuiltins && request.webSearchEnabled && (!hasFunctionDeclarations || (isGemini3Or4 && !declaredNames.has('web_search')))) {
      addedBuiltins.push({ googleSearch: {} });
    }
    if (allowBuiltins && isGemini3Or4 && hasUserUrl && !declaredNames.has('web_open')) {
      addedBuiltins.push({ urlContext: {} });
    }
    if (addedBuiltins.length > 0) {
      body.tools = [...existingTools, ...addedBuiltins];
      if (hasFunctionDeclarations) {
        body.toolConfig = { includeServerSideToolInvocations: true };
      }
    }
    if (request.toolChoice === 'none' && hasFunctionDeclarations) {
      body.toolConfig = {
        ...((body.toolConfig as Record<string, unknown> | undefined) ?? {}),
        functionCallingConfig: { mode: 'NONE' },
      };
    }

    const generationConfig: Record<string, unknown> = {};
    if (!isGemini4) {
      if (request.parameters.temperature !== null && request.parameters.temperature !== undefined) generationConfig.temperature = request.parameters.temperature;
      if (request.parameters.topP !== null && request.parameters.topP !== undefined) generationConfig.topP = request.parameters.topP;
      if (request.parameters.topK !== null && request.parameters.topK !== undefined) generationConfig.topK = request.parameters.topK;
      if (request.parameters.presencePenalty !== null && request.parameters.presencePenalty !== undefined) generationConfig.presencePenalty = request.parameters.presencePenalty;
    }
    if (request.parameters.maxOutputTokens !== null && request.parameters.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.parameters.maxOutputTokens;
    if (Array.isArray(request.parameters.stopSequences) && request.parameters.stopSequences.length > 0) generationConfig.stopSequences = request.parameters.stopSequences;
    if (isJsonOutput) generationConfig.responseMimeType = 'application/json';

    if (thinkingActive && profile.thinking) {
      const declared = resolveThinkingValue(profile.id, request.parameters.thinkingLevel);
      if (declared !== undefined) {
        const paramName = profile.thinking.parameterName;
        let wireVal = toWireReasoningValue(paramName, declared);
        if (paramName === 'thinkingBudget' && typeof wireVal === 'number') {
          wireVal = Math.min(65535, Math.max(-1, wireVal));
          if (request.toolChoice === 'none') {
            wireVal = wireVal === -1 ? 1024 : Math.min(wireVal, 1024);
          }
        } else if (isGemini4 && typeof wireVal === 'string') {
          if (request.toolChoice === 'none') {
            wireVal = 'LOW';
          } else {
            if (wireVal === 'XHIGH' && !supportsGeminiXHigh) wireVal = 'HIGH';
            if (wireVal === 'MINIMAL') wireVal = 'LOW';
          }
        }
        generationConfig.thinkingConfig = {
          [paramName]: wireVal,
          includeThoughts: request.toolChoice !== 'none',
        };
      }
    } else if (request.parameters.thinkingEnabled === false && profile.capabilities?.supportsThinking !== false && profile.thinking) {
      // Explicitly turn down thinking so Gemini does not consume the whole
      // output budget on hidden thought tokens when the caller disabled it.
      const paramName = profile.thinking.parameterName;
      if (paramName === 'thinkingBudget') {
        const minBudget = profile.thinking.minBudgetTokens ?? 0;
        generationConfig.thinkingConfig = {
          thinkingBudget: minBudget > 0 ? minBudget : 0,
          includeThoughts: false,
        };
      } else if (paramName === 'thinkingLevel') {
        generationConfig.thinkingConfig = {
          thinkingLevel: 'LOW',
          includeThoughts: false,
        };
      }
    }

    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    const isBrowser = typeof window !== 'undefined';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (!isBrowser) {
      headers['User-Agent'] = 'aistudio-build';
    }
    const sharedServerKey =
      typeof process !== 'undefined' && process.env?.ALLOW_SHARED_GEMINI_KEY !== 'false'
        ? (process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || '')
        : '';
    const effectiveKey = apiKey || sharedServerKey;
    if (effectiveKey) {
      headers['x-goog-api-key'] = effectiveKey;
    }
    // The app's own Gemini route exists only when its server runs. Without it,
    // call Google directly (CORS-enabled) with the user's key.
    const useServerRoute = isBrowser && (await isServerGeminiProxyAvailable());
    if (isBrowser && !useServerRoute && !effectiveKey) {
      yield {
        type: 'error',
        error: {
          type: 'auth',
          message: 'Add your Google AI Studio API key in Settings → API Keys to chat with Gemini models (it is free at aistudio.google.com).',
          retryable: false,
          providerId: 'google',
        },
      };
      return;
    }

    // One request, one model. Never substitute a different model silently.
    const expectedWire = resolveModelId(request.model);
    assertWireModel(expectedWire, modelName, 'google');
    const directEndpoint = `${baseUrl}/v1beta/models/${modelName}:streamGenerateContent?alt=sse${effectiveKey ? `&key=${encodeURIComponent(effectiveKey)}` : ''}`;
    const directBody = JSON.stringify(body);
    const endpoint = useServerRoute ? '/api/gemini/stream' : directEndpoint;
    const postBody = useServerRoute ? JSON.stringify({ model: modelName, payload: body }) : directBody;

    let response: Response;
    let cleanupFetch: () => void;
    try {
      const res = await fetchWithConnectTimeout(
        endpoint,
        {
          method: 'POST',
          headers,
          body: postBody,
          signal: request.signal,
        },
        { timeoutMs: 45_000 },
      );
      response = res.response;
      cleanupFetch = res.cleanup;
    } catch (err: unknown) {
      if (request.signal?.aborted) return;
      if (useServerRoute && effectiveKey) {
        try {
          const directRes = await fetchWithConnectTimeout(
            directEndpoint,
            { method: 'POST', headers, body: directBody, signal: request.signal },
            { timeoutMs: 45_000 },
          );
          response = directRes.response;
          cleanupFetch = directRes.cleanup;
        } catch (directErr: unknown) {
          if (request.signal?.aborted) return;
          yield {
            type: 'error',
            error: {
              type: 'network',
              message: directErr instanceof Error ? directErr.message : 'Network error connecting to Google Gemini',
              retryable: true,
              providerId: 'google',
            },
          };
          return;
        }
      } else {
        yield {
          type: 'error',
          error: {
            type: 'network',
            message: err instanceof Error ? err.message : 'Network error connecting to Google Gemini',
            retryable: true,
            providerId: 'google',
          },
        };
        return;
      }
    }

    if (!response.ok || !response.body) {
      cleanupFetch();
      const errorBody = await response.text();
      const proxyBlocked =
        useServerRoute
        && Boolean(effectiveKey)
        && (response.status === 403 || response.status === 404 || response.status === 405 || response.status === 501 || response.status === 502 || response.status === 503 || isHtmlResponseBody(errorBody));
      if (proxyBlocked && !request.signal?.aborted) {
        try {
          const directRes = await fetchWithConnectTimeout(
            directEndpoint,
            { method: 'POST', headers, body: directBody, signal: request.signal },
            { timeoutMs: 45_000 },
          );
          response = directRes.response;
          cleanupFetch = directRes.cleanup;
          if (!response.ok || !response.body) {
            cleanupFetch();
            const directErrorBody = await response.text();
            const headerMap: Record<string, string | null> = {};
            response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
            yield { type: 'error', error: classifyError(response.status, directErrorBody, headerMap, request.model) };
            return;
          }
        } catch (directErr: unknown) {
          if (request.signal?.aborted) return;
          yield {
            type: 'error',
            error: {
              type: 'network',
              message: directErr instanceof Error ? directErr.message : 'Network error connecting to Google Gemini',
              retryable: true,
              providerId: 'google',
            },
          };
          return;
        }
      } else {
        const headerMap: Record<string, string | null> = {};
        response.headers.forEach((value, key) => { headerMap[key.toLowerCase()] = value; });
        yield { type: 'error', error: classifyError(response.status, errorBody, headerMap, request.model) };
        return;
      }
    }

    yield { type: 'message_start' };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let totalCachedTokens = 0;
    let finishReason: FinishReason = 'unknown';
    let rawFinishReason = '';
    let promptBlockReason = '';
    let emittedOutput = false;
    let turnThoughtSig: string | undefined;
    const seenCitations = new Set<string>();

    const toFinishReason = (reason: string): FinishReason => {
      const upper = reason.toUpperCase();
      if (upper === 'MAX_TOKENS') return 'length';
      if (upper === 'STOP') return 'stop';
      if (upper === 'SAFETY' || upper === 'RECITATION' || upper === 'BLOCKLIST' || upper === 'PROHIBITED_CONTENT') return 'content_filter';
      return 'unknown';
    };

    try {
      const processLine = function* (line: string): Generator<NormalizedStreamEvent, void, undefined> {
        if (!line || line.startsWith(':')) return;
        if (!line.startsWith('data: ')) return;

        const data = line.slice(6).trim();
        if (data === '[DONE]') return;

        let parsed: Record<string, unknown>;
        try { parsed = JSON.parse(data); } catch { return; }

        if (parsed.error) {
          const errObj = parsed.error as { message?: string; code?: number; status?: string };
          yield { type: 'error', error: classifyError(errObj.code || 500, JSON.stringify(parsed)) };
          return;
        }

        const promptFeedback = parsed.promptFeedback as { blockReason?: string } | undefined;
        if (promptFeedback?.blockReason) {
          promptBlockReason = promptFeedback.blockReason;
        }

        const candidates = parsed.candidates as Array<Record<string, unknown>> | undefined;
        if (candidates?.[0]) {
          const candidate = candidates[0];
          if (typeof candidate.finishReason === 'string') {
            rawFinishReason = candidate.finishReason;
            finishReason = toFinishReason(candidate.finishReason);
          }
          const candidateSig =
            (candidate.thoughtSignature as string | undefined) ||
            (candidate.thought_signature as string | undefined);
          if (candidateSig && !turnThoughtSig) turnThoughtSig = candidateSig;

          const content = candidate.content as Record<string, unknown> | undefined;
          const parts = content?.parts as Array<Record<string, unknown>> | undefined;

          if (parts) {
            for (const part of parts) {
              const fnCall = part.functionCall as Record<string, unknown> | undefined;
              const partSig =
                (part.thoughtSignature as string | undefined) ||
                (part.thought_signature as string | undefined) ||
                (fnCall?.thoughtSignature as string | undefined) ||
                (fnCall?.thought_signature as string | undefined);
              if (partSig && !turnThoughtSig) turnThoughtSig = partSig;

              if (typeof part.text === 'string') {
                if (part.thought === true) {
                  yield { type: 'delta_thinking', content: part.text };
                } else {
                  yield { type: 'delta_text', content: part.text };
                }
              }

              // Share turnThoughtSig across parallel calls when Gemini signs only the first part.
              if (fnCall) {
                const callName = (fnCall.name as string) ?? '';
                const callId = (fnCall.id as string) || `call_${callName}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const thoughtSig = partSig || candidateSig || turnThoughtSig;
                // Gemini delivers complete functionCall parts; announce the
                // call as assembling before the ready call, same lifecycle.
                yield {
                  type: 'tool_call_delta',
                  toolCall: { id: callId, toolName: callName, argumentsDelta: '' },
                };
                yield {
                  type: 'tool_call',
                  toolCall: {
                    id: callId,
                    toolName: callName,
                    arguments: (fnCall.args as Record<string, unknown>) ?? {},
                    thoughtSignature: thoughtSig,
                    status: 'pending_approval',
                  },
                };
              }
            }
          }

          // Grounding metadata — extract web/maps chunks with supporting text snippets
          const groundingMeta = candidate.groundingMetadata as Record<string, unknown> | undefined;
          if (groundingMeta) {
            const snippetByChunk = new Map<number, string[]>();
            const supports = groundingMeta.groundingSupports as Array<Record<string, unknown>> | undefined;
            if (Array.isArray(supports)) {
              for (const support of supports) {
                const segText = (support.segment as { text?: string } | undefined)?.text?.trim();
                const indices = support.groundingChunkIndices as number[] | undefined;
                if (!segText || !Array.isArray(indices)) continue;
                for (const idx of indices) {
                  const list = snippetByChunk.get(idx) ?? [];
                  if (list.length < 2) list.push(segText);
                  snippetByChunk.set(idx, list);
                }
              }
            }

            const chunks = groundingMeta.groundingChunks as Array<Record<string, unknown>> | undefined;
            if (chunks) {
              for (let idx = 0; idx < chunks.length; idx++) {
                const chunk = chunks[idx];
                const web = chunk.web as Record<string, unknown> | undefined;
                const maps = chunk.maps as Record<string, unknown> | undefined;
                const uri = (web?.uri as string | undefined) || (maps?.uri as string | undefined);
                if (uri && !seenCitations.has(uri)) {
                  seenCitations.add(uri);
                  const title = (web?.title as string | undefined) || (maps?.title as string | undefined) || '';
                  const snippet = (snippetByChunk.get(idx) ?? []).join(' ... ');
                  yield {
                    type: 'citation',
                    citation: {
                      url: uri,
                      title,
                      snippet,
                      source: uri,
                      fetchedAt: Date.now(),
                    },
                  };
                }
              }
            }
          }

          // URL Context metadata — surface retrieved pages as citations
          const urlContextMeta = candidate.urlContextMetadata as {
            urlMetadata?: Array<{ retrievedUrl?: string; urlRetrievalStatus?: string }>;
          } | undefined;
          if (Array.isArray(urlContextMeta?.urlMetadata)) {
            for (const entry of urlContextMeta.urlMetadata) {
              const url = entry.retrievedUrl;
              if (
                url &&
                (!entry.urlRetrievalStatus || entry.urlRetrievalStatus === 'URL_RETRIEVAL_STATUS_SUCCESS') &&
                !seenCitations.has(url)
              ) {
                seenCitations.add(url);
                yield {
                  type: 'citation',
                  citation: {
                    url,
                    title: url,
                    snippet: 'Retrieved via Gemini URL Context',
                    source: url,
                    fetchedAt: Date.now(),
                  },
                };
              }
            }
          }
        }

        // Usage metadata
        const usageMeta = parsed.usageMetadata as Record<string, number> | undefined;
        if (usageMeta) {
          totalInputTokens = usageMeta.promptTokenCount ?? totalInputTokens;
          totalOutputTokens = usageMeta.candidatesTokenCount ?? totalOutputTokens;
          totalThinkingTokens = usageMeta.thoughtsTokenCount ?? totalThinkingTokens;
          totalCachedTokens = usageMeta.cachedContentTokenCount ?? totalCachedTokens;
        }
      };

      const keepaliveGuard = new KeepaliveStallGuard();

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
              message: err instanceof Error ? err.message : 'Google Gemini stream timed out',
              retryable: true,
              providerId: 'google',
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
                  message: err instanceof Error ? err.message : 'Google Gemini stream stalled',
                  retryable: true,
                  providerId: 'google',
                },
              };
              return;
            }
            continue;
          }
          for (const ev of processLine(line)) {
            if (ev.type === 'delta_text' || ev.type === 'delta_thinking' || ev.type === 'tool_call') {
              emittedOutput = true;
              keepaliveGuard.touch();
            } else if (ev.type === 'usage') {
              keepaliveGuard.touch();
            }
            yield ev;
            if (ev.type === 'error') return;
          }
        }
      }

      // Flush remaining buffer after EOF
      if (buffer.trim()) {
        for (const ev of processLine(buffer.trim())) {
          if (ev.type === 'delta_text' || ev.type === 'delta_thinking' || ev.type === 'tool_call') {
            emittedOutput = true;
          }
          yield ev;
          if (ev.type === 'error') return;
        }
      }
    } finally {
      reader.releaseLock();
      cleanupFetch();
    }

    if (!emittedOutput) {
      const isContentBlock =
        Boolean(promptBlockReason) ||
        (rawFinishReason ? toFinishReason(rawFinishReason) === 'content_filter' : false);
      const detail = promptBlockReason
        ? `Gemini blocked the prompt (${promptBlockReason}).`
        : rawFinishReason
          ? `Gemini (${modelName}) finished with status ${rawFinishReason} without returning output.`
          : `Gemini (${modelName}) closed the stream without returning output.`;
      yield {
        type: 'error',
        error: {
          type: isContentBlock ? 'content_policy' : 'server',
          message: detail,
          retryable: !isContentBlock,
          providerId: 'google',
        },
      };
      return;
    }

    if (totalInputTokens > 0 || totalOutputTokens > 0) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          thinkingTokens: totalThinkingTokens,
          cachedTokens: totalCachedTokens,
          totalTokens: totalInputTokens + totalOutputTokens + totalThinkingTokens,
        },
      };
    }

    yield { type: 'message_end', finishReason };
  },

  async validateKey(apiKey: string): Promise<boolean> {
    if (!apiKey) {
      return true;
    }
    try {
      if (typeof window !== 'undefined') {
        const res = await fetch('/api/keys/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerId: 'google', apiKey }),
        });
        if (res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
          const data = await res.json();
          return Boolean(data.valid);
        }
      }
      const response = await fetch(
        `${PROVIDER_META.google.baseUrl}/v1beta/models?key=${encodeURIComponent(apiKey)}`,
        { headers: { 'x-goog-api-key': apiKey } }
      );
      return response.ok || response.status === 429;
    } catch {
      return false;
    }
  },
};
