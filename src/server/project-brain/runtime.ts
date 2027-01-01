/**
 * Server-owned Project Brain.
 *
 * One service, one project store under the execution data directory. Project
 * Brain contributes APX capabilities per user: the first time a user opens the
 * feature, a native `project-brain` plugin instance is installed in that user's
 * workspace scope, so the agent can reach it through the same resolver and
 * kernel as every other capability.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ApxSupervisor } from '../../apx/supervisor';
import { makeScope, rootScope, scopePath } from '../../apx/scopes';
import { createProjectBrainModule } from '../../project-brain/apx';
import { GitHubWorkspaceSource, ServerWorkspaceSource, type WorkspaceSource } from '../../project-brain/sources';
import { ProjectBrainService, type SourceFactory } from '../../project-brain/service';
import { FileProjectStore } from '../../project-brain/store';
import type { WorkspaceSourceRef } from '../../project-brain/types';
import { resolveExecutionDataDir } from '../storage/paths';
import { getLspManager } from '../lsp/runtime';
import type { LspManager } from '../../lsp/manager';
import { createSemanticRuntime, type SemanticRuntime } from './semantic-runtime';
import { createProjectBrainRetrievalAdapter } from './search-integration';

export class ProjectBrainRuntime {
  public readonly service: ProjectBrainService;
  public readonly allowedRoots: readonly string[];
  public readonly lsp: LspManager;
  public readonly semantic: SemanticRuntime;
  private readonly installed = new Set<string>();

  constructor(
    private readonly supervisor: ApxSupervisor,
    dataDir: string = resolveExecutionDataDir(),
  ) {
    const configuredRoots = (process.env.PROJECT_BRAIN_ROOTS ?? process.env.WORKSPACE_ROOTS ?? process.cwd())
      .split(path.delimiter)
      .map((root) => root.trim())
      .filter(Boolean)
      .map((root) => {
        const resolved = path.resolve(root);
        try {
          return fs.realpathSync(resolved);
        } catch {
          return resolved;
        }
      });
    this.allowedRoots = configuredRoots;
    const factory: SourceFactory = (ref) => this.createSource(ref, configuredRoots);
    this.service = new ProjectBrainService(new FileProjectStore(path.join(dataDir, 'project-brain')), factory);
    this.lsp = getLspManager();
    this.semantic = createSemanticRuntime({
      brain: this.service,
      allowedRoots: configuredRoots,
      dataDir,
    });
    this.service.attachSemantic(this.semantic.service);
    this.service.attachRetrieval(
      createProjectBrainRetrievalAdapter({
        service: this.service,
        allowedRoots: configuredRoots,
        storeDir: path.join(dataDir, 'search-index'),
        lsp: this.lsp,
      }),
    );
  }

  private createSource(ref: WorkspaceSourceRef, roots: readonly string[]): WorkspaceSource | null {
    if (ref.kind === 'server') {
      const root = path.resolve(ref.locator);
      try {
        return new ServerWorkspaceSource({ root, allowedRoots: roots, maxFileBytes: 1_000_000 }, ref.id);
      } catch {
        return null;
      }
    }
    if (ref.kind === 'github') {
      const [owner, repo] = ref.locator.split('/');
      if (!owner || !repo) return null;
      return new GitHubWorkspaceSource(
        { owner, repo, branch: ref.branch ?? null, token: process.env.GITHUB_TOKEN ?? null },
        ref.id,
      );
    }
    return null;
  }

  /** Install the native plugin once per user; safe to call repeatedly. */
  public async ensureApx(userId: string): Promise<{ ok: boolean; instanceId: string | null; reasons: string[] }> {
    if (this.installed.has(userId)) return { ok: true, instanceId: null, reasons: ['already installed'] };
    const scope = makeScope('workspace', userId.replace(/[^A-Za-z0-9._-]/g, '_'), rootScope('app'));
    const existing = this.supervisor
      .listInstances()
      .find(
        (instance) =>
          instance.pluginId === 'project-brain' &&
          instance.scopePath === scopePath(scope) &&
          instance.profile === 'agent',
      );
    if (existing) {
      if (existing.status !== 'ACTIVE') await this.supervisor.enable(existing.id);
      this.installed.add(userId);
      return { ok: true, instanceId: existing.id, reasons: ['already installed'] };
    }
    const module = createProjectBrainModule({
      service: this.service,
      ownerId: userId,
      lspManager: this.lsp,
      allowedRoots: this.allowedRoots,
      semantic: this.semantic.service,
    });
    const installed = await this.supervisor.install(module, {
      scope,
      profile: 'agent',
      // A host-trusted built-in may be activated without a review dialog; the
      // manifest's permissions are still granted explicitly to this instance.
      autoApproveHost: true,
      approvedBy: `host:project-brain:${userId}`,
    });
    if (!installed.ok || !installed.instanceId) {
      return { ok: false, instanceId: installed.instanceId, reasons: installed.errors.length ? installed.errors : ['install failed'] };
    }
    if (this.supervisor.pendingPermissions(installed.instanceId).length > 0) {
      this.supervisor.approveInstance(installed.instanceId, `host:project-brain:${userId}`);
    }
    const enabled = await this.supervisor.enable(installed.instanceId);
    if (enabled.ok) this.installed.add(userId);
    return { ok: enabled.ok, instanceId: installed.instanceId, reasons: enabled.reasons };
  }
}
