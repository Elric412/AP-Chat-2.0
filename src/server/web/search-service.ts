/**
 * Server-side Next-Gen Federated Web Search & Safe Fetch Service.
 *
 * Combines:
 *  - Paid search ports (Tavily, Serper, Brave) using user/request/env keys
 *  - Optional Gemini Google Search Grounding chunk extraction
 *  - Zero-config live web engines (DuckDuckGo Web SERP, HN Algolia, arXiv, GitHub, Wikipedia)
 *  - Intent classification, RRF multi-engine fusion, near-duplicate collapse & caching
 *  - CORS-free, SSRF-guarded server page fetching
 */

import { GoogleGenAI } from '@google/genai';
import type { SearchContext, SearchHit } from '../../web/types';
import type { Freshness, SearchBackend } from '../../web/backends';
import { configuredSearchPorts, type SearchKeyResolver } from '../../web/search-port';
import {
  applySearchContext,
  fuseAndRankHits,
  SearchCache,
  type HitGroup,
  type QueryPlan,
} from '../../web/query-intelligence';
import { searxngBackend, selectFreeBackendsForIntent } from '../../web/free-backends';
import type { FetchOutcome, FetchRequest } from '../../web/fetcher';
import { safeFetchOutcome } from './safe-fetch';
import { checkUrlSafety, domainOf, normalizeUrl, trustTierFor } from '../../web/url-policy';
import { serverCredentials } from '../security/credentials';
import type { SearchProviderId } from '../../types/credentials';

const SEARCH_ENV_VARS: Record<SearchProviderId, string> = {
  tavily: 'TAVILY_API_KEY',
  serper: 'SERPER_API_KEY',
  brave: 'BRAVE_API_KEY',
};

const serverSearchCache = new SearchCache<ServerSearchResponse>(3 * 60_000, 150, (res) => res.hits.length > 0);

