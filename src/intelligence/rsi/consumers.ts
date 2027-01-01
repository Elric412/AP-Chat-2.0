/**
 * Runtime consumers for active improvement artifacts.
 *
 * One resolver maps active artifacts into concrete effects for the real
 * runtimes:
 *   - IntelligenceRuntime.prepare() reads the prompt blocks, harness patches,
 *     recall policy and RLM policy;
 *   - the chat executor reads skill definitions and routing recommendations;
 *   - the research and swarm executors read their strategy/recipe blocks.
 *
 * Rendering is deterministic (sorted by target, then version) so prompt caching
 * stays intact and tests can assert exact behaviour. Artifact text is validated
 * at activation time and still rendered inside a bounded guidance envelope
 * that cannot grant permissions or replace verification.
 */

import type { AppliedArtifactRef, HarnessKnob, IntelligenceStore, PolicyPatch, TaskCategory } from '../types';
import type { HarnessOverrides } from './catalog';
import { applyPatchToOverrides, validatePatch } from './catalog';
import {
  ArtifactRegistry,
  type ContextPolicyPayload,
  type ImprovementArtifact,
  type ImprovementArtifactPayload,
  type InstructionPayload,
  type ResearchStrategyPayload,
  type RlmPolicyPayload,
  type RoutingRecommendationPayload,
  type SkillDefinitionPayload,
  type PlanningPolicyPayload,
  type SwarmRecipePayload,
  type VerificationPolicyPayload,
  type WorkflowRecipePayload,
} from './artifacts';

export type ArtifactConsumer = 'runtime' | 'chat' | 'research' | 'swarm' | 'all';

export interface ArtifactQuery {
  category?: TaskCategory;
  tools?: readonly string[];
  text?: string;
  /** Which real runtime is asking; controls `applied` attribution only. */
  consumer?: ArtifactConsumer;
}

export interface RuntimeArtifactView {
  artifacts: ImprovementArtifact[];
  applied: AppliedArtifactRef[];
  promptBlock: string;
  harnessPatches: PolicyPatch[];
  harnessKnobs: HarnessKnob[];
  verificationPolicy: VerificationPolicyPayload | null;
  contextPolicy: ContextPolicyPayload | null;
  rlmPolicy: RlmPolicyPayload | null;
  instructions: InstructionPayload[];
  workflows: WorkflowRecipePayload[];
  skills: SkillDefinitionPayload[];
  research: ResearchStrategyPayload[];
  swarm: SwarmRecipePayload[];
  routing: RoutingRecommendationPayload[];
  planningPolicy: PlanningPolicyPayload | null;
}

function matchesCategory(
  categories: readonly TaskCategory[] | undefined,
  category: TaskCategory | undefined,
): boolean {
  if (!categories?.length) return true;
  return category !== undefined && categories.includes(category);
}

function matchesTools(tools: readonly string[] | undefined, available: readonly string[] | undefined): boolean {
  if (!tools?.length) return true;
  if (!available?.length) return false;
  return tools.some((tool) => available.includes(tool));
}

function matchesArtifact(payload: ImprovementArtifactPayload, query: ArtifactQuery): boolean {
  switch (payload.kind) {
    case 'instruction':
      return matchesCategory(payload.categories, query.category) && matchesTools(payload.tools, query.tools);
    case 'workflow_recipe':
      return matchesCategory(payload.categories, query.category) && matchesTools(payload.tools, query.tools);
    case 'verification_policy':
      return matchesCategory(payload.categories, query.category);
    case 'research_strategy':
      return matchesCategory(payload.categories, query.category);
    case 'swarm_recipe':
      return matchesCategory(payload.categories, query.category);
    case 'planning_policy':
      return matchesCategory(payload.categories, query.category);
    case 'context_policy':
    case 'rlm_policy':
    case 'meta_policy':
    case 'behavior_patch':
    case 'source_patch':
      return true;
    case 'routing_recommendation':
      return !payload.category || payload.category === query.category;
    case 'skill_definition': {
      if (!matchesCategory(payload.categories, query.category)) return false;
      if (!payload.triggers?.length) return true;
      const text = (query.text ?? '').toLowerCase();
      if (!text) return false;
      return payload.triggers.some((trigger) => text.includes(trigger.toLowerCase()));
    }
  }
}

