/**
 * provider-relay — streams AI provider requests for hosts that block browser
 * (CORS) calls. Only allowlisted HTTPS hosts are reachable, only safe headers
 * are forwarded, and the user's own key travels per request (never stored).
 */
const configuredOrigins = (Deno.env.get('ALLOWED_ORIGINS') ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
const ALLOWED_ORIGINS = new Set(
  configuredOrigins.length > 0
    ? configuredOrigins
    : ['http://localhost:3000', 'http://localhost:5173', 'http://localhost:8080'],
);

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const allowedOrigin = ALLOWED_ORIGINS.has(origin) ? origin : '';
  return {
    ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-api-key, anthropic-version',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  };
}

const ALLOWED_HOSTS = new Set(['opencode.ai', 'api.kimi.com']);
const FORWARD_HEADERS = new Set(['authorization', 'content-type', 'accept', 'x-api-key', 'anthropic-version']);
const MAX_BODY_BYTES = 8 * 1024 * 1024;

interface RelayBody {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

function parseRelayBody(value: unknown): RelayBody | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (typeof input.url !== 'string' || input.url.length > 2048) return null;
  try {
    if (!['http:', 'https:'].includes(new URL(input.url).protocol)) return null;
  } catch {
    return null;
  }
  if (input.method !== 'GET' && input.method !== 'POST') return null;
  const rawHeaders = input.headers === undefined ? {} : input.headers;
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return null;
  const headers: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(rawHeaders)) {
    if (typeof headerValue !== 'string') return null;
    headers[key] = headerValue;
  }
  if (input.body !== undefined && typeof input.body !== 'string') return null;
  return {
    url: input.url,
    method: input.method,
    headers,
    ...(typeof input.body === 'string' ? { body: input.body } : {}),
  };
}

function json(status: number, payload: unknown, corsHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { error: { message: 'Method not allowed' } }, corsHeaders);

  const origin = req.headers.get('Origin');
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return json(403, { error: { message: 'Request origin is not allowed' } }, corsHeaders);
  }

  const raw = await req.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json(413, { error: { message: 'Request too large' } }, corsHeaders);

  let parsed: RelayBody;
  try {
    const result = parseRelayBody(JSON.parse(raw));
    if (!result) return json(400, { error: { message: 'Invalid relay request' } }, corsHeaders);
    parsed = result;
  } catch {
    return json(400, { error: { message: 'Body must be JSON' } }, corsHeaders);
  }

  const target = new URL(parsed.url);
  if (target.protocol !== 'https:' || !ALLOWED_HOSTS.has(target.hostname)) {
    return json(403, { error: { message: `Host ${target.hostname} is not allowed` } }, corsHeaders);
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(parsed.headers)) {
    if (FORWARD_HEADERS.has(k.toLowerCase())) headers.set(k, v);
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: parsed.method,
      headers,
      body: parsed.method === 'POST' ? parsed.body : undefined,
      signal: req.signal,
    });
  } catch (err) {
    console.error('[provider-relay] upstream fetch failed:', err);
    return json(502, { error: { message: `Could not reach ${target.hostname}` } }, corsHeaders);
  }

  if (!upstream.ok) {
    const errorBody = await upstream.text();
    console.error(`[provider-relay] ${target.hostname} ${upstream.status}: ${errorBody.slice(0, 500)}`);
    return new Response(errorBody, {
      status: upstream.status,
      headers: { ...corsHeaders, 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...corsHeaders,
      'Content-Type': upstream.headers.get('content-type') ?? 'text/event-stream',
      'Cache-Control': 'no-cache',
    },
  });
});
