/**
 * Adapter-backed recursive subcall.
 *
 * The RLM orchestrator never talks to a provider directly: it receives an
 * `RlmSubcallModel`. This is the implementation used by both the browser and
 * server runtimes, so recursion has one behaviour and one attribution path.
 *
 * The key resolver is injected because the surfaces own credentials
 * differently (encrypted vault in the browser, server credential store on the
 * server). Nothing here reads a key from the environment.
 */

import { getAdapter } from '../../adapters/registry';
import type { ProviderAdapter, StreamMessage } from '../../adapters/types';
import type { TokenUsage } from '../../types/adapters';
import type { InferenceParameters } from '../../types/parameters';
import type { ProviderId } from '../../types/models';
import type { RlmCompletionRequest, RlmSubcallModel } from './orchestrator';

export interface AdapterSubcallOptions {
  provider: ProviderId;
  model: string;
  parameters: InferenceParameters;
  resolveApiKey: () => Promise<string | null>;
  signal: AbortSignal;
  /** Test seam: script a provider without network access. */
  adapter?: ProviderAdapter;
}

const MAX_SUBCALL_OUTPUT_TOKENS = 1_200;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Normalize a provider usage event. `totalTokens` is always input + output;
 * thinking and cached tokens are reported separately because providers count
 * them inside those totals differently and adding them again would
 * double-count. If a provider reports only a total, it is charged
 * conservatively as input tokens rather than dropped.
 */
function normalizeReportedUsage(usage: Partial<TokenUsage>): TokenUsage {
  let inputTokens = count(usage.inputTokens);
  const outputTokens = count(usage.outputTokens);
  const thinkingTokens = count(usage.thinkingTokens);
  const cachedTokens = count(usage.cachedTokens);
  const reportedTotal = count(usage.totalTokens);
  if (inputTokens + outputTokens === 0 && reportedTotal > 0) inputTokens = reportedTotal;
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cachedTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

export function createAdapterSubcall(options: AdapterSubcallOptions): RlmSubcallModel {
  return {
    provider: options.provider,
    model: options.model,
    async complete(request: RlmCompletionRequest) {
      const key = await options.resolveApiKey();
      if (!key && options.provider !== 'ollama' && options.provider !== 'google') {
        throw new Error(`No API key available for ${options.provider}, so recursive analysis cannot run.`);
      }
      const adapter = options.adapter ?? getAdapter(options.provider);
      const parameters: InferenceParameters = {
        ...options.parameters,
        // A subcall is a bounded analysis, not a conversation: keep sampling
        // deterministic-ish and cap the output regardless of the parent's
        // max-output setting.
        temperature: options.parameters.temperature === null ? 0.1 : Math.min(0.3, options.parameters.temperature),
        maxOutputTokens: Math.min(
          MAX_SUBCALL_OUTPUT_TOKENS,
          request.maxOutputTokens ?? MAX_SUBCALL_OUTPUT_TOKENS,
          options.parameters.maxOutputTokens ?? MAX_SUBCALL_OUTPUT_TOKENS,
        ),
        streamEnabled: true,
      };

      let text = '';
      let usage: TokenUsage | null = null;
      const signal = request.signal ?? options.signal;
      const stream = adapter.stream(key ?? '', {
        model: options.model,
        messages: request.messages as StreamMessage[],
        parameters,
        signal,
      });
      for await (const event of stream) {
        if (signal.aborted) throw new Error('Recursive subcall aborted');
        if (event.type === 'delta_text' && event.content) text += event.content;
        else if (event.type === 'usage' && event.usage) {
          const reported = normalizeReportedUsage(event.usage);
          usage = usage
            ? {
              inputTokens: usage.inputTokens + reported.inputTokens,
              outputTokens: usage.outputTokens + reported.outputTokens,
              thinkingTokens: usage.thinkingTokens + reported.thinkingTokens,
              cachedTokens: usage.cachedTokens + reported.cachedTokens,
              totalTokens: usage.inputTokens + reported.inputTokens + usage.outputTokens + reported.outputTokens,
            }
            : reported;
        } else if (event.type === 'error' && event.error) {
          throw new Error(event.error.message || 'Recursive subcall failed');
        }
      }
      if (usage) {
        return { text, usage, usageProvenance: 'provider_reported' as const };
      }
      const inputTokens = estimateTokens(request.messages.map((message) => message.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join(' ')).join('\n'));
      const outputTokens = estimateTokens(text);
      return {
        text,
        usage: {
          inputTokens,
          outputTokens,
          thinkingTokens: 0,
          cachedTokens: 0,
          totalTokens: inputTokens + outputTokens,
        },
        // The provider did not report usage; these counts are local character
        // estimates and are labelled as such so they can never masquerade as
        // provider-reported measurements.
        usageProvenance: 'estimated' as const,
      };
    },
  };
}
