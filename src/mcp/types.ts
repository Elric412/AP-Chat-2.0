/**
 * MCP Ecosystem Hub — persisted contracts.
 *
 * These types describe *configuration and observed state*, never authority:
 * a server record says what an operator configured and what the server last
 * advertised. Whether a capability may run is decided by APX grants and the
 * execution kernel, exactly as for every other provider.
 *
 * Remote data (descriptions, schemas, prompts, resources) is untrusted. It is
 * stored with a fingerprint so a change can be noticed, and it is never
 * evaluated, imported or executed.
 */

export const MCP_HUB_SCHEMA_VERSION = 1;

/** The protocol revisions this client speaks, newest first. */
export const MCP_PROTOCOL_VERSIONS = ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'] as const;
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number];

export const MCP_MODERN_PROTOCOL_VERSION = '2026-07-28' as const;
export const MCP_LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** Negotiated wire era. Modern servers use discovery; legacy servers use initialize. */
export type McpProtocolEra = 'modern' | 'legacy';

export type McpConfigScope = 'user' | 'project' | 'local' | 'organization';

export type McpTransportKind = 'streamable-http' | 'stdio' | 'http-sse-legacy';

export type McpConnectionStatus =
  | 'unconfigured'
  | 'disabled'
  | 'connecting'
  | 'connected'
  | 'degraded'
  | 'failed'
  | 'disconnected';

export const VALID_MCP_CONNECTION_TRANSITIONS: Readonly<Record<McpConnectionStatus, readonly McpConnectionStatus[]>> = {
  unconfigured: ['disabled', 'disconnected', 'connecting', 'failed'],
  disabled: ['disconnected', 'connecting'],
  connecting: ['connected', 'degraded', 'failed', 'disconnected', 'disabled'],
  connected: ['degraded', 'connecting', 'failed', 'disconnected', 'disabled'],
  degraded: ['connected', 'connecting', 'failed', 'disconnected', 'disabled'],
  failed: ['connecting', 'disconnected', 'disabled'],
  disconnected: ['connecting', 'connected', 'failed', 'disabled'],
};

