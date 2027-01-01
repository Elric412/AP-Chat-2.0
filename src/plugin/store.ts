/**
 * Installed-plugin persistence.
 *
 * Manifests are small JSON documents, so localStorage is the right store: it is
 * synchronous at boot, survives reloads, and keeps a broken entry recoverable
 * by hand. A record whose manifest no longer validates is dropped rather than
 * activated, so an edited store cannot smuggle in an unvalidated plugin.
 */

import { validatePluginManifest } from './schema';
import { allToolDefinitions } from '../tools/registry';
import type { InstalledPlugin, PluginSource } from './types';

const STORAGE_KEY = 'byok-workspace-plugins';
const STORAGE_VERSION = 1;

interface StoredShape {
  version: number;
  plugins: Array<{
    manifest: unknown;
    enabled: boolean;
    installedAt: number;
    source: PluginSource;
  }>;
}

interface ToolReference {
  name: string;
  requiresApproval: boolean;
}

function registryToolReferences(): ToolReference[] {
  return allToolDefinitions().map((definition) => ({
    name: definition.name,
    requiresApproval: definition.requiresApproval === true,
  }));
}

/**
 * Tool names a batch of manifests declares. A restored manifest is validated
 * against these instead of the live registry, so a composite that calls a
 * sibling plugin's tool survives a reload regardless of mount order. Each
 * manifest is still checked against *other* manifests' tools, never its own.
 */
function declaredToolReferences(manifests: readonly unknown[]): ToolReference[] {
  const tools = new Map<string, ToolReference>();
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object') continue;
    const contributions = (manifest as { contributions?: { tools?: unknown } }).contributions;
    const list = Array.isArray(contributions?.tools) ? contributions.tools : [];
    for (const tool of list) {
      if (!tool || typeof tool !== 'object') continue;
      const name = (tool as { name?: unknown }).name;
      if (typeof name === 'string') tools.set(name, { name, requiresApproval: false });
    }
  }
  return [...tools.values()];
}

function toolReferencesFor(manifest: unknown, manifests: readonly unknown[]): ToolReference[] {
  const own = new Set(
    declaredToolReferences([manifest])
      .map((tool) => tool.name),
  );
  return [
    ...registryToolReferences(),
    ...declaredToolReferences(manifests).filter((tool) => !own.has(tool.name)),
  ];
}

function readRaw(): StoredShape | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredShape;
    if (!parsed || parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.plugins)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function readInstalledPlugins(): InstalledPlugin[] {
  const stored = readRaw();
  if (!stored) return [];
  const seen = new Set<string>();
  const plugins: InstalledPlugin[] = [];
  const manifests = stored.plugins.map((record) => record.manifest);
  for (const record of stored.plugins) {
    const validation = validatePluginManifest(record.manifest, {
      availableTools: toolReferencesFor(record.manifest, manifests),
    });
    if (!validation.ok || !validation.manifest) continue;
    if (seen.has(validation.manifest.id)) continue;
    seen.add(validation.manifest.id);
    plugins.push({
      manifest: validation.manifest,
      enabled: record.enabled !== false,
      installedAt: typeof record.installedAt === 'number' ? record.installedAt : Date.now(),
      source: record.source ?? 'import',
    });
  }
  return plugins;
}

export function writeInstalledPlugins(plugins: readonly InstalledPlugin[]): void {
  if (typeof localStorage === 'undefined') return;
  const payload: StoredShape = {
    version: STORAGE_VERSION,
    plugins: plugins.map((plugin) => ({
      manifest: plugin.manifest,
      enabled: plugin.enabled,
      installedAt: plugin.installedAt,
      source: plugin.source,
    })),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch (error) {
    console.error('[plugin] could not persist installed plugins', error);
  }
}

export function exportInstalledPlugins(plugins: readonly InstalledPlugin[]): string {
  return JSON.stringify(
    { format: 'byok-workspace-plugins', version: STORAGE_VERSION, plugins },
    null,
    2,
  );
}

export function importInstalledPlugins(raw: string): InstalledPlugin[] {
  const parsed = JSON.parse(raw) as Partial<StoredShape> & { plugins?: unknown };
  const list = Array.isArray(parsed.plugins) ? parsed.plugins : Array.isArray(parsed) ? parsed : [];
  const candidates = (list as Array<Partial<InstalledPlugin>>).map((entry) =>
    entry && typeof entry === 'object' && 'manifest' in entry ? entry.manifest : entry,
  );
  const result: InstalledPlugin[] = [];
  for (const [index, entry] of (list as Array<Partial<InstalledPlugin>>).entries()) {
    const candidate = candidates[index];
    const validation = validatePluginManifest(candidate, {
      availableTools: toolReferencesFor(candidate, candidates),
    });
    if (!validation.ok || !validation.manifest) continue;
    result.push({
      manifest: validation.manifest,
      enabled: entry?.enabled !== false,
      installedAt: typeof entry?.installedAt === 'number' ? entry.installedAt : Date.now(),
      source: entry?.source ?? 'import',
    });
  }
  return result;
}
