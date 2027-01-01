/**
 * Research engine ↔ multi-source port.
 *
 * A decorator, not a second engine. It wraps the web research port ap-chat
 * already uses, so Research Mode gains X, Reddit, Hacker News and App Store
 * reads while every existing web behaviour (budget, provenance, caching,
 * citation handles) stays exactly as it was:
 *
 *   search — the web result is kept; when the query names a platform (or the
 *            contract allows its domain), that channel is searched too and its
 *            hits are merged in. Partial failure on either side is a warning,
 *            never a failed search.
 *   open   — a URL from a supported platform is read through its channel and
 *            turned into a normal ResearchDocument (markdown + chunks), so
 *            claims, citations and dedupe work unchanged. Anything else, and
 *            any channel failure, falls back to the original port.
 */

import { detectPlatform } from './checks';
import { MultiSourceService } from './service';
import type { SourceChannel, SourceItem, SourcePlatform } from './types';
import type {
  ResearchDocument,
  ResearchPortResult,
  ResearchSearchHit,
  ResearchSearchOptions,
  ResearchSearchResult,
  ResearchToolPort,
} from '../research/types';
import { chunkMarkdown } from '../web/extract';

const PLATFORM_HOSTS: Record<SourcePlatform, string[]> = {
  reddit: ['reddit.com', 'redd.it'],
  x: ['x.com', 'twitter.com'],
  hackernews: ['news.ycombinator.com', 'hn.algolia.com'],
  appstore: ['apps.apple.com', 'itunes.apple.com'],
  article: [],
};

const PLATFORM_WORDS: Array<{ platform: SourcePlatform; pattern: RegExp }> = [
  { platform: 'reddit', pattern: /\b(reddit|subreddit|r\/[A-Za-z0-9_]+)\b/i },
  { platform: 'hackernews', pattern: /\b(hacker\s*news|hn|news\.ycombinator\.com)\b/i },
  { platform: 'x', pattern: /(\bx\.com\b|\btwitter\b|\btweet(?:s|ed)?\b|\bon\s+x\b|\bx\s+post\b)/i },
  { platform: 'appstore', pattern: /\b(app\s*store|apps\.apple\.com|itunes)\b/i },
];

function hostsIn(domains: { allow?: string[]; deny?: string[] } | undefined): SourcePlatform[] {
  if (!domains?.allow) return [];
  const found = new Set<SourcePlatform>();
  for (const entry of domains.allow) {
    const host = entry.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    for (const [platform, suffixes] of Object.entries(PLATFORM_HOSTS) as Array<[SourcePlatform, string[]]>) {
      if (suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) found.add(platform);
    }
  }
  return [...found];
}

export function platformIntent(input: ResearchSearchOptions): { platforms: SourcePlatform[]; subreddit?: string } {
  const found = new Set<SourcePlatform>(hostsIn(input.domains));
  for (const query of input.queries) {
    for (const rule of PLATFORM_WORDS) {
      if (rule.pattern.test(query)) found.add(rule.platform);
    }
  }
  found.delete('article');
  const subreddit = input.queries
    .map((query) => /(?:^|\s)(?:r\/|subreddit(?::|\s+))([A-Za-z0-9_]{2,21})\b/i.exec(query)?.[1]
      ?? /site:reddit\.com\/r\/([A-Za-z0-9_]{2,21})/i.exec(query)?.[1])
    .find((value): value is string => Boolean(value));
  return { platforms: [...found], ...(subreddit ? { subreddit } : {}) };
}

function trustFor(_platform: SourcePlatform): ResearchSearchHit['trust'] {
  // Community platforms are evidence of what people say, not authority.
  return 'unknown';
}

function hitFrom(item: SourceItem): ResearchSearchHit {
  const text = item.text.replace(/\s+/g, ' ').trim();
  return {
    title: item.title ?? `${item.platform} ${item.kind}${item.author ? ` by ${item.author}` : ''}`,
    url: item.url,
    snippet: text.length > 320 ? `${text.slice(0, 317)}…` : text,
    ...(item.publishedAt ? { published: item.publishedAt } : {}),
    trust: trustFor(item.platform),
    source: item.platform,
    ...(item.author ? { handle: item.author } : {}),
  };
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'unknown';
  }
}

/** Render a retrieved item and its discussion as research-ready markdown. */
export function sourceMarkdown(items: SourceItem[]): { markdown: string; title: string; publishedAt?: string } {
  const [root, ...discussion] = items;
  if (!root) return { markdown: '', title: '' };
  const lines: string[] = [`# ${root.title ?? `${root.platform} ${root.kind}`}`, ''];
  const meta = [
    `Platform: ${root.platform}`,
    root.author ? `Author: ${root.author}` : '',
    root.publishedAt ? `Published: ${root.publishedAt}` : '',
    `Retrieved: ${root.retrievedAt}`,
    `Original URL: ${root.url}`,
    root.engagement ? `Engagement: ${Object.entries(root.engagement).map(([key, value]) => `${key} ${value}`).join(', ')}` : '',
  ].filter(Boolean);
  lines.push(...meta, '', root.text, '');
  if (discussion.length > 0) {
    lines.push('## Discussion', '');
    for (const item of discussion) {
      const depth = Math.max(0, item.depth ?? 0);
      lines.push(
        `${'  '.repeat(Math.min(depth, 6))}- ${item.author ? `@${item.author}` : '(unknown author)'}${item.publishedAt ? ` · ${item.publishedAt}` : ''}${item.engagement?.score !== undefined ? ` · score ${item.engagement.score}` : ''}${item.id ? ` · ${item.id}` : ''}`,
      );
      for (const line of item.text.split('\n')) {
        lines.push(`${'  '.repeat(Math.min(depth, 6))}  ${line}`);
      }
      lines.push(`${'  '.repeat(Math.min(depth, 6))}  ${item.url}`, '');
    }
  }
  return {
    markdown: lines.join('\n'),
    title: root.title ?? `${root.platform} ${root.kind}`,
    ...(root.publishedAt ? { publishedAt: root.publishedAt } : {}),
  };
}