export function canTransitionMcpConnection(from: McpConnectionStatus, to: McpConnectionStatus): boolean {
  if (from === to) return true;
  return VALID_MCP_CONNECTION_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface McpHttpConfig {
  /** Absolute http(s) URL of the MCP endpoint. */
  url: string;
  /** Extra request headers that are not credentials (tenant routing, etc.). */
  headers?: Record<string, string>;
  /**
   * Name of the host credential holding a bearer token. The value is never
   * stored here and never returned by any route.
   */
  credentialRef?: string | null;
  /** Operator override for self-hosted servers on a private address. */
  allowPrivateNetwork?: boolean;
}

export interface McpStdioConfig {
  /** Absolute path or PATH-resolvable executable. Never shell-interpreted. */
  command: string;
  args: string[];
  /** Working directory, must be a configured allowed root. */
  cwd?: string | null;
  /** Environment variable *names* inherited from the host. Values are not stored. */
  envAllowlist?: string[];
  /** Literal environment entries, intended for non-secret configuration. */
  env?: Record<string, string>;
  /** Wall-clock budget for one request. */
  timeoutMs?: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  description: string;
  transport: McpTransportKind;
  http?: McpHttpConfig;
  stdio?: McpStdioConfig;
  /** Publisher shown to the user before approval. */
  publisher?: string;
  /** Server-declared display name, learned at initialize. */
  serverName?: string | null;
  /** Whether the operator has enabled this server for use. */
  enabled: boolean;
  /** Configuration scope; older records default to user scope at read time. */
  scope?: McpConfigScope;
  /** Owning user for tenancy partitioning. Absent means the legacy shared inventory. */
  ownerUserId?: string | null;
  /** Owning workspace for tenancy partitioning. */
  workspaceId?: string | null;
  /** Project-defined servers start only when this is explicitly true. */
  trusted?: boolean;
  /** Configuration revision, bumped on every edit. */
  configVersion: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Normalized tool descriptor. `remoteName` is the wire name we must send. */
export interface McpToolDescriptor {
  /** Deterministic `${serverId}__${remoteName}` model-facing name. */
  namespacedName: string;
  remoteName: string;
  serverId: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: McpToolAnnotations;
  /** Stable hash of the security-relevant surface (name, description, schemas). */
  fingerprint: string;
  version: string;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  title?: string | null;
  description?: string | null;
  mimeType?: string | null;
  size?: number | null;
  fingerprint: string;
}

export interface McpResourceTemplateDescriptor {
  uriTemplate: string;
  name: string;
  title?: string | null;
  description?: string | null;
  mimeType?: string | null;
  fingerprint: string;
}

export interface McpPromptArgument {
  name: string;
  description?: string | null;
  required: boolean;
}

export interface McpPromptDescriptor {
  name: string;
  title?: string | null;
  description?: string | null;
  arguments: McpPromptArgument[];
  fingerprint: string;
}

export interface McpCapabilitySnapshot {
  protocolVersion: McpProtocolVersion;
  era?: McpProtocolEra;
  supportedVersions?: string[];
  serverName: string | null;
  serverVersion: string | null;
  instructions: string | null;
  tools: McpToolDescriptor[];
  resources: McpResourceDescriptor[];
  resourceTemplates: McpResourceTemplateDescriptor[];
  prompts: McpPromptDescriptor[];
  /** Which categories the server declared at initialize. */
  declared: { tools: boolean; resources: boolean; prompts: boolean; logging: boolean };
  fetchedAt: number;
}

export interface McpHealthInfo {
  status: 'healthy' | 'degraded' | 'unavailable';
  checkedAt: number;
  latencyMs: number;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface McpServerState {
  status: McpConnectionStatus;
  protocolEra?: McpProtocolEra | null;
  lastConnectedAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  health: McpHealthInfo;
  snapshot: McpCapabilitySnapshot | null;
  /** Fingerprints of capabilities whose schema/description changed since approval. */
  changedCapabilities: Array<{ kind: 'tool' | 'resource' | 'prompt'; name: string; at: number; previous: string; current: string }>;
}

export interface McpDiagnosticEntry {
  at: number;
  level: 'info' | 'warn' | 'error';
  serverId: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface McpServerRecord {
  config: McpServerConfig;
  state: McpServerState;
}

export interface McpPersistedState {
  schemaVersion: number;
  servers: McpServerRecord[];
  diagnostics: McpDiagnosticEntry[];
  /** Server IDs whose discovered capabilities have been reviewed and approved. */
  approvals: McpApprovalRecord[];
}

export interface McpApprovalRecord {
  serverId: string;
  /** Fingerprint of the whole capability snapshot the user approved. */
  snapshotFingerprint: string;
  approvedBy: string;
  approvedAt: number;
  /** Per-capability fingerprints approved at that moment. */
  capabilities: Record<string, string>;
}

// ─── Public API shapes (never include credential values) ───────────────

export interface McpServerView {
  id: string;
  name: string;
  description: string;
  transport: McpTransportKind;
  endpoint: string;
  publisher: string | null;
  enabled: boolean;
  configVersion: number;
  hasCredential: boolean;
  status: McpConnectionStatus;
  health: McpHealthInfo;
  lastConnectedAt: number | null;
  lastError: string | null;
  protocolVersion: string | null;
  protocolEra?: McpProtocolEra | null;
  scope?: McpConfigScope | null;
  ownerUserId?: string | null;
  workspaceId?: string | null;
  trusted?: boolean;
  serverName: string | null;
  counts: { tools: number; resources: number; resourceTemplates: number; prompts: number };
  changedCapabilities: McpServerState['changedCapabilities'];
  approved: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface McpCapabilityView {
  serverId: string;
  serverName: string;
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  namespacedName: string | null;
  title: string;
  description: string;
  fingerprint: string;
  changed: boolean;
  approved: boolean;
  /** Contract metadata derived locally; the remote schema is not authority. */
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  annotations?: McpToolAnnotations;
  mimeType?: string | null;
  arguments?: McpPromptArgument[];
  apxCapabilityId: string | null;
}
