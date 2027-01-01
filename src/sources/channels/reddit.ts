/**
 * Reddit — Arctic Shift's public archive API, no key.
 *
 * Ported from `rsrc/channels/reddit_archive.py`. ap-chat does not drive a
 * signed-in browser, so this channel reads the public archive rather than
 * reddit.com directly: scores and comment counts are snapshots, labelled as
 * such, and deleted/removed bodies stay placeholders instead of being filled.
 *
 * Keyword search on the archive requires a scope (a subreddit), which the API
 * enforces. Without one this channel reports that limitation and lets the other
 * platforms answer, rather than silently returning an empty list.
 */

import { SourceHttpClient } from '../http';
import { errorCode, errorMessage } from '../errors';
import { attempt, cleanText, cleanLine, envelope } from '../normalize';
import { isoFromUnixSeconds, parseRedditTarget, redditUtc } from '../checks';
import type { SourceChannel, SourceEnvelope, SourceItem, SourceReadOptions, SourceSearchOptions } from '../types';

const API = 'https://arctic-shift.photon-reddit.com/api';
const REDDIT = 'https://www.reddit.com';
const TREE_LIMIT = 200;
const MAX_COMMENTS = 120;
const MAX_SEARCH_LIMIT = 50;

type Row = Record<string, unknown>;

interface TreeRow {
  kind?: string;
  data?: Row;
}

