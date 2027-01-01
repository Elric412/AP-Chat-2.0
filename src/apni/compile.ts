/**
 * Adaptive Behaviour Compiler.
 *
 * This is where learning becomes behaviour. It turns resolved beliefs,
 * activated relationships, competence estimates and friction evidence into one
 * immutable policy snapshot per logical run. Every lever records the precedence
 * tier that set it, so the Control Center can say *why* a turn behaved the way
 * it did.
 *
 * Three invariants are enforced here, not in prose:
 *
 *  - Authorization is a constraint, not a preference. The compiler can withhold
 *    a tool; it can never add one, raise an authority ceiling or touch consent.
 *  - Shadow and advisory modes learn but do not apply. Only `adaptive` lets a
 *    learned tier reach a runtime lever.
 *  - A snapshot is frozen. A turn that started with a policy keeps it even if a
 *    belief changes mid-run; the next turn gets a new snapshot.
 */

import {
  GLOBAL_SCOPE,
  PREFERENCE_TIER_RANK,
  type ApniConsent,
  type ApniContextSourceKind,
  type ApniMode,
  type ApniTaskType,
  type BehaviourPolicySnapshot,
  type BeliefScope,
  type CapabilityRecipe,
  type CompetenceRecord,
  type ExperientialLesson,
  type FrictionEvent,
  type InteractionPolicy,
  type PolicyDecision,
  type PreferenceBelief,
  type PreferenceDimension,
  type PreferenceTier,
  type RlmPolicyRecommendation,
  type SynapticRelationship,
  type DelegationRecommendation,
  type PlanStrategy,
  type TurnContext,
  type VerificationIntensity,
  type VerificationMethod,
} from './types';
import type { ContextRetrievalRecommendation } from './context-intel';
import type { RlmActivationRecommendation } from './rlm-intel';
import type { LearningPolicy } from './types';
import { resolvePreference } from './preferences';
import { activateRelationships, factorizedScore } from './relationships';
import { rankComponents, verificationReliability } from './self-model';
import { clamp01, contentId, deepFreeze, hashText, round } from './util';
import { matchScope } from './preferences';
import type { CognitiveAction } from './types';

/** Static defaults: what AP-Chat does with no learning at all. */
export const STATIC_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  detail_level: 'balanced',
  conciseness: 'balanced',
  explanation_style: 'direct',
  technical_depth: 'working',
  tone: 'neutral',
  output_structure: 'prose',
  clarification_frequency: 'when_blocking',
  progress_updates: 'milestones',
  explore_alternatives: 'when_asked',
  transparency: 'medium',
  collaboration: 'collaborative',
  planning_preference: 'brief_plan',
  independent_execution: 'execute_within_scope',
  delegation: 'none',
  verification_expectations: 'changed_only',
  checkpoints: 'risky_steps',
  delivery_style: 'chat',
  coding_approach: 'minimal_diff',
  research_methodology: 'implementation_first',
  debugging_preference: 'reproduce_first',
  design_preference: 'systematic',
  tool_preference: 'automatic',
  model_preference: 'inherit',
  navigation_preference: 'chat_first',
  feature_usage: 'auto',
  presentation_mode: 'comfortable',
  proactive_assistance: 'important_only',
});

const LEVERS: readonly PreferenceDimension[] = [
  'detail_level',
  'conciseness',
  'explanation_style',
  'technical_depth',
  'tone',
  'output_structure',
  'clarification_frequency',
  'progress_updates',
  'explore_alternatives',
  'transparency',
  'collaboration',
  'planning_preference',
  'independent_execution',
  'delegation',
  'verification_expectations',
  'checkpoints',
  'delivery_style',
  'coding_approach',
  'research_methodology',
  'debugging_preference',
  'design_preference',
  'tool_preference',
  'model_preference',
  'proactive_assistance',
];

export interface CompileConstraints {
  /** The ceiling the turn already has. Reported, never changed. */
  readonly authorizationCeiling: string;
  readonly memoryConsent: boolean;
  readonly explicitInstructionCount: number;
  /** The budget the runtime would use with no adaptation. */
  readonly baseMemoryBudgetChars: number;
  /** Tools this turn may offer before APNI narrows them. */
  readonly availableTools: readonly string[];
  /** Profile the runtime already chose; APNI may prefer, never force. */
  readonly baseProfileId: string | null;
  readonly baseModelId: string | null;
  /** Candidate models the host can actually reach (BYOK aware). */
  readonly candidateModelIds: readonly string[];
}

export interface CompileInput {
  readonly context: TurnContext;
  readonly mode: ApniMode;
  readonly consent: ApniConsent;
  readonly disabledDimensions: readonly PreferenceDimension[];
  readonly beliefs: readonly PreferenceBelief[];
  readonly relationships: readonly SynapticRelationship[];
  readonly competence: readonly CompetenceRecord[];
  readonly recipes: readonly CapabilityRecipe[];
  readonly friction: readonly FrictionEvent[];
  readonly learningPolicy: LearningPolicy;
  readonly constraints: CompileConstraints;
  readonly version: number;
  readonly parentPolicyId: string | null;
  readonly now: number;
  /** Retrieved experiential lessons applicable to this turn. */
  readonly experiential?: readonly ExperientialLesson[];
  /** RLM recommendation from the RLM intelligence adapter. */
  readonly rlmRecommendation?: RlmActivationRecommendation | null;
  /** Context retrieval recommendation from the context-intelligence adapter. */
  readonly contextRecommendation?: ContextRetrievalRecommendation | null;
  /** Tools with verified competence, ordered best first, drawn from available tools. */
  readonly recommendedTools?: readonly string[];
  /** Skills with verified competence for this task/project. */
  readonly recommendedSkills?: readonly string[];
  /** The meta-controller decision for this turn. */
  readonly metaAction?: string;
}

