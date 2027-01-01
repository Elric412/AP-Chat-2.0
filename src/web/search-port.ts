/**
 * Web-search ports.
 *
 * One interface per provider, normalized into the evidence shape the web
 * engine already speaks (`SearchHit`). The port owns its endpoint, headers and
 * response mapping; nothing above it knows which provider answered except the
 * provider's own label.
 *
 * Keys are resolved through an injected resolver so the same port works in the
 * browser (vault), on the run server (run credential) and in tests (a fake).
 * No port reads `process.env`: a user-initiated query must never spend an
 * operator's key.
 */

import type { SearchHit } from './types';
import type { SearchProviderId } from '../types/credentials';
import { SEARCH_PROVIDER_META } from '../constants/search-providers';
import { checkUrlSafety, domainOf, normalizeUrl, trustTierFor } from './url-policy';
import { getDecryptedKey } from '../vault/vault-manager';

export type SearchFreshness = 'day' | 'week' | 'month' | 'year';

export interface SearchProviderQuery {
  query: string;
  limit?: number;
  freshness?: SearchFreshness;
}

export interface SearchProviderOutcome {
  hits: SearchHit[];
  provider: string;
  warnings: string[];
}

export interface SearchPort {
  readonly id: SearchProviderId;
  readonly label: string;
  readonly requiresKey: true;
  search(query: SearchProviderQuery, signal?: AbortSignal): Promise<SearchProviderOutcome>;
}

export type SearchKeyResolver = (id: SearchProviderId) => Promise<string | null>;

/** The browser default: the same encrypted vault that holds model keys. */
export const vaultSearchKeyResolver: SearchKeyResolver = (id) => getDecryptedKey(id);

export class SearchNotConfiguredError extends Error {
  constructor() {
    super('No web-search provider is configured. Add a Tavily, Brave or Serper API key in Settings → API Keys.');
    this.name = 'SearchNotConfiguredError';
  }
}

function toHit(
  rawUrl: string,
  title: string,
  snippet: string,
  provider: SearchProviderId,
  published?: string,
  score = 0,
): SearchHit | null {
  const url = normalizeUrl(rawUrl);
  if (!url || !checkUrlSafety(url).ok) return null;
  return {
    title: title.trim() || url,
    url,
    snippet: snippet.replace(/\s+/g, ' ').trim().slice(0, 500),
    source: domainOf(url),
    provider,
    trust: trustTierFor(url),
    score,
    ...(published && !Number.isNaN(Date.parse(published)) ? { published } : {}),
  };
}

