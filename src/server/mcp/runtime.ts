/**
 * Server-owned MCP Ecosystem Hub.
 *
 * The hub is created lazily and shares the one execution kernel with APX: an
 * installed MCP server contributes *external APX providers* to that kernel and
 * never registers a kernel tool of its own.
 *
 * Storage layout under the resolved data directory:
 *   data/mcp/state.json       server configuration and capability snapshots
 *   data/mcp/credentials.json bearer tokens (0600, never served back)
 */

import path from 'node:path';
import type { ApxSupervisor } from '../../apx/supervisor';
import { makeScope, rootScope, scopePath } from '../../apx/scopes';
import { buildMcpPluginModule, mcpPluginId } from '../../mcp/apx-bridge';
import { McpConnectionManager } from '../../mcp/manager';
import { CompositeCredentialStore, EnvCredentialStore, FileCredentialStore, FileMcpStore } from '../../mcp/store';
import { resolveExecutionDataDir } from '../storage/paths';
import { harnessHooks, harnessEvent } from '../../harness/wiring';

export interface InstallMcpResult {
  ok: boolean;
  serverId: string;
  instanceId: string | null;
  artifactId: string | null;
  generationId: string | null;
  capabilityCount: number;
  pendingPermissions: string[];
  reasons: string[];
}

export class McpHubRuntime {
  public readonly manager: McpConnectionManager;
  public readonly credentials: CompositeCredentialStore;
  public readonly store: FileMcpStore;
  public readonly credentialsFile: string;

  constructor(
    private readonly supervisor: ApxSupervisor,
    dataDir: string = resolveExecutionDataDir(),
  ) {
    this.store = new FileMcpStore(path.join(dataDir, 'mcp', 'state.json'));
    const credentialPath = path.join(dataDir, 'mcp', 'credentials.json');
    this.credentialsFile = credentialPath;
    const envCredentials = new EnvCredentialStore();
    this.credentials = new CompositeCredentialStore(new FileCredentialStore(credentialPath), envCredentials);
    this.manager = new McpConnectionManager({
      store: this.store,
      credentials: this.credentials,
      urlPolicy: { allowedHosts: (process.env.MCP_ALLOWED_HOSTS ?? '').split(',').map((host) => host.trim()).filter(Boolean) },
      stdioPolicy: { allowedRoots: (process.env.MCP_STDIO_ROOTS ?? process.cwd()).split(path.delimiter).filter(Boolean) },
      requestTimeoutMs: Number.parseInt(process.env.MCP_REQUEST_TIMEOUT_MS ?? '30000', 10) || 30_000,
      onLifecycle: (event) => {
        const name = event.kind === 'before_connect' ? 'mcp.before_connect'
          : event.kind === 'connected' ? 'mcp.connected'
          : event.kind === 'disconnected' ? 'mcp.disconnected'
          : event.kind === 'capabilities_changed' ? 'mcp.capabilities_changed' : 'mcp.auth_changed';
        void harnessHooks().dispatch(harnessEvent(name, event.serverId, event.serverId, event.serverId, { mcpServerId: event.serverId }, undefined, { toolName: 'mcp', detail: event.detail })).catch(() => undefined);
      },
    });
  }

  public static stdioAllowed(): boolean {
    return process.env.MCP_ALLOW_STDIO === 'true';
  }

  /** Scope an installation belongs to: one workspace per authenticated user. */
  public scopeFor(userId: string) {
    return makeScope('workspace', userId.replace(/[^A-Za-z0-9._-]/g, '_'), rootScope('app'));
  }

