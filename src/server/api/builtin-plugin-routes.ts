/**
 * Built-in plugin package routes.
 *
 * Package contents are immutable first-party code. These routes expose the
 * package catalog, persist per-user enablement overlays without mutating the
 * catalog, and resolve package-scoped resources through the same validation
 * the server loader uses.
 */

import { Router, type Request, type Response } from 'express';
import { buildBuiltinCatalog } from '../../builtins/catalog';
import {
  mergeBuiltinEnablementStates,
  parseBuiltinEnablementState,
  resolveRuntimeSkillIndex,
} from '../../builtins/enablement';
import { packageResourceAccess } from '../../builtins/package-resources';
import { readBuiltinPackageResource, readBuiltinSourcesFromDisk } from '../../builtins/node-reader';
import type { BuiltinCatalogSnapshot } from '../../builtins/types';
import { clearSkillCache } from '../skills/loader';
import { durableStore } from '../storage/durable-store';

export interface BuiltinPluginRouterDeps {
  actor: (req: Request) => string;
}

let cachedCatalog: BuiltinCatalogSnapshot | null = null;

/** Server catalog built from the same reader/builder as the browser snapshot. */
export function getServerBuiltinCatalog(force = false): BuiltinCatalogSnapshot {
  if (!force && cachedCatalog) return cachedCatalog;
  cachedCatalog = buildBuiltinCatalog(readBuiltinSourcesFromDisk(), { embedResourceContents: false });
  return cachedCatalog;
}

function packageSummary(snapshot: BuiltinCatalogSnapshot) {
  return snapshot.packages.map((pkg) => ({
    id: pkg.id,
    folderName: pkg.folderName,
    displayName: pkg.displayName,
    description: pkg.description,
    version: pkg.version,
    ...(pkg.author ? { author: pkg.author } : {}),
    ...(pkg.license ? { license: pkg.license } : {}),
    enabled: pkg.enabled,
    state: pkg.state,
    validationStatus: pkg.validationStatus,
    skillCount: pkg.skillCount,
    skillIds: [...pkg.skillIds],
    contributions: {
      skills: pkg.owned.skills.length,
      tools: pkg.owned.tools.length,
      commands: pkg.owned.commands.length,
      workflows: pkg.owned.workflows.length,
      scripts: pkg.owned.scripts.length,
      references: pkg.owned.references.length,
      assets: pkg.owned.assets.length,
      integrations: pkg.owned.integrations.length,
    },
  }));
}

export function createBuiltinPluginRouter({ actor }: BuiltinPluginRouterDeps): Router {
  const router = Router();

  router.get('/builtin-plugins', (req: Request, res: Response) => {
    const snapshot = getServerBuiltinCatalog();
    const state = durableStore.getBuiltinPluginState(actor(req));
    res.json({
      ok: true,
      packages: packageSummary(snapshot),
      runtimeSkillIds: resolveRuntimeSkillIndex(snapshot, state).map((skill) => skill.id),
      state,
    });
  });

  router.get('/builtin-plugins/state', (req: Request, res: Response) => {
    res.json({ ok: true, state: durableStore.getBuiltinPluginState(actor(req)) });
  });

  router.put('/builtin-plugins/state', (req: Request, res: Response) => {
    const userId = actor(req);
    const incoming = parseBuiltinEnablementState((req.body as { state?: unknown } | undefined)?.state ?? req.body);
    const current = durableStore.getBuiltinPluginState(userId);
    const merged = mergeBuiltinEnablementStates(current, incoming);
    const saved = durableStore.putBuiltinPluginState(userId, merged);
    clearSkillCache();
    res.json({ ok: true, state: saved });
  });

  router.patch('/builtin-plugins/:packageId', (req: Request, res: Response) => {
    const packageId = String(req.params.packageId ?? '');
    const snapshot = getServerBuiltinCatalog();
    const pkg = snapshot.packages.find((entry) => entry.id === packageId);
    if (!pkg) {
      res.status(404).json({ ok: false, error: `Unknown built-in plugin package "${packageId}".` });
      return;
    }
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ ok: false, error: 'Body must include a boolean "enabled" field.' });
      return;
    }
    const userId = actor(req);
    const state = durableStore.setBuiltinPackageEnabled(userId, pkg.id, enabled);
    clearSkillCache();
    res.json({ ok: true, packageId: pkg.id, displayName: pkg.displayName, enabled, state });
  });

  router.patch('/builtin-plugins/:packageId/skills/:skillId', (req: Request, res: Response) => {
    const packageId = String(req.params.packageId ?? '');
    const skillId = String(req.params.skillId ?? '');
    const snapshot = getServerBuiltinCatalog();
    const pkg = snapshot.packages.find((entry) => entry.id === packageId);
    if (!pkg) {
      res.status(404).json({ ok: false, error: `Unknown built-in plugin package "${packageId}".` });
      return;
    }
    const owned = pkg.owned.skills.find((skill) => skill.id === skillId);
    if (!owned) {
      res.status(404).json({ ok: false, error: `Skill "${skillId}" is not owned by package "${pkg.displayName}".` });
      return;
    }
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') {
      res.status(400).json({ ok: false, error: 'Body must include a boolean "enabled" field.' });
      return;
    }
    const userId = actor(req);
    const state = durableStore.setBuiltinSkillEnabled(userId, owned.id, enabled);
    clearSkillCache();
    res.json({ ok: true, packageId: pkg.id, skillId: owned.id, enabled, state });
  });

  router.get('/builtin-plugins/:packageId/resource', (req: Request, res: Response) => {
    const packageId = String(req.params.packageId ?? '');
    const relativePath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!relativePath) {
      res.status(400).json({ ok: false, error: 'Missing resource path query parameter (?path=...).' });
      return;
    }
    const snapshot = getServerBuiltinCatalog();
    const state = durableStore.getBuiltinPluginState(actor(req));
    const target = packageResourceAccess(snapshot, packageId, relativePath, state);
    if (!target.ok) {
      const status = target.code === 'unknown-package' ? 404 : target.code === 'resource-disabled' ? 403 : 400;
      res.status(status).json({ ok: false, error: target.error, code: target.code });
      return;
    }
    const result = readBuiltinPackageResource(packageId, target.packageRelativePath);
    if (!result.ok) {
      res.status(404).json({ ok: false, error: result.error });
      return;
    }
    res.json({
      ...result,
      ownerPluginDisplayName: target.package.displayName,
      provenance: {
        ownerPluginId: target.package.id,
        ownerPluginFolderName: target.package.folderName,
        ownerPluginDisplayName: target.package.displayName,
        packageRelativePath: target.packageRelativePath,
        sourcePath: target.sourcePath,
      },
    });
  });

  return router;
}
