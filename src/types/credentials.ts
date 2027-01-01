/**
 * Credential identifiers.
 *
 * The vault stores two kinds of secret: model-provider keys and web-search
 * provider keys. They share one encrypted store, so the vault needs one id
 * type that covers both — but model routing must still only ever see a
 * `ProviderId`, which is why the union is explicit rather than a bare string.
 */

import type { ProviderId } from './models';

export const SEARCH_PROVIDER_IDS = ['tavily', 'brave', 'serper'] as const;

export type SearchProviderId = typeof SEARCH_PROVIDER_IDS[number];

export type CredentialId = ProviderId | SearchProviderId;

export function isSearchProviderId(value: unknown): value is SearchProviderId {
  return typeof value === 'string' && (SEARCH_PROVIDER_IDS as readonly string[]).includes(value);
}
