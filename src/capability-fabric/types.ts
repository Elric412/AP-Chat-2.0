/**
 * Capability Fabric domain types.
 *
 * These types are the core of the Capability Operating System: a graph of
 * skills, workflows, tools, runtimes and requirements; a planner over that
 * graph; environment plans and capsules; and evidence-backed Skill Doctor
 * states. They are browser-safe pass-through data: no Node.js imports.
 */

export const CAPABILITY_FABRIC_VERSION = 'capability-fabric/1' as const;
export const SKILL_MANIFEST_FORMAT = 'apchat.skill/1' as const;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Provenance and requirement evidence
// ---------------------------------------------------------------------------

export type ProvenanceSource =
  | 'manifest'
  | 'frontmatter'
  | 'skill_markdown'
  | 'dependency_manifest'
  | 'lockfile'
  | 'script_analysis'
  | 'reference'
  | 'existing_catalog'
  | 'environment_probe'
  | 'planner_inference'
  | 'human_declaration';

/**
 * explicit      declared by the skill author in manifest/frontmatter
 * parsed        read by a real parser from a dependency manifest or lockfile
 * inferred      inferred from script imports or prose, not authoritative
 * optional      explicitly optional / separate profile
 * illustrative  example command that must not run automatically
 * unverified    mentioned but not checked against a resolver
 * environment_specific  depends on the host or external state
 */
export type EvidenceClass =
  | 'explicit'
  | 'parsed'
  | 'inferred'
  | 'optional'
  | 'illustrative'
  | 'unverified'
  | 'environment_specific';

export interface CapabilityProvenance {
  readonly source: ProvenanceSource;
  /** Path, heading, or synthetic locator inside the skill package. */
  readonly locator: string;
  readonly confidence: number;
  readonly evidence: EvidenceClass;
  readonly note?: string;
}

// ---------------------------------------------------------------------------
// Capability graph
// ---------------------------------------------------------------------------

export type CapabilityNodeKind =
  | 'skill'
  | 'workflow'
  | 'script'
  | 'reference'
  | 'asset'
  | 'template'
  | 'plugin'
  | 'tool'
  | 'mcp_tool'
  | 'generated_tool'
  | 'runtime'
  | 'package_manager'
  | 'toolchain'
  | 'dependency'
  | 'system_library'
  | 'compiler'
  | 'hardware'
  | 'credential'
  | 'service'
  | 'network'
  | 'artifact'
  | 'model'
  | 'dataset'
  | 'verification'
  | 'environment_profile'
  | 'capsule';

export type CapabilityEdgeKind =
  | 'contains'
  | 'owns'
  | 'provides'
  | 'requires'
  | 'uses'
  | 'verifies'
  | 'produces'
  | 'depends_on'
  | 'optional_requires'
  | 'conflicts_with'
  | 'compatible_with'
  | 'substitutes'
  | 'cached_in';

export interface CapabilityNode {
  readonly id: string;
  readonly kind: CapabilityNodeKind;
  readonly label: string;
  readonly description?: string;
  readonly version?: string;
  readonly owner?: {
    readonly skillId?: string;
    readonly pluginId?: string;
    readonly workflowId?: string;
  };
  readonly metadata: Readonly<Record<string, JsonValue>>;
  readonly provenance: readonly CapabilityProvenance[];
}

export interface CapabilityEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: CapabilityEdgeKind;
  readonly required: boolean;
  readonly note?: string;
  readonly provenance: readonly CapabilityProvenance[];
}

export interface CapabilityGraph {
  readonly version: typeof CAPABILITY_FABRIC_VERSION;
  readonly generatedAt?: string;
  readonly nodes: Readonly<Record<string, CapabilityNode>>;
  readonly edges: readonly CapabilityEdge[];
  readonly nodeOrder: readonly string[];
}

export interface CapabilityToolDescriptor {
  readonly name: string;
  readonly kind: 'builtin' | 'workspace' | 'composite' | 'skill_script' | 'generated' | 'mcp' | 'plugin';
  readonly version?: string;
  readonly description: string;
  readonly inputSchema?: JsonValue;
  readonly outputSchema?: JsonValue;
  readonly runtime?: string;
  readonly dependencies?: readonly string[];
  readonly approval?: 'none' | 'workspace-write' | 'external' | 'destructive';
  readonly timeoutMs?: number;
  readonly idempotent?: boolean;
  readonly source?: string;
  readonly testStatus?: 'untested' | 'tested' | 'failed' | 'unknown';
  readonly health?: 'healthy' | 'degraded' | 'unavailable' | 'unknown';
  readonly capabilities?: readonly string[];
}

// ---------------------------------------------------------------------------
// Manifest (optional apchat.skill.yaml)
// ---------------------------------------------------------------------------

export type PackageEcosystem = 'python' | 'node' | 'cargo' | 'go' | 'system' | 'conda' | 'other';

