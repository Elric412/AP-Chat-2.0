/**
 * JavaScript-rendered fallback.
 *
 * A cross-origin page cannot be rendered inside this app: the browser will not
 * let us read another origin's DOM from an iframe, and the run server has no
 * headless browser. The honest options are to return `js_required` or to use a
 * rendering reader. This module adds the second as an explicit, capped, and
 * disclosed fallback.
 *
 * The default reader is Jina Reader (`https://r.jina.ai`), which renders with
 * `X-Engine: browser` and is usable without a key at a low rate limit. It sees
 * the URL, so it is only used for pages that already passed the URL policy, and
 * every rendered result is labelled in the tool output. Set an API key through
 * `createReaderBackend({ apiKey })` to raise the limit; never hard-code one.
 */

export interface RenderedPage {
  markdown: string;
  title?: string;
  finalUrl: string;
  via: string;
  warning: string;
}

export interface RenderBackend {
  name: string;
  render(url: string, signal?: AbortSignal): Promise<RenderedPage | null>;
}

const DEFAULT_ENDPOINT = 'https://r.jina.ai/';

/**
 * A page is treated as a JavaScript shell only when static extraction produced
 * very little and the markup shows a client-rendered root. Ordinary short pages
 * are not sent to a third party just because they are short.
 */
export function looksLikeJavaScriptShell(html: string, markdown: string): boolean {
  const text = markdown.trim();
  if (text.length >= 800) return false;

  const lower = html.toLowerCase();
  const frameworkRoot = /id=["'](root|__next|__nuxt|app)["']|data-reactroot|window\.__NUXT__|__NEXT_DATA__/.test(html);
  const noScript = /<noscript\b[^>]*>[\s\S]{0,300}(enable|requires?)\s+javascript/i.test(html);
  const tinyStatic = text.length < 400 && html.length > 2_000;

  return noScript || (frameworkRoot && tinyStatic) || (tinyStatic && /<script\b/i.test(lower));
}

function parseReaderBody(body: string): { markdown: string; title?: string } {
  const contentMarker = /^Markdown Content:\s*$/m.exec(body);
  if (contentMarker && contentMarker.index !== undefined) {
    const header = body.slice(0, contentMarker.index);
    const title = /^Title:\s*(.+)$/m.exec(header)?.[1]?.trim();
    return { markdown: body.slice(contentMarker.index + contentMarker[0].length).trim(), ...(title ? { title } : {}) };
  }
  return { markdown: body.trim() };
}

export interface ReaderOptions {
  endpoint?: string;
  apiKey?: string;
  timeoutMs?: number;
  engine?: 'browser' | 'auto';
}

export function createReaderBackend(options: ReaderOptions = {}): RenderBackend {
  const configured = options.endpoint ?? DEFAULT_ENDPOINT;
  const endpoint = configured.endsWith('/') ? configured : `${configured}/`;
  const timeoutMs = Math.min(45_000, Math.max(5_000, options.timeoutMs ?? 20_000));

  return {
    name: 'jina-reader',
    async render(url, signal) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener('abort', onAbort, { once: true });

      const headers: Record<string, string> = {
        Accept: 'text/plain',
        'X-Return-Format': 'markdown',
        'X-Engine': options.engine ?? 'browser',
        'X-Timeout': String(Math.round(timeoutMs / 1000)),
        'User-Agent': 'BYOK-Chat/1.0 (web_open JavaScript fallback)',
      };
      if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

      try {
        const response = await fetch(`${endpoint}${url}`, {
          method: 'GET',
          headers,
          credentials: 'omit',
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!response.ok) return null;
        const body = await response.text();
        if (body.trim().length < 40) return null;
        const parsed = parseReaderBody(body);
        if (parsed.markdown.length < 40) return null;
        return {
          markdown: parsed.markdown,
          finalUrl: url,
          via: 'jina-reader',
          warning: 'The page needed JavaScript; content was rendered by the reader service r.jina.ai (unauthenticated, rate-limited).',
          ...(parsed.title ? { title: parsed.title } : {}),
        };
      } catch {
        // A failed render is a warning, never a reason to fail the whole open.
        return null;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
}
