/**
 * Extension Intelligence Coordinator.
 *
 * Combines two independent decisions — skills (how to do the work) and design
 * systems (what the result must look like) — into one ExtensionPlan with one
 * routing trace. It never collapses the two domains. Provider selection only
 * affects serialization and budgets outside this module; the semantic plan is
 * identical across providers.
 */

import {
  buildDesignSystemContext,
} from '../design-systems/context';
import type {
  DesignRoutingResult,
  DesignSystem,
  DesignSystemContext,
  DesignSystemSummary,
  ProjectDesignContextSnapshot,
} from '../types/design-systems';
import type { SkillCompositionPlan, CompositionMode } from '../engine/skill-composer';
import type { ComposableSkill } from '../engine/skill-composer';
import type {
  DesignRegistryEntry,
  DesignRoutingDecision,
  ExtensionPlan,
  ExtensionPlanExecution,
  ExtensionRoutingTrace,
  SkillCandidateTrace,
  SkillInvocationPolicy,
  SkillRoutingDecision,
} from '../types/extensions';
import {
  buildDesignDecision,
  designCompatibilityNotes,
  resolveDesignSystemPlan,
} from './design-resolver';
import { buildDesignRegistry } from './design-registry';
import {
  resolveSkillIntelligence,
  type SkillIntelligenceOptions as ResolveSkillIntelligenceOptions,
} from './skill-intelligence';
import { detectUiIntent } from './ui-intent';

export interface DesignResolutionLike {
  readonly route: DesignRoutingResult;
  readonly context?: DesignSystemContext | null;
  readonly decision?: DesignRoutingDecision;
  readonly registry?: readonly DesignRegistryEntry[];
}

export interface AssembleExtensionPlanInput {
  readonly task: string;
  readonly mode?: CompositionMode;
  readonly provider?: string;
  readonly skillComposition?: SkillCompositionPlan;
  readonly skillDecision?: SkillRoutingDecision;
  readonly skillSelection?: { readonly composition?: SkillCompositionPlan; readonly routing?: SkillRoutingDecision };
  readonly designResolution?: DesignResolutionLike;
  readonly designCatalog?: readonly DesignSystemSummary[];
  readonly designDocuments?: ReadonlyMap<string, DesignSystem>;
  readonly projectContext?: ProjectDesignContextSnapshot;
  readonly designDecision?: DesignRoutingDecision;
}

function policyForSkill(params: {
  explicit: boolean;
  disableModelInvocation?: boolean;
  capabilities?: readonly string[];
}): SkillInvocationPolicy {
  if (params.explicit) return 'explicit';
  if (params.disableModelInvocation) return 'manual';
  return 'automatic';
}

/**
 * Build a skill routing decision from a composition plan alone. Used when the
 * caller composed skills through the legacy API; the richer decision is used
 * whenever the Skill Intelligence Router ran.
 */
export function decisionFromComposition(plan: SkillCompositionPlan): SkillRoutingDecision {
  const selected = plan.selections.map((selection) => {
    const policy = policyForSkill({
      explicit: selection.explicit,
      ...(selection.skill.disableModelInvocation !== undefined ? { disableModelInvocation: selection.skill.disableModelInvocation } : {}),
      ...(selection.skill.capabilities ? { capabilities: selection.skill.capabilities } : {}),
    });
    return {
      id: selection.skill.id,
      name: selection.skill.name,
      invocation: selection.explicit ? 'explicit' as const : 'automatic' as const,
      policy,
      score: selection.score,
      reasons: [...selection.reasons],
      resources: [...selection.resources],
      requiredCapabilities: [...(selection.skill.capabilities ?? [])],
      ...(selection.skill.ownerPluginId ? { ownerPluginId: selection.skill.ownerPluginId } : {}),
      ...(selection.skill.packageId ? { packageId: selection.skill.packageId } : {}),
    };
  });
  const abstained = selected.length === 0;
  const authority = selected.some((item) => item.invocation === 'explicit')
    ? 'explicit' as const
    : selected.length > 0 ? 'automatic' as const : 'none' as const;
  return {
    taskIntent: authority === 'explicit' ? 'explicit-skill-invocation' : authority === 'automatic' ? 'automatic-skill-selection' : 'no-skill',
    explicitReferences: selected.filter((item) => item.invocation === 'explicit').map((item) => ({
      raw: item.name,
      normalized: item.id,
      source: 'message' as const,
      status: 'resolved' as const,
      resolvedId: item.id,
      matchedBy: 'id' as const,
    })),
    selected,
    rejected: plan.omitted.map((item) => ({ id: item.id, reason: item.reason, score: item.score })),
    candidates: plan.selections.map((selection): SkillCandidateTrace => ({
      id: selection.skill.id,
      name: selection.skill.name,
      bm25: 0,
      semantic: 0,
      metadata: 0,
      hybridBoost: 0,
      lexical: selection.score,
      negativeMatches: [],
      policy: policyForSkill({
        explicit: selection.explicit,
        ...(selection.skill.disableModelInvocation !== undefined ? { disableModelInvocation: selection.skill.disableModelInvocation } : {}),
      }),
      outcome: 'selected',
    })),
    abstained,
    ...(abstained ? { abstainReason: plan.reasoning } : {}),
    commandExecution: { detected: false, skills: [], externalWorkflow: false },
    policy: { authority, autoSelectAllowed: authority !== 'explicit' },
    workflow: plan.selections.map((selection) => selection.phase),
  };
}

