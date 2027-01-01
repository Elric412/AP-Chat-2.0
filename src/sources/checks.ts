/**
 * Platform detection and content screening.
 *
 * Ported from `rsrc/checks.py` and the URL parsers of the channel modules:
 * a login wall, a block page or a wrong post is an error, never a result.
 * Requests to these platforms are always public and unauthenticated.
 */

import type { SourcePlatform } from './types';

const BLOCK_MARKERS = [
  "you've been blocked by network security",
  'you’ve been blocked by network security',
  'log in to continue',
  'sign in to continue',
  'please log in',
  'just a moment...',
  'checking your browser',
  'attention required! | cloudflare',
  'access denied',
  'verify you are human',
  'are you a robot',
  'whoa there, pardner',
] as const;

const TEXT_WINDOW = 2_000;

const REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'np.reddit.com',
  'm.reddit.com',
  'sh.reddit.com',
  'redd.it',
]);

const X_HOSTS = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);

/** Platform for a URL, or null when ap-chat has no direct channel for it. */
export function detectPlatform(url: string): SourcePlatform | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (REDDIT_HOSTS.has(host)) return 'reddit';
  if (X_HOSTS.has(host)) return 'x';
  if (host === 'news.ycombinator.com') return 'hackernews';
  if (host === 'apps.apple.com') return 'appstore';
  return null;
}

export function isBlockPage(title: string | undefined, text: string | undefined): boolean {
  const haystack = `${title ?? ''}\n${(text ?? '').slice(0, TEXT_WINDOW)}`.toLowerCase();
  return BLOCK_MARKERS.some((marker) => haystack.includes(marker));
}

export interface ScreenResult {
  reason: 'blocked_page' | 'url_mismatch';
  url?: string;
}

/**
 * Screen a single read. Returns null when the record is the requested one.
 * `caseInsensitive` is for platforms whose ids are case-preserving.
 */
export function screenRead(
  item: { id?: string; url?: string; text?: string; title?: string },
  requestedId: string | null | undefined,
  options: { caseInsensitive?: boolean } = {},
): ScreenResult | null {
  if (isBlockPage(item.title, item.text)) {
    return { reason: 'blocked_page', ...(item.url ? { url: item.url } : {}) };
  }
  const returned = item.id == null ? '' : String(item.id);
  let requested = requestedId == null ? '' : String(requestedId);
  let normalisedReturned = returned;
  if (options.caseInsensitive) {
    normalisedReturned = returned.toLocaleLowerCase();
    requested = requested.toLocaleLowerCase();
  }
  if (normalisedReturned !== requested) {
    return { reason: 'url_mismatch', ...(item.url ? { url: item.url } : {}) };
  }
  return null;
}

const REDDIT_POST = /^(?:https?:\/\/)?(?:(?:www|old|new|np|m|sh)\.)?reddit\.com\/(?:r|u|user)\/[^/]+\/comments\/([a-z0-9]+)(?:\/[^/?#]+(?:\/([a-z0-9]+))?)?/i;
const REDDIT_BARE = /^(?:t3_)?([a-z0-9]{4,12})$/i;
const REDDIT_ID = /^[a-z0-9]+$/;

export interface RedditTarget {
  postId: string;
  commentId?: string;
  /** True when the URL was a share link whose target is unknown. */
  share?: boolean;
}

export function parseRedditTarget(value: string): RedditTarget | null {
  const trimmed = value.trim();
  const short = /^https?:\/\/redd\.it\/([a-z0-9]+)\/?$/i.exec(trimmed);
  if (short) return { postId: short[1].toLowerCase() };
  const match = REDDIT_POST.exec(trimmed);
  if (match) {
    return {
      postId: match[1].toLowerCase(),
      ...(match[2] ? { commentId: match[2].toLowerCase() } : {}),
    };
  }
  const bare = REDDIT_BARE.exec(trimmed);
  if (bare && REDDIT_ID.test(bare[1])) return { postId: bare[1].toLowerCase() };
  if (/reddit\.com\/.*\/s\/[A-Za-z0-9]+/.test(trimmed)) return { postId: '', share: true };
  return null;
}

const HN_ITEM = /^(\d{1,15})$/;
const HN_URL = /^https?:\/\/news\.ycombinator\.com\/item\?id=(\d{1,15})(?:&.*)?$/;

export function parseHackerNewsId(value: string): string | null {
  const trimmed = value.trim();
  if (HN_ITEM.test(trimmed)) return String(Number(trimmed));
  const match = HN_URL.exec(trimmed);
  return match ? String(Number(match[1])) : null;
}

const X_POST = /(?<![\w-])(?:x|twitter)\.com\/(?:[^/?#]+\/status(?:es)?|i\/web\/status)\/(\d{2,20})(?=[/?#]|$)/i;
const X_BARE = /^\d{2,20}$/;
const X_HANDLE = /^(?:(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/)?@?([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/i;

const X_RESERVED = new Set([
  'i',
  'home',
  'explore',
  'search',
  'settings',
  'notifications',
  'messages',
  'hashtag',
  'intent',
  'share',
  'compose',
  'login',
  'signup',
  'tos',
  'privacy',
]);

export function parseXPostId(value: string): string | null {
  const trimmed = value.trim();
  const match = X_POST.exec(trimmed);
  if (match) return match[1];
  return X_BARE.test(trimmed) ? trimmed : null;
}

export function parseXHandle(value: string): string | null {
  const match = X_HANDLE.exec(value.trim());
  if (!match) return null;
  return X_RESERVED.has(match[1].toLowerCase()) ? null : match[1];
}

const APP_STORE = /\/app\/(?:[^/]+\/)?id(\d+)/;

export function parseAppStoreId(value: string): string | null {
  const trimmed = value.trim();
  if (/^\d{6,12}$/.test(trimmed)) return trimmed;
  const match = APP_STORE.exec(trimmed);
  return match ? match[1] : null;
}

/** X snowflake ids encode their creation time; a future id cannot be a real post. */
export function isFutureXPost(id: string): boolean {
  if (!/^\d+$/.test(id)) return false;
  const timestampMs = (Number(BigInt(id) >> 22n)) + 1_288_834_974_657;
  return timestampMs > Date.now() + 86_400_000;
}

/** Reddit's `2026-11-05T17:34:19.282000+0000` as `2026-11-05T17:34:19Z`. */
export function redditUtc(stamp: unknown): string | undefined {
  if (typeof stamp !== 'string' || !stamp) return undefined;
  const normalised = stamp.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const parsed = Date.parse(normalised);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
}

export function isoFromUnixSeconds(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const parsed = new Date(value * 1000);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
}

export function isoFromUnixMs(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
}