async function readJson(response: Response, label: string): Promise<unknown> {
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const detail = body.slice(0, 200).trim();
    throw new Error(`${label} returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  return response.json();
}

const TAVILY_DAYS: Record<SearchFreshness, number> = { day: 1, week: 7, month: 30, year: 365 };

function tavilyPort(key: string): SearchPort {
  return {
    id: 'tavily',
    label: SEARCH_PROVIDER_META.tavily.displayName,
    requiresKey: true,
    async search(query, signal) {
      const response = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          query: query.query,
          max_results: Math.min(10, Math.max(1, query.limit ?? 6)),
          search_depth: 'basic',
          include_answer: false,
          ...(query.freshness ? { days: TAVILY_DAYS[query.freshness] } : {}),
        }),
        signal,
      });
      const data = (await readJson(response, 'Tavily')) as {
        results?: Array<{ title?: string; url?: string; content?: string; published_date?: string; score?: number }>;
      };
      const hits = (data.results ?? [])
        .map((item, index) =>
          item.url
            ? toHit(item.url, item.title ?? '', item.content ?? '', 'tavily', item.published_date, item.score ?? 1 / (1 + index * 0.2))
            : null,
        )
        .filter((hit): hit is SearchHit => hit !== null);
      return { hits, provider: 'tavily', warnings: [] };
    },
  };
}

const BRAVE_FRESHNESS: Record<SearchFreshness, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

function bravePort(key: string): SearchPort {
  return {
    id: 'brave',
    label: SEARCH_PROVIDER_META.brave.displayName,
    requiresKey: true,
    async search(query, signal) {
      const params = new URLSearchParams({
        q: query.query,
        count: String(Math.min(10, Math.max(1, query.limit ?? 6))),
        result_filter: 'web',
        ...(query.freshness ? { freshness: BRAVE_FRESHNESS[query.freshness] } : {}),
      });
      const response = await fetch(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
        headers: { Accept: 'application/json', 'X-Subscription-Token': key },
        signal,
      });
      const data = (await readJson(response, 'Brave Search')) as {
        web?: { results?: Array<{ title?: string; url?: string; description?: string; page_age?: string }> };
      };
      const hits = (data.web?.results ?? [])
        .map((item, index) =>
          item.url
            ? toHit(item.url, item.title ?? '', item.description ?? '', 'brave', item.page_age, 1 / (1 + index * 0.2))
            : null,
        )
        .filter((hit): hit is SearchHit => hit !== null);
      return { hits, provider: 'brave', warnings: [] };
    },
  };
}

const SERPER_TBS: Record<SearchFreshness, string> = { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' };

function serperPort(key: string): SearchPort {
  return {
    id: 'serper',
    label: SEARCH_PROVIDER_META.serper.displayName,
    requiresKey: true,
    async search(query, signal) {
      const response = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': key },
        body: JSON.stringify({
          q: query.query,
          num: Math.min(10, Math.max(1, query.limit ?? 6)),
          ...(query.freshness ? { tbs: SERPER_TBS[query.freshness] } : {}),
        }),
        signal,
      });
      const data = (await readJson(response, 'Serper')) as {
        organic?: Array<{ title?: string; link?: string; snippet?: string; date?: string }>;
      };
      const hits = (data.organic ?? [])
        .map((item, index) =>
          item.link
            ? toHit(item.link, item.title ?? '', item.snippet ?? '', 'serper', item.date, 1 / (1 + index * 0.2))
            : null,
        )
        .filter((hit): hit is SearchHit => hit !== null);
      return { hits, provider: 'serper', warnings: [] };
    },
  };
}

const PORT_FACTORIES: Record<SearchProviderId, (key: string) => SearchPort> = {
  tavily: tavilyPort,
  brave: bravePort,
  serper: serperPort,
};

/** Providers in preference order: CORS-enabled first, relay-only last. */
const PORT_ORDER: readonly SearchProviderId[] = ['tavily', 'serper', 'brave'];

export function createSearchPort(id: SearchProviderId, key: string): SearchPort {
  return PORT_FACTORIES[id](key);
}

/** Every provider the user actually holds a key for, in preference order. */
export async function configuredSearchPorts(
  resolveKey: SearchKeyResolver = vaultSearchKeyResolver,
): Promise<SearchPort[]> {
  const ports: SearchPort[] = [];
  for (const id of PORT_ORDER) {
    let key: string | null = null;
    try {
      key = await resolveKey(id);
    } catch {
      key = null;
    }
    if (key && key.trim()) ports.push(createSearchPort(id, key.trim()));
  }
  return ports;
}

/**
 * Ask each configured provider in turn. The first non-empty answer wins; a
 * provider that fails is reported, not hidden, so a 401 does not look like an
 * empty web.
 */
export async function searchWithPorts(
  ports: readonly SearchPort[],
  query: SearchProviderQuery,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; providers: string[]; warnings: string[] }> {
  const warnings: string[] = [];
  const providers: string[] = [];
  for (const port of ports) {
    try {
      const outcome = await port.search(query, signal);
      providers.push(outcome.provider);
      warnings.push(...outcome.warnings);
      if (outcome.hits.length > 0) return { hits: outcome.hits, providers, warnings };
      warnings.push(`${port.label} returned no results.`);
    } catch (error) {
      warnings.push(`${port.label} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (signal?.aborted) break;
  }
  return { hits: [], providers, warnings };
}
