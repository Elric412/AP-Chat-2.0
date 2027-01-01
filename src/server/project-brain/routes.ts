/**
 * Project Brain API.
 *
 * Every route is scoped to the authenticated user, and a project owned by
 * somebody else is a 403 rather than an empty result. Indexing is explicitly
 * started: opening a project never silently reads a workspace.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import { getExecutionRuntime } from '../execution/runtime';
import { ProjectBrainError } from '../../project-brain/service';
import { SemanticUnavailableError } from '../../project-brain/semantic/native-provider';
import { ProjectBrainRuntime } from './runtime';
import { parseGitHubRepoUrl } from '../../research/github-sync';
import type { WorkspaceSourceRef } from '../../project-brain/types';
import { createLspRouter } from '../lsp/routes';

export const projectBrainRouter = Router();

let runtime: ProjectBrainRuntime | null = null;

export function getProjectBrainRuntime(): ProjectBrainRuntime {
  if (!runtime) {
    runtime = new ProjectBrainRuntime(getExecutionRuntime().apx.supervisor, getExecutionRuntime().dataDir);
  }
  return runtime;
}

function actor(req: Request): string {
  return (req as Request & { user?: { id?: string } }).user?.id ?? 'unauthenticated';
}

function fail(res: Response, status: number, message: string, code = 'PROJECT_ERROR'): void {
  res.status(status).json({ error: { message, code } });
}

function handle(res: Response, error: unknown): void {
  if (error instanceof ProjectBrainError) {
    const status =
      error.code === 'not_found' ? 404 : error.code === 'forbidden' ? 403 : error.code === 'invalid_state' ? 409 : error.code === 'cancelled' ? 499 : 503;
    fail(res, status, error.message, `PROJECT_${error.code.toUpperCase()}`);
    return;
  }
  if (error instanceof SemanticUnavailableError) {
    fail(res, 503, error.message, 'PROJECT_SEMANTIC_UNAVAILABLE');
    return;
  }
  fail(res, 500, error instanceof Error ? error.message : String(error));
}

projectBrainRouter.use(createLspRouter(getProjectBrainRuntime()));

projectBrainRouter.get('/projects', async (req: Request, res: Response) => {
  try {
    await getProjectBrainRuntime().ensureApx(actor(req));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ projects: getProjectBrainRuntime().service.listProjects(actor(req)) });
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.post('/projects', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const source = body.source as Record<string, unknown> | undefined;
    if (!source || typeof source !== 'object') {
      fail(res, 400, 'source is required', 'PROJECT_INVALID');
      return;
    }
    const kind = String(source.kind ?? '');
    let ref: WorkspaceSourceRef;
    if (kind === 'server') {
      const locator = String(source.locator ?? '').trim();
      if (!locator) {
        fail(res, 400, 'a server workspace needs a directory path', 'PROJECT_INVALID');
        return;
      }
      const hub = getProjectBrainRuntime();
      const resolved = path.resolve(locator);
      const canonicalize = (value: string): string => {
        try {
          return fs.realpathSync(path.resolve(value));
        } catch {
          return path.resolve(value);
        }
      };
      const resolvedCanonical = canonicalize(resolved);
      const allowed = hub.allowedRoots.some((root) => {
        const rootCanonical = canonicalize(root);
        return (
          resolvedCanonical === rootCanonical ||
          resolvedCanonical.startsWith(`${rootCanonical}${path.sep}`)
        );
      });
      // Carry the canonical path forward so the source and the check agree.
      const finalLocator = allowed ? resolvedCanonical : resolved;
      if (!allowed) {
        fail(
          res,
          403,
          `workspace roots are restricted to ${hub.allowedRoots.join(', ')}; set PROJECT_BRAIN_ROOTS on the host to allow another root`,
          'PROJECT_FORBIDDEN',
        );
        return;
      }
      ref = { kind: 'server', id: finalLocator, locator: finalLocator };
    } else if (kind === 'github') {
      const target = parseGitHubRepoUrl(String(source.locator ?? ''));
      if (!target) {
        fail(res, 400, 'expected a GitHub repository URL or owner/repo', 'PROJECT_INVALID');
        return;
      }
      ref = {
        kind: 'github',
        id: target.slug,
        locator: target.slug,
        branch: source.branch ? String(source.branch) : null,
      };
    } else {
      fail(res, 400, 'source kind must be "server" or "github" on this host', 'PROJECT_INVALID');
      return;
    }
    const hub = getProjectBrainRuntime();
    await hub.ensureApx(actor(req));
    const project = hub.service.createProject({
      name: String(body.name ?? ref.locator),
      description: body.description === undefined ? '' : String(body.description),
      ownerId: actor(req),
      source: ref,
    });
    res.status(201).json({ project });
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId', (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      status: getProjectBrainRuntime().service.status(String(req.params.projectId), actor(req)),
      events: getProjectBrainRuntime().service.events(String(req.params.projectId), actor(req)).slice(-20),
    });
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.delete('/projects/:projectId', (req: Request, res: Response) => {
  try {
    getProjectBrainRuntime().service.deleteProject(String(req.params.projectId), actor(req));
    res.status(204).end();
  } catch (error) {
    handle(res, error);
  }
});

function indexAction(force: boolean) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await getProjectBrainRuntime().service.index(String(req.params.projectId), actor(req), { force });
      res.json(result);
    } catch (error) {
      handle(res, error);
    }
  };
}

projectBrainRouter.post('/projects/:projectId/index', indexAction(false));
projectBrainRouter.post('/projects/:projectId/refresh', indexAction(true));

projectBrainRouter.get('/projects/:projectId/freshness', async (req: Request, res: Response) => {
  try {
    res.json(await getProjectBrainRuntime().service.freshness(String(req.params.projectId), actor(req)));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/search', (req: Request, res: Response) => {
  try {
    const query = String(req.query.q ?? '');
    const limit = Number(req.query.limit ?? 20);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ hits: getProjectBrainRuntime().service.search(String(req.params.projectId), actor(req), query, limit) });
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/symbol', (req: Request, res: Response) => {
  try {
    res.json({ symbols: getProjectBrainRuntime().service.definitions(String(req.params.projectId), actor(req), String(req.query.name ?? '')) });
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/references', (req: Request, res: Response) => {
  try {
    res.json(getProjectBrainRuntime().service.references(String(req.params.projectId), actor(req), String(req.query.symbol ?? '')));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/importers', (req: Request, res: Response) => {
  try {
    res.json(getProjectBrainRuntime().service.importers(String(req.params.projectId), actor(req), String(req.query.path ?? '')));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/impact', (req: Request, res: Response) => {
  try {
    const ref = String(req.query.ref ?? '');
    const kind = req.query.kind === 'symbol' ? 'symbol' : 'file';
    res.json(getProjectBrainRuntime().service.impact(String(req.params.projectId), actor(req), { kind, ref }));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/architecture', (req: Request, res: Response) => {
  try {
    res.json(getProjectBrainRuntime().service.architecture(String(req.params.projectId), actor(req)));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/file', async (req: Request, res: Response) => {
  try {
    const start = req.query.start === undefined ? undefined : Number(req.query.start);
    const end = req.query.end === undefined ? undefined : Number(req.query.end);
    const file = await getProjectBrainRuntime().service.readFile(
      String(req.params.projectId),
      actor(req),
      String(req.query.path ?? ''),
      start !== undefined && end !== undefined ? { start, end } : undefined,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json(file);
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/proactive', async (req: Request, res: Response) => {
  try {
    const maxFiles = req.query.maxFiles === undefined ? undefined : Number(req.query.maxFiles);
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      await getProjectBrainRuntime().service.proactive(String(req.params.projectId), actor(req), { maxFiles }),
    );
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/context', async (req: Request, res: Response) => {
  try {
    const maxFiles = req.query.maxFiles === undefined ? undefined : Number(req.query.maxFiles);
    res.json(
      await getProjectBrainRuntime().service.contextPackage(
        String(req.params.projectId),
        actor(req),
        String(req.query.q ?? ''),
        { maxFiles },
      ),
    );
  } catch (error) {
    handle(res, error);
  }
});

// ─── Semantic retrieval (optional, user-approved) ─────────────────────

projectBrainRouter.get('/projects/:projectId/semantic', async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await getProjectBrainRuntime().semantic.service.status(String(req.params.projectId), actor(req)));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.post('/projects/:projectId/semantic/index', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const embeddingMode = body.embeddingMode === 'remote' ? 'remote' : body.embeddingMode === 'local' ? 'local' : undefined;
    const status = await getProjectBrainRuntime().semantic.service.startIndex(String(req.params.projectId), actor(req), {
      confirm: body.confirm === true,
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(embeddingMode ? { embeddingMode } : {}),
      remoteConsent: body.remoteConsent === true,
      rebuild: body.rebuild === true,
    });
    res.status(202).json(status);
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.post('/projects/:projectId/semantic/cancel', async (req: Request, res: Response) => {
  try {
    res.json(await getProjectBrainRuntime().semantic.service.cancel(String(req.params.projectId), actor(req)));
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.delete('/projects/:projectId/semantic', async (req: Request, res: Response) => {
  try {
    const status = await getProjectBrainRuntime().semantic.service.remove(String(req.params.projectId), actor(req), {
      confirm: req.query.confirm === 'true',
    });
    res.json(status);
  } catch (error) {
    handle(res, error);
  }
});

projectBrainRouter.get('/projects/:projectId/semantic/search', async (req: Request, res: Response) => {
  try {
    const query = String(req.query.q ?? '');
    if (!query.trim()) {
      fail(res, 400, 'a query is required', 'PROJECT_INVALID');
      return;
    }
    const rawMode = req.query.mode;
    const mode = rawMode === 'exact' || rawMode === 'semantic' || rawMode === 'mixed' ? rawMode : undefined;
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    res.setHeader('Cache-Control', 'no-store');
    res.json(
      await getProjectBrainRuntime().semantic.service.search(String(req.params.projectId), actor(req), query, {
        ...(mode ? { mode } : {}),
        ...(limit ? { limit } : {}),
      }),
    );
  } catch (error) {
    handle(res, error);
  }
});
