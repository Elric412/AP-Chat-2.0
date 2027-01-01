/**
 * Research model adapter.
 *
 * The research engine treats a model as an optional advisor: it may refine a
 * plan or phrase an executive summary, but it never schedules work, extracts
 * claims or owns state. This module adapts the app's existing provider stream
 * interface into the single non-streaming completion that advisor needs.
 */

import type { ProviderAdapter } from '../adapters/types';
import type { InferenceParameters } from '../types/parameters';
import { classifyProviderFault } from '../adapters/error-taxonomy';
import { credentialScope, governorFor } from '../engine/provider-governor';
import { applyReasoningToSystem, resolveReasoningConfiguration } from '../reasoning';
import { withPersonalization } from '../personalization/personalization';
import type { ResearchModel, ResearchModelRequest } from './types';
import { toMutableDto } from '../diagnostics/immutable';
import { beginModelRequestObservation, type RequestObservationContext } from '../agent/model-observation';

export interface ResearchModelConfig {
  adapter: ProviderAdapter;
  apiKey: string;
  modelId: string;
  parameters: InferenceParameters;
  signal?: AbortSignal;
  /**
   * The user's compiled personality and instructions. The advisor is the only
   * model Research talks to, so without this a pause setting would never reach
   * a research answer.
   */
  personalization?: string | null;
  /**
   * Canonical core prompt plus the Research overlay, rendered once per run.
   * It sits after the user's preferences and before the advisor's own task
   * contract, so the research contract keeps its specific output rules.
   */
  corePrompt?: string | null;
  /** Observation holder filled by the executor once the research context is compiled. */
  observation?: {
    current?: RequestObservationContext;
    turnIndex: number;
  };
}

export async function completeWithProvider(
  config: ResearchModelConfig,
  request: ResearchModelRequest,
): Promise<string> {
  const parameters: InferenceParameters = {
    ...config.parameters,
    streamEnabled: true,
    ...(request.maxTokens !== null && request.maxTokens !== undefined
      ? { maxOutputTokens: request.maxTokens }
      : {}),
  };

  // Research is an investigation, so an Extra High selection carries its
  // protocol into the advisor request too. Native effort is unchanged: the
  // adapter resolves it from `parameters` exactly as it does for chat.
  const reasoning = resolveReasoningConfiguration({
    providerId: config.adapter.providerId,
    modelId: config.modelId,
    mode: 'research',
    thinkingEnabled: parameters.thinkingEnabled,
    thinkingLevel: parameters.thinkingLevel,
    userText: request.prompt,
  });

  // The advisor spends the same credential the agent loop and swarm nodes use.
  // Sharing the per-credential governor keeps a research write from bypassing
  // the concurrency limit and turning one 429 into a cascade.
  const governor = governorFor(credentialScope(config.adapter.providerId, config.apiKey));
  const signal = request.signal ?? config.signal ?? new AbortController().signal;
  const turnIndex = config.observation?.turnIndex ?? 0;
  if (config.observation) config.observation.turnIndex = turnIndex + 1;
  const observation = beginModelRequestObservation(config.observation?.current, {
    providerId: config.adapter.providerId,
    modelId: config.modelId,
    turnIndex,
  });
  const release = await governor.acquire(signal);

  let text = '';
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheReadTokens: number | null = null;
  try {
    const requestDto = toMutableDto({
      messages: [
        {
          role: 'system' as const,
          content: [{
            type: 'text' as const,
            text: applyReasoningToSystem(
              withPersonalization(
                request.system,
                [config.personalization ?? '', config.corePrompt ?? ''].filter((part) => part.trim().length > 0).join('\n\n'),
              ),
              reasoning,
            ),
          }],
        },
        { role: 'user' as const, content: [{ type: 'text' as const, text: request.prompt }] },
      ],
      parameters,
    });
    observation?.dispatch({ messages: requestDto.messages, attempt: 0 });
    for await (const event of config.adapter.stream(config.apiKey, {
      model: config.modelId,
      messages: requestDto.messages,
      parameters: requestDto.parameters,
      signal,
    })) {
      if (event.type === 'delta_text' && event.content) {
        text += event.content;
      } else if (event.type === 'usage' && event.usage) {
        inputTokens = typeof event.usage.inputTokens === 'number' ? event.usage.inputTokens : inputTokens;
        outputTokens = typeof event.usage.outputTokens === 'number' ? event.usage.outputTokens : outputTokens;
        cacheReadTokens = typeof event.usage.cachedTokens === 'number' ? event.usage.cachedTokens : cacheReadTokens;
      } else if (event.type === 'error') {
        throw new Error(event.error?.message || 'The research model request failed.');
      }
    }
    observation?.respond({
      usage: inputTokens !== null || outputTokens !== null
        ? { inputTokens, outputTokens, cacheReadTokens, finishReason: null }
        : null,
    });
    governor.onSuccess();
    return text.trim();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const fault = classifyProviderFault({
      status: (failure as { status?: number }).status,
      message: failure.message,
    });
    if (fault.kind === 'rate_limited') governor.onRateLimited(fault.retryAfterMs);
    observation?.fail({
      phase: 'provider',
      kind: fault.kind === 'context_overflow' ? 'context_length'
        : fault.kind === 'rate_limited' ? 'rate_limit'
        : fault.kind === 'quota_exhausted' ? 'insufficient_credits'
        : fault.kind === 'auth' ? 'auth'
        : fault.kind === 'safety_block' ? 'safety'
        : fault.kind === 'overloaded' || fault.kind === 'timeout' || fault.kind === 'network' ? 'transient_server'
        : fault.kind,
      message: failure.message,
      uncertain: ['network', 'timeout', 'unknown', 'overloaded'].includes(fault.kind),
    });
    throw error;
  } finally {
    release();
  }
}

export function createResearchModel(config: ResearchModelConfig): ResearchModel {
  return {
    id: config.modelId,
    complete: (request) => completeWithProvider(config, request),
  };
}