function int(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function body(value: unknown): string | undefined {
  const text = cleanText(value);
  return text || undefined;
}

function removedPlaceholder(row: Row, text: string | undefined): string | undefined {
  const marker = text?.trim().toLowerCase();
  const meta = row._meta && typeof row._meta === 'object' ? (row._meta as Row) : {};
  const reason = str(row.removed_by_category) ?? str(row.removal_reason);
  const removedLater = meta.was_deleted_later === true;
  if (marker === '[deleted]' || marker === '[removed]') return marker;
  if (marker === '[ removed by reddit ]') return '[removed]';
  if (reason && /^(deleted|author)$/i.test(reason)) return '[deleted]';
  if (reason || removedLater) return '[removed]';
  return undefined;
}

function mediaBlock(row: Row, threadPath: string): string {
  const hint = str(row.post_hint) ?? (row.is_self === true ? 'text' : undefined);
  const href = str(row.url);
  if (!href || hint === 'text' || hint === 'self') return '';
  try {
    const target = new URL(href);
    const own = new URL(REDDIT + threadPath);
    if (target.hostname.replace(/^www\./, '') === own.hostname.replace(/^www\./, '') && target.pathname === own.pathname) return '';
  } catch {
    /* not a URL */
  }
  if (hint === 'image' || hint === 'gif') return `![image](${href})`;
  if (hint === 'video' || hint === 'hosted:video' || hint === 'rich:video') return `[video](${href})`;
  return `[link](${href})`;
}

function snapshotNote(post: Row): string {
  const meta = post._meta && typeof post._meta === 'object' ? (post._meta as Row) : {};
  const candidate = int(meta.retrieved_2nd_on) ?? int(post.retrieved_on);
  const stamp = isoFromUnixSeconds(candidate);
  return stamp
    ? `Archive snapshot: post last captured ${stamp}. Scores and comment counts are snapshots, not live.`
    : 'Archive snapshot: scores and comment counts are snapshots; capture time is unavailable.';
}

function postItem(row: Row, postId: string, subreddit: string | undefined, retrievedAt: string, unavailable: Set<string>): { item: SourceItem; placeholder?: string } {
  const path = subreddit ? `/r/${subreddit}/comments/${postId}/` : `/comments/${postId}/`;
  const rawBody = body(row.selftext);
  const placeholder = removedPlaceholder(row, rawBody);
  const media = placeholder ? '' : mediaBlock(row, path);
  const text = [media, placeholder ?? rawBody].filter(Boolean).join('\n\n') || placeholder || '(no body text)';
  const title = placeholder ? undefined : cleanLine(row.title);
  const author = placeholder ? undefined : cleanLine(row.author);
  const publishedAt = isoFromUnixSeconds(row.created_utc);
  const score = int(row.score);
  const comments = int(row.num_comments);
  const engagement: Record<string, number> = {};
  if (score !== undefined) engagement.score = score;
  if (comments !== undefined && comments >= 0) engagement.comments = comments;
  if (!title) unavailable.add('title');
  if (!author) unavailable.add('author');
  if (!publishedAt) unavailable.add('publishedAt');
  return {
    item: {
      id: `t3_${postId}`,
      platform: 'reddit',
      kind: 'post',
      url: REDDIT + path,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      retrievedAt,
      text,
      threadId: `t3_${postId}`,
      depth: 0,
      ...(Object.keys(engagement).length > 0 ? { engagement } : {}),
      metadata: {
        subreddit: subreddit ? `r/${subreddit}` : undefined,
        ...(placeholder ? { removalNotice: `Archive marks this post as ${placeholder}.` } : {}),
        ...(str(row.url) ? { linkedUrl: str(row.url) } : {}),
      },
    },
    ...(placeholder ? { placeholder } : {}),
  };
}

function commentItem(row: Row, postId: string, path: string, depth: number, retrievedAt: string, unavailable: Set<string>): SourceItem {
  const rawBody = body(row.body);
  const placeholder = removedPlaceholder(row, rawBody);
  const author = placeholder ? undefined : cleanLine(row.author);
  const publishedAt = redditUtc(row.created_utc) ?? isoFromUnixSeconds(row.created_utc);
  const score = int(row.score);
  if (!author) unavailable.add('comment.author');
  if (!publishedAt) unavailable.add('comment.publishedAt');
  const id = `t1_${String(row.id)}`;
  return {
    id,
    platform: 'reddit',
    kind: 'comment',
    url: `${REDDIT}${path}${String(row.id)}/`,
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    retrievedAt,
    text: placeholder ?? rawBody ?? '',
    parentId: str(row.parent_id),
    threadId: `t3_${postId}`,
    depth: Math.max(0, depth),
    ...(score !== undefined ? { engagement: { score } } : {}),
    metadata: {
      ...(row.stickied === true ? { pinned: true } : {}),
      ...(row.distinguished === 'moderator' ? { moderator: true } : {}),
      ...(placeholder ? { placeholder } : {}),
    },
  };
}

function flattenTree(rows: TreeRow[], postId: string, path: string, retrievedAt: string, unavailable: Set<string>): { comments: SourceItem[]; collapsed: boolean; orphans: number } {
  const pending: Array<{ node: TreeRow; parent: string; depth: number }> = [...rows].reverse().map((node) => ({ node, parent: `t3_${postId}`, depth: 0 }));
  const seen = new Set<string>();
  const comments: SourceItem[] = [];
  let collapsed = false;
  let orphans = 0;
  while (pending.length > 0) {
    const { node, parent, depth } = pending.pop()!;
    const row = node.data;
    if (!row || typeof row !== 'object') continue;
    if (node.kind === 'more') {
      collapsed = true;
      continue;
    }
    const id = str(row.id);
    if (node.kind !== 't1' || !id || row.link_id !== `t3_${postId}` || seen.has(id)) continue;
    const parentId = str(row.parent_id);
    const orphan = depth === 0 && parentId !== parent && parentId?.startsWith('t1_');
    if (parentId !== parent && !orphan) continue;
    seen.add(id);
    if (orphan) orphans += 1;
    const item = commentItem(row, postId, path, orphan ? 0 : depth, retrievedAt, unavailable);
    comments.push(item);
    const replies = row.replies;
    const listing = replies && typeof replies === 'object' && (replies as Row).kind === 'Listing' ? ((replies as Row).data as Row) : null;
    const children = listing && Array.isArray(listing.children) ? (listing.children as TreeRow[]) : [];
    for (const child of [...children].reverse()) {
      pending.push({ node: child, parent: item.id, depth: depth + 1 });
    }
  }
  return { comments, collapsed, orphans };
}

function selectComments(comments: SourceItem[], limit: number): SourceItem[] {
  if (limit <= 0) return [];
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const children = new Map<string, SourceItem[]>();
  for (const comment of comments) {
    const parent = comment.parentId ?? '';
    const list = children.get(parent) ?? [];
    list.push(comment);
    children.set(parent, list);
  }
  const score = (comment: SourceItem) => (comment.engagement?.score ?? Number.NEGATIVE_INFINITY);
  const ordered = comments.filter((comment) => !comment.parentId || !byId.has(comment.parentId)).sort((a, b) => score(b) - score(a));
  const selected: SourceItem[] = [];
  for (const root of ordered) {
    const stack = [root];
    while (stack.length > 0 && selected.length < limit) {
      const next = stack.shift()!;
      selected.push(next);
      const replies = (children.get(next.id) ?? []).slice().sort((a, b) => score(b) - score(a));
      stack.unshift(...replies);
    }
    if (selected.length >= limit) break;
  }
  return selected;
}

async function fetchRows(client: SourceHttpClient, path: string, params: Record<string, string | number | undefined>): Promise<Row[]> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const data = await client.json<{ data?: Row[]; error?: unknown }>(`${API}/${path}?${search.toString()}`);
  if (!data || data.error || !Array.isArray(data.data)) {
    throw new Error(`Arctic Shift returned an unexpected response for ${path}`);
  }
  return data.data;
}