const TIER_RANK = PREFERENCE_TIER_RANK;

/**
 * A learned tier only reaches a lever when the mode allows it.
 *
 * An explicit instruction is the user's own directive, so it applies in every
 * mode except `off`; `shadow` exists to keep *learned* changes out of a run, not
 * to ignore what the user typed. Learned tiers require `adaptive`.
 */
function leverAllowed(tier: PreferenceTier, mode: ApniMode): boolean {
  if (mode === 'off') return false;
  if (tier === 'default') return true;
  if (tier === 'explicit_instruction' || tier === 'explicit_preference' || tier === 'project_constraint') return true;
  if (mode !== 'adaptive') return false;
  return tier !== 'weak_inferred';
}

function resolvedValue(
  dimension: PreferenceDimension,
  input: CompileInput,
  query: BeliefScope,
  decisions: PolicyDecision[],
): { value: string; tier: PreferenceTier; beliefId: string | null; beliefRevision: number } {
  const resolved = resolvePreference({
    query: { dimension, scope: query, at: input.now },
    beliefs: input.beliefs,
    policy: input.learningPolicy,
    disabledDimensions: input.disabledDimensions,
  });
  const fallback = STATIC_DEFAULTS[dimension] ?? 'auto';
  if (resolved === null) {
    decisions.push({ lever: dimension, value: fallback, tier: 'default', source: 'static default', why: 'no applicable belief' });
    return { value: fallback, tier: 'default', beliefId: null, beliefRevision: 0 };
  }
  if (!leverAllowed(resolved.tier, input.mode)) {
    decisions.push({
      lever: dimension,
      value: fallback,
      tier: 'default',
      source: `belief ${resolved.beliefId ?? 'unknown'}`,
      why: `${resolved.tier} is not applied in ${input.mode} mode`,
    });
    return { value: fallback, tier: 'default', beliefId: resolved.beliefId, beliefRevision: resolved.beliefRevision };
  }
  decisions.push({
    lever: dimension,
    value: resolved.value,
    tier: resolved.tier,
    source: resolved.beliefId ?? 'static default',
    why: resolved.why,
  });
  return { value: resolved.value, tier: resolved.tier, beliefId: resolved.beliefId, beliefRevision: resolved.beliefRevision };
}