export interface ManifestDependency {
  readonly name: string;
  readonly spec?: string;
  readonly ecosystem: PackageEcosystem;
  readonly optional?: boolean;
  readonly reason?: string;
}

export type WorkflowIntent =
  | 'inspect'
  | 'validate'
  | 'install'
  | 'inference'
  | 'train'
  | 'process'
  | 'export'
  | 'evaluate'
  | 'other';

export interface ManifestEntrypoint {
  readonly script: string;
  readonly command?: string;
  readonly purpose?: 'inspect' | 'validate' | 'execute' | 'verify' | 'benchmark' | 'train';
  readonly verify?: string;
}

export interface ManifestWorkflow {
  readonly id: string;
  readonly title: string;
  readonly intent: WorkflowIntent;
  readonly description?: string;
  readonly optional?: boolean;
  readonly runtime?: {
    readonly python?: string;
    readonly node?: string;
    readonly ruby?: string;
    readonly go?: string;
    readonly rust?: string;
    readonly java?: string;
  };
  readonly requirements?: readonly ManifestDependency[];
  readonly scripts?: readonly string[];
  readonly entrypoints?: readonly ManifestEntrypoint[];
  readonly network?: { readonly required: boolean; readonly reason?: string };
  readonly credentials?: readonly { readonly name: string; readonly required: boolean; readonly reason?: string }[];
  readonly hardware?: {
    readonly gpu?: 'none' | 'optional' | 'required';
    readonly minMemoryMb?: number;
    readonly minCpuCores?: number;
  };
  readonly native?: {
    readonly toolchains?: readonly string[];
    readonly systemLibraries?: readonly string[];
    readonly compilers?: readonly string[];
  };
  readonly outputs?: readonly string[];
  readonly verificationCommands?: readonly string[];
  readonly limits?: { readonly timeoutMs?: number; readonly memoryMb?: number };
  readonly environmentProfile?: {
    readonly id: string;
    readonly python?: string;
    readonly packages?: readonly ManifestDependency[];
  };
}

export interface SkillManifest {
  readonly formatVersion: typeof SKILL_MANIFEST_FORMAT;
  readonly skill: {
    readonly id: string;
    readonly name: string;
    readonly version?: string;
    readonly description?: string;
  };
  readonly plugin?: { readonly id: string };
  readonly resources?: {
    readonly scripts?: readonly string[];
    readonly references?: readonly string[];
    readonly assets?: readonly string[];
    readonly templates?: readonly string[];
    readonly lockfiles?: readonly string[];
  };
  readonly workflows: readonly ManifestWorkflow[];
  readonly extensions?: Readonly<Record<string, JsonValue>>;
}

// ---------------------------------------------------------------------------
// Requirement intelligence and workflows
// ---------------------------------------------------------------------------

export type RequirementKind =
  | 'runtime'
  | 'package'
  | 'package_manager'
  | 'toolchain'
  | 'system_library'
  | 'hardware'
  | 'credential'
  | 'network'
  | 'service'
  | 'artifact'
  | 'model'
  | 'dataset'
  | 'verification';

export interface Requirement {
  readonly id: string;
  readonly kind: RequirementKind;
  readonly name: string;
  readonly spec?: string;
  readonly ecosystem?: PackageEcosystem | 'any';
  readonly optional: boolean;
  readonly evidence: EvidenceClass;
  readonly confidence: number;
  readonly reason: string;
  readonly provenance: readonly CapabilityProvenance[];
}

export type CommandIntent =
  | 'inspect'
  | 'validate'
  | 'install'
  | 'execute'
  | 'train'
  | 'network_fetch'
  | 'credential'
  | 'destructive'
  | 'unknown';

export interface CommandClassification {
  readonly command: string;
  readonly intent: CommandIntent;
  readonly risk: 'low' | 'medium' | 'high';
  readonly network: boolean;
  readonly installs: boolean;
  readonly destructive: boolean;
  readonly requires: readonly string[];
  readonly script?: string;
  readonly language: string;
  readonly illustrative: boolean;
  readonly provenance: CapabilityProvenance;
  readonly reason: string;
}

export interface SkillWorkflow {
  readonly id: string;
  readonly skillId: string;
  readonly title: string;
  readonly intent: WorkflowIntent;
  readonly description: string;
  readonly source: 'manifest' | 'inferred';
  readonly optional: boolean;
  readonly environmentProfileId?: string;
  readonly requirements: readonly Requirement[];
  readonly scripts: readonly string[];
  readonly commands: readonly CommandClassification[];
  readonly outputs: readonly string[];
  readonly verification: readonly string[];
  readonly provenance: readonly CapabilityProvenance[];
}

