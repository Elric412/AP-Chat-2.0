/**
 * Remote isolated sandbox capability detection.
 *
 * Serverless function hosts cannot run bubblewrap or kernel namespaces, so
 * locally spawned processes have no enforced OS sandbox there. Vercel Sandbox
 * provides an isolated Linux microVM with its own filesystem, PID namespace
 * and network firewall, so isolated workspaces can run there instead.
 *
 * The probe only reads configuration. Whether the remote backend actually
 * accepts credentials is verified on first use by `VercelSandboxRuntime`, which
 * fails closed with the provider's error until the verification succeeds.
 */

import { probeSandbox } from '../../harness/permissions';
import { isServerlessFunctionHost } from '../../harness/execution-policy';
import type { WorkspaceExecutionProfile, WorkspacePolicy } from '../../workspace/types';

export type RemoteSandboxProvider = 'vercel-sandbox';

export interface RemoteSandboxCredentials {
  readonly token: string;
  readonly teamId: string;
  readonly projectId: string;
}

export interface RemoteSandboxConfig {
  readonly available: boolean;
  readonly provider: RemoteSandboxProvider;
  readonly host: 'vercel' | 'local';
  readonly auth: 'oidc' | 'access-token' | 'none';
  readonly credentials: RemoteSandboxCredentials | null;
  readonly detail: string;
}

export type WorkspaceRuntimeKind = 'local' | 'remote';

const SANDBOX_NAME_PREFIX = 'apchat-ws';

function unavailable(host: 'vercel' | 'local', detail: string): RemoteSandboxConfig {
  return { available: false, provider: 'vercel-sandbox', host, auth: 'none', credentials: null, detail };
}

export function probeRemoteSandboxConfig(env: NodeJS.ProcessEnv = process.env): RemoteSandboxConfig {
  const host: 'vercel' | 'local' = isServerlessFunctionHost() || env.VERCEL ? 'vercel' : 'local';
  const toggle = (env.APCHAT_REMOTE_SANDBOX ?? '').trim().toLowerCase();
  if (toggle === 'off' || toggle === 'false' || toggle === '0') {
    return unavailable(host, 'Remote sandbox execution is disabled by APCHAT_REMOTE_SANDBOX.');
  }

  const token = (env.VERCEL_TOKEN ?? '').trim();
  const teamId = (env.VERCEL_TEAM_ID ?? env.VERCEL_ORG_ID ?? '').trim();
  const projectId = (env.VERCEL_PROJECT_ID ?? '').trim();
  if (token && teamId && projectId) {
    return {
      available: true,
      provider: 'vercel-sandbox',
      host,
      auth: 'access-token',
      credentials: { token, teamId, projectId },
      detail: 'Vercel Sandbox will authenticate with the configured VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID.',
    };
  }

  if (host === 'vercel') {
    return {
      available: true,
      provider: 'vercel-sandbox',
      host,
      auth: 'oidc',
      credentials: null,
      detail: 'Vercel Sandbox will authenticate with this deployment\'s Vercel OIDC identity.',
    };
  }

  if ((env.VERCEL_OIDC_TOKEN ?? '').trim()) {
    return {
      available: true,
      provider: 'vercel-sandbox',
      host,
      auth: 'oidc',
      credentials: null,
      detail: 'Vercel Sandbox will authenticate with VERCEL_OIDC_TOKEN.',
    };
  }

  return unavailable(
    host,
    'Vercel Sandbox is not configured. Deploy on Vercel for automatic OIDC authentication, or set VERCEL_OIDC_TOKEN (from `vercel env pull`) or VERCEL_TOKEN together with VERCEL_TEAM_ID and VERCEL_PROJECT_ID.',
  );
}

/** Stable, provider-safe sandbox name for a workspace id. */
export function sandboxNameForWorkspace(workspaceId: string): string {
  const safe = workspaceId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return `${SANDBOX_NAME_PREFIX}-${safe || 'workspace'}`;
}

/**
 * Prefer the local runtime whenever the host enforces a real OS sandbox.
 * Otherwise use the remote microVM sandbox when it is configured, because
 * the alternative is refusing all execution (isolated) or running commands
 * inside the serverless function environment (trusted-local on serverless).
 */
export function resolveWorkspaceRuntimeKind(
  profile: Pick<WorkspacePolicy, 'executionProfile'> | WorkspaceExecutionProfile,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceRuntimeKind {
  const executionProfile = typeof profile === 'string' ? profile : profile.executionProfile;
  if (probeSandbox().enforced) return 'local';
  const remote = probeRemoteSandboxConfig(env);
  if (!remote.available) return 'local';
  if (executionProfile === 'isolated') return 'remote';
  return isServerlessFunctionHost() || Boolean(env.VERCEL) ? 'remote' : 'local';
}

export function shouldUseRemoteSandbox(
  profile: Pick<WorkspacePolicy, 'executionProfile'> | WorkspaceExecutionProfile,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveWorkspaceRuntimeKind(profile, env) === 'remote';
}
