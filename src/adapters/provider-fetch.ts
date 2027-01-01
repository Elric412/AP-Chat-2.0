/**
 * providerFetch — browser-safe fetch for AI provider APIs.
 *
 * Most providers accept direct browser calls (CORS enabled). A few do not
 * (OpenCode Zen, Kimi for Coding). Requests to those hosts are tunnelled
 * through the `provider-relay` backend function, which forwards the user's
 * own key to an allowlisted host and streams the response back unchanged.
 */

const RELAY_HOSTS: ReadonlySet<string> = new Set(['opencode.ai', 'api.kimi.com']);

const SUPABASE_URL = (typeof import.meta !== 'undefined' && (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SUPABASE_URL)
  || (typeof process !== 'undefined' ? process.env?.VITE_SUPABASE_URL : undefined);
const SUPABASE_KEY = (typeof import.meta !== 'undefined' && (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SUPABASE_PUBLISHABLE_KEY)
  || (typeof process !== 'undefined' ? process.env?.VITE_SUPABASE_PUBLISHABLE_KEY : undefined);

function needsRelay(url: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return RELAY_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export async function providerFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!needsRelay(url) || !SUPABASE_URL || !SUPABASE_KEY) return fetch(url, init);

  const forwarded: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => { forwarded[key] = value; });

  return fetch(`${SUPABASE_URL}/functions/v1/provider-relay`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
    },
    body: JSON.stringify({
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      headers: forwarded,
      body: typeof init.body === 'string' ? init.body : undefined,
    }),
    signal: init.signal,
  });
}

/**
 * What the host's `/api` surface can actually do.
 *
 * A long-lived Express server (local dev, Cloud Run) serves both the API routes
 * and the Gemini streaming proxy. A serverless deployment can serve the routes
 * without owning a long-lived stream, so "the API answered" does not imply the
 * proxy exists. Probed once per page and cached.
 */
export interface ServerCapabilities {
  /** `/api` routes answer JSON (web search/fetch, news, skills, conversations). */
  api: boolean;
  /** The operator's `/api/gemini/stream` proxy exists. */
  geminiProxy: boolean;
  /** Server has AI Studio shared Gemini API key enabled for free-tier runs. */
  geminiConfigured: boolean;
  /** True only when the backend owns a long-lived durable run scheduler. */
  durableRuns: boolean;
}

const NO_SERVER: ServerCapabilities = { api: false, geminiProxy: false, geminiConfigured: false, durableRuns: false };
const CAPABILITIES_OK_TTL_MS = 60_000;
const CAPABILITIES_FAIL_TTL_MS = 5_000;
let serverCapabilitiesProbe: Promise<ServerCapabilities> | null = null;
let serverCapabilitiesExpiresAt = 0;

export function resetServerCapabilitiesCache(): void {
  serverCapabilitiesProbe = null;
  serverCapabilitiesExpiresAt = 0;
}

export function getServerCapabilities(): Promise<ServerCapabilities> {
  if (typeof window === 'undefined') {
    return Promise.resolve({ api: true, geminiProxy: true, geminiConfigured: true, durableRuns: true });
  }
  const now = Date.now();
  if (serverCapabilitiesProbe && (serverCapabilitiesExpiresAt === 0 || now < serverCapabilitiesExpiresAt)) {
    return serverCapabilitiesProbe;
  }
  serverCapabilitiesExpiresAt = 0;
  serverCapabilitiesProbe = (async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch('/api/health', { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('application/json')) {
        serverCapabilitiesExpiresAt = Date.now() + CAPABILITIES_FAIL_TTL_MS;
        return NO_SERVER;
      }
      const data = (await res.json()) as {
        status?: string;
        geminiProxy?: boolean;
        geminiConfigured?: boolean;
        capabilities?: { durableRuns?: boolean; geminiProxy?: boolean };
      };
      if (data.status !== 'ok') {
        serverCapabilitiesExpiresAt = Date.now() + CAPABILITIES_FAIL_TTL_MS;
        return NO_SERVER;
      }
      serverCapabilitiesExpiresAt = Date.now() + CAPABILITIES_OK_TTL_MS;
      return {
        api: true,
        geminiProxy: data.geminiProxy === true || data.capabilities?.geminiProxy === true,
        geminiConfigured: data.geminiConfigured === true,
        durableRuns: data.capabilities?.durableRuns === true,
      };
    } catch {
      serverCapabilitiesExpiresAt = Date.now() + CAPABILITIES_FAIL_TTL_MS;
      return NO_SERVER;
    }
  })();
  return serverCapabilitiesProbe;
}

/** Whether the app's own run server (Express `/api`) is reachable. */
export async function isServerApiAvailable(): Promise<boolean> {
  return (await getServerCapabilities()).api;
}

/** Whether the server's Gemini streaming proxy is available. */
export async function isServerGeminiProxyAvailable(): Promise<boolean> {
  return (await getServerCapabilities()).geminiProxy;
}

/** Whether the server exposes AI Studio's free-tier Gemini key. */
export async function isServerGeminiConfigured(): Promise<boolean> {
  const caps = await getServerCapabilities();
  return caps.api && caps.geminiConfigured;
}
