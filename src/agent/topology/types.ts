/**
 * Topology layer — Pillar 2 (Exo) primitives.
 *
 * Three pieces of the harness, all data:
 *  - a tier planner that decides whether a request can run in the local
 *    WebAssembly/Worker sandbox (Tier 0) or needs a remote relay (Tier 1);
 *  - a role descriptor for the scout/synthesizer model split;
 *  - a watchdog ring that reassigns a stalled or rate-limited provider turn.
 *
 * Nothing here executes anything; the runners own that.
 */

import type { ProviderId } from '../../types/models';

/** Tier 0 runs in the browser; Tier 1 needs a remote execution relay. */
export type ExecutionTier = 'local' | 'remote';

export type ExecutionLanguage = 'python' | 'javascript' | 'typescript' | 'shell';

/** What the model asked to run, independent of where it will run. */
export interface ExecutionIntent {
  language: ExecutionLanguage;
  code?: string;
  command?: string;
  /** Groups related requests into one persistent remote workspace. */
  sessionId?: string;
}

export interface TierCapabilities {
  /** A Tier 1 relay is registered on this host. */
  remoteAvailable: boolean;
}

export interface ExecutionPlan {
  tier: ExecutionTier;
  /** False when the plan needs Tier 1 but no relay is configured. */
  available: boolean;
  /** Human-readable reason, safe to show to the model and the user. */
  reason: string;
  requiresNetwork: boolean;
  requiresCompilation: boolean;
}

/** A file the relay reports changing, returned so it can be mirrored locally. */
export interface RemoteFileArtifact {
  /** Relative POSIX path inside the relay workspace. */
  path: string;
  content: string;
  encoding: 'utf8' | 'base64';
}

/** Result of one remote execution, normalized for the local tool surface. */
export interface RemoteExecutionResult {
  status: 'success' | 'error' | 'timeout';
  stdout: string;
  stderr: string;
  exitCode: number;
  changedFiles: string[];
  durationMs: number;
  /** Changed file contents, used to mirror the remote workspace into the VFS. */
  files?: RemoteFileArtifact[];
  error?: string;
}

/** Host seam for Tier 1. The app ships no vendor implementation. */
export interface RemoteExecutionRelay {
  execute(
    intent: ExecutionIntent,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<RemoteExecutionResult>;
}

/** A provider/model pair used for one cognitive role or as a failover target. */
export interface RoleModel {
  provider: ProviderId;
  model: string;
}

export type ScoutSelection = RoleModel | 'auto' | false;

export interface WatchdogConfig {
  enabled?: boolean;
  /** Abort a provider attempt that yields nothing for this long. Default 90s. */
  stallMs?: number;
  /** Maximum handoffs for one run. Default 2. */
  maxHandoffs?: number;
  /** Ordered failover targets. A ring with no targets is inert. */
  alternates?: RoleModel[];
}

export interface WatchdogHandoff {
  from: RoleModel;
  to: RoleModel;
  reason: string;
  /** Files the run had already changed when the handoff happened. */
  changedFiles: string[];
  at: number;
}
