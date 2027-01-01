import { describe, expect, it } from 'vitest';
import {
  authorizeCredentialUse,
  containsPlaceholder,
  credentialPlaceholder,
  credentialPolicySchema,
} from '../infrastructure/credential-policy';
import {
  evaluateEgressRequest,
  evaluateRedirect,
  isPublicDestinationAddress,
  redactSecrets,
  substituteCredentialPlaceholders,
} from '../infrastructure/egress-policy';
import {
  checkCredentialSubstitutionSupport,
  checkNetworkPolicyEnforcement,
  localBackendCapabilities,
  remoteBackendCapabilities,
  requireBackendCapability,
  resolveRequestedNetworkMode,
} from '../infrastructure/capabilities';
import {
  computeDueSlots,
  isValidTimeZone,
  nextOccurrence,
  parseSchedule,
  ScheduleError,
} from '../infrastructure/schedule';

function githubPolicy(overrides: Record<string, unknown> = {}) {
  return credentialPolicySchema.parse({
    reference: 'github-token',
    scope: 'agent',
    ownerTenantId: 'tenant-a',
    subjectId: 'agent-1',
    allowedOrigins: [
      { scheme: 'https', host: 'api.github.com', port: 443, pathPrefix: '/user', methods: ['GET'] },
    ],
    ...overrides,
  });
}

describe('scoped credential policies', () => {
  it('authorizes only the declared origin, path and method for the owning subject', () => {
    const policy = githubPolicy();
    const base = { tenantId: 'tenant-a', agentProfileId: 'agent-1', url: 'https://api.github.com/user', method: 'GET' };
    expect(authorizeCredentialUse(policy, base)).toEqual({ allowed: true });

    expect(authorizeCredentialUse(policy, { ...base, url: 'https://api.github.com/repos/other' })).toEqual({
      allowed: false,
      reason: 'destination_not_authorized',
    });
    expect(authorizeCredentialUse(policy, { ...base, method: 'POST' })).toEqual({
      allowed: false,
      reason: 'destination_not_authorized',
    });
    expect(authorizeCredentialUse(policy, { ...base, agentProfileId: 'agent-2' })).toEqual({
      allowed: false,
      reason: 'subject_mismatch',
    });
    expect(authorizeCredentialUse(policy, { ...base, tenantId: 'tenant-b' })).toEqual({
      allowed: false,
      reason: 'scope_mismatch',
    });
    expect(authorizeCredentialUse(policy, { ...base, url: 'https://evil.example/user' })).toEqual({
      allowed: false,
      reason: 'destination_not_authorized',
    });
    expect(authorizeCredentialUse(policy, { ...base, url: 'http://api.github.com/user' })).toEqual({
      allowed: false,
      reason: 'unsupported_url',
    });
  });

  it('fails closed for empty destinations, expiration and revocation', () => {
    const empty = githubPolicy({ allowedOrigins: [] });
    expect(
      authorizeCredentialUse(empty, {
        tenantId: 'tenant-a',
        agentProfileId: 'agent-1',
        url: 'https://api.github.com/user',
        method: 'GET',
      }),
    ).toEqual({ allowed: false, reason: 'destination_not_authorized' });

    const expiring = githubPolicy({ expiresAt: 1_000 });
    const request = {
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      url: 'https://api.github.com/user',
      method: 'GET',
    };
    expect(authorizeCredentialUse(expiring, { ...request, now: 1_001 })).toEqual({ allowed: false, reason: 'expired' });
    expect(authorizeCredentialUse(expiring, { ...request, now: 999 })).toEqual({ allowed: true });

    const revoked = githubPolicy({ revokedAt: 500 });
    expect(authorizeCredentialUse(revoked, { ...request, now: 600 })).toEqual({ allowed: false, reason: 'revoked' });
  });

  it('builds non-secret placeholders', () => {
    expect(credentialPlaceholder('github-token')).toBe('APCHAT_PLACEHOLDER_GITHUB_TOKEN');
    expect(containsPlaceholder('Bearer APCHAT_PLACEHOLDER_GITHUB_TOKEN')).toBe(true);
    expect(containsPlaceholder('Bearer ghp_realsecret')).toBe(false);
  });
});

