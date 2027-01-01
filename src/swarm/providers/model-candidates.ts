/**
 * Eligible fallback model selection for swarm stages.
 *
 * Selection only considers providers the user has credentials for and models
 * that can do the operation. It never hardcodes a paid model or invents a
 * provider. When no compatible candidate exists, the caller keeps the original
 * model and reports the failure honestly.
 */
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import type { ModelEntry, ProviderId } from '../../types/models';
import type { RequestPriority } from '../../types/swarm/reliability';

export type ModelStage = 'planning' | 'worker' | 'verification' | 'finalization';

export interface ModelTarget {
  provider: ProviderId;
  model: string;
  apiKey?: string;
}

export interface CandidateContext {
  stage: ModelStage;
  primary: { provider: ProviderId; model: string };
  /** Providers that have a user-configured credential in this run. */
  availableKeys: Partial<Record<ProviderId, string>>;
  /** Explicit user/configured fallback list, tried before registry discovery. */
  explicitFallbacks?: Array<{ provider: ProviderId; model: string }>;
  /** Models known to be blocked/unhealthy right now. */
  isBlocked?: (provider: ProviderId, model: string) => boolean;
  capabilities?: string[];
  exclude?: string[];
}

function outputIsText(entry: ModelEntry): boolean {
  return entry.modalities.output.includes('text');
}

function stageSuitability(entry: ModelEntry, stage: ModelStage, capabilities: string[]): number {
  if (!outputIsText(entry) || entry.deprecated) return -1;
  let score = 0;
  const caps = entry.capabilities;
  if (stage === 'verification') {
    if (!caps.supportsVerifier) return -1;
    if (caps.supportsStructuredOutput) score += 3;
    if (caps.supportsJsonMode) score += 2;
    if (entry.contextWindow >= 32_000) score += 2;
    if (caps.supportsLogprobs) score += 1;
  } else if (stage === 'planning') {
    if (!caps.supportsSystemPrompt) return -1;
    if (caps.supportsJsonMode || caps.supportsStructuredOutput) score += 4;
    if (entry.contextWindow >= 32_000) score += 2;
    if (caps.supportsThinking) score += 1;
  } else if (stage === 'finalization') {
    if (!caps.supportsSystemPrompt) return -1;
    if (entry.contextWindow >= 64_000) score += 3;
    if (caps.supportsStructuredOutput) score += 1;
  } else {
    if (!caps.supportsSystemPrompt) return -1;
    if (capabilities.includes('web_search') && caps.supportsWebSearch) score += 1;
    if ((capabilities.includes('code') || capabilities.includes('files')) && (caps.supportsToolUse || caps.supportsFunctionCalling)) score += 2;
    if (entry.contextWindow >= 32_000) score += 1;
  }
  if (entry.isLegacy) score -= 2;
  // A free model is acceptable but less reliable for critical stages; prefer
  // a configured non-free model first, without ever hardcoding one.
  if (entry.isFreeTier) score -= stage === 'worker' ? 0.5 : 2;
  return score;
}

export function selectFallbackModels(ctx: CandidateContext): ModelTarget[] {
  const available = new Set<ProviderId>();
  for (const [provider, key] of Object.entries(ctx.availableKeys)) {
    if (typeof key === 'string' && key.trim().length > 0) available.add(provider as ProviderId);
  }
  // The primary provider is always considered configured: it was selected by
  // the caller, possibly with a browser vault key that is not in providerKeys.
  available.add(ctx.primary.provider);
  const exclude = new Set(ctx.exclude ?? []);
  exclude.add(`${ctx.primary.provider}:${ctx.primary.model}`);

  const out: ModelTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (provider: ProviderId, model: string) => {
    const key = `${provider}:${model}`;
    if (seen.has(key) || exclude.has(key) || !available.has(provider)) return;
    if (ctx.isBlocked?.(provider, model)) return;
    const entry = findModel(model);
    if (!entry) return;
    const score = stageSuitability(entry, ctx.stage, ctx.capabilities ?? []);
    if (score < 0) return;
    seen.add(key);
    out.push({
      provider,
      model,
      apiKey: ctx.availableKeys[provider],
    });
  };

  for (const explicit of ctx.explicitFallbacks ?? []) {
    pushTarget(explicit.provider, explicit.model);
  }

  const configuredProviders = ctx.explicitFallbacks && ctx.explicitFallbacks.length > 0
    ? [...new Set(ctx.explicitFallbacks.map((f) => f.provider))]
    : [...available];
  const candidates: Array<{ provider: ProviderId; entry: ModelEntry; score: number }> = [];
  for (const provider of configuredProviders) {
    if (!available.has(provider)) continue;
    for (const entry of MODEL_REGISTRY) {
      if (entry.providerId !== provider) continue;
      const key = `${provider}:${entry.id}`;
      if (seen.has(key) || exclude.has(key)) continue;
      if (ctx.isBlocked?.(provider, entry.id)) continue;
      const score = stageSuitability(entry, ctx.stage, ctx.capabilities ?? []);
      if (score < 0) continue;
      candidates.push({ provider, entry, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  for (const candidate of candidates.slice(0, 4)) {
    out.push({
      provider: candidate.provider,
      model: candidate.entry.id,
      apiKey: ctx.availableKeys[candidate.provider],
    });
  }
  return out;
}

export function stagePriority(stage: ModelStage | 'recovery'): RequestPriority {
  if (stage === 'verification') return 'verification';
  if (stage === 'planning') return 'planning';
  if (stage === 'finalization') return 'finalization';
  if (stage === 'recovery') return 'recovery';
  return 'worker';
}
