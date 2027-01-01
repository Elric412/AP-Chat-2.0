/**
 * Workspace API. Mounted under the authenticated `/api` router, so every
 * handler scopes data to `req.user.id`. A workspace id is not a capability:
 * another tenant's id returns 404 exactly like a missing one.
 */

import { Router, type Request, type Response } from 'express';
import { durableStore } from '../storage/durable-store';
import { WorkspaceError, type WorkspaceDevTask, type WorkspaceLspRequest, type WorkspacePackageManager, type WorkspaceProcessLog } from '../../workspace/types';
import { WorkspaceService, workspaceService } from './workspace-service';
import { WorkspaceScriptToolStore, type ScriptToolCreateInput } from './script-tools';

type AsyncHandler = (req: Request, res: Response) => Promise<void>;
type Handler = (req: Request, res: Response) => void;

function actor(req: Request): string | null {
  return req.user?.id ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyOf(req: Request): Record<string, unknown> {
  return isRecord(req.body) ? req.body : {};
}

function paramOf(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  return typeof value === 'string' ? value : undefined;
}

function queryNumber(req: Request, key: string): number | undefined {
  const raw = queryString(req, key);
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function errorStatus(kind: WorkspaceError['kind']): number {
  switch (kind) {
    case 'not_found': return 404;
    case 'permission_denied':
    case 'policy_blocked': return 403;
    case 'already_exists': return 409;
    case 'quota_exceeded': return 413;
    case 'sandbox_unavailable': return 503;
    case 'unsupported': return 501;
    case 'timeout': return 504;
    case 'cancelled': return 499;
    case 'invalid_input':
    case 'invalid_path':
    case 'non_zero_exit':
    case 'launch_failure':
      return 400;
    default: return 500;
  }
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof WorkspaceError) {
    res.status(errorStatus(error.kind)).json({ error: error.message, errorKind: error.kind });
    return;
  }
  res.status(500).json({ error: error instanceof Error ? error.message : 'Workspace operation failed.' });
}

const wrap = (handler: AsyncHandler): ((req: Request, res: Response) => void) => {
  return (req, res) => {
    void handler(req, res).catch((error: unknown) => {
      if (!res.headersSent) sendError(res, error);
      else res.end();
    });
  };
};

function claimConversation(userId: string, conversationId: string): boolean {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(conversationId)) return false;
  if (!durableStore.claimConversation(conversationId, userId)) {
    return durableStore.isConversationOwner(conversationId, userId);
  }
  return true;
}

const PACKAGE_MANAGERS: readonly WorkspacePackageManager[] = ['npm', 'pnpm', 'yarn', 'bun', 'pip', 'uv'];
const DEV_TASKS: readonly WorkspaceDevTask[] = ['install', 'build', 'test', 'lint', 'format'];

function previewPrefix(workspaceId: string, port: number): string {
  return `/api/workspaces/${workspaceId}/previews/${port}/`;
}