describe('egress destination policy', () => {
  it('defaults to deny and enforces the exact host allowlist with wildcard subdomains', () => {
    expect(evaluateEgressRequest({ mode: 'none' }, { url: 'https://api.github.com/user' })).toMatchObject({
      allowed: false,
      reason: 'network_disabled',
    });

    const restricted = { mode: 'destination-restricted' as const, allowedHosts: ['api.github.com', '*.example.com'] };
    expect(
      evaluateEgressRequest(restricted, { url: 'https://api.github.com/user', resolvedAddresses: ['140.82.121.6'] }),
    ).toMatchObject({ allowed: true });

    expect(evaluateEgressRequest(restricted, { url: 'https://evil.test/x' })).toMatchObject({
      allowed: false,
      reason: 'host_not_allowed',
    });
    expect(evaluateEgressRequest(restricted, { url: 'https://example.com/x' })).toMatchObject({
      allowed: false,
      reason: 'host_not_allowed',
    });
    expect(evaluateEgressRequest(restricted, { url: 'https://api.example.com/x' })).toMatchObject({ allowed: true });

    const open = { mode: 'open' as const };
    expect(evaluateEgressRequest(open, { url: 'https://api.github.com/user' })).toMatchObject({ allowed: true });
  });

  it('blocks private networks, loopback, metadata addresses, IPv6 edge cases and URL credentials', () => {
    expect(isPublicDestinationAddress('140.82.121.6')).toBe(true);
    expect(isPublicDestinationAddress('127.0.0.1')).toBe(false);
    expect(isPublicDestinationAddress('10.1.2.3')).toBe(false);
    expect(isPublicDestinationAddress('172.16.0.5')).toBe(false);
    expect(isPublicDestinationAddress('192.168.1.1')).toBe(false);
    expect(isPublicDestinationAddress('169.254.169.254')).toBe(false);
    expect(isPublicDestinationAddress('100.64.0.1')).toBe(false);
    expect(isPublicDestinationAddress('::1')).toBe(false);
    expect(isPublicDestinationAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicDestinationAddress('fc00::1')).toBe(false);
    expect(isPublicDestinationAddress('fe80::1')).toBe(false);
    expect(isPublicDestinationAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicDestinationAddress('not-an-address')).toBe(false);

    const open = { mode: 'open' as const };
    expect(evaluateEgressRequest(open, { url: 'http://127.0.0.1/' })).toMatchObject({
      allowed: false,
      reason: 'destination_not_public',
    });
    expect(evaluateEgressRequest(open, { url: 'http://169.254.169.254/latest/meta-data' })).toMatchObject({
      allowed: false,
      reason: 'destination_not_public',
    });
    expect(evaluateEgressRequest(open, { url: 'http://localhost/' })).toMatchObject({
      allowed: false,
      reason: 'destination_not_public',
    });
    expect(evaluateEgressRequest(open, { url: 'https://example.com/', resolvedAddresses: ['10.0.0.7'] })).toMatchObject({
      allowed: false,
      reason: 'destination_not_public',
    });
    expect(evaluateEgressRequest(open, { url: 'https://user:pass@example.com/' })).toMatchObject({
      allowed: false,
      reason: 'credentials_in_url',
    });
    expect(evaluateEgressRequest(open, { url: 'https://example.com:8443/' })).toMatchObject({
      allowed: false,
      reason: 'unsupported_port',
    });
    expect(evaluateEgressRequest(open, { url: 'ftp://example.com/' })).toMatchObject({
      allowed: false,
      reason: 'unsupported_scheme',
    });
    expect(evaluateEgressRequest(open, { url: 'http://[::1]/' })).toMatchObject({
      allowed: false,
      reason: 'destination_not_public',
    });
  });

  it('revalidates redirects against the same policy', () => {
    const policy = { mode: 'destination-restricted' as const, allowedHosts: ['api.github.com'] };
    expect(
      evaluateRedirect(policy, 'https://api.github.com/user', '/repos', ['140.82.121.6']),
    ).toMatchObject({ allowed: true });
    expect(evaluateRedirect(policy, 'https://api.github.com/user', 'https://evil.example/steal')).toMatchObject({
      allowed: false,
      reason: 'redirect_not_allowed',
    });
    expect(evaluateRedirect(policy, 'https://api.github.com/user', 'http://127.0.0.1/')).toMatchObject({
      allowed: false,
      reason: 'redirect_not_allowed',
    });
  });
});