export interface SkillSourceFile {
  readonly path: string;
  readonly content: string;
  readonly kind?: 'skill_markdown' | 'script' | 'reference' | 'manifest' | 'dependency_manifest' | 'lockfile' | 'other';
}

export interface SkillAnalysisInput {
  readonly skillId: string;
  readonly pluginId?: string;
  readonly dirName?: string;
  readonly frontmatter?: Readonly<Record<string, unknown>>;
  readonly files: readonly SkillSourceFile[];
  /** Optional parsed manifest; parse errors are reported separately. */
  readonly manifest?: SkillManifest;
}

export interface RequirementAnalysis {
  readonly skillId: string;
  readonly requirements: readonly Requirement[];
  readonly commands: readonly CommandClassification[];
  readonly warnings: readonly string[];
  readonly filesInspected: readonly string[];
}

// ---------------------------------------------------------------------------
// Environment detection, adapter contracts and fingerprints
// ---------------------------------------------------------------------------

export type RuntimeName =
  | 'python'
  | 'node'
  | 'bun'
  | 'deno'
  | 'ruby'
  | 'r'
  | 'perl'
  | 'powershell'
  | 'go'
  | 'rust'
  | 'java'
  | 'gcc'
  | 'g++'
  | 'clang'
  | 'cmake'
  | 'make'
  | 'ninja'
  | 'nvcc'
  | 'docker'
  | 'podman'
  | 'bubblewrap';

export interface DetectedRuntime {
  readonly name: string;
  readonly version: string;
  readonly path?: string;
  readonly variant?: string;
}

export interface DetectedHardware {
  readonly cpuArch: string;
  readonly cpuModel?: string;
  readonly cpuCount?: number;
  readonly memoryTotalMb?: number;
  readonly memoryAvailableMb?: number;
  readonly diskFreeMb?: number;
  readonly gpus: readonly {
    readonly vendor: 'nvidia' | 'amd' | 'apple' | 'intel' | 'unknown';
    readonly model: string;
    readonly memoryMb?: number;
    readonly driverVersion?: string;
    readonly computeCapability?: string;
  }[];
}

export interface SandboxSummary {
  readonly adapter: string;
  readonly enforced: boolean;
  readonly filesystemIsolation: boolean;
  readonly networkIsolation: boolean;
  readonly processContainment: boolean;
  readonly detail: string;
}

