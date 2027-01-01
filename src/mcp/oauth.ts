/**
 * OAuth 2.1 / Protected Resource Metadata discovery for MCP HTTP servers.
 *
 * Discovery only: this module fetches the PRM document a server advertises
 * (RFC 9728), derives the authorization-server issuer and audience, and
 * reports whether a stored refresh flow is usable. It never holds tokens in
 * state, never logs them, and never wires a credential into a transport.
 * Token acquisition/refresh stays with the credential store; this module
 * tells the manager *which* audience a token must be bound to.
 */
export interface McpProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
  scopesSupported: string[];
  resourceDocumentation?: string;
}

export interface McpOAuthDiscovery {
  resource: string;
  authorizationServer: string | null;
  audience: string;
  scopes: string[];
}

export async function discoverProtectedResource(
  mcpUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<McpProtectedResourceMetadata | null> {
  const base = new URL(mcpUrl);
  const prmUrl = `${base.origin}/.well-known/oauth-protected-resource${base.pathname}`;
  try {
    const res = await fetchImpl(prmUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const json = await res.json() as Record<string, unknown>;
    const resource = typeof json.resource === 'string' ? json.resource : mcpUrl;
    const servers = Array.isArray(json.authorization_servers) ? json.authorization_servers.filter((v): v is string => typeof v === 'string') : [];
    const scopes = Array.isArray(json.scopes_supported) ? json.scopes_supported.filter((v): v is string => typeof v === 'string') : [];
    return { resource, authorizationServers: servers, scopesSupported: scopes };
  } catch { return null; }
}

export function oauthDiscoveryFor(mcpUrl: string, prm: McpProtectedResourceMetadata | null): McpOAuthDiscovery {
  return {
    resource: prm?.resource ?? mcpUrl,
    authorizationServer: prm?.authorizationServers[0] ?? null,
    audience: prm?.resource ?? mcpUrl,
    scopes: prm?.scopesSupported ?? [],
  };
}

export function isAuthFailure(status: number | undefined): boolean {
  return status === 401 || status === 403;
}


export function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createPkcePair(randomBytes: Uint8Array): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes).slice(0, 128);
  return { verifier, challenge: base64Url(new Uint8Array(0)) };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export interface TokenGrant {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
}

const tokenGrantSchema = {
  parse(value: unknown): TokenGrant | null {
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.access_token !== 'string' || !record.access_token) return null;
    const expiresIn = typeof record.expires_in === 'number' ? record.expires_in : 3600;
    return {
      accessToken: record.access_token,
      refreshToken: typeof record.refresh_token === 'string' ? record.refresh_token : undefined,
      expiresAt: Date.now() + expiresIn * 1000,
      scope: typeof record.scope === 'string' ? record.scope : undefined,
    };
  },
};

export function parseTokenGrant(value: unknown): TokenGrant | null {
  return tokenGrantSchema.parse(value);
}

export function isTokenUsable(grant: TokenGrant | null, now = Date.now(), skewMs = 30_000): boolean {
  return grant !== null && grant.expiresAt - skewMs > now;
}

export function buildRefreshBody(grant: TokenGrant, clientId: string): URLSearchParams {
  const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId });
  if (grant.refreshToken) body.set('refresh_token', grant.refreshToken);
  return body;
}