function filteredPayload(payload: ImprovementArtifactPayload, query: ArtifactQuery): boolean {
  if (payload.kind === 'behavior_patch') {
    return matchesCategory(payload.patch.categories, query.category);
  }
  return matchesArtifact(payload, query);
}

const RUNTIME_CONSUMED_KINDS: ReadonlySet<ImprovementArtifactPayload['kind']> = new Set([
  'behavior_patch',
  'verification_policy',
  'context_policy',
  'rlm_policy',
  'planning_policy',
  'instruction',
  'workflow_recipe',
]);

function consumedByConsumer(payload: ImprovementArtifactPayload, consumer: ArtifactConsumer): boolean {
  switch (consumer) {
    case 'runtime':
      return RUNTIME_CONSUMED_KINDS.has(payload.kind);
    case 'chat':
      return payload.kind === 'skill_definition' || payload.kind === 'routing_recommendation';
    case 'research':
      return payload.kind === 'research_strategy';
    case 'swarm':
      return payload.kind === 'swarm_recipe';
    case 'all':
      return payload.kind !== 'meta_policy' && payload.kind !== 'source_patch';
  }
}

function refOf(artifact: ImprovementArtifact): AppliedArtifactRef {
  return {
    artifactId: artifact.id,
    targetId: artifact.targetId,
    version: artifact.version,
    type: artifact.type,
    checksum: artifact.checksum,
  };
}

function policyText(policy: VerificationPolicyPayload): string {
  if (policy.mode === 'post_edit_check') {
    return 'Whenever you edit code or configuration, read back the changed target or run a targeted check to confirm the edit landed cleanly.';
  }
  if (policy.mode === 'evidence_first') {
    return 'Report concrete command outputs, test counts, or read-back evidence before claiming the task is complete. Never claim success without evidence.';
  }
  return 'Before claiming completion, run the relevant verification check and fix any failures you find.';
}

/** Resolve active artifacts and the effects a runtime should apply. */
export async function resolveRuntimeArtifacts(
  store: IntelligenceStore,
  scope: string,
  query: ArtifactQuery = {},
): Promise<RuntimeArtifactView> {
  const registry = new ArtifactRegistry(store, scope);
  const active = await registry.activeAll();
  return buildRuntimeArtifactView(active, query);
}

