/**
 * Model-facing multi-source tools.
 *
 * `source_search` discovers community/primary sources on platforms web search
 * covers badly, `source_read` retrieves full posts and their discussions, and
 * `source_research` runs both in one bounded operation. They share the same
 * registry gates and the same `MultiSourceService` as Research Mode, so a
 * capability can never exist in one mode and be missing from another.
 */

import type { SourcePlatform, SourceResearchBundle } from './types';
import { SOURCE_PLATFORMS } from './types';
import { MultiSourceService, type ArticleReadResult } from './service';
import { formatReadOutput, formatResearchOutput, formatSearchOutput } from './format';

export const SOURCE_TOOL_NAMES = ['source_search', 'source_read', 'source_research'] as const;
export type SourceToolName = typeof SOURCE_TOOL_NAMES[number];

export function isSourceToolName(name: string): name is SourceToolName {
  return (SOURCE_TOOL_NAMES as readonly string[]).includes(name);
}

export interface SourceToolOutcome {
  output: string;
  isError: boolean;
  bundle?: SourceResearchBundle;
  /** Original URLs the caller may open or cite; used to extend web provenance. */
  urls?: string[];
}

export interface SourceToolOptions {
  conversationId?: string | null;
  signal?: AbortSignal;
  /** Supplied where a web engine can read ordinary article URLs. */
  readArticle?: (url: string, signal?: AbortSignal) => Promise<ArticleReadResult>;
}

const services = new Map<string, MultiSourceService>();
const MAX_SERVICES = 8;

function serviceFor(options: SourceToolOptions): MultiSourceService {
  const key = options.conversationId || 'sources';
  const existing = services.get(key);
  if (existing) return existing;
  if (services.size >= MAX_SERVICES) {
    const oldest = services.keys().next();
    if (!oldest.done) services.delete(oldest.value);
  }
  const service = new MultiSourceService(options.readArticle ? { readArticle: options.readArticle } : {});
  services.set(key, service);
  return service;
}

/** Test hook: forget every session's source service and cache. */
export function resetSourceServices(): void {
  services.clear();
}

function stringArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function numberArg(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(numeric)));
}

function listArg(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return value.split(',').map((item) => item.trim()).filter(Boolean);
  return [];
}

function platformsArg(value: unknown): SourcePlatform[] | undefined {
  const raw = listArg(value);
  if (raw.length === 0) return undefined;
  const mapped = raw
    .map((entry) => {
      const key = entry.toLowerCase().replace(/[\s_-]+/g, '');
      if (key === 'x' || key === 'twitter') return 'x' as const;
      if (key === 'reddit') return 'reddit' as const;
      if (key === 'hackernews' || key === 'hn') return 'hackernews' as const;
      if (key === 'appstore' || key === 'apple') return 'appstore' as const;
      return null;
    })
    .filter((entry): entry is 'x' | 'reddit' | 'hackernews' | 'appstore' => entry !== null);
  return mapped.length > 0 ? [...new Set(mapped)] : undefined;
}

function platformArg(value: unknown): SourcePlatform | undefined {
  const [first] = platformsArg(value) ?? [];
  return first;
}

function itemRequests(args: Record<string, unknown>): Array<{ url?: string; id?: string; platform?: SourcePlatform }> {
  const urls = listArg(args.urls ?? args.items ?? args.url);
  const platform = platformArg(args.platform);
  return urls.map((url) => ({
    url,
    ...(platform ? { platform } : {}),
  }));
}

export async function executeSourceTool(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options: SourceToolOptions = {},
): Promise<SourceToolOutcome> {
  const input = args ?? {};
  const service = serviceFor(options);

  if (toolName === 'source_search') {
    const query = stringArg(input.query ?? input.q ?? input.search);
    if (!query) {
      return {
        output: 'source_search requires a non-empty `query`. Add `platforms` and, for Reddit, a `subreddit` — the public archive needs a scope for keyword search.',
        isError: true,
      };
    }
    const platforms = platformsArg(input.platforms);
    const subreddit = stringArg(input.subreddit).replace(/^\/?r\//i, '') || undefined;
    const result = await service.search(
      {
        query,
        ...(platforms ? { platforms } : {}),
        ...(subreddit ? { subreddit } : {}),
        ...(stringArg(input.since) ? { since: stringArg(input.since) } : {}),
        ...(stringArg(input.until) ? { until: stringArg(input.until) } : {}),
        ...(input.sort === 'top' || input.sort === 'new' || input.sort === 'comments' || input.sort === 'relevance' || input.sort === 'date'
          ? { sort: input.sort }
          : {}),
        limit: numberArg(input.limit, 10, 1, 50),
      },
      options.signal,
    );
    const error = result.items.length === 0 && result.outcomes.every((outcome) => !outcome.ok);
    return { output: formatSearchOutput(result), isError: error, urls: result.items.map((item) => item.url) };
  }

  if (toolName === 'source_read') {
    const requests = itemRequests(input);
    if (requests.length === 0) {
      return {
        output: 'source_read requires a `url` (or `urls` array) of an X post, Reddit thread, Hacker News item, App Store app, or an article URL.',
        isError: true,
      };
    }
    const result = await service.read(requests, {
      comments: numberArg(input.comments, 25, 0, 120),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return {
      output: formatReadOutput(result),
      isError: result.items.length === 0,
      urls: result.items.map((item) => item.url).filter((url) => /^https?:\/\//i.test(url)),
    };
  }

  if (toolName === 'source_research') {
    const query = stringArg(input.query ?? input.q ?? input.objective);
    if (!query) {
      return { output: 'source_research requires a non-empty `query` describing what to find and read.', isError: true };
    }
    const subreddit = stringArg(input.subreddit).replace(/^\/?r\//i, '') || undefined;
    const platforms = platformsArg(input.platforms);
    const bundle = await service.research(
      {
        query,
        ...(platforms ? { platforms } : {}),
        ...(subreddit ? { subreddit } : {}),
        ...(stringArg(input.since) ? { since: stringArg(input.since) } : {}),
        limit: numberArg(input.limit, 12, 1, 30),
        maxRead: numberArg(input.max_read ?? input.maxRead, 4, 1, 6),
        comments: numberArg(input.comments, 12, 0, 60),
      },
      options.signal,
    );
    return {
      output: formatResearchOutput(bundle),
      isError: bundle.sources.length === 0,
      bundle,
      urls: bundle.items.map((item) => item.url),
    };
  }

  return { output: `Unknown source tool "${toolName}".`, isError: true };
}

/** Tool-name aliases models actually emit, mapped to canonical names. */
export const SOURCE_TOOL_ALIASES: Record<string, SourceToolName> = {
  source_search: 'source_search',
  search_sources: 'source_search',
  social_search: 'source_search',
  source_read: 'source_read',
  read_source: 'source_read',
  source_research: 'source_research',
  research_sources: 'source_research',
};

export { SOURCE_PLATFORMS };
