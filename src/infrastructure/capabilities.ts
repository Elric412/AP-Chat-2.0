/**
 * Explicit backend capability model.
 *
 * A capability is not supported because an interface has its name. Every
 * workspace backend reports exactly what it can enforce, and a caller that needs
 * a guarantee the backend cannot provide either gets an explicit unsupported
 * result or fails closed when the operation is security-relevant.
 *
 * Network access has three distinct states, not two:
 * - `none`: no network at all;
 * - `destination-restricted`: only declared hosts may be reached, and the backend
 *   must be able to enforce that per request;
 * - `open`: unrestricted network.
 * Calling a restricted workspace "open" because it lacks a proxy is how a
 * policy silently degrades.
 */

export type NetworkIsolationMode = 'none' | 'destination-restricted' | 'open';

export interface BackendCapabilityReport {
  readonly backend: string;
  readonly filesystemIsolation: boolean;
  /** Strongest network guarantee the backend can actually enforce. */
  readonly networkIsolation: NetworkIsolationMode;
  readonly perHostNetworkPolicy: boolean;
  readonly credentialSubstitution: boolean;
  readonly snapshots: boolean;
  readonly vmSnapshots: boolean;
  readonly sandboxClone: boolean;
  readonly processSuspend: boolean;
  readonly durableRecovery: boolean;
}

export type BackendCapabilityName =
  | 'filesystemIsolation'
  | 'perHostNetworkPolicy'
  | 'credentialSubstitution'
  | 'snapshots'
  | 'vmSnapshots'
  | 'sandboxClone'
  | 'processSuspend'
  | 'durableRecovery';

export type CapabilityCheck =
  | { readonly supported: true }
  | { readonly supported: false; readonly capability: BackendCapabilityName; readonly reason: string };

export function requireBackendCapability(
  report: BackendCapabilityReport,
  capability: BackendCapabilityName,
): CapabilityCheck {
  if (report[capability]) return { supported: true };
  return {
    supported: false,
    capability,
    reason: `Backend "${report.backend}" cannot enforce ${capability}.`,
  };
}

export interface RequestedNetworkPolicy {
  readonly mode: 'none' | 'restricted' | 'open';
  readonly allowedHosts: readonly string[];
}

/**
 * Map a workspace policy (which only has restricted/open) to the three-state
 * network mode. Restricted with no allowlist means no network; restricted with
 * an allowlist means destination-restricted and needs real enforcement.
 */
export function resolveRequestedNetworkMode(policy: {
  readonly networkMode: 'restricted' | 'open';
  readonly allowedHosts: readonly string[];
}): RequestedNetworkPolicy {
  if (policy.networkMode === 'open') return { mode: 'open', allowedHosts: [] };
  const hosts = policy.allowedHosts.map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (hosts.length === 0) return { mode: 'none', allowedHosts: [] };
  return { mode: 'restricted', allowedHosts: hosts };
}

export interface NetworkPolicyEnforcement {
  readonly enforceable: boolean;
  readonly reason: string | null;
  /** Never true when the backend lacks per-host enforcement. */
  readonly effectiveMode: NetworkIsolationMode;
}

/**
 * Decide whether a backend can enforce the requested network policy.
 *
 * A destination-restricted request on a backend without per-host enforcement is
 * refused rather than widened to open access.
 */
export function checkNetworkPolicyEnforcement(
  report: BackendCapabilityReport,
  requested: RequestedNetworkPolicy,
): NetworkPolicyEnforcement {
  if (requested.mode === 'none') {
    if (report.networkIsolation === 'none') {
      return { enforceable: true, reason: null, effectiveMode: 'none' };
    }
    return {
      enforceable: false,
      reason: `Backend "${report.backend}" can only offer ${report.networkIsolation} networking; it cannot disable network access.`,
      effectiveMode: report.networkIsolation,
    };
  }
  if (requested.mode === 'open') {
    return { enforceable: true, reason: null, effectiveMode: 'open' };
  }
  if (!report.perHostNetworkPolicy) {
    return {
      enforceable: false,
      reason: `Backend "${report.backend}" cannot enforce a per-host allowlist. Route egress through an authenticated proxy or use a backend with per-host filtering.`,
      effectiveMode: report.networkIsolation,
    };
  }
  if (requested.allowedHosts.length === 0) {
    return { enforceable: true, reason: null, effectiveMode: 'none' };
  }
  return { enforceable: true, reason: null, effectiveMode: 'destination-restricted' };
}

/**
 * Credential substitution requires an enforced egress boundary. A backend that
 * cannot intercept outbound requests must fail closed for scoped credentials.
 */
export function checkCredentialSubstitutionSupport(report: BackendCapabilityReport): CapabilityCheck {
  return requireBackendCapability(report, 'credentialSubstitution');
}

/** Honest report for the local Linux workspace runtime (bubblewrap without proxy). */
export function localBackendCapabilities(input: {
  readonly enforced: boolean;
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly ptyAvailable?: boolean;
}): BackendCapabilityReport {
  return {
    backend: input.enforced ? 'local-os-sandbox' : 'trusted-local',
    filesystemIsolation: input.enforced && input.filesystemIsolation,
    // bubblewrap can allow or deny all networking, not a per-host allowlist.
    networkIsolation: input.enforced && input.networkIsolation ? 'open' : 'none',
    perHostNetworkPolicy: false,
    credentialSubstitution: false,
    snapshots: true,
    vmSnapshots: false,
    sandboxClone: input.enforced,
    processSuspend: Boolean(input.ptyAvailable),
    durableRecovery: true,
  };
}

/** Honest report for the remote microVM backend when it is configured. */
export function remoteBackendCapabilities(input: {
  readonly available: boolean;
  readonly provider: string;
  readonly supportsExactHostPolicy: boolean;
}): BackendCapabilityReport {
  return {
    backend: input.provider,
    filesystemIsolation: input.available,
    networkIsolation: input.available ? 'open' : 'none',
    perHostNetworkPolicy: input.available && input.supportsExactHostPolicy,
    credentialSubstitution: false,
    snapshots: input.available,
    vmSnapshots: input.available,
    sandboxClone: input.available,
    processSuspend: false,
    durableRecovery: input.available,
  };
}

/** Human-readable capability lines for diagnostics and the model-facing brief. */
export function describeBackendCapabilities(report: BackendCapabilityReport): string[] {
  const yesNo = (value: boolean): string => (value ? 'yes' : 'no');
  return [
    `Backend: ${report.backend}`,
    `filesystem isolation: ${yesNo(report.filesystemIsolation)}`,
    `network isolation: ${report.networkIsolation}`,
    `per-host network policy: ${yesNo(report.perHostNetworkPolicy)}`,
    `credential substitution: ${yesNo(report.credentialSubstitution)}`,
    `snapshots: ${yesNo(report.snapshots)}; VM snapshots: ${yesNo(report.vmSnapshots)}; clone: ${yesNo(report.sandboxClone)}`,
    `process suspend: ${yesNo(report.processSuspend)}; durable recovery: ${yesNo(report.durableRecovery)}`,
  ];
}