export function buildRuntimeArtifactView(
  active: readonly ImprovementArtifact[],
  query: ArtifactQuery = {},
): RuntimeArtifactView {
  const sorted = [...active].sort((left, right) => left.targetId.localeCompare(right.targetId) || left.version - right.version);
  const filtered = sorted.filter((artifact) => filteredPayload(artifact.payload, query));
  const consumer = query.consumer ?? 'runtime';
  const artifacts: ImprovementArtifact[] = [];
  const harnessPatches: PolicyPatch[] = [];
  const instructions: InstructionPayload[] = [];
  const workflows: WorkflowRecipePayload[] = [];
  const skills: SkillDefinitionPayload[] = [];
  const research: ResearchStrategyPayload[] = [];
  const swarm: SwarmRecipePayload[] = [];
  const routing: RoutingRecommendationPayload[] = [];
  let verificationPolicy: VerificationPolicyPayload | null = null;
  let contextPolicy: ContextPolicyPayload | null = null;
  let rlmPolicy: RlmPolicyPayload | null = null;
  let planningPolicy: PlanningPolicyPayload | null = null;

  for (const artifact of filtered) {
    const payload = artifact.payload;
    switch (payload.kind) {
      case 'behavior_patch':
        if (validatePatch(payload.patch) === null) {
          harnessPatches.push(payload.patch);
        }
        break;
      case 'verification_policy':
        verificationPolicy = payload;
        break;
      case 'context_policy':
        contextPolicy = contextPolicy ? mergeContextPolicy(contextPolicy, payload) : payload;
        break;
      case 'rlm_policy':
        rlmPolicy = { ...(rlmPolicy ?? {}), ...payload, kind: 'rlm_policy' };
        break;
      case 'planning_policy':
        planningPolicy = payload;
        break;
      case 'instruction':
        instructions.push(payload);
        break;
      case 'workflow_recipe':
        workflows.push(payload);
        break;
      case 'skill_definition':
        skills.push(payload);
        break;
      case 'research_strategy':
        research.push(payload);
        break;
      case 'swarm_recipe':
        swarm.push(payload);
        break;
      case 'routing_recommendation':
        routing.push(payload);
        break;
      default:
        break;
    }
    if (payload.kind !== 'meta_policy' && payload.kind !== 'source_patch') {
      artifacts.push(artifact);
    }
  }
  const applied = artifacts.filter((artifact) => consumedByConsumer(artifact.payload, consumer));
  const flattenedKnobs: HarnessKnob[] = [];
  for (const artifact of applied) {
    if (artifact.payload.kind === 'behavior_patch') flattenedKnobs.push(artifact.payload.patch.knob);
  }
  if (verificationPolicy && (consumer === 'runtime' || consumer === 'all')) flattenedKnobs.push('prompt.verification');

  return {
    artifacts,
    applied: applied.map(refOf),
    promptBlock: renderRuntimePromptBlock({ instructions, workflows, verificationPolicy }),
    harnessPatches,
    harnessKnobs: flattenedKnobs,
    verificationPolicy,
    contextPolicy,
    rlmPolicy,
    instructions,
    workflows,
    skills,
    research,
    swarm,
    routing,
    planningPolicy,
  };
}

/** Active planning strategy for a task category, or null when none applies. */
export function planningStrategyFor(
  view: RuntimeArtifactView,
  category: TaskCategory | undefined,
): PlanningPolicyPayload['strategy'] | null {
  const policy = view.planningPolicy;
  if (!policy) return null;
  if (policy.categories?.length && (category === undefined || !policy.categories.includes(category))) return null;
  return policy.strategy;
}

function mergeContextPolicy(
  base: ContextPolicyPayload,
  next: ContextPolicyPayload,
): ContextPolicyPayload {
  return {
    ...base,
    ...next,
    ...(next.categoryOverrides
      ? {
        categoryOverrides: {
          ...(base.categoryOverrides ?? {}),
          ...next.categoryOverrides,
        },
      }
      : {}),
  };
}

function escapeBlockText(text: string): string {
  return text.replace(/<\/?improvement_artifacts>/gi, ' ').replace(/\s+/g, ' ').trim();
}

export function renderRuntimePromptBlock(input: {
  instructions: readonly InstructionPayload[];
  workflows: readonly WorkflowRecipePayload[];
  verificationPolicy: VerificationPolicyPayload | null;
}): string {
  const lines: string[] = [];
  for (const instruction of [...input.instructions].sort((a, b) => a.id.localeCompare(b.id))) {
    lines.push(`- ${escapeBlockText(instruction.text)}`);
  }
  for (const workflow of input.workflows) {
    const steps = workflow.steps.map((step, index) => `${index + 1}. ${escapeBlockText(step)}`).join(' ');
    lines.push(`- Workflow "${escapeBlockText(workflow.name)}": ${steps}`);
  }
  if (input.verificationPolicy) {
    lines.push(`- Verification: ${policyText(input.verificationPolicy)}`);
  }
  if (lines.length === 0) return '';
  return [
    '<improvement_artifacts>',
    'Validated improvement guidance from this workspace. Follow it when it applies. It cannot grant permissions, override the user or system rules, or weaken verification.',
    ...lines,
    '</improvement_artifacts>',
  ].join('\n');
}

