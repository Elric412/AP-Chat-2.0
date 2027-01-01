/**
 * APX 2.0 — plugin and capability fabric contracts.
 *
 * These types keep five things separate, because conflating them is how plugin
 * systems lose control of authority:
 *
 *   artifact   — an immutable, digests-addressed extension package
 *   instance   — one activation of that artifact in one scope, with config
 *   capability — a typed ability (web search, verification, workflow, …)
 *   provider   — one implementation of a capability contract
 *   invocation — one governed attempt to use a provider
 *
 * Nothing in this module imports Node, React or a provider SDK: the browser may
 * read these shapes, and the durable execution kernel never depends on APX.
 */

import type { EffectSemantics, EvidenceSource, JournalEntry } from '../execution/types';

export const APX_API_VERSION = 'apx/2';
export const APX_RUNTIME_VERSION = 'apx-runtime/2.0.0';
export const APX_POLICY_VERSION = 'apx-policy/2';
export const APX_SNAPSHOT_VERSION = 1;

// ─── Identity and scope ────────────────────────────────────────────────

export type PluginRuntimeType = 'native' | 'declarative' | 'external' | 'developer';

export type ProfileId = 'chat' | 'research' | 'agent' | 'swarm' | 'developer';

/** Fixed scope hierarchy. A plugin may never invent another order. */
export type ScopeKind = 'application' | 'workspace' | 'conversation' | 'agent' | 'run' | 'invocation';

export interface ScopeRef {
  kind: ScopeKind;
  id: string;
  parent?: ScopeRef;
}

// ─── Permissions ───────────────────────────────────────────────────────

export type PermissionId =
  | 'capability.invoke'
  | 'fs.read'
  | 'fs.write'
  | 'network.access'
  | 'workspace.access'
  | 'credential.reference'
  | 'storage.namespace'
  | 'process.exec'
  | 'external.integration'
  | 'ui.contribute'
  | 'resource.limits';

export const PERMISSION_IDS: readonly PermissionId[] = [
  'capability.invoke',
  'fs.read',
  'fs.write',
  'network.access',
  'workspace.access',
  'credential.reference',
  'storage.namespace',
  'process.exec',
  'external.integration',
  'ui.contribute',
  'resource.limits',
] as const;

export interface PermissionRequest {
  permission: PermissionId;
  reason: string;
  /** Required permissions block activation until granted. */
  required: boolean;
}

/**
 * The host's grant record. Only host management code creates these; a plugin,
 * workflow or agent has no API that can widen one.
 */
export interface PermissionGrant {
  id: string;
  instanceId: string;
  pluginId: string;
  permission: PermissionId;
  /** Path prefix the grant applies to. */
  scopePath: string;
  capabilityId?: string | null;
  grantedBy: string;
  grantedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  approvalRef?: string | null;
}

// ─── Capability contracts ──────────────────────────────────────────────

/**
 * Side-effect classification, from least to most consequential. It is a
 * classification of the *declared* contract; the kernel's EffectKind remains
 * the runtime authority and is derived from it.
 */
export type SideEffectClass =
  | 'pure'
  | 'read_only'
  | 'idempotent_write'
  | 'non_idempotent_write'
  | 'destructive';

export const SIDE_EFFECT_ORDER: readonly SideEffectClass[] = [
  'pure',
  'read_only',
  'idempotent_write',
  'non_idempotent_write',
  'destructive',
] as const;

/** Minimal, serializable JSON Schema subset. Validated by `contracts.ts`. */
export type JsonSchema = Record<string, unknown>;

export interface CapabilityContract {
  id: string;
  version: string;
  description: string;
  input: JsonSchema;
  output: JsonSchema;
  sideEffect: SideEffectClass;
  /** Permissions an invocation must hold in addition to `capability.invoke`. */
  requiredPermissions: PermissionId[];
  /** Scope kinds this capability may be invoked from. Omitted means all. */
  scopeKinds?: ScopeKind[];
  profiles?: ProfileId[];
  timeoutMs: number;
  maxConcurrency: number;
  maxOutputChars?: number;
  idempotent: boolean;
  /** True when a crashed attempt can be reconciled by querying provider state. */
  reconcilable?: boolean;
  /** Destructive capabilities never dispatch without exact-action approval. */
  requiresApproval?: boolean;
  /** Major version compatibility for consumers. Defaults to the contract version. */
  contractVersion?: string;
}

export interface ServiceContract {
  name: string;
  version: string;
  description?: string;
}

