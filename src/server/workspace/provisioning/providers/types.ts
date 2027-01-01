import type { DownloadCache } from '../cache';
import type { ProvisioningRuntimeName, RuntimeDescriptor, VerificationResult } from '../types';

export interface ProviderContext {
  readonly storeRoot: string;
  readonly cache: DownloadCache;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
  readonly maxDownloadBytes: number;
  readonly maxInstallBytes: number;
}

export interface ProviderDependencies {
  readonly node?: RuntimeDescriptor;
  readonly uv?: RuntimeDescriptor;
  readonly rust?: RuntimeDescriptor;
}

export interface ProviderInstallRequest {
  readonly version: string;
  readonly range: string;
  readonly reason: string;
  readonly workspaceRoot: string;
  readonly dependencies: ProviderDependencies;
}

export interface RuntimeProvider {
  readonly runtime: ProvisioningRuntimeName;
  readonly provides: readonly string[];
  /** Probe a system/host installation that the workspace backend already exposes. */
  detectSystem(ctx: ProviderContext): RuntimeDescriptor | null;
  /** Locate an already installed managed runtime that satisfies a range. */
  findManaged(range: string | null, ctx: ProviderContext): RuntimeDescriptor | null;
  listManaged(ctx: ProviderContext): readonly RuntimeDescriptor[];
  /** Resolve a declared range to an exact version. */
  resolveVersion(range: string, ctx: ProviderContext): Promise<string>;
  /** Download/extract/verify a runtime and publish it atomically. */
  ensureManaged(request: ProviderInstallRequest, ctx: ProviderContext): Promise<RuntimeDescriptor>;
  verify(descriptor: RuntimeDescriptor, ctx: ProviderContext): Promise<VerificationResult>;
  /** Create a system descriptor for a known binary (used when another provider supplies it). */
  fromSystemBinary?(binaryPath: string, version: string, ctx: ProviderContext): RuntimeDescriptor;
}

export interface ProviderMetadata {
  readonly version: string;
  readonly binary: string;
  readonly binDir: string;
  readonly provides: readonly string[];
  readonly integrity: string | null;
  readonly sourceUrl: string;
  readonly env?: Readonly<Record<string, string>>;
}
