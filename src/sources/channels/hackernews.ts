/**
 * Hacker News — Algolia's public HN API, no key.
 *
 * Ported from `rsrc/channels/hn.py`: story search with date bounds, and a
 * thread read that preserves the comment tree (depth and parent ids) rather
 * than flattening it into an unordered list. Comment order is posting order,
 * which is what the API returns; HN publishes no comment scores, so position
 * is never presented as quality.
 */

import { SourceHttpClient } from '../http';
import { errorCode, errorMessage } from '../errors';
import { cleanText, cleanLine, envelope, attempt, parseDay } from '../normalize';
import { isoFromUnixSeconds, parseHackerNewsId } from '../checks';
import type { SourceChannel, SourceEnvelope, SourceItem, SourceReadOptions, SourceSearchOptions } from '../types';

const API = 'https://hn.algolia.com/api/v1';
const DISCUSSION = 'https://news.ycombinator.com/item?id=';
const MAX_LIMIT = 100;
const MAX_COMMENTS = 300;

interface AlgoliaHit {
  objectID?: string | number;
  title?: string | null;
  author?: string | null;
  created_at_i?: number;
  story_text?: string | null;
  url?: string | null;
  points?: number;
  num_comments?: number;
}

interface AlgoliaItem {
  id: number;
  type?: string;
  title?: string | null;
  author?: string | null;
  created_at_i?: number;
  text?: string | null;
  points?: number;
  children?: AlgoliaItem[];
}

/** HN's HTML as paragraphs: `<p>` starts one, a link is its href, entities decoded. */
export function hackerNewsText(html: unknown): string | undefined {
  if (typeof html !== 'string' || !html.trim()) return undefined;
  const paragraphs = html
    .replace(/<p\s*\/?>/gi, '\n\n')
    .replace(/<a[^>]*href="([^"]*)"[^>]*>.*?<\/a>/gi, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
  return cleanText(paragraphs) || undefined;
}

