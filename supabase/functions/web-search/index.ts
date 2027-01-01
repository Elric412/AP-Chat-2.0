/**
 * web-search — real web search for the chat's `web_search` tool.
 *
 * Provider order:
 *   1. Firecrawl search (when the Firecrawl connector is linked) — full web.
 *   2. DuckDuckGo HTML results (best effort; may be rate-limited).
 *   3. Wikipedia search (always available, encyclopedic coverage).
 *
 * Response: { query, provider, results: [{ title, url, snippet, source }] }
 */
const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

const FETCH_TIMEOUT_MS = 12_000;

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function decodeEntities(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

async function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
}

async function searchFirecrawl(query: string, limit: number, recency?: string): Promise<SearchResult[] | null> {
  const key = Deno.env.get('FIRECRAWL_API_KEY');
  if (!key) return null;

  const url = 'https://api.firecrawl.dev/v2/search';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
  };
  const tbs = recency ? { day: 'qdr:d', week: 'qdr:w', month: 'qdr:m', year: 'qdr:y' }[recency] : undefined;

  const res = await timedFetch(url, { method: 'POST', headers, body: JSON.stringify({ query, limit, tbs }) });
  if (!res.ok) {
    console.error(`Firecrawl search failed [${res.status}]: ${(await res.text()).slice(0, 300)}`);
    return null;
  }
  const json = await res.json() as { data?: unknown };
  // v2 returns { data: { web: [...] } }; older shapes return { data: [...] }.
  const raw = Array.isArray(json.data)
    ? json.data
    : ((json.data as { web?: unknown[] } | undefined)?.web ?? []);
  return (raw as Array<Record<string, unknown>>)
    .map((r) => {
      const link = String(r.url ?? '');
      return {
        title: String(r.title ?? link),
        url: link,
        snippet: String(r.description ?? r.snippet ?? '').slice(0, 500),
        source: hostOf(link),
      };
    })
    .filter((r) => r.url.startsWith('http'));
}

async function searchDuckDuckGo(query: string, limit: number): Promise<SearchResult[] | null> {
  const res = await timedFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (!res.ok) return null;
  const html = await res.text();
  if (/anomaly-modal|challenge-form/i.test(html)) return null;

  const results: SearchResult[] = [];
  const blockRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) && results.length < limit) {
    let href = m[1].replace(/&amp;/g, '&');
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) {
      try {
        href = decodeURIComponent(uddg[1]);
      } catch {
        continue;
      }
    }
    if (href.startsWith('//')) href = `https:${href}`;
    if (!href.startsWith('http') || hostOf(href).endsWith('duckduckgo.com')) continue;
    results.push({ title: decodeEntities(m[2]), url: href, snippet: decodeEntities(m[3] ?? ''), source: hostOf(href) });
  }
  return results.length > 0 ? results : null;
}

async function searchWikipedia(query: string, limit: number): Promise<SearchResult[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`;
  const res = await timedFetch(url, { headers: { 'User-Agent': 'ChatWorkspace/1.0 (web_search tool)' } });
  if (!res.ok) return [];
  const json = await res.json() as { query?: { search?: Array<{ title: string; snippet: string }> } };
  return (json.query?.search ?? []).map((r) => ({
    title: r.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`,
    snippet: decodeEntities(r.snippet),
    source: 'en.wikipedia.org',
  }));
}

function parseSearchBody(value: unknown): { query: string; limit?: number; recency?: 'day' | 'week' | 'month' | 'year' } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.query !== 'string') return null;
  const query = input.query.trim();
  if (!query || query.length > 400) return null;
  if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 10)) return null;
  const recency = input.recency;
  if (recency !== undefined && recency !== 'day' && recency !== 'week' && recency !== 'month' && recency !== 'year') return null;
  return {
    query,
    ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
    ...(recency ? { recency } : {}),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let parsed: ReturnType<typeof parseSearchBody>;
  try {
    parsed = parseSearchBody(await req.json());
  } catch {
    return json({ error: 'Body must be JSON' }, 400);
  }
  if (!parsed) return json({ error: 'Invalid search request' }, 400);
  const { query, recency } = parsed;
  const limit = parsed.limit ?? 6;

  const attempts: Array<[string, () => Promise<SearchResult[] | null>]> = [
    ['firecrawl', () => searchFirecrawl(query, limit, recency)],
    ['duckduckgo', () => searchDuckDuckGo(query, limit)],
    ['wikipedia', () => searchWikipedia(query, limit)],
  ];

  for (const [provider, run] of attempts) {
    try {
      const results = await run();
      if (results && results.length > 0) return json({ query, provider, results });
    } catch (e) {
      console.error(`${provider} search error:`, e instanceof Error ? e.message : e);
    }
  }
  return json({ query, provider: 'none', results: [] });
});
