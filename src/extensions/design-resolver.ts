/**
 * Router B — Design System Resolver.
 *
 * Independent of skill routing. Resolves visual systems from the design.md
 * library, decides whether a task needs one at all, parses explicit aliases and
 * filenames before semantic ranking, respects project conventions and can
 * abstain when no system is a sufficiently good match.
 */

import {
  resolveDesignRoute,
  type DesignRoutingOptions,
} from '../design-systems/router';
import type {
  DesignApplicationMode,
  DesignRoutingResult,
  DesignSystemContext,
  DesignSystemSummary,
  ProjectDesignContextSnapshot,
} from '../types/design-systems';
import type {
  DesignExplicitReference,
  DesignRegistryEntry,
  DesignRoutingDecision,
  ProjectDesignContext,
} from '../types/extensions';
import {
  buildDesignRegistry,
  resolveExplicitDesignReferences,
} from './design-registry';
import { detectUiIntent, type UiIntentResult } from './ui-intent';

export interface DesignSystemPlan {
  readonly route: DesignRoutingResult;
  readonly decision: DesignRoutingDecision;
  readonly registry: readonly DesignRegistryEntry[];
  readonly explicitReferences: readonly DesignExplicitReference[];
  readonly uiIntent: UiIntentResult;
  readonly projectContext: ProjectDesignContext | null;
}

function toProjectContext(snapshot: ProjectDesignContextSnapshot | undefined): ProjectDesignContext | null {
  if (!snapshot) return null;
  return {
    ...(snapshot.framework ? { framework: snapshot.framework } : {}),
    hasDesignMd: snapshot.hasDesignMd,
    ...(snapshot.designMdPath ? { designMdPath: snapshot.designMdPath } : {}),
    cssVariables: [...snapshot.cssVariables],
    tailwind: snapshot.tailwind,
    componentLibraries: [...snapshot.componentLibraries],
    ...(snapshot.existingDesignSystemId ? { existingDesignSystemId: snapshot.existingDesignSystemId } : {}),
    notes: [...snapshot.notes],
  };
}

function inferApplicationMode(
  route: DesignRoutingResult,
  registryById: ReadonlyMap<string, DesignRegistryEntry>,
): DesignApplicationMode | null {
  if (route.applicationMode) return route.applicationMode;
  if (route.selected.length > 1) return 'hybrid';
  if (route.intent === 'explicit_inspired') return 'inspired';
  if (route.projectOverride) return 'adapt';
  if (route.intent === 'explicit_exact') return 'strict';
  if (route.intent === 'project_continuation') return 'adapt';
  if (route.selected.length === 1) {
    const id = route.selected[0]!.designSystemId;
    return registryById.has(id) ? 'adapt' : null;
  }
  return null;
}

/** Build a structured design decision from a route result. Deterministic. */
export function buildDesignDecision(
  route: DesignRoutingResult,
  registry: readonly DesignRegistryEntry[],
  options: {
    explicitReferences?: readonly DesignExplicitReference[];
    projectContext?: ProjectDesignContextSnapshot;
    uiIntent?: UiIntentResult;
  } = {},
): DesignRoutingDecision {
  const registryById = new Map(registry.map((entry) => [entry.id, entry]));
  const explicitRefs = options.explicitReferences
    ?? route.explicitReferences
    ?? resolveExplicitDesignReferences(route.explanation, registry);
  const applicationMode = inferApplicationMode(route, registryById);
  const toDecisionSelection = (selection: DesignRoutingResult['selected'][number]) => {
    const entry = registryById.get(selection.designSystemId);
    return {
      id: selection.designSystemId,
      name: entry?.name ?? selection.designSystemId,
      mode: applicationMode ?? ('adapt' as DesignApplicationMode),
      confidence: selection.confidence,
      reasonCodes: [...selection.reasonCodes],
      loadScope: selection.loadScope,
      sections: selection.loadLevels
        ? [...selection.loadLevels.level1, ...selection.loadLevels.level2]
        : [...selection.selectedSectionIds],
      hash: entry?.provenance.contentHash ?? '',
    };
  };
  const selected = route.selected.map(toDecisionSelection);
  const primary = selected[0] ?? null;
  const supplementary = selected.slice(1).map(({ id, name, mode, reasonCodes }) => ({ id, name, mode, reasonCodes }));

  const candidateMap = new Map<string, { id: string; name: string; score: number; reason: string }>();
  for (const rec of route.recommendations ?? []) {
    candidateMap.set(rec.id, {
      id: rec.id,
      name: rec.name ?? registryById.get(rec.id)?.name ?? rec.id,
      score: rec.score,
      reason: rec.matchedTerms.join(','),
    });
  }
  for (const [index, selection] of route.selected.entries()) {
    const id = selection.designSystemId;
    if (!candidateMap.has(id)) {
      candidateMap.set(id, {
        id,
        name: registryById.get(id)?.name ?? id,
        score: selection.confidence,
        reason: selection.reasonCodes.join(','),
      });
    }
    // Selected order defines primary (index 0) and supplementary roles.
    const existing = candidateMap.get(id);
    if (existing) existing.reason = `${index === 0 ? 'primary' : 'supplementary'}:${existing.reason}`;
  }
  for (const ref of explicitRefs) {
    if (ref.status === 'not-found') {
      candidateMap.set(`missing:${ref.normalized}`, {
        id: ref.designSystemId ?? ref.normalized,
        name: ref.raw,
        score: 0,
        reason: 'explicit_not_found',
      });
    }
  }

  return {
    intent: route.intent,
    surface: route.surface,
    explicitReferences: explicitRefs.map((ref) => ({
      raw: ref.raw,
      normalized: ref.normalized,
      status: ref.status,
      ...(ref.designSystemId ? { designSystemId: ref.designSystemId } : {}),
      ...(ref.matchedAlias ? { matchedAlias: ref.matchedAlias } : {}),
      ...(ref.matchedBy ? { matchedBy: ref.matchedBy } : {}),
    })),
    primary,
    supplementary,
    applicationMode,
    selectionReason: route.explanation,
    candidates: [...candidateMap.values()],
    excluded: route.excluded.map((item) => ({ designSystemId: item.designSystemId, reason: item.reason })),
    needsClarification: route.needsClarification,
    projectContext: toProjectContext(options.projectContext ?? route.projectContext),
    projectOverride: route.projectOverride ?? null,
    conformanceRequired: route.selected.length > 0,
  };
}