export interface DetectedEnvironment {
  readonly platform: string;
  readonly arch: string;
  readonly osRelease?: string;
  readonly libc?: string;
  readonly shell?: string;
  readonly hardware: DetectedHardware;
  readonly runtimes: readonly DetectedRuntime[];
  readonly packageManagers: readonly DetectedRuntime[];
  readonly installedPackages: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Names of credentials present in the environment (never values). */
  readonly credentialsPresent: readonly string[];
  readonly sandbox: SandboxSummary;
  readonly network: {
    readonly interfaces: readonly string[];
    readonly egressVerified: false | true;
  };
  readonly probes: readonly {
    readonly name: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
  readonly probedAt: string;
}

export interface EnvironmentPolicy {
  readonly allowDependencyInstall: boolean;
  readonly allowNetwork: boolean;
  readonly allowSystemPackages: boolean;
  readonly authorizedCredentials: readonly string[];
  /** Maximum number of new packages before an approval is required. */
  readonly approvalThresholdPackages?: number;
}

export type EnvironmentAdapterId =
  | 'python:uv'
  | 'python:venv-pip'
  | 'python:conda'
  | 'python:pixi'
  | 'node:npm'
  | 'node:pnpm'
  | 'node:yarn'
  | 'node:bun'
  | 'cargo:cargo'
  | 'go:go'
  | 'native:cmake'
  | 'none';

export interface EnvironmentLayer {
  readonly name: string;
  readonly kind: 'base_runtime' | 'system_toolchain' | 'dependency' | 'workflow_dependency' | 'resource' | 'workspace';
  readonly fingerprint: string;
  readonly cacheable: boolean;
  readonly mutable: boolean;
  readonly inputs: readonly string[];
}

export interface EnvironmentPlan {
  readonly id: string;
  readonly fingerprint: string;
  readonly skillId: string;
  readonly workflowId: string;
  /** Primary adapter (first entry of adapters). */
  readonly adapter: EnvironmentAdapterId;
  readonly adapters: readonly EnvironmentAdapterId[];
  readonly runtime: string;
  readonly runtimeVersion?: string;
  readonly layers: readonly EnvironmentLayer[];
  readonly installs: readonly { readonly ecosystem: string; readonly name: string; readonly spec?: string }[];
  readonly downloads: readonly string[];
  readonly filesModified: readonly string[];
  readonly servicesContacted: readonly string[];
  readonly permissions: readonly string[];
  readonly approvals: readonly string[];
  readonly cacheHits: readonly string[];
  readonly estimatedSetupMs: number;
  readonly status: CapabilityNegotiationStatus;
  readonly reasons: readonly string[];
  readonly dryRun: true;
}

export interface CompiledEnvironmentPlan {
  readonly plan: EnvironmentPlan;
  readonly negotiations: readonly RequirementNegotiation[];
  readonly requirements: readonly Requirement[];
  readonly capsuleId: string;
  readonly workspacePath: string;
}

export interface CapsuleMetadata {
  readonly version: typeof CAPABILITY_FABRIC_VERSION;
  readonly capsuleId: string;
  readonly workspaceId: string;
  readonly envelopeFingerprint: string;
  readonly skillId: string;
  readonly workflowId: string;
  readonly adapter: EnvironmentAdapterId;
  readonly adapters: readonly EnvironmentAdapterId[];
  readonly runtime: string;
  readonly layers: readonly EnvironmentLayer[];
  readonly grants: readonly string[];
  readonly mountedResources: readonly string[];
  readonly createdAt: string;
  readonly provenance: readonly CapabilityProvenance[];
}

// ---------------------------------------------------------------------------
// Planner and capability negotiation
// ---------------------------------------------------------------------------

export type CapabilityNegotiationStatus =
  | 'available'
  | 'preparable'
  | 'requires_authorization'
  | 'missing_hardware'
  | 'requires_external_infrastructure'
  | 'unsupported'
  | 'substitutable';

export interface RequirementNegotiation {
  readonly requirementId: string;
  readonly name: string;
  readonly kind: RequirementKind;
  readonly optional: boolean;
  readonly status: CapabilityNegotiationStatus;
  readonly reason: string;
  readonly action?: string;
}

export interface PlanStage {
  readonly id: string;
  readonly title: string;
  readonly kind: 'discover' | 'prepare_environment' | 'authorize' | 'execute' | 'verify' | 'publish';
  readonly dependsOn: readonly string[];
  readonly workflowId?: string;
  readonly commands?: readonly string[];
  readonly approvalRequired: boolean;
  readonly parallelizable: boolean;
}

export interface ExecutionPlan {
  readonly version: typeof CAPABILITY_FABRIC_VERSION;
  readonly task: string;
  readonly dryRun: true;
  readonly status: CapabilityNegotiationStatus;
  readonly selectedSkills: readonly { readonly skillId: string; readonly score: number; readonly reason: string }[];
  readonly selectedTools: readonly { readonly name: string; readonly kind: string; readonly score: number }[];
  readonly selectedWorkflows: readonly { readonly skillId: string; readonly workflowId: string; readonly title: string }[];
  readonly requirements: readonly Requirement[];
  readonly negotiation: readonly RequirementNegotiation[];
  readonly environmentPlans: readonly EnvironmentPlan[];
  readonly stages: readonly PlanStage[];
  readonly approvals: readonly string[];
  readonly installs: readonly string[];
  readonly downloads: readonly string[];
  readonly permissions: readonly string[];
  readonly verification: readonly string[];
  readonly estimatedSetupMs: number;
  readonly limitations: readonly string[];
}

// ---------------------------------------------------------------------------
// Skill Doctor
// ---------------------------------------------------------------------------

export type MaturityLevel = 'C0' | 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6';

export interface MaturityEvidence {
  readonly level: MaturityLevel;
  readonly reached: boolean;
  readonly evidence: readonly string[];
  readonly missing: readonly string[];
}

export interface SkillDoctorFinding {
  readonly code: string;
  readonly severity: 'error' | 'warning' | 'info';
  readonly skillId?: string;
  readonly workflowId?: string;
  readonly message: string;
  readonly locator?: string;
  readonly remediation?: string;
}

export interface WorkflowCertification {
  readonly workflowId: string;
  readonly maturity: MaturityLevel;
  readonly ladder: readonly MaturityEvidence[];
  readonly supported: boolean;
  readonly blockers: readonly string[];
}

export interface SkillDoctorSkillReport {
  readonly skillId: string;
  readonly pluginId?: string;
  readonly valid: boolean;
  readonly resourceCount: number;
  readonly scripts: readonly string[];
  readonly workflows: readonly WorkflowCertification[];
  readonly requirementsInferred: number;
  readonly findings: readonly SkillDoctorFinding[];
}

export interface SkillDoctorReport {
  readonly version: typeof CAPABILITY_FABRIC_VERSION;
  readonly generatedAt: string;
  readonly totals: {
    readonly skills: number;
    readonly validSkills: number;
    readonly invalidSkills: number;
    readonly workflows: number;
    readonly scripts: number;
    readonly brokenReferences: number;
    readonly requirementsInferred: number;
    readonly workflowsWithSmokeTest: number;
    readonly workflowsWithVerification: number;
  };
  readonly skills: readonly SkillDoctorSkillReport[];
  readonly findings: readonly SkillDoctorFinding[];
}
