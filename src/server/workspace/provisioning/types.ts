/**
 * Environment provisioning contracts.
 *
 * These types describe the planning and materialization layer above the
 * workspace lifecycle. Workspace identity, policy, limits and lifecycle stay
 * in `src/workspace/types.ts`.
 */

import type {
  WorkspaceExecutionEnvironment,
  WorkspaceLimits,
  WorkspacePackageManager,
  WorkspacePolicy,
} from '../../../workspace/types';

export type ProvisioningRuntimeName =
  | 'node'
  | 'npm'
  | 'npx'
  | 'pnpm'
  | 'yarn'
  | 'bun'
  | 'python'
  | 'pip'
  | 'uv'
  | 'rust'
  | 'cargo'
  | 'go';

export type ProvisioningEcosystem = 'node' | 'python' | 'rust' | 'go' | 'web';

export type ProvisioningRiskLevel = 'low' | 'medium' | 'high';

export type ProvisioningStepStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'failed'
  | 'skipped'
  | 'cancelled'
  | 'awaiting_approval';

export type ProvisioningOperation =
  | 'inspect'
  | 'acquire_runtime'
  | 'install_package_manager'
  | 'install_dependencies'
  | 'configure_environment'
  | 'verify';

export interface ProvisioningBudget {
  readonly maxDownloadBytes: number;
  readonly maxInstallBytes: number;
  readonly timeoutMs: number;
}

export const DEFAULT_PROVISIONING_BUDGET: ProvisioningBudget = {
  maxDownloadBytes: 512 * 1024 * 1024,
  maxInstallBytes: 2 * 1024 * 1024 * 1024,
  timeoutMs: 10 * 60_000,
};

export interface ProvisioningRequest {
  readonly taskId: string | null;
  readonly workspaceId: string;
  readonly objective: string;
  readonly requestedCapabilities: readonly string[];
  readonly project: DetectedProject;
  readonly existing: readonly RuntimeDescriptor[];
  readonly policy: WorkspacePolicy;
  readonly limits: WorkspaceLimits;
  readonly budget: ProvisioningBudget;
  /** Explicit approval for identified system-level requirements. */
  readonly approvedSystemDependencies: readonly string[];
  readonly signal?: AbortSignal;
}

export interface RuntimeRequirement {
  readonly name: ProvisioningRuntimeName;
  readonly version: string;
  readonly reason: string;
  readonly optional?: boolean;
}

export interface PackageManagerRequirement {
  readonly name: WorkspacePackageManager;
  readonly version: string | null;
  readonly source: 'packageManager' | 'lockfile' | 'config' | 'default';
  readonly yarnGeneration?: 'classic' | 'modern';
}

export interface DependencyState {
  readonly installRequired: boolean;
  readonly lockfile: string | null;
  readonly hasInstalledTree: boolean;
  readonly packages: readonly string[];
  readonly pythonVenv: string | null;
}

export interface DetectedProject {
  readonly projectType: 'empty' | 'static-web' | 'node' | 'python' | 'rust' | 'go' | 'polyglot';
  readonly ecosystems: readonly ProvisioningEcosystem[];
  readonly frameworks: readonly string[];
  readonly manifests: readonly string[];
  readonly lockfiles: readonly string[];
  readonly packageManager: PackageManagerRequirement | null;
  readonly runtimes: readonly RuntimeRequirement[];
  readonly dependencies: DependencyState;
  readonly systemDependencies: readonly string[];
  readonly conflicts: readonly string[];
  readonly notes: readonly string[];
}