function engagement(hit: { points?: number; num_comments?: number }): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  if (typeof hit.points === 'number') out.points = hit.points;
  if (typeof hit.num_comments === 'number') out.comments = hit.num_comments;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function storyItem(hit: AlgoliaHit, retrievedAt: string): SourceItem | null {
  const id = hit.objectID == null ? '' : String(hit.objectID);
  if (!/^\d+$/.test(id)) return null;
  const talkUrl = DISCUSSION + id;
  const external = cleanLine(hit.url ?? undefined);
  const text = hackerNewsText(hit.story_text) ?? (external ? `[link](${external})` : '');
  const publishedAt = isoFromUnixSeconds(hit.created_at_i);
  const values = engagement(hit);
  return {
    id,
    platform: 'hackernews',
    kind: 'post',
    url: talkUrl,
    ...(cleanLine(hit.title ?? undefined) ? { title: cleanLine(hit.title ?? undefined)! } : {}),
    ...(cleanLine(hit.author ?? undefined) ? { author: cleanLine(hit.author ?? undefined)! } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    retrievedAt,
    text,
    threadId: id,
    depth: 0,
    ...(values ? { engagement: values } : {}),
    metadata: { discussion: talkUrl, ...(external ? { externalUrl: external } : {}) },
  };
}

/** A thread as items: the story, then readable comments depth-first in API order. */
export function threadItems(root: AlgoliaItem, limit: number, retrievedAt: string): { items: SourceItem[]; total: number; returned: number } {
  const storyId = String(root.id);
  const storyText = hackerNewsText(root.text);
  const story: SourceItem = {
    id: storyId,
    platform: 'hackernews',
    kind: 'post',
    url: DISCUSSION + storyId,
    ...(cleanLine(root.title ?? undefined) ? { title: cleanLine(root.title ?? undefined)! } : {}),
    ...(cleanLine(root.author ?? undefined) ? { author: cleanLine(root.author ?? undefined)! } : {}),
    ...(isoFromUnixSeconds(root.created_at_i) ? { publishedAt: isoFromUnixSeconds(root.created_at_i)! } : {}),
    retrievedAt,
    text: storyText ?? (cleanLine(root.title ?? undefined) ? '' : '(no story text)'),
    threadId: storyId,
    depth: 0,
    ...(typeof root.points === 'number' ? { engagement: { points: root.points } } : {}),
  };

  const items: SourceItem[] = [story];
  let total = 0;
  const stack: Array<{ node: AlgoliaItem; depth: number; parentId: string }> = [];
  for (const child of [...(root.children ?? [])].reverse()) {
    stack.push({ node: child, depth: 1, parentId: storyId });
  }
  while (stack.length > 0) {
    const { node, depth, parentId } = stack.pop()!;
    const nodeId = String(node.id);
    const text = hackerNewsText(node.text);
    if (text) {
      total += 1;
      if (items.length <= limit) {
        items.push({
          id: nodeId,
          platform: 'hackernews',
          kind: 'comment',
          url: DISCUSSION + nodeId,
          ...(cleanLine(node.author ?? undefined) ? { author: cleanLine(node.author ?? undefined)! } : {}),
          ...(isoFromUnixSeconds(node.created_at_i) ? { publishedAt: isoFromUnixSeconds(node.created_at_i)! } : {}),
          retrievedAt,
          text,
          parentId,
          threadId: storyId,
          depth,
          metadata: { directReplies: (node.children ?? []).map((child) => String(child.id)) },
        });
      }
    }
    for (const child of [...(node.children ?? [])].reverse()) {
      stack.push({ node: child, depth: depth + 1, parentId: nodeId });
    }
  }
  return { items, total, returned: Math.max(0, items.length - 1) };
}

function numericFilters(since?: string, until?: string): string | undefined {
  const start = parseDay(since, false);
  const end = parseDay(until, true);
  const bounds: string[] = [];
  if (start !== undefined) bounds.push(`created_at_i>=${start}`);
  if (end !== undefined) bounds.push(`created_at_i<${end}`);
  return bounds.length > 0 ? bounds.join(',') : undefined;
}

export const hackerNewsChannel: SourceChannel = {
  platform: 'hackernews',
  label: 'Hacker News',
  backend: 'algolia',
  searchable: true,

  async search(options: SourceSearchOptions): Promise<SourceEnvelope> {
    const query = options.query.trim();
    if (!query) return envelope('hackernews', 'search', {}, 'algolia', [], { error: { code: 'usage', message: 'query must not be empty' } });
    const limit = Math.min(MAX_LIMIT, Math.max(1, options.limit ?? 20));
    const retrievedAt = new Date().toISOString();
    const client = new SourceHttpClient({ minIntervalMs: 250, maxRequests: 3, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const params = new URLSearchParams({ query, tags: 'story', hitsPerPage: String(limit) });
    const filters = numericFilters(options.since, options.until);
    if (filters) params.set('numericFilters', filters);
    const endpoint = options.sort === 'date' ? 'search_by_date' : 'search';
    const started = Date.now();
    try {
      const data = await client.json<{ hits?: AlgoliaHit[] }>(`${API}/${endpoint}?${params.toString()}`);
      const hits = Array.isArray(data.hits) ? data.hits : [];
      const items = hits.map((hit) => storyItem(hit, retrievedAt)).filter((item): item is SourceItem => item !== null).slice(0, limit);
      return envelope('hackernews', 'search', { query, limit, since: options.since ?? null, until: options.until ?? null }, 'algolia', items, {
        meta: {
          attempts: [attempt('algolia', items.length > 0 ? 'ok' : 'no_results', client.requestsMade, Date.now() - started)],
          notes: items.length === 0 ? ['Hacker News returned no matching stories for this query/window.'] : [],
        },
      });
    } catch (error) {
      return envelope('hackernews', 'search', { query, limit }, 'algolia', [], {
        meta: { attempts: [attempt('algolia', errorCode(error), client.requestsMade, Date.now() - started)] },
        error: { code: errorCode(error), message: errorMessage(error) },
      });
    }
  },

  async read(uris: string[], options: SourceReadOptions = {}): Promise<SourceEnvelope> {
    const requested = uris.slice(0, 4);
    const commentLimit = Math.min(MAX_COMMENTS, Math.max(0, options.comments ?? 30));
    const retrievedAt = new Date().toISOString();
    const client = new SourceHttpClient({ minIntervalMs: 250, maxRequests: 6, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const items: SourceItem[] = [];
    const failed: SourceEnvelope['meta']['failed'] = [];
    const notes: string[] = [];
    const attempts: SourceEnvelope['meta']['attempts'] = [];
    for (const uri of requested) {
      const id = parseHackerNewsId(uri);
      if (!id) {
        failed.push({ input: uri, platform: 'hackernews', code: 'usage', message: 'not a Hacker News item URL or numeric id' });
        continue;
      }
      const started = Date.now();
      try {
        const root = await client.json<AlgoliaItem>(`${API}/items/${id}`);
        if (!root || String(root.id) !== id) {
          failed.push({ input: uri, platform: 'hackernews', code: 'url_mismatch', message: `asked for item ${id}, the API returned ${root?.id ?? 'nothing'}` });
          continue;
        }
        const thread = threadItems(root, commentLimit, retrievedAt);
        items.push(...thread.items);
        notes.push(`${id}: ${thread.returned} of ${thread.total} readable comments returned, depth-first in posting order.`);
        attempts.push(attempt('algolia', 'ok', client.requestsMade, Date.now() - started));
      } catch (error) {
        failed.push({ input: uri, platform: 'hackernews', code: errorCode(error), message: errorMessage(error) });
      }
    }
    return envelope('hackernews', 'read', { items: requested, comments: commentLimit }, 'algolia', items, {
      meta: { failed, notes, attempts },
      ...(items.length === 0 && failed.length > 0
        ? { error: { code: failed[0].code, message: failed[0].message } }
        : {}),
    });
  },
};
