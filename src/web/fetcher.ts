/**
 * Safe page fetcher.
 *
 * The fallback ladder is: markdown-negotiated fetch → static HTML (extracted
 * by `extract.ts`) → typed error. JS rendering and PDF extraction are not
 * attempted here; claiming to have read a page we could not read would be a
 * worse failure than returning `js_required` / `unsupported_type`.
 *
 * Guards: http(s) only, credentials stripped, private hosts refused before and
 * after redirects, byte cap while streaming, hard timeout, and no cookies.
 */

import type { Volatility, WebErrorCode } from './types';
import { checkUrlSafety, normalizeUrl } from './url-policy';
import { extractPdfText, isPdfBytes } from './pdf';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_BYTES = 1_500_000;
const MAX_REDIRECT_NOTE = 'Redirected off the original host.';

export interface FetchRequest {
  url: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  etag?: string;
  lastModified?: string;
  acceptMarkdown?: boolean;
}

export interface RawPage {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  bytes: number;
  etag?: string;
  lastModified?: string;
  truncated: boolean;
  markdownNegotiated: boolean;
  warning?: string;
}

export type FetchOutcome =
  | { ok: true; page: RawPage }
  | { ok: false; code: WebErrorCode; message: string; status?: number };

const USER_AGENT = 'BYOK-Chat/1.0 (user-triggered web tool; +https://github.com)';

function decodeBody(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase() ?? 'utf-8';
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const body = response.body;
  if (!body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return {
      bytes: buffer.byteLength > maxBytes ? buffer.subarray(0, maxBytes) : buffer,
      truncated: buffer.byteLength > maxBytes,
    };
  }

  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        parts.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        break;
      }
      parts.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already closed; nothing to release.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return { bytes: merged, truncated };
}

function classifyStatus(status: number): { code: WebErrorCode; message: string } {
  if (status === 401 || status === 403) {
    return { code: 'blocked_by_policy', message: `The site refused the request (HTTP ${status}); it may require a login or block automated fetches.` };
  }
  if (status === 402) {
    return { code: 'paywall', message: 'The page is behind a payment wall (HTTP 402).' };
  }
  if (status === 404 || status === 410) {
    return { code: 'not_found', message: `The page no longer exists (HTTP ${status}).` };
  }
  if (status === 429) {
    return { code: 'rate_limited', message: 'The site is rate-limiting requests (HTTP 429).' };
  }
  if (status >= 500) {
    return { code: 'network', message: `The site returned a server error (HTTP ${status}).` };
  }
  return { code: 'network', message: `The request failed (HTTP ${status}).` };
}

