import type { ProjectContext } from '../lsp/manager';
import type { LspManager } from '../lsp/manager';
import type { ProjectBrainService } from './service';
import type { WorkspaceSource } from './sources';

export interface ProjectContextResult {
  ctx: ProjectContext;
  sourceKind: ProjectContext['sourceKind'];
}

export function projectContextFor(service: ProjectBrainService, projectId: string, ownerId: string, allowedRoots: readonly string[]): ProjectContextResult {
  const project = service.getProject(projectId, ownerId);
  const sourceKind = project.source.kind;
  let root: string | null = null;
  let source: WorkspaceSource | null = null;
  try {
    source = service.sourceFor(project);
  } catch {
    source = null;
  }
  if (source?.localWorkspaceRoot) root = source.localWorkspaceRoot();
  if (root === null && sourceKind === 'server') root = project.source.locator;
  const ctx: ProjectContext = {
    projectId: project.id,
    ownerId: project.ownerId,
    workspaceRoot: root ?? project.source.locator,
    allowedRoots,
    sourceKind,
    revision: project.source.revision ?? null,
  };
  return { ctx, sourceKind };
}

export interface LspStatusWithSource {
  state: string;
  servers: ReturnType<LspManager['statusForProject']>;
  reason: string | null;
}

export async function lspStatusWithSource(manager: LspManager, ctx: ProjectContext): Promise<LspStatusWithSource> {
  if (ctx.sourceKind !== 'server') {
    return {
      state: 'unsupported',
      servers: [],
      reason: `language servers need a local workspace (source is ${ctx.sourceKind})`,
    };
  }
  if (!manager.supported) {
    return { state: 'unavailable', servers: [], reason: 'language-server runtime is disabled or unsupported in this environment' };
  }
  return { state: 'ok', servers: manager.statusForProject(ctx), reason: null };
}
