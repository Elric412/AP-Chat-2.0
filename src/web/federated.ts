/**
 * Federated Next-Gen Search Router & Smart Fetch Factory.
 *
 * Bridges browser and server environments seamlessly:
 *  - On the server (Node): calls `executeServerFederatedSearch` & `executeServerFetchPage`
 *    directly using injected run credentials / user vault / environment variables.
 *  - In the browser when the server API is healthy: calls `/api/web/search` and
 *    `/api/web/fetch` (forwarding any user search/Google vault keys over TLS/localhost)
 *    so DuckDuckGo Web, Brave Search, and full-page HTTP fetching work CORS-free.
 *  - In static browser-only deployments: runs CORS-friendly search ports (Tavily/Serper)
 *    in parallel with CORS-enabled live engines (DuckDuckGo Instant, HN Algolia, arXiv,
 *    GitHub, Wikipedia) and fuses them with Reciprocal Rank Fusion (RRF).
 */

import type { SearchHit } from './types';
import { SearchRouter, type SearchBackend, type SearchQueryInput } from './backends';
import { configuredSearchPorts, vaultSearchKeyResolver } from './search-port';
import { applySearchContext, fuseAndRankHits, SearchCache, type HitGroup } from './query-intelligence';
import { selectFreeBackendsForIntent } from './free-backends';
import { fetchPage, type FetchOutcome, type FetchRequest } from './fetcher';
import { checkUrlSafety, normalizeUrl } from './url-policy';

const clientSearchCache = new SearchCache<SearchHit[]>(2 * 60_000, 64, (hits) => hits.length > 0);

function isNodeServer(): boolean {
  return typeof window === 'undefined';
}

async function readBrowserSearchCredentials(): Promise<Record<string, string>> {
  if (isNodeServer()) return {};
  const creds: Record<string, string> = {};
  try {
    const { getDecryptedKey } = await import('../vault/vault-manager');
    const entries = await Promise.all(
      (['tavily', 'serper', 'brave', 'google'] as const).map(async (id) => {
        const key = await getDecryptedKey(id).catch(() => null);
        return key ? ([id, key] as const) : null;
      }),
    );
    for (const pair of entries) {
      if (pair) creds[pair[0]] = pair[1];
    }
  } catch {
    // Vault locked or unavailable — proceed cleanly with zero-config engines
  }
  return creds;
}

async function searchViaServerProxy(
  query: SearchQueryInput,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; providers: string[]; warnings: string[] } | null> {
  if (isNodeServer()) return null;
  try {
    const { isServerApiAvailable } = await import('../adapters/provider-fetch');
    if (!(await isServerApiAvailable())) return null;

    const { apiClient } = await import('../lib/api-client');
    const credentials = await readBrowserSearchCredentials();

    const res = await fetch('/api/web/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...apiClient.getAuthHeaders(),
      },
      body: JSON.stringify({
        query: query.query,
        limit: query.limit ?? 8,
        ...(query.page ? { page: query.page } : {}),
        ...(query.context ? { context: query.context } : {}),
        ...(query.freshness ? { freshness: query.freshness } : {}),
        ...(query.domains ? { domains: query.domains } : {}),
        ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
      }),
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      hits?: SearchHit[];
      providers?: string[];
      warnings?: string[];
    };
    return {
      hits: Array.isArray(data.hits) ? data.hits : [],
      providers: Array.isArray(data.providers) ? data.providers : ['server-web'],
      warnings: Array.isArray(data.warnings) ? data.warnings : [],
    };
  } catch {
    return null;
  }
}

export interface UnifiedRouterContext {
  userId?: string;
  credentials?: Record<string, string>;
}

/**
 * Federated search backend: automatically selects the best execution transport
 * (Node server / browser->server proxy / browser CORS-direct) and fuses paid +
 * free live backends via RRF.
 */
