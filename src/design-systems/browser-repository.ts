/**
 * Browser-side design-system discovery and loading.
 *
 * Metadata comes from the generated manifest. Bodies are lazy raw imports, so
 * the initial bundle pays for names and section outlines only.
 */

import { BUNDLED_DESIGN_SYSTEMS } from './bundled-manifest.generated';
import type { BundledDesignSystemEntry } from './manifest-types';
import type {
  DesignRoutingResult,
  DesignSystem,
  DesignSystemContext,
  DesignSystemSettings,
  DesignSystemSummary,
} from '../types/design-systems';
import { describeDesignSystemFromRaw, toSummary } from './parser';
import { buildDesignSystemContext, DESIGN_CONTEXT_TOKEN_BUDGET } from './context';
import { resolveDesignSystemPlan } from '../extensions/design-resolver';
import type { DesignRegistryEntry, DesignRoutingDecision } from '../types/extensions';
import { loadDesignSystemSettings } from './settings-repo';
import { getProjectDesignSelection, getTaskDesignExclusions } from './session-repo';
import { loadDesignOutcomes, summarizeDesignOutcomes } from './outcomes';
import type { DesignOutcomeAggregate } from '../types/design-systems';

import { RAW_DESIGN_DOCUMENT_LOADERS } from './raw-documents';

const rawLoaders = RAW_DESIGN_DOCUMENT_LOADERS;

const bodyCache = new Map<string, DesignSystem>();
const loadFailure = new Set<string>();

export function listBundledDesignSystems(): BundledDesignSystemEntry[] {
  return [...BUNDLED_DESIGN_SYSTEMS];
}

export function getBundledSummary(id: string): DesignSystemSummary | null {
  return BUNDLED_DESIGN_SYSTEMS.find((entry) => entry.id === id) ?? null;
}

export async function loadBundledDesignSystem(id: string): Promise<DesignSystem | null> {
  const cached = bodyCache.get(id);
  if (cached) return cached;
  if (loadFailure.has(id)) return null;
  const entry = BUNDLED_DESIGN_SYSTEMS.find((candidate) => candidate.id === id);
  if (!entry) return null;
  const loader = rawLoaders[entry.moduleKey];
  if (!loader) {
    loadFailure.add(id);
    return null;
  }
  try {
    const raw = await loader();
    const ds = describeDesignSystemFromRaw(entry.sourcePath, raw);
    bodyCache.set(id, ds);
    return ds;
  } catch {
    loadFailure.add(id);
    return null;
  }
}

const rawCache = new Map<string, string>();

/** The exact source Markdown, for the detail view. */
export async function loadBundledDesignSystemRaw(id: string): Promise<string | null> {
  const cached = rawCache.get(id);
  if (cached !== undefined) return cached;
  const entry = BUNDLED_DESIGN_SYSTEMS.find((candidate) => candidate.id === id);
  if (!entry) return null;
  const loader = rawLoaders[entry.moduleKey];
  if (!loader) return null;
  try {
    const raw = await loader();
    rawCache.set(id, raw);
    return raw;
  } catch {
    return null;
  }
}

export interface ResolveDesignOptions {
  settings?: DesignSystemSettings;
  projectDesign?: { id: string; contentHash?: string } | null;
  explicitIds?: readonly string[];
  /** Per-task exclusions; defaults to this conversation's stored task exclusions. */
  excludeIds?: readonly string[];
  /** Defaults to aggregated outcomes stored in this browser. */
  learnedOutcomes?: readonly DesignOutcomeAggregate[];
  budgetTokens?: number;
  /** Project inspection from the local workspace when available. */
  projectContext?: import('../types/design-systems').ProjectDesignContextSnapshot;
}

export interface ResolvedDesignContext extends DesignSystemContext {
  loaded: DesignSystem[];
  decision?: DesignRoutingDecision;
  registry?: readonly DesignRegistryEntry[];
}

/**
 * Route the task, load only the selected bodies, and build the bounded block.
 * A malformed or missing document disables that selection, never the turn.
 */
export async function resolveDesignSystemsForTask(
  task: string,
  conversationId: string,
  options: ResolveDesignOptions = {},
): Promise<ResolvedDesignContext> {
  const settings = options.settings ?? loadDesignSystemSettings();
  const projectDesign = options.projectDesign === undefined
    ? getProjectDesignSelection(conversationId)
    : options.projectDesign;
  const plan = resolveDesignSystemPlan(task, BUNDLED_DESIGN_SYSTEMS, {
    settings,
    projectDesign,
    ...(options.projectContext ? { projectContext: options.projectContext } : {}),
    explicitIds: options.explicitIds,
    excludeIds: options.excludeIds ?? getTaskDesignExclusions(conversationId),
    learnedOutcomes: options.learnedOutcomes ?? summarizeDesignOutcomes(loadDesignOutcomes()),
  });
  const route = plan.route;

  const systems = new Map<string, DesignSystem>();
  const loaded: DesignSystem[] = [];
  for (const selection of route.selected) {
    const ds = await loadBundledDesignSystem(selection.designSystemId);
    if (!ds) continue;
    systems.set(ds.id, ds);
    loaded.push(ds);
  }
  const context = buildDesignSystemContext(
    route,
    systems,
    options.budgetTokens ?? DESIGN_CONTEXT_TOKEN_BUDGET,
  );
  return { ...context, loaded, decision: plan.decision, registry: plan.registry };
}

export function clearBundledDesignSystemCache(): void {
  bodyCache.clear();
  loadFailure.clear();
}

export function summaryOf(ds: DesignSystem): DesignSystemSummary {
  return toSummary(ds);
}


