/**
 * SSRF-hardened page fetcher for the server proxy.
 *
 * The browser fetcher cannot read cross-origin pages; this one can, so it is
 * also the one an attacker would aim at. Every guarantee here is enforced
 * around the socket, not around the URL string:
 *
 *  - only http/https, no credentials in the URL, port allowlist;
 *  - DNS is resolved here, every answer is classified, and the socket is
 *    pinned to the vetted address while Host/SNI keep the original name, so a
 *    second lookup (DNS rebinding) cannot redirect the connection;
 *  - redirects are followed manually, at most five, re-validating each hop;
 *  - the body is streamed with a hard byte cap and a total deadline;
 *  - only text-ish types and PDFs are accepted;
 *  - robots.txt is fetched, cached and honored;
 *  - per-host politeness, a global concurrency cap and a per-user quota;
 *  - a short LRU cache with conditional revalidation.
 *
 * Test seams are constructor injection only (`SafeFetchDeps`). Nothing here
 * reads an env var or a runtime setting that could disable the address policy.
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';
import zlib from 'node:zlib';
import type { WebErrorCode } from '../../web/types';
import type { FetchOutcome, FetchRequest, RawPage } from '../../web/fetcher';
import { extractPdfText, isPdfBytes } from '../../web/pdf';
import { checkUrlSafety, embeddedIpv4, normalizeUrl } from '../../web/url-policy';

export const SAFE_FETCH_USER_AGENT = 'BYOKChatBot/1.0 (+web tool; respects robots.txt)';

const DEFAULT_MAX_BYTES = 2_000_000;
const HARD_MAX_BYTES = 5_000_000;
const CONNECT_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const ROBOTS_TTL_MS = 60 * 60_000;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 100;
const MAX_CONCURRENCY = 8;

export interface DnsAnswer {
  address: string;
  family: number;
}

export interface SafeFetchDeps {
  /** Injected in tests; defaults to `dns.lookup(host, { all: true })`. */
  lookup?: (hostname: string) => Promise<DnsAnswer[]>;
  /** Injected in tests so a local server can stand in for a public host. */
  isBlockedAddress?: (address: string) => boolean;
  now?: () => number;
  /** Skip the robots check (used only by the robots fetch itself). */
  skipRobots?: boolean;
  /** Test seam: a local server listens on an ephemeral port. */
  allowedPorts?: ReadonlySet<number>;
}

export interface SafeFetchPage extends RawPage {
  redirects: number;
  fetchedAt: number;
}

export type SafeFetchOutcome =
  | { ok: true; page: SafeFetchPage }
  | { ok: false; code: WebErrorCode; message: string; status?: number };

// ─── Address policy ───────────────────────────────────────────────────

function ipv4Octets(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
  return octets;
}

function isBlockedIpv4(address: string): boolean {
  const octets = ipv4Octets(address);
  if (!octets) return true; // fail closed on a value we could not classify
  const [a, b, c] = octets;
  if (a === 0) return true; // "this network"
  if (a === 10) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // special-purpose
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // documentation
  if (a === 203 && b === 0 && c === 113) return true; // documentation
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function isBlockedIpv6(address: string): boolean {
  // Handles both `::ffff:127.0.0.1` and the canonical hex form `::ffff:7f00:1`
  // that the URL parser produces.
  const mapped = embeddedIpv4(address);
  if (mapped) return isBlockedIpv4(mapped);
  const lower = address.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique-local
  if (/^fe[89ab]/.test(lower)) return true; // link-local fe80::/10
  if (lower.startsWith('ff')) return true; // multicast
  if (lower.startsWith('2001:db8')) return true; // documentation
  return false;
}

export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true; // not an IP at all: never treat "unknown" as safe
}

/** Reject hosts whose numeric form the URL parser did not canonicalise. */
function isSuspiciousHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) return false;
  if (/^\d+$/.test(host)) return true; // decimal integer form
  if (/^0x[0-9a-f]+$/i.test(host)) return true; // hex form
  if (/^[0-9.]+$/.test(host)) return true; // dotted numeric that is not an IP
  return false;
}

// ─── Politeness: concurrency, per-host spacing, per-user quota ─────────

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.queue.shift()?.();
    }
  }
}