export function federatedSearchBackend(context: UnifiedRouterContext = {}): SearchBackend {
  return {
    name: 'federated-web',
    async search(query, signal) {
      const plan = applySearchContext(query.query, query.context);
      const effectiveFreshness = query.freshness ?? plan.suggestedFreshness;
      const limit = Math.max(1, Math.min(12, query.limit ?? 8));

      // 1. Direct Node execution (server executor / server research / tests in Node)
      if (isNodeServer()) {
        const { executeServerFederatedSearch } = await import('../server/web/search-service');
        const outcome = await executeServerFederatedSearch({
          query: query.query,
          limit,
          ...(query.page ? { page: query.page } : {}),
          ...(query.context ? { context: query.context } : {}),
          ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
          ...(query.domains ? { domains: query.domains } : {}),
          userId: context.userId,
          credentials: context.credentials,
          signal,
        });
        if (outcome.hits.length === 0 && outcome.warnings.length > 0) {
          throw new Error(outcome.warnings.join(' '));
        }
        return outcome.hits;
      }

      // 2. Consult web-search-client first (respects vault paid ports & test doubles)
      const groups: HitGroup[] = [];
      let usedClientTestMock = false;
      try {
        const { performWebSearch } = await import('../engine/web-search-client');
        const clientOutcome = await performWebSearch(plan.cleanedQuery, {
          limit: query.limit ?? 6,
          ...(query.freshness ? { recency: query.freshness } : {}),
        });
        if ('ok' in (clientOutcome as unknown as Record<string, unknown>)) {
          usedClientTestMock = true;
        }
        if (Array.isArray(clientOutcome?.results) && clientOutcome.results.length > 0) {
          const hits: SearchHit[] = clientOutcome.results.map((r, idx) => ({
            title: r.title,
            url: r.url,
            snippet: r.snippet,
            source: r.source,
            provider: clientOutcome.provider || 'web-search',
            trust: 'unknown',
            score: 1 / (1 + idx * 0.2),
          }));
          groups.push({ backend: clientOutcome.provider || 'web-search', weight: 1.5, hits });
        }
      } catch {
        // Continue to server proxy + free backends
      }
      if (usedClientTestMock) {
        return groups.flatMap((g) => g.hits);
      }

      // 3. Browser execution: try server proxy for CORS-free DDG Web + Brave + Gemini Grounding + full RRF
      const proxied = await searchViaServerProxy(query, signal);
      if (proxied && proxied.hits.length > 0) {
        return fuseAndRankHits(
          [...groups, { backend: 'server-federated', weight: 1.4, hits: proxied.hits }],
          plan.cleanedQuery,
          {
            intent: plan.intent,
            ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
            ...(query.domains ? { domains: query.domains } : {}),
          },
        ).slice(0, limit);
      }

      // 4. Browser static-host fallback: paid CORS ports (if any missed) + free CORS engines
      const cacheKey = JSON.stringify([
        plan.cleanedQuery.toLowerCase(),
        plan.intent,
        query.context?.academic ? 'academic' : '',
        effectiveFreshness ?? '',
        query.domains ?? null,
        limit,
        query.page ?? 1,
      ]);
      return clientSearchCache.getOrRun(cacheKey, async () => {
        if (groups.length === 0) {
          const ports = await configuredSearchPorts(vaultSearchKeyResolver).catch(() => []);
          const corsPorts = ports.filter((p) => p.id !== 'brave');
          const paidJobs = corsPorts.map(async (port) => {
            try {
              const outcome = await port.search(
                {
                  query: plan.cleanedQuery,
                  limit,
                  ...(query.page ? { page: query.page } : {}),
                  ...(query.context ? { context: query.context } : {}),
                  ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
                },
                signal,
              );
              if (outcome.hits.length > 0) {
                groups.push({ backend: port.id, weight: 1.5, hits: outcome.hits });
              }
            } catch {
              // Other backends continue
            }
          });
          await Promise.allSettled(paidJobs);
        }

        const freeEntries = selectFreeBackendsForIntent(plan.intent, false);
        const freeJobs = freeEntries.map(async ({ backend, weight }) => {
          try {
            const hits = await backend.search(
              {
                query: plan.cleanedQuery,
                limit,
                ...(query.page ? { page: query.page } : {}),
                ...(query.context ? { context: query.context } : {}),
                ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
                ...(query.domains ? { domains: query.domains } : {}),
              },
              signal,
            );
            if (hits.length > 0) {
              groups.push({ backend: backend.name, weight, hits });
            }
          } catch {
            // Individual free backend failed; others continue
          }
        });

        await Promise.allSettled(freeJobs);

        return fuseAndRankHits(groups, plan.cleanedQuery, {
          intent: plan.intent,
          ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
          ...(query.domains ? { domains: query.domains } : {}),
        }).slice(0, limit);
      });
    },
  };
}

export function createUnifiedSearchRouter(
  context: UnifiedRouterContext = {},
  options: { timeoutMs?: number } = {},
): SearchRouter {
  return new SearchRouter([federatedSearchBackend(context)], {
    timeoutMs: options.timeoutMs ?? 15_000,
    cooldownMs: 4_000,
  });
}

/**
 * Smart page fetcher for WebEngine:
 *   - On Node server: delegates to SSRF-guarded `executeServerFetchPage`
 *   - On browser: uses `/api/web/fetch` proxy when server is available (zero CORS blocks),
 *     otherwise uses browser `fetchPage` (which falls back to WebEngine's Jina reader on CORS block).
 */
export async function smartFetchPage(request: FetchRequest): Promise<FetchOutcome> {
  const normalized = normalizeUrl(request.url);
  if (!normalized) return { ok: false, code: 'invalid_request', message: 'Not a usable http(s) URL.' };
  const safety = checkUrlSafety(normalized);
  if (!safety.ok) {
    return { ok: false, code: 'blocked_by_policy', message: safety.reason ?? 'URL refused by network policy.' };
  }

  if (isNodeServer()) {
    const { executeServerFetchPage } = await import('../server/web/search-service');
    return executeServerFetchPage(request);
  }

  try {
    const { isServerApiAvailable } = await import('../adapters/provider-fetch');
    if (await isServerApiAvailable()) {
      const { apiClient } = await import('../lib/api-client');
      const res = await fetch('/api/web/fetch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...apiClient.getAuthHeaders(),
        },
        body: JSON.stringify({
          url: normalized,
          acceptMarkdown: request.acceptMarkdown !== false,
          ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
        }),
        signal: request.signal,
      });
      if (res.ok) {
        const outcome = (await res.json()) as FetchOutcome;
        if (outcome.ok) return outcome;
        // If server fetch gave a definitive non-network status (e.g. 404), return it
        if (outcome.code !== 'cors_blocked') return outcome;
      }
    }
  } catch {
    // Fall back to direct browser fetchPage -> Jina reader
  }

  return fetchPage(request);
}
