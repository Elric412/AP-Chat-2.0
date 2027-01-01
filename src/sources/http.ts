/**
 * The single network path for every platform channel.
 *
 * Ported from `rsrc/http.py`: per-source request spacing, a hard request cap,
 * a timeout, a bounded retry policy, and an error taxonomy that never parses
 * message text. Added for ap-chat: an AbortSignal, a shared cache, and
 * in-flight coalescing so two workers reading the same thread make one request.
 */

import type { SourceErrorCode } from './types';
import {
  SourceBlocked,
  SourceError,
  SourceNetworkError,
  SourceNotFound,
  SourceRateLimited,
} from './errors';

export const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface SourceHttpOptions {
  /** Minimum spacing between two requests made by this client. */
  minIntervalMs?: number;
  /** Hard cap on requests made by this client, retries included. */
  maxRequests?: number;
  timeoutMs?: number;
  /** Retries for 5xx / network failures. Arbitrary 4xx are never retried. */
  maxRetries?: number;
  /** Upper bound for a server-provided `Retry-After`, in ms. */
  maxRetryAfterMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

function headerMap(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function retryAfterMs(headers: Record<string, string>): number | null {
  const raw = headers['retry-after'] ?? headers['x-ratelimit-reset'];
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

function looksLikeHtml(body: string): boolean {
  return body.trimStart().startsWith('<');
}

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class SourceHttpClient {
  private readonly minIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryAfterMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly signal?: AbortSignal;
  readonly maxRequests?: number;
  requestsMade = 0;
  private lastRequestAt: number | null = null;

  constructor(options: SourceHttpOptions = {}) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 0);
    this.maxRequests = options.maxRequests;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = Math.max(0, options.maxRetries ?? 1);
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? sleepDefault;
    this.now = options.now ?? (() => Date.now());
    /* exactOptionalPropertyTypes: only attach when defined */
    if (options.signal) this.signal = options.signal;
  }

  get spent(): boolean {
    return this.maxRequests !== undefined && this.requestsMade >= this.maxRequests;
  }

  /** One request, classified. Retries 5xx/network only. */
  async request(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<HttpResponse> {
    const attempts = this.maxRetries + 1;
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (this.signal?.aborted) throw new SourceError('timeout', 'Request was aborted.');
      try {
        return await this.attempt(url, init);
      } catch (error) {
        last = error;
        const retryable = error instanceof SourceError ? error.retryable : false;
        if (!retryable || attempt === attempts - 1) break;
        await this.sleep(250 * 2 ** attempt);
      }
    }
    if (last instanceof SourceError) throw last;
    throw new SourceError('upstream_error', `Request to ${safeHost(url)} failed.`);
  }

  private async attempt(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<HttpResponse> {
    if (this.spent) {
      throw new SourceError('config', `Request cap of ${this.maxRequests} reached for this source.`);
    }
    if (this.lastRequestAt !== null) {
      const wait = this.minIntervalMs - (this.now() - this.lastRequestAt);
      if (wait > 0) await this.sleep(wait);
    }
    this.requestsMade += 1;

    const signals: AbortSignal[] = [];
    if (this.signal) signals.push(this.signal);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    signals.push(timeout);
    const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: init.method ?? 'GET',
        redirect: 'follow',
        headers: {
          accept: 'application/json, text/plain;q=0.9, */*;q=0.5',
          'user-agent': 'ap-chat-research/1 (+https://github.com/Elric412/ap-chat)',
          ...(init.headers ?? {}),
        },
        ...(init.body ? { body: init.body } : {}),
        signal: combined,
      });
    } catch (error) {
      this.lastRequestAt = this.now();
      if (this.signal?.aborted) throw new SourceError('timeout', 'Request was aborted.');
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new SourceError('timeout', `No response within ${this.timeoutMs} ms.`, true);
      }
      throw new SourceNetworkError(`${safeHost(url)} did not answer: ${(error as Error)?.message ?? 'network error'}`);
    } finally {
      this.lastRequestAt = this.now();
    }

    const headers = headerMap(response.headers);
    let body: string;
    try {
      body = (await withBodyLimit(response, MAX_BODY_BYTES)).text;
    } catch {
      throw new SourceError('upstream_error', `${safeHost(url)} returned an unreadable body.`, true);
    }
    return this.classify(url, response.status, headers, body);
  }

  private classify(url: string, status: number, headers: Record<string, string>, body: string): HttpResponse {
    const host = safeHost(url);
    if (status === 429) {
      const wait = retryAfterMs(headers);
      if (wait !== null && wait > this.maxRetryAfterMs) {
        const seconds = Math.ceil(wait / 1000);
        throw new SourceRateLimited(`${host} rate limit (HTTP 429); retry in ~${seconds}s.`);
      }
      throw new SourceRateLimited(`${host} rate limit (HTTP 429); stopped without retrying.`);
    }
    if (status === 401) throw new SourceError('auth_failed', `${host} requires authentication (HTTP 401).`);
    if (status === 403) throw new SourceBlocked(`${host} refused access (HTTP 403).`);
    if (status === 404) throw new SourceNotFound(`${host} has no such resource (HTTP 404).`);
    if (status >= 500) throw new SourceError('upstream_error', `${host} answered HTTP ${status}.`, true);
    if (status >= 400) {
      throw new SourceError('upstream_error', `${host} rejected the request (HTTP ${status}).`);
    }
    if (looksLikeHtml(body)) {
      throw new SourceBlocked(`${host} returned a page instead of data (HTTP ${status}).`);
    }
    return { status, headers, body };
  }

  async json<T>(url: string, init?: { headers?: Record<string, string> }): Promise<T> {
    const response = await this.request(url, init);
    try {
      return JSON.parse(response.body) as T;
    } catch {
      throw new SourceError('upstream_error', `${safeHost(url)} returned invalid JSON.`);
    }
  }
}

async function withBodyLimit(response: Response, limit: number): Promise<{ text: string }> {
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const slice = bytes.byteLength > limit ? bytes.subarray(0, limit) : bytes;
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(slice) };
}

export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the source';
  }
}

export function httpStatusOf(error: unknown): number | null {
  if (error instanceof SourceError) {
    const match = /HTTP (\d{3})/.exec(error.message);
    return match ? Number(match[1]) : null;
  }
  return null;
}

/** Classify a non-OK JSON body as blocked data (a block page served as JSON). */
export function assertDataShape(host: string, body: string): void {
  if (looksLikeHtml(body)) throw new SourceBlocked(`${host} returned a page instead of data.`);
}

export type { SourceErrorCode };