export interface ServerSearchRequest {
  query: string;
  limit?: number;
  maxResults?: number;
  page?: number;
  freshness?: Freshness;
  domains?: { allow?: string[]; deny?: string[] };
  /** Parent research context; keeps academic/source intent through subqueries. */
  context?: SearchContext;
  userId?: string;
  credentials?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ServerSearchResponse {
  hits: SearchHit[];
  providers: string[];
  warnings: string[];
  plan: QueryPlan;
}

/**
 * Build a server-side search key resolver that checks:
 *   1. Request-supplied credentials (from browser vault / run config)
 *   2. Durable user credentials saved on the server
 *   3. Server environment variables (TAVILY_API_KEY, SERPER_API_KEY, BRAVE_API_KEY)
 */
export function createServerSearchKeyResolver(
  userId?: string,
  credentials?: Record<string, string>,
): SearchKeyResolver {
  return async (id: SearchProviderId): Promise<string | null> => {
    const direct = credentials?.[id] ?? credentials?.[id.toLowerCase()];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();

    const stored = serverCredentials.resolveApiKey(id as never, userId, credentials);
    if (stored && stored.trim()) return stored.trim();

    const envKey = process.env[SEARCH_ENV_VARS[id]];
    if (typeof envKey === 'string' && envKey.trim()) return envKey.trim();

    return null;
  };
}

function resolveGoogleKeyForSearch(userId?: string, credentials?: Record<string, string>): string | null {
  const direct = credentials?.google ?? credentials?.Google;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();

  const stored = serverCredentials.resolveApiKey('google', userId, credentials);
  if (stored && stored.trim()) return stored.trim();

  if (process.env.ALLOW_SHARED_GEMINI_KEY !== 'false') {
    const shared = process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim();
    if (shared) return shared;
  }
  return null;
}

async function searchWithGeminiGrounding(
  query: string,
  apiKey: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; warning?: string }> {
  if (signal?.aborted) return { hits: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_500);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    });
    const response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: `Find authoritative live web sources for: ${query}. Return a brief factual summary with citations.`,
      config: {
        tools: [{ googleSearch: {} }],
      },
    });

    const candidate = response.candidates?.[0];
    const grounding = (candidate as {
      groundingMetadata?: {
        groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
        groundingSupports?: Array<{
          segment?: { text?: string };
          groundingChunkIndices?: number[];
        }>;
      };
    })?.groundingMetadata;

    const chunks = grounding?.groundingChunks ?? [];
    const supports = grounding?.groundingSupports ?? [];
    const snippetsByIndex = new Map<number, string[]>();

    for (const support of supports) {
      const segText = support.segment?.text?.trim();
      if (!segText) continue;
      for (const idx of support.groundingChunkIndices ?? []) {
        const list = snippetsByIndex.get(idx) ?? [];
        if (list.length < 2) {
          list.push(segText);
          snippetsByIndex.set(idx, list);
        }
      }
    }

    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    chunks.forEach((chunk, idx) => {
      if (hits.length >= limit) return;
      const rawUri = chunk.web?.uri;
      if (!rawUri) return;
      const url = normalizeUrl(rawUri);
      if (!url || seen.has(url) || !checkUrlSafety(url).ok) return;
      seen.add(url);
      const snippet = (snippetsByIndex.get(idx) ?? []).join(' ').trim() ||
        chunk.web?.title ||
        'Grounded web source';
      hits.push({
        url,
        title: chunk.web?.title?.trim() || domainOf(url),
        snippet: snippet.slice(0, 500),
        source: domainOf(url),
        provider: 'google-grounding',
        trust: trustTierFor(url),
        score: 1 / (1 + hits.length * 0.16),
      });
    });
    return { hits };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { hits: [], warning: `google-grounding unavailable: ${detail.slice(0, 140)}` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function runWithTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const onAbort = () => controller.abort();
  if (outer?.aborted) controller.abort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

function backendTimeoutWrapper(backend: SearchBackend, ms = 7_500): SearchBackend {
  return {
    name: backend.name,
    search: (q, signal) => runWithTimeout((inner) => backend.search(q, inner), ms, signal),
  };
}

/**
 * How many engines a sparse-result retry may ask.
 *
 * The retry used to ask only the first selected free engine, which is always
 * the DuckDuckGo Instant Answer endpoint: an entity/abstract lookup that
 * answers almost no query. Recovery therefore almost never recovered. The
 * three highest-weighted engines for the detected intent are asked in
 * parallel instead.
 */
const RECOVERY_BACKEND_COUNT = 3;

/** An expansion retry is a weaker signal than the primary pass. */
const RECOVERY_WEIGHT_FACTOR = 0.8;

/**
 * Execute federated multi-backend search on the server, fusing all hits with RRF.
 */
export async function executeServerFederatedSearch(
  req: ServerSearchRequest,
): Promise<ServerSearchResponse> {
  const plan = applySearchContext(req.query, req.context);
  const effectiveFreshness = req.freshness ?? plan.suggestedFreshness;
  const limit = Math.max(1, Math.min(12, req.limit ?? req.maxResults ?? 8));
  const page = Math.max(1, Math.floor(req.page ?? 1));

  const keyResolver = createServerSearchKeyResolver(req.userId, req.credentials);
  const paidPorts = await configuredSearchPorts(keyResolver);
  const googleKey = paidPorts.length === 0 ? resolveGoogleKeyForSearch(req.userId, req.credentials) : null;

  const cacheKey = JSON.stringify({
    q: plan.cleanedQuery.toLowerCase(),
    intent: plan.intent,
    academic: Boolean(req.context?.academic),
    p: page,
    l: limit,
    f: effectiveFreshness ?? '',
    d: req.domains ?? null,
    paid: paidPorts.map((p) => p.id),
    hasGoogle: Boolean(googleKey),
  });

  return serverSearchCache.getOrRun(cacheKey, async () => {
    const warnings: string[] = [];
    const providers: string[] = [];
    const groups: HitGroup[] = [];

    // 1. Run configured paid ports (Tavily / Serper / Brave) in parallel
    const paidJobs = paidPorts.map(async (port) => {
      try {
        const outcome = await runWithTimeout(
          (inner) =>
            port.search(
              {
                query: plan.cleanedQuery,
                limit,
                ...(page > 1 ? { page } : {}),
                ...(req.context ? { context: req.context } : {}),
                ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
              },
              inner,
            ),
          8_000,
          req.signal,
        );
        warnings.push(...outcome.warnings);
        if (outcome.hits.length > 0) {
          providers.push(port.id);
          groups.push({ backend: port.id, weight: 1.5, hits: outcome.hits });
        }
      } catch (err) {
        warnings.push(`${port.label} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // 2. Always include high-signal live free engines (DuckDuckGo Web SERP + intent-matched APIs)
    //    When paid ports exist, we still query DDG Web + specialized engines at balanced weight
    //    so multi-engine RRF discovers primary docs/arXiv/GitHub/HN sources too.
    const freeEntries = selectFreeBackendsForIntent(plan.intent, true);
    const configuredSearx = process.env.SEARXNG_URL ? searxngBackend(process.env.SEARXNG_URL) : null;
    if (configuredSearx) {
      freeEntries.unshift({ backend: configuredSearx, weight: 1.55 });
    }
    const freeJobs = freeEntries.map(async ({ backend, weight }) => {
      const wrapped = backendTimeoutWrapper(backend, 7_000);
      try {
        const hits = await wrapped.search(
          {
            query: plan.cleanedQuery,
            limit,
            ...(page > 1 ? { page } : {}),
            ...(req.context ? { context: req.context } : {}),
            ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
            ...(req.domains ? { domains: req.domains } : {}),
          },
          req.signal,
        );
        if (hits.length > 0) {
          providers.push(backend.name);
          groups.push({ backend: backend.name, weight, hits });
        }
      } catch (err) {
        warnings.push(`${backend.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // 3. If user has no dedicated search API key but has a Google key, include Gemini Search Grounding
    const groundingJob = googleKey
      ? searchWithGeminiGrounding(plan.cleanedQuery, googleKey, limit, req.signal).then((outcome) => {
          if (outcome.warning) warnings.push(outcome.warning);
          if (outcome.hits.length > 0) {
            providers.push('google-grounding');
            groups.push({ backend: 'google-grounding', weight: 1.45, hits: outcome.hits });
          }
        })
      : Promise.resolve();

    await Promise.allSettled([...paidJobs, ...freeJobs, groundingJob]);

    let fused = fuseAndRankHits(
      groups,
      plan.cleanedQuery,
      {
        intent: plan.intent,
        ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
        ...(req.domains ? { domains: req.domains } : {}),
      },
    );

    // 4. Sparse primary pass (< 3 hits): re-ask the intent's strongest engines
    //    with the compacted expansion query. Ask them in parallel and fuse with
    //    the same freshness/domain rules as the primary pass, so a reworded
    //    query cannot smuggle back a result the caller filtered out.
    if (fused.length < 3 && plan.expansions.length > 0 && !req.signal?.aborted) {
      const altQuery = plan.expansions[0];
      const recoveryEntries = [...freeEntries]
        .sort((a, b) => b.weight - a.weight)
        .slice(0, RECOVERY_BACKEND_COUNT);
      const recovered = await Promise.allSettled(
        recoveryEntries.map(async ({ backend, weight }) => {
          const hits = await backendTimeoutWrapper(backend, 6_000).search(
            {
              query: altQuery,
              limit,
              ...(req.context ? { context: req.context } : {}),
              ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
              ...(req.domains ? { domains: req.domains } : {}),
            },
            req.signal,
          );
          return { backend, weight, hits };
        }),
      );

      let recoveredAny = false;
      for (const result of recovered) {
        if (result.status !== 'fulfilled' || result.value.hits.length === 0) continue;
        providers.push(result.value.backend.name);
        groups.push({
          backend: `${result.value.backend.name}:exp`,
          weight: result.value.weight * RECOVERY_WEIGHT_FACTOR,
          hits: result.value.hits,
        });
        recoveredAny = true;
      }

      if (recoveredAny) {
        fused = fuseAndRankHits(groups, plan.cleanedQuery, {
          intent: plan.intent,
          ...(effectiveFreshness ? { freshness: effectiveFreshness } : {}),
          ...(req.domains ? { domains: req.domains } : {}),
        });
      }
    }

    // Relax strict freshness filter if nothing survived cutoff
    if (fused.length === 0 && groups.some((g) => g.hits.length > 0) && effectiveFreshness) {
      fused = fuseAndRankHits(groups, plan.cleanedQuery, {
        intent: plan.intent,
        ...(req.domains ? { domains: req.domains } : {}),
      });
    }

    return {
      hits: fused.slice(0, limit),
      providers: [...new Set(providers)],
      warnings: fused.length > 0 ? [] : [...new Set(warnings)],
      plan,
    };
  });
}

/**
 * Server-side page fetch for the `/api/web/fetch` proxy.
 *
 * It no longer reaches for a third-party reader on its own: sending the URL to
 * another company is a decision the caller makes, not a silent fallback inside
 * a security boundary. Everything else (SSRF policy, redirects, caps, robots)
 * lives in `safe-fetch.ts`.
 */
export async function executeServerFetchPage(request: FetchRequest): Promise<FetchOutcome> {
  return safeFetchOutcome(request);
}
