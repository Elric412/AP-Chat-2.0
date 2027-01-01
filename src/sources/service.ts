/**
 * Coordinated multi-source retrieval.
 *
 * One object owns the channels, the cache and the "channel stopped" state. A
 * caller asks for a query or a set of URLs; this layer decides which platforms
 * to use, runs independent channels with bounded concurrency, normalizes every
 * answer into `SourceItem`s, deduplicates, and turns channel failures into
 * reported gaps instead of a failed operation.
 *
 * Deliberately not a second orchestrator: it does no reasoning and calls no
 * model. It is the retrieval port the research engine and the agent tools share.
 */

import type {
  MultiSourceReadResult,
  MultiSourceSearchResult,
  PlatformOutcome,
  SourceChannel,
  SourceEnvelope,
  SourceError,
  SourceErrorCode,
  SourceItem,
  SourcePlatform,
  SourceReadOptions,
  SourceResearchBundle,
  SourceSearchOptions,
} from './types';
import { DIRECT_SOURCE_PLATFORMS } from './types';
import { SourceError as SourceErrorClass, errorCode, errorMessage, isChannelStop } from './errors';
import { detectPlatform, parseAppStoreId, parseHackerNewsId, parseRedditTarget, parseXPostId } from './checks';
import { canonicalUrl, cleanLine, contentFingerprint, dedupe, dedupeKey, excerpt, mapLimit } from './normalize';
import { hackerNewsChannel } from './channels/hackernews';
import { redditChannel } from './channels/reddit';
import { xChannel } from './channels/x';
import { appStoreChannel } from './channels/appstore';

export type ArticleReadResult =
  | { ok: true; url: string; title?: string; text: string; publishedAt?: string }
  | { ok: false; code: SourceErrorCode; message: string };

export interface SourceServiceOptions {
  channels?: SourceChannel[];
  now?: () => number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  concurrency?: number;
  /** Reads an ordinary article URL; supplied by the web engine in the app. */
  readArticle?: (url: string, signal?: AbortSignal) => Promise<ArticleReadResult>;
}

interface CacheEntry {
  at: number;
  value: SourceEnvelope;
}

const DEFAULT_CHANNELS: SourceChannel[] = [hackerNewsChannel, redditChannel, xChannel, appStoreChannel];

function canonicalReadUrl(platform: SourcePlatform, id: string): string | null {
  switch (platform) {
    case 'hackernews':
      return `https://news.ycombinator.com/item?id=${id}`;
    case 'reddit':
      return `https://www.reddit.com/comments/${id.replace(/^t3_/, '')}/`;
    case 'x':
      return `https://x.com/i/status/${id}`;
    case 'appstore':
      return `https://apps.apple.com/app/id${id}`;
    default:
      return null;
  }
}

function platformOfUrl(url: string): SourcePlatform | null {
  const platform = detectPlatform(url);
  if (platform) return platform;
  return /^https?:\/\//i.test(url) ? 'article' : null;
}

function itemEngagement(item: SourceItem): number {
  const values = Object.values(item.engagement ?? {}).filter((value) => Number.isFinite(value));
  return values.length > 0 ? Math.max(...values) : 0;
}

/** Round-robin platforms so one loud channel cannot crowd out the others. */
export function interleaveByPlatform(items: SourceItem[], limit: number): SourceItem[] {
  const groups = new Map<SourcePlatform, SourceItem[]>();
  for (const item of items) {
    const list = groups.get(item.platform) ?? [];
    list.push(item);
    groups.set(item.platform, list);
  }
  for (const list of groups.values()) list.sort((a, b) => itemEngagement(b) - itemEngagement(a));
  const order: SourcePlatform[] = ['reddit', 'hackernews', 'x', 'appstore', 'article'];
  const out: SourceItem[] = [];
  let index = 0;
  while (out.length < limit) {
    let added = false;
    for (const platform of order) {
      const list = groups.get(platform);
      if (!list || index >= list.length) continue;
      out.push(list[index]);
      added = true;
      if (out.length >= limit) break;
    }
    if (!added) break;
    index += 1;
  }
  return out;
}

export class MultiSourceService {
  private readonly channels = new Map<SourcePlatform, SourceChannel>();
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<SourceEnvelope>>();
  private readonly stopped = new Map<SourcePlatform, SourceError>();
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly concurrency: number;
  private readonly readArticle?: (url: string, signal?: AbortSignal) => Promise<ArticleReadResult>;
  private cacheHits = 0;