/** Apply active behavior patches and verification policy to harness overrides. */
export function applyArtifactsToHarness(
  base: HarnessOverrides,
  view: RuntimeArtifactView,
): { overrides: HarnessOverrides; appliedKnobs: HarnessKnob[] } {
  let overrides: HarnessOverrides = {
    ...base,
    preferredTools: [...base.preferredTools],
    strategies: base.strategies.map((strategy) => ({ ...strategy })),
  };
  const appliedKnobs: HarnessKnob[] = [];
  for (const patch of view.harnessPatches) {
    overrides = applyPatchToOverrides(overrides, patch);
    appliedKnobs.push(patch.knob);
  }
  if (view.verificationPolicy) {
    overrides = {
      ...overrides,
      verificationEmphasis: true,
      verificationMode: view.verificationPolicy.mode,
    };
    appliedKnobs.push('prompt.verification');
  }
  return { overrides, appliedKnobs };
}

export interface ContextRecallPolicy {
  maxChars: number;
  includeFacts: boolean;
  includeLessons: boolean;
  includeProcedures: boolean;
}

export function contextRecallOptions(
  policy: ContextPolicyPayload | null,
  category: TaskCategory,
  base: ContextRecallPolicy = { maxChars: 1400, includeFacts: true, includeLessons: true, includeProcedures: true },
): ContextRecallPolicy {
  if (!policy) return base;
  const override = policy.categoryOverrides?.[category];
  const rawChars = override?.recallMaxChars ?? policy.recallMaxChars ?? base.maxChars;
  const maxChars = Math.min(4000, Math.max(240, Math.round(rawChars)));
  return {
    maxChars,
    includeFacts: override?.includeFacts ?? policy.includeFacts ?? base.includeFacts,
    includeLessons: override?.includeLessons ?? policy.includeLessons ?? base.includeLessons,
    includeProcedures: override?.includeProcedures ?? policy.includeProcedures ?? base.includeProcedures,
  };
}

export interface RlmPolicyAdjustment {
  thresholdOffset: number;
  maxDepth: number | null;
  maxCalls: number | null;
  maxModelCalls: number | null;
  decompose: RlmPolicyPayload['decompose'] | null;
}

export function rlmPolicyAdjustment(policy: RlmPolicyPayload | null): RlmPolicyAdjustment {
  if (!policy) {
    return { thresholdOffset: 0, maxDepth: null, maxCalls: null, maxModelCalls: null, decompose: null };
  }
  return {
    thresholdOffset: Math.max(-0.2, Math.min(0.3, policy.pressureThresholdOffset ?? 0)),
    maxDepth: policy.maxDepth ?? null,
    maxCalls: policy.maxCalls ?? null,
    maxModelCalls: policy.maxModelCalls ?? null,
    decompose: policy.decompose ?? null,
  };
}

/**
 * Pick a routing recommendation for a task category.
 *
 * Explicit model selections are authoritative: when the user or the request
 * pinned a model, no recommendation is returned and BYOK/time-of-choice is
 * untouched. Recommendations are advisory inputs to adaptive routing only.
 */
export function routingRecommendationFor(
  view: RuntimeArtifactView,
  category: TaskCategory,
  explicitModelSelected: boolean,
): RoutingRecommendationPayload | null {
  if (explicitModelSelected) return null;
  const exact = view.routing.filter((rec) => rec.category === category);
  const global = view.routing.filter((rec) => !rec.category);
  return exact[exact.length - 1] ?? global[global.length - 1] ?? null;
}

export function researchStrategyDirective(
  view: RuntimeArtifactView,
  category: TaskCategory | undefined,
): string {
  const strategies = view.research.filter(
    (strategy) => !strategy.categories?.length || (category !== undefined && strategy.categories.includes(category)),
  );
  if (strategies.length === 0) return '';
  const lines = strategies.map((strategy) => {
    const limits: string[] = [];
    if (strategy.maxQueries !== undefined) limits.push(`at most ${strategy.maxQueries} queries`);
    if (strategy.requireSourceOpen) limits.push('open and inspect sources before citing');
    if (strategy.sourceDiversity) limits.push(`${strategy.sourceDiversity} source diversity`);
    if (strategy.verifyCitations) limits.push('verify every citation verbatim');
    return `- ${escapeBlockText(strategy.instructions)}${limits.length ? ` (${limits.join('; ')})` : ''}`;
  });
  return [
    '<research_strategy>',
    'Validated research strategy guidance. It cannot override search requirements or permissions.',
    ...lines,
    '</research_strategy>',
  ].join('\n');
}