const globalSemaphore = new Semaphore(MAX_CONCURRENCY);
// Both maps are keyed by caller-controlled strings (host names, tenant ids), so
// neither may grow for the lifetime of the process.
const MAX_TRACKED_HOSTS = 5_000;
const hostLastRequest = new Map<string, number>();
const HOST_MIN_INTERVAL_MS = 400;

async function waitForHost(host: string, now: () => number): Promise<void> {
  const last = hostLastRequest.get(host);
  if (last !== undefined) {
    const wait = HOST_MIN_INTERVAL_MS - (now() - last);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  if (!hostLastRequest.has(host) && hostLastRequest.size >= MAX_TRACKED_HOSTS) {
    const oldest = hostLastRequest.keys().next();
    if (!oldest.done) hostLastRequest.delete(oldest.value);
  }
  hostLastRequest.set(host, now());
}

const MAX_QUOTA_TENANTS = 5_000;
const userFetchLog = new Map<string, number[]>();
const USER_WINDOW_MS = 60_000;
export const USER_FETCH_LIMIT = 30;

/** Per-tenant quota for the proxy. Returns false when the caller is over it. */
export function consumeUserFetchQuota(userId: string, now = Date.now()): boolean {
  const since = now - USER_WINDOW_MS;
  const entries = (userFetchLog.get(userId) ?? []).filter((at) => at > since);
  if (entries.length >= USER_FETCH_LIMIT) {
    userFetchLog.set(userId, entries);
    return false;
  }
  entries.push(now);
  if (!userFetchLog.has(userId) && userFetchLog.size >= MAX_QUOTA_TENANTS) {
    const oldest = userFetchLog.keys().next();
    if (!oldest.done) userFetchLog.delete(oldest.value);
  }
  userFetchLog.set(userId, entries);
  return true;
}

// ─── Cache ────────────────────────────────────────────────────────────

interface CacheEntry {
  page: SafeFetchPage;
  storedAt: number;
}
const pageCache = new Map<string, CacheEntry>();

function cacheGet(key: string, now: number): CacheEntry | undefined {
  const entry = pageCache.get(key);
  if (!entry) return undefined;
  if (now - entry.storedAt > CACHE_TTL_MS) {
    pageCache.delete(key);
    return undefined;
  }
  pageCache.delete(key);
  pageCache.set(key, entry); // touch LRU
  return entry;
}

function cacheSet(key: string, page: SafeFetchPage, now: number): void {
  if (pageCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = pageCache.keys().next();
    if (!oldest.done) pageCache.delete(oldest.value);
  }
  pageCache.set(key, { page, storedAt: now });
}

// ─── robots.txt ───────────────────────────────────────────────────────

interface RobotsRules {
  disallow: string[];
  allow: string[];
}
interface RobotsEntry {
  rules: RobotsRules;
  fetchedAt: number;
  /** RFC 9309 "unreachable": cached so we do not retry (and re-connect) 1:1. */
  unreachable?: boolean;
}
const MAX_ROBOTS_ENTRIES = 500;
const robotsCache = new Map<string, RobotsEntry>();

function rememberRobots(origin: string, entry: RobotsEntry): void {
  if (!robotsCache.has(origin) && robotsCache.size >= MAX_ROBOTS_ENTRIES) {
    const oldest = robotsCache.keys().next();
    if (!oldest.done) robotsCache.delete(oldest.value);
  }
  robotsCache.set(origin, entry);
}

/** Longest-match wins; `*` and `$` are the only wildcards we honor. */
export function parseRobots(body: string, agent = SAFE_FETCH_USER_AGENT): RobotsRules {
  const productToken = agent.split('/')[0].toLowerCase();
  const groups: Array<{ agents: string[]; rules: RobotsRules }> = [];
  let current: { agents: string[]; rules: RobotsRules } | null = null;
  let expectingAgent = false;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(':');
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(':').trim();
    if (key === 'user-agent') {
      if (!expectingAgent) {
        current = { agents: [], rules: { disallow: [], allow: [] } };
        groups.push(current);
      }
      current?.agents.push(value.toLowerCase());
      expectingAgent = true;
      continue;
    }
    expectingAgent = false;
    if (!current) continue;
    if (key === 'disallow' && value) current.rules.disallow.push(value);
    if (key === 'allow' && value) current.rules.allow.push(value);
  }

  const merged: RobotsRules = { disallow: [], allow: [] };
  for (const group of groups) {
    if (group.agents.some((agentName) => agentName === '*' || agentName === productToken)) {
      merged.disallow.push(...group.rules.disallow);
      merged.allow.push(...group.rules.allow);
    }
  }
  return merged;
}