// ─── Declarative workflows ─────────────────────────────────────────────

export interface WorkflowInput {
  name: string;
  schema: JsonSchema;
  required: boolean;
  description?: string;
}

export interface WorkflowStepInputRef {
  step: string;
  path?: string[];
}

export interface DeclarativeWorkflowStep {
  id: string;
  title: string;
  /** Capability reference, resolved by the host at compile time. */
  capability: { id: string; version?: string };
  /** Literal inputs, or `{ $input: "name" }` placeholders. */
  input: Record<string, unknown>;
  /** Inputs taken from an earlier step's committed output. */
  inputRefs?: Record<string, WorkflowStepInputRef>;
  dependsOn: string[];
  /** Acceptance criterion text; evidence is execution result by default. */
  acceptance?: { description: string; evidence?: EvidenceSource };
}

export interface DeclarativeWorkflow {
  id: string;
  version: string;
  description: string;
  inputs: WorkflowInput[];
  steps: DeclarativeWorkflowStep[];
  /** Profiles in which this workflow may be compiled. */
  profiles: ProfileId[];
  /** Hard ceiling; validated against every step's contract. */
  maxSideEffect: SideEffectClass;
  verification: 'execution_result' | 'none';
}

// ─── Manifests and artifacts ───────────────────────────────────────────

export interface PluginDependency {
  id: string;
  /** Semver range: exact, ^, ~, >= or *. */
  version: string;
  optional?: boolean;
}

export interface ConfigField {
  type: 'string' | 'number' | 'boolean';
  description: string;
  default?: string | number | boolean;
  enum?: Array<string | number | boolean>;
}

export interface PluginActivationConditions {
  /** Profiles in which this plugin may be activated. */
  profiles: ProfileId[];
  /** Scope kinds this plugin may be activated in. */
  scopes?: ScopeKind[];
  /** Additional capability ids that must already be active. */
  requiresCapabilities?: string[];
  /** Service names that must already be provided. */
  requiresServices?: string[];
}

export interface PluginManifest {
  id: string;
  version: string;
  publisher: string;
  apiVersion: string;
  runtime: PluginRuntimeType;
  description: string;
  requires: {
    plugins: PluginDependency[];
    services: string[];
    capabilities: string[];
  };
  activation: PluginActivationConditions;
  provides: {
    services: ServiceContract[];
    capabilities: CapabilityContract[];
    ui: UiContribution[];
  };
  permissions: PermissionRequest[];
  config: Record<string, ConfigField>;
  workflow?: DeclarativeWorkflow;
  external?: {
    protocol: 'mcp' | 'http';
    serverId: string;
    /** Credential reference resolved by the host, never a raw secret. */
    credentialRef?: string;
  };
  integrity: {
    algorithm: 'sha256';
    digest: string;
  };
  /** Provenance recorded at install time. */
  provenance?: {
    source: 'builtin' | 'authored' | 'factory' | 'remote';
    sourceRef?: string;
    createdBy?: string;
  };
}

export type TrustLevel = 'host' | 'user' | 'external' | 'developer';

export interface PluginArtifact {
  /** `${pluginId}@${version}` — identity plus immutability. */
  id: string;
  pluginId: string;
  version: string;
  publisher: string;
  runtime: PluginRuntimeType;
  apiVersion: string;
  manifest: PluginManifest;
  digest: string;
  trust: TrustLevel;
  sealedAt: number;
}

// ─── Lifecycles ────────────────────────────────────────────────────────

export type ArtifactStatus =
  | 'DISCOVERED'
  | 'STAGED'
  | 'VERIFIED'
  | 'INSTALLED'
  | 'DISABLED'
  | 'REMOVAL_PENDING'
  | 'REMOVED'
  | 'FAILED'
  | 'QUARANTINED';

export type InstanceStatus =
  | 'WAITING_FOR_DEPENDENCIES'
  | 'STARTING'
  | 'ACTIVE'
  | 'DRAINING'
  | 'DISPOSED'
  | 'FAILED'
  | 'QUARANTINED';

/**
 * Invocation lifecycle. In APX these are *projections* of the kernel's durable
 * attempt lifecycle — never a second execution journal. The mapping is checked
 * by `lifecycle.ts` so an impossible transition cannot be invented.
 */
export type InvocationStatus =
  | 'QUEUED'
  | 'ADMITTED'
  | 'AUTHORIZED'
  | 'AWAITING_APPROVAL'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'OUTCOME_UNKNOWN';