function emptyDesignDecision(route: DesignRoutingResult, registry: readonly DesignRegistryEntry[]): DesignRoutingDecision {
  return buildDesignDecision(route, registry);
}

export function assembleExtensionPlan(input: AssembleExtensionPlanInput): ExtensionPlan {
  const mode = input.mode ?? 'chat';
  const provider = input.provider ?? 'generic';
  const skillComposition = input.skillSelection?.composition ?? input.skillComposition;
  if (!skillComposition) {
    throw new Error('assembleExtensionPlan requires a skill composition plan');
  }
  const skills = input.skillSelection?.routing ?? input.skillDecision ?? decisionFromComposition(skillComposition);

  let designDecision = input.designDecision;
  let designContext: DesignSystemContext | null = input.designResolution?.context ?? null;
  let registry = input.designResolution?.registry ?? buildDesignRegistry(input.designCatalog ?? []);
  let route: DesignRoutingResult | null = input.designResolution?.route ?? null;

  if (!route) {
    const resolved = resolveDesignSystemPlan(input.task, input.designCatalog ?? [], {
      ...(input.projectContext ? { projectContext: input.projectContext } : {}),
    });
    route = resolved.route;
    registry = resolved.registry;
    designDecision = resolved.decision;
  }
  if (!designContext && input.designDocuments && route.selected.length > 0) {
    designContext = buildDesignSystemContext(route, input.designDocuments);
  }
  if (!designDecision) {
    designDecision = input.designResolution?.decision ?? emptyDesignDecision(route, registry);
  }

  const projectContext = designDecision.projectContext;
  const compatibility = designCompatibilityNotes(designDecision, registry, projectContext);
  const registryById = new Map(registry.map((entry) => [entry.id, entry]));

  const loadedResources: Array<{ kind: 'skill' | 'design'; id: string; path: string; hash?: string }> = [];
  for (const selection of skillComposition.selections) {
    for (const resourcePath of selection.resources) {
      loadedResources.push({ kind: 'skill', id: selection.skill.id, path: resourcePath });
    }
  }
  for (const selection of route.selected) {
    const entry = registryById.get(selection.designSystemId);
    const path = entry?.sourcePath ?? selection.designSystemId;
    const hash = entry?.provenance.contentHash;
    if (designContext) {
      const loaded = designContext.selected.find((item) => item.id === selection.designSystemId);
      if (loaded && loaded.sections.length > 0) {
        for (const sectionId of loaded.sections) {
          loadedResources.push({ kind: 'design', id: selection.designSystemId, path: `${path}#${sectionId}`, ...(hash ? { hash } : {}) });
        }
        continue;
      }
    }
    loadedResources.push({ kind: 'design', id: selection.designSystemId, path, ...(hash ? { hash } : {}) });
  }

  const requiredTools = new Set<string>();
  const workspaceCapabilities = new Set<string>();
  const runtimeRequirements = new Set<string>();
  const resourceDependencies = new Set<string>();
  const selectedSkills = skillComposition.selections.map((selection) => selection.skill);

  if (selectedSkills.length > 0) {
    workspaceCapabilities.add('file-access');
    for (const skill of selectedSkills) {
      for (const capability of skill.capabilities ?? []) runtimeRequirements.add(capability);
      for (const resource of skill.resources ?? []) resourceDependencies.add(resource.path);
      if ((skill.resources ?? []).length > 0) requiredTools.add('read_skill_file');
    }
  }
  if (skills.commandExecution.detected) {
    requiredTools.add('run_terminal_command');
    workspaceCapabilities.add('shell-command');
    if (skills.commandExecution.externalWorkflow) runtimeRequirements.add('external-skill-source');
  }
  if (route.selected.length > 0) {
    workspaceCapabilities.add('workspace-write');
    requiredTools.add('write_file');
    if (skills.taskIntent.includes('ui') || detectUiIntent(input.task).isUi) {
      runtimeRequirements.add('ui-rendering');
    }
  }
  for (const resource of loadedResources) resourceDependencies.add(resource.path);
  const approvalRequired = skills.commandExecution.detected
    || skills.selected.some((item) => item.policy === 'permission-required');

  const execution: ExtensionPlanExecution = {
    requiredTools: [...requiredTools].sort(),
    workspaceCapabilities: [...workspaceCapabilities].sort(),
    runtimeRequirements: [...runtimeRequirements].sort(),
    approvalRequired,
    resourceDependencies: [...resourceDependencies].sort(),
  };

  const uiIntent = detectUiIntent(input.task);
  const rejected: Array<{ kind: 'skill' | 'design'; id: string; reason: string }> = [
    ...skills.rejected.map((item) => ({ kind: 'skill' as const, id: item.id, reason: item.reason })),
    ...designDecision.excluded.map((item) => ({ kind: 'design' as const, id: item.designSystemId, reason: item.reason })),
  ];
  const selected = {
    skills: skills.selected.map((item) => item.id),
    designSystems: route.selected.map((item) => item.designSystemId),
  };
  const trace: ExtensionRoutingTrace = {
    at: Date.now(),
    task: input.task,
    mode,
    provider,
    taskIntent: {
      kind: skills.taskIntent,
      ui: uiIntent.isUi,
      reasons: [...new Set([...uiIntent.reasons, ...skills.selected.flatMap((item) => item.reasons)])],
    },
    explicitSkillReferences: skills.explicitReferences,
    explicitDesignReferences: designDecision.explicitReferences,
    skills,
    design: designDecision,
    selected,
    rejected,
    loadedResources,
    compatibility,
    applicationStatus: selected.skills.length > 0 || selected.designSystems.length > 0 || skills.commandExecution.detected
      ? 'planned'
      : 'abstained',
  };

  // Provider affects serialization only: record the provider label but keep the
  // semantic decisions and windows identical across providers.
  void provider;

  return {
    version: 1,
    task: input.task,
    mode,
    provider,
    skillPlan: skillComposition,
    skills,
    design: designDecision,
    designContext,
    execution,
    trace,
  };
}