function pathMatchesRule(path: string, rule: string): boolean {
  const pattern = rule
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\\\$$/, '$');
  try {
    return new RegExp(`^${pattern}`).test(path);
  } catch {
    return false;
  }
}

export function isPathAllowed(path: string, rules: RobotsRules): boolean {
  const matches = (list: string[]) => list.filter((rule) => rule && pathMatchesRule(path, rule));
  const disallowed = matches(rules.disallow);
  if (disallowed.length === 0) return true;
  const allowed = matches(rules.allow);
  const longest = (list: string[]) => list.reduce((max, rule) => Math.max(max, rule.length), 0);
  return longest(allowed) >= longest(disallowed);
}

// ─── HTTP plumbing ────────────────────────────────────────────────────

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bytes: Uint8Array;
  truncated: boolean;
}

function createDecompressor(encoding: string): zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null {
  switch (encoding.toLowerCase().trim()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    default:
      return null;
  }
}

function decompressBounded(
  buffer: Buffer,
  encoding: string,
  maxBytes: number,
  inputTruncated: boolean,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  const stream = createDecompressor(encoding);
  if (!stream || buffer.byteLength === 0) {
    return Promise.resolve({
      buffer: buffer.byteLength > maxBytes ? buffer.subarray(0, maxBytes) : buffer,
      truncated: buffer.byteLength > maxBytes,
    });
  }
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let done = false;

    const finish = (useRawFallback: boolean) => {
      if (done) return;
      done = true;
      stream.destroy();
      if (useRawFallback) {
        resolve({
          buffer: buffer.byteLength > maxBytes ? buffer.subarray(0, maxBytes) : buffer,
          truncated: buffer.byteLength > maxBytes,
        });
        return;
      }
      resolve({ buffer: Buffer.concat(out), truncated });
    };

    stream.on('data', (chunk: Buffer) => {
      if (done) return;
      const remaining = maxBytes - total;
      if (chunk.byteLength > remaining) {
        if (remaining > 0) out.push(chunk.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        finish(false);
        return;
      }
      out.push(chunk);
      total += chunk.byteLength;
    });
    stream.on('end', () => finish(false));
    // Fall back to raw bytes only when no decoded prefix exists and input was intact (lying Content-Encoding).
    stream.on('error', () => {
      if (total > 0) {
        finish(false);
      } else if (inputTruncated) {
        done = true;
        stream.destroy();
        resolve({ buffer: Buffer.alloc(0), truncated: true });
      } else {
        finish(true);
      }
    });
    stream.end(buffer);
  });
}

function pinLookup(address: string, family: number) {
  return (
    _hostname: string,
    options: unknown,
    callback: (err: NodeJS.ErrnoException | null, value: unknown, family?: number) => void,
  ): void => {
    const wantsAll = Boolean((options as { all?: boolean } | undefined)?.all);
    if (wantsAll) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function requestOnce(
  url: URL,
  address: string,
  family: number,
  options: {
    headers: Record<string, string>;
    deadline: number;
    maxBytes: number;
    signal?: AbortSignal;
  },
): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    let phase: 'pending' | 'timed_out' | 'settled' = 'pending';

    const req = transport.request(
      {
        hostname: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: options.headers,
        // Connect to the address we vetted, never to a fresh resolution.
        lookup: pinLookup(address, family) as never,
        // Keep the name for TLS SNI and certificate verification.
        ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        const encoding = String(res.headers['content-encoding'] ?? '');
        const cap = options.maxBytes;

        res.on('data', (chunk: Buffer) => {
          if (truncated) {
            res.destroy();
            return;
          }
          total += chunk.byteLength;
          if (total > cap) {
            chunks.push(chunk.subarray(0, Math.max(0, cap - (total - chunk.byteLength))));
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });

        const finish = () => {
          if (phase === 'settled') return;
          phase = 'settled';
          const raw = Buffer.concat(chunks);
          void decompressBounded(raw, encoding, options.maxBytes, truncated).then((decoded) => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              bytes: new Uint8Array(decoded.buffer),
              truncated: truncated || decoded.truncated,
            });
          });
        };

        res.on('end', finish);
        res.on('close', finish);
        res.on('error', (error) => {
          if (phase !== 'settled') {
            phase = 'settled';
            reject(error);
          }
        });
      },
    );

    const timer = setTimeout(() => {
      if (phase !== 'pending') return;
      phase = 'timed_out';
      req.destroy(new Error('timeout'));
    }, Math.max(1, options.deadline - Date.now()));

    const onAbort = () => req.destroy(new Error('aborted'));
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (phase === 'settled') return;
      const wasTimedOut = phase === 'timed_out';
      phase = 'settled';
      if (wasTimedOut) reject(new Error('timeout'));
      else reject(error);
    });

    req.on('close', () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    });

    req.end();
  });
}

