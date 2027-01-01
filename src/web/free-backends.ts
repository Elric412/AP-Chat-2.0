/**
 * Zero-Config Live Web Search Backends.
 *
 * Provides authentic, real-time web retrieval across multiple public & live
 * engines so unified search and Research Mode work immediately out of the box
 * without requiring paid search keys — while cleanly fusing with Tavily,
 * Serper, Brave, and Gemini Grounding whenever configured.
 *
 * Includes:
 *   - DuckDuckGo Instant Answer API (entity/fact lookup fallback)
 *   - Hacker News Algolia Search API (CORS-enabled, timestamped tech/news/discussions)
 *   - arXiv Atom Search API (primary academic preprints & papers)
 *   - GitHub Repository Search API (CORS-enabled, OSS code/docs/libraries)
 *   - npm registry, PyPI and StackExchange (version, package and error questions)
 *   - Wikipedia REST Search API (reference encyclopedia)
 *
 * There is deliberately no HTML result-page parser here. Scraping Google,
 * Bing or DuckDuckGo result pages breaks their terms and breaks without
 * warning; a general web index comes from a SearXNG instance we host or an
 * optional keyed provider instead (see docs/web-engine.md).
 */

import type { SearchHit } from './types';
import type { SearchBackend, SearchQueryInput } from './backends';
import { cleanSearchQuery, wikipediaBackend } from './backends';
import { checkUrlSafety, domainOf, normalizeUrl, trustTierFor } from './url-policy';
import type { SearchIntent } from './query-intelligence';

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

type HitExtras = Pick<SearchHit, 'doi' | 'pmid' | 'pmcid' | 'journal' | 'authors' | 'accessType' | 'fullTextUrl' | 'publicationTypes'>;

function makeHit(
  rawUrl: string,
  title: string,
  snippet: string,
  provider: string,
  score: number,
  published?: string,
  extras?: HitExtras,
): SearchHit | null {
  const url = normalizeUrl(rawUrl);
  if (!url || !checkUrlSafety(url).ok) return null;
  const hit: SearchHit = {
    url,
    title: decodeHtmlEntities(title) || url,
    snippet: decodeHtmlEntities(snippet).slice(0, 500),
    source: domainOf(url),
    provider,
    trust: trustTierFor(url),
    score,
    ...(published && !Number.isNaN(Date.parse(published)) ? { published } : {}),
  };
  if (extras) {
    for (const key of ['doi', 'pmid', 'pmcid', 'journal', 'fullTextUrl'] as const) {
      const value = extras[key];
      if (value) hit[key] = value;
    }
    if (extras.authors && extras.authors.length > 0) hit.authors = extras.authors.slice(0, 8);
    if (extras.publicationTypes && extras.publicationTypes.length > 0) {
      hit.publicationTypes = extras.publicationTypes.slice(0, 6);
    }
    if (extras.accessType) hit.accessType = extras.accessType;
  }
  return hit;
}

interface ProviderState {
  lastAt: number;
  cooldownUntil: number;
}

const providerState = new Map<string, ProviderState>();
const PROVIDER_COOLDOWN_MS = 30_000;
const PROVIDER_MAX_COOLDOWN_MS = 120_000;

function providerEnv(name: string): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Per-provider request spacing so parallel queries never flood an API. */
async function providerSlot(name: string, minIntervalMs: number, signal?: AbortSignal): Promise<boolean> {
  const state = providerState.get(name) ?? { lastAt: 0, cooldownUntil: 0 };
  providerState.set(name, state);
  const now = Date.now();
  if (state.cooldownUntil > now) return false;
  const wait = state.lastAt + minIntervalMs - now;
  if (wait > 0) {
    if (signal?.aborted) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, wait);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
  if (signal?.aborted) return false;
  state.lastAt = Date.now();
  return true;
}

function noteProviderRateLimit(name: string, res: Response): void {
  if (res.status !== 429 && res.status !== 503) return;
  const retryAfter = Number(res.headers.get('retry-after'));
  const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(PROVIDER_MAX_COOLDOWN_MS, retryAfter * 1000)
    : PROVIDER_COOLDOWN_MS;
  const state = providerState.get(name) ?? { lastAt: Date.now(), cooldownUntil: 0 };
  state.cooldownUntil = Date.now() + waitMs;
  providerState.set(name, state);
}

/** Test hook: clear provider throttles and cooldowns. */
export function resetProviderRateLimits(): void {
  providerState.clear();
}

const PROVIDER_UA = 'BYOKChatBot/1.0 (+web tool; respects robots.txt)';
// Real browsers forbid/preflight User-Agent on CORS fetches; keep it for Node and Vitest jsdom.
const SEND_USER_AGENT =
  typeof window === 'undefined'
  || (typeof process !== 'undefined' && Boolean(process.versions?.node));

function freeJsonHeaders(accept = 'application/json'): Record<string, string> {
  return SEND_USER_AGENT
    ? { Accept: accept, 'User-Agent': PROVIDER_UA }
    : { Accept: accept };
}

/**
 * npm registry search. Package and version questions are answered by the
 * registry itself instead of by a generic page that quotes it.
 * Docs: registry/-/v1/search. No key; be polite.
 */