  constructor(options: SourceServiceOptions = {}) {
    for (const channel of options.channels ?? DEFAULT_CHANNELS) this.channels.set(channel.platform, channel);
    this.now = options.now ?? (() => Date.now());
    this.cacheTtlMs = options.cacheTtlMs ?? 5 * 60_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 200;
    this.concurrency = options.concurrency ?? 3;
    if (options.readArticle) this.readArticle = options.readArticle;
  }

  /** Channels available in this build, for capability reporting and tests. */
  platforms(): SourcePlatform[] {
    return [...this.channels.keys()];
  }

  resetStops(): void {
    this.stopped.clear();
  }

  isStopped(platform: SourcePlatform): SourceError | undefined {
    return this.stopped.get(platform);
  }

  private noteStop(platform: SourcePlatform, error: SourceError): void {
    if (isChannelStop(error.code)) this.stopped.set(platform, error);
  }

  private cacheKey(platform: SourcePlatform, action: string, payload: unknown): string {
    return `${platform}:${action}:${JSON.stringify(payload)}`;
  }

  private readCache(key: string): SourceEnvelope | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (this.now() - entry.at > this.cacheTtlMs) {
      this.cache.delete(key);
      return null;
    }
    // Refresh LRU position.
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.cacheHits += 1;
    return {
      ...entry.value,
      meta: {
        ...entry.value.meta,
        attempts: [...entry.value.meta.attempts, { backend: entry.value.backend, outcome: 'cached' }],
        cacheHits: entry.value.meta.cacheHits + 1,
      },
    };
  }

  private writeCache(key: string, value: SourceEnvelope): void {
    if (value.items.length === 0) return;
    this.cache.set(key, { at: this.now(), value });
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  /** Run one channel call through cache + in-flight coalescing. */
  private async call(
    channel: SourceChannel,
    action: 'search' | 'read',
    key: string,
    work: () => Promise<SourceEnvelope>,
  ): Promise<SourceEnvelope> {
    const cached = this.readCache(key);
    if (cached) return cached;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const promise = work()
      .then((value) => {
        this.writeCache(key, value);
        if (value.error) this.noteStop(channel.platform, value.error);
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  private takeCacheHits(): number {
    const hits = this.cacheHits;
    this.cacheHits = 0;
    return hits;
  }

  async search(
    input: {
      query: string;
      platforms?: SourcePlatform[];
      subreddit?: string;
      since?: string;
      until?: string;
      sort?: SourceSearchOptions['sort'];
      limit?: number;
      country?: string;
    },
    signal?: AbortSignal,
  ): Promise<MultiSourceSearchResult> {
    const started = this.now();
    const query = input.query.trim();
    const requested = input.platforms && input.platforms.length > 0
      ? input.platforms
      : input.subreddit
        ? (['reddit', 'hackernews', 'x'] as SourcePlatform[])
        : (['hackernews', 'x'] as SourcePlatform[]);
    const platforms = [...new Set(requested)].filter((platform) => platform !== 'article');

    const outcomes: PlatformOutcome[] = [];
    const warnings: string[] = [];
    const collected: SourceItem[] = [];

    const results = await mapLimit(platforms, this.concurrency, async (platform): Promise<PlatformOutcome> => {
      const startedAt = this.now();
      const channel = this.channels.get(platform);
      if (!channel || !channel.search) {
        return { platform, action: 'search', ok: false, items: 0, error: { code: 'config', message: `${platform} search is not available in this build.` }, notes: [], ms: 0 };
      }
      if (platform === 'reddit' && !input.subreddit) {
        return {
          platform,
          action: 'search',
          ok: false,
          items: 0,
          error: {
            code: 'usage',
            message: 'Reddit keyword search needs a subreddit on the public archive. Add `subreddit`, or use web search with site:reddit.com.',
          },
          notes: [],
          ms: 0,
        };
      }
      const stopped = this.stopped.get(platform);
      if (stopped) {
        return { platform, action: 'search', ok: false, items: 0, error: { code: stopped.code, message: `${stopped.message} This channel is stopped for this conversation.` }, notes: [], ms: 0 };
      }
      const options: SourceSearchOptions = {
        query,
        ...(input.subreddit ? { subreddit: input.subreddit } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        ...(input.sort ? { sort: input.sort } : {}),
        limit: input.limit ?? 10,
        ...(input.country ? { country: input.country } : {}),
        ...(signal ? { signal } : {}),
      };
      const key = this.cacheKey(platform, 'search', options);
      let envelope: SourceEnvelope;
      try {
        envelope = await this.call(channel, 'search', key, () => channel.search!(options));
      } catch (error) {
        envelope = {
          ok: false,
          platform,
          action: 'search',
          input: { query },
          backend: channel.backend,
          items: [],
          meta: { failed: [], rejected: [], truncated: null, notes: [], attempts: [], cacheHits: 0 },
          error: { code: errorCode(error), message: errorMessage(error) },
        };
      }
      collected.push(...envelope.items);
      return {
        platform,
        action: 'search',
        ok: envelope.items.length > 0,
        items: envelope.items.length,
        ...(envelope.error ? { error: envelope.error } : {}),
        notes: envelope.meta.notes,
        ms: this.now() - startedAt,
      };
    });

    outcomes.push(...results);
    for (const outcome of outcomes) {
      if (outcome.error && outcome.error.code !== 'usage') warnings.push(`${outcome.platform}: ${outcome.error.message}`);
      if (outcome.error?.code === 'usage') warnings.push(`${outcome.platform}: ${outcome.error.message}`);
    }

    const deduped = dedupe(collected, dedupeKey);
    const cacheHits = this.takeCacheHits();
    return {
      query,
      items: deduped.items,
      outcomes,
      warnings: [...new Set(warnings)],
      duplicates: deduped.removed,
      cacheHits,
      truncated: outcomes.some((outcome) => outcome.notes.some((note) => /truncated|collapsed|bound/i.test(note))),
      ms: this.now() - started,
    };
  }

  async read(
    requests: Array<{ url?: string; id?: string; platform?: SourcePlatform }>,
    options: SourceReadOptions = {},
  ): Promise<MultiSourceReadResult> {
    const started = this.now();
    const failures: MultiSourceReadResult['failed'] = [];
    const rejected: MultiSourceReadResult['rejected'] = [];
    const warnings: string[] = [];
    const notes: string[] = [];

    interface Target {
      platform: SourcePlatform;
      url: string;
      fromArticle: boolean;
    }
    const byPlatform = new Map<SourcePlatform, string[]>();
    const targets: Target[] = [];

    for (const request of requests.slice(0, 8)) {
      const raw = request.url?.trim() ?? '';
      let platform = request.platform ?? (raw ? platformOfUrl(raw) : null);
      if (!platform && request.id) {
        platform = 'hackernews';
      }
      let url = raw;
      if (!url && platform && request.id) {
        url = canonicalReadUrl(platform, request.id) ?? '';
      }
      if (!platform || !url) {
        failures.push({ input: raw || request.id || '(empty)', code: 'usage', message: 'pass an http(s) url or an id with its platform' });
        continue;
      }
      if (!/^https?:\/\//i.test(url)) {
        failures.push({ input: url, platform, code: 'usage', message: 'not an http(s) URL' });
        continue;
      }
      const isArticle = platform === 'article';
      if (platform !== 'article' && !this.channels.has(platform)) {
        failures.push({ input: url, platform, code: 'config', message: `${platform} is not available in this build` });
        continue;
      }
      const duplicate = targets.some((target) => target.platform === platform && canonicalUrl(target.url) === canonicalUrl(url));
      if (duplicate) continue;
      targets.push({ platform, url, fromArticle: isArticle });
      if (!isArticle) {
        const list = byPlatform.get(platform) ?? [];
        list.push(url);
        byPlatform.set(platform, list);
      }
    }

    const items: SourceItem[] = [];
    const outcomes: PlatformOutcome[] = [];

    const platformWork = [...byPlatform.entries()].map(async ([platform, urls]) => {
      const startedAt = this.now();
      const channel = this.channels.get(platform)!;
      const stopped = this.stopped.get(platform);
      if (stopped) {
        for (const url of urls) failures.push({ input: url, platform, code: stopped.code, message: stopped.message });
        outcomes.push({ platform, action: 'read', ok: false, items: 0, error: { code: stopped.code, message: stopped.message }, notes: [], ms: 0 });
        return;
      }
      const readOptions: SourceReadOptions = {
        ...(options.comments !== undefined ? { comments: options.comments } : {}),
        ...(options.country ? { country: options.country } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const key = this.cacheKey(platform, 'read', { urls, readOptions: { comments: readOptions.comments ?? null, country: readOptions.country ?? null } });
      let envelope: SourceEnvelope;
      try {
        envelope = await this.call(channel, 'read', key, () => channel.read(urls, readOptions));
      } catch (error) {
        envelope = {
          ok: false,
          platform,
          action: 'read',
          input: { urls },
          backend: channel.backend,
          items: [],
          meta: { failed: [], rejected: [], truncated: null, notes: [], attempts: [], cacheHits: 0 },
          error: { code: errorCode(error), message: errorMessage(error) },
        };
      }
      items.push(...envelope.items);
      failures.push(...envelope.meta.failed);
      if (envelope.error && envelope.error.code !== 'rate_limited' && envelope.error.code !== 'blocked' && envelope.error.code !== 'auth_failed') {
        // A channel that answers with an error and no item failed for every URL
        // it was given; record it so the caller sees which sources are missing.
        for (const url of urls) {
          failures.push({ input: url, platform, code: envelope.error.code, message: envelope.error.message });
        }
      } else if (envelope.error) {
        failures.push({ input: urls[0], platform, code: envelope.error.code, message: envelope.error.message });
      }
      rejected.push(...envelope.meta.rejected);
      notes.push(...envelope.meta.notes);
      outcomes.push({
        platform,
        action: 'read',
        ok: envelope.items.length > 0,
        items: envelope.items.length,
        ...(envelope.error ? { error: envelope.error } : {}),
        notes: envelope.meta.notes,
        ms: this.now() - startedAt,
      });
    });

    const articleWork = targets.filter((target) => target.fromArticle).map(async (target): Promise<void> => {
      const startedAt = this.now();
      if (!this.readArticle) {
        failures.push({ input: target.url, platform: 'article', code: 'config', message: 'ordinary article reads are not wired on this surface' });
        return;
      }
      try {
        const outcome = await this.readArticle(target.url, options.signal);
        if (!outcome.ok) {
          failures.push({ input: target.url, platform: 'article', code: outcome.code, message: outcome.message });
          outcomes.push({ platform: 'article', action: 'read', ok: false, items: 0, error: { code: outcome.code, message: outcome.message }, notes: [], ms: this.now() - startedAt });
          return;
        }
        items.push({
          id: canonicalUrl(outcome.url),
          platform: 'article',
          kind: 'article',
          url: outcome.url,
          ...(outcome.title ? { title: outcome.title } : {}),
          ...(outcome.publishedAt ? { publishedAt: outcome.publishedAt } : {}),
          retrievedAt: new Date(this.now()).toISOString(),
          text: outcome.text,
        });
        outcomes.push({ platform: 'article', action: 'read', ok: true, items: 1, notes: [], ms: this.now() - startedAt });
      } catch (error) {
        failures.push({ input: target.url, platform: 'article', code: errorCode(error), message: errorMessage(error) });
      }
    });

    await Promise.all([...platformWork, ...articleWork]);

    for (const failure of failures) {
      if (failure.code !== 'usage') warnings.push(`${failure.platform ?? 'source'}: ${failure.message}`);
    }
    for (const outcome of outcomes) {
      if (outcome.error && outcome.items === 0) warnings.push(`${outcome.platform}: ${outcome.error.message}`);
    }

    const deduped = dedupe(items, dedupeKey);
    const fingerprints = new Set<string>();
    const unique: SourceItem[] = [];
    let contentDuplicates = 0;
    for (const item of deduped.items) {
      if (item.text.length > 200) {
        const fingerprint = contentFingerprint(item.text);
        if (fingerprints.has(fingerprint)) {
          contentDuplicates += 1;
          continue;
        }
        fingerprints.add(fingerprint);
      }
      unique.push(item);
    }

    const cacheHits = this.takeCacheHits();
    return {
      items: unique,
      outcomes,
      failed: failures,
      rejected,
      warnings: [...new Set(warnings)],
      duplicates: deduped.removed + contentDuplicates,
      cacheHits,
      truncated: notes.some((note) => /collapsed|bound|truncat/i.test(note)),
      ms: this.now() - started,
    };
  }

  /**
   * Discover, retrieve and bundle in one bounded operation. Sources are read
   * only up to `maxRead`; everything else stays a discovery result with its
   * original URL, so the model can ask for more instead of paying for it now.
   */
  async research(
    input: {
      query: string;
      platforms?: SourcePlatform[];
      subreddit?: string;
      limit?: number;
      maxRead?: number;
      comments?: number;
      since?: string;
      sort?: SourceSearchOptions['sort'];
    },
    signal?: AbortSignal,
  ): Promise<SourceResearchBundle> {
    const started = this.now();
    const search = await this.search(
      {
        query: input.query,
        ...(input.platforms ? { platforms: input.platforms } : {}),
        ...(input.subreddit ? { subreddit: input.subreddit } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.sort ? { sort: input.sort } : {}),
        limit: input.limit ?? 12,
      },
      signal,
    );

    const maxRead = Math.max(1, Math.min(6, input.maxRead ?? 4));
    const chosen = interleaveByPlatform(search.items, maxRead);
    const read = chosen.length > 0
      ? await this.read(
          chosen.map((item) => ({ url: item.url, platform: item.platform })),
          { comments: input.comments ?? 12, ...(signal ? { signal } : {}) },
        )
      : { items: [], outcomes: [], failed: [], rejected: [], warnings: [], duplicates: 0, cacheHits: 0, truncated: false, ms: 0 };

    // Read results supersede the discovery record for the same source.
    const combined = [...read.items, ...search.items];
    const seen = new Set<string>();
    const unique: SourceItem[] = [];
    for (const item of combined) {
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(item);
    }

    const commentCounts = new Map<string, number>();
    for (const item of read.items) {
      if (item.kind !== 'comment' || !item.threadId) continue;
      commentCounts.set(item.threadId, (commentCounts.get(item.threadId) ?? 0) + 1);
    }

    const sources = unique
      .filter((item) => item.kind !== 'comment')
      .map((item) => ({
        id: item.id,
        platform: item.platform,
        url: item.url,
        ...(item.title ? { title: item.title } : {}),
        ...(item.author ? { author: item.author } : {}),
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
        kind: item.kind,
        ...(item.engagement ? { engagement: item.engagement } : {}),
        chars: item.text.length,
        excerpt: excerpt(item.text, 480),
        ...(commentCounts.get(item.threadId ?? item.id) ? { comments: commentCounts.get(item.threadId ?? item.id) } : {}),
      }));

    const warnings = [...new Set([...search.warnings, ...read.warnings])];
    const cacheHits = search.cacheHits + read.cacheHits;
    return {
      query: input.query,
      platforms: [...new Set(search.outcomes.map((outcome) => outcome.platform))],
      items: unique,
      sources,
      failed: [...search.outcomes.flatMap((outcome) => (outcome.error ? [{ input: outcome.platform, platform: outcome.platform, code: outcome.error.code, message: outcome.error.message }] : [])), ...read.failed],
      outcomes: [...search.outcomes, ...read.outcomes],
      warnings,
      counts: {
        discovered: search.items.length,
        retrieved: unique.filter((item) => item.kind !== 'comment').length,
        failed: read.failed.length,
        duplicates: search.duplicates + read.duplicates,
      },
      truncated: search.truncated || read.truncated,
      cacheHits,
      ms: this.now() - started,
    };
  }

  /** Ids a URL resolves to, used by the research port to label provenance. */
  static identify(url: string): { platform: SourcePlatform; id?: string } | null {
    const platform = detectPlatform(url);
    if (!platform) return null;
    if (platform === 'hackernews') {
      const id = parseHackerNewsId(url);
      return { platform, ...(id ? { id } : {}) };
    }
    if (platform === 'reddit') {
      const target = parseRedditTarget(url);
      return { platform, ...(target?.postId ? { id: `t3_${target.postId}` } : {}) };
    }
    if (platform === 'x') {
      const id = parseXPostId(url);
      return { platform, ...(id ? { id } : {}) };
    }
    const appId = parseAppStoreId(url);
    return { platform, ...(appId ? { id: appId } : {}) };
  }
}

/** True when the platform is directly readable in this build (no credentials). */
export function isDirectPlatform(platform: SourcePlatform): boolean {
  return DIRECT_SOURCE_PLATFORMS.includes(platform);
}

export { SourceErrorClass as SourceErrorImpl };
export type { SourceChannel };
