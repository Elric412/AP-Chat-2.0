/**
 * Network and process policy for external capabilities.
 *
 * A remote MCP endpoint is an operator-supplied URL that the host will call
 * with credentials attached. That makes URL validation a security control, not
 * a convenience: scheme allow-list, no userinfo, no loopback/link-local/private
 * address unless the operator opts in for that server, and a final-URL check
 * after redirects so a public hostname cannot bounce the request into the
 * metadata service.
 *
 * Local stdio servers are processes. They get an explicit executable, an
 * argument vector that is never shell-interpreted, a restricted environment,
 * a contained working directory and a hard lifetime.
 */

import { McpTransportError } from './jsonrpc';

const BLOCKED_IPV4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.0\./,
  /^192\.168\./,
  /^198\.(1[89])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^2(2[4-9]|3\d)\./,
  /^24\d\./,
  /^255\./,
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

export interface UrlPolicy {
  /** Operator opt-in for a self-hosted server on a private address. */
  allowPrivateNetwork?: boolean;
  /** Extra hostnames the deployment explicitly trusts (exact match). */
  allowedHosts?: readonly string[];
}

export interface UrlValidation {
  ok: boolean;
  url?: URL;
  reason?: string;
}

export function validateEndpointUrl(raw: string, policy: UrlPolicy = {}): UrlValidation {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'endpoint is not a valid absolute URL' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, reason: `scheme ${url.protocol} is not allowed; use http(s)` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials in the URL are not allowed; use a credential reference' };
  }
  if (url.hash) {
    return { ok: false, reason: 'endpoint must not carry a fragment' };
  }
  const host = url.hostname.toLowerCase();
  if (policy.allowedHosts?.some((allowed) => allowed.toLowerCase() === host)) {
    return { ok: true, url };
  }
  if (policy.allowPrivateNetwork) return { ok: true, url };
  if (isBlockedHost(host)) {
    return {
      ok: false,
      reason: `host ${host} is a private, loopback or link-local address; set allowPrivateNetwork for a self-hosted server`,
    };
  }
  if (isBlockedIpv6(host)) {
    return {
      ok: false,
      reason: `host ${host} is a private or link-local IPv6 address; set allowPrivateNetwork for a self-hosted server`,
    };
  }
  return { ok: true, url };
}

/** A redirect target must satisfy the same policy as the original endpoint. */
export function assertSameOriginAfterRedirect(initial: URL, finalUrl: string, policy: UrlPolicy): void {
  const validated = validateEndpointUrl(finalUrl, policy);
  if (!validated.ok) {
    throw new McpTransportError(`redirect to a disallowed endpoint: ${validated.reason}`, 'network');
  }
  const final = validated.url!;
  if (final.protocol === 'http:' && initial.protocol === 'https:') {
    throw new McpTransportError('refusing to downgrade an https endpoint to http via redirect', 'network');
  }
}

function isBlockedHost(host: string): boolean {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host === '::1' || host === '[::1]') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return BLOCKED_IPV4.some((pattern) => pattern.test(host));
  }
  // `.internal`, `.local`, `.localdomain` are reserved for private use by
  // convention and are a common metadata/host-discovery target.
  if (/\.(internal|local|localdomain|home\.arpa)$/i.test(host)) return true;
  return false;
}

function isBlockedIpv6(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  if (!bare.includes(':')) return false;
  const lower = bare.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) return isBlockedHost(lower.slice('::ffff:'.length));
  return false;
}

/**
 * Optional DNS resolution check. The fetch implementation resolves the name
 * again, so this narrows the rebinding window rather than closing it; the
 * operator policy above remains the primary control.
 */