  /**
   * Install (or update) an approved server into APX for one user.
   *
   * Approval of the *snapshot* happened in the hub; approval of the *APX
   * permissions* happens here through the supervisor's review path, so a
   * remote capability cannot inherit a grant it was not reviewed for.
   */
  public async install(serverId: string, userId: string): Promise<InstallMcpResult> {
    const record = this.manager.record(serverId);
    if (!record) {
      return failure(serverId, 'server was not found');
    }
    if (!record.config.enabled) return failure(serverId, 'server is disabled');
    if (!this.manager.isApproved(serverId)) {
      return failure(serverId, 'capabilities have not been approved; connect and review the server first');
    }
    const tools = this.manager.approvedTools(serverId);
    if (tools.length === 0) {
      return failure(serverId, 'server is not connected or exposes no approved tools');
    }
    let built;
    try {
      built = buildMcpPluginModule({
        config: record.config,
        snapshotServerName: record.state.snapshot?.serverName ?? null,
        tools,
        resolveClient: (id) => this.manager.clientFor(id),
      });
    } catch (error) {
      return failure(serverId, error instanceof Error ? error.message : String(error));
    }
    const scope = this.scopeFor(userId);
    const pluginId = mcpPluginId(serverId);
    const existing = this.supervisor
      .listInstances()
      .find((instance) => instance.pluginId === pluginId && instance.scopePath === scopePath(scope) && instance.profile === 'agent');

    try {
      let instanceId: string | null = existing?.id ?? null;
      let artifactId: string | null = null;
      if (!existing) {
        const installed = await this.supervisor.install(built.module, {
          scope,
          profile: 'agent',
          approvedBy: userId,
        });
        // An external artifact with required permissions is staged, not
        // installed: `ok` is false and `errors` is empty, and the review below
        // is the step that grants them. Only a real failure stops here.
        const awaitingReview =
          installed.instanceId !== null &&
          (installed.status === 'STAGED' || installed.status === 'VERIFIED');
        if (!installed.ok && !awaitingReview) {
          return {
            ok: false,
            serverId,
            instanceId: installed.instanceId,
            artifactId: installed.artifactId || null,
            generationId: null,
            capabilityCount: built.capabilityCount,
            pendingPermissions: installed.pendingPermissions,
            reasons:
              installed.errors.length > 0
                ? installed.errors
                : [`installation stopped at ${installed.status ?? 'an unknown status'}`],
          };
        }
        instanceId = installed.instanceId;
        artifactId = installed.artifactId;
      } else if (existing.version !== built.manifest.version) {
        const updated = await this.supervisor.update(existing.id, built.module);
        if (!updated.ok) {
          return {
            ok: false,
            serverId,
            instanceId: existing.id,
            artifactId: null,
            generationId: null,
            capabilityCount: built.capabilityCount,
            pendingPermissions: [],
            reasons: updated.reasons,
          };
        }
        instanceId = existing.id;
      } else {
        instanceId = existing.id;
      }
      if (!instanceId) return failure(serverId, 'no APX instance was created');

      const pending = this.supervisor.pendingPermissions(instanceId);
      if (pending.length > 0) {
        const approved = this.supervisor.approveInstance(instanceId, userId);
        if (!approved.ok) {
          return {
            ok: false,
            serverId,
            instanceId,
            artifactId,
            generationId: null,
            capabilityCount: built.capabilityCount,
            pendingPermissions: approved.pending,
            reasons: ['the profile does not permit the permissions this server requests'],
          };
        }
      }
      const enabled = await this.supervisor.enable(instanceId);
      return {
        ok: enabled.ok,
        serverId,
        instanceId,
        artifactId,
        generationId: enabled.generationId,
        capabilityCount: built.capabilityCount,
        pendingPermissions: this.supervisor.pendingPermissions(instanceId),
        reasons: enabled.reasons,
      };
    } catch (error) {
      return failure(serverId, error instanceof Error ? error.message : String(error));
    }
  }

  /** Disable every MCP-backed instance for a user (used when a server is removed). */
  public async uninstall(serverId: string, userId: string): Promise<void> {
    const pluginId = mcpPluginId(serverId);
    const scope = scopePath(this.scopeFor(userId));
    for (const instance of this.supervisor.listInstances()) {
      if (instance.pluginId !== pluginId || instance.scopePath !== scope) continue;
      await this.supervisor.disable(instance.id);
    }
  }
}

function failure(serverId: string, reason: string): InstallMcpResult {
  return {
    ok: false,
    serverId,
    instanceId: null,
    artifactId: null,
    generationId: null,
    capabilityCount: 0,
    pendingPermissions: [],
    reasons: [reason],
  };
}
