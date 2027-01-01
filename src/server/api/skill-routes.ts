/**
 * Custom skills: list, read files, create, update, toggle, delete, and archive
 * upload.
 *
 * Split out of `./routes.ts`: the group is self-contained (every handler
 * resolves the tenant through `actor` and visibility through `skillVisibleTo`)
 * and keeping it inline pushed the main router past the size where a single
 * file stops being reviewable.
 */
import express, { Router, type Request, type Response } from 'express';
import fs from 'node:fs';
import { importSkillArchive, ArchiveImportError } from '../skills/archive-importer';
import {
  getSkillFileContent,
  loadSkillLibrary,
  loadSkillDirectory,
  readSkillResourceRich,
  type GetSkillFileOptions,
  type ResolvedSkillFile,
} from '../skills/loader';
import { probeSkillRuntime } from '../skills/script-runtime';
import { isSensitiveResourcePath } from '../../builtins/resources';
import { durableStore } from '../storage/durable-store';

export interface SkillRouterDeps {
  /** The authenticated tenant for this request. */
  actor: (req: Request) => string;
  /** Whether this tenant may see a custom skill; skills on disk are shared. */
  skillVisibleTo: (req: Request, skillRef: string) => boolean;
}

const SAFE_INLINE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'application/pdf',
]);

function isSafeInlineMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  if (SAFE_INLINE_MIMES.has(lower)) return true;
  if (lower.startsWith('audio/') || lower.startsWith('video/') || lower.startsWith('font/')) return true;
  return false;
}

function isSecurityRejection(message: string): boolean {
  return /escapes the skill directory|blocked by secret|credential protection policy|cannot access/i.test(message);
}

function parseReadOptions(query: Request['query']): GetSkillFileOptions {
  const options: GetSkillFileOptions = {};
  if (typeof query.startLine === 'string' && /^\d+$/.test(query.startLine)) {
    options.startLine = Math.max(1, Number.parseInt(query.startLine, 10));
  }
  if (typeof query.endLine === 'string' && /^\d+$/.test(query.endLine)) {
    options.endLine = Math.max(1, Number.parseInt(query.endLine, 10));
  }
  if (typeof query.maxBytes === 'string' && /^\d+$/.test(query.maxBytes)) {
    options.maxBytes = Math.max(256, Math.min(2 * 1024 * 1024, Number.parseInt(query.maxBytes, 10)));
  }
  if (query.mode === 'full' || query.mode === 'range' || query.mode === 'preview' || query.mode === 'metadata') {
    options.mode = query.mode;
  }
  return options;
}

function sanitizePublicFileResult(result: ResolvedSkillFile): Omit<ResolvedSkillFile, 'absolutePath'> {
  const { absolutePath: _omitted, ...publicResult } = result;
  return publicResult;
}

