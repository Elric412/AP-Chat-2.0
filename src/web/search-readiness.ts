/**
 * Search readiness check.
 *
 * A valid LLM key does not mean web search is configured. Before an expensive
 * investigation starts, determine which search providers can actually run:
 *  - paid providers need their own key (Tavily, Serper or Brave),
 *  - zero-key free backends are always available on the server and browser
 *    transports, so missing paid keys are a degraded state, not a hard failure.
 *
 * The check reports what was found and never performs a network request, so it
 * is safe to call before any budget is spent.
 */
import type { SearchProviderId } from '../types/credentials';
import type { SearchIntent } from './query-intelligence';
import { configuredSearchPorts, type SearchKeyResolver } from './search-port';
import { selectFreeBackendsForIntent } from './free-backends';

const PAID_PROVIDERS: readonly SearchProviderId[] = ['tavily', 'serper', 'brave'];
const INTENTS: readonly SearchIntent[] = ['general', 'academic', 'news', 'reference', 'code', 'package', 'comparison'];

export interface SearchReadiness {
  /** True when at least one search path (paid or free fallback) can run. */
  ready: boolean;
  paidProviders: string[];
  missingCredentials: SearchProviderId[];
  freeFallbacks: string[];
  missingCapabilities: string[];
  pageOpenAvailable: boolean;
  extractionAvailable: boolean;
  checkedAt: number;
}

export interface SearchReadinessOptions {
  keyResolver?: SearchKeyResolver;
  now?: () => number;
}

export async function assessSearchReadiness(
  options: SearchReadinessOptions = {},
): Promise<SearchReadiness> {
  const now = options.now ?? Date.now;
  const paidProviders: string[] = [];
  const missingCredentials: SearchProviderId[] = [];

  let configuredIds = new Set<string>();
  if (options.keyResolver) {
    try {
      const ports = await configuredSearchPorts(options.keyResolver);
      configuredIds = new Set(ports.map((port) => port.id));
    } catch {
      configuredIds = new Set();
    }
  }
  for (const id of PAID_PROVIDERS) {
    if (configuredIds.has(id)) paidProviders.push(id);
    else missingCredentials.push(id);
  }

  const freeFallbacks = new Set<string>();
  try {
    for (const intent of INTENTS) {
      for (const entry of selectFreeBackendsForIntent(intent, typeof window === 'undefined')) {
        freeFallbacks.add(entry.backend.name);
      }
    }
  } catch {
    // A failed enumeration means no free fallback was confirmed.
  }

  const missingCapabilities: string[] = [];
  if (paidProviders.length === 0) missingCapabilities.push('paid_search_credentials');
  if (freeFallbacks.size === 0) missingCapabilities.push('free_search_backends');

  return {
    ready: paidProviders.length > 0 || freeFallbacks.size > 0,
    paidProviders,
    missingCredentials,
    freeFallbacks: [...freeFallbacks],
    missingCapabilities,
    // Page opening and document extraction are local WebEngine capabilities.
    pageOpenAvailable: true,
    extractionAvailable: true,
    checkedAt: now(),
  };
}