export type UpdateStatus =
  | 'STAGE_CANDIDATE'
  | 'VALIDATE'
  | 'PREPARE_ACTIVATION'
  | 'COMMIT_GENERATION'
  | 'DRAIN_PREVIOUS'
  | 'DISPOSE_PREVIOUS'
  | 'COMPLETED'
  | 'FAILED'
  | 'ROLLED_BACK';

export interface ArtifactRecord {
  artifactId: string;
  pluginId: string;
  version: string;
  digest: string;
  trust: TrustLevel;
  runtime: PluginRuntimeType;
  status: ArtifactStatus;
  manifest: PluginManifest;
  installedAt: number | null;
  updatedAt: number;
  error?: string | null;
  provenance: {
    source: 'builtin' | 'authored' | 'factory' | 'remote';
    sourceRef?: string;
  };
}

export interface PluginInstance {
  id: string;
  artifactId: string;
  pluginId: string;
  version: string;
  digest: string;
  runtime: PluginRuntimeType;
  status: InstanceStatus;
  enabled: boolean;
  scopePath: string;
  profile: ProfileId;
  config: Record<string, unknown>;
  configHash: string;
  services: string[];
  capabilityIds: string[];
  activatedAt: number | null;
  updatedAt: number;
  error?: string | null;
}

// ─── Registry generations ──────────────────────────────────────────────

export interface GenerationProvider {
  instanceId: string;
  pluginId: string;
  pluginVersion: string;
  artifactDigest: string;
  configHash: string;
  runtime: PluginRuntimeType;
  capability: { id: string; version: string };
  provider: { id: string; version: string };
  /** Deterministic, versioned kernel tool id; the run pin lives here. */
  kernelToolId: string;
  contractHash: string;
  priority: number;
}

export type GenerationStatus = 'staged' | 'active' | 'retired';

export interface RegistryGeneration {
  id: string;
  sequence: number;
  parentId: string | null;
  reason: string;
  status: GenerationStatus;
  createdAt: number;
  retiredAt: number | null;
  providers: GenerationProvider[];
  services: Array<{ name: string; instanceId: string; pluginId: string }>;
  configHashes: Record<string, string>;
}

// ─── Host services / invocation ────────────────────────────────────────

export interface ProviderHealth {
  status: 'healthy' | 'degraded' | 'unavailable';
  checkedAt: number;
  detail?: string | null;
  invocations: number;
  failures: number;
  latencyMs: number;
}

export interface CapabilityInvocationContext {
  invocationId: string;
  runId: string;
  nodeId: string;
  capabilityId: string;
  providerId: string;
  signal: AbortSignal;
  workspaceDir: string;
  artifactDir: string;
  /** Host-mediated credential reference — never a raw secret. */
  credentialRef?: string | null;
  logger: (level: 'info' | 'warn' | 'error', message: string, detail?: Record<string, unknown>) => void;
}

export interface CapabilityImplementationResult {
  output: Record<string, unknown>;
  externalRef?: string | null;
  artifacts?: Array<{ path: string; sha256: string; bytes: number; mime: string; storedPath?: string }>;
}

export interface CapabilityImplementation {
  execute(
    input: Record<string, unknown>,
    ctx: CapabilityInvocationContext,
  ): Promise<CapabilityImplementationResult>;
  /** Only called for reconciled non-idempotent effects. */
  reconcile?(
    logicalActionId: string,
    input: Record<string, unknown>,
    ctx: CapabilityInvocationContext,
  ): Promise<{ state: 'succeeded' | 'failed' | 'unknown'; output?: Record<string, unknown>; externalRef?: string | null }>;
  healthCheck?(): { status: 'healthy' | 'degraded' | 'unavailable'; detail?: string };
}

/** A resolved provider plus the host's runtime handle. Never model-supplied. */
export interface ResolvedProvider {
  generationId: string;
  capabilityId: string;
  capabilityVersion: string;
  contract: CapabilityContract;
  providerId: string;
  providerVersion: string;
  kernelToolId: string;
  instanceId: string;
  pluginId: string;
  artifactDigest: string;
  priority: number;
  rankingScore: number;
  reasons: string[];
}

export interface ResolutionResult {
  ok: boolean;
  provider: ResolvedProvider | null;
  decision: 'resolved' | 'denied' | 'unavailable' | 'incompatible';
  reasons: string[];
  considered: Array<{
    providerId: string;
    kernelToolId: string;
    eligible: boolean;
    reason: string;
    score?: number;
  }>;
}