describe('credential placeholder substitution', () => {
  const placeholder = credentialPlaceholder('github-token');
  const allowlist = { mode: 'destination-restricted' as const, allowedHosts: ['api.github.com'] };

  it('substitutes only on an authorized request and never returns secret values as references', () => {
    const result = substituteCredentialPlaceholders({
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}`, Accept: 'application/json' },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => 'ghp_current_secret_value',
      resolvedAddresses: ['140.82.121.6'],
      now: 100,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.headers.Authorization).toBe('Bearer ghp_current_secret_value');
    expect(result.headers.Accept).toBe('application/json');
    expect(result.referencesUsed).toEqual(['github-token']);
    // Audit metadata carries only the reference name, never the resolved value.
    expect(result.referencesUsed.join(' ')).not.toContain('ghp_');
    expect(Object.keys(result.headers)).not.toContain('X-Credential');
  });

  it('refuses unauthorized destinations, revoked credentials and framing headers', () => {
    const unauthorized = substituteCredentialPlaceholders({
      url: 'https://api.github.com/repos/other',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}` },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => 'ghp_secret',
    });
    expect(unauthorized.ok).toBe(false);

    const blockedHost = substituteCredentialPlaceholders({
      url: 'https://evil.example/user',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}` },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => 'ghp_secret',
    });
    expect(blockedHost.ok).toBe(false);

    const revoked = substituteCredentialPlaceholders({
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}` },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy({ revokedAt: 50 })]]),
      resolveSecret: () => 'ghp_secret',
      now: 100,
    });
    expect(revoked.ok).toBe(false);

    const framing = substituteCredentialPlaceholders({
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: { Host: placeholder },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => 'ghp_secret',
      now: 100,
    });
    expect(framing.ok).toBe(false);

    const noNetwork = substituteCredentialPlaceholders({
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}` },
      policy: { mode: 'none' },
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => 'ghp_secret',
      now: 100,
    });
    expect(noNetwork.ok).toBe(false);
  });

  it('uses the currently resolved secret for rotation and redacts secrets from text', () => {
    let secret = 'ghp_old_secret_value';
    const request = {
      url: 'https://api.github.com/user',
      method: 'GET',
      headers: { Authorization: `Bearer ${placeholder}` },
      policy: allowlist,
      tenantId: 'tenant-a',
      agentProfileId: 'agent-1',
      credentialPolicies: new Map([['github-token', githubPolicy()]]),
      resolveSecret: () => secret,
      now: 100,
    };
    const before = substituteCredentialPlaceholders(request);
    expect(before.ok && before.headers.Authorization).toBe('Bearer ghp_old_secret_value');
    secret = 'ghp_new_secret_value';
    const after = substituteCredentialPlaceholders(request);
    expect(after.ok && after.headers.Authorization).toBe('Bearer ghp_new_secret_value');

    expect(redactSecrets('failed with ghp_new_secret_value in header', [secret, '', null])).toBe(
      'failed with [REDACTED] in header',
    );
  });
});

describe('explicit backend capabilities', () => {
  it('never widens a restricted workspace to open networking when the backend lacks per-host control', () => {
    const local = localBackendCapabilities({ enforced: true, filesystemIsolation: true, networkIsolation: true });
    expect(local.perHostNetworkPolicy).toBe(false);
    expect(local.networkIsolation).toBe('open');

    const requested = resolveRequestedNetworkMode({ networkMode: 'restricted', allowedHosts: ['api.github.com'] });
    expect(requested).toEqual({ mode: 'restricted', allowedHosts: ['api.github.com'] });
    const enforcement = checkNetworkPolicyEnforcement(local, requested);
    expect(enforcement.enforceable).toBe(false);
    expect(enforcement.effectiveMode).toBe('open');
    expect(enforcement.reason).toContain('per-host');

    expect(resolveRequestedNetworkMode({ networkMode: 'restricted', allowedHosts: [] })).toEqual({
      mode: 'none',
      allowedHosts: [],
    });
    expect(resolveRequestedNetworkMode({ networkMode: 'open', allowedHosts: ['ignored.example'] })).toEqual({
      mode: 'open',
      allowedHosts: [],
    });
  });

  it('reports remote backend capabilities honestly and fails closed for substitution', () => {
    expect(checkCredentialSubstitutionSupport(localBackendCapabilities({ enforced: true, filesystemIsolation: true, networkIsolation: true }))).toMatchObject({
      supported: false,
      capability: 'credentialSubstitution',
    });
    expect(requireBackendCapability(localBackendCapabilities({ enforced: false, filesystemIsolation: false, networkIsolation: false }), 'filesystemIsolation')).toMatchObject({
      supported: false,
    });

    const remote = remoteBackendCapabilities({ available: true, provider: 'remote-sandbox', supportsExactHostPolicy: true });
    expect(checkNetworkPolicyEnforcement(remote, { mode: 'restricted', allowedHosts: ['api.github.com'] })).toEqual({
      enforceable: true,
      reason: null,
      effectiveMode: 'destination-restricted',
    });
    expect(checkCredentialSubstitutionSupport(remote).supported).toBe(false);

    const unavailable = remoteBackendCapabilities({ available: false, provider: 'remote-sandbox', supportsExactHostPolicy: true });
    expect(unavailable.filesystemIsolation).toBe(false);
    expect(unavailable.networkIsolation).toBe('none');
    expect(unavailable.snapshots).toBe(false);
  });
});

describe('schedule parsing and occurrence grids', () => {
  it('fires on its own grid and handles time zones', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0);
    const every = parseSchedule('@every 4h');
    expect(nextOccurrence(every, base, 'UTC', base)).toBe(base + 4 * 3_600_000);
    expect(nextOccurrence(every, base + 4 * 3_600_000, 'UTC', base)).toBe(base + 8 * 3_600_000);
    expect(nextOccurrence(every, base + 1, 'UTC', base)).toBe(base + 4 * 3_600_000);

    const weekdays = parseSchedule('0 9 * * 1-5');
    const fridayMorning = Date.UTC(2026, 0, 2, 10, 0, 0);
    expect(nextOccurrence(weekdays, fridayMorning, 'UTC')).toBe(Date.UTC(2026, 0, 5, 9, 0, 0));

    const daily = parseSchedule('0 9 * * *');
    expect(nextOccurrence(daily, base, 'America/New_York')).toBe(Date.UTC(2026, 0, 1, 14, 0, 0));
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => parseSchedule('not a schedule')).toThrow(ScheduleError);
  });

  it('applies skip, once and bounded all catch-up policies', () => {
    const base = Date.UTC(2026, 0, 5, 0, 0, 0);
    const schedule = parseSchedule('@every 1h');
    const now = base + 3 * 3_600_000 + 30 * 60_000;
    const common = { schedule, anchorMs: base, lastScheduledMs: null, nowMs: now, timeZone: 'UTC' } as const;

    const skipped = computeDueSlots({ ...common, missedPolicy: 'skip', maxCatchup: 100 });
    expect(skipped.slots).toEqual([]);
    expect(skipped.skipped).toBe(3);
    expect(skipped.cursorMs).toBe(base + 3 * 3_600_000);

    const once = computeDueSlots({ ...common, missedPolicy: 'once', maxCatchup: 100 });
    expect(once.slots).toEqual([base + 3 * 3_600_000]);
    expect(once.skipped).toBe(2);

    const all = computeDueSlots({ ...common, missedPolicy: 'all', maxCatchup: 2 });
    expect(all.slots).toEqual([base + 3_600_000, base + 2 * 3_600_000]);
    expect(all.pendingOverflow).toBe(true);
    expect(all.cursorMs).toBe(base + 2 * 3_600_000);

    const at = parseSchedule(`@at ${new Date(base + 3_600_000).toISOString()}`);
    expect(
      computeDueSlots({
        schedule: at,
        anchorMs: base,
        lastScheduledMs: null,
        nowMs: base + 3_600_000,
        timeZone: 'UTC',
        missedPolicy: 'skip',
        maxCatchup: 10,
      }).slots,
    ).toEqual([base + 3_600_000]);
    expect(
      computeDueSlots({
        schedule: at,
        anchorMs: base,
        lastScheduledMs: base + 3_600_000,
        nowMs: base + 7_200_000,
        timeZone: 'UTC',
        missedPolicy: 'skip',
        maxCatchup: 10,
      }).slots,
    ).toEqual([]);
  });
});
