/**
 * Scoped credential references and their authorization policy.
 *
 * An agent holds a reference (a name in the vault), never a secret value. Using
 * a reference is authorized per request against an explicit destination policy:
 * scheme, host, port, optional path prefix and method. A repository URL grants
 * access to that origin only, not every service on the same host.
 *
 * Revocation and expiration are checked on every use, so rotating or removing a
 * credential takes effect without recreating the sandbox.
 */

import { z } from 'zod';

export const credentialScopeSchema = z.enum(['user', 'project', 'agent', 'integration', 'shared']);
export type CredentialScope = z.infer<typeof credentialScopeSchema>;

export const credentialDestinationSchema = z
  .object({
    /** Only https is accepted for credential substitution. */
    scheme: z.literal('https'),
    host: z.string().trim().min(1).max(253),
    port: z.number().int().min(1).max(65535).default(443),
    pathPrefix: z.string().max(500).optional(),
    methods: z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])).optional(),
  })
  .strict();
export type CredentialDestination = z.infer<typeof credentialDestinationSchema>;

export const credentialPolicySchema = z
  .object({
    reference: z.string().trim().min(1).max(200),
    scope: credentialScopeSchema,
    ownerTenantId: z.string().trim().min(1).max(200),
    /** Bindings onto a specific agent or integration when the scope needs one. */
    subjectId: z.string().trim().min(1).max(200).optional(),
    /** Empty means the credential authorizes nothing (fail closed). */
    allowedOrigins: z.array(credentialDestinationSchema).max(32),
    placeholder: z.string().trim().min(1).max(200).optional(),
    expiresAt: z.number().int().nonnegative().optional(),
    revokedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type CredentialPolicy = z.infer<typeof credentialPolicySchema>;

export interface CredentialUseRequest {
  readonly tenantId: string;
  readonly agentProfileId?: string;
  readonly integrationId?: string;
  readonly url: string;
  readonly method: string;
  readonly now?: number;
}

export type CredentialUseDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason:
        | 'scope_mismatch'
        | 'subject_mismatch'
        | 'revoked'
        | 'expired'
        | 'unsupported_url'
        | 'destination_not_authorized';
    };

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

function matchesDestination(
  destination: CredentialDestination,
  parsed: URL,
  method: string,
): boolean {
  if (destination.scheme !== parsed.protocol.replace(/:$/, '')) return false;
  if (normalizeHost(destination.host) !== normalizeHost(parsed.hostname)) return false;
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (destination.port !== port) return false;
  if (destination.methods && !(destination.methods as readonly string[]).includes(method.toUpperCase())) return false;
  if (destination.pathPrefix) {
    const normalizedPrefix = destination.pathPrefix.endsWith('/') ? destination.pathPrefix : `${destination.pathPrefix}/`;
    const path = parsed.pathname;
    if (path !== destination.pathPrefix && !`${path}/`.startsWith(normalizedPrefix)) return false;
  }
  return true;
}

/** Authorize one credential use. Every failure is closed and names its cause. */
export function authorizeCredentialUse(
  policy: CredentialPolicy,
  request: CredentialUseRequest,
): CredentialUseDecision {
  if (policy.ownerTenantId !== request.tenantId) return { allowed: false, reason: 'scope_mismatch' };
  if (policy.scope === 'agent' && policy.subjectId && policy.subjectId !== request.agentProfileId) {
    return { allowed: false, reason: 'subject_mismatch' };
  }
  if (policy.scope === 'integration' && policy.subjectId && policy.subjectId !== request.integrationId) {
    return { allowed: false, reason: 'subject_mismatch' };
  }
  const now = request.now ?? Date.now();
  if (policy.revokedAt !== undefined && policy.revokedAt <= now) return { allowed: false, reason: 'revoked' };
  if (policy.expiresAt !== undefined && policy.expiresAt <= now) return { allowed: false, reason: 'expired' };
  if (policy.allowedOrigins.length === 0) return { allowed: false, reason: 'destination_not_authorized' };

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return { allowed: false, reason: 'unsupported_url' };
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return { allowed: false, reason: 'unsupported_url' };
  }
  const matched = policy.allowedOrigins.some((destination) => matchesDestination(destination, parsed, request.method));
  return matched ? { allowed: true } : { allowed: false, reason: 'destination_not_authorized' };
}

/**
 * Stable non-secret placeholder for a credential binding. It is safe to inject
 * into a workspace environment or git config; the egress proxy swaps it for the
 * resolved secret only on an authorized request.
 */
export function credentialPlaceholder(reference: string): string {
  const normalized = reference.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return `APCHAT_PLACEHOLDER_${normalized || 'CREDENTIAL'}`;
}

export const PLACEHOLDER_PATTERN = /APCHAT_PLACEHOLDER_[A-Z0-9_]{1,120}/g;

/** True when the value carries a placeholder rather than a literal credential. */
export function containsPlaceholder(value: string): boolean {
  PLACEHOLDER_PATTERN.lastIndex = 0;
  return PLACEHOLDER_PATTERN.test(value);
}