export interface PlanExtensionsInput {
  readonly task: string;
  readonly mode?: CompositionMode;
  readonly provider?: string;
  readonly skills?: readonly ComposableSkill[];
  readonly skillOptions?: ResolveSkillIntelligenceOptions;
  readonly designCatalog?: readonly DesignSystemSummary[];
  readonly designDocuments?: ReadonlyMap<string, DesignSystem>;
  readonly projectContext?: ProjectDesignContextSnapshot;
  readonly designOptions?: Parameters<typeof resolveDesignSystemPlan>[2];
}

/** One-call entry point: route skills + design systems and assemble the plan. */
export function planExtensions(input: PlanExtensionsInput): ExtensionPlan {
  const skillIntelligence = resolveSkillIntelligence(input.skills ?? [], input.task, input.skillOptions ?? {});
  const design = resolveDesignSystemPlan(input.task, input.designCatalog ?? [], {
    ...(input.designOptions ?? {}),
    ...(input.projectContext ? { projectContext: input.projectContext } : {}),
  });
  return assembleExtensionPlan({
    task: input.task,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    skillComposition: skillIntelligence.plan,
    skillDecision: skillIntelligence.decision,
    designResolution: {
      route: design.route,
      decision: design.decision,
      registry: design.registry,
    },
    designCatalog: input.designCatalog ?? [],
    ...(input.designDocuments ? { designDocuments: input.designDocuments } : {}),
    ...(input.projectContext ? { projectContext: input.projectContext } : {}),
  });
}

/** Re-exported for callers that only need the policy helper. */
export { policyForSkill };
