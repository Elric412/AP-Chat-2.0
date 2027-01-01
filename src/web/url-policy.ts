/**
 * URL policy: canonicalization, network safety, trust tiers, provenance.
 *
 * The fetcher runs inside the user's trusted origin (and on the run server),
 * so an attacker-chosen URL is an SSRF primitive. Every URL is checked before
 * it is fetched and the final URL is re-checked after redirects.
 *
 * Provenance is the other half: `web_open` may only reach a URL that came from
 * the user's message, a search result, or a page already fetched. A model that
 * was tricked into constructing `attacker.tld/?q=<secret>` therefore cannot
 * exfiltrate anything through the fetcher.
 */

import type { TrustTier } from './types';

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'fbclid', 'gclid', 'gclsrc', 'msclkid', 'dclid', 'yclid', 'twclid',
  'mc_cid', 'mc_eid', 'igshid', 'ref_src', 'ref_url', 'spm', 'si',
  'mkt_tok', 'trk', '_hsenc', '_hsmi', 'vero_id',
]);

export interface UrlPolicyResult {
  ok: boolean;
  reason?: string;
}

/**
 * Canonical form used as a cache key and for provenance comparison.
 * Returns null for anything that is not a usable http(s) URL.
 */
export function normalizeUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  // Accept a bare host (`example.com/a`) from user text and model arguments.
  // The scheme test requires `://`: `example.com:8080/a` is a bare host with a
  // port, but `^[a-z][a-z0-9+.-]*:` also matches `example.com:`, which made the
  // whole URL parse as a non-http scheme and be rejected.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    if (!/^[\w.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(raw)) return null;
    raw = `https://${raw}`;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;

  url.hash = '';
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) {
    url.port = '';
  }

  const keep: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (!TRACKING_PARAMS.has(key.toLowerCase()) && !key.toLowerCase().startsWith('utm_')) {
      keep.push([key, value]);
    }
  });
  keep.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const params = new URLSearchParams();
  for (const [key, value] of keep) params.append(key, value);
  url.search = params.toString();

  if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
    url.pathname = url.pathname.replace(/\/+$/, '');
  }
  return url.toString();
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

function ipv4IsPrivate(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b] = octets;

  return (
    a === 0 || // "this" network
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local incl. cloud metadata 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0) || // IETF protocol assignments
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast + reserved
  );
}

/** Expand an IPv6 literal into its eight 16-bit groups, or null. */
function expandIpv6(value: string): number[] | null {
  const address = value.split('%')[0]!.toLowerCase();
  if (!/^[0-9a-f:.]+$/.test(address)) return null;
  const parts = address.split('::');
  if (parts.length > 2) return null;
  const split = (segment: string): string[] => (segment.length === 0 ? [] : segment.split(':'));
  let head = split(parts[0]!);
  let tail = parts.length === 2 ? split(parts[1]!) : [];

  // A trailing dotted quad is two 16-bit groups.
  const last = tail.length > 0 ? tail[tail.length - 1]! : head[head.length - 1] ?? '';
  if (last.includes('.')) {
    const octets = last.split('.');
    if (octets.length !== 4 || octets.some((octet) => !/^\d{1,3}$/.test(octet) || Number(octet) > 255)) {
      return null;
    }
    const groups = [
      ((Number(octets[0]) << 8) | Number(octets[1])).toString(16),
      ((Number(octets[2]) << 8) | Number(octets[3])).toString(16),
    ];
    if (tail.length > 0) tail = [...tail.slice(0, -1), ...groups];
    else head = [...head.slice(0, -1), ...groups];
  }

  const missing = 8 - (head.length + tail.length);
  if (parts.length === 1 ? missing !== 0 : missing < 1) return null;
  const merged = [...head, ...new Array<string>(Math.max(0, missing)).fill('0'), ...tail];
  const groups: number[] = [];
  for (const group of merged) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    groups.push(Number.parseInt(group, 16));
  }
  return groups.length === 8 ? groups : null;
}

/**
 * The IPv4 address embedded in an IPv6 address, if it embeds one.
 *
 * `new URL()` canonicalises `[::ffff:127.0.0.1]` to the hex form
 * `[::ffff:7f00:1]`, so matching only the dotted spelling let a loopback
 * address pass this check. Both the IPv4-mapped prefix (`::ffff:0:0/96`) and
 * the deprecated IPv4-compatible form (`::/96`) are resolved here.
 */
export function embeddedIpv4(host: string): string | null {
  const groups = expandIpv6(host.replace(/^\[|\]$/g, ''));
  if (!groups) return null;
  const prefixZero = groups.slice(0, 5).every((group) => group === 0);
  const mapped = prefixZero && groups[5] === 0xffff;
  const compatible = prefixZero && groups[5] === 0;
  if ((!mapped && !compatible) || (groups[6] === 0 && groups[7] === 0)) return null;
  return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
}

function ipv6IsPrivate(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (value === '::' || value === '::1') return true;
  // IPv4-mapped and IPv4-compatible addresses are checked against the v4 rules.
  const embedded = embeddedIpv4(value);
  if (embedded) return ipv4IsPrivate(embedded);
  return (
    value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb') || // link-local
    value.startsWith('fc') || value.startsWith('fd') // unique local
  );
}

const BLOCKED_HOSTS = new Set([
  'localhost', 'localhost.localdomain', 'metadata', 'metadata.google.internal',
  'instance-data', 'host.docker.internal', 'gateway.docker.internal',
  'kubernetes.default', 'kubernetes.default.svc',
]);

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.svc', '.cluster.local'];