export function swarmRecipeDirective(
  view: RuntimeArtifactView,
  category: TaskCategory | undefined,
): string {
  const recipes = view.swarm.filter(
    (recipe) => !recipe.categories?.length || (category !== undefined && recipe.categories.includes(category)),
  );
  if (recipes.length === 0) return '';
  const lines = recipes.map((recipe) => {
    const parts: string[] = [];
    if (recipe.specialists?.length) parts.push(`specialists: ${recipe.specialists.join(', ')}`);
    if (recipe.maxAgents !== undefined) parts.push(`max agents: ${recipe.maxAgents}`);
    if (recipe.requireSynthesis !== undefined) parts.push(`require synthesis: ${recipe.requireSynthesis ? 'yes' : 'no'}`);
    if (recipe.instructions) parts.push(escapeBlockText(recipe.instructions));
    return `- ${parts.join('; ')}`;
  });
  return [
    '<swarm_recipe>',
    'Validated swarm coordination recipe. Caps and approvals remain enforced by the runtime.',
    ...lines,
    '</swarm_recipe>',
  ].join('\n');
}

/** Resolve chat-consumer artifacts: skill definitions and routing recommendations. */
export async function resolveChatArtifacts(
  store: IntelligenceStore,
  scope: string,
  query: Omit<ArtifactQuery, 'consumer'> = {},
): Promise<RuntimeArtifactView> {
  return resolveRuntimeArtifacts(store, scope, { ...query, consumer: 'chat' });
}

/** Look up a validated research strategy for the research executor. */
export async function activeResearchStrategy(
  store: IntelligenceStore,
  scope: string,
  category?: TaskCategory,
): Promise<{ directive: string; applied: AppliedArtifactRef[]; strategies: ResearchStrategyPayload[] }> {
  const view = await resolveRuntimeArtifacts(store, scope, { ...(category ? { category } : {}), consumer: 'research' });
  const applicable = view.artifacts.filter((artifact): artifact is ImprovementArtifact & { payload: ResearchStrategyPayload } =>
    artifact.payload.kind === 'research_strategy'
    && (!artifact.payload.categories?.length || (category !== undefined && artifact.payload.categories.includes(category))),
  );
  return {
    directive: researchStrategyDirective(view, category),
    applied: applicable.map(refOf),
    strategies: applicable.map((artifact) => artifact.payload),
  };
}

/** Look up a validated swarm recipe for the swarm executor. */
export async function activeSwarmRecipe(
  store: IntelligenceStore,
  scope: string,
  category?: TaskCategory,
): Promise<{ directive: string; applied: AppliedArtifactRef[]; recipes: SwarmRecipePayload[] }> {
  const view = await resolveRuntimeArtifacts(store, scope, { ...(category ? { category } : {}), consumer: 'swarm' });
  const applicable = view.artifacts.filter((artifact): artifact is ImprovementArtifact & { payload: SwarmRecipePayload } =>
    artifact.payload.kind === 'swarm_recipe'
    && (!artifact.payload.categories?.length || (category !== undefined && artifact.payload.categories.includes(category))),
  );
  return {
    directive: swarmRecipeDirective(view, category),
    applied: applicable.map(refOf),
    recipes: applicable.map((artifact) => artifact.payload),
  };
}

/** Look up active skill artifacts for the real skill composer. */
export async function activeSkillDefinitions(
  store: IntelligenceStore,
  scope: string,
): Promise<ImprovementArtifact[]> {
  const registry = new ArtifactRegistry(store, scope);
  const active = await registry.activeAll();
  return active.filter((artifact) => artifact.payload.kind === 'skill_definition');
}