/**
 * Resolve design-system context for one task. This is the resolver entry point
 * used by both server and browser repositories and by the coordinator.
 */
export function resolveDesignSystemPlan(
  task: string,
  catalog: readonly DesignSystemSummary[],
  options: DesignRoutingOptions = {},
): DesignSystemPlan {
  const registry = buildDesignRegistry(catalog);
  const explicitReferences = resolveExplicitDesignReferences(task, registry);
  const uiIntent = detectUiIntent(task);
  const route = resolveDesignRoute(task, catalog, {
    ...options,
    ...(options.projectContext ? { projectContext: options.projectContext } : {}),
  });
  const decision = buildDesignDecision(route, registry, {
    explicitReferences,
    ...(options.projectContext ? { projectContext: options.projectContext } : {}),
    uiIntent,
  });
  return {
    route,
    decision,
    registry,
    explicitReferences,
    uiIntent,
    projectContext: toProjectContext(options.projectContext ?? route.projectContext),
  };
}

/** Framework compatibility note for a selected system against the project stack. */
export function designCompatibilityNotes(
  decision: DesignRoutingDecision,
  registry: readonly DesignRegistryEntry[],
  projectContext: ProjectDesignContext | null,
): string[] {
  const notes: string[] = [];
  const byId = new Map(registry.map((entry) => [entry.id, entry]));
  for (const item of decision.primary ? [decision.primary, ...decision.supplementary] : []) {
    const entry = byId.get(item.id);
    if (!entry) continue;
    if (!entry.providesCodeComponents) {
      notes.push(`${entry.name}: visual specification only (no reusable code components); apply tokens and patterns, do not import non-existent components.`);
    } else if (entry.capabilities.includes('code-components')) {
      notes.push(`${entry.name}: ships reusable code components; verify the project stack can consume them.`);
    }
    const stack = projectContext?.framework?.toLowerCase();
    const hasFramework = entry.frameworks.length > 0 && entry.frameworks.every((fw) => fw !== 'framework-independent');
    if (stack && hasFramework && !entry.frameworks.some((fw) => stack.includes(fw) || fw.includes(stack))) {
      notes.push(`${entry.name}: documented for ${entry.frameworks.join('/')}; adapt its visual language to the project's ${projectContext?.framework} stack.`);
    }
  }
  return notes;
}

/** For diagnostics/benchmarks: load plan summary without post-processing. */
export function designLoadedSummary(context: DesignSystemContext): {
  ids: string[];
  paths: string[];
  sectionIds: string[];
  hash: string;
} {
  return {
    ids: context.selected.map((entry) => entry.id),
    paths: context.selected.map((entry) => entry.id),
    sectionIds: context.selected.flatMap((entry) => entry.sections),
    hash: context.selected[0]?.hash ?? '',
  };
}