/**
 * Network-safety check. Does not perform DNS resolution (the browser cannot),
 * so it blocks literal private addresses and known internal names. The server
 * surface additionally re-checks the final URL after redirects.
 */
export function checkUrlSafety(url: string): UrlPolicyResult {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'Not a valid absolute URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Scheme "${parsed.protocol}" is not allowed; use http or https.` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs carrying credentials are refused.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === '.') return { ok: false, reason: 'URL has no host.' };
  if (BLOCKED_HOSTS.has(host)) return { ok: false, reason: `Host "${host}" is internal and cannot be fetched.` };
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: `Host "${host}" resolves to a private network name.` };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && ipv4IsPrivate(host)) {
    return { ok: false, reason: `Address "${host}" is in a private or reserved range.` };
  }
  if (host.includes(':') && ipv6IsPrivate(host)) {
    return { ok: false, reason: `Address "${host}" is in a private or reserved range.` };
  }
  return { ok: true };
}

/** Absolute http(s) links inside a markdown document, canonicalized. */
export function extractLinks(markdown: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const normalized = normalizeUrl(match[1]);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      found.push(normalized);
      if (found.length >= 400) break;
    }
  }
  return found;
}

/** URLs a user explicitly typed. Only explicit/protocol-relative forms count. */
export function extractUserUrls(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /\b(?:https?:\/\/|www\.)[^\s<>"'`)\]]+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const normalized = normalizeUrl(match[0]);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      found.push(normalized);
    }
  }
  return found;
}

export type ProvenanceOrigin = 'user' | 'search' | 'document';

/**
 * The set of URLs this run may open. Bounded, because a long run can touch
 * thousands of links and an unbounded set is a memory leak with no benefit.
 */
export class ProvenanceRegistry {
  private entries = new Map<string, ProvenanceOrigin>();
  private readonly maxEntries: number;

  constructor(maxEntries = 600) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  add(url: string, origin: ProvenanceOrigin): string | null {
    const normalized = normalizeUrl(url);
    if (!normalized) return null;
    if (!this.entries.has(normalized)) {
      // Search results and user URLs are the seeds a run may open. One page can
      // contribute hundreds of outbound document links, so evict a document
      // link first; otherwise a link flood pushes the search results out and
      // pages the run just discovered are refused as "unknown".
      if (this.entries.size >= this.maxEntries) {
        let oldestDocument: string | undefined;
        for (const [candidate, candidateOrigin] of this.entries) {
          if (candidateOrigin === 'document') {
            oldestDocument = candidate;
            break;
          }
        }
        const evict = oldestDocument ?? this.entries.keys().next().value;
        if (evict !== undefined) this.entries.delete(evict);
      }
      this.entries.set(normalized, origin);
    }
    return normalized;
  }

  addAll(urls: readonly string[], origin: ProvenanceOrigin): void {
    for (const url of urls) this.add(url, origin);
  }

  has(url: string): boolean {
    const normalized = normalizeUrl(url);
    return normalized !== null && this.entries.has(normalized);
  }

  originOf(url: string): ProvenanceOrigin | undefined {
    const normalized = normalizeUrl(url);
    return normalized ? this.entries.get(normalized) : undefined;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Trust tier from the domain alone. Deliberately conservative: this is a hint
 * for ranking and for telling the user where a fact came from, not a verdict.
 */
export function trustTierFor(url: string): TrustTier {
  const host = domainOf(url);
  if (!host) return 'low';
  if (/(^|\.)(gov|mil)$/.test(host) || host.endsWith('.gov.uk') || host.endsWith('.europa.eu')) return 'official';
  if (host === 'iana.org' || host === 'www.iana.org' || host === 'un.org' || host === 'who.int') return 'official';
  if (/(^|\.)edu$/.test(host) || host.endsWith('.edu.au') || host.endsWith('.ac.uk')) return 'primary';
  if (
    host === 'arxiv.org' || host === 'doi.org' || host === 'pubmed.ncbi.nlm.nih.gov' ||
    host === 'nature.com' || host === 'science.org' || host === 'acm.org' || host === 'ieee.org' ||
    host === 'github.com' || host === 'docs.python.org' || host.endsWith('.readthedocs.io')
  ) {
    return 'primary';
  }
  if (
    host === 'wikipedia.org' || host.endsWith('.wikipedia.org') ||
    host === 'reuters.com' || host === 'apnews.com' || host === 'bbc.com' || host === 'bbc.co.uk' ||
    host === 'nytimes.com' || host === 'theguardian.com' || host === 'ft.com' ||
    host === 'developer.mozilla.org' || host === 'microsoft.com' || host.endsWith('.microsoft.com') ||
    host === 'openai.com' || host.endsWith('.openai.com') || host === 'anthropic.com' || host.endsWith('.anthropic.com')
  ) {
    return 'reputable';
  }
  return 'unknown';
}

export function volatilityFor(url: string, publishedAt?: string): 'realtime' | 'news' | 'reference' | 'static' {
  const host = domainOf(url);
  if (
    host === 'reuters.com' || host === 'apnews.com' || host === 'bbc.com' || host === 'bbc.co.uk' ||
    host === 'nytimes.com' || host === 'theguardian.com' || host === 'ft.com' ||
    host === 'techcrunch.com' || host === 'theverge.com' || host === 'arstechnica.com'
  ) {
    return 'news';
  }
  if (host.endsWith('.gov') || host.endsWith('.edu') || host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) {
    return 'reference';
  }
  if (publishedAt) {
    const age = Date.now() - Date.parse(publishedAt);
    if (Number.isFinite(age) && age < 1000 * 60 * 60 * 48) return 'news';
  }
  return 'reference';
}
