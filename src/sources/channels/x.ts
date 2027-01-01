/**
 * X (Twitter) — FxTwitter's public API, with X's syndication endpoint as the
 * fallback for a single post. No cookies or account are used.
 *
 * Ported from `rsrc/channels/x/fx.py`: post ids are parsed from every X URL
 * shape, a tombstone or a future snowflake id is an error rather than a result,
 * a thread must be an ordered chain by one author, and replies carry their
 * parent. Media and quoted posts are rendered as Markdown so they survive
 * normalization; a long post that syndication only partly returns is labelled
 * truncated instead of being passed off as complete.
 */

import { SourceHttpClient } from '../http';
import { SourceError, errorCode, errorMessage } from '../errors';
import { attempt, cleanLine, cleanText, envelope } from '../normalize';
import { isFutureXPost, parseXHandle, parseXPostId } from '../checks';
import type { SourceChannel, SourceEnvelope, SourceItem, SourceReadOptions, SourceSearchOptions } from '../types';

const FX_API = 'https://api.fxtwitter.com/2';
const SYNDICATION = 'https://cdn.syndication.twimg.com/tweet-result';
const MAX_REPLIES = 100;
const MAX_SEARCH = 60;

interface XStatus {
  id?: string;
  url?: string;
  text?: string;
  created_timestamp?: number;
  author?: { screen_name?: string; name?: string };
  likes?: number;
  reposts?: number;
  replies?: number;
  quotes?: number;
  views?: number;
  lang?: string;
  replying_to?: { screen_name?: string; status?: string } | null;
  media?: { all?: Array<{ type?: string; url?: string; altText?: string }> };
  quote?: XStatus | null;
  poll?: { choices?: Array<{ label?: string; count?: number; percentage?: number }>; ends_at?: string; time_left_en?: string } | null;
  reposted_by?: { screen_name?: string } | null;
  type?: string;
  reason?: string;
}

