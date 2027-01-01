/**
 * Server-side design-system discovery and loading.
 *
 * Reads the bundled Markdown from disk, parses it with the same parser the
 * browser uses, and caches parsed documents by path, size and mtime. The
 * server never uses `import.meta.glob`.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  DesignOutcomeAggregate,
  DesignSystem,
  DesignSystemContext,
  DesignSystemSettings,
  DesignSystemSummary,
} from '../types/design-systems';
import { DEFAULT_DESIGN_SYSTEM_SETTINGS } from '../types/design-systems';
import { describeDesignSystemFromRaw, toSummary } from './parser';
import { buildDesignSystemContext, DESIGN_CONTEXT_TOKEN_BUDGET } from './context';
import { resolveDesignSystemLibraryRoot } from './library-root';
import { buildDesignDecision, resolveDesignSystemPlan } from '../extensions/design-resolver';
import { readProjectDesignContext } from './project-context-server';
import type { DesignRegistryEntry, DesignRoutingDecision } from '../types/extensions';

interface CacheEntry {
  mtimeMs: number;
  size: number;
  designSystem: DesignSystem;
}

interface LibraryCache {
  at: number;
  root: string;
  files: string[];
  errors: string[];
}

const CACHE_TTL_MS = 30_000;
let libraryCache: LibraryCache | null = null;
const documentCache = new Map<string, CacheEntry>();

const resolveRoot = (cwd = process.cwd()): string => resolveDesignSystemLibraryRoot(cwd);

function walk(root: string, current: string, out: string[]): void {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else if (entry.isFile() && /^(design|DESIGN)\.md$/.test(entry.name)) out.push(full);
  }
}

function discoverFiles(root: string, force = false): { files: string[]; errors: string[] } {
  if (!force && libraryCache && libraryCache.root === root && Date.now() - libraryCache.at < CACHE_TTL_MS) {
    return { files: libraryCache.files, errors: libraryCache.errors };
  }
  const files: string[] = [];
  const errors: string[] = [];
  if (!fs.existsSync(root)) {
    errors.push(`Design-system library not found at ${root}`);
  } else {
    try {
      walk(root, root, files);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  files.sort();
  libraryCache = { at: Date.now(), root, files, errors };
  return { files, errors };
}

function readDocument(root: string, file: string): DesignSystem | null {
  try {
    const stat = fs.statSync(file);
    const cached = documentCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.designSystem;
    if (stat.size > 2 * 1024 * 1024) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative.split('/').some((segment) => segment === '..' || segment === '')) return null;
    const ds = describeDesignSystemFromRaw(relative, raw);
    documentCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, designSystem: ds });
    return ds;
  } catch {
    return null;
  }
}

export interface ServerDesignLibrary {
  summaries: DesignSystemSummary[];
  errors: string[];
}

export function listServerDesignSystems(force = false): ServerDesignLibrary {
  const root = resolveRoot();
  const { files, errors } = discoverFiles(root, force);
  const summaries: DesignSystemSummary[] = [];
  for (const file of files) {
    const ds = readDocument(root, file);
    if (ds) summaries.push(toSummary(ds));
  }
  return { summaries, errors };
}

export function loadServerDesignSystem(id: string): DesignSystem | null {
  const root = resolveRoot();
  const { files } = discoverFiles(root);
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const ds = readDocument(root, file);
    if (ds && (ds.id === id || relative === id)) return ds;
  }
  return null;
}

export interface ServerDesignResolution {
  context: DesignSystemContext;
  loaded: DesignSystem[];
  errors: string[];
  decision: DesignRoutingDecision;
  registry: readonly DesignRegistryEntry[];
}

/**
 * Resolve design context for a server run. Settings are the defaults: the
 * browser-owned enable/pin state is not sent with a durable run.
 */
const MAX_IDS = 64;
function validId(v: string): boolean { return /^[A-Za-z0-9_-]{1,128}$/.test(v); }
export function validateDesignRunContext(raw: {
  settings?: DesignSystemSettings;
  projectDesign?: { id: string; contentHash?: string } | null;
  explicitIds?: unknown;
  excludeIds?: unknown;
}) {
  const out: {
    settings?: DesignSystemSettings;
    projectDesign?: { id: string; contentHash?: string } | null;
    explicitIds?: string[];
    excludeIds?: string[];
  } = {};
  const ids = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && validId(x)).slice(0, MAX_IDS) : [];
  if (raw.explicitIds !== undefined) out.explicitIds = ids(raw.explicitIds);
  if (raw.excludeIds !== undefined) out.excludeIds = ids(raw.excludeIds);
  if (raw.settings) {
    out.settings = {
      mode: raw.settings.mode === 'off' ? 'off' : 'auto',
      disabledIds: ids(raw.settings.disabledIds),
      pinnedId: typeof raw.settings.pinnedId === 'string' && validId(raw.settings.pinnedId) ? raw.settings.pinnedId : null,
      projectDefaultId: typeof raw.settings.projectDefaultId === 'string' && validId(raw.settings.projectDefaultId) ? raw.settings.projectDefaultId : null,
    };
  }
  if (raw.projectDesign) {
    out.projectDesign = typeof raw.projectDesign.id === 'string' && validId(raw.projectDesign.id)
      ? { id: raw.projectDesign.id, ...(typeof raw.projectDesign.contentHash === 'string' ? { contentHash: raw.projectDesign.contentHash.slice(0, 256) } : {}) }
      : null;
  }
  return out;
}

export function resolveServerDesignContext(
  task: string,
  options: {
    settings?: DesignSystemSettings;
    projectDesign?: { id: string; contentHash?: string } | null;
    explicitIds?: readonly string[];
    excludeIds?: readonly string[];
    learnedOutcomes?: readonly DesignOutcomeAggregate[];
    budgetTokens?: number;
  } = {},
): ServerDesignResolution {
  const { summaries, errors } = listServerDesignSystems();
  const projectContext = readProjectDesignContext(process.cwd(), summaries);
  const effectiveProjectDesign = options.projectDesign === undefined
    ? (projectContext.existingDesignSystemId ? { id: projectContext.existingDesignSystemId } : null)
    : options.projectDesign;
  const plan = resolveDesignSystemPlan(task, summaries, {
    settings: options.settings ?? DEFAULT_DESIGN_SYSTEM_SETTINGS,
    projectDesign: effectiveProjectDesign,
    projectContext,
    explicitIds: options.explicitIds,
    excludeIds: options.excludeIds,
    learnedOutcomes: options.learnedOutcomes,
  });
  const route = plan.route;
  const systems = new Map<string, DesignSystem>();
  const loaded: DesignSystem[] = [];
  for (const selection of route.selected) {
    const ds = loadServerDesignSystem(selection.designSystemId);
    if (!ds) {
      route.excluded.push({ designSystemId: selection.designSystemId, reason: 'load_failed' });
      continue;
    }
    systems.set(ds.id, ds);
    loaded.push(ds);
  }
  const filteredRoute = { ...route, selected: route.selected.filter((selection) => systems.has(selection.designSystemId)) };
  const context = buildDesignSystemContext(
    filteredRoute,
    systems,
    options.budgetTokens ?? DESIGN_CONTEXT_TOKEN_BUDGET,
  );
  const decision = buildDesignDecision(filteredRoute, plan.registry, {
    explicitReferences: plan.explicitReferences,
    projectContext,
    uiIntent: plan.uiIntent,
  });
  return { context, loaded, errors, decision, registry: plan.registry };
}

export function clearServerDesignCache(): void {
  libraryCache = null;
  documentCache.clear();
}