export const redditChannel: SourceChannel = {
  platform: 'reddit',
  label: 'Reddit',
  backend: 'arctic-shift',
  searchable: true,

  async search(options: SourceSearchOptions): Promise<SourceEnvelope> {
    const query = options.query.trim();
    const subreddit = options.subreddit?.trim().replace(/^\/?r\//i, '');
    if (!query) return envelope('reddit', 'search', {}, 'arctic-shift', [], { error: { code: 'usage', message: 'query must not be empty' } });
    if (!subreddit) {
      return envelope('reddit', 'search', { query }, 'arctic-shift', [], {
        error: {
          code: 'usage',
          message:
            'Reddit keyword search on the public archive needs a subreddit (pass `subreddit`, e.g. "LocalLLaMA"). Without one, use web search with site:reddit.com or read a known thread with source_read.',
        },
      });
    }
    if (!/^[A-Za-z0-9_]{2,21}$/.test(subreddit)) {
      return envelope('reddit', 'search', { query, subreddit }, 'arctic-shift', [], {
        error: { code: 'usage', message: `"${subreddit}" is not a subreddit name.` },
      });
    }
    const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, options.limit ?? 15));
    const client = new SourceHttpClient({ minIntervalMs: 400, maxRequests: 2, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const started = Date.now();
    const retrievedAt = new Date().toISOString();
    try {
      const rows = await fetchRows(client, 'posts/search', {
        subreddit,
        query,
        limit,
        sort: 'desc',
        ...(options.since ? { after: options.since } : {}),
        ...(options.until ? { before: options.until } : {}),
      });
      const unavailable = new Set<string>();
      let items = rows
        .filter((row) => str(row.id))
        .map((row) => postItem(row, String(row.id), str(row.subreddit) ?? subreddit, retrievedAt, unavailable).item);
      if (options.sort === 'top' || options.sort === 'comments') {
        const key = options.sort === 'top' ? 'score' : 'comments';
        items = items.sort((a, b) => (b.engagement?.[key] ?? 0) - (a.engagement?.[key] ?? 0));
      } else if (options.sort === 'new') {
        items = items.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
      }
      return envelope('reddit', 'search', { query, subreddit, limit }, 'arctic-shift', items, {
        meta: {
          attempts: [attempt('arctic-shift', items.length > 0 ? 'ok' : 'no_results', client.requestsMade, Date.now() - started)],
          notes: [
            'Arctic Shift archive search: results are archive snapshots, not live reddit.com.',
            ...(items.length > 0 ? ['Pass `with_comments` on a read, or source_read the thread, to include discussion.'] : []),
          ],
        },
      });
    } catch (error) {
      return envelope('reddit', 'search', { query, subreddit, limit }, 'arctic-shift', [], {
        meta: { attempts: [attempt('arctic-shift', errorCode(error), client.requestsMade, Date.now() - started)] },
        error: { code: errorCode(error), message: errorMessage(error) },
      });
    }
  },

  async read(uris: string[], options: SourceReadOptions = {}): Promise<SourceEnvelope> {
    const commentLimit = Math.min(MAX_COMMENTS, Math.max(0, options.comments ?? 30));
    const client = new SourceHttpClient({ minIntervalMs: 400, maxRequests: 8, maxRetries: 1, ...(options.signal ? { signal: options.signal } : {}) });
    const retrievedAt = new Date().toISOString();
    const items: SourceItem[] = [];
    const failed: SourceEnvelope['meta']['failed'] = [];
    const rejected: SourceEnvelope['meta']['rejected'] = [];
    const notes: string[] = ['This is an Arctic Shift archive copy of Reddit, not a live reddit.com read.'];
    const attempts: SourceEnvelope['meta']['attempts'] = [];
    for (const uri of uris.slice(0, 4)) {
      const target = parseRedditTarget(uri);
      if (!target) {
        failed.push({ input: uri, platform: 'reddit', code: 'usage', message: 'not a Reddit post URL or id' });
        continue;
      }
      if (target.share || !target.postId) {
        failed.push({ input: uri, platform: 'reddit', code: 'usage', message: 'share links cannot be resolved without a browser; open it and pass the /comments/ URL' });
        continue;
      }
      const started = Date.now();
      try {
        const rows = await fetchRows(client, 'posts/ids', { ids: target.postId });
        const row = rows[0];
        if (!row || str(row.id) !== target.postId) {
          failed.push({ input: uri, platform: 'reddit', code: 'not_found', message: `Arctic Shift has no post t3_${target.postId}` });
          continue;
        }
        const subreddit = str(row.subreddit);
        const path = subreddit ? `/r/${subreddit}/comments/${target.postId}/` : `/comments/${target.postId}/`;
        const unavailable = new Set<string>();
        notes.push(`${target.postId}: ${snapshotNote(row)}`);
        const post = postItem(row, target.postId, subreddit, retrievedAt, unavailable);
        items.push(post.item);
        if (commentLimit > 0) {
          const tree = await fetchRows(client, 'comments/tree', { link_id: `t3_${target.postId}`, limit: TREE_LIMIT });
          const flat = flattenTree(tree as TreeRow[], target.postId, path, retrievedAt, unavailable);
          const selected = selectComments(flat.comments, commentLimit);
          items.push(...selected);
          notes.push(
            `${target.postId}: ${selected.length} of ${flat.comments.length} readable comments from the fetched ${TREE_LIMIT}-comment tree, ranked by archived score within each branch.`,
          );
          if (flat.collapsed) notes.push(`${target.postId}: the archive collapsed part of the tree at the ${TREE_LIMIT}-comment fetch bound.`);
          if (flat.orphans > 0) notes.push(`${target.postId}: ${flat.orphans} comment(s) whose parent is outside the fetched tree.`);
        } else {
          notes.push(`${target.postId}: comments were not requested.`);
        }
        attempts.push(attempt('arctic-shift', 'ok', client.requestsMade, Date.now() - started));
      } catch (error) {
        failed.push({ input: uri, platform: 'reddit', code: errorCode(error), message: errorMessage(error) });
        attempts.push(attempt('arctic-shift', errorCode(error), client.requestsMade, Date.now() - started));
      }
    }
    const deleted = items.filter((item) => item.metadata?.placeholder === '[deleted]').length;
    const removed = items.filter((item) => item.metadata?.placeholder === '[removed]').length;
    if (deleted > 0 || removed > 0) {
      notes.push(`Archive marked ${deleted} returned item(s) as deleted and ${removed} as removed; their contents are placeholders, not missing bodies to reconstruct.`);
    }
    return envelope('reddit', 'read', { items: uris, comments: commentLimit }, 'arctic-shift', items, {
      meta: { failed, rejected, notes, attempts },
      ...(items.length === 0 && failed.length > 0 ? { error: { code: failed[0].code, message: failed[0].message } } : {}),
    });
  },
};