function mediaMarkdown(status: XStatus): string {
  const entries = Array.isArray(status.media?.all) ? status.media.all : [];
  const parts: string[] = [];
  for (const entry of entries) {
    const url = typeof entry.url === 'string' ? entry.url : '';
    if (!/^https?:\/\//i.test(url)) continue;
    const alt = cleanLine(entry.altText ?? undefined);
    if (entry.type === 'photo') parts.push(`![${alt ?? 'image'}](${url})`);
    else if (entry.type === 'video' || entry.type === 'gif') parts.push(`[${entry.type === 'gif' ? 'gif' : 'video'}](${url})`);
  }
  return parts.join('\n\n');
}

function pollMarkdown(status: XStatus): string {
  const poll = status.poll;
  if (!poll || !Array.isArray(poll.choices) || poll.choices.length === 0) return '';
  const lines = poll.choices.map((choice) => {
    const label = typeof choice.label === 'string' ? choice.label : '(option)';
    const count = typeof choice.count === 'number' ? ` — ${choice.count} votes` : '';
    const percentage = typeof choice.percentage === 'number' ? ` (${choice.percentage}%)` : '';
    return `- ${label}${count}${percentage}`;
  });
  return ['**Poll**', ...lines].join('\n');
}

function statusText(status: XStatus): { text: string; truncated: boolean; fullTextLength?: number } {
  const parts: string[] = [];
  const base = cleanText(status.text);
  if (base) parts.push(base);
  const poll = pollMarkdown(status);
  if (poll) parts.push(poll);
  const media = mediaMarkdown(status);
  if (media) parts.push(media);
  if (status.quote && typeof status.quote === 'object') {
    const author = cleanLine(status.quote.author?.screen_name ?? undefined);
    const quoteText = cleanText(status.quote.text);
    if (quoteText) {
      parts.push(`> Quoted${author ? ` @${author}` : ''}${status.quote.url ? ` — ${status.quote.url}` : ''}\n>\n> ${quoteText.replace(/\n/g, '\n> ')}`);
    }
  }
  return { text: parts.join('\n\n') || '(no text)', truncated: false };
}

function engagementOf(status: XStatus): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const key of ['likes', 'reposts', 'replies', 'quotes', 'views'] as const) {
    const value = status[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function xItem(status: XStatus, retrievedAt: string, extras: { kind?: 'post' | 'comment'; parentId?: string; depth?: number } = {}): SourceItem | null {
  const id = typeof status.id === 'string' ? status.id : '';
  if (!/^\d{2,20}$/.test(id)) return null;
  const author = cleanLine(status.author?.screen_name ?? undefined);
  const url = typeof status.url === 'string' && /^https?:\/\//i.test(status.url) ? status.url : `https://x.com/i/status/${id}`;
  const body = statusText(status);
  const publishedAt = typeof status.created_timestamp === 'number'
    ? new Date(status.created_timestamp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
    : undefined;
  const engagement = engagementOf(status);
  const parent = status.replying_to?.status;
  const parentId = typeof parent === 'string' ? parent : extras.parentId;
  return {
    id,
    platform: 'x',
    kind: extras.kind ?? 'post',
    url,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    retrievedAt,
    text: body.text,
    ...(parentId ? { parentId } : {}),
    threadId: id,
    depth: extras.depth ?? 0,
    ...(engagement ? { engagement } : {}),
    ...(body.truncated ? { truncated: true } : {}),
    metadata: {
      backend: 'fxtwitter',
      ...(cleanLine(status.lang ?? undefined) ? { lang: cleanLine(status.lang ?? undefined) } : {}),
      ...(status.reposted_by?.screen_name ? { repostedBy: status.reposted_by.screen_name } : {}),
    },
  };
}

function syndicationItem(data: Record<string, unknown>, id: string, retrievedAt: string): SourceItem | null {
  if (data.id_str !== id) return null;
  const text = typeof data.text === 'string' ? data.text : '';
  const user = data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : {};
  const created = typeof data.created_at === 'string' ? data.created_at : '';
  const publishedAt = created ? new Date(created).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
  const truncated = Boolean(data.note_tweet);
  const media = Array.isArray(data.mediaDetails)
    ? (data.mediaDetails as Array<Record<string, unknown>>).map((entry) => {
        const url = typeof entry.media_url_https === 'string' ? entry.media_url_https : '';
        return url ? `![image](${url})` : '';
      }).filter(Boolean)
    : [];
  return {
    id,
    platform: 'x',
    kind: 'post',
    url: `https://x.com/${String(user.screen_name ?? 'i')}/status/${id}`,
    ...(typeof user.screen_name === 'string' ? { author: user.screen_name } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    retrievedAt,
    text: [cleanText(text), ...media].filter(Boolean).join('\n\n') || '(no text)',
    threadId: id,
    depth: 0,
    ...(typeof data.favorite_count === 'number' ? { engagement: { likes: data.favorite_count } } : {}),
    ...(truncated ? { truncated: true } : {}),
    metadata: { backend: 'syndication', ...(truncated ? { truncationReason: 'X syndication returns only the first part of a long post' } : {}) },
  };
}

async function fxStatus(client: SourceHttpClient, id: string): Promise<{ status?: XStatus; tombstone?: string }> {
  const data = await client.json<{ code?: number; status?: XStatus }>(`${FX_API}/status/${id}`);
  const status = data?.status;
  if (status && status.type === 'tombstone') {
    return { tombstone: typeof status.reason === 'string' ? status.reason : 'post unavailable' };
  }
  return status ? { status } : {};
}

export const xChannel: SourceChannel = {
  platform: 'x',
  label: 'X (Twitter)',
  backend: 'fxtwitter',
  searchable: true,

  async search(options: SourceSearchOptions): Promise<SourceEnvelope> {
    const query = options.query.trim();
    if (!query) return envelope('x', 'search', {}, 'fxtwitter', [], { error: { code: 'usage', message: 'query must not be empty' } });
    const limit = Math.min(MAX_SEARCH, Math.max(1, options.limit ?? 15));
    const client = new SourceHttpClient({ minIntervalMs: 1_000, maxRequests: 3, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const retrievedAt = new Date().toISOString();
    const started = Date.now();
    const feed = options.sort === 'top' ? 'top' : 'latest';
    const params = new URLSearchParams({ q: query, feed, count: String(Math.min(100, limit)) });
    try {
      const data = await client.json<{ results?: XStatus[]; cursor?: { bottom?: string } }>(`${FX_API}/search?${params.toString()}`);
      const results = Array.isArray(data.results) ? data.results : [];
      const items = results
        .map((status) => xItem(status, retrievedAt))
        .filter((item): item is SourceItem => item !== null)
        .slice(0, limit);
      return envelope('x', 'search', { query, limit, feed }, 'fxtwitter', items, {
        meta: {
          attempts: [attempt('fxtwitter', items.length > 0 ? 'ok' : 'no_results', client.requestsMade, Date.now() - started)],
          notes: items.length === 0 ? ['X returned no posts for this query. Rephrase, or use a web search for site:x.com.'] : [],
        },
      });
    } catch (error) {
      return envelope('x', 'search', { query, limit }, 'fxtwitter', [], {
        meta: { attempts: [attempt('fxtwitter', errorCode(error), client.requestsMade, Date.now() - started)] },
        error: { code: errorCode(error), message: errorMessage(error) },
      });
    }
  },

  async read(uris: string[], options: SourceReadOptions = {}): Promise<SourceEnvelope> {
    const replyLimit = Math.min(MAX_REPLIES, Math.max(0, options.comments ?? 0));
    const client = new SourceHttpClient({ minIntervalMs: 1_000, maxRequests: 10, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const retrievedAt = new Date().toISOString();
    const items: SourceItem[] = [];
    const failed: SourceEnvelope['meta']['failed'] = [];
    const rejected: SourceEnvelope['meta']['rejected'] = [];
    const notes: string[] = [];
    const attempts: SourceEnvelope['meta']['attempts'] = [];

    for (const uri of uris.slice(0, 4)) {
      const id = parseXPostId(uri);
      if (!id) {
        failed.push({ input: uri, platform: 'x', code: 'usage', message: 'not an X post URL or post id' });
        continue;
      }
      if (isFutureXPost(id)) {
        failed.push({ input: uri, platform: 'x', code: 'not_found', message: `post id ${id} encodes a creation time in the future` });
        continue;
      }
      const started = Date.now();
      try {
        let primary: { status?: XStatus; tombstone?: string } = {};
        let primaryError: unknown;
        try {
          primary = await fxStatus(client, id);
        } catch (error) {
          primaryError = error;
        }
        let item: SourceItem | null = primary.status ? xItem(primary.status, retrievedAt) : null;
        let backend = 'fxtwitter';
        if (!item) {
          // FxTwitter lost or refused the post: ask X's own syndication route.
          try {
            const syndicated = await client.json<Record<string, unknown>>(`${SYNDICATION}?id=${id}&token=a`);
            item = syndicationItem(syndicated, id, retrievedAt);
            backend = 'syndication';
            if (item) notes.push(`${id}: read through X syndication after FxTwitter reported ${primary.tombstone ?? 'no post'}.`);
          } catch (syndicationError) {
            if (primary.tombstone) {
              failed.push({ input: uri, platform: 'x', code: 'not_found', message: `post ${id}: ${primary.tombstone}` });
            } else {
              const cause = primaryError ?? syndicationError;
              failed.push({ input: uri, platform: 'x', code: errorCode(cause), message: errorMessage(cause) });
            }
            continue;
          }
        }
        if (!item) {
          failed.push({ input: uri, platform: 'x', code: 'upstream_error', message: `post ${id} could not be read` });
          continue;
        }
        items.push(item);

        // A self-thread is one argument spread over several posts; read it so a
        // single URL yields the whole chain, and only when it is one author's
        // ordered replies. A failed thread lookup costs the post nothing.
        const thread = await readSelfThread(client, id, retrievedAt);
        if (thread.length > 1) {
          const present = new Set(items.map((entry) => entry.id));
          for (const entry of thread) {
            if (!present.has(entry.id)) {
              items.push(entry);
              present.add(entry.id);
            }
          }
          notes.push(`${id}: self-thread of ${thread.length} posts by @${thread[0].author ?? 'unknown'}, in order.`);
        }

        if (replyLimit > 0) {
          const replies = await readReplies(client, id, replyLimit, retrievedAt);
          if (replies.error) {
            notes.push(`${id}: replies unavailable (${replies.error.code}): ${replies.error.message}`);
          } else {
            items.push(...replies.items);
            notes.push(`${id}: ${replies.items.length} repl${replies.items.length === 1 ? 'y' : 'ies'} returned, ordered by FxTwitter's likes ranking.`);
          }
        }
        attempts.push(attempt(backend, 'ok', client.requestsMade, Date.now() - started));
      } catch (error) {
        failed.push({ input: uri, platform: 'x', code: errorCode(error), message: errorMessage(error) });
        attempts.push(attempt('fxtwitter', errorCode(error), client.requestsMade, Date.now() - started));
      }
    }

    return envelope('x', 'read', { items: uris, comments: replyLimit }, 'fxtwitter', items, {
      meta: { failed, rejected, notes, attempts },
      ...(items.length === 0 && failed.length > 0 ? { error: { code: failed[0].code, message: failed[0].message } } : {}),
    });
  },
};

async function readSelfThread(client: SourceHttpClient, postId: string, retrievedAt: string): Promise<SourceItem[]> {
  try {
    const data = await client.json<{ thread?: XStatus[] }>(`${FX_API}/thread/${postId}`);
    const statuses = Array.isArray(data.thread) ? data.thread : [];
    if (statuses.length < 2) return [];
    const records: SourceItem[] = [];
    let author: string | undefined;
    for (const status of statuses) {
      const item = xItem(status, retrievedAt);
      if (!item) return [];
      if (author !== undefined && item.author !== author) return [];
      const previous = records[records.length - 1];
      if (previous && item.parentId !== previous.id) return [];
      author = item.author;
      records.push(item);
    }
    return records.some((record) => record.id === postId) ? records : [];
  } catch {
    return [];
  }
}

async function readReplies(
  client: SourceHttpClient,
  postId: string,
  limit: number,
  retrievedAt: string,
): Promise<{ items: SourceItem[]; error?: SourceError }> {
  const items: SourceItem[] = [];
  const seen = new Set<string>([postId]);
  let cursor: string | undefined;
  for (let page = 0; page < 3 && items.length < limit; page += 1) {
    const params = new URLSearchParams({ ranking_mode: 'likes' });
    if (cursor) params.set('cursor', cursor);
    try {
      const data = await client.json<{ replies?: XStatus[]; cursor?: { bottom?: string } }>(
        `${FX_API}/conversation/${postId}?${params.toString()}`,
      );
      const replies = Array.isArray(data.replies) ? data.replies : [];
      let added = 0;
      for (const reply of replies) {
        const item = xItem(reply, retrievedAt, { kind: 'comment', parentId: postId, depth: 1 });
        if (!item || seen.has(item.id) || item.parentId !== postId) continue;
        seen.add(item.id);
        items.push(item);
        added += 1;
        if (items.length >= limit) break;
      }
      const next = data.cursor?.bottom;
      if (!next || next === cursor || added === 0) break;
      cursor = next;
    } catch (error) {
      const wrapped = new SourceError(errorCode(error), errorMessage(error));
      return { items, error: wrapped };
    }
  }
  return { items };
}

export function parseXTimelineHandle(value: string): string | null {
  return parseXHandle(value);
}