export function createSkillRouter({ actor, skillVisibleTo }: SkillRouterDeps): Router {
  const router = Router();

  router.get('/skills', (req: Request, res: Response) => {
    const userId = actor(req);
    const customSkills = durableStore.listCustomSkills(userId);
    const lib = loadSkillLibrary({ userId });

    // Enrich custom skills with on-disk companion files and descriptors if available
    const enriched = customSkills.map((cs) => {
      let diskSkill = lib.skills.find((s) => s.id === cs.id || s.name.toLowerCase() === cs.name.toLowerCase());
      if (!diskSkill && cs.dir && fs.existsSync(cs.dir)) {
        try {
          diskSkill = loadSkillDirectory(cs.dir) || undefined;
        } catch {
          // ignore
        }
      }
      return {
        ...cs,
        dir: cs.dir || diskSkill?.dir,
        files: cs.files && cs.files.length > 0 ? cs.files : diskSkill?.files || [],
        resources: cs.resources && cs.resources.length > 0 ? cs.resources : diskSkill?.resources || [],
        ...(diskSkill?.ownerPluginId ? { ownerPluginId: diskSkill.ownerPluginId } : {}),
        ...(diskSkill?.ownership ? { ownership: diskSkill.ownership } : {}),
        ...(diskSkill?.resourceDescriptors ? { resourceDescriptors: diskSkill.resourceDescriptors } : {}),
        ...(diskSkill?.resourceSummary ? { resourceSummary: diskSkill.resourceSummary } : {}),
        ...(diskSkill?.dependencyReport ? { dependencyReport: diskSkill.dependencyReport } : {}),
        ...(diskSkill?.frontmatterDiagnostics ? { frontmatterDiagnostics: diskSkill.frontmatterDiagnostics } : {}),
      };
    });

    res.json({ skills: enriched });
  });

  router.get('/skills/:id/files', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const lib = loadSkillLibrary({ userId: actor(req) });
    const diskMatch = lib.skills.find((s) => s.id === id || s.name.toLowerCase() === id.toLowerCase());
    const customMatch = durableStore.getCustomSkill(id);
    if (customMatch?.userId && customMatch.userId !== actor(req)) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }

    const files = customMatch?.files && customMatch.files.length > 0
      ? customMatch.files
      : diskMatch?.files || [];

    res.json({
      ok: true,
      skillId: diskMatch?.id || customMatch?.id || id,
      skillName: customMatch?.name || diskMatch?.name || id,
      ...(diskMatch?.ownerPluginId ? { ownerPluginId: diskMatch.ownerPluginId } : {}),
      ...(diskMatch?.ownership ? { ownership: diskMatch.ownership } : {}),
      files,
      ...(diskMatch?.resourceDescriptors ? { resourceDescriptors: diskMatch.resourceDescriptors } : {}),
      ...(diskMatch?.resourceSummary ? { resourceSummary: diskMatch.resourceSummary } : {}),
      ...(diskMatch?.dependencyReport ? { dependencyReport: diskMatch.dependencyReport } : {}),
      ...(diskMatch?.frontmatterDiagnostics ? { frontmatterDiagnostics: diskMatch.frontmatterDiagnostics } : {}),
    });
  });

  router.get('/skills/:id/runtime', (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!skillVisibleTo(req, id)) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    const lib = loadSkillLibrary({ userId: actor(req) });
    const probe = probeSkillRuntime(id, { library: lib });
    if (!probe) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    res.json({ ok: true, ...probe });
  });

  router.get('/skills/:id/raw', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!filePath) {
      res.status(400).json({ error: 'Missing file path query parameter (?path=...)' });
      return;
    }
    if (!skillVisibleTo(req, id)) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    const normalizedCheck = filePath.replace(/^plugin:/i, '');
    if (isSensitiveResourcePath(normalizedCheck)) {
      res.status(403).json({ error: 'Resource is blocked by secret/credential protection policy.' });
      return;
    }

    const result = getSkillFileContent(id, filePath, { userId: actor(req), mode: 'metadata' });
    if (!result.ok) {
      res.status(isSecurityRejection(result.error) ? 403 : 404).json({ error: result.error });
      return;
    }

    if (filePath.trim().toLowerCase().startsWith('plugin:')) {
      res.status(400).json({ error: 'Use GET /api/skills/:id/file for plugin-shared resources.' });
      return;
    }

    if (!fs.existsSync(result.absolutePath)) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    const mimeType = result.mimeType || 'application/octet-stream';
    const fileName = result.path.split('/').pop() || 'download';
    const safeFileName = fileName.replace(/[\r\n"\\]/g, '_');

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', mimeType);
    if (isSafeInlineMime(mimeType)) {
      res.setHeader('Content-Disposition', `inline; filename="${safeFileName}"`);
    } else {
      // Prevent stored XSS / active content execution (HTML, SVG, JS, etc.).
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }

    res.sendFile(result.absolutePath);
  });

  router.get('/skills/:id/file', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const filePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!filePath) {
      res.status(400).json({ error: 'Missing file path query parameter (?path=...)' });
      return;
    }
    if (!skillVisibleTo(req, id)) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }

    const result = await readSkillResourceRich(id, filePath, {
      ...parseReadOptions(req.query),
      userId: actor(req),
    });
    if (!result.ok) {
      res.status(isSecurityRejection(result.error) ? 403 : 404).json({ error: result.error });
      return;
    }

    res.json(sanitizePublicFileResult(result));
  });

  router.get('/skills/:id/files/*filePath', async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const rawParam = req.params.filePath;
    const filePath = Array.isArray(rawParam)
      ? rawParam.join('/')
      : typeof rawParam === 'string'
        ? rawParam
        : (req.query.path as string) || '';
    if (!filePath) {
      res.status(400).json({ error: 'Missing file path' });
      return;
    }
    if (!skillVisibleTo(req, id)) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }

    const result = await readSkillResourceRich(id, filePath, {
      ...parseReadOptions(req.query),
      userId: actor(req),
    });
    if (!result.ok) {
      res.status(isSecurityRejection(result.error) ? 403 : 404).json({ error: result.error });
      return;
    }

    res.json(sanitizePublicFileResult(result));
  });

  router.post('/skills', (req: Request, res: Response) => {
    try {
      const { name, description, instructions } = req.body;
      const userId = actor(req);
      const existing = durableStore.listCustomSkills(userId);
      if (existing.length >= 20) {
        res.status(400).json({ error: 'You can have up to 20 custom skills. Remove one first.' });
        return;
      }
      const cleanName = String(name || '').trim().slice(0, 60);
      if (!cleanName) {
        res.status(400).json({ error: 'Give the skill a name.' });
        return;
      }
      const cleanInstructions = String(instructions || '').trim();
      if (!cleanInstructions) {
        res.status(400).json({ error: "Write the skill's instructions first." });
        return;
      }
      if (cleanInstructions.length > 100_000) {
        res.status(400).json({ error: 'The skill text is too long — keep it under 100,000 characters.' });
        return;
      }
      const cleanDescription = description ? String(description).trim().slice(0, 240) : undefined;
      const now = Date.now();
      const id = `custom-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`;
      const skill = {
        id,
        userId,
        name: cleanName,
        description: cleanDescription,
        instructions: cleanInstructions,
        enabled: true,
        createdAt: now,
        updatedAt: now,
      };
      durableStore.putCustomSkill(skill);
      res.status(201).json({ skill });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  router.put('/skills/:id', (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const existing = durableStore.getCustomSkill(id);
      if (!existing || (existing.userId && existing.userId !== actor(req))) {
        res.status(404).json({ error: 'Skill not found' });
        return;
      }
      const { name, description, instructions } = req.body;
      const cleanName = name !== undefined ? String(name).trim().slice(0, 60) : existing.name;
      if (!cleanName) {
        res.status(400).json({ error: 'Give the skill a name.' });
        return;
      }
      const cleanInstructions = instructions !== undefined ? String(instructions).trim() : existing.instructions;
      if (!cleanInstructions) {
        res.status(400).json({ error: "Write the skill's instructions first." });
        return;
      }
      if (cleanInstructions.length > 100_000) {
        res.status(400).json({ error: 'The skill text is too long — keep it under 100,000 characters.' });
        return;
      }
      const cleanDescription = description !== undefined
        ? (description ? String(description).trim().slice(0, 240) : undefined)
        : existing.description;

      const updated = {
        ...existing,
        name: cleanName,
        description: cleanDescription,
        instructions: cleanInstructions,
        updatedAt: Date.now(),
      };
      durableStore.putCustomSkill(updated);
      res.json({ skill: updated });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  router.patch('/skills/:id/toggle', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const existing = durableStore.getCustomSkill(id);
    if (!existing || (existing.userId && existing.userId !== actor(req))) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    const enabled = Boolean(req.body.enabled);
    const updated = durableStore.setCustomSkillEnabled(id, enabled);
    if (!updated) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    res.json({ skill: updated });
  });

  router.delete('/skills/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const existing = durableStore.getCustomSkill(id);
    if (!existing || (existing.userId && existing.userId !== actor(req))) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    const ok = durableStore.deleteCustomSkill(id);
    if (!ok) {
      res.status(404).json({ error: 'Skill not found' });
      return;
    }
    res.json({ ok: true });
  });

  // Upload and import a skill archive (.zip, .skill, .rar)
  // Supports raw binary (application/octet-stream + X-Skill-Filename header) and JSON ({ filename, data } base64).
  router.post(
    '/skills/upload',
    express.raw({ type: ['application/octet-stream', 'application/zip', 'application/x-zip-compressed', 'application/vnd.rar', 'application/x-rar-compressed'], limit: '10mb' }),
    async (req: Request, res: Response) => {
      try {
        let filename = '';
        let buffer: Buffer | null = null;

        if (Buffer.isBuffer(req.body)) {
          const rawHeader = req.headers['x-skill-filename'] ?? req.query.filename;
          const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
          if (typeof headerStr === 'string' && headerStr.trim()) {
            try {
              filename = decodeURIComponent(headerStr.trim());
            } catch {
              filename = headerStr.trim();
            }
          }
          buffer = req.body;
        } else {
          const bodyObj = (req.body || {}) as { filename?: unknown; data?: unknown };
          if (typeof bodyObj.filename === 'string') {
            filename = bodyObj.filename.trim();
          }
          if (typeof bodyObj.data === 'string' && bodyObj.data.length > 0) {
            const cleanBase64 = bodyObj.data.includes(',')
              ? bodyObj.data.split(',')[1] || ''
              : bodyObj.data;
            buffer = Buffer.from(cleanBase64, 'base64');
          }
        }

        if (!filename) {
          res.status(400).json({ ok: false, error: 'Missing archive filename' });
          return;
        }
        if (!buffer || buffer.length === 0) {
          res.status(400).json({ ok: false, error: 'Uploaded file is empty' });
          return;
        }

        const result = await importSkillArchive({
          filename,
          buffer,
          userId: actor(req),
        });

        res.status(201).json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const isValidationError =
          err instanceof ArchiveImportError ||
          msg.includes('SKILL.md is missing') ||
          msg.includes('Unsupported archive format') ||
          msg.includes('Security error');
        res.status(isValidationError ? 400 : 500).json({ ok: false, error: msg });
      }
    },
  );

  return router;
}
