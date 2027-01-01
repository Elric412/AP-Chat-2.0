/**
 * Web search client — a thin façade over the configured search ports.
 *
 * This used to carry its own provider chain (DuckDuckGo Instant Answer plus
 * Wikipedia) with a Supabase function in front. That made a failed search look
 * like a successful one: a question about a current release returned
 * encyclopedia pages. The providers now live behind `SearchPort`, so there is
 * one implementation and one place to add a backend.
 *
 * A caller that gets zero results also gets the reason, so a missing key is
 * reported as configuration rather than as "the web has nothing".
 */

import type { WebSearchResult } from '../types/messages';
import {
  configuredSearchPorts,
  searchWithPorts,
  type SearchKeyResolver,
} from '../web/search-port';

export interface WebSearchResponse {
  query: string;
  provider: string;
  results: WebSearchResult[];
  warnings: string[];
}

export interface WebSearchOptions {
  limit?: number;
  recency?: 'day' | 'week' | 'month' | 'year';
  /** Parent research context forwarded to federated intent selection. */
  context?: import('../web/types').SearchContext;
  /** Injected in tests and on the run server; the browser uses the vault. */
  resolveKey?: SearchKeyResolver;
  /** Opt in to federated zero-config + paid multi-engine RRF search. */
  federated?: boolean;
  userId?: string;
  credentials?: Record<string, string>;
}

export const NO_PROVIDER_MESSAGE =
  'No web-search provider is configured. Add a Tavily, Brave or Serper API key in Settings → API Keys.';

export async function performWebSearch(
  query: string,
  opts: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  if (opts.federated) {
    return performFederatedWebSearch(query, opts);
  }

  const ports = await configuredSearchPorts(opts.resolveKey);
  if (ports.length === 0) {
    return { query, provider: 'none', results: [], warnings: [NO_PROVIDER_MESSAGE] };
  }

  const outcome = await searchWithPorts(ports, {
    query,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.recency ? { freshness: opts.recency } : {}),
  });

  const fetchedAt = Date.now();
  return {
    query,
    provider: outcome.providers.join(', ') || 'none',
    results: outcome.hits.map((hit) => ({
      title: hit.title,
      url: hit.url,
      snippet: hit.snippet,
      source: hit.source,
      fetchedAt,
    })),
    warnings: outcome.warnings,
  };
}

/** Next-gen federated search (paid ports + Gemini grounding + DuckDuckGo Web + HN/arXiv/GitHub/Wikipedia). */
export async function performFederatedWebSearch(
  query: string,
  opts: WebSearchOptions = {},
): Promise<WebSearchResponse> {
  const { createUnifiedSearchRouter } = await import('../web/federated');
  const router = createUnifiedSearchRouter({
    userId: opts.userId,
    credentials: opts.credentials,
  });
  const outcome = await router.search({
    query,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.context ? { context: opts.context } : {}),
    ...(opts.recency ? { freshness: opts.recency } : {}),
  });
  const fetchedAt = Date.now();
  return {
    query,
    provider: outcome.providers.join(', ') || 'federated-web',
    results: outcome.hits.map((hit) => ({
      title: hit.title,
      url: hit.url,
      snippet: hit.snippet,
      source: hit.source,
      fetchedAt,
    })),
    warnings: outcome.warnings,
  };
}

/** Compact, citation-friendly text the model reads as the tool observation. */
export function formatSearchObservation(res: WebSearchResponse): string {
  if (res.results.length === 0) {
    const reason = res.warnings.length > 0 ? `\n\n${res.warnings.join('\n')}` : '';
    return `No web results found for "${res.query}". Try a different or broader query, or answer from your own knowledge and say so.${reason}`;
  }
  const lines = res.results.map(
    (r, i) => `[${i + 1}] ${r.title}\n    ${r.url}\n    ${r.snippet}`,
  );
  return [
    `Web results for "${res.query}" (via ${res.provider}):`,
    ...lines,
    '',
    'Cite sources inline as markdown links, e.g. [1](url). Only state facts supported by these results.',
  ].join('\n');
}