export interface PlatformPortOptions {
  channels?: SourceChannel[];
  /** Called for diagnostics; never given credentials. */
  onEvent?: (event: { type: 'source.search' | 'source.read'; platform: string; ok: boolean; items: number; error?: string }) => void;
}

export function createPlatformResearchPort(base: ResearchToolPort, options: PlatformPortOptions = {}): ResearchToolPort {
  const service = new MultiSourceService({
    ...(options.channels ? { channels: options.channels } : {}),
    readArticle: async (url, signal) => {
      const outcome = await base.open({ url }, signal);
      if (!outcome.ok) return { ok: false, code: 'upstream_error', message: outcome.message, ...(outcome.failure ? { failure: outcome.failure } : {}) };
      return {
        ok: true,
        url: outcome.value.finalUrl,
        ...(outcome.value.title ? { title: outcome.value.title } : {}),
        ...(outcome.value.publishedAt ? { publishedAt: outcome.value.publishedAt } : {}),
        text: outcome.value.text,
      };
    },
  });

  return {
    async search(input, signal): Promise<ResearchPortResult<ResearchSearchResult>> {
      const baseOutcome = await base.search(input, signal);
      const intent = platformIntent(input);
      if (intent.platforms.length === 0) return baseOutcome;

      const platformResult = await service.search(
        {
          query: input.queries.join(' '),
          platforms: intent.platforms,
          ...(intent.subreddit ? { subreddit: intent.subreddit } : {}),
          ...(input.freshness === 'day' ? { since: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) } : {}),
          ...(input.freshness === 'week' ? { since: new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10) } : {}),
          limit: Math.min(15, Math.max(5, input.maxResults ?? 10)),
          ...(signal ? { signal } : {}),
        },
        signal,
      );

      for (const outcome of platformResult.outcomes) {
        options.onEvent?.({
          type: 'source.search',
          platform: outcome.platform,
          ok: outcome.ok,
          items: outcome.items,
          ...(outcome.error ? { error: outcome.error.code } : {}),
        });
      }

      const platformHits = platformResult.items.map(hitFrom);
      const warnings = [...platformResult.warnings];

      if (!baseOutcome.ok) {
        if (platformHits.length === 0) {
          return {
            ok: false,
            code: baseOutcome.code,
            message: `${baseOutcome.message}${warnings.length > 0 ? ` ${warnings.join(' ')}` : ''}`,
            warnings: [...baseOutcome.warnings, ...warnings],
            ...(baseOutcome.failure ? { failure: baseOutcome.failure } : {}),
          };
        }
        return {
          ok: true,
          value: {
            query: input.queries.join(' · '),
            hits: platformHits,
            warnings: [...warnings, `Web search failed (${baseOutcome.code}); only platform sources are included.`],
          },
          warnings: [...baseOutcome.warnings, ...warnings],
        };
      }

      const seen = new Set(baseOutcome.value.hits.map((hit) => hit.url));
      const merged = [...baseOutcome.value.hits];
      for (const hit of platformHits) {
        if (seen.has(hit.url)) continue;
        seen.add(hit.url);
        merged.push(hit);
      }
      return {
        ok: true,
        value: {
          query: baseOutcome.value.query,
          hits: merged,
          warnings: [...baseOutcome.value.warnings, ...warnings],
        },
        warnings: [...baseOutcome.warnings, ...warnings],
      };
    },

    async open(input, signal): Promise<ResearchPortResult<ResearchDocument>> {
      const platform = input.url ? detectPlatform(input.url) : null;
      if (platform && input.url) {
        const outcome = await service.read([{ url: input.url }], { comments: 30, ...(signal ? { signal } : {}) });
        const root = outcome.items.find((item) => item.kind !== 'comment') ?? outcome.items[0];
        options.onEvent?.({
          type: 'source.read',
          platform,
          ok: Boolean(root),
          items: outcome.items.length,
          ...(outcome.failed[0] ? { error: outcome.failed[0].code } : {}),
        });
        if (root) {
          const rendered = sourceMarkdown(outcome.items);
          const markdown = rendered.markdown.slice(0, 200_000);
          const chunks = chunkMarkdown(markdown).map((chunk) => ({
            chunkId: chunk.id,
            text: chunk.text,
            charRange: chunk.charRange,
          }));
          return {
            ok: true,
            value: {
              url: root.url,
              finalUrl: root.url,
              title: rendered.title,
              domain: domainOf(root.url),
              ...(rendered.publishedAt ? { publishedAt: rendered.publishedAt } : {}),
              fetchedAt: Date.now(),
              trust: 'unknown',
              text: markdown,
              passages: chunks,
              accessible: true,
              ...(root.author ? { handle: root.author } : {}),
            },
            warnings: [...outcome.warnings, ...outcome.failed.map((failure) => `${failure.platform}: ${failure.message}`)],
          };
        }
        // The channel could not read it. Fall through to the web port, which may
        // still get a reader-rendered copy; the failure is reported if it cannot.
      }
      return base.open(input, signal);
    },
  };
}