export function npmRegistryBackend(): SearchBackend {
  return {
    name: 'npm',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(8, query.limit ?? 5));
      const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(cleanSearchQuery(query.query))}&size=${limit}`;
      const res = await fetch(url, {
        headers: freeJsonHeaders(),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        objects?: Array<{
          package?: { name?: string; version?: string; description?: string; date?: string; links?: { npm?: string; repository?: string } };
        }>;
      };
      const hits: SearchHit[] = [];
      for (const item of data.objects ?? []) {
        const pkg = item.package;
        if (!pkg?.name) continue;
        const hit = makeHit(
          `https://www.npmjs.com/package/${pkg.name}`,
          `${pkg.name}${pkg.version ? ` ${pkg.version}` : ''} — npm`,
          pkg.description ?? '',
          'npm',
          1 / (1 + hits.length * 0.2),
          pkg.date,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * PyPI project metadata. The JSON API has no search endpoint, so this only
 * answers for an exact project name, which is what version questions ask about.
 */
export function pypiBackend(): SearchBackend {
  return {
    name: 'pypi',
    async search(query, signal) {
      const tokens = cleanSearchQuery(query.query)
        .toLowerCase()
        .split(/[^a-z0-9._-]+/)
        .filter((token) => token.length >= 3 && !PYPI_STOPWORDS.has(token));
      const hits: SearchHit[] = [];
      for (const name of tokens.slice(0, 2)) {
        const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, {
          headers: freeJsonHeaders(),
          credentials: 'omit',
          signal,
        }).catch(() => null);
        if (!res?.ok) continue;
        const data = (await res.json()) as {
          info?: { name?: string; version?: string; summary?: string; project_url?: string };
        };
        if (!data.info?.name) continue;
        const hit = makeHit(
          data.info.project_url || `https://pypi.org/project/${data.info.name}/`,
          `${data.info.name} ${data.info.version ?? ''} — PyPI`.trim(),
          data.info.summary ?? '',
          'pypi',
          1 / (1 + hits.length * 0.2),
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

const PYPI_STOPWORDS = new Set([
  'the', 'latest', 'version', 'current', 'stable', 'release', 'package', 'library',
  'python', 'install', 'what', 'which', 'pypi', 'and', 'for', 'with', 'how', 'does',
]);

/**
 * StackExchange search. One request per query, 10k/day per key, and >30 req/s
 * per IP is dropped, so it is never fanned out.
 */
export function stackExchangeBackend(): SearchBackend {
  return {
    name: 'stackoverflow',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(6, query.limit ?? 4));
      const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(cleanSearchQuery(query.query))}&site=stackoverflow&pagesize=${limit}&filter=default`;
      const res = await fetch(url, {
        headers: freeJsonHeaders(),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        items?: Array<{ question_id?: number; title?: string; link?: string; score?: number; is_answered?: boolean; creation_date?: number }>;
      };
      const hits: SearchHit[] = [];
      for (const item of data.items ?? []) {
        if (!item.link || !item.title) continue;
        const hit = makeHit(
          item.link,
          item.title,
          `${item.is_answered ? 'Answered' : 'Unanswered'} · score ${item.score ?? 0}`,
          'stackoverflow',
          1 / (1 + hits.length * 0.2),
          item.creation_date ? new Date(item.creation_date * 1000).toISOString() : undefined,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * DuckDuckGo Instant Answer API (abstract + related topic URLs).
 */
export function duckduckgoInstantBackend(): SearchBackend {
  return {
    name: 'duckduckgo-instant',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(8, query.limit ?? 6));
      const cleanQ = cleanSearchQuery(query.query);
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQ)}&format=json&no_html=1&skip_disambig=1`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        Results?: Array<{ FirstURL?: string; Text?: string }>;
        RelatedTopics?: Array<{ FirstURL?: string; Text?: string; Topics?: Array<{ FirstURL?: string; Text?: string }> }>;
      };

      const hits: SearchHit[] = [];
      if (data.AbstractURL && data.AbstractText) {
        const hit = makeHit(
          data.AbstractURL,
          data.Heading || cleanQ,
          data.AbstractText,
          'duckduckgo-instant',
          1.0,
        );
        if (hit) hits.push(hit);
      }

      for (const r of data.Results ?? []) {
        if (hits.length >= limit) break;
        if (!r.FirstURL || !r.Text) continue;
        const hit = makeHit(r.FirstURL, r.Text.split(' - ')[0] || r.Text, r.Text, 'duckduckgo-instant', 0.85);
        if (hit) hits.push(hit);
      }

      const flatTopics: Array<{ FirstURL?: string; Text?: string }> = [];
      for (const item of data.RelatedTopics ?? []) {
        if (item.Topics) flatTopics.push(...item.Topics);
        else flatTopics.push(item);
      }
      for (const topic of flatTopics) {
        if (hits.length >= limit) break;
        if (!topic.FirstURL || !topic.Text) continue;
        const titlePart = topic.Text.split(' - ')[0]?.slice(0, 120) || cleanQ;
        const hit = makeHit(topic.FirstURL, titlePart, topic.Text, 'duckduckgo-instant', 1 / (1 + hits.length * 0.2));
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * Hacker News Algolia Search API — CORS-enabled, fast, timestamped tech/industry news & articles.
 */
export function hnAlgoliaBackend(): SearchBackend {
  return {
    name: 'hackernews',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(8, query.limit ?? 6));
      const cleanQ = cleanSearchQuery(query.query);
      const recentEndpoint =
        query.freshness === 'day' || query.freshness === 'week'
          ? 'search_by_date'
          : 'search';
      const url = `https://hn.algolia.com/api/v1/${recentEndpoint}?query=${encodeURIComponent(cleanQ)}&tags=story&hitsPerPage=${limit}`;
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        hits?: Array<{
          objectID?: string;
          title?: string;
          url?: string;
          story_text?: string;
          points?: number;
          num_comments?: number;
          created_at?: string;
        }>;
      };

      const hits: SearchHit[] = [];
      for (const item of data.hits ?? []) {
        if (!item.title) continue;
        const articleUrl = item.url || (item.objectID ? `https://news.ycombinator.com/item?id=${item.objectID}` : '');
        if (!articleUrl) continue;
        const meta = [
          typeof item.points === 'number' ? `${item.points} points` : '',
          typeof item.num_comments === 'number' ? `${item.num_comments} comments` : '',
        ]
          .filter(Boolean)
          .join(', ');
        const snippet = item.story_text
          ? decodeHtmlEntities(item.story_text)
          : `${item.title}${meta ? ` (${meta} on Hacker News)` : ''}`;
        const hit = makeHit(
          articleUrl,
          item.title,
          snippet,
          'hackernews',
          1 / (1 + hits.length * 0.18),
          item.created_at,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * arXiv Atom Search API — primary scientific & AI/CS preprints with full abstracts.
 */
export function arxivBackend(): SearchBackend {
  return {
    name: 'arxiv',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(8, query.limit ?? 5));
      const page = Math.max(1, Math.floor(query.page ?? 1));
      const cleanQ = cleanSearchQuery(query.query);
      if (!cleanQ) return [];
      // arXiv asks callers to keep at least three seconds between API calls.
      if (!(await providerSlot('arxiv', 3_000, signal))) return [];
      const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(cleanQ)}&start=${(page - 1) * limit}&max_results=${limit}&sortBy=relevance&sortOrder=descending`;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { Accept: 'application/atom+xml, application/xml, text/xml' },
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!res.ok) {
        noteProviderRateLimit('arxiv', res);
        return [];
      }
      const xml = await res.text();
      const entries = xml.split(/<entry>/i).slice(1);
      const hits: SearchHit[] = [];
      for (const entry of entries) {
        if (hits.length >= limit) break;
        const idMatch = /<id>([\s\S]*?)<\/id>/i.exec(entry);
        const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(entry);
        const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(entry);
        const publishedMatch = /<published>([\s\S]*?)<\/published>/i.exec(entry);
        if (!idMatch || !titleMatch) continue;

        const paperUrl = idMatch[1].trim().replace(/^http:\/\//, 'https://');
        const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/gi)].map((match) => match[1].trim()).filter(Boolean);
        const doiMatch = /<arxiv:doi[^>]*>([\s\S]*?)<\/arxiv:doi>/i.exec(entry);
        const journalMatch = /<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/i.exec(entry);
        const hit = makeHit(
          paperUrl,
          titleMatch[1].trim(),
          summaryMatch?.[1]?.trim() ?? '',
          'arxiv',
          1 / (1 + hits.length * 0.18),
          publishedMatch?.[1]?.trim(),
          {
            ...(doiMatch ? { doi: doiMatch[1].trim() } : {}),
            ...(journalMatch ? { journal: journalMatch[1].trim() } : {}),
            ...(authors.length > 0 ? { authors } : {}),
            publicationTypes: ['preprint'],
            accessType: 'abstract',
          },
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * GitHub Repository Search API — CORS-enabled, great for software, SDKs, libraries, docs.
 */
export function githubSearchBackend(): SearchBackend {
  return {
    name: 'github',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(6, query.limit ?? 5));
      const cleanQ = cleanSearchQuery(query.query);
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(cleanQ)}&sort=stars&order=desc&per_page=${limit}`;
      const res = await fetch(url, {
        headers: freeJsonHeaders('application/vnd.github+json'),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        items?: Array<{
          full_name?: string;
          html_url?: string;
          description?: string | null;
          stargazers_count?: number;
          language?: string | null;
          updated_at?: string;
        }>;
      };
      const hits: SearchHit[] = [];
      for (const repo of data.items ?? []) {
        if (!repo.html_url || !repo.full_name) continue;
        const meta = [
          repo.language ? repo.language : '',
          typeof repo.stargazers_count === 'number' ? `${repo.stargazers_count.toLocaleString()} stars` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const snippet = [repo.description ?? '', meta ? `(${meta})` : ''].filter(Boolean).join(' ');
        const hit = makeHit(
          repo.html_url,
          repo.full_name,
          snippet || `GitHub repository ${repo.full_name}`,
          'github',
          1 / (1 + hits.length * 0.2),
          repo.updated_at,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

function stripCdata(input: string): string {
  return input.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1');
}

function xmlTag(block: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
  return match ? stripCdata(match[1]).trim() : '';
}

function reconstructOpenAlexAbstract(inverted?: Record<string, number[]> | null): string {
  if (!inverted || typeof inverted !== 'object') return '';
  const words: string[] = [];
  for (const [word, positions] of Object.entries(inverted)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (pos >= 0 && pos < 120) words[pos] = word;
    }
  }
  return words.filter(Boolean).join(' ').slice(0, 500);
}

/**
 * Bing Web RSS feed (server-side only; standard RSS 2.0 XML, no HTML scraping).
 */
export function bingRssBackend(): SearchBackend {
  return {
    name: 'bing-rss',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 8));
      const cleanQ = cleanSearchQuery(query.query);
      const url = `https://www.bing.com/search?q=${encodeURIComponent(cleanQ)}&format=rss&setlang=en-US&mkt=en-US`;
      const res = await fetch(url, {
        headers: freeJsonHeaders('application/rss+xml, application/xml, text/xml'),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const items = xml.split(/<item>/i).slice(1);
      const hits: SearchHit[] = [];
      for (const item of items) {
        if (hits.length >= limit) break;
        const rawUrl = decodeHtmlEntities(xmlTag(item, 'link'));
        const title = xmlTag(item, 'title');
        const desc = xmlTag(item, 'description');
        const pubDate = xmlTag(item, 'pubDate');
        if (!rawUrl || !title) continue;
        const hit = makeHit(
          rawUrl,
          title,
          desc,
          'bing-rss',
          1 / (1 + hits.length * 0.14),
          pubDate || undefined,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

const GNEWS_RECENCY: Record<NonNullable<SearchQueryInput['freshness']>, string> = {
  day: '1d',
  week: '7d',
  month: '30d',
  year: '1y',
};

/**
 * Google News RSS feed (server-side only; real-time dated news articles).
 */
export function googleNewsRssBackend(): SearchBackend {
  return {
    name: 'google-news-rss',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 6));
      const cleanQ = cleanSearchQuery(query.query);
      const recency = query.freshness ? ` when:${GNEWS_RECENCY[query.freshness]}` : '';
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQ + recency)}&hl=en-US&gl=US&ceid=US:en`;
      const res = await fetch(url, {
        headers: freeJsonHeaders('application/rss+xml, application/xml, text/xml'),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const items = xml.split(/<item>/i).slice(1);
      const qTokens = cleanQ
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2 && !MDN_STOPWORDS.has(t) && !/^\d+$/.test(t));
      const candidates: SearchHit[] = [];
      const filtered: SearchHit[] = [];
      for (const item of items) {
        const rawUrl = decodeHtmlEntities(xmlTag(item, 'link'));
        const rawTitle = decodeHtmlEntities(xmlTag(item, 'title'));
        const sourceName = decodeHtmlEntities(xmlTag(item, 'source'));
        const rawDesc = decodeHtmlEntities(xmlTag(item, 'description'));
        const pubDate = xmlTag(item, 'pubDate');
        if (!rawUrl || !rawTitle) continue;
        const title = sourceName && rawTitle.endsWith(` - ${sourceName}`)
          ? rawTitle.slice(0, -(sourceName.length + 3)).trim()
          : rawTitle;
        const snippet = rawDesc || (sourceName ? `${title} (${sourceName})` : title);
        const hit = makeHit(
          rawUrl,
          title,
          snippet,
          'google-news-rss',
          1 / (1 + candidates.length * 0.16),
          pubDate || undefined,
        );
        if (!hit) continue;
        if (sourceName) hit.source = sourceName;
        candidates.push(hit);
        const hay = `${title} ${snippet}`.toLowerCase();
        if (qTokens.length === 0 || qTokens.every((t) => hay.includes(t))) {
          filtered.push(hit);
        }
      }
      const chosen = filtered.length > 0 ? filtered : candidates;
      return chosen.slice(0, limit).map((hit, i) => ({ ...hit, score: 1 / (1 + i * 0.16) }));
    },
  };
}

/**
 * Official MDN Web Docs JSON search API (CORS-enabled).
 */
export function mdnSearchBackend(): SearchBackend {
  return {
    name: 'mdn',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(6, query.limit ?? 4));
      const cleanQ = cleanSearchQuery(query.query);
      const qTokens = cleanQ
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 2 && !MDN_STOPWORDS.has(t));
      const url = `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(cleanQ)}&size=${Math.max(limit, 6)}`;
      const res = await fetch(url, {
        headers: freeJsonHeaders(),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        documents?: Array<{ mdn_url?: string; title?: string; summary?: string }>;
      };
      const hits: SearchHit[] = [];
      for (const doc of data.documents ?? []) {
        if (hits.length >= limit) break;
        if (!doc.mdn_url || !doc.title) continue;
        // Skip loose matches (e.g. "Firefox 19 release notes" for "React 19 release notes").
        const hay = `${doc.title} ${doc.summary ?? ''}`.toLowerCase();
        if (qTokens.length > 0 && qTokens.some((t) => !/^\d+$/.test(t) && !hay.includes(t))) {
          const nonNumeric = qTokens.filter((t) => !/^\d+$/.test(t));
          const matched = nonNumeric.filter((t) => hay.includes(t)).length;
          if (nonNumeric.length > 0 && matched < Math.ceil(nonNumeric.length * 0.6)) continue;
        }
        const target = doc.mdn_url.startsWith('http')
          ? doc.mdn_url
          : `https://developer.mozilla.org${doc.mdn_url}`;
        const hit = makeHit(
          target,
          `${doc.title} — MDN`,
          doc.summary ?? '',
          'mdn',
          1 / (1 + hits.length * 0.18),
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

const MDN_STOPWORDS = new Set([
  'the', 'latest', 'new', 'release', 'notes', 'how', 'to', 'in', 'of', 'for', 'and', 'with', 'what', 'is', 'on',
]);

/**
 * OpenAlex scholarly search API (CORS-enabled, zero-key peer-reviewed & preprint index).
 */
export function openAlexBackend(): SearchBackend {
  return {
    name: 'openalex',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(8, query.limit ?? 5));
      const page = Math.max(1, Math.floor(query.page ?? 1));
      const cleanQ = cleanSearchQuery(query.query);
      if (!cleanQ) return [];
      if (!(await providerSlot('openalex', 150, signal))) return [];
      const mailto = providerEnv('OPENALEX_EMAIL');
      const url = `https://api.openalex.org/works?search=${encodeURIComponent(cleanQ)}&per-page=${limit}&page=${page}&sort=relevance_score:desc${mailto ? `&mailto=${encodeURIComponent(mailto)}` : ''}`;
      let res: Response;
      try {
        res = await fetch(url, {
          headers: freeJsonHeaders(),
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!res.ok) {
        noteProviderRateLimit('openalex', res);
        return [];
      }
      const data = (await res.json().catch(() => ({}))) as {
        results?: Array<{
          doi?: string | null;
          id?: string;
          title?: string;
          publication_date?: string;
          publication_year?: number;
          type?: string;
          abstract_inverted_index?: Record<string, number[]> | null;
          cited_by_count?: number;
          ids?: { pmid?: string; pmcid?: string };
          authorships?: Array<{ author?: { display_name?: string } }>;
          primary_location?: { source?: { display_name?: string } | null };
          open_access?: { is_oa?: boolean; oa_url?: string | null };
        }>;
      };
      const hits: SearchHit[] = [];
      for (const work of data.results ?? []) {
        const rawUrl = work.doi || work.id;
        if (!rawUrl || !work.title) continue;
        const abs = reconstructOpenAlexAbstract(work.abstract_inverted_index);
        const citeNote = typeof work.cited_by_count === 'number' && work.cited_by_count > 0
          ? `Cited by ${work.cited_by_count}. `
          : '';
        const journal = work.primary_location?.source?.display_name ?? undefined;
        const authors = (work.authorships ?? [])
          .map((entry) => entry.author?.display_name)
          .filter((name): name is string => Boolean(name));
        const pmidMatch = work.ids?.pmid ? /(\d+)\/?$/.exec(work.ids.pmid) : null;
        const pmcidMatch = work.ids?.pmcid ? /(PMC\d+)/i.exec(work.ids.pmcid) : null;
        const snippet = abs
          ? `${citeNote}${abs}`.trim()
          : `${citeNote}${journal ? `${journal}. ` : ''}${work.type ? `${work.type}. ` : ''}`.trim() || work.title;
        const hit = makeHit(
          rawUrl,
          work.title,
          snippet,
          'openalex',
          1 / (1 + hits.length * 0.18),
          work.publication_date ?? (work.publication_year ? `${work.publication_year}-01-01` : undefined),
          {
            ...(work.doi ? { doi: work.doi.replace(/^https?:\/\/doi\.org\//, '') } : {}),
            ...(pmidMatch ? { pmid: pmidMatch[1] } : {}),
            ...(pmcidMatch ? { pmcid: pmcidMatch[1].toUpperCase() } : {}),
            ...(journal ? { journal } : {}),
            ...(authors.length > 0 ? { authors } : {}),
            ...(work.open_access?.oa_url ? { fullTextUrl: work.open_access.oa_url } : {}),
            accessType: abs ? 'abstract' : 'metadata',
            ...(work.type ? { publicationTypes: [work.type === 'preprint' ? 'preprint' : work.type === 'review' ? 'review' : work.type] } : {}),
          },
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/* ── Biomedical and scholarly metadata providers ─────────────────────── */

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeDateParts(year: string | number | undefined, month?: string | number, day?: string | number): string | undefined {
  const yearText = str(year);
  const iso = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/.exec(yearText);
  if (iso) {
    const monthValue = Math.min(12, Math.max(1, Number(iso[2])));
    const dayValue = iso[3] ? Math.min(28, Math.max(1, Number(iso[3]))) : 1;
    return `${iso[1]}-${String(monthValue).padStart(2, '0')}-${String(dayValue).padStart(2, '0')}`;
  }
  const match = /\b(\d{4})\b/.exec(yearText);
  if (!match) return undefined;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  let monthNumber = 1;
  const monthText = str(month).toLowerCase();
  if (/^\d+$/.test(monthText)) {
    monthNumber = Number(monthText);
  } else if (monthText.length >= 3) {
    const index = months.indexOf(monthText.slice(0, 3));
    if (index >= 0) monthNumber = index + 1;
  } else {
    const monthWord = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.exec(yearText);
    if (monthWord) monthNumber = months.indexOf(monthWord[1].toLowerCase()) + 1;
  }
  if (monthNumber < 1 || monthNumber > 12) monthNumber = 1;
  let dayNumber = 1;
  if (/^\d{1,2}$/.test(str(day))) dayNumber = Math.min(28, Math.max(1, Number(str(day))));
  return `${match[1]}-${String(monthNumber).padStart(2, '0')}-${String(dayNumber).padStart(2, '0')}`;
}

function ncbiParams(): URLSearchParams {
  const params = new URLSearchParams();
  params.set('tool', 'ap-chat');
  const email = providerEnv('NCBI_EMAIL');
  if (email) params.set('email', email);
  const key = providerEnv('NCBI_API_KEY');
  if (key) params.set('api_key', key);
  return params;
}

function xmlTagValue(block: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
  return match ? match[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

/** Parse PubMed EFetch XML into normalized hits (metadata + abstract, not full text). */
export function parsePubMedXml(xml: string, limit = 10): SearchHit[] {
  const hits: SearchHit[] = [];
  const articles = xml.split(/<PubmedArticle>/i).slice(1);
  for (const raw of articles) {
    if (hits.length >= limit) break;
    const article = raw.split(/<\/PubmedArticle>/i)[0] ?? raw;
    const pmid = /<PMID[^>]*>(\d+)<\/PMID>/i.exec(article)?.[1];
    const title = xmlTagValue(article, 'ArticleTitle');
    if (!pmid || !title) continue;
    const abstractParts: string[] = [];
    const abstractPattern = /<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/gi;
    let abstractMatch: RegExpExecArray | null;
    while ((abstractMatch = abstractPattern.exec(article)) !== null) {
      const label = /Label="([^"]+)"/i.exec(abstractMatch[1])?.[1];
      const text = abstractMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) abstractParts.push(label ? `${label}: ${text}` : text);
    }
    const abstract = abstractParts.join(' ').trim();
    const journalBlock = /<Journal>([\s\S]*?)<\/Journal>/i.exec(article)?.[1] ?? '';
    const journal = xmlTagValue(journalBlock, 'Title') || xmlTagValue(journalBlock, 'ISOAbbreviation');
    const pubDateBlock = /<PubDate>([\s\S]*?)<\/PubDate>/i.exec(article)?.[1] ?? '';
    const articleDateBlock = /<ArticleDate[^>]*>([\s\S]*?)<\/ArticleDate>/i.exec(article)?.[1] ?? '';
    const published = normalizeDateParts(
      xmlTagValue(articleDateBlock, 'Year') || xmlTagValue(pubDateBlock, 'Year') || xmlTagValue(pubDateBlock, 'MedlineDate'),
      xmlTagValue(articleDateBlock, 'Month') || xmlTagValue(pubDateBlock, 'Month'),
      xmlTagValue(articleDateBlock, 'Day') || xmlTagValue(pubDateBlock, 'Day'),
    );
    const doi = /<ArticleId[^>]*IdType="doi"[^>]*>([^<]+)<\/ArticleId>/i.exec(article)?.[1]?.trim();
    const pmcid = /<ArticleId[^>]*IdType="pmc"[^>]*>([^<]+)<\/ArticleId>/i.exec(article)?.[1]?.trim();
    const publicationTypes = [...article.matchAll(/<PublicationType[^>]*>([^<]+)<\/PublicationType>/gi)]
      .map((match) => match[1].trim())
      .filter(Boolean);
    const authors = [...article.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)]
      .map((match) => {
        const block = match[1];
        const collective = xmlTagValue(block, 'CollectiveName');
        if (collective) return collective;
        const last = xmlTagValue(block, 'LastName');
        const initials = xmlTagValue(block, 'Initials') || xmlTagValue(block, 'ForeName');
        return [last, initials].filter(Boolean).join(' ').trim();
      })
      .filter(Boolean);
    const snippet = abstract || `${journal ? `${journal}. ` : ''}${publicationTypes.length > 0 ? `${publicationTypes.join(', ')}. ` : ''}`.trim() || title;
    const hit = makeHit(
      `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
      title,
      snippet,
      'pubmed',
      1 / (1 + hits.length * 0.16),
      published,
      {
        pmid,
        ...(doi ? { doi } : {}),
        ...(pmcid ? { pmcid } : {}),
        ...(journal ? { journal } : {}),
        ...(authors.length > 0 ? { authors } : {}),
        ...(pmcid ? { fullTextUrl: `https://www.ncbi.nlm.nih.gov/pmc/articles/${pmcid}/` } : {}),
        publicationTypes: publicationTypes.length > 0 ? publicationTypes : ['Journal Article'],
        accessType: abstract ? 'abstract' : 'metadata',
      },
    );
    if (hit) hits.push(hit);
  }
  return hits;
}

/**
 * PubMed via NCBI E-utilities (esearch → efetch abstract XML).
 * Respects NCBI rate limits: 3 requests/s without a key, 10/s with NCBI_API_KEY.
 * https://eutilities.github.io/site/API_Key/usageandkey/
 */
export function pubmedBackend(): SearchBackend {
  return {
    name: 'pubmed',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 5));
      const page = Math.max(1, Math.floor(query.page ?? 1));
      const cleanQ = cleanSearchQuery(query.query);
      if (!cleanQ) return [];
      const interval = providerEnv('NCBI_API_KEY') ? 120 : 350;
      if (!(await providerSlot('pubmed', interval, signal))) return [];
      const searchParams = ncbiParams();
      searchParams.set('db', 'pubmed');
      searchParams.set('term', cleanQ);
      searchParams.set('retmode', 'json');
      searchParams.set('retmax', String(limit));
      searchParams.set('retstart', String((page - 1) * limit));
      searchParams.set('sort', 'relevance');
      let res: Response;
      try {
        res = await fetch(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?${searchParams.toString()}`, {
          headers: freeJsonHeaders(),
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!res.ok) {
        noteProviderRateLimit('pubmed', res);
        return [];
      }
      const data = (await res.json().catch(() => ({}))) as { esearchresult?: { idlist?: string[] } };
      const ids = (data.esearchresult?.idlist ?? []).filter((id) => /^\d+$/.test(id)).slice(0, limit);
      if (ids.length === 0) return [];
      if (!(await providerSlot('pubmed', interval, signal))) return [];
      const fetchParams = ncbiParams();
      fetchParams.set('db', 'pubmed');
      fetchParams.set('id', ids.join(','));
      fetchParams.set('retmode', 'xml');
      fetchParams.set('rettype', 'abstract');
      let xmlRes: Response;
      try {
        xmlRes = await fetch(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?${fetchParams.toString()}`, {
          headers: freeJsonHeaders('application/xml, text/xml'),
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!xmlRes.ok) {
        noteProviderRateLimit('pubmed', xmlRes);
        return [];
      }
      return parsePubMedXml(await xmlRes.text(), limit);
    },
  };
}

/**
 * Europe PMC REST search (metadata + abstract + open-access link).
 * https://europepmc.org/RestfulWebService
 */
export function europePmcBackend(): SearchBackend {
  return {
    name: 'europepmc',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 5));
      const page = Math.max(1, Math.floor(query.page ?? 1));
      const cleanQ = cleanSearchQuery(query.query);
      if (!cleanQ) return [];
      if (!(await providerSlot('europepmc', 250, signal))) return [];
      const params = new URLSearchParams({
        query: cleanQ,
        format: 'json',
        pageSize: String(limit),
        page: String(page),
        resultType: 'core',
      });
      let res: Response;
      try {
        res = await fetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params.toString()}`, {
          headers: freeJsonHeaders(),
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!res.ok) {
        noteProviderRateLimit('europepmc', res);
        return [];
      }
      const data = (await res.json().catch(() => ({}))) as { resultList?: { result?: Array<Record<string, unknown>> } };
      const hits: SearchHit[] = [];
      for (const item of data.resultList?.result ?? []) {
        if (hits.length >= limit) break;
        const title = str(item.title);
        if (!title) continue;
        const source = str(item.source);
        const id = str(item.id);
        const pmid = str(item.pmid);
        const pmcid = str(item.pmcid);
        const pmcId = pmcid ? (/^PMC/i.test(pmcid) ? pmcid.toUpperCase() : `PMC${pmcid}`) : '';
        const doi = str(item.doi);
        let rawUrl = '';
        if (pmid) rawUrl = `https://europepmc.org/article/MED/${pmid}`;
        else if (pmcid) rawUrl = `https://europepmc.org/article/PMC/${pmcId}`;
        else if (source && id) rawUrl = `https://europepmc.org/article/${encodeURIComponent(source)}/${encodeURIComponent(id)}`;
        else if (doi) rawUrl = `https://doi.org/${doi}`;
        if (!rawUrl) continue;
        const abstract = decodeHtmlEntities(str(item.abstractText));
        const journalInfo = obj(item.journalInfo);
        const journal = str(obj(journalInfo.journal).title) || str(item.journalTitle) || str(obj(item.bookOrReportDetails).publisher);
        const pubTypes = Array.isArray(obj(item.pubTypeList).pubType)
          ? (obj(item.pubTypeList).pubType as unknown[]).map(str).filter(Boolean)
          : str(obj(item.pubTypeList).pubType).split(/[;,]/).map((value) => value.trim()).filter(Boolean);
        if (source === 'PPR' && !pubTypes.some((type) => /preprint/i.test(type))) pubTypes.unshift('Preprint');
        const published = normalizeDateParts(
          str(item.firstPublicationDate) || str(item.pubYear) || str(item.electronicPublicationDate),
        ) ?? (str(item.pubYear) ? `${str(item.pubYear)}-01-01` : undefined);
        const authors = str(item.authorString).split(',').map((value) => value.trim()).filter(Boolean);
        const openAccess = str(item.isOpenAccess).toUpperCase() === 'Y';
        const snippet = abstract
          || `${journal ? `${journal}. ` : ''}${published ? `${published.slice(0, 4)}. ` : ''}${pubTypes.filter((type) => !/preprint/i.test(type)).slice(0, 2).join(', ')}`.trim()
          || title;
        const hit = makeHit(
          rawUrl,
          title,
          snippet,
          'europepmc',
          1 / (1 + hits.length * 0.16),
          published,
          {
            ...(doi ? { doi } : {}),
            ...(pmid ? { pmid } : {}),
            ...(pmcid ? { pmcid: pmcId } : {}),
            ...(journal ? { journal } : {}),
            ...(authors.length > 0 ? { authors } : {}),
            ...(openAccess && pmcId ? { fullTextUrl: `https://europepmc.org/articles/${pmcId}` } : {}),
            accessType: abstract ? 'abstract' : 'metadata',
            publicationTypes: pubTypes.length > 0 ? pubTypes : [source === 'PPR' ? 'Preprint' : 'Journal Article'],
          },
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * Crossref metadata search. Crossref returns bibliographic records and
 * sometimes an abstract, never the full article: accessType says which.
 * https://www.crossref.org/documentation/retrieve-metadata/rest-api/
 */
export function crossrefBackend(): SearchBackend {
  return {
    name: 'crossref',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(10, query.limit ?? 5));
      const page = Math.max(1, Math.floor(query.page ?? 1));
      const cleanQ = cleanSearchQuery(query.query);
      if (!cleanQ) return [];
      if (!(await providerSlot('crossref', 200, signal))) return [];
      const params = new URLSearchParams({
        query: cleanQ,
        rows: String(limit),
        offset: String((page - 1) * limit),
        select: 'DOI,title,abstract,published,issued,container-title,author,type,subtype,URL,publisher,is-referenced-by-count',
      });
      const mailto = providerEnv('CROSSREF_MAILTO');
      if (mailto) params.set('mailto', mailto);
      let res: Response;
      try {
        res = await fetch(`https://api.crossref.org/works?${params.toString()}`, {
          headers: freeJsonHeaders(),
          credentials: 'omit',
          signal,
        });
      } catch {
        return [];
      }
      if (!res.ok) {
        noteProviderRateLimit('crossref', res);
        return [];
      }
      const data = (await res.json().catch(() => ({}))) as { message?: { items?: Array<Record<string, unknown>> } };
      const hits: SearchHit[] = [];
      for (const item of data.message?.items ?? []) {
        if (hits.length >= limit) break;
        const doi = str(item.DOI);
        const titles = Array.isArray(item.title) ? item.title : [item.title];
        const title = str(titles[0]);
        if (!title || !doi) continue;
        const rawUrl = `https://doi.org/${doi}`;
        const abstract = decodeHtmlEntities(str(item.abstract));
        const container = Array.isArray(item['container-title']) ? str(item['container-title'][0]) : str(item['container-title']);
        const authors = (Array.isArray(item.author) ? item.author : [])
          .map((entry) => obj(entry))
          .map((entry) => [str(entry.given), str(entry.family)].filter(Boolean).join(' ').trim())
          .filter(Boolean);
        const dateParts = (value: unknown): number[] => {
          const record = obj(value);
          const parts = record['date-parts'];
          return Array.isArray(parts) && Array.isArray(parts[0]) ? (parts[0] as unknown[]).map((part) => Number(part)) : [];
        };
        const parts = dateParts(item.published)[0] ? dateParts(item.published) : dateParts(item.issued);
        const published = parts.length > 0 ? normalizeDateParts(parts[0], parts[1], parts[2]) : undefined;
        const type = str(item.type);
        const subtype = str(item.subtype);
        const publicationTypes = [subtype, type].filter(Boolean);
        const snippet = abstract
          || `${container ? `${container}. ` : ''}${str(item.publisher) ? `${str(item.publisher)}. ` : ''}${published ? `${published.slice(0, 4)}. ` : ''}${type}`.trim()
          || title;
        const hit = makeHit(
          rawUrl,
          title,
          snippet,
          'crossref',
          1 / (1 + hits.length * 0.18),
          published,
          {
            doi,
            ...(container ? { journal: container } : {}),
            ...(authors.length > 0 ? { authors } : {}),
            accessType: abstract ? 'abstract' : 'metadata',
            publicationTypes: publicationTypes.length > 0 ? publicationTypes : ['journal-article'],
          },
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * Optional self-hosted SearXNG JSON backend (server-side, validated by URL policy).
 */
export function searxngBackend(baseUrl: string): SearchBackend | null {
  const normalizedBase = normalizeUrl(baseUrl.trim().replace(/\/+$/, ''));
  if (!normalizedBase || !checkUrlSafety(normalizedBase).ok) return null;
  return {
    name: 'searxng',
    async search(query, signal) {
      const limit = Math.max(1, Math.min(12, query.limit ?? 8));
      const cleanQ = cleanSearchQuery(query.query);
      const params = new URLSearchParams({
        q: cleanQ,
        format: 'json',
        language: 'en-US',
      });
      if (query.freshness) params.set('time_range', query.freshness);
      const res = await fetch(`${normalizedBase}/search?${params.toString()}`, {
        headers: freeJsonHeaders(),
        credentials: 'omit',
        signal,
      });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        results?: Array<{ url?: string; title?: string; content?: string; publishedDate?: string }>;
      };
      const hits: SearchHit[] = [];
      for (const item of data.results ?? []) {
        if (hits.length >= limit) break;
        if (!item.url || !item.title) continue;
        const hit = makeHit(
          item.url,
          item.title,
          item.content ?? '',
          'searxng',
          1 / (1 + hits.length * 0.12),
          item.publishedDate,
        );
        if (hit) hits.push(hit);
      }
      return hits;
    },
  };
}

/**
 * Select the right mix of free live backends based on query intent and runtime environment.
 */
export function selectFreeBackendsForIntent(
  intent: SearchIntent,
  isServerRuntime: boolean,
): Array<{ backend: SearchBackend; weight: number }> {
  const list: Array<{ backend: SearchBackend; weight: number }> = [];

  // Instant Answer is an entity/abstract API lookup, kept as a light supplement.
  list.push({ backend: duckduckgoInstantBackend(), weight: 0.65 });

  if (intent === 'package') {
    list.push({ backend: npmRegistryBackend(), weight: 1.4 });
    list.push({ backend: pypiBackend(), weight: 1.2 });
    list.push({ backend: githubSearchBackend(), weight: 1.0 });
    list.push({ backend: wikipediaBackend(), weight: 0.5 });
  } else if (intent === 'academic') {
    if (isServerRuntime) list.push({ backend: arxivBackend(), weight: 1.3 });
    list.push({ backend: pubmedBackend(), weight: 1.35 });
    list.push({ backend: europePmcBackend(), weight: 1.35 });
    list.push({ backend: openAlexBackend(), weight: 1.2 });
    list.push({ backend: crossrefBackend(), weight: 1.15 });
    list.push({ backend: wikipediaBackend(), weight: 0.55 });
  } else if (intent === 'code') {
    if (isServerRuntime) list.push({ backend: googleNewsRssBackend(), weight: 1.15 });
    list.push({ backend: mdnSearchBackend(), weight: 1.0 });
    list.push({ backend: githubSearchBackend(), weight: 1.05 });
    list.push({ backend: stackExchangeBackend(), weight: 1.05 });
    list.push({ backend: hnAlgoliaBackend(), weight: 1.0 });
  } else if (intent === 'news') {
    if (isServerRuntime) list.push({ backend: googleNewsRssBackend(), weight: 1.4 });
    list.push({ backend: hnAlgoliaBackend(), weight: 1.15 });
    if (isServerRuntime) list.push({ backend: arxivBackend(), weight: 0.55 });
  } else if (intent === 'reference') {
    list.push({ backend: wikipediaBackend(), weight: 1.15 });
    if (isServerRuntime) list.push({ backend: googleNewsRssBackend(), weight: 0.8 });
    list.push({ backend: hnAlgoliaBackend(), weight: 0.75 });
  } else {
    // 'comparison' | 'general': prioritize live news RSS, HN, Wikipedia, and authoritative refs.
    if (isServerRuntime) list.push({ backend: googleNewsRssBackend(), weight: 1.25 });
    list.push({ backend: hnAlgoliaBackend(), weight: 1.0 });
    list.push({ backend: wikipediaBackend(), weight: 0.95 });
    if (isServerRuntime) list.push({ backend: arxivBackend(), weight: 0.65 });
    list.push({ backend: stackExchangeBackend(), weight: 0.65 });
    list.push({ backend: githubSearchBackend(), weight: 0.6 });
  }

  return list;
}