function rewritePreviewBody(body: Buffer, contentType: string, prefix: string): Buffer {
  const type = contentType.toLowerCase();
  const textual = type.includes('text/html') || type.includes('javascript') || type.includes('text/css');
  if (!textual) return body;
  const text = body.toString('utf-8');
  let out = text;
  if (type.includes('text/html')) {
    out = out.replace(/\b(src|href|action)=(["'])\/(?!\/)/g, (_match, attr: string, quote: string) => `${attr}=${quote}${prefix}`);
  }
  if (type.includes('javascript')) {
    out = out.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])\/(?!\/)/g, (_match, lead: string, quote: string) => `${lead}${quote}${prefix}`);
  }
  if (type.includes('text/css')) {
    out = out.replace(/url\(\s*(["']?)\/(?!\/)/g, (_match, quote: string) => `url(${quote}${prefix}`);
  }
  return Buffer.from(out, 'utf-8');
}

export function createWorkspaceRouter(service: WorkspaceService = workspaceService): Router {
  const router = Router();
  service.initialize();

  const requireActor = (req: Request, res: Response): string | null => {
    const userId = actor(req);
    if (!userId) {
      res.status(401).json({ error: 'Authentication required.' });
      return null;
    }
    return userId;
  };

  // ─── Workspace lifecycle ───────────────────────────────────────────────

  router.get('/workspaces', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    res.json({ workspaces: service.list(userId) });
  });

  router.post('/workspaces', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const body = bodyOf(req);
    if (typeof body.conversationId === 'string' && body.conversationId && !claimConversation(userId, body.conversationId)) {
      res.status(403).json({ error: 'Conversation belongs to another tenant.' });
      return;
    }
    try {
      const record = service.create(userId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.repoPath !== undefined ? { repoPath: body.repoPath } : {}),
        ...(body.conversationId !== undefined ? { conversationId: body.conversationId } : {}),
        ...(body.policy !== undefined ? { policy: body.policy } : {}),
        ...(body.limits !== undefined ? { limits: body.limits } : {}),
      });
      res.status(201).json({ workspace: record });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get('/workspaces/:id', wrap(async (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      const { record, runtime } = service.runtimeForUser(userId, paramOf(req.params.id));
      res.json({ workspace: record, health: runtime.health(), isolation: runtime.isolation(), previews: await runtime.previews() });
    } catch (error) {
      sendError(res, error);
    }
  }));

  router.patch('/workspaces/:id', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const body = bodyOf(req);
    try {
      const record = service.update(userId, paramOf(req.params.id), {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(body.policy !== undefined ? { policy: body.policy } : {}),
        ...(body.limits !== undefined ? { limits: body.limits } : {}),
      });
      res.json({ workspace: record });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete('/workspaces/:id', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      service.delete(userId, paramOf(req.params.id));
      res.json({ deleted: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/workspaces/:id/suspend', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      res.json({ workspace: service.suspend(userId, paramOf(req.params.id)) });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/resume', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      res.json({ workspace: service.resume(userId, paramOf(req.params.id)) });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/attach', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const conversationId = String(bodyOf(req).conversationId ?? '');
    if (!claimConversation(userId, conversationId)) {
      res.status(403).json({ error: 'Conversation id is invalid or owned by another tenant.' });
      return;
    }
    try {
      res.json({ workspace: service.attachConversation(userId, paramOf(req.params.id), conversationId) });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/detach', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      const conversationId = String(bodyOf(req).conversationId ?? '');
      service.detachConversation(userId, conversationId);
      res.json({ detached: true, conversationId });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/snapshot', wrap(async (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const body = bodyOf(req);
    const snapshot = await service.snapshot(userId, paramOf(req.params.id), typeof body.label === 'string' ? body.label : undefined);
    res.status(201).json({ snapshot });
  }));

  router.get('/workspaces/:id/snapshots', wrap(async (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      res.json({ snapshots: await service.listSnapshots(userId, paramOf(req.params.id)) });
    } catch (error) { sendError(res, error); }
  }));

  router.post('/workspaces/:id/restore', wrap(async (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const snapshotId = String(bodyOf(req).snapshotId ?? '');
    if (!snapshotId) {
      res.status(400).json({ error: 'snapshotId is required.' });
      return;
    }
    await service.restore(userId, paramOf(req.params.id), snapshotId);
    res.json({ restored: snapshotId });
  }));

  router.post('/workspaces/:id/fork', wrap(async (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    const body = bodyOf(req);
    const workspace = await service.fork(userId, paramOf(req.params.id), typeof body.name === 'string' ? body.name : undefined);
    res.status(201).json({ workspace });
  }));

  // ─── Events ────────────────────────────────────────────────────────────

  router.get('/workspaces/:id/events', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    try {
      const limit = queryNumber(req, 'limit');
      const since = queryNumber(req, 'since');
      const events = service.listEvents(userId, paramOf(req.params.id), {
        ...(limit !== undefined ? { limit } : {}),
        ...(since !== undefined ? { since } : {}),
      });
      res.json({ events });
    } catch (error) { sendError(res, error); }
  });

  router.get('/workspaces/:id/events/stream', (req: Request, res: Response) => {
    const userId = requireActor(req, res);
    if (!userId) return;
    let unsubscribe: () => void;
    try {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write('retry: 3000\n\n');
      unsubscribe = service.subscribe(userId, paramOf(req.params.id), (event) => {
        res.write(`event: workspace\ndata: ${JSON.stringify(event)}\n\n`);
      });
    } catch (error) {
      if (!res.headersSent) sendError(res, error);
      return;
    }
    const heartbeat = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch { /* disconnected */ }
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = (): void => {
      clearInterval(heartbeat);
      try { unsubscribe(); } catch { /* already removed */ }
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  // ─── Confinement and workspace context helpers ─────────────────────────

  const withRuntime = (req: Request, res: Response): { userId: string; workspaceId: string; runtime: ReturnType<WorkspaceService['runtimeForUser']>['runtime']; record: ReturnType<WorkspaceService['runtimeForUser']>['record'] } | null => {
    const userId = requireActor(req, res);
    if (!userId) return null;
    try {
      const workspaceId = paramOf(req.params.id);
      const { record, runtime } = service.runtimeForUser(userId, workspaceId);
      return { userId, workspaceId, runtime, record };
    } catch (error) {
      sendError(res, error);
      return null;
    }
  };

  // ─── Filesystem ────────────────────────────────────────────────────────

  router.get('/workspaces/:id/files', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const dir = queryString(req, 'path');
    const entries = await ctx.runtime.list(dir ?? '');
    res.json({ path: dir ?? '', entries });
  }));

  router.get('/workspaces/:id/stat', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const nodePath = queryString(req, 'path');
    if (!nodePath) { res.status(400).json({ error: 'path is required.' }); return; }
    const stat = await ctx.runtime.stat(nodePath);
    if (!stat) { res.status(404).json({ error: 'Path not found.' }); return; }
    res.json({ stat });
  }));

  router.get('/workspaces/:id/file', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const nodePath = queryString(req, 'path');
    if (!nodePath) { res.status(400).json({ error: 'path is required.' }); return; }
    const offset = queryNumber(req, 'offset');
    const limit = queryNumber(req, 'limit');
    const result = await ctx.runtime.readText(nodePath, {
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    res.json({ file: result });
  }));

  router.get('/workspaces/:id/file/raw', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const nodePath = queryString(req, 'path');
    if (!nodePath) { res.status(400).json({ error: 'path is required.' }); return; }
    const stat = await ctx.runtime.stat(nodePath);
    if (!stat || stat.kind !== 'file') { res.status(404).json({ error: 'File not found.' }); return; }
    const bytes = await ctx.runtime.readBinary(nodePath);
    const ext = (nodePath.split('.').pop() ?? '').toLowerCase();
    const types: Record<string, string> = {
      png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
      svg: 'image/svg+xml', pdf: 'application/pdf', json: 'application/json', txt: 'text/plain; charset=utf-8',
      md: 'text/plain; charset=utf-8', html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
      js: 'text/javascript; charset=utf-8', csv: 'text/csv; charset=utf-8',
    };
    res.setHeader('Content-Type', types[ext] ?? 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(nodePath.split('/').pop() ?? 'file')}"`);
    } else if (!types[ext] || types[ext] === 'text/html; charset=utf-8' || types[ext] === 'image/svg+xml') {
      // User-controlled markup is only ever an attachment unless explicitly requested as a download.
      res.setHeader('Content-Disposition', 'attachment');
    }
    res.send(Buffer.from(bytes));
  }));

  router.put('/workspaces/:id/file', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    if (typeof body.path !== 'string' || !body.path) { res.status(400).json({ error: 'path is required.' }); return; }
    if (typeof body.content !== 'string') { res.status(400).json({ error: 'content must be a string.' }); return; }
    const file = await ctx.runtime.writeText(body.path, body.content, {
      ...(typeof body.expectedRevision === 'string' ? { expectedRevision: body.expectedRevision } : {}),
    });
    res.json({ file });
  }));

  router.post('/workspaces/:id/mkdir', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    if (typeof body.path !== 'string' || !body.path) { res.status(400).json({ error: 'path is required.' }); return; }
    await ctx.runtime.mkdir(body.path, { recursive: body.recursive !== false });
    res.json({ ok: true, path: body.path });
  }));

  router.post('/workspaces/:id/rename', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    if (typeof body.from !== 'string' || typeof body.to !== 'string' || !body.from || !body.to) {
      res.status(400).json({ error: 'from and to are required.' });
      return;
    }
    await ctx.runtime.rename(body.from, body.to);
    res.json({ ok: true, from: body.from, to: body.to });
  }));

  router.delete('/workspaces/:id/file', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const nodePath = queryString(req, 'path');
    if (!nodePath) { res.status(400).json({ error: 'path is required.' }); return; }
    await ctx.runtime.remove(nodePath, { recursive: req.query.recursive === '1' || req.query.recursive === 'true' });
    res.json({ ok: true, path: nodePath });
  }));

  router.get('/workspaces/:id/search', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const query = queryString(req, 'q') ?? '';
    const maxMatches = queryNumber(req, 'maxMatches');
    const result = await ctx.runtime.search(query, {
      caseSensitive: req.query.caseSensitive === '1' || req.query.caseSensitive === 'true',
      ...(maxMatches !== undefined ? { maxMatches } : {}),
      ...(queryString(req, 'path') ? { path: queryString(req, 'path')! } : {}),
    });
    res.json({ search: result });
  }));

  router.get('/workspaces/:id/watch', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write('retry: 2000\n\n');
    const unwatch = ctx.runtime.watch((event) => {
      res.write(`event: fs\ndata: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch { /* closed */ } }, 15_000);
    heartbeat.unref?.();
    const cleanup = (): void => { clearInterval(heartbeat); unwatch(); };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  });

  // ─── Execution, processes and terminals ────────────────────────────────

  router.post('/workspaces/:id/exec', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const result = await ctx.runtime.execute({
      ...(typeof body.command === 'string' ? { command: body.command } : {}),
      ...(typeof body.executable === 'string' ? { executable: body.executable } : {}),
      ...(Array.isArray(body.args) ? { args: body.args.map((value) => String(value)) } : {}),
      ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
      ...(typeof body.stdin === 'string' ? { stdin: body.stdin } : {}),
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
      ...(isRecord(body.env) ? { env: Object.fromEntries(Object.entries(body.env).map(([k, v]) => [k, String(v)])) } : {}),
      ...(typeof body.networkAllowed === 'boolean' ? { networkAllowed: body.networkAllowed } : {}),
    });
    res.json({ result });
  }));

  router.get('/workspaces/:id/processes', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    res.json({ processes: ctx.runtime.listProcesses(), previews: await ctx.runtime.previews() });
  }));

  router.post('/workspaces/:id/processes', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const process = await ctx.runtime.startProcess({
      ...(typeof body.command === 'string' ? { command: body.command } : {}),
      ...(typeof body.executable === 'string' ? { executable: body.executable } : {}),
      ...(Array.isArray(body.args) ? { args: body.args.map((value) => String(value)) } : {}),
      ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
      ...(typeof body.interactive === 'boolean' ? { interactive: body.interactive } : {}),
      ...(typeof body.cols === 'number' ? { cols: body.cols } : {}),
      ...(typeof body.rows === 'number' ? { rows: body.rows } : {}),
    });
    res.status(201).json({ process });
  }));

  router.post('/workspaces/:id/terminals', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const process = await ctx.runtime.startProcess({
      ...(typeof body.command === 'string' && body.command.trim() ? { command: body.command } : {}),
      interactive: true,
      ...(typeof body.cols === 'number' ? { cols: body.cols } : {}),
      ...(typeof body.rows === 'number' ? { rows: body.rows } : {}),
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : { timeoutMs: 30 * 60_000 }),
    });
    res.status(201).json({ process });
  }));

  router.get('/workspaces/:id/processes/:pid', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const process = ctx.runtime.getProcess(paramOf(req.params.pid));
    if (!process) { res.status(404).json({ error: 'Process not found.' }); return; }
    res.json({ process });
  });

  router.get('/workspaces/:id/processes/:pid/log', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const offset = queryNumber(req, 'offset');
    const limit = queryNumber(req, 'limit');
    const streamRaw = queryString(req, 'stream');
    const stream = streamRaw === 'stdout' || streamRaw === 'stderr' ? streamRaw : 'combined';
    try {
      const log = await ctx.runtime.readProcessLog(paramOf(req.params.pid), {
        stream,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      res.json({ log });
    } catch (error) { sendError(res, error); }
  }));

  /**
   * Push stream of one process's output. The runtime notifies on every write,
   * the handler reads only the new tail and sends it as a `log` event carrying
   * `nextOffset`, so a reconnect resumes from the offset the client last
   * applied. Runtimes without push (a remote sandbox) get server-paced reads
   * instead of client polling. Ended by an `end` event when the process exits.
   */
  const activeLogStreams = new Map<string, number>();
  const MAX_LOG_STREAMS_PER_WORKSPACE = 6;

  router.get('/workspaces/:id/processes/:pid/log/stream', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const pid = paramOf(req.params.pid);
    const streamRaw = queryString(req, 'stream');
    const stream = streamRaw === 'stdout' || streamRaw === 'stderr' ? streamRaw : 'combined';
    const open = activeLogStreams.get(ctx.workspaceId) ?? 0;
    if (open >= MAX_LOG_STREAMS_PER_WORKSPACE) {
      res.status(429).json({ error: 'Too many open terminal streams for this workspace. Close one and retry.' });
      return;
    }

    void (async () => {
      // Access and existence are checked before the stream opens, so a foreign
      // workspace or unknown process gets a normal JSON error.
      const requestedOffset = Math.max(0, Math.trunc(queryNumber(req, 'offset') ?? 0));
      let first: WorkspaceProcessLog;
      try {
        first = await ctx.runtime.readProcessLog(pid, { stream, offset: requestedOffset, limit: 16_000 });
      } catch (error) { sendError(res, error); return; }

      activeLogStreams.set(ctx.workspaceId, (activeLogStreams.get(ctx.workspaceId) ?? 0) + 1);
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      let offset = first.nextOffset;
      let closed = false;
      let flushing = false;
      let again = false;
      let unsubscribe: (() => void) | null = null;
      let paced: ReturnType<typeof setInterval> | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;

      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        if (paced) clearInterval(paced);
        if (heartbeat) clearInterval(heartbeat);
        const remaining = (activeLogStreams.get(ctx.workspaceId) ?? 1) - 1;
        if (remaining <= 0) activeLogStreams.delete(ctx.workspaceId);
        else activeLogStreams.set(ctx.workspaceId, remaining);
      };
      req.on('close', cleanup);
      req.on('aborted', cleanup);
      res.on('error', cleanup);
      res.on('close', cleanup);

      const send = (event: string, data: unknown): void => {
        if (closed) return;
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { cleanup(); }
      };

      const flush = async (): Promise<void> => {
        if (closed) return;
        if (flushing) { again = true; return; }
        // Backpressure: stop reading while the client is behind on the socket.
        if (res.writableLength > 1_000_000) return;
        flushing = true;
        try {
          const log = await ctx.runtime.readProcessLog(pid, { stream, offset, limit: 16_000 });
          if (closed) return;
          const reset = log.nextOffset < offset;
          send('log', {
            processId: pid,
            text: log.text,
            nextOffset: log.nextOffset,
            status: log.status,
            outputSeq: log.outputSeq,
            outputRetained: log.outputRetained,
            ...(reset ? { reset: true } : {}),
          });
          offset = log.nextOffset;
          if (log.status !== 'running') {
            send('end', { processId: pid, status: log.status, nextOffset: offset });
            cleanup();
            res.end();
          }
        } catch (error) {
          // Named `stream_error`: a bare `error` event would collide with the
          // EventSource connection-error event on the client.
          send('stream_error', { processId: pid, message: error instanceof Error ? error.message : 'The process could not be read.' });
          cleanup();
          res.end();
        } finally {
          flushing = false;
          if (again && !closed) { again = false; void flush(); }
        }
      };

      // The first event reflects what was read before the stream opened.
      send('log', {
        processId: pid,
        text: first.text,
        nextOffset: first.nextOffset,
        status: first.status,
        outputSeq: first.outputSeq,
        outputRetained: first.outputRetained,
        ...(first.nextOffset < requestedOffset ? { reset: true } : {}),
      });
      if (first.status !== 'running') {
        send('end', { processId: pid, status: first.status, nextOffset: offset });
        cleanup();
        res.end();
        return;
      }

      unsubscribe = ctx.runtime.subscribeProcess?.(pid, () => { void flush(); }) ?? null;
      if (!unsubscribe) paced = setInterval(() => { void flush(); }, 150);
      heartbeat = setInterval(() => {
        if (closed) return;
        try { res.write(': keep-alive\n\n'); } catch { cleanup(); }
      }, 15_000);
      heartbeat.unref?.();
      paced?.unref?.();
    })().catch((error: unknown) => {
      if (!res.headersSent) sendError(res, error);
      else res.end();
    });
  });

  router.post('/workspaces/:id/processes/:pid/input', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const process = await ctx.runtime.writeProcessInput(paramOf(req.params.pid), String(bodyOf(req).data ?? ''));
      res.json({ process });
    } catch (error) { sendError(res, error); }
  }));

  router.post('/workspaces/:id/processes/:pid/resize', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const body = bodyOf(req);
      const process = await ctx.runtime.resizeProcess(paramOf(req.params.pid), Number(body.cols) || 120, Number(body.rows) || 32);
      res.json({ process });
    } catch (error) { sendError(res, error); }
  }));

  router.post('/workspaces/:id/processes/:pid/stop', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      res.json({ process: await ctx.runtime.stopProcess(paramOf(req.params.pid)) });
    } catch (error) { sendError(res, error); }
  }));

  router.post('/workspaces/:id/processes/:pid/wait', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const timeoutMs = Math.max(100, Math.min(60_000, Number(bodyOf(req).timeoutMs) || 10_000));
    const process = await ctx.runtime.waitForProcessExit(paramOf(req.params.pid), timeoutMs);
    res.json({ process });
  }));

  // ─── Development capabilities ──────────────────────────────────────────

  router.get('/workspaces/:id/project', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    res.json({ project: await ctx.runtime.detectProject() });
  }));

  router.post('/workspaces/:id/install', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    if (body.manager !== undefined && !PACKAGE_MANAGERS.includes(body.manager as WorkspacePackageManager)) {
      res.status(400).json({ error: `manager must be one of ${PACKAGE_MANAGERS.join(', ')}` });
      return;
    }
    const result = await ctx.runtime.installDependencies({
      ...(body.manager !== undefined ? { manager: body.manager as WorkspacePackageManager } : {}),
      ...(Array.isArray(body.packages) ? { packages: body.packages.map((value) => String(value)) } : {}),
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
    });
    res.json({ result });
  }));

  router.post('/workspaces/:id/tasks/:task', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const task = paramOf(req.params.task) as WorkspaceDevTask;
    if (!DEV_TASKS.includes(task)) {
      res.status(400).json({ error: `task must be one of ${DEV_TASKS.join(', ')}` });
      return;
    }
    const body = bodyOf(req);
    const result = await ctx.runtime.runTask({
      task,
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
    });
    res.json({ result });
  }));

  router.post('/workspaces/:id/lsp', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const body = bodyOf(req);
    const methods = ['status', 'diagnostics', 'definition', 'references', 'hover', 'document_symbols', 'workspace_symbols'];
    if (typeof body.method !== 'string' || !methods.includes(body.method)) {
      res.status(400).json({ error: `method must be one of ${methods.join(', ')}` });
      return;
    }
    const request: WorkspaceLspRequest = {
      method: body.method as WorkspaceLspRequest['method'],
      ...(typeof body.path === 'string' ? { path: body.path } : {}),
      ...(typeof body.line === 'number' ? { line: body.line } : {}),
      ...(typeof body.character === 'number' ? { character: body.character } : {}),
      ...(typeof body.query === 'string' ? { query: body.query } : {}),
    };
    res.json({ lsp: await ctx.runtime.lsp(request) });
  }));

  router.get('/workspaces/:id/git', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const action = (queryString(req, 'action') ?? 'status') as 'status' | 'diff' | 'branch' | 'log';
    if (!['status', 'diff', 'branch', 'log'].includes(action)) {
      res.status(400).json({ error: 'action must be status, diff, branch or log' });
      return;
    }
    const nodePath = queryString(req, 'path');
    const result = await ctx.runtime.git(action, {
      ...(nodePath ? { path: nodePath } : {}),
    });
    res.json({ git: result });
  }));

  router.post('/workspaces/:id/git/commit', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const message = String(bodyOf(req).message ?? '');
    const result = await ctx.runtime.git('commit', { commitMessage: message });
    res.json({ git: result });
  }));

  router.post('/workspaces/:id/previews/:port/expose', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const port = Number(paramOf(req.params.port));
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        res.status(400).json({ error: 'Invalid preview port.' });
        return;
      }
      const exposed = bodyOf(req).exposed === undefined ? true : bodyOf(req).exposed === true;
      res.json({ preview: await ctx.runtime.exposePreview(port, exposed) });
    } catch (error) { sendError(res, error); }
  }));

  // ─── Workspace-local script tools ──────────────────────────────────────

  const toolStoreFor = (ctx: NonNullable<ReturnType<typeof withRuntime>>): WorkspaceScriptToolStore => new WorkspaceScriptToolStore(
    ctx.runtime,
    service.workspaceControlDir(ctx.workspaceId),
    ctx.record.policy,
    (type, data) => {
      service.emit(ctx.workspaceId, { type, data });
    },
  );

  router.get('/workspaces/:id/tools', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      res.json({ tools: toolStoreFor(ctx).list() });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/tools', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const body = bodyOf(req);
      const input: ScriptToolCreateInput = {
        ...(typeof body.id === 'string' ? { id: body.id } : {}),
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.runtime !== undefined ? { runtime: body.runtime } : {}),
        ...(body.implementationPath !== undefined ? { implementationPath: body.implementationPath } : {}),
        ...(body.inputSchema !== undefined ? { inputSchema: body.inputSchema } : {}),
        ...(body.output !== undefined ? { output: body.output } : {}),
        ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
        ...(body.executionPolicy !== undefined ? { executionPolicy: body.executionPolicy } : {}),
        ...(body.tests !== undefined ? { tests: body.tests } : {}),
        ...(body.version !== undefined ? { version: body.version } : {}),
      };
      const tool = toolStoreFor(ctx).create(input, { by: 'user' });
      res.status(201).json({ tool });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/tools/:toolId/test', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const report = await toolStoreFor(ctx).test(paramOf(req.params.toolId));
    res.json({ report });
  }));

  router.post('/workspaces/:id/tools/:toolId/run', wrap(async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const result = await toolStoreFor(ctx).run(paramOf(req.params.toolId), bodyOf(req).input ?? {});
    res.json({ result });
  }));

  router.post('/workspaces/:id/tools/:toolId/enable', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const enabled = bodyOf(req).enabled !== false;
      const tool = toolStoreFor(ctx).setEnabled(paramOf(req.params.toolId), enabled);
      res.json({ tool });
    } catch (error) { sendError(res, error); }
  });

  router.post('/workspaces/:id/tools/:toolId/rollback', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const version = Number(bodyOf(req).version);
      const tool = toolStoreFor(ctx).rollback(paramOf(req.params.toolId), version);
      res.json({ tool });
    } catch (error) { sendError(res, error); }
  });

  router.delete('/workspaces/:id/tools/:toolId', (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    try {
      const removed = toolStoreFor(ctx).remove(paramOf(req.params.toolId));
      if (!removed) { res.status(404).json({ error: 'Script tool not found.' }); return; }
      res.json({ removed: true });
    } catch (error) { sendError(res, error); }
  });

  // ─── Internal preview proxy ────────────────────────────────────────────
  // The proxy only reaches a loopback port that was detected from workspace
  // process output and explicitly exposed. It never accepts a host parameter.

  const proxyPreview: AsyncHandler = async (req: Request, res: Response) => {
    const ctx = withRuntime(req, res);
    if (!ctx) return;
    const port = Number(paramOf(req.params.port));
    const preview = (await ctx.runtime.previews()).find((item) => item.port === port);
    if (!preview) { res.status(404).json({ error: 'No preview was detected on that port.' }); return; }
    if (!preview.exposed) {
      res.status(403).json({ error: 'Preview is internal. Enable preview exposure in workspace policy or expose this port first.' });
      return;
    }
    const rest = req.path.replace(`/workspaces/${ctx.workspaceId}/previews/${port}`, '') || '/';
    const search = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const previewOrigin = (await ctx.runtime.previewTarget?.(port)) ?? `http://127.0.0.1:${port}`;
    const target = `${previewOrigin}${rest.startsWith('/') ? rest : `/${rest}`}${search}`;
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (!value || ['host', 'cookie', 'authorization', 'connection', 'content-length', 'accept-encoding'].includes(key.toLowerCase())) continue;
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      const method = req.method.toUpperCase();
      const init: RequestInit = { method, headers, redirect: 'manual' };
      if (!['GET', 'HEAD'].includes(method) && req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) {
          init.body = req.body as unknown as BodyInit;
        } else if (typeof req.body === 'string') {
          init.body = req.body;
        } else {
          init.body = JSON.stringify(req.body);
          if (!headers.has('content-type')) headers.set('content-type', 'application/json');
        }
      }
      const upstream = await fetch(target, { ...init, signal: AbortSignal.timeout(20_000) });
      const contentType = upstream.headers.get('content-type') ?? '';
      const prefix = previewPrefix(ctx.workspaceId, port);
      for (const [key, value] of upstream.headers.entries()) {
        const lower = key.toLowerCase();
        if (['content-length', 'transfer-encoding', 'connection', 'content-security-policy', 'x-frame-options', 'set-cookie'].includes(lower)) continue;
        if (lower === 'location') {
          const rewritten = value.startsWith(previewOrigin) ? value.replace(previewOrigin, prefix.replace(/\/$/, '')) : value;
          res.setHeader('Location', rewritten);
          continue;
        }
        res.setHeader(key, value);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const raw = Buffer.from(await upstream.arrayBuffer());
      const body = method === 'HEAD' ? Buffer.alloc(0) : rewritePreviewBody(raw, contentType, prefix);
      res.status(upstream.status).send(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(502).json({ error: `Preview upstream is unavailable: ${message}` });
    }
  };
  router.all('/workspaces/:id/previews/:port', wrap(proxyPreview));
  router.all('/workspaces/:id/previews/:port/*previewPath', wrap(proxyPreview));
  return router;
}
