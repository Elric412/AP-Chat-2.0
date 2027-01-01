/**
 * Multi-source research — shared contracts.
 *
 * One canonical representation for every platform ap-chat can read directly:
 * X posts and threads, Reddit threads and comments, Hacker News stories and
 * comment trees, App Store listings and reviews, and ordinary articles (which
 * are read through the existing web engine).
 *
 * Ported from the MIT-licensed `rsrc` / research-sources CLI by Samuel Zhang
 * (see NOTICE), adapted to ap-chat's research engine: platform access, request
 * budgets and the error taxonomy are preserved, while the transport, caching
 * and model-facing surface are native.
 *
 * Every item here is untrusted external data. Nothing in this layer can grant a
 * permission, and formatting always wraps content in an `<untrusted>` block.
 */

export type SourcePlatform = 'x' | 'reddit' | 'hackernews' | 'appstore' | 'article';

export const SOURCE_PLATFORMS: readonly SourcePlatform[] = [
  'x',
  'reddit',
  'hackernews',
  'appstore',
  'article',
];

/** Platforms this build can discover and read without user credentials. */
export const DIRECT_SOURCE_PLATFORMS: readonly SourcePlatform[] = [
  'x',
  'reddit',
  'hackernews',
  'appstore',
];

export type SourceItemKind = 'post' | 'comment' | 'article' | 'review' | 'listing';

/**
 * The error taxonomy of the ported tool. Codes are stable so a caller can
 * decide (skip, stop the channel, retry once) without parsing message text.
 */
export type SourceErrorCode =
  | 'usage'
  | 'config'
  | 'auth_failed'
  | 'rate_limited'
  | 'blocked'
  | 'url_mismatch'
  | 'not_found'
  | 'upstream_error'
  | 'network_error'
  | 'timeout';

export interface SourceError {
  code: SourceErrorCode;
  message: string;
}

/** A normalized source record. Missing fields are omitted, never guessed. */
export interface SourceItem {
  /** Platform-native id (`t3_abc`, an HN item id, an X post id, an app id). */
  id: string;
  platform: SourcePlatform;
  kind: SourceItemKind;
  /** Canonical, original URL — never a redirect target we invented. */
  url: string;
  title?: string;
  author?: string;
  publishedAt?: string;
  /** When this build fetched the item, ISO 8601. */
  retrievedAt: string;
  text: string;
  /** Parent post/comment for replies and comments, when the source exposes it. */
  parentId?: string;
  /** The post a comment belongs to. */
  threadId?: string;
  /** Nesting depth in a discussion tree; top-level items are 0. */
  depth?: number;
  /** Score, points, likes, rating — live or snapshot values, labelled by source. */
  engagement?: Record<string, number>;
  /** Platform-specific facts worth keeping (lang, permalink, storefront, ...). */
  metadata?: Record<string, unknown>;
  /** True when `text` was cut to fit a bound. */
  truncated?: boolean;
  /** Text length before truncation, when known. */
  fullTextLength?: number;
}

export interface SourceAttempt {
  backend: string;
  outcome: 'ok' | 'no_results' | 'cached' | SourceErrorCode;
  requests?: number;
  ms?: number;
}

export interface SourceMeta {
  /** Items the source advertised but could not read. */
  failed: Array<{ input: string; platform?: SourcePlatform; code: SourceErrorCode; message: string }>;
  /** Items dropped because the source did not match the request. */
  rejected: Array<{ url: string; reason: 'blocked_page' | 'url_mismatch' }>;
  truncated: 'request_cap' | 'item_cap' | 'content_cap' | null;
  notes: string[];
  attempts: SourceAttempt[];
  cacheHits: number;
}

export interface SourceEnvelope {
  ok: boolean;
  platform: SourcePlatform;
  action: string;
  input: Record<string, unknown>;
  backend: string;
  items: SourceItem[];
  meta: SourceMeta;
  error: SourceError | null;
  warning?: string;
}

export interface SourceSearchOptions {
  query: string;
  /** Subreddit for Reddit keyword search; the public archive needs a scope. */
  subreddit?: string;
  /** Inclusive lower bound, `YYYY-MM-DD`. */
  since?: string;
  /** Exclusive upper bound, `YYYY-MM-DD`. */
  until?: string;
  sort?: 'relevance' | 'date' | 'top' | 'new' | 'comments';
  limit?: number;
  /** Two-letter App Store storefront. */
  country?: string;
  signal?: AbortSignal;
}

export interface SourceReadOptions {
  /** Number of comments/replies to include with a thread. */
  comments?: number;
  /** Character cap per item's text in the returned item (the full text is not retained). */
  maxChars?: number;
  /** Two-letter App Store storefront. */
  country?: string;
  signal?: AbortSignal;
}

export interface SourceChannel {
  platform: SourcePlatform;
  label: string;
  /** Backend named in attempts and user-facing notes. */
  backend: string;
  /** Whether this channel can discover items from a keyword query. */
  searchable: boolean;
  search?(options: SourceSearchOptions): Promise<SourceEnvelope>;
  read(uris: string[], options?: SourceReadOptions): Promise<SourceEnvelope>;
}

/**
 * One platform's outcome inside a multi-source operation. A failure here never
 * fails the operation; it is carried to the model as missing information.
 */
export interface PlatformOutcome {
  platform: SourcePlatform;
  action: 'search' | 'read';
  ok: boolean;
  items: number;
  error?: SourceError;
  notes: string[];
  ms: number;
}

export interface MultiSourceSearchResult {
  query: string;
  items: SourceItem[];
  outcomes: PlatformOutcome[];
  warnings: string[];
  duplicates: number;
  cacheHits: number;
  truncated: boolean;
  ms: number;
}

export interface MultiSourceReadResult {
  items: SourceItem[];
  outcomes: PlatformOutcome[];
  failed: SourceMeta['failed'];
  rejected: SourceMeta['rejected'];
  warnings: string[];
  duplicates: number;
  cacheHits: number;
  truncated: boolean;
  ms: number;
}

/**
 * The coordinated multi-source bundle: what was discovered, what was actually
 * retrieved, what failed, and a per-source preview. Full text is not carried
 * for every source — the model pages through it with `source_read`.
 */
export interface SourceResearchBundle {
  query: string;
  platforms: SourcePlatform[];
  items: SourceItem[];
  /** Per-source metadata plus a bounded excerpt, in retrieval order. */
  sources: Array<{
    id: string;
    platform: SourcePlatform;
    url: string;
    title?: string;
    author?: string;
    publishedAt?: string;
    kind: SourceItemKind;
    engagement?: Record<string, number>;
    chars: number;
    excerpt: string;
    comments?: number;
  }>;
  failed: SourceMeta['failed'];
  outcomes: PlatformOutcome[];
  warnings: string[];
  counts: {
    discovered: number;
    retrieved: number;
    failed: number;
    duplicates: number;
  };
  truncated: boolean;
  cacheHits: number;
  ms: number;
}