function classifyStatus(status: number): { code: WebErrorCode; message: string } {
  if (status === 401 || status === 403) {
    return { code: 'blocked_by_policy', message: `The site refused the request (HTTP ${status}).` };
  }
  if (status === 402) return { code: 'paywall', message: 'The page is behind a payment wall (HTTP 402).' };
  if (status === 404 || status === 410) return { code: 'not_found', message: `The page no longer exists (HTTP ${status}).` };
  if (status === 429) return { code: 'rate_limited', message: 'The site is rate-limiting requests (HTTP 429).' };
  if (status >= 500) return { code: 'network', message: `The site returned a server error (HTTP ${status}).` };
  return { code: 'network', message: `The request failed (HTTP ${status}).` };
}

const TEXTUAL_TYPES = [
  'text/html',
  'application/xhtml',
  'text/plain',
  'text/markdown',
  'text/xml',
  'application/xml',
  'application/rss',
  'application/atom',
  'application/json',
];

function isTextual(contentType: string): boolean {
  const type = contentType.toLowerCase().split(';')[0].trim();
  if (!type) return true; // many servers omit it; the body sniff decides
  return TEXTUAL_TYPES.some((allowed) => type === allowed || type.startsWith(`${allowed}+`));
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? 'utf-8';
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

// ─── robots lookup ────────────────────────────────────────────────────

async function robotsFor(
  url: URL,
  deps: Required<Pick<SafeFetchDeps, 'now'>> & SafeFetchDeps,
  signal?: AbortSignal,
): Promise<RobotsRules | null> {
  const origin = `${url.protocol}//${url.host}`;
  const now = deps.now();
  const cached = robotsCache.get(origin);
  if (cached && now - cached.fetchedAt < ROBOTS_TTL_MS) {
    return cached.unreachable ? null : cached.rules;
  }

  const robotsUrl = `${origin}/robots.txt`;
  const outcome = await safeFetchPage(
    { url: robotsUrl, signal, maxBytes: 512_000, timeoutMs: 8_000 },
    { ...deps, skipRobots: true },
  );

  if (!outcome.ok) {
    // RFC 9309: 4xx means "no restrictions"; an unreachable or failing robots
    // endpoint means we must assume the whole host is off limits. The negative
    // result is cached too, so a host that is down costs one attempt per TTL
    // instead of one attempt per page.
    const unavailable = outcome.status !== undefined && outcome.status >= 400 && outcome.status < 500;
    const rules: RobotsRules = unavailable ? { disallow: [], allow: [] } : { disallow: ['/'], allow: [] };
    rememberRobots(origin, { rules, fetchedAt: now, ...(unavailable ? {} : { unreachable: true }) });
    return unavailable ? rules : null;
  }

  const rules = parseRobots(outcome.page.body);
  rememberRobots(origin, { rules, fetchedAt: now });
  return rules;
}

// ─── Entry point ──────────────────────────────────────────────────────

const defaultDeps: SafeFetchDeps = {
  lookup: async (hostname) => {
    const answers = await dns.lookup(hostname, { all: true, verbatim: true });
    return answers.map((answer) => ({ address: answer.address, family: answer.family }));
  },
  isBlockedAddress,
  now: () => Date.now(),
};

/**
 * Fetch one URL through the hardened server path.
 *
 * Returns the engine's `FetchOutcome` shape so it can replace the browser
 * fetcher for server-side callers without changing their contract.
 */
export async function safeFetchPage(
  request: FetchRequest,
  deps: SafeFetchDeps = {},
): Promise<SafeFetchOutcome> {
  const config = { ...defaultDeps, ...deps };
  const now = config.now ?? (() => Date.now());
  const blocked = config.isBlockedAddress ?? isBlockedAddress;
  const lookup = config.lookup ?? defaultDeps.lookup!;

  const normalized = normalizeUrl(request.url);
  if (!normalized) return { ok: false, code: 'invalid_request', message: 'Not a usable http(s) URL.' };

  const baseSafety = checkUrlSafety(normalized);
  if (!baseSafety.ok) {
    return { ok: false, code: 'blocked_by_policy', message: baseSafety.reason ?? 'URL refused by network policy.' };
  }

  let current = new URL(normalized);
  if (current.username || current.password) {
    return { ok: false, code: 'blocked_by_policy', message: 'URLs with embedded credentials are refused.' };
  }
  if (isSuspiciousHostname(current.hostname)) {
    return {
      ok: false,
      code: 'blocked_by_policy',
      message: `Host "${current.hostname}" is a non-canonical numeric address and is refused.`,
    };
  }

  const maxBytes = Math.min(HARD_MAX_BYTES, Math.max(1024, request.maxBytes ?? DEFAULT_MAX_BYTES));
  const deadline = now() + Math.min(TOTAL_TIMEOUT_MS, Math.max(1_000, request.timeoutMs ?? TOTAL_TIMEOUT_MS));

  const cacheKey = current.toString();
  const cached = cacheGet(cacheKey, now());
  if (cached && !request.etag && !request.lastModified) {
    return { ok: true, page: { ...cached.page, fetchedAt: now() } };
  }

  const headers: Record<string, string> = {
    Accept: request.acceptMarkdown === false
      ? 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5'
      : 'text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/json;q=0.8,text/plain;q=0.8,*/*;q=0.5',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'User-Agent': SAFE_FETCH_USER_AGENT,
  };
  if (request.etag) headers['If-None-Match'] = request.etag;
  if (request.lastModified) headers['If-Modified-Since'] = request.lastModified;

  let redirects = 0;
  const requestedUrl = normalized;

  for (;;) {
    const port = current.port ? Number(current.port) : current.protocol === 'https:' ? 443 : 80;
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      return { ok: false, code: 'blocked_by_policy', message: `Scheme "${current.protocol}" is not allowed.` };
    }
    if (!(config.allowedPorts ?? ALLOWED_PORTS).has(port)) {
      return { ok: false, code: 'blocked_by_policy', message: `Port ${port} is not allowed (80, 443, 8080, 8443 only).` };
    }

    if (!config.skipRobots) {
      const rules = await robotsFor(current, config as never, request.signal);
      if (rules === null) {
        return {
          ok: false,
          code: 'blocked_by_policy',
          message: 'robots.txt could not be read, so this crawl is refused (RFC 9309).',
        };
      }
      if (!isPathAllowed(`${current.pathname}${current.search}`, rules)) {
        return {
          ok: false,
          code: 'blocked_by_policy',
          message: `robots.txt disallows ${current.pathname} on ${current.host}.`,
        };
      }
    }

    let answers: DnsAnswer[];
    try {
      answers = await lookup(current.hostname);
    } catch (error) {
      return {
        ok: false,
        code: 'network',
        message: `Could not resolve ${current.hostname}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (answers.length === 0) {
      return { ok: false, code: 'network', message: `${current.hostname} did not resolve to any address.` };
    }
    // Every answer must be acceptable: one blocked record is enough to refuse.
    const blockedAnswer = answers.find((answer) => blocked(answer.address));
    if (blockedAnswer) {
      return {
        ok: false,
        code: 'blocked_by_policy',
        message: `${current.hostname} resolves to a refused address (${blockedAnswer.address}).`,
      };
    }
    const target = answers[0];

    let response: RawResponse;
    try {
      response = await globalSemaphore.run(async () => {
        await waitForHost(current.host, now);
        return requestOnce(current, target.address, target.family, {
          headers,
          deadline,
          maxBytes,
          signal: request.signal,
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'aborted') {
        return { ok: false, code: 'network', message: 'The request was aborted.' };
      }
      if (message === 'timeout' || now() >= deadline) {
        return { ok: false, code: 'timeout', message: `The request exceeded its ${TOTAL_TIMEOUT_MS}ms budget.` };
      }
      return { ok: false, code: 'network', message: `Could not reach the page: ${message}` };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.location;
      if (!location) {
        return { ok: false, code: 'network', message: `HTTP ${response.status} without a Location header.` };
      }
      if (redirects >= MAX_REDIRECTS) {
        return { ok: false, code: 'network', message: `More than ${MAX_REDIRECTS} redirects; cycle or chain refused.` };
      }
      redirects += 1;
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { ok: false, code: 'network', message: `Redirect target "${location}" is not a usable URL.` };
      }
      if (next.username || next.password) {
        return {
          ok: false,
          code: 'blocked_by_policy',
          message: 'Redirect URLs with embedded credentials are refused.',
        };
      }
      const nextSafety = checkUrlSafety(next.toString());
      if (!nextSafety.ok || isSuspiciousHostname(next.hostname)) {
        return {
          ok: false,
          code: 'blocked_by_policy',
          message: `The request redirected to a refused destination: ${nextSafety.reason ?? next.hostname}`,
        };
      }
      if (next.toString() !== current.toString()) {
        delete headers['If-None-Match'];
        delete headers['If-Modified-Since'];
      }
      // The next hop is validated from scratch: fresh DNS, fresh robots, fresh IP.
      current = next;
      continue;
    }

    if (response.status === 304 && cached && redirects === 0) {
      return { ok: true, page: { ...cached.page, fetchedAt: now() } };
    }

    if (response.status < 200 || response.status >= 300) {
      const failure = classifyStatus(response.status);
      return { ok: false, ...failure, status: response.status };
    }

    const contentType = String(response.headers['content-type'] ?? '');
    const finalUrl = current.toString();

    if (isPdfBytes(response.bytes, contentType, finalUrl)) {
      const pdf = await extractPdfText(response.bytes);
      if (!pdf.text) {
        return {
          ok: false,
          code: 'unsupported_type',
          message: pdf.encrypted
            ? 'The PDF is encrypted, so its text cannot be extracted.'
            : 'The PDF has no extractable text layer (it is probably a scanned image).',
          status: response.status,
        };
      }
      const page: SafeFetchPage = {
        url: requestedUrl,
        finalUrl,
        status: response.status,
        contentType: 'application/pdf; text-extracted',
        body: pdf.text,
        bytes: response.bytes.byteLength,
        truncated: response.truncated,
        markdownNegotiated: false,
        redirects,
        fetchedAt: now(),
        ...(response.headers.etag ? { etag: String(response.headers.etag) } : {}),
        ...(response.headers['last-modified'] ? { lastModified: String(response.headers['last-modified']) } : {}),
      };
      cacheSet(cacheKey, page, now());
      return { ok: true, page };
    }

    const body = decodeBody(response.bytes, contentType);
    const looksHtml = /^\s*<(!doctype|html)/i.test(body.slice(0, 256));
    if (contentType && !isTextual(contentType) && !looksHtml) {
      return {
        ok: false,
        code: 'unsupported_type',
        message: `Content type "${contentType}" cannot be extracted as text.`,
        status: response.status,
      };
    }

    const page: SafeFetchPage = {
      url: requestedUrl,
      finalUrl,
      status: response.status,
      contentType: contentType || (looksHtml ? 'text/html' : 'text/plain'),
      body,
      bytes: response.bytes.byteLength,
      truncated: response.truncated,
      markdownNegotiated: /markdown/i.test(contentType),
      redirects,
      fetchedAt: now(),
      ...(response.headers.etag ? { etag: String(response.headers.etag) } : {}),
      ...(response.headers['last-modified'] ? { lastModified: String(response.headers['last-modified']) } : {}),
      ...(finalUrl !== requestedUrl ? { warning: 'Redirected off the original URL.' } : {}),
    };
    cacheSet(cacheKey, page, now());
    return { ok: true, page };
  }
}

/** Drop every cache; used by tests and by a long-lived server on a signal. */
export function resetSafeFetchCaches(): void {
  pageCache.clear();
  robotsCache.clear();
  hostLastRequest.clear();
  userFetchLog.clear();
}

/** Adapter so `executeServerFetchPage` can keep its `FetchOutcome` contract. */
export async function safeFetchOutcome(request: FetchRequest, deps: SafeFetchDeps = {}): Promise<FetchOutcome> {
  return safeFetchPage(request, deps);
}
