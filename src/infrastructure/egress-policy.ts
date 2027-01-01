/**
 * Egress destination policy and request authorization.
 *
 * This module is the policy core behind an enforced egress proxy. It is pure and
 * deterministic so both the proxy runtime and its tests exercise the same rules:
 * default deny, exact host allowlists, public-IP validation of literal and
 * resolved addresses (DNS-rebinding and private-network protection), redirect
 * revalidation, and credential substitution that only fires for an authorized
 * destination and never returns the secret to the caller's workspace.
 *
 * The runtime that moves bytes lives outside this module; nothing here pretends
 * to intercept traffic by itself.
 */

import {
  authorizeCredentialUse,
  containsPlaceholder,
  type CredentialPolicy,
} from './credential-policy';

export type EgressNetworkPolicy =
  | { readonly mode: 'none' }
  | { readonly mode: 'destination-restricted'; readonly allowedHosts: readonly string[] }
  | { readonly mode: 'open' };

export type EgressDenyReason =
  | 'network_disabled'
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'credentials_in_url'
  | 'unsupported_port'
  | 'host_not_allowed'
  | 'destination_not_public'
  | 'redirect_not_allowed';

export type EgressDecision =
  | { readonly allowed: true; readonly destination: { host: string; port: number; url: string } }
  | { readonly allowed: false; readonly reason: EgressDenyReason; readonly detail: string };

export interface EgressRequest {
  readonly url: string;
  readonly method?: string;
  /** Addresses the runtime resolved for the destination host. */
  readonly resolvedAddresses?: readonly string[];
}

function deny(reason: EgressDenyReason, detail: string): EgressDecision {
  return { allowed: false, reason, detail };
}

function parseIpv4(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address.trim());
  if (!match) return null;
  const parts = match.slice(1).map((part) => Number(part));
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

interface IpRange {
  readonly base: readonly number[];
  readonly bits: number;
}

const IPV4_DENY_RANGES: readonly IpRange[] = [
  { base: [0, 0, 0, 0], bits: 8 }, // "this" network
  { base: [10, 0, 0, 0], bits: 8 }, // private
  { base: [100, 64, 0, 0], bits: 10 }, // carrier-grade NAT
  { base: [127, 0, 0, 0], bits: 8 }, // loopback
  { base: [169, 254, 0, 0], bits: 16 }, // link-local (cloud metadata)
  { base: [172, 16, 0, 0], bits: 12 }, // private
  { base: [192, 0, 0, 0], bits: 24 }, // IETF protocol assignments
  { base: [192, 168, 0, 0], bits: 16 }, // private
  { base: [198, 18, 0, 0], bits: 15 }, // benchmarking
  { base: [224, 0, 0, 0], bits: 4 }, // multicast
  { base: [240, 0, 0, 0], bits: 4 }, // reserved / broadcast
];

function ipv4InRange(address: readonly number[], base: readonly number[], bits: number): boolean {
  let matched = 0;
  for (let index = 0; index < 4; index += 1) {
    const remaining = bits - index * 8;
    if (remaining <= 0) break;
    const mask = remaining >= 8 ? 0xff : 0xff << (8 - remaining) & 0xff;
    if ((address[index]! & mask) !== (base[index]! & mask)) return false;
    matched += Math.min(8, remaining);
  }
  return matched === bits;
}