function isTextualType(contentType: string, bodyStart: string): 'html' | 'text' | 'json' | 'xml' | 'unsupported' {
  const type = contentType.toLowerCase();
  if (type.includes('text/html') || type.includes('application/xhtml')) return 'html';
  if (type.includes('application/json') || type.includes('+json')) return 'json';
  if (type.includes('xml') || type.includes('rss') || type.includes('atom')) return 'xml';
  if (type.startsWith('text/') || type.includes('markdown')) return 'text';
  if (!type) {
    if (/^\s*<(!doctype|html)/i.test(bodyStart)) return 'html';
    if (/^\s*[[{]/.test(bodyStart)) return 'json';
    return 'text';
  }
  return 'unsupported';
}

export async function fetchPage(request: FetchRequest): Promise<FetchOutcome> {
  const normalized = normalizeUrl(request.url);
  if (!normalized) {
    return { ok: false, code: 'invalid_request', message: 'Not a usable http(s) URL.' };
  }
  const safety = checkUrlSafety(normalized);
  if (!safety.ok) {
    return { ok: false, code: 'blocked_by_policy', message: safety.reason ?? 'URL refused by network policy.' };
  }

  const timeoutMs = Math.min(60_000, Math.max(1_000, request.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const maxBytes = Math.min(10_000_000, Math.max(1_024, request.maxBytes ?? DEFAULT_MAX_BYTES));
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (request.signal?.aborted) controller.abort();
  else request.signal?.addEventListener('abort', onAbort, { once: true });

  const headers: Record<string, string> = {
    // Sites that support "markdown for agents" answer with far less markup;
    // sites that do not simply ignore this and return HTML.
    Accept: request.acceptMarkdown === false
      ? 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5'
      : 'text/markdown,text/html;q=0.9,application/xhtml+xml;q=0.9,application/json;q=0.8,text/plain;q=0.8,*/*;q=0.5',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent': USER_AGENT,
  };
  if (request.etag) headers['If-None-Match'] = request.etag;
  if (request.lastModified) headers['If-Modified-Since'] = request.lastModified;

  try {
    const response = await fetch(normalized, {
      method: 'GET',
      headers,
      redirect: 'follow',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal: controller.signal,
    });

    const finalUrl = response.url || normalized;
    const finalSafety = checkUrlSafety(finalUrl);
    if (!finalSafety.ok) {
      return {
        ok: false,
        code: 'blocked_by_policy',
        message: `The request redirected to a refused destination: ${finalSafety.reason ?? finalUrl}`,
      };
    }

    if (!response.ok) {
      const failure = classifyStatus(response.status);
      return { ok: false, ...failure, status: response.status };
    }

    const contentType = response.headers.get('content-type') ?? '';
    const { bytes, truncated } = await readCapped(response, maxBytes);

    if (isPdfBytes(bytes, contentType, finalUrl)) {
      const pdf = await extractPdfText(bytes);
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
      return {
        ok: true,
        page: {
          url: normalized,
          finalUrl,
          status: response.status,
          contentType: 'application/pdf; text-extracted',
          body: pdf.text,
          bytes: bytes.byteLength,
          etag: response.headers.get('etag') ?? undefined,
          lastModified: response.headers.get('last-modified') ?? undefined,
          truncated: truncated || pdf.text.length >= 199_000,
          markdownNegotiated: false,
        },
      };
    }

    const body = decodeBody(bytes, contentType);
    const kind = isTextualType(contentType, body.slice(0, 256));
    if (kind === 'unsupported') {
      return {
        ok: false,
        code: 'unsupported_type',
        message: `Content type "${contentType || 'unknown'}" cannot be extracted as text (PDF, image, or binary).`,
        status: response.status,
      };
    }

    const markdownNegotiated = /markdown/i.test(contentType);
    return {
      ok: true,
      page: {
        url: normalized,
        finalUrl,
        status: response.status,
        contentType: contentType || (kind === 'html' ? 'text/html' : 'text/plain'),
        body,
        bytes: bytes.byteLength,
        etag: response.headers.get('etag') ?? undefined,
        lastModified: response.headers.get('last-modified') ?? undefined,
        truncated,
        markdownNegotiated,
        warning: finalUrl.replace(/\/$/, '') !== normalized.replace(/\/$/, '') ? MAX_REDIRECT_NOTE : undefined,
      },
    };
  } catch (error) {
    if (timedOut) {
      return { ok: false, code: 'timeout', message: `The request timed out after ${timeoutMs}ms.` };
    }
    if (controller.signal.aborted) {
      return { ok: false, code: 'network', message: 'The request was aborted.' };
    }

    const message = error instanceof Error ? error.message : String(error);
    // In a browser a failed cross-origin fetch is indistinguishable from an
    // offline failure: both surface as TypeError. Naming it `cors_blocked` is
    // what lets the engine try a reader transport instead of giving up, and it
    // tells the user the truth — the page exists, this origin cannot read it.
    if (typeof window !== 'undefined') {
      return {
        ok: false,
        code: 'cors_blocked',
        message: `The browser could not read the page (${message}). The site may block cross-origin requests.`,
      };
    }
    return { ok: false, code: 'network', message: `Could not reach the page: ${message}` };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', onAbort);
  }
}

/** Cache TTL by volatility, in milliseconds. */
export function ttlFor(volatility: Volatility): number {
  switch (volatility) {
    case 'realtime':
      return 60_000;
    case 'news':
      return 15 * 60_000;
    case 'reference':
      return 60 * 60_000;
    case 'static':
      return 7 * 24 * 60 * 60_000;
  }
}
