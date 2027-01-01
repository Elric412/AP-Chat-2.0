/**
 * Source failure classification and aggregator-wrapper detection.
 *
 * A blocked URL is information: which failure happened decides whether another
 * source can answer, while robots.txt and SSRF policy stay absolute.
 */

export type SourceFailureKind =
  | 'robots_exclusion'
  | 'http_401_403'
  | 'http_429'
  | 'http_5xx'
  | 'timeout'
  | 'dns_failure'
  | 'js_required'
  | 'empty_results'
  | 'provider_unavailable'
  | 'ssrf_refused'
  | 'not_found'
  | 'paywall'
  | 'unsupported_type'
  | 'cors_blocked'
  | 'invalid_request'
  | 'other';

export function classifySourceFailure(
  code: string,
  message: string,
  status?: number,
): SourceFailureKind {
  const text = (message ?? '').toLowerCase();
  const http = status ?? Number(/\b(?:http|status)\s*[:=]?\s*(\d{3})\b/i.exec(message ?? '')?.[1] ?? NaN);

  if (code === 'blocked_by_policy') {
    if (/\brobots\b/.test(text)) return 'robots_exclusion';
    if (/(?:private|loopback|address|ssrf|network policy|link-local|metadata|scheme|port)/.test(text)) return 'ssrf_refused';
    if (http === 401 || http === 403 || /refused the request|requires a login|forbidden/.test(text)) return 'http_401_403';
    return 'ssrf_refused';
  }
  if (code === 'rate_limited' || http === 429) return 'http_429';
  if (code === 'timeout') return 'timeout';
  if (code === 'js_required') return 'js_required';
  if (code === 'not_found') return 'not_found';
  if (code === 'paywall') return 'paywall';
  if (code === 'unsupported_type') return 'unsupported_type';
  if (code === 'cors_blocked') return 'cors_blocked';
  if (code === 'transport_unavailable') return 'provider_unavailable';
  if (code === 'invalid_request') return 'invalid_request';
  if (http >= 500 && http <= 599) return 'http_5xx';
  if (http === 401 || http === 403) return 'http_401_403';
  if (code === 'network') {
    if (/\b(?:enotfound|eai_again|dns|name_not_resolved|getaddrinfo)\b/.test(text)) return 'dns_failure';
    if (/\b(?:timed?\s*out|timeout|aborted|stalled)\b/.test(text)) return 'timeout';
    if (/\b(?:5\d\d|server error)\b/.test(text)) return 'http_5xx';
    return 'other';
  }
  return 'other';
}

const FAILURE_LABELS: Record<SourceFailureKind, string> = {
  robots_exclusion: 'robots.txt exclusion',
  http_401_403: 'HTTP 401/403 (login or access refused)',
  http_429: 'HTTP 429 (rate limited)',
  http_5xx: 'HTTP 5xx (server error)',
  timeout: 'timeout',
  dns_failure: 'DNS failure',
  js_required: 'JavaScript-rendered content',
  empty_results: 'empty search results',
  provider_unavailable: 'provider unavailable',
  ssrf_refused: 'URL refused by network safety policy',
  not_found: 'page not found',
  paywall: 'payment wall',
  unsupported_type: 'unsupported content type',
  cors_blocked: 'cross-origin block',
  invalid_request: 'invalid request',
  other: 'network failure',
};

export function describeSourceFailure(kind: SourceFailureKind): string {
  return FAILURE_LABELS[kind];
}

/**
 * Aggregator wrapper URLs redirect to a publisher article through an
 * identifier that usually cannot be fetched directly (Google News RSS links,
 * search click-through redirects). Only wrappers match here: ordinary
 * publisher URLs are never treated as aggregators.
 */
export function isAggregatorWrapperUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.toLowerCase();
    if (host === 'news.google.com' || host === 'news.google.co.uk') {
      return path.startsWith('/rss/articles') || path.startsWith('/articles/');
    }
    if (host === 'google.com' || /^google\.[a-z.]+$/.test(host)) {
      return path === '/url' || path.startsWith('/amp/');
    }
    if (host === 'bing.com' || host.endsWith('.bing.com')) {
      return path.startsWith('/news/apiclick') || path.startsWith('/ck/');
    }
    if (host === 'search.yahoo.com') {
      return path.startsWith('/rk=') || path.startsWith('/search') && parsed.searchParams.has('url');
    }
    return false;
  } catch {
    return false;
  }
}