function expandIpv6(address: string): number[] | null {
  const input = address.trim().toLowerCase().split('%')[0] ?? '';
  if (!input.includes(':')) return null;
  const [prefix, suffix] = input.includes('::') ? input.split('::') : [input, null];
  const head = prefix ? prefix.split(':') : [];
  const tail = suffix ? suffix.split(':') : [];
  if (head.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  if (tail.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  const missing = 8 - (head.length + tail.length);
  if (suffix === null) {
    if (head.length !== 8) return null;
    return head.map((group) => Number.parseInt(group, 16));
  }
  if (missing < 1) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => '0'), ...tail];
  if (groups.length !== 8) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function isPublicIp(address: string): boolean {
  const trimmed = address.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return isPublicIp(trimmed.slice(1, -1));

  const v4 = parseIpv4(trimmed);
  if (v4) return !IPV4_DENY_RANGES.some((range) => ipv4InRange(v4, range.base, range.bits));

  const v6 = expandIpv6(trimmed);
  if (!v6) return false;
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible addresses inherit IPv4 rules.
  const firstSixZero = v6.slice(0, 5).every((group) => group === 0);
  if (firstSixZero && (v6[5] === 0xffff || v6[5] === 0)) {
    const mapped = [(v6[6]! >> 8) & 0xff, v6[6]! & 0xff, (v6[7]! >> 8) & 0xff, v6[7]! & 0xff];
    return !IPV4_DENY_RANGES.some((range) => ipv4InRange(mapped, range.base, range.bits));
  }
  const allZero = v6.every((group) => group === 0);
  if (allZero) return false; // ::
  const loopback = v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1;
  if (loopback) return false; // ::1
  const first = v6[0]!;
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast ff00::/8
  return true;
}

function hostMatchesAllowlist(host: string, allowedHosts: readonly string[]): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((raw) => {
    const pattern = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern) return false;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".example.com"
      return normalized.endsWith(suffix) && normalized.length > suffix.length;
    }
    return normalized === pattern;
  });
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.internal', '.local', '.home.arpa'];

function validateHostSafety(host: string): EgressDecision | null {
  const normalized = host.toLowerCase().replace(/\.$/, '');
  if (!normalized) return deny('invalid_url', 'URL host is empty.');
  if (normalized === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) {
    return deny('destination_not_public', `Host "${normalized}" is a local-only name.`);
  }
  // A host that is itself an IP literal must be public; hostnames are checked
  // again after resolution by the caller via `resolvedAddresses`.
  const looksIpv4 = parseIpv4(normalized) !== null;
  const looksIpv6 = normalized.includes(':') || normalized.startsWith('[');
  if ((looksIpv4 || looksIpv6) && !isPublicIp(normalized)) {
    return deny('destination_not_public', `Address "${normalized}" is not a public destination.`);
  }
  if (looksIpv4 && !/^\d/.test(normalized)) {
    return deny('invalid_url', 'Invalid IPv4 literal.');
  }
  return null;
}

export function isPublicDestinationAddress(address: string): boolean {
  return isPublicIp(address);
}

/**
 * Evaluate a single outbound request against the destination policy.
 *
 * When a hostname is not an IP literal, the runtime must resolve it and pass the
 * addresses here; without them the decision is still allowed by the allowlist,
 * and the connection layer must check the resolved address before connecting.
 * Tests and the proxy pass resolved addresses so the rebinding check is real.
 */
export function evaluateEgressRequest(
  policy: EgressNetworkPolicy,
  request: EgressRequest,
): EgressDecision {
  if (policy.mode === 'none') return deny('network_disabled', 'Network access is disabled for this workspace.');

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return deny('invalid_url', 'Request URL cannot be parsed.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return deny('unsupported_scheme', `Scheme "${parsed.protocol}" is not allowed.`);
  }
  if (parsed.username || parsed.password) {
    return deny('credentials_in_url', 'Credentials embedded in a URL are not allowed.');
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (![80, 443].includes(port)) {
    return deny('unsupported_port', `Port ${port} is not an allowed destination port.`);
  }
  if (policy.mode === 'destination-restricted' && !hostMatchesAllowlist(host, policy.allowedHosts)) {
    return deny('host_not_allowed', `Host "${host}" is not in the workspace allowlist.`);
  }
  const hostDecision = validateHostSafety(host);
  if (hostDecision) return hostDecision;

  const addresses = request.resolvedAddresses ?? [];
  for (const address of addresses) {
    if (!isPublicIp(address)) {
      return deny('destination_not_public', `Destination resolves to non-public address "${address}".`);
    }
  }
  return { allowed: true, destination: { host, port, url: parsed.toString() } };
}

/**
 * Revalidate a redirect target. A redirect is never followed automatically: the
 * new URL must pass the same policy, and a cross-host redirect is refused unless
 * the new host is itself allowed.
 */
export function evaluateRedirect(
  policy: EgressNetworkPolicy,
  fromUrl: string,
  location: string,
  resolvedAddresses?: readonly string[],
): EgressDecision {
  let target: URL;
  try {
    target = new URL(location, fromUrl);
  } catch {
    return deny('redirect_not_allowed', 'Redirect location cannot be parsed.');
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    return deny('redirect_not_allowed', `Redirect to scheme "${target.protocol}" is refused.`);
  }
  const decision = evaluateEgressRequest(policy, {
    url: target.toString(),
    resolvedAddresses,
  });
  if (!decision.allowed) {
    return deny('redirect_not_allowed', `Redirect target refused: ${decision.detail}`);
  }
  return decision;
}

export interface PlaceholderSubstitutionRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly policy: EgressNetworkPolicy;
  readonly tenantId: string;
  readonly agentProfileId?: string;
  readonly credentialPolicies: ReadonlyMap<string, CredentialPolicy>;
  /** Resolve a credential reference to its secret at request time. */
  readonly resolveSecret: (reference: string) => string | null;
  readonly resolvedAddresses?: readonly string[];
  readonly now?: number;
}

