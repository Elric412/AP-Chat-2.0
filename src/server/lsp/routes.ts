import { Router, type Request } from 'express';
import { z } from 'zod';
import { getLspManager } from './runtime';
import { projectContextFor } from '../../project-brain/lsp-adapter';
import type { ProjectBrainRuntime } from '../project-brain/runtime';
import { formatDiagnosticsForModel, formatLocationsForModel } from '../../lsp/formatting';

const PathQuerySchema = z.object({ path: z.string().min(1) });
const DiagnosticsQuerySchema = z.object({
  path: z.string().min(1),
  waitMs: z.coerce.number().int().min(0).max(30_000).optional(),
});
const PositionQuerySchema = z.object({
  path: z.string().min(1),
  line: z.coerce.number().int().min(0),
  character: z.coerce.number().int().min(0),
  includeDeclaration: z.enum(['true', 'false']).optional(),
  direction: z.enum(['incoming', 'outgoing']).optional(),
});
const SymbolQuerySchema = z.object({ query: z.string().min(1) });

function failure(res: { status: (code: number) => { json: (body: { error: string }) => void } }, message: string): void {
  res.status(400).json({ error: message });
}

function requireUserId(req: Request): string | null {
  return req.user?.id ?? null;
}

export function createLspRouter(projectBrain: ProjectBrainRuntime): Router {
  const router = Router();

  router.get('/projects/:projectId/lsp/status', async (req, res) => {
    try {
      const userId = requireUserId(req);
      if (!userId) {
        res.status(401).json({ error: 'authentication required' });
        return;
      }
      const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
      const manager = getLspManager();
      if (ctx.sourceKind !== 'server') {
        res.json({ state: 'unsupported', servers: [], reason: `language servers need a local workspace (source is ${ctx.sourceKind})` });
        return;
      }
      if (!manager.supported) {
        res.json({ state: 'unavailable', servers: [], reason: 'language-server runtime is disabled or unsupported in this environment' });
        return;
      }
      res.json({ state: 'ok', servers: manager.statusForProject(ctx), reason: null });
    } catch (error) {
      failure(res, error instanceof Error ? error.message : 'request failed');
    }
  });

  router.get('/projects/:projectId/lsp/diagnostics', async (req, res) => {
    try {
      const userId = requireUserId(req);
      if (!userId) {
        res.status(401).json({ error: 'authentication required' });
        return;
      }
      const parsed = DiagnosticsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'path query parameter is required' });
        return;
      }
      const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
      const manager = getLspManager();
      const result = await manager.diagnostics(ctx, parsed.data.path, { waitMs: parsed.data.waitMs });
      res.json({ ...result, text: formatDiagnosticsForModel(result) });
    } catch (error) {
      failure(res, error instanceof Error ? error.message : 'request failed');
    }
  });

  const queryFor = async (req: Request, kind: string) => {
    const userId = requireUserId(req);
    if (!userId) return null;
    const parsed = PositionQuerySchema.safeParse(req.query);
    if (!parsed.success) return null;
    const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
    const manager = getLspManager();
    const position = { line: parsed.data.line, character: parsed.data.character };
    switch (kind) {
      case 'hover':
        return manager.hover(ctx, parsed.data.path, position);
      case 'definition':
        return manager.definition(ctx, parsed.data.path, position);
      case 'references':
        return manager.references(ctx, parsed.data.path, position, parsed.data.includeDeclaration !== 'false');
      case 'implementation':
        return manager.implementation(ctx, parsed.data.path, position);
      case 'type-definition':
        return manager.typeDefinition(ctx, parsed.data.path, position);
      case 'call-hierarchy':
        return manager.callHierarchy(ctx, parsed.data.path, position, parsed.data.direction === 'outgoing' ? 'outgoing' : 'incoming');
      default:
        return null;
    }
  };

  for (const kind of ['hover', 'definition', 'references', 'implementation', 'type-definition', 'call-hierarchy']) {
    router.get(`/projects/:projectId/lsp/${kind}`, async (req, res) => {
      try {
        const userId = requireUserId(req);
        if (!userId) {
          res.status(401).json({ error: 'authentication required' });
          return;
        }
        const result = await queryFor(req, kind);
        if (result === null) {
          res.status(400).json({ error: 'path, line and character are required' });
          return;
        }
        const locations = 'locations' in result ? result.locations : undefined;
        if (locations) {
          res.json({ ...result, text: formatLocationsForModel(kind, locations.map((l) => ({ path: l.path, range: l.range })), 8000, 'omittedCount' in result ? result.omittedCount : 0) });
          return;
        }
        res.json(result);
      } catch (error) {
        failure(res, error instanceof Error ? error.message : 'request failed');
      }
    });
  }

  router.get('/projects/:projectId/lsp/document-symbols', async (req, res) => {
    try {
      const userId = requireUserId(req);
      if (!userId) {
        res.status(401).json({ error: 'authentication required' });
        return;
      }
      const parsed = PathQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'path query parameter is required' });
        return;
      }
      const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
      res.json(await getLspManager().documentSymbols(ctx, parsed.data.path));
    } catch (error) {
      failure(res, error instanceof Error ? error.message : 'request failed');
    }
  });

  router.get('/projects/:projectId/lsp/workspace-symbols', async (req, res) => {
    try {
      const userId = requireUserId(req);
      if (!userId) {
        res.status(401).json({ error: 'authentication required' });
        return;
      }
      const parsed = SymbolQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        res.status(400).json({ error: 'query parameter is required' });
        return;
      }
      const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
      res.json(await getLspManager().workspaceSymbols(ctx, parsed.data.query));
    } catch (error) {
      failure(res, error instanceof Error ? error.message : 'request failed');
    }
  });

  router.post('/projects/:projectId/lsp/:serverId/restart', async (req, res) => {
    try {
      const userId = requireUserId(req);
      if (!userId) {
        res.status(401).json({ error: 'authentication required' });
        return;
      }
      const { ctx } = projectContextFor(projectBrain.service, String(req.params.projectId), userId, projectBrain.allowedRoots);
      const status = await getLspManager().restart(ctx, String(req.params.serverId));
      if (!status) {
        res.status(404).json({ error: 'no such language server for this project' });
        return;
      }
      res.json(status);
    } catch (error) {
      failure(res, error instanceof Error ? error.message : 'request failed');
    }
  });

  return router;
}