/** Prompt directives. They describe style only and never grant a capability. */
function directivesFor(interaction: Omit<InteractionPolicy, 'directives'>, decisions: readonly PolicyDecision[]): string[] {
  const applied = new Set(decisions.filter((decision) => decision.tier !== 'default').map((decision) => decision.lever));
  const lines: string[] = [];
  if (applied.has('detail_level')) {
    const map: Record<string, string> = {
      minimal: 'Answer as briefly as the question allows; give only the essential result.',
      concise: 'Keep explanations short; expand only where the answer would be ambiguous.',
      detailed: 'Give thorough explanations, including the reasoning behind the result.',
      exhaustive: 'Give a comprehensive explanation with full context and every relevant step.',
    };
    lines.push(map[interaction.detailLevel] ?? '');
  }
  if (applied.has('conciseness')) {
    const map: Record<string, string> = {
      terse: 'Use as few words as possible; omit preamble and closing summaries.',
      concise: 'Prefer short sentences and no filler.',
      verbose: 'It is fine to explain at length when it adds context.',
    };
    lines.push(map[interaction.conciseness] ?? '');
  }
  if (applied.has('explanation_style')) {
    const map: Record<string, string> = {
      step_by_step: 'Explain step by step in the order the work happens.',
      conceptual: 'Lead with the concept, then the specifics.',
      examples_first: 'Lead with a concrete example, then generalise.',
    };
    lines.push(map[interaction.explanationStyle] ?? '');
  }
  if (applied.has('technical_depth')) {
    const map: Record<string, string> = {
      surface: 'Avoid jargon; explain terms you must use.',
      deep: 'Go into implementation details where they affect the answer.',
      expert: 'Assume expert background; skip introductory material.',
    };
    lines.push(map[interaction.technicalDepth] ?? '');
  }
  if (applied.has('output_structure')) {
    const map: Record<string, string> = {
      bullets: 'Use short bullet points for lists of items.',
      headings: 'Use section headings to separate distinct parts.',
      tables: 'Use tables where a comparison is clearer than prose.',
    };
    lines.push(map[interaction.structure] ?? '');
  }
  if (applied.has('tone')) {
    const map: Record<string, string> = {
      formal: 'Keep the tone formal and professional.',
      casual: 'Keep the tone conversational and relaxed.',
      neutral: 'Do not use emojis.',
    };
    lines.push(map[interaction.tone] ?? '');
  }
  if (applied.has('progress_updates')) {
    const map: Record<string, string> = {
      none: 'Do not narrate progress; report only the result.',
      frequent: 'Give brief progress updates at each major step.',
    };
    lines.push(map[interaction.progressUpdates] ?? '');
  }
  if (applied.has('explore_alternatives') && interaction.offerAlternatives) {
    lines.push('Offer a clearly labelled alternative when one would materially change the outcome.');
  }
  if (applied.has('clarification_frequency')) {
    const map: Record<string, string> = {
      never: 'Do not ask clarifying questions; state your assumption and proceed.',
      when_uncertain: 'Ask one focused question when the answer would otherwise change materially.',
      often: 'Ask before starting when the request allows more than one reading.',
    };
    lines.push(map[interaction.clarifyWhen] ?? '');
  }
  const valueFor = (lever: string): string | undefined => decisions.find((decision) => decision.lever === lever && decision.tier !== 'default')?.value;
  const workflowMaps: readonly [string, Readonly<Record<string, string>>][] = [
    ['planning_preference', { no_plan: 'Skip formal planning and act directly.', detailed_plan: 'Outline a clear plan before making changes.' }],
    ['independent_execution', { ask_first: 'Confirm before making edits or running consequential commands.', execute_within_scope: 'Execute directly within the requested scope without pausing for approval.' }],
    ['delegation', { none: 'Work directly without delegating to sub-agents.', when_parallel: 'Delegate independent subtasks in parallel when available.', aggressive: 'Decompose and delegate broadly where safe.' }],
    ['checkpoints', { none: 'Complete the work in one pass without intermediate checkpoints.', every_stage: 'Pause with a short checkpoint after each stage.' }],
    ['delivery_style', { summary_first: 'Lead with a concise summary, then supporting details.', files: 'Deliver code/file output directly with minimal commentary.', artifact: 'Deliver the main output as a structured artifact.' }],
    ['coding_approach', { minimal_diff: 'Keep changes strictly minimal; avoid unrelated refactoring.', refactor_first: 'Clean up surrounding structure first, then apply the change.', test_first: 'Write or update the failing test before changing implementation.' }],
    ['research_methodology', { primary_sources: 'Prefer primary sources and cite them directly.', broad_survey: 'Survey multiple viewpoints before narrowing down.' }],
    ['debugging_preference', { reproduce_first: 'Reproduce the defect first before proposing a fix.', inspect_first: 'Inspect code and logs carefully before editing.', fix_and_explain: 'Apply the fix and explain the root cause clearly.' }],
    ['design_preference', { minimal: 'Keep UI minimal with restrained visual hierarchy.', expressive: 'Use expressive visual craft where it serves the brief.', systematic: 'Follow the existing design system and tokens strictly.' }],
  ];
  for (const [lever, table] of workflowMaps) {
    const val = valueFor(lever);
    if (val && table[val]) lines.push(table[val]);
  }
  const projectConvention = valueFor('project_convention');
  if (projectConvention) lines.push(`Project convention: ${projectConvention.slice(0, 240)}`);
  const taskInstruction = valueFor('task_instruction');
  if (taskInstruction) lines.push(`Standing instruction: ${taskInstruction.slice(0, 240)}`);
  return lines.map((line) => line.trim()).filter((line) => line.length > 0);
}

const NEVER_WITHHOLD_TOOLS: ReadonlySet<string> = new Set([
  'update_plan',
  'ptc_status',
  'find_tools',
  'read_spill',
  'tool_search',
]);

function withheldTools(
  relationships: readonly SynapticRelationship[],
  availableTools: readonly string[],
  queryScope: BeliefScope,
  at: number,
): { names: string[]; reasons: { name: string; reason: string }[] } {
  const reasons: { name: string; reason: string }[] = [];
  for (const relationship of relationships) {
    if (relationship.status !== 'active') continue;
    if (relationship.validUntil !== null && relationship.validUntil <= at) continue;
    if (matchScope(relationship.scope, queryScope) === null) continue;
    if (relationship.from.kind !== 'tool' && relationship.to.kind !== 'tool') continue;
    const tool = relationship.from.kind === 'tool' ? relationship.from.id : relationship.to.id;
    if (NEVER_WITHHOLD_TOOLS.has(tool)) continue;
    if (!availableTools.includes(tool)) continue;
    const harmful = relationship.type === 'INVALIDATED_BY'
      || (relationship.failures >= 2 && relationship.failures > relationship.successes && relationship.confidence >= 0.5);
    if (!harmful) continue;
    reasons.push({
      name: tool,
      reason: `APNI evidence: ${relationship.failures} failure(s) vs ${relationship.successes} success(es) for ${tool} (${relationship.type}, confidence ${round(relationship.confidence)}). This narrows the turn; it grants nothing.`,
    });
  }
  return { names: [...new Set(reasons.map((item) => item.name))], reasons };
}

function frictionWarnings(friction: readonly FrictionEvent[], taskType: ApniTaskType, at: number): string[] {
  const recent = friction.filter((event) => event.kind !== 'preference_mismatch'
    && at - event.at <= 30 * 86_400_000
    && (event.kind === 'tool_failure' || event.kind === 'strategy_problem' || event.kind === 'verification_weakness'));
  const warnings: string[] = [];
  for (const event of recent.slice(-4)) {
    warnings.push(`${event.kind.replace(/_/g, ' ')} on a previous ${taskType} task: ${event.detail}`);
  }
  return [...new Set(warnings)];
}