export interface RuntimeDescriptor {
  readonly runtime: ProvisioningRuntimeName;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly binaryPath: string;
  readonly binDir: string;
  readonly provides: readonly string[];
  readonly integrity: string | null;
  readonly source: 'system' | 'managed' | 'cache';
  readonly installSource: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface VerificationResult {
  readonly ok: boolean;
  readonly checks: readonly { readonly id: string; readonly ok: boolean; readonly detail: string }[];
  readonly checkedAt: number;
}

export interface ProvisioningStepPlan {
  readonly id: string;
  readonly operation: ProvisioningOperation;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly runtime?: ProvisioningRuntimeName;
  readonly version?: string;
  readonly risk: ProvisioningRiskLevel;
  readonly optional?: boolean;
  readonly requiresApproval?: boolean;
}

export interface ProvisioningStep extends ProvisioningStepPlan {
  readonly status: ProvisioningStepStatus;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly output: string;
  readonly error: string | null;
  readonly attempts: number;
  readonly retryable: boolean;
}

export interface EnvironmentPlan {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly detectedProjectType: DetectedProject['projectType'];
  readonly ecosystems: readonly ProvisioningEcosystem[];
  readonly packageManager: PackageManagerRequirement | null;
  readonly requiredRuntimes: readonly RuntimeRequirement[];
  readonly requiredRuntimeVersions: Readonly<Record<string, string>>;
  readonly requiredDependencies: readonly string[];
  readonly steps: readonly ProvisioningStepPlan[];
  readonly networkRequirements: readonly string[];
  readonly networkRequired: boolean;
  readonly estimatedDownloadBytes: number;
  readonly diskEstimateBytes: number;
  readonly riskLevel: ProvisioningRiskLevel;
  readonly expectedEnvironmentFingerprint: string;
  readonly systemDependencies: readonly string[];
  readonly requiresSystemApproval: boolean;
  readonly warnings: readonly string[];
  readonly blockers: readonly string[];
  readonly reusePlan: readonly { readonly runtime: ProvisioningRuntimeName; readonly version: string; readonly source: RuntimeDescriptor['source'] }[];
}

export interface EnvironmentManifest {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly backend: string;
  readonly platform: string;
  readonly arch: string;
  readonly runtimes: readonly RuntimeDescriptor[];
  readonly packageManagers: readonly { readonly name: WorkspacePackageManager; readonly version: string | null; readonly path: string | null }[];
  readonly dependencies: DependencyState;
  readonly lockfileHashes: Readonly<Record<string, string>>;
  readonly manifestHashes: Readonly<Record<string, string>>;
  /** Environment variable names only; values stay out of the manifest. */
  readonly environmentReferences: readonly string[];
  readonly pathConfiguration: readonly string[];
  readonly environmentFingerprint: string;
  readonly verification: VerificationResult;
  readonly creationTime: number;
  readonly updateTime: number;
}

export interface ProvisioningReport {
  readonly workspaceId: string;
  readonly state: 'ready' | 'already_ready' | 'blocked' | 'failed' | 'unsupported';
  readonly plan: EnvironmentPlan;
  readonly steps: readonly ProvisioningStep[];
  readonly manifest: EnvironmentManifest | null;
  readonly verification: VerificationResult | null;
  readonly environment: WorkspaceExecutionEnvironment | null;
  readonly warnings: readonly string[];
  readonly missingCapabilities: readonly string[];
  readonly installationResults: readonly { readonly runtime: ProvisioningRuntimeName; readonly version: string; readonly durationMs: number; readonly reused: boolean }[];
}

export interface BackendProvisioningCapabilities {
  readonly backend: 'local' | 'remote' | 'ephemeral';
  readonly persistentRuntimeStorage: boolean;
  readonly persistentDependencyInstall: boolean;
  readonly sharedPackageCaches: boolean;
  readonly outboundDownloads: boolean;
  readonly networkRestriction: 'enforced' | 'policy-only' | 'backend';
  readonly processSupervision: boolean;
  readonly filesystemPermissions: boolean;
  readonly architectureDiscovery: boolean;
  readonly runtimeReuse: boolean;
  readonly workspaceSuspendResume: boolean;
  readonly managedRuntimeInstall: boolean;
  readonly detail: string;
}

export interface ProvisioningOperations {
  readonly inspect: () => Promise<readonly RuntimeDescriptor[]>;
  readonly plan: (objective: string, options?: { readonly refresh?: boolean }) => Promise<EnvironmentPlan>;
  readonly provision: (objective: string, options?: { readonly signal?: AbortSignal; readonly taskId?: string | null }) => Promise<ProvisioningReport>;
  readonly verify: () => Promise<VerificationResult>;
  readonly report: () => Promise<ProvisioningReport | null>;
}