export async function assertHostResolvesPublic(host: string): Promise<void> {
  let lookup: (hostname: string, options: { all: true }) => Promise<Array<{ address: string }>>;
  try {
    ({ lookup } = await import('node:dns/promises'));
  } catch {
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch (error) {
    throw new McpTransportError(`DNS lookup failed for ${host}: ${error instanceof Error ? error.message : String(error)}`, 'network');
  }
  for (const entry of addresses) {
    if (isBlockedHost(entry.address) || isBlockedIpv6(entry.address)) {
      throw new McpTransportError(`host ${host} resolves to a private address ${entry.address}`, 'network');
    }
  }
}

// ─── Local process policy ──────────────────────────────────────────────

/** The only environment names a stdio server inherits unless configured. */
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HOME'];

/** Names that can redirect the dynamic linker or inject startup code. */
const DANGEROUS_ENV = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
]);

export interface StdioPolicy {
  /** Absolute directory roots a command's cwd must live under. */
  allowedRoots: readonly string[];
  /** Executable names that may be resolved from PATH. */
  allowedCommands?: readonly string[];
}

export interface StdioPlan {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export function planStdioLaunch(
  config: {
    command: string;
    args: string[];
    cwd?: string | null;
    envAllowlist?: string[];
    env?: Record<string, string>;
  },
  policy: StdioPolicy,
  hostEnv: Record<string, string | undefined>,
  pathTools: { resolveOnPath(command: string): string | null; resolvePath(value: string): string; isDirectory(value: string): boolean; contains(root: string, child: string): boolean },
): StdioPlan {
  const command = config.command.trim();
  if (!command) throw new McpTransportError('stdio command is required', 'protocol');
  if (command.includes('\0') || command.includes('\n')) {
    throw new McpTransportError('stdio command contains control characters', 'protocol');
  }
  if (policy.allowedCommands && !policy.allowedCommands.includes(command) && !command.includes('/')) {
    throw new McpTransportError(`command ${command} is not in the allowed command list`, 'protocol');
  }
  const resolvedCommand = command.includes('/') ? pathTools.resolvePath(command) : pathTools.resolveOnPath(command);
  if (!resolvedCommand) {
    throw new McpTransportError(`command ${command} was not found on PATH`, 'protocol');
  }
  for (const arg of config.args) {
    if (arg.includes('\0')) throw new McpTransportError('stdio argument contains a NUL byte', 'protocol');
    // A shell is never used, so metacharacters would be inert. They are still
    // rejected: an operator who writes `sh -c`-style arguments has
    // misunderstood the transport, and failing at configuration time is safer
    // than running something different from what the preview showed.
    if (/[;&|`]|\$\(|\)\s*\{|\n|\r/.test(arg)) {
      throw new McpTransportError(`stdio argument looks like shell syntax: ${arg.slice(0, 40)}`, 'protocol');
    }
  }
  const cwd = config.cwd ? pathTools.resolvePath(config.cwd) : policy.allowedRoots[0];
  if (!cwd || !pathTools.isDirectory(cwd)) {
    throw new McpTransportError('stdio working directory does not exist', 'protocol');
  }
  if (!policy.allowedRoots.some((root) => pathTools.contains(root, cwd))) {
    throw new McpTransportError('stdio working directory is outside the allowed workspace roots', 'protocol');
  }
  const env: Record<string, string> = { MCP_TRANSPORT: 'stdio' };
  const allowlist = config.envAllowlist ?? DEFAULT_ENV_ALLOWLIST;
  for (const name of allowlist) {
    if (DANGEROUS_ENV.has(name.toUpperCase())) continue;
    const value = hostEnv[name];
    if (typeof value === 'string') env[name] = value;
  }
  for (const [name, value] of Object.entries(config.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new McpTransportError(`environment name ${name} is not a valid identifier`, 'protocol');
    }
    if (DANGEROUS_ENV.has(name.toUpperCase())) {
      throw new McpTransportError(`environment name ${name} can inject code into the child`, 'protocol');
    }
    env[name] = value;
  }
  return { command: resolvedCommand, args: [...config.args], cwd, env };
}