export type PlaceholderSubstitutionResult =
  | { readonly ok: true; readonly headers: Record<string, string>; readonly referencesUsed: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const HEADER_PLACEHOLDER_PATTERN = /APCHAT_PLACEHOLDER_([A-Z0-9_]{1,120})/;

/**
 * Substitute placeholders in request headers for resolved credentials.
 *
 * Substitution happens only after the destination passes the egress policy and
 * each referenced credential's policy authorizes this exact request. The secret
 * is placed into the outbound headers and never returned; the result reports
 * which references were used so the proxy can audit policy decisions without
 * recording values.
 */
export function substituteCredentialPlaceholders(
  request: PlaceholderSubstitutionRequest,
): PlaceholderSubstitutionResult {
  const destination = evaluateEgressRequest(request.policy, {
    url: request.url,
    method: request.method,
    resolvedAddresses: request.resolvedAddresses,
  });
  if (!destination.allowed) return { ok: false, reason: `destination refused: ${destination.detail}` };

  const headers: Record<string, string> = {};
  const referencesUsed: string[] = [];

  for (const [headerName, originalValue] of Object.entries(request.headers)) {
    if (!containsPlaceholder(originalValue)) {
      headers[headerName] = originalValue;
      continue;
    }
    if (/^(host|content-length|connection|transfer-encoding|upgrade|proxy-authorization)$/i.test(headerName)) {
      return { ok: false, reason: `header "${headerName}" cannot contain a credential placeholder.` };
    }

    let substituted = originalValue;
    for (const match of originalValue.matchAll(/APCHAT_PLACEHOLDER_([A-Z0-9_]{1,120})/g)) {
      const suffix = match[1]!;
      const policyEntry = [...request.credentialPolicies.entries()].find(([reference, policy]) => {
        const normalized = reference.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
        const candidate = policy.placeholder
          ? policy.placeholder.toUpperCase()
          : `APCHAT_PLACEHOLDER_${normalized || 'CREDENTIAL'}`;
        return candidate === `APCHAT_PLACEHOLDER_${suffix}`;
      });
      if (!policyEntry) return { ok: false, reason: `unknown credential placeholder "${match[0]}".` };
      const [reference, policy] = policyEntry;
      const decision = authorizeCredentialUse(policy, {
        tenantId: request.tenantId,
        agentProfileId: request.agentProfileId,
        url: request.url,
        method: request.method,
        now: request.now,
      });
      if (!decision.allowed) {
        return { ok: false, reason: `credential "${reference}" is not authorized: ${decision.reason}.` };
      }
      const secret = request.resolveSecret(reference);
      if (!secret) return { ok: false, reason: `credential "${reference}" is unavailable.` };
      substituted = substituted.split(match[0]).join(secret);
      if (!referencesUsed.includes(reference)) referencesUsed.push(reference);
    }
    headers[headerName] = substituted;
  }

  return { ok: true, headers, referencesUsed };
}

/** Remove secret values from text before it reaches logs, results or events. */
export function redactSecrets(text: string, secrets: readonly (string | null | undefined)[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    redacted = redacted.split(secret).join('[REDACTED]');
  }
  return redacted;
}

/** The suffix of a placeholder, used to match headers without resolving values. */
export function placeholderSuffix(headerValue: string): string | null {
  const match = HEADER_PLACEHOLDER_PATTERN.exec(headerValue);
  return match ? match[0] : null;
}