function chooseRecipe(
  recipes: readonly CapabilityRecipe[],
  relationships: readonly SynapticRelationship[],
  context: TurnContext,
): { recipe: CapabilityRecipe | null; score: number; reason: string } {
  const candidates = recipes.filter((recipe) => recipe.status === 'active'
    && recipe.taskType === context.taskType
    && (recipe.preconditions.length === 0 || recipe.preconditions.every((item) => item !== 'project-match' || recipe.components.profileId === context.profileId)));
  if (candidates.length === 0) return { recipe: null, score: 0, reason: 'no active recipe for this task' };
  const scored = candidates.map((recipe) => {
    const score = factorizedScore(relationships, recipe.taskType, context.projectId).total * 0.6
      + recipe.confidence * 0.4
      + Math.min(0.1, recipe.successes / 100);
    return { recipe, score, reason: `${recipe.successes} success(es), ${recipe.failures} failure(s), confidence ${recipe.confidence}` };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0];
}

export function compileBehaviourPolicy(input: CompileInput): BehaviourPolicySnapshot {
  const { context, constraints } = input;
  const query: BeliefScope = {
    taskType: context.taskType,
    projectId: context.projectId,
    interactionMode: context.surface,
    executionStage: context.stage,
  };
  const decisions: PolicyDecision[] = [];
  const values = new Map<string, { value: string; tier: PreferenceTier; beliefId: string | null; beliefRevision: number }>();
  for (const dimension of LEVERS) {
    values.set(dimension, resolvedValue(dimension, input, query, decisions));
  }
  const pick = (dimension: PreferenceDimension): string => values.get(dimension)?.value ?? STATIC_DEFAULTS[dimension] ?? 'auto';

  // Free-text conventions/instructions are reported separately and injected into directives.
  const instruction = resolvePreference({
    query: { dimension: 'task_instruction', scope: query, at: input.now },
    beliefs: input.beliefs,
    policy: input.learningPolicy,
    disabledDimensions: input.disabledDimensions,
  });
  if (instruction && instruction.tier === 'explicit_instruction' && leverAllowed(instruction.tier, input.mode)) {
    decisions.push({ lever: 'task_instruction', value: instruction.value.slice(0, 400), tier: 'explicit_instruction', source: instruction.beliefId ?? 'user', why: 'the user stated this directly; it outranks every inferred belief' });
  }
  const convention = resolvePreference({
    query: { dimension: 'project_convention', scope: query, at: input.now },
    beliefs: input.beliefs,
    policy: input.learningPolicy,
    disabledDimensions: input.disabledDimensions,
  });
  if (convention && convention.tier === 'explicit_instruction' && leverAllowed(convention.tier, input.mode)) {
    decisions.push({ lever: 'project_convention', value: convention.value.slice(0, 400), tier: 'explicit_instruction', source: convention.beliefId ?? 'user', why: 'explicit project convention declared by the user' });
  }

  const interactionBase = {
    detailLevel: pick('detail_level'),
    conciseness: pick('conciseness'),
    explanationStyle: pick('explanation_style'),
    technicalDepth: pick('technical_depth'),
    tone: pick('tone'),
    structure: pick('output_structure'),
    clarifyWhen: pick('clarification_frequency'),
    progressUpdates: pick('progress_updates'),
    offerAlternatives: pick('explore_alternatives') === 'always',
    transparency: pick('transparency'),
  };
  const baseDirectives = directivesFor(interactionBase, decisions);
  const extraDirectives: string[] = [];
  if (input.metaAction === 'EXPLORE' && input.mode === 'adaptive') {
    interactionBase.offerAlternatives = true;
    extraDirectives.push('Offer a clearly labelled alternative when one would materially change the outcome.');
  }
  const interaction: InteractionPolicy = { ...interactionBase, directives: [...baseDirectives, ...extraDirectives] };

  const withheld = input.mode === 'adaptive'
    ? withheldTools(input.relationships, constraints.availableTools, query, input.now)
    : { names: [], reasons: [] };
  // Recommended tools are reordered first only if they are already in the
  // authorised available set; this is disclosure order, never a grant.
  const recommendedTools = input.mode === 'adaptive'
    ? (input.recommendedTools ?? []).filter((name) => constraints.availableTools.includes(name) && !withheld.names.includes(name))
    : [];
  const orderedTools = [
    ...recommendedTools,
    ...constraints.availableTools.filter((name) => !recommendedTools.includes(name) && !withheld.names.includes(name)),
  ];
  const adaptive = input.mode === 'adaptive';
  const planningResolution = values.get('planning_preference');
  const verificationResolution = values.get('verification_expectations');
  const delegationResolution = values.get('delegation');
  const planStrategy = adaptive && input.consent.executionLearning
    ? planStrategyFor({
      preference: pick('planning_preference'),
      tier: planningResolution?.tier ?? 'default',
      codingApproach: pick('coding_approach'),
      context,
    })
    : undefined;
  const delegationRecommendation = adaptive && input.consent.executionLearning
    ? delegationRecommendationFor(pick('delegation'), delegationResolution?.tier ?? 'default')
    : undefined;
  const execution = {
    planning: pick('planning_preference'),
    autonomy: pick('independent_execution'),
    delegation: pick('delegation'),
    checkpoints: pick('checkpoints'),
    delivery: pick('delivery_style'),
    toolOrder: orderedTools,
    withheldTools: withheld.names,
    deniedToolReasons: withheld.reasons,
    ...(planStrategy ? { planStrategy } : {}),
  };

  const active = activateRelationships(input.relationships, context, { limit: 10 });
  const conservativeModel = input.mode === 'adaptive' && input.consent.executionLearning
    ? rankComponents(
      input.competence,
      { kind: 'model', taskType: context.taskType, projectId: context.projectId },
      constraints.candidateModelIds,
      { activationSamples: input.learningPolicy.activationSamples, costWeight: 0.05, now: input.now },
    ).find((entry) => entry.estimate.samples >= input.learningPolicy.activationSamples && entry.estimate.lower > 0.5) ?? null
    : null;
  const recipe = chooseRecipe(input.recipes, input.relationships, context);
  const recommendedSkills = input.mode === 'adaptive' ? [...(input.recommendedSkills ?? [])] : [];
  const preferredSkills = [...new Set([
    ...recommendedSkills,
    ...(recipe.recipe?.components.skills ?? []),
  ])].slice(0, 6);
  const rlm = rlmRecommendationFor(input, context);
  const intelligence = {
    modelPreference: pick('model_preference'),
    recommendedModelId: conservativeModel?.componentId ?? null,
    reasoningEffort: effortFor(context.complexity, pick('technical_depth'), pick('detail_level')),
    preferredProfileId: constraints.baseProfileId,
    preferredSkills,
    recommendedSkills,
    recommendedTools,
    rlm,
    recipeId: recipe.recipe?.id ?? null,
    ...(delegationRecommendation ? { delegationRecommendation } : {}),
  };

  let retrievalDepth: 'shallow' | 'standard' | 'deep' = pick('technical_depth') === 'expert' || pick('detail_level') === 'exhaustive'
    ? 'deep'
    : pick('conciseness') === 'terse' || pick('detail_level') === 'minimal' || pick('detail_level') === 'concise'
      ? 'shallow'
      : 'standard';
  const contextRecommendation = input.mode === 'adaptive' ? input.contextRecommendation ?? null : null;
  if (contextRecommendation?.depthCap === 'standard' && retrievalDepth === 'deep') retrievalDepth = 'standard';
  const depthMultiplier = retrievalDepth === 'deep' ? 1.5 : retrievalDepth === 'shallow' ? 0.6 : 1;
  const baseBudget = input.consent.preferenceLearning && constraints.memoryConsent
    ? Math.round(constraints.baseMemoryBudgetChars * depthMultiplier)
    : constraints.baseMemoryBudgetChars;
  // Learned context adaptation may only narrow the already-decided budget.
  const contextMultiplier = contextRecommendation && contextRecommendation.learned ? contextRecommendation.memoryBudgetMultiplier : 1;
  const contextPolicy = {
    retrievalDepth,
    memoryBudgetChars: Math.round(baseBudget * Math.min(1, contextMultiplier)),
    compressHistory: context.complexity !== 'low',
    sourcePriority: contextRecommendation?.sourcePriority ?? DEFAULT_SOURCE_PRIORITY,
    memoryUtility: contextRecommendation?.memoryUtility ?? null,
    note: `retrievalDepth=${retrievalDepth}; memory consent ${constraints.memoryConsent ? 'on' : 'off'}; base budget ${constraints.baseMemoryBudgetChars} chars${contextMultiplier < 1 ? `; learned utility multiplier ${contextMultiplier}` : ''}`,
  };

  const verifierCells = input.competence.filter((record) => record.componentKind === 'verification' && record.ownerId === input.context.userId);
  const verifierMerged = verifierCells.reduce((total, record) => ({
    checked: total.checked + record.verification.checked,
    falseAcceptances: total.falseAcceptances + record.verification.falseAcceptances,
    falseRejections: total.falseRejections + record.verification.falseRejections,
  }), { checked: 0, falseAcceptances: 0, falseRejections: 0 });
  const verifierUnreliable = input.mode === 'adaptive' && verificationReliability(verifierMerged).band === 'low';
  const verificationIntensity = verificationIntensityFor(
    pick('verification_expectations'),
    context,
    active.some((entry) => entry.relationship.type === 'REDUCES_FAILURE_FOR'),
    verifierUnreliable,
  );
  const preferredVerificationMethod = adaptive && verificationIntensity !== 'none'
    ? verificationMethodFor({
      intensity: verificationIntensity,
      preference: pick('verification_expectations'),
      preferenceTier: verificationResolution?.tier ?? 'default',
      context,
      verifierUnreliable,
    })
    : undefined;
  const verification = {
    intensity: verificationIntensity,
    requireIndependentReview: verificationIntensity === 'independent',
    confidenceThreshold: verificationIntensity === 'none' ? 0 : input.learningPolicy.runtimeConfidence,
    ...(preferredVerificationMethod ? { preferredMethod: preferredVerificationMethod } : {}),
  };
  if (planStrategy) {
    decisions.push({
      lever: 'plan_strategy',
      value: planStrategy,
      tier: planningResolution?.tier ?? 'default',
      source: 'APNI compile',
      why: `planning workflow matched to ${context.taskType} task shape and complexity ${context.complexity}`,
    });
  }
  if (preferredVerificationMethod) {
    decisions.push({
      lever: 'verification_method',
      value: preferredVerificationMethod,
      tier: verificationResolution?.tier ?? 'default',
      source: 'APNI compile',
      why: `verification method matched to ${context.taskType} task shape`,
    });
  }
  if (delegationRecommendation) {
    decisions.push({
      lever: 'delegation_policy',
      value: delegationRecommendation,
      tier: delegationResolution?.tier ?? 'default',
      source: 'APNI compile',
      why: 'delegation guidance from the resolved preference; it can only narrow contract ceilings',
    });
  }

  const warnings = frictionWarnings(input.friction, context.taskType, input.now);
  if (verifierUnreliable) {
    warnings.push('Historical verifier shows a high false-acceptance rate; use independent checks.');
  }
  const activeLessons = input.mode === 'adaptive' && input.consent.executionLearning
    ? (input.experiential ?? []).filter((lesson) => lesson.status === 'active').slice(0, 3)
    : [];
  const lessonLines = activeLessons.map((lesson) => lesson.prevention);
  const experience = {
    warnings,
    procedures: input.recipes.filter((item) => item.status === 'active' && item.taskType === context.taskType).flatMap((item) => item.workflow).slice(0, 5),
    lessons: lessonLines,
    lessonIds: activeLessons.map((lesson) => lesson.id),
    recommendedCapabilities: [...new Set([...(recipe.recipe?.components.tools ?? []), ...recommendedTools])].slice(0, 5),
    label: warnings.length > 0 ? 'historical warnings apply' : lessonLines.length > 0 ? 'applicable experiential lessons available' : 'no relevant historical warning',
  };

  const ux = {
    suggestions: recipe.recipe ? [`Reuse the validated ${recipe.recipe.name} workflow for this ${context.taskType} task.`] : [],
    preferredPresentation: pick('presentation_mode'),
    shortcuts: [],
  };

  const sourceBeliefVersions = [...values.values()]
    .filter((entry): entry is { value: string; tier: PreferenceTier; beliefId: string; beliefRevision: number } => entry.beliefId !== null)
    .map((entry) => ({ beliefId: entry.beliefId, revision: entry.beliefRevision, confidence: round(TIER_RANK[entry.tier] === 0 ? 1 : 0.8) }));
  if (instruction && instruction.beliefId) {
    sourceBeliefVersions.push({ beliefId: instruction.beliefId, revision: instruction.beliefRevision, confidence: 1 });
  }

  const createdAt = input.now;
  const fingerprint = `apni_${hashText(JSON.stringify({
    owner: input.context.userId,
    version: input.version,
    interaction,
    execution,
    intelligence,
    contextPolicy,
    verification,
    experience,
  })).slice(0, 16)}`;

  const snapshot: BehaviourPolicySnapshot = {
    id: contentId('policy', input.context.userId, String(input.version), fingerprint),
    schemaVersion: 1,
    ownerId: input.context.userId,
    tenantId: input.context.tenantId,
    projectId: input.context.projectId,
    conversationId: input.context.conversationId,
    missionId: input.context.missionId,
    surface: input.context.surface,
    taskType: input.context.taskType,
    mode: input.mode,
    version: input.version,
    parentPolicyId: input.parentPolicyId,
    createdAt,
    expiresAt: createdAt + 6 * 3_600_000,
    sourceBeliefVersions: sourceBeliefVersions.slice(-24),
    relationshipIds: active.map((entry) => entry.relationship.id),
    evidenceIds: [...new Set([
      ...active.flatMap((entry) => entry.relationship.evidenceIds).slice(-10),
      ...(recipe.recipe?.evidenceIds ?? []).slice(-10),
    ])],
    constraints: {
      authorizationCeiling: constraints.authorizationCeiling,
      memoryConsent: constraints.memoryConsent,
      explicitInstructionCount: constraints.explicitInstructionCount,
      adaptiveLeversEnabled: input.mode === 'adaptive',
    },
    interaction,
    execution,
    intelligence,
    context: contextPolicy,
    verification,
    experience,
    ux,
    decisions,
    ...(input.metaAction !== undefined ? { metaAction: input.metaAction as CognitiveAction } : {}),
    fingerprint,
    retractedAt: null,
  };
  return deepFreeze(snapshot);
}

const DEFAULT_SOURCE_PRIORITY: readonly ApniContextSourceKind[] = Object.freeze([
  'memory', 'semantic', 'procedural', 'project_brain', 'working_set', 'research_evidence', 'skill', 'design_system', 'history', 'tool_result',
]);

function rlmRecommendationFor(input: CompileInput, context: TurnContext): RlmPolicyRecommendation {
  const recommendation = input.rlmRecommendation ?? null;
  if (recommendation === null) {
    return { mode: 'off', strategy: 'direct', reason: 'No recursive-context signal was assessed for this turn.', thresholdOffset: 0 };
  }
  const adaptive = input.mode === 'adaptive' && input.consent.executionLearning;
  if (!adaptive) {
    const baseMode = recommendation.baseDecision.mode;
    return {
      mode: baseMode,
      strategy: baseMode === 'off' ? 'direct' : recommendation.strategy === 'direct' ? 'targeted_inspection' : structuralStrategyOf(recommendation),
      reason: `${recommendation.baseDecision.reason} (learned RLM adjustment is not applied in ${input.mode} mode)`,
      thresholdOffset: 0,
    };
  }
  let mode = recommendation.mode;
  if (input.metaAction === 'INVOKE_RLM' && mode === 'available') mode = 'recommended';
  return {
    mode,
    strategy: mode === 'off' ? 'direct' : recommendation.strategy,
    reason: recommendation.reason,
    thresholdOffset: recommendation.thresholdOffset,
  };
}

function structuralStrategyOf(recommendation: RlmActivationRecommendation): RlmPolicyRecommendation['strategy'] {
  return recommendation.baseDecision.mode === 'off' ? 'direct' : 'targeted_inspection';
}

function planStrategyFor(input: {
  readonly preference: string;
  readonly tier: PreferenceTier;
  readonly codingApproach: string;
  readonly context: TurnContext;
}): PlanStrategy | undefined {
  const task = input.context.taskType as string;
  if (task === 'debug') return 'investigation_first_debugging';
  if (task === 'research' || task === 'explore') return 'research_first_solving';
  if (input.preference === 'no_plan') return 'direct_execution';
  if (input.preference === 'detailed_plan') return input.context.complexity === 'high' ? 'plan_and_execute' : 'detailed_planning';
  if (input.preference === 'brief_plan' && input.tier !== 'default') return 'structured_decomposition';
  if (task === 'test') return 'test_first_implementation';
  if (task === 'verify' || task === 'review') return 'independent_review';
  if (task === 'plan' || task === 'orchestrate' || task === 'architect') return 'plan_and_execute';
  if (task === 'implement') {
    if (input.codingApproach === 'test_first') return 'test_first_implementation';
    if (input.codingApproach === 'refactor_first' || input.context.complexity === 'high') return 'structured_decomposition';
    if (input.tier !== 'default') return 'incremental_implementation';
  }
  return input.tier !== 'default' ? 'structured_decomposition' : undefined;
}

function verificationMethodFor(input: {
  readonly intensity: VerificationIntensity;
  readonly preference: string;
  readonly preferenceTier: PreferenceTier;
  readonly context: TurnContext;
  readonly verifierUnreliable: boolean;
}): VerificationMethod | undefined {
  if (input.verifierUnreliable || input.intensity === 'independent') return 'independent_review';
  const task = input.context.taskType as string;
  if (task === 'research' || task === 'explore' || input.context.surface === 'research') return 'source_backed';
  const coding = task === 'implement'
    || task === 'debug'
    || task === 'test'
    || task === 'refactor'
    || task === 'architect'
    || task === 'performance'
    || task === 'security';
  if (coding) {
    if (input.preferenceTier !== 'default' || input.intensity === 'always' || input.preference === 'always') return 'tests';
    return 'changed_only';
  }
  if (input.intensity === 'always') return 'tests';
  return undefined;
}

function delegationRecommendationFor(value: string, tier: PreferenceTier): DelegationRecommendation | undefined {
  if (tier === 'default') return undefined;
  if (value === 'none') return 'sequential';
  if (value === 'when_parallel') return 'parallel_when_independent';
  if (value === 'aggressive') return 'parallel_broad';
  return undefined;
}

function effortFor(complexity: TurnContext['complexity'], technicalDepth: string, detail: string): 'low' | 'medium' | 'high' | 'max' | null {
  if (complexity === 'high' && technicalDepth === 'expert' && detail === 'exhaustive') return 'max';
  if (complexity === 'high' && (technicalDepth === 'expert' || technicalDepth === 'deep')) return 'high';
  if (complexity === 'medium' && technicalDepth === 'deep') return 'medium';
  if (complexity === 'low' && (detail === 'minimal' || detail === 'concise')) return 'low';
  return null;
}

function verificationIntensityFor(
  preference: string,
  context: TurnContext,
  reducesFailure: boolean,
  verifierUnreliable = false,
): VerificationIntensity {
  if (preference === 'none') return 'none';
  if (verifierUnreliable && context.complexity !== 'low') return 'independent';
  if (preference === 'always' || reducesFailure) return context.complexity === 'high' ? 'independent' : 'always';
  if (context.surface === 'agent' || context.surface === 'mission') return 'changed_only';
  return 'changed_only';
}

/**
 * The verifier's own reliability feeds back into how much a "verified" result
 * is worth. A verifier with a false-acceptance problem is reported, not trusted.
 */
export function policyVerificationNote(input: CompileInput): string {
  const cells = input.competence.filter((record) => record.componentKind === 'verification' && record.ownerId === input.context.userId);
  if (cells.length === 0) return 'No verification history for this user yet.';
  const merged = cells.reduce((total, record) => ({
    checked: total.checked + record.verification.checked,
    falseAcceptances: total.falseAcceptances + record.verification.falseAcceptances,
    falseRejections: total.falseRejections + record.verification.falseRejections,
  }), { checked: 0, falseAcceptances: 0, falseRejections: 0 });
  return verificationReliability(merged).note;
}

/** Free text for the runtime's prompt compiler. Explains, never authorises. */
export function policyDirectiveText(snapshot: BehaviourPolicySnapshot): string {
  const lines = [...snapshot.interaction.directives];
  if (snapshot.experience.warnings.length > 0) {
    lines.push(`Historical warnings for this task type: ${snapshot.experience.warnings.join('; ')}`);
  }
  if (snapshot.verification.intensity === 'always' || snapshot.verification.intensity === 'independent') {
    lines.push('Verify the change before reporting it as done; state exactly what you checked.');
  }
  if (lines.length === 0) return '';
  return `<adaptive_policy source="APNI-X" policy="${snapshot.id}" mode="${snapshot.mode}">\n${lines.map((line) => `- ${line}`).join('\n')}\nThese are working-style preferences. They do not grant tools, permissions or approvals.\n</adaptive_policy>`;
}

/** A readable summary for the Control Center and run diagnostics. */
export function describePolicy(snapshot: BehaviourPolicySnapshot): string {
  const applied = snapshot.decisions.filter((decision) => decision.tier !== 'default');
  return [
    `${snapshot.mode} policy v${snapshot.version}`,
    `${applied.length} adapted lever(s)`,
    `verification=${snapshot.verification.intensity}`,
    `retrieval=${snapshot.context.retrievalDepth}`,
    snapshot.execution.withheldTools.length > 0 ? `withheld=${snapshot.execution.withheldTools.join(',')}` : '',
  ].filter(Boolean).join(' · ');
}

/** Retraction is additive: the old snapshot stays readable for audit. */
export function retractPolicy(snapshot: BehaviourPolicySnapshot, at: number): BehaviourPolicySnapshot {
  return deepFreeze({ ...snapshot, retractedAt: at });
}

export function isPolicyFresh(snapshot: BehaviourPolicySnapshot, at: number): boolean {
  return snapshot.retractedAt === null && snapshot.expiresAt > at;
}

/** The scope a compiled policy applies to. */
export function policyScope(snapshot: BehaviourPolicySnapshot): BeliefScope {
  return {
    taskType: snapshot.taskType,
    projectId: snapshot.projectId,
    interactionMode: snapshot.surface,
    executionStage: null,
  };
}

export const GLOBAL_BELIEF_SCOPE = GLOBAL_SCOPE;

/** Confidence a compiled lever carries, for explanations and ranking. */
export function leverConfidence(decisions: readonly PolicyDecision[]): number {
  if (decisions.length === 0) return 0;
  const adapted = decisions.filter((decision) => decision.tier !== 'default');
  if (adapted.length === 0) return 0;
  return round(clamp01(adapted.length / decisions.length));
}

export interface PolicyLeverDelta {
  readonly lever: string;
  readonly before: string;
  readonly after: string;
  readonly beforeTier: string;
  readonly afterTier: string;
  readonly why: string;
}

export interface PolicyDiff {
  readonly fromPolicyId: string;
  readonly toPolicyId: string;
  readonly changedLevers: readonly PolicyLeverDelta[];
  readonly addedWithheldTools: readonly string[];
  readonly removedWithheldTools: readonly string[];
  readonly rlmChanged: boolean;
  readonly verificationChanged: boolean;
  readonly memoryBudgetDelta: number;
  readonly summary: string;
}

/** Explain exactly what changed between two compiled policy snapshots. */
export function diffPolicies(before: BehaviourPolicySnapshot, after: BehaviourPolicySnapshot): PolicyDiff {
  const beforeMap = new Map(before.decisions.map((decision) => [decision.lever, decision]));
  const afterMap = new Map(after.decisions.map((decision) => [decision.lever, decision]));
  const allLevers = [...new Set([...beforeMap.keys(), ...afterMap.keys()])];
  const changedLevers: PolicyLeverDelta[] = [];
  for (const lever of allLevers) {
    const prev = beforeMap.get(lever);
    const next = afterMap.get(lever);
    const prevVal = prev?.value ?? 'default';
    const nextVal = next?.value ?? 'default';
    const prevTier = prev?.tier ?? 'default';
    const nextTier = next?.tier ?? 'default';
    if (prevVal !== nextVal || prevTier !== nextTier) {
      changedLevers.push({
        lever,
        before: prevVal,
        after: nextVal,
        beforeTier: prevTier,
        afterTier: nextTier,
        why: next?.why ?? 'lever removed',
      });
    }
  }
  const prevWithheld = new Set(before.execution.withheldTools);
  const nextWithheld = new Set(after.execution.withheldTools);
  const addedWithheldTools = after.execution.withheldTools.filter((tool) => !prevWithheld.has(tool));
  const removedWithheldTools = before.execution.withheldTools.filter((tool) => !nextWithheld.has(tool));
  const rlmChanged = before.intelligence.rlm.mode !== after.intelligence.rlm.mode || before.intelligence.rlm.strategy !== after.intelligence.rlm.strategy;
  const verificationChanged = before.verification.intensity !== after.verification.intensity;
  const memoryBudgetDelta = after.context.memoryBudgetChars - before.context.memoryBudgetChars;
  const parts = [
    changedLevers.length > 0 ? `${changedLevers.length} lever(s) changed` : '',
    addedWithheldTools.length > 0 ? `withheld +${addedWithheldTools.join(',')}` : '',
    removedWithheldTools.length > 0 ? `withheld -${removedWithheldTools.join(',')}` : '',
    rlmChanged ? `rlm ${before.intelligence.rlm.mode}/${before.intelligence.rlm.strategy} → ${after.intelligence.rlm.mode}/${after.intelligence.rlm.strategy}` : '',
    verificationChanged ? `verification ${before.verification.intensity} → ${after.verification.intensity}` : '',
    memoryBudgetDelta !== 0 ? `budget ${memoryBudgetDelta > 0 ? '+' : ''}${memoryBudgetDelta}` : '',
  ].filter(Boolean);
  return {
    fromPolicyId: before.id,
    toPolicyId: after.id,
    changedLevers,
    addedWithheldTools,
    removedWithheldTools,
    rlmChanged,
    verificationChanged,
    memoryBudgetDelta,
    summary: parts.length === 0 ? 'No policy difference.' : parts.join(' · '),
  };
}
