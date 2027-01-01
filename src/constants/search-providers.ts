/**
 * Web-search provider metadata.
 *
 * These are not model providers: they never appear in the model registry, the
 * adapter registry or model routing. They only describe the key a search port
 * expects and where the user gets one.
 *
 * Key patterns are deliberately permissive. A pattern that rejects a valid key
 * looks like a broken product; these providers do not publish a stable format,
 * so the rule is "printable, plausible length" and the provider's own 401 is
 * the authoritative answer.
 */

import type { SearchProviderId } from '../types/credentials';

export interface SearchProviderMeta {
  id: SearchProviderId;
  displayName: string;
  keyPattern: RegExp;
  keyPrefix: string;
  /** Where the user creates a key. Shown next to the input. */
  signupUrl: string;
  /** `direct` works from a browser origin; `relay` needs a proxy. */
  transport: 'direct' | 'relay';
  note: string;
}

const PERMISSIVE_KEY = /^[A-Za-z0-9._~+/=-]{8,}$/;

export const SEARCH_PROVIDER_META: Record<SearchProviderId, SearchProviderMeta> = {
  tavily: {
    id: 'tavily',
    displayName: 'Tavily',
    keyPattern: PERMISSIVE_KEY,
    keyPrefix: 'tvly-',
    signupUrl: 'https://app.tavily.com/home',
    transport: 'direct',
    note: 'Answers browser requests with CORS headers, so it works with no proxy. 1,000 free credits a month.',
  },
  brave: {
    id: 'brave',
    displayName: 'Brave Search',
    keyPattern: PERMISSIVE_KEY,
    keyPrefix: '',
    signupUrl: 'https://api-dashboard.search.brave.com/',
    transport: 'relay',
    note: 'Does not send CORS headers, so browser calls need the web relay or the run server.',
  },
  serper: {
    id: 'serper',
    displayName: 'Serper',
    keyPattern: PERMISSIVE_KEY,
    keyPrefix: '',
    signupUrl: 'https://serper.dev/',
    transport: 'direct',
    note: 'Google results over a CORS-enabled endpoint. 2,500 free queries.',
  },
};