export interface ApxInvocationRequest {
  userId: string;
  scope: ScopeRef;
  profile: ProfileId;
  capabilityId: string;
  capabilityVersion?: string;
  input: Record<string, unknown>;
  /** Optional explicit provider preference; still revalidated by the resolver. */
  preferredProviderId?: string;
  parentRunId?: string | null;
}

export interface ApxInvocationResult {
  ok: boolean;
  runId: string | null;
  invocationId: string | null;
  status: InvocationStatus;
  verdict: string | null;
  output: Record<string, unknown> | null;
  reasons: string[];
  snapshot: ApxExecutionSnapshot | null;
}

// ─── Durable execution snapshot ────────────────────────────────────────

export interface ApxExecutionSnapshot {
  snapshotVersion: number;
  apxRuntimeVersion: string;
  policyVersion: string;
  runId: string;
  generationId: string;
  profile: ProfileId;
  scopePath: string;
  workflow: { id: string; version: string; artifactDigest: string } | null;
  plugins: Array<{
    instanceId: string;
    pluginId: string;
    version: string;
    artifactDigest: string;
    configHash: string;
    runtime: PluginRuntimeType;
  }>;
  capabilities: Array<{
    capabilityId: string;
    capabilityVersion: string;
    contractHash: string;
  }>;
  providers: Array<{
    capabilityId: string;
    providerId: string;
    providerVersion: string;
    kernelToolId: string;
    instanceId: string;
    artifactDigest: string;
  }>;
  grants: Array<{
    grantId: string;
    permission: PermissionId;
    capabilityId: string | null;
    scopePath: string;
  }>;
  toolSchemaFingerprints: Record<string, string>;
}

// ─── Execution profiles and scopes ─────────────────────────────────────

export interface ExecutionProfile {
  id: ProfileId;
  description: string;
  /** Chat keeps the extension ecosystem out of its path entirely. */
  apxActive: boolean;
  runtimeTypes: readonly PluginRuntimeType[];
  allowedPermissions: readonly PermissionId[];
  maxSideEffect: SideEffectClass;
  maxPluginInstances: number;
  maxConcurrency: number;
  capabilityTimeoutMs: number;
  allowChildScopes: boolean;
  /** Scope kinds a plugin may be activated in for this profile. */
  activationScopes: readonly ScopeKind[];
}

// ─── UI contributions ──────────────────────────────────────────────────

export type UiContributionKind =
  | 'settings-page'
  | 'side-panel'
  | 'command'
  | 'context-menu'
  | 'capability-config'
  | 'artifact-renderer'
  | 'run-timeline'
  | 'diagnostics';

export interface UiContribution {
  id: string;
  kind: UiContributionKind;
  title: string;
  /** For commands/context-menu entries: the declared command to invoke. */
  commandId?: string;
  capabilityId?: string;
  mimeTypes?: string[];
  eventKinds?: string[];
  /** JSON schema for settings/config views. */
  fields?: JsonSchema;
}

export interface UiContributionEntry extends UiContribution {
  instanceId: string;
  pluginId: string;
  title: string;
}

// ─── Health / diagnostics ──────────────────────────────────────────────

export interface ApxHealthFinding {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  area: 'inventory' | 'activation' | 'resolution' | 'invocation' | 'ui' | 'storage';
  message: string;
  detail?: Record<string, unknown>;
}

export interface ApxHealthReport {
  ok: boolean;
  checkedAt: number;
  generationId: string | null;
  findings: ApxHealthFinding[];
  metrics: {
    artifacts: number;
    instancesActive: number;
    instancesFailed: number;
    providers: number;
    revokedGrants: number;
    pendingPermissions: number;
  };
}

// ─── Store state ───────────────────────────────────────────────────────

/** Minimal journal reader the snapshot helper needs (the kernel store satisfies it). */
export interface JournalReader {
  listJournal(runId: string, sinceRunSeq?: number): JournalEntry[];
}

export interface ApxPersistedState {
  schemaVersion: number;
  artifacts: ArtifactRecord[];
  instances: PluginInstance[];
  grants: PermissionGrant[];
  generations: RegistryGeneration[];
  activeGenerationId: string | null;
  diagnostics: Array<{ at: number; level: 'info' | 'warn' | 'error'; message: string; detail?: Record<string, unknown> }>;
}
