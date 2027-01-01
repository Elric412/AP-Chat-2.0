/**
 * APNI-X engine: the one place the eight engines are wired together.
 *
 * Turn lifecycle:
 *
 *   beginTurn   → fast learning (explicit + observed) → meta-controller →
 *                 behaviour compiler → immutable policy snapshot → proactive gate
 *   completeTurn → episode → feedback → competence → relationships →
 *                 friction → (batched) consolidation → candidate proposals
 *
 * The engine owns no authority. It reads consent from its own controls, and
 * every output that could touch a run is either a narrowing (withheld tools) or
 * a description (directives, recommendations). Authorization, memory consent
 * enforcement and tool gating stay in the existing runtime contracts.
 */

import type {
  AdaptationProposal,
  ApniConsent,
  ApniContextSourceKind,
  ApniControlState,
  ApniMode,
  ApniTaskType,
  BehaviourPolicySnapshot,
  BeliefScope,
  CapabilityRecipe,
  ChildAgentOutcome,
  CompetenceComponentKind,
  CompetenceRecord,
  ContextFeedbackRecord,
  ExperientialLesson,
  FeedbackEvent,
  FrictionEvent,
  InteractionEpisode,
  InteractionSurface,
  LearningPolicy,
  MetaBanditState,
  MetaDecision,
  PolicyHistoryEntry,
  PreferenceBelief,
  PreferenceDimension,
  ProactiveSuggestion,
  ProposalKind,
  RlmStrategy,
  RlmStrategyOutcome,
  SynapticRelationship,
  TurnContext,
  VerificationMethod,
} from './types';
import { COGNITIVE_ACTIONS, DEFAULT_LEARNING_POLICY, GLOBAL_SCOPE } from './types';
import { MemoryApniStore } from './store';
import {
  applyBeliefEvidence,
  correctBelief,
  detectDrift,
  extractDriftObservations,
  extractExplicitPreferences,
  findConflicts,
  matchScope,
  newBelief,
  normalizePreferenceValue,
  resolvePreferences,
  retractBelief,
  type BeliefEvidence,
} from './preferences';
import {
  candidateRelationsForEpisode,
  newRelationship,
  observeRelationship,
} from './relationships';
import { rankComponents, recordCompetenceOutcome, verificationReliability } from './self-model';
import {
  draftExperiential,
  applyExperiential,
  applyExperientialOutcome,
  reconcileContradictingLesson,
  retireExperiential,
  retrieveExperiential,
  experientialQueryFor,
  type CounterfactualInput,
} from './experiential';
import { assessRlmActivation, dedupeRlmOutcomes, draftRlmOutcome, type RlmActivationRecommendation } from './rlm-intel';
import {
  contextRetrievalRecommendation,
  recordContextFeedback,
  type ContextRetrievalRecommendation,
} from './context-intel';
import type { ContinualCaptureMeta, ContinualLearningPort } from './continual';
import { isLearnableEpisode } from './continual';
import { draftChildOutcome, type ChildAgentInput } from './surfaces';
import { consolidate, consolidationDue, evaluateProposal, scopeForTurn, type ProposalDraft } from './plasticity';
import { observeImplicitSignals } from './plasticity';
import { compileBehaviourPolicy, describePolicy, retractPolicy, type CompileConstraints } from './compile';
import { banditState, evaluateActions, selectMetaAction, selectMetaActionLearned, updateBandit, banditKey } from './meta-controller';
import { admitSuggestions, dismissSuggestion, markSuggestionShown } from './proactive';
import { frictionProposals, frictionTrends, detectFriction } from './friction';
import { evaluateRecipe, recipeCandidatesFromEpisodes, transitionRecipe } from './recipes';
import { clamp01, contentId, newId, round } from './util';

// ── Public request shapes ────────────────────────────────────────────────

export interface BeginTurnInput {
  readonly userId: string;
  readonly tenantId: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly surface: InteractionSurface;
  readonly stage: TurnContext['stage'];
  readonly taskType: ApniTaskType;
  readonly complexity: TurnContext['complexity'];
  readonly prompt: string;
  readonly modelId: string | null;
  readonly providerId: string | null;
  readonly profileId: string | null;
  readonly availableTools: readonly string[];
  readonly candidateModelIds: readonly string[];
  readonly baseMemoryBudgetChars: number;
  readonly authorizationCeiling: string;
  readonly memoryConsent: boolean;
  /** True when this turn has a direct instruction the runtime must honour. */
  readonly hasDirectInstruction?: boolean;
  /** Measured context shape, used only to assess recursive-context value. */
  readonly externalChars?: number;
  readonly largestSourceChars?: number;
  readonly sourceCount?: number;
  readonly independentRegions?: number;
  readonly historyTokens?: number;
  readonly contextWindowTokens?: number;
  readonly rlmSubcallAvailable?: boolean;
  readonly rlmRequested?: 'auto' | 'off' | 'always';
  readonly rlmBaseThreshold?: number;
}

export interface BeginTurnResult {
  readonly policy: BehaviourPolicySnapshot;
  readonly meta: MetaDecision;
  readonly directive: string;
  readonly withheldTools: readonly string[];
  readonly memoryBudgetChars: number;
  readonly recommendedModelId: string | null;
  readonly recommendedTools: readonly string[];
  readonly contextAdvice: ContextRetrievalRecommendation;
  readonly rlmRecommendation: BehaviourPolicySnapshot['intelligence']['rlm'];
  readonly suggestions: readonly ProactiveSuggestion[];
  readonly notes: readonly string[];
  readonly summary: string;
}

export interface CompleteTurnRlmInput {
  readonly strategy: RlmStrategy;
  readonly depth: number;
  readonly recursiveOps: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly evidenceCoverage: number;
  readonly outputQuality: number;
  readonly failureMode: string | null;
  readonly contextSizeChars: number;
  readonly sourceCount: number;
  readonly independentRegions: number;
  readonly costUsd: number;
  readonly tokens: number;
}

export interface CompleteTurnInput {
  readonly policyId: string;
  readonly conversationId: string | null;
  readonly projectId: string | null;
  readonly missionId: string | null;
  readonly taskType: ApniTaskType;
  readonly complexity: TurnContext['complexity'];
  readonly promptDigest: string;
  readonly components: Omit<InteractionEpisode['components'], 'recipeId'> & { readonly recipeId?: string | null; readonly agentRole?: string | null };
  readonly outcome: InteractionEpisode['outcome'];
  readonly startedAt: number;
  readonly strategy?: string;
  /** Causal grade of the comparison behind this run, when the caller has one. */
  readonly causalEvidence?: 'association' | 'controlled' | 'verified';
  readonly evidenceIds?: readonly string[];
  /** Surface identity and run identity for exactly-once learning. */
  readonly surfaceIdentity?: string;
  readonly runId?: string;
  readonly logicalRunId?: string;
  readonly parentExecutionId?: string | null;
  readonly parentEpisodeId?: string | null;
  readonly contextSnapshotId?: string | null;
  readonly verificationIndependent?: boolean;
  readonly research?: InteractionEpisode['research'];
  readonly swarm?: InteractionEpisode['swarm'];
  readonly rlm?: CompleteTurnRlmInput;
  readonly contextSources?: readonly { readonly sourceKind: ApniContextSourceKind; readonly tokens: number }[];
  readonly counterfactual?: CounterfactualInput;
  readonly toolOutcomes?: InteractionEpisode['toolOutcomes'];
}

export interface CompleteTurnResult {
  readonly episode: InteractionEpisode;
  readonly friction: readonly FrictionEvent[];
  readonly consolidated: boolean;
  readonly proposals: readonly AdaptationProposal[];
  readonly note: string;
}

export interface ApniEngineOptions {
  readonly store: MemoryApniStore;
  readonly now?: () => number;
  readonly seed?: number;
  /** Enable the learned (Thompson) meta-controller. Off by default. */
  readonly learnedController?: boolean;
  /** Typed adapter to the existing continual-learning engine. Optional. */
  readonly continual?: ContinualLearningPort | null;
}

/** Everything the Control Center reads. No fabricated numbers. */
export interface ApniOverview {
  readonly mode: ApniMode;
  readonly beliefs: { readonly total: number; readonly active: number; readonly candidate: number; readonly disputed: number; readonly explicit: number };
  readonly competenceCells: number;
  readonly relationships: { readonly total: number; readonly active: number; readonly associational: number; readonly verified: number };
  readonly episodes: number;
  readonly verifiedEpisodes: number;
  readonly proposals: { readonly candidate: number; readonly promoted: number; readonly rejected: number };
  readonly recipes: { readonly total: number; readonly active: number };
  readonly friction: number;
  readonly policies: number;
  readonly lastPolicyId: string | null;
  readonly note: string;
}

export interface UserIntelligenceView {
  readonly resolved: ReturnType<typeof resolvePreferences>;
  readonly beliefs: readonly PreferenceBelief[];
  readonly conflicts: ReturnType<typeof findConflicts>;
  readonly drift: readonly { readonly beliefId: string; readonly dimension: PreferenceDimension; readonly from: string; readonly to: string; readonly reason: string }[];
  readonly note: string;
}

export class ApniEngine {
  private readonly store: MemoryApniStore;
  private readonly clock: () => number;
  private readonly seed: number;
  private readonly learnedController: boolean;
  private readonly continual: ContinualLearningPort | null;
  private pendingContinual: Promise<unknown>[] = [];

  constructor(options: ApniEngineOptions) {
    this.store = options.store;
    this.clock = options.now ?? (() => Date.now());
    this.seed = options.seed ?? 1;
    this.learnedController = options.learnedController ?? false;
    this.continual = options.continual ?? null;
  }

  /** Wait for queued continual-learning work. Tests use this; runtime does not block on it. */
  async flushContinual(): Promise<void> {
    const pending = this.pendingContinual;
    this.pendingContinual = [];
    await Promise.allSettled(pending);
  }

  get controls(): ApniControlState {
    return this.store.controls;
  }

  get consent(): ApniConsent {
    return this.store.controls.consent;
  }

  get learningPolicy(): LearningPolicy {
    return this.store.learningPolicy;
  }

  // ── Controls ───────────────────────────────────────────────────────────

  setMode(mode: ApniMode, userId: string): ApniControlState {
    const at = this.clock();
    const next: ApniControlState = { ...this.store.controls, mode, updatedAt: at };
    this.store.setControls(next);
    this.log(userId, 'consent_changed', `APNI mode set to ${mode}`, 'Mode changes take effect on the next turn boundary; a running turn keeps its snapshot.', [], null, at);
    return next;
  }

  /**
   * Consent is per purpose. Disabling preference learning retracts the inferred
   * beliefs that purpose produced; explicit preferences stay because the user
   * stated them, and an explicit statement is not an inference to erase.
   */
  setConsent(userId: string, patch: Partial<ApniConsent>): ApniControlState {
    const at = this.clock();
    const consent: ApniConsent = { ...this.store.controls.consent, ...patch };
    const next: ApniControlState = { ...this.store.controls, consent, updatedAt: at };
    this.store.setControls(next);
    if (patch.preferenceLearning === false) {
      for (const belief of this.store.list('beliefs', userId)) {
        if (belief.origin === 'explicit') continue;
        this.store.put('beliefs', belief.id, retractBelief(belief, at, 'preference learning consent withdrawn'));
      }
    }
    if (patch.executionLearning === false) {
      for (const relationship of this.store.list('relationships', userId)) {
        if (relationship.status !== 'active') continue;
        this.store.put('relationships', relationship.id, { ...relationship, status: 'retracted', validUntil: at, lastEvaluatedAt: at });
      }
      // Inferred experiential lessons follow execution-learning consent; explicit corrections stay.
      for (const lesson of this.store.list('experiential', userId)) {
        if (lesson.status !== 'active' || lesson.kind === 'correction') continue;
        this.store.put('experiential', lesson.id, retireExperiential(lesson, at, 'execution learning consent withdrawn'));
      }
    }
    this.log(userId, 'consent_changed', 'Consent updated', `Changed: ${Object.keys(patch).join(', ') || 'nothing'}. Retracted inferences follow the change immediately.`, [], null, at);
    return next;
  }

  setDisabledDimensions(userId: string, dimensions: readonly PreferenceDimension[]): ApniControlState {
    const at = this.clock();
    const next: ApniControlState = { ...this.store.controls, disabledDimensions: [...new Set(dimensions)], updatedAt: at };
    this.store.setControls(next);
    this.log(userId, 'consent_changed', 'Preference categories disabled', dimensions.length === 0 ? 'All categories enabled.' : `Disabled: ${dimensions.join(', ')}`, [], null, at);
    return next;
  }

  setLearningPolicy(patch: Partial<LearningPolicy>, userId: string): LearningPolicy {
    const at = this.clock();
    const base = this.store.learningPolicy;
    const next: LearningPolicy = { ...base, ...patch, version: base.version + 1, id: `apni-learning/${base.version + 1}` };
    this.store.setLearningPolicy(next);
    this.log(userId, 'consent_changed', `Learning policy v${next.version}`, 'Learning rates are versioned so an experiment can be identified and rolled back.', [], null, at);
    return next;
  }

  resetPersonalization(userId: string): number {
    const at = this.clock();
    let removed = 0;
    for (const collection of ['beliefs', 'relationships', 'competence', 'episodes', 'feedback', 'friction', 'proposals', 'experiential', 'rlm', 'context', 'children'] as const) {
      removed += this.store.removeOwned(collection, userId);
    }
    this.log(userId, 'rolled_back', 'Personalization reset', `${removed} learned record(s) removed. Policy snapshots are kept for audit and marked retracted.`, [], null, at);
    for (const policy of this.store.list('policies', userId)) {
      if (policy.retractedAt === null) this.store.put('policies', policy.id, retractPolicy(policy, at));
    }
    return removed;
  }

  // ── Explicit user actions ──────────────────────────────────────────────

  setExplicitPreference(input: {
    readonly userId: string;
    readonly dimension: PreferenceDimension;
    readonly value: string;
    readonly scope?: BeliefScope;
    readonly quote?: string;
  }): PreferenceBelief {
    const at = this.clock();
    const scope = input.scope ?? GLOBAL_SCOPE;
    return this.applyEvidence(input.userId, input.dimension, {
      value: input.value,
      origin: 'explicit',
      weight: this.store.learningPolicy.rates.explicit_instruction,
      at,
      evidenceId: newId('evidence', `${input.userId}:${input.dimension}:${at}`),
      reason: input.quote ?? 'user set this preference directly',
      raw: input.value,
    }, scope);
  }

  correctPreference(beliefId: string, userId: string, value: string): PreferenceBelief | null {
    const belief = this.store.get('beliefs', beliefId);
    if (belief === null || belief.ownerId !== userId) return null;
    const at = this.clock();
    const updated = correctBelief(belief, value, at, this.store.learningPolicy, newId('evidence', `correction:${beliefId}`));
    const feedbackId = newId('feedback', `correction:${belief.id}`);
    this.store.put('beliefs', belief.id, updated);
    this.store.put('feedback', feedbackId, {
      id: feedbackId,
      ownerId: userId,
      episodeId: null,
      at,
      kind: 'explicit_correction',
      dimension: 'preference_alignment',
      authority: 0.95,
      payload: { preferenceDimension: belief.dimension, preferenceValue: value, rating: null, note: 'user corrected a learned preference' },
      targetIds: [belief.id],
      note: `Corrected ${belief.dimension} from ${belief.value} to ${value}.`,
    });
    this.log(userId, 'belief_updated', `Corrected ${belief.dimension}`, `${belief.value} → ${value} (was ${belief.origin}, confidence ${belief.confidence})`, [], null, at);
    return updated;
  }

  retractPreference(beliefId: string, userId: string, reason: string): PreferenceBelief | null {
    const belief = this.store.get('beliefs', beliefId);
    if (belief === null || belief.ownerId !== userId) return null;
    const at = this.clock();
    const retracted = retractBelief(belief, at, reason);
    this.store.put('beliefs', belief.id, retracted);
    this.log(userId, 'belief_retracted', `Retracted ${belief.dimension}`, reason, [], null, at);
    return retracted;
  }

  // ── Turn lifecycle ─────────────────────────────────────────────────────

  beginTurn(input: BeginTurnInput): BeginTurnResult {
    const at = this.clock();
    const notes: string[] = [];
    const context: TurnContext = {
      userId: input.userId,
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      projectId: input.projectId,
      missionId: input.missionId,
      surface: input.surface,
      stage: input.stage,
      taskType: input.taskType,
      complexity: input.complexity,
      prompt: input.prompt,
      modelId: input.modelId,
      providerId: input.providerId,
      profileId: input.profileId,
      at,
    };

    if (this.store.controls.mode !== 'off') {
      this.fastLearn(input, context, notes);
    }

    const beliefs = this.store.list('beliefs', input.userId);
    const resolution = resolvePreferences(
      { dimension: 'detail_level', scope: { taskType: input.taskType, projectId: input.projectId, interactionMode: input.surface, executionStage: input.stage }, at },
      beliefs,
      this.store.learningPolicy,
      this.store.controls.disabledDimensions,
    );
    const adapted = resolution.resolved.filter((entry) => entry.tier !== 'weak_inferred' && entry.tier !== 'default');
    const uncertainty = clamp01(1 - adapted.length / Math.max(1, Math.min(6, resolution.resolved.length + 1)));
    const episodes = this.store.list('episodes', input.userId);
    const episodesSince = this.episodesSinceConsolidation(input.userId);
    const pending = this.store.list('proposals', input.userId).filter((proposal) => proposal.status === 'candidate' || proposal.status === 'evaluating');
    const competence = this.store.list('competence', input.userId);
    const allBeliefs = this.store.list('beliefs', input.userId);
    const learningPolicy = this.store.learningPolicy;
    const mode = this.store.controls.mode;
    const consent = this.store.controls.consent;
    /*
     * Three typed adapters feed new information into the existing compiler:
     * context utility, RLM activation value and experiential lessons. Each is
     * advisory and gated by mode, consent and scope inside the compiler.
     */
    const contextAdvice = contextRetrievalRecommendation(this.store.list('context', input.userId), {
      context: { taskType: input.taskType, projectId: input.projectId },
      apniMode: mode,
      consent: consent.executionLearning && input.memoryConsent,
      now: at,
    });
    const externalChars = Math.max(0, input.externalChars ?? 0);
    const rlmFull = assessRlmActivation({
      goal: input.prompt,
      taskType: input.taskType,
      projectId: input.projectId,
      surface: input.surface,
      complexity: input.complexity,
      historyTokens: Math.max(0, input.historyTokens ?? Math.ceil(input.prompt.length / 4)),
      contextWindowTokens: input.contextWindowTokens ?? 32_768,
      externalChars,
      largestSourceChars: Math.min(externalChars, Math.max(0, input.largestSourceChars ?? externalChars)),
      sourceCount: Math.max(0, input.sourceCount ?? 0),
      independentRegions: Math.max(0, input.independentRegions ?? 0),
      subcallAvailable: input.rlmSubcallAvailable === true,
      requested: input.rlmRequested ?? 'auto',
      mode: input.surface === 'chat' ? 'chat' : 'agent',
      ...(input.rlmBaseThreshold !== undefined ? { baseThreshold: input.rlmBaseThreshold } : {}),
      apniMode: mode,
      executionLearningConsent: consent.executionLearning,
      outcomes: dedupeRlmOutcomes(this.store.list('rlm', input.userId)),
      competence,
    });
    const rlmRecommendation: RlmActivationRecommendation = rlmFull;
    const experiential = retrieveExperiential(this.store.list('experiential', input.userId), experientialQueryFor(context, input.availableTools));
    const recommendedTools = consent.executionLearning && input.availableTools.length > 0
      ? rankComponents(
        competence,
        { kind: 'tool', taskType: input.taskType, projectId: input.projectId, modelId: input.modelId },
        input.availableTools,
        { activationSamples: learningPolicy.activationSamples, costWeight: 0.03, latencyWeight: 0.02, now: at },
      )
        .filter((entry) => entry.estimate.samples >= learningPolicy.activationSamples && entry.estimate.lower > 0.55)
        .map((entry) => entry.componentId)
      : [];
    const skillCandidates = [...new Set(competence.filter((record) => record.componentKind === 'skill').map((record) => record.componentId))];
    const recommendedSkills = consent.executionLearning && skillCandidates.length > 0
      ? rankComponents(
        competence,
        { kind: 'skill', taskType: input.taskType, projectId: input.projectId, modelId: input.modelId },
        skillCandidates,
        { activationSamples: learningPolicy.activationSamples, now: at },
      )
        .filter((entry) => entry.estimate.samples >= learningPolicy.activationSamples && entry.estimate.lower > 0.55)
        .map((entry) => entry.componentId)
        .slice(0, 3)
      : [];
    const rlmBenefit = rlmRecommendation.mode === 'off'
      ? 0
      : rlmRecommendation.expectedQualityGain !== null
        ? clamp01(0.5 + rlmRecommendation.expectedQualityGain)
        : rlmRecommendation.mode === 'recommended'
          ? 0.65
          : 0.3;
    const metaContext = {
      ownerId: input.userId,
      mode,
      preferenceUncertainty: uncertainty,
      evidenceCount: episodes.filter((episode) => episode.taskType === input.taskType).length,
      decisionSensitivity: input.complexity === 'high' ? 0.8 : input.taskType === 'qa' ? 0.4 : 0.6,
      risk: input.authorizationCeiling === 'elevated' ? 0.5 : 0.25,
      episodesSinceConsolidation: episodesSince,
      pendingProposals: pending.length,
      prefersClarification: allBeliefs.some((belief) => belief.dimension === 'clarification_frequency' && belief.value === 'often' && belief.status === 'active'),
      budgetRemaining: 1,
      memoryConsent: input.memoryConsent,
      proactiveConsent: consent.proactive,
      rlmEligible: rlmRecommendation.mode !== 'off' && rlmBenefit >= 0.5,
      rlmBenefit,
      prefersAlternatives: allBeliefs.some((belief) => belief.dimension === 'explore_alternatives' && belief.value === 'always' && belief.status === 'active'),
      explorationConsent: consent.executionLearning,
      blocked: {
        EVALUATE: mode === 'shadow' ? 'shadow mode observes only' : undefined,
        CONSOLIDATE: consent.consolidation ? undefined : 'consolidation consent is off',
      },
    };
    const meta = this.learnedController
      ? selectMetaActionLearned({
        context: metaContext,
        bandit: this.banditFor(input.userId, at),
        policy: this.store.learningPolicy,
        seed: this.seed + episodes.length,
      })
      : selectMetaAction(metaContext);

    const constraints: CompileConstraints = {
      authorizationCeiling: input.authorizationCeiling,
      memoryConsent: input.memoryConsent,
      explicitInstructionCount: allBeliefs.filter((belief) => belief.origin === 'explicit' && belief.scope.taskType === null).length,
      baseMemoryBudgetChars: input.baseMemoryBudgetChars,
      availableTools: input.availableTools,
      baseProfileId: input.profileId,
      baseModelId: input.modelId,
      candidateModelIds: input.candidateModelIds,
    };

    const previous = this.latestPolicy(input.userId);
    const policy = compileBehaviourPolicy({
      context,
      mode,
      consent,
      disabledDimensions: this.store.controls.disabledDimensions,
      beliefs,
      relationships: this.store.list('relationships', input.userId),
      competence,
      recipes: this.store.list('recipes', input.userId),
      friction: this.store.list('friction', input.userId),
      learningPolicy: this.store.learningPolicy,
      constraints,
      version: this.store.nextPolicyVersion(),
      parentPolicyId: previous?.id ?? null,
      now: at,
      experiential,
      rlmRecommendation,
      contextRecommendation: contextAdvice,
      recommendedTools,
      recommendedSkills,
      metaAction: meta.action,
    });
    this.store.put('policies', policy.id, policy);
    this.log(input.userId, 'compiled', `Policy v${policy.version} compiled`, describePolicy(policy), policy.evidenceIds, policy.id, at);

    const suggestions = this.proactiveFor(input.userId, input.surface, at);
    if (suggestions.length > 0) {
      this.store.setControls(markSuggestionShown(this.store.controls, at));
      notes.push(`proactive: ${suggestions[0].title}`);
    }
    if (meta.action === 'CLARIFY') notes.push('meta-controller recommends one focused clarification before acting');
    if (meta.action === 'INVOKE_RLM') notes.push(`meta-controller recommends recursive context exploration: ${policy.intelligence.rlm.strategy}`);
    if (meta.action === 'EXPLORE') notes.push('meta-controller recommends offering a labelled alternative');
    if (policy.execution.withheldTools.length > 0) notes.push(`tools withheld by evidence: ${policy.execution.withheldTools.join(', ')}`);
    if (policy.intelligence.rlm.mode !== 'off') notes.push(`rlm ${policy.intelligence.rlm.mode} (${policy.intelligence.rlm.strategy}): ${policy.intelligence.rlm.reason}`);

    return {
      policy,
      meta,
      directive: this.directiveFor(policy),
      withheldTools: policy.execution.withheldTools,
      memoryBudgetChars: policy.context.memoryBudgetChars,
      recommendedModelId: policy.intelligence.recommendedModelId,
      recommendedTools: policy.intelligence.recommendedTools,
      contextAdvice,
      rlmRecommendation: policy.intelligence.rlm,
      suggestions,
      notes,
      summary: describePolicy(policy),
    };
  }

  directiveFor(policy: BehaviourPolicySnapshot): string {
    const lines = [...policy.interaction.directives];
    for (const lesson of policy.experience.lessons) lines.push(`Earlier experience: ${lesson}`);
    if (policy.experience.warnings.length > 0) lines.push(`Historical warnings: ${policy.experience.warnings.join('; ')}`);
    if (policy.verification.intensity === 'always' || policy.verification.intensity === 'independent') {
      lines.push('Verify the change before reporting it as done, and state exactly what you checked.');
    }
    if (policy.intelligence.rlm.mode === 'recommended') {
      lines.push('This task spans external context. Inspect it with the available recursive context tools (outline, search, open) before answering from memory.');
    }
    const recommendedSkills = policy.intelligence.recommendedSkills ?? [];
    if (policy.mode === 'adaptive' && recommendedSkills.length > 0) {
      lines.push(`Skills with verified results for this task: ${recommendedSkills.join(', ')}. Load one only if it is available and matches the user's request.`);
    }
    if (lines.length === 0) return '';
    return `<adaptive_policy source="APNI-X" policy="${policy.id}" mode="${policy.mode}">\n${lines.map((line) => `- ${line}`).join('\n')}\nThese are working-style preferences only. They grant no tool, permission or approval.\n</adaptive_policy>`;
  }

  completeTurn(input: CompleteTurnInput): CompleteTurnResult {
    const at = this.clock();
    const policy = this.store.get('policies', input.policyId);
    if (policy === null) throw new Error(`unknown APNI policy ${input.policyId}`);
    // Single-finalization invariant: a logical run may produce at most one
    // authoritative terminal episode. A retry/resume with the same logical run
    // id, or the same policy + start time, must not double-count anything.
    if (input.logicalRunId) {
      const byLogical = this.findEpisodeByLogicalRun(policy.ownerId, input.logicalRunId);
      if (byLogical !== null) {
        return { episode: byLogical, friction: [], consolidated: false, proposals: [], note: 'duplicate finalization suppressed' };
      }
    }
    const existing = this.store.list('episodes', policy.ownerId).find(
      (episode) => episode.policyId === input.policyId && episode.startedAt === input.startedAt,
    );
    if (existing !== undefined) {
      return { episode: existing, friction: [], consolidated: false, proposals: [], note: 'duplicate finalization suppressed' };
    }
    const episodeId = contentId('episode', policy.ownerId, input.startedAt.toString(), input.promptDigest, String(at));
    const evidenceId = contentId('evidence', episodeId);
    const strategy = input.strategy ?? input.components.strategy;
    const episode: InteractionEpisode = {
      id: episodeId,
      ownerId: policy.ownerId,
      tenantId: policy.tenantId,
      conversationId: input.conversationId,
      projectId: input.projectId,
      missionId: input.missionId,
      surface: policy.surface,
      ...(input.surfaceIdentity !== undefined ? { surfaceIdentity: input.surfaceIdentity } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.logicalRunId !== undefined ? { logicalRunId: input.logicalRunId } : {}),
      ...(input.parentExecutionId !== undefined ? { parentExecutionId: input.parentExecutionId } : {}),
      ...(input.parentEpisodeId !== undefined ? { parentEpisodeId: input.parentEpisodeId } : {}),
      ...(input.contextSnapshotId !== undefined ? { contextSnapshotId: input.contextSnapshotId } : {}),
      ...(input.verificationIndependent !== undefined ? { verificationIndependent: input.verificationIndependent } : {}),
      taskType: input.taskType,
      complexity: input.complexity,
      promptDigest: input.promptDigest,
      components: {
        modelId: input.components.modelId,
        providerId: input.components.providerId,
        profileId: input.components.profileId,
        skills: [...input.components.skills],
        tools: [...input.components.tools],
        strategy,
        recipeId: input.components.recipeId ?? policy.intelligence.recipeId,
        ...(input.components.agentRole !== undefined ? { agentRole: input.components.agentRole } : {}),
      },
      ...(input.research !== undefined ? { research: input.research } : {}),
      ...(input.swarm !== undefined ? { swarm: input.swarm } : {}),
      ...(input.toolOutcomes !== undefined ? { toolOutcomes: input.toolOutcomes.map((tool) => ({ ...tool })) } : {}),
      policyId: policy.id,
      policyVersion: policy.version,
      outcome: input.outcome,
      evidenceIds: [...(input.evidenceIds ?? []), evidenceId],
      startedAt: input.startedAt,
      endedAt: at,
    };
    this.store.put('episodes', episode.id, episode);
    this.log(episode.ownerId, 'episode_recorded', `Episode ${episode.id}`, `${episode.taskType} · ${strategy} · completed=${episode.outcome.completed} verified=${episode.outcome.verified}`, episode.evidenceIds, policy.id, at);

    this.recordFeedback(episode);
    this.updateCompetence(episode, evidenceId, at);
    this.updateRelationships(episode, evidenceId, at, input.causalEvidence ?? 'association');
    this.recordAppliedLessonFeedback(policy, episode, at);
    this.recordMetaBanditFeedback(policy, episode, at);
    this.recordExperiential(episode, at, input.counterfactual);
    this.recordContextEvidence(episode, evidenceId, at, input.contextSources);
    if (input.rlm !== undefined) this.recordRlmEvidence(episode, evidenceId, at, input.rlm);
    this.forwardContinual(episode, input.rlm);

    const friction = episode.ownerId.length === 0 ? [] : detectFriction({
      episode,
      policyId: policy.id,
      mismatchedPreferences: this.store.list('beliefs', episode.ownerId).filter((belief) => belief.status === 'active' && belief.origin !== 'explicit').slice(0, 3),
    });
    for (const event of friction) this.store.put('friction', event.id, event);
    if (friction.length > 0) {
      this.log(episode.ownerId, 'friction_detected', friction.map((event) => event.kind).join(', '), friction.map((event) => event.detail).join(' '), friction.map((event) => event.id), policy.id, at);
    }

    const since = this.episodesSinceConsolidation(episode.ownerId);
    let proposals: AdaptationProposal[] = [];
    let consolidated = false;
    if (this.store.controls.consent.consolidation && this.store.controls.mode !== 'off' && consolidationDue(since, this.store.learningPolicy)) {
      proposals = this.consolidateNow(episode.ownerId, false).created;
      consolidated = true;
    }

    const note = [
      `episode recorded`,
      friction.length > 0 ? `${friction.length} friction event(s)` : 'no friction event',
      consolidated ? 'consolidation ran' : `consolidation due in ${Math.max(0, this.store.learningPolicy.consolidationWindow - since)} episode(s)`,
      proposals.length > 0 ? `${proposals.length} new proposal(s)` : 'no new proposal',
    ].join('; ');
    return { episode, friction, consolidated, proposals, note };
  }

  /**
   * A later turn can prove the previous answer wrong. The cue is deliberately
   * narrow: an explicit correction phrase, the newest episode of the same
   * conversation, and at most one correction per episode. Silence is never a
   * correction, so this is never called without a matching sentence.
   *
   * The correction is a second, higher-authority observation on the same
   * components. Competence therefore receives one extra observation for a run
   * the user rejected, and the relations it produced are observed as failures.
   */
  noteCorrection(userId: string, conversationId: string, at = this.clock()): InteractionEpisode | null {
    if (!this.store.controls.consent.preferenceLearning) return null;
    const episodes = this.store.list('episodes', userId)
      .filter((episode) => episode.conversationId === conversationId);
    episodes.sort((left, right) => right.endedAt - left.endedAt);
    const latest = episodes[0] ?? null;
    if (latest === null || latest.outcome.userCorrected) return null;
    const corrected: InteractionEpisode = {
      ...latest,
      outcome: { ...latest.outcome, userCorrected: true, userAccepted: false },
    };
    this.store.put('episodes', corrected.id, corrected);
    const evidenceId = contentId('evidence', corrected.id, 'correction');
    this.recordFeedback(corrected);
    this.updateCompetence(corrected, evidenceId, at);
    this.updateRelationships(corrected, evidenceId, at, 'association');
    this.recordExperiential(corrected, at);
    this.forwardContinual(corrected, undefined);
    this.log(corrected.ownerId, 'correction_learned', 'User corrected the previous answer', `${corrected.taskType} · ${corrected.components.strategy}`, [evidenceId], corrected.policyId, at);
    return corrected;
  }

  /** Latest episode for a logical run, if any already reached a terminal state. */
  findEpisodeByLogicalRun(userId: string, logicalRunId: string): InteractionEpisode | null {
    return this.store.list('episodes', userId).find((episode) => episode.logicalRunId === logicalRunId) ?? null;
  }

  experientialLessons(userId: string): ExperientialLesson[] {
    return this.store.list('experiential', userId).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  rlmOutcomes(userId: string): RlmStrategyOutcome[] {
    return this.store.list('rlm', userId).sort((a, b) => b.createdAt - a.createdAt);
  }

  contextRecords(userId: string): ContextFeedbackRecord[] {
    return this.store.list('context', userId).sort((a, b) => b.at - a.at);
  }

  childOutcomes(userId: string): ChildAgentOutcome[] {
    return this.store.list('children', userId).sort((a, b) => b.at - a.at);
  }

  beliefs(userId: string): PreferenceBelief[] {
    return this.store.list('beliefs', userId);
  }

  /** Raw feedback/meta records for export; not a general read model. */
  auxiliaryRecords(collection: 'feedback' | 'meta', userId: string): readonly unknown[] {
    return this.store.list(collection, userId);
  }

  /** Withdraw one derived record: retract a lesson, or delete a context/RLM evidence row. */
  withdrawRecord(ownerId: string, kind: 'belief' | 'lesson' | 'context' | 'rlm', id: string): { readonly affected: boolean; readonly note: string } {
    const at = this.clock();
    if (kind === 'belief') {
      const belief = this.retractPreference(id, ownerId, 'withdrawn by user');
      return { affected: belief !== null, note: belief === null ? 'belief not found' : 'belief retracted; the next turn rebuilds its policy' };
    }
    if (kind === 'lesson') {
      const lesson = this.store.get('experiential', id);
      if (lesson === null || lesson.ownerId !== ownerId) return { affected: false, note: 'lesson not found' };
      this.store.put('experiential', lesson.id, retireExperiential(lesson, at, 'withdrawn by user'));
      return { affected: true, note: 'lesson retired; it will not be retrieved again' };
    }
    const collection = kind === 'context' ? 'context' : 'rlm';
    const record = this.store.get(collection, id);
    if (record === null || record.ownerId !== ownerId) return { affected: false, note: `${kind} record not found` };
    this.store.remove(collection, id);
    return { affected: true, note: `${kind} evidence record removed` };
  }

  /**
   * Record one child agent's outcome. Child outcomes update per-role strategy
   * and per-child component competence only; they never mark the parent task
   * as verified and never replace the parent episode.
   */
  recordChildAgentOutcome(input: ChildAgentInput): ChildAgentOutcome {
    const draft = draftChildOutcome(input);
    const existing = this.store.get('children', draft.id);
    if (existing !== null) return existing;
    this.store.put('children', draft.id, draft);
    if (this.store.controls.consent.executionLearning) {
      const observation = {
        at: draft.at,
        completed: draft.completed,
        verified: draft.independentlyVerified,
        verificationMethod: draft.independentlyVerified ? 'independent' : 'none',
        costUsd: draft.costUsd,
        latencyMs: draft.latencyMs,
        evidenceId: contentId('evidence', draft.id), 
        correctness: null,
      };
      const targets: { kind: CompetenceComponentKind; id: string }[] = [
        { kind: 'strategy', id: `delegate:${draft.role}:${draft.strategy}` },
        ...(draft.modelId ? [{ kind: 'model' as const, id: draft.modelId }] : []),
        ...draft.tools.map((tool) => ({ kind: 'tool' as const, id: tool })),
        ...draft.skills.map((skill) => ({ kind: 'skill' as const, id: skill })),
      ];
      for (const target of targets) {
        const conditions = {
          taskType: draft.taskType,
          projectId: draft.projectId,
          environment: 'swarm',
          modelId: draft.modelId,
        };
        const key = contentId('competence', input.ownerId, target.kind, target.id, draft.taskType, draft.projectId ?? '-', 'swarm', draft.modelId ?? '-');
        this.store.put('competence', key, recordCompetenceOutcome(
          this.store.get('competence', key),
          input.ownerId,
          target.kind,
          target.id,
          null,
          conditions,
          observation,
        ));
      }
    }
    this.log(input.ownerId, 'episode_recorded', `Child outcome ${draft.role}`, `${draft.taskType} · completed=${draft.completed} independentlyVerified=${draft.independentlyVerified}`, draft.evidenceIds, null, draft.at);
    return draft;
  }

  private recordAppliedLessonFeedback(policy: BehaviourPolicySnapshot, episode: InteractionEpisode, at: number): void {
    const lessonIds = policy.experience.lessonIds ?? [];
    if (lessonIds.length === 0 || !this.store.controls.consent.executionLearning) return;
    const lifecycle = episode.outcome.lifecycle ?? (episode.outcome.completed ? 'completed' : 'failed');
    if (lifecycle === 'interrupted' || lifecycle === 'partial' || lifecycle === 'unknown') return;
    const outcome = lifecycle === 'aborted'
      ? 'aborted'
      : episode.outcome.userCorrected || !episode.outcome.completed || lifecycle === 'failed'
        ? 'failure'
        : episode.outcome.verified
          ? 'verified_success'
          : 'unverified_success';
    for (const lessonId of lessonIds) {
      const lesson = this.store.get('experiential', lessonId);
      if (lesson === null || lesson.ownerId !== episode.ownerId || lesson.status !== 'active') continue;
      this.store.put('experiential', lesson.id, applyExperientialOutcome(lesson, outcome, at));
    }
  }

  private recordMetaBanditFeedback(policy: BehaviourPolicySnapshot, episode: InteractionEpisode, at: number): void {
    if (!this.learnedController || !policy.metaAction || !this.store.controls.consent.executionLearning) return;
    const reward = episode.outcome.userCorrected
      ? 0
      : episode.outcome.completed && episode.outcome.verified
        ? 1
        : episode.outcome.completed
          ? 0.55
          : 0.1;
    const key = banditKey(episode.ownerId, policy.metaAction);
    const existing = this.store.get('meta', key) ?? banditState(episode.ownerId, policy.metaAction, at);
    this.store.put('meta', key, updateBandit(existing, reward, at));
  }

  private recordExperiential(episode: InteractionEpisode, at: number, counterfactual?: CounterfactualInput): void {
    if (!this.store.controls.consent.executionLearning) return;
    const draft = draftExperiential(episode, counterfactual ? { counterfactual } : {});
    if (draft === null) return;
    const id = contentId('lesson', draft.signature);
    const existing = this.store.get('experiential', id);
    const applied = applyExperiential(existing, draft, this.store.learningPolicy, at);
    this.store.put('experiential', applied.lesson.id, applied.lesson);
    if (applied.lesson.status === 'active') {
      for (const rival of this.store.list('experiential', episode.ownerId)) {
        const reconciled = reconcileContradictingLesson(rival, applied.lesson, at);
        if (reconciled !== rival) this.store.put('experiential', reconciled.id, reconciled);
      }
    }
    if (applied.created || applied.promoted) {
      this.log(
        episode.ownerId,
        'belief_updated',
        applied.promoted ? `Experiential lesson active: ${draft.kind}` : `Experiential lesson candidate: ${draft.kind}`,
        `${draft.lesson.taskType} · ${draft.lesson.strategy} · confidence ${applied.lesson.confidence} · n=${applied.lesson.sampleCount}`,
        draft.lesson.evidenceIds.slice(-4),
        episode.policyId,
        at,
      );
    }
  }

  private recordContextEvidence(
    episode: InteractionEpisode,
    evidenceId: string,
    at: number,
    sources: readonly { readonly sourceKind: ApniContextSourceKind; readonly tokens: number }[] | undefined,
  ): void {
    if (!this.store.controls.consent.executionLearning || sources === undefined || sources.length === 0) return;
    const lifecycle = episode.outcome.lifecycle ?? (episode.outcome.completed ? 'completed' : 'failed');
    if (lifecycle === 'interrupted' || lifecycle === 'partial' || lifecycle === 'unknown') return;
    const outcomeKind: ContextFeedbackRecord['outcomeKind'] = lifecycle === 'aborted'
      ? 'aborted'
      : episode.outcome.verified && episode.outcome.completed
        ? 'verified_success'
        : episode.outcome.completed && lifecycle !== 'failed'
          ? 'unverified_success'
          : 'failure';
    for (const source of sources) {
      const record = recordContextFeedback({
        ownerId: episode.ownerId,
        policyId: episode.policyId,
        runId: episode.logicalRunId ?? episode.runId ?? episode.id,
        surface: episode.surface,
        taskType: episode.taskType,
        projectId: episode.projectId,
        sourceKind: source.sourceKind,
        tokens: source.tokens,
        outcomeKind,
        at,
        evidenceIds: [evidenceId],
      });
      this.store.put('context', record.id, record);
    }
  }

  private recordRlmEvidence(episode: InteractionEpisode, evidenceId: string, at: number, rlm: CompleteTurnRlmInput): void {
    if (!this.store.controls.consent.executionLearning) return;
    const lifecycle = episode.outcome.lifecycle ?? (episode.outcome.completed ? 'completed' : 'failed');
    if (lifecycle === 'interrupted' || lifecycle === 'partial' || lifecycle === 'unknown') return;
    const completion: RlmStrategyOutcome['completion'] = lifecycle === 'aborted'
      ? 'aborted'
      : episode.outcome.completed && lifecycle !== 'failed'
        ? 'completed'
        : 'failed';
    const outcome = draftRlmOutcome({
      ownerId: episode.ownerId,
      policyId: episode.policyId,
      runId: episode.logicalRunId ?? episode.runId ?? episode.id,
      surface: episode.surface,
      taskType: episode.taskType,
      projectId: episode.projectId,
      modelId: episode.components.modelId,
      contextSizeChars: rlm.contextSizeChars,
      sourceCount: rlm.sourceCount,
      independentRegions: rlm.independentRegions,
      strategy: rlm.strategy,
      depth: rlm.depth,
      recursiveOps: rlm.recursiveOps,
      modelCalls: rlm.modelCalls,
      toolCalls: rlm.toolCalls,
      evidenceCoverage: rlm.evidenceCoverage,
      outputQuality: rlm.outputQuality,
      verified: episode.outcome.verified && !episode.outcome.userCorrected,
      completion,
      failureMode: rlm.failureMode,
      costUsd: rlm.costUsd,
      latencyMs: episode.outcome.latencyMs,
      tokens: rlm.tokens,
      evidenceIds: [evidenceId],
      createdAt: episode.endedAt,
    });
    this.store.put('rlm', outcome.id, outcome);
    const strategyId = `rlm:${rlm.strategy}`;
    const key = contentId('competence', episode.ownerId, 'strategy', strategyId, episode.taskType, episode.projectId ?? '-', episode.surface, episode.components.modelId ?? '-');
    this.store.put('competence', key, recordCompetenceOutcome(
      this.store.get('competence', key),
      episode.ownerId,
      'strategy',
      strategyId,
      null,
      { taskType: episode.taskType, projectId: episode.projectId, environment: episode.surface, modelId: episode.components.modelId },
      {
        at,
        completed: episode.outcome.completed,
        verified: episode.outcome.verified,
        verificationMethod: episode.outcome.verificationMethod,
        costUsd: rlm.costUsd,
        latencyMs: episode.outcome.latencyMs,
        evidenceId,
        correctness: null,
      },
    ));
  }

  private forwardContinual(episode: InteractionEpisode, rlm: CompleteTurnRlmInput | undefined): void {
    if (this.continual === null || !this.store.controls.consent.executionLearning || !isLearnableEpisode(episode)) return;
    const surface: 'browser' | 'server' = (episode.surfaceIdentity ?? '').includes('browser') || episode.surface === 'chat' && (episode.surfaceIdentity ?? '') === 'browser-chat' ? 'browser' : 'server';
    const meta: ContinualCaptureMeta = {
      surface,
      ...(rlm !== undefined
        ? { rlm: { used: rlm.strategy !== 'direct', calls: rlm.toolCalls, modelCalls: rlm.modelCalls, tokens: rlm.tokens, costUsd: rlm.costUsd } }
        : {}),
    };
    const captured = this.continual.capture(episode, meta).catch((error: unknown) => {
      console.warn('[apni] continual capture failed:', error instanceof Error ? error.message : String(error));
      return null;
    });
    this.pendingContinual.push(captured);
    const window = this.store.learningPolicy.consolidationWindow;
    const count = this.store.list('episodes', episode.ownerId).length;
    // Slow learning runs only at a bounded episode boundary and never blocks the turn.
    if (this.store.controls.consent.consolidation && window > 0 && count % window === 0) {
      const slow = this.continual.slowLearn().catch((error: unknown) => {
        console.warn('[apni] continual slow learning failed:', error instanceof Error ? error.message : String(error));
        return null;
      });
      this.pendingContinual.push(slow);
    }
  }

  private fastLearn(input: BeginTurnInput, context: TurnContext, notes: string[]): void {
    if (!this.store.controls.consent.preferenceLearning) return;
    const at = context.at;
    const explicit = extractExplicitPreferences(input.prompt);
    for (const item of explicit) {
      // "Always" alone is not global: "always for architecture reviews" is
      // scoped by the very phrase that contains it.
      const globalWord = /\b(always|from now on|going forward|for all)\b/i.test(item.quote);
      const scopedPhrase = /\bfor (this|all|the) |\bfor \w+ (reviews?|tasks?|work|questions?|answers?|projects?)\b|\bin (this|all|the) /i.test(item.quote);
      const global = globalWord && !scopedPhrase;
      const scope = scopeForTurn({
        taskType: input.taskType,
        projectId: input.projectId,
        surface: input.surface,
        explicitGlobal: global,
      });
      this.applyEvidence(input.userId, item.dimension, {
        value: item.value,
        origin: 'explicit',
        weight: this.store.learningPolicy.rates.explicit_instruction * item.confidence,
        at,
        evidenceId: newId('evidence', `explicit:${input.userId}:${item.dimension}:${at}`),
        reason: 'explicit instruction parsed from the turn',
        raw: item.quote,
      }, scope);
      notes.push(`explicit preference recorded: ${item.dimension}=${item.value}`);
    }
    const implicit = observeImplicitSignals(input.prompt);
    for (const signal of implicit) {
      if (explicit.some((item) => item.dimension === signal.dimension)) continue;
      this.applyEvidence(input.userId, signal.dimension, {
        value: signal.value,
        origin: 'observed',
        weight: this.store.learningPolicy.rates.observed_pattern * signal.weight,
        at,
        evidenceId: newId('evidence', `implicit:${input.userId}:${signal.dimension}:${at}`),
        reason: 'observed request for a different working style',
        raw: signal.quote,
      }, scopeForTurn({ taskType: input.taskType, projectId: input.projectId, surface: input.surface, explicitGlobal: false }));
    }
  }

  private applyEvidence(userId: string, dimension: PreferenceDimension, evidence: BeliefEvidence, scope: BeliefScope): PreferenceBelief {
    const existing = this.store.list('beliefs', userId).find((belief) => belief.dimension === dimension
      && belief.scope.taskType === scope.taskType
      && belief.scope.projectId === scope.projectId
      && belief.scope.interactionMode === scope.interactionMode
      && belief.scope.executionStage === scope.executionStage) ?? null;
    const belief = existing === null
      ? newBelief(userId, dimension, scope, evidence, this.store.learningPolicy)
      : applyBeliefEvidence(existing, evidence, this.store.learningPolicy).belief;
    this.store.put('beliefs', belief.id, belief);
    this.store.put('feedback', contentId('feedback', evidence.evidenceId), {
      id: contentId('feedback', evidence.evidenceId),
      ownerId: userId,
      episodeId: null,
      at: evidence.at,
      kind: evidence.origin === 'explicit' ? 'explicit_instruction' : 'observed_pattern',
      dimension: 'preference_alignment',
      authority: evidence.origin === 'explicit' ? 1 : 0.45,
      payload: { preferenceDimension: dimension, preferenceValue: belief.value, rating: null, note: evidence.reason },
      targetIds: [belief.id],
      note: evidence.reason,
    });
    this.log(userId, 'belief_updated', `${evidence.origin} ${dimension}`, `${belief.value} (confidence ${belief.confidence}, n=${belief.sampleCount}, status ${belief.status})`, [evidence.evidenceId], null, evidence.at);
    return belief;
  }

  private recordFeedback(episode: InteractionEpisode): void {
    const base = {
      ownerId: episode.ownerId,
      episodeId: episode.id,
      at: episode.endedAt,
      targetIds: [episode.policyId],
    };
    if (episode.outcome.verified || episode.outcome.completed) {
      this.store.put('feedback', contentId('feedback', episode.id, 'outcome'), {
        ...base,
        id: contentId('feedback', episode.id, 'outcome'),
        kind: 'verified_outcome',
        dimension: 'task_correctness',
        authority: 0.7,
        payload: { preferenceDimension: null, preferenceValue: null, rating: null, note: `completed=${episode.outcome.completed} verified=${episode.outcome.verified}` },
        note: `Objective outcome via ${episode.outcome.verificationMethod}.`,
      });
    }
    if (episode.outcome.userCorrected) {
      this.store.put('feedback', contentId('feedback', episode.id, 'correction'), {
        ...base,
        id: contentId('feedback', episode.id, 'correction'),
        kind: 'explicit_correction',
        dimension: 'preference_alignment',
        authority: 0.95,
        payload: { preferenceDimension: null, preferenceValue: null, rating: null, note: 'user corrected the answer' },
        note: 'The user corrected this answer; this is not evidence that every component failed.',
      });
    }
    if (episode.outcome.userAccepted === true) {
      this.store.put('feedback', contentId('feedback', episode.id, 'accepted'), {
        ...base,
        id: contentId('feedback', episode.id, 'accepted'),
        kind: 'explicit_rating',
        dimension: 'experience',
        authority: 0.85,
        payload: { preferenceDimension: null, preferenceValue: null, rating: 1, note: 'explicit acceptance' },
        note: 'Explicit acceptance only; absence of a complaint is never recorded as acceptance.',
      });
    }
  }

  private updateCompetence(episode: InteractionEpisode, evidenceId: string, at: number): void {
    if (!this.store.controls.consent.executionLearning) return;
    const observation = {
      at,
      completed: episode.outcome.completed,
      verified: episode.outcome.verified,
      verificationMethod: episode.outcome.verificationMethod,
      costUsd: episode.outcome.costUsd,
      latencyMs: episode.outcome.latencyMs,
      evidenceId,
      correctness: episode.outcome.userAccepted === false || episode.outcome.userCorrected ? false : null,
    };
    const perTool = new Map<string, { observed: boolean; anySuccess: boolean; anyFailure: boolean; totalDuration: number; count: number }>();
    for (const toolOut of episode.toolOutcomes ?? []) {
      if (!toolOut.observed || toolOut.status === 'unobserved' || toolOut.status === 'cancelled') continue;
      const entry = perTool.get(toolOut.toolName) ?? { observed: true, anySuccess: false, anyFailure: false, totalDuration: 0, count: 0 };
      if (toolOut.status === 'success') entry.anySuccess = true;
      else entry.anyFailure = true;
      entry.totalDuration += Math.max(0, toolOut.durationMs ?? 0);
      entry.count += 1;
      perTool.set(toolOut.toolName, entry);
    }

    const targets: { kind: CompetenceComponentKind; id: string; version: string | null }[] = [];
    if (episode.components.modelId) targets.push({ kind: 'model', id: episode.components.modelId, version: null });
    if (episode.components.providerId) targets.push({ kind: 'provider', id: episode.components.providerId, version: null });
    if (episode.components.profileId) targets.push({ kind: 'profile', id: episode.components.profileId, version: null });
    targets.push({ kind: 'strategy', id: episode.components.strategy, version: null });
    for (const skill of episode.components.skills) targets.push({ kind: 'skill', id: skill, version: null });
    for (const tool of episode.components.tools) targets.push({ kind: 'tool', id: tool, version: null });
    if (episode.outcome.verificationMethod !== 'none') targets.push({ kind: 'verification', id: episode.outcome.verificationMethod, version: null });

    for (const target of targets) {
      const conditions = {
        taskType: episode.taskType,
        projectId: episode.projectId,
        environment: episode.surface,
        modelId: episode.components.modelId,
      };
      const toolObs = target.kind === 'tool' ? perTool.get(target.id) : undefined;
      const targetObservation = toolObs
        ? {
          ...observation,
          // Tool invocation status is directly observed independent of episode-level verification.
          completed: !toolObs.anyFailure,
          verified: !toolObs.anyFailure && toolObs.anySuccess,
          latencyMs: toolObs.totalDuration > 0 ? toolObs.totalDuration : observation.latencyMs,
          correctness: toolObs.anyFailure ? false : null,
        }
        : observation;
      const key = contentId('competence', episode.ownerId, target.kind, target.id, episode.taskType, episode.projectId ?? '-', episode.surface, episode.components.modelId ?? '-');
      const existing = this.store.get('competence', key);
      this.store.put('competence', key, recordCompetenceOutcome(
        existing,
        episode.ownerId,
        target.kind,
        target.id,
        target.version,
        conditions,
        targetObservation,
      ));
    }
  }

  private updateRelationships(episode: InteractionEpisode, evidenceId: string, at: number, causal: 'association' | 'controlled' | 'verified'): void {
    if (!this.store.controls.consent.executionLearning) return;
    // A corrected answer is a failure even when the run itself completed: the
    // run's own verification does not overrule the user.
    const success = episode.outcome.completed && episode.outcome.verified && !episode.outcome.userCorrected;
    const candidates = candidateRelationsForEpisode(episode);
    const scope: BeliefScope = { taskType: episode.taskType, projectId: episode.projectId, interactionMode: episode.surface, executionStage: null };
    for (const candidate of candidates) {
      const existing = this.store.list('relationships', episode.ownerId).find((relationship) => relationship.type === candidate.type
        && relationship.from.kind === candidate.from.kind
        && relationship.from.id === candidate.from.id
        && relationship.to.kind === candidate.to.kind
        && relationship.to.id === candidate.to.id
        && relationship.scope.taskType === scope.taskType
        && relationship.scope.projectId === scope.projectId
        && relationship.scope.interactionMode === scope.interactionMode) ?? null;
      const base = existing ?? newRelationship({
        ownerId: episode.ownerId,
        type: candidate.type,
        from: candidate.from,
        to: candidate.to,
        scope,
        at,
        evidenceId,
        causal,
      });
      const updated = observeRelationship(base, {
        at,
        success,
        weight: episode.outcome.verified ? 1 : 0.5,
        evidenceId,
        causal,
        reason: candidate.reason,
        activationSamples: this.store.learningPolicy.relationshipSamples,
      });
      this.store.put('relationships', updated.id, updated);
    }
  }

  // ── Consolidation and proposals ────────────────────────────────────────

  consolidate(userId: string): { proposals: readonly AdaptationProposal[]; recipes: readonly CapabilityRecipe[]; note: string } {
    const result = this.consolidateNow(userId, true);
    const existing = this.store.list('proposals', userId).filter((proposal) => proposal.status === 'candidate' || proposal.status === 'evaluating');
    const merged = [...result.created, ...existing].filter((proposal, index, all) => all.findIndex((item) => item.id === proposal.id) === index);
    return { proposals: merged, recipes: result.recipes, note: result.note };
  }

  private consolidateNow(userId: string, explicit: boolean): { created: AdaptationProposal[]; recipes: CapabilityRecipe[]; note: string } {
    const at = this.clock();
    const draftKeys = this.store.list('proposals', userId).map((proposal) => `${proposal.kind}:${proposal.target.beliefId ?? proposal.target.value ?? proposal.title}`);
    const slow = consolidate({
      ownerId: userId,
      beliefs: this.store.list('beliefs', userId),
      episodes: this.store.list('episodes', userId),
      now: at,
      policy: this.store.learningPolicy,
      existingProposalKeys: draftKeys,
    });
    const proposals = slow.proposals.map((draft) => this.persistProposal(userId, draft, at));

    const existingRecipes = this.store.list('recipes', userId);
    const drafts = recipeCandidatesFromEpisodes(userId, this.store.list('episodes', userId), at, this.store.learningPolicy);
    const recipes: CapabilityRecipe[] = [];
    for (const draft of drafts) {
      if (existingRecipes.some((recipe) => recipe.id === draft.recipe.id)) continue;
      this.store.put('recipes', draft.recipe.id, draft.recipe);
      recipes.push(draft.recipe);
      this.log(userId, 'proposal_created', `Recipe candidate ${draft.recipe.name}`, draft.reason, draft.recipe.evidenceIds, null, at);
    }

    const existingProposals = this.store.list('proposals', userId);
    for (const trend of frictionProposals(frictionTrends(this.store.list('friction', userId), at))) {
      if (existingProposals.some((proposal) => proposal.kind === 'interaction_policy' && proposal.target.value === trend.kind)) continue;
      const key = `friction:${trend.kind}`;
      const proposal = this.persistProposal(userId, {
        id: contentId('proposal', userId, key, String(at)),
        kind: 'interaction_policy',
        title: trend.title,
        hypothesis: `The same friction repeats across ${trend.affectedComponents.length || 'unidentified'} component(s).`,
        intervention: trend.intervention,
        target: { beliefId: null, relationshipId: null, recipeId: null, dimension: null, value: trend.kind },
        scope: GLOBAL_SCOPE,
        evidenceIds: trend.affectedComponents.map((component) => `component:${component}`),
        sampleCount: trend.evidenceCount,
        confidence: 0.5,
      }, at);
      proposals.push(proposal);
    }

    const note = [
      slow.note,
      recipes.length === 0 ? 'no new recipe' : `${recipes.length} recipe candidate(s)`,
      explicit ? 'consolidation requested by the user' : 'consolidation ran at the episode boundary',
    ].join('; ');
    return { created: proposals, recipes, note };
  }

  private persistProposal(userId: string, draft: ProposalDraft, at: number): AdaptationProposal {
    const proposal: AdaptationProposal = {
      id: draft.id,
      ownerId: userId,
      kind: draft.kind as ProposalKind,
      status: 'candidate',
      title: draft.title,
      hypothesis: draft.hypothesis,
      intervention: draft.intervention,
      rootCause: null,
      target: draft.target,
      scope: draft.scope,
      evidenceIds: draft.evidenceIds,
      sampleCount: draft.sampleCount,
      confidence: draft.confidence,
      createdAt: at,
      updatedAt: at,
      evaluations: [],
      decidedAt: null,
      decisionNote: null,
      appliedPolicyId: null,
    };
    this.store.put('proposals', proposal.id, proposal);
    this.log(userId, 'proposal_created', proposal.title, proposal.hypothesis, proposal.evidenceIds, null, at);
    return proposal;
  }

  evaluateProposal(id: string, userId: string, input: {
    readonly method: 'replay' | 'paired_comparison' | 'holdout' | 'rule_check' | 'human';
    readonly baselineScore: number;
    readonly candidateScore: number;
    readonly samples: number;
    readonly minimumSamples?: number;
    readonly minimumGain?: number;
  }): { proposal: AdaptationProposal; promote: boolean; reason: string } {
    const proposal = this.store.get('proposals', id);
    if (proposal === null || proposal.ownerId !== userId) throw new Error(`unknown proposal ${id}`);
    const at = this.clock();
    const result = evaluateProposal({
      method: input.method,
      baselineScore: input.baselineScore,
      candidateScore: input.candidateScore,
      samples: input.samples,
      at,
      minimumSamples: input.minimumSamples ?? 10,
      minimumGain: input.minimumGain ?? 0.05,
    });
    const updated: AdaptationProposal = {
      ...proposal,
      status: result.promote ? 'promoted' : proposal.status === 'candidate' ? 'evaluating' : proposal.status,
      evaluations: [...proposal.evaluations, result.evaluation].slice(-10),
      updatedAt: at,
      decidedAt: result.promote ? at : null,
      decisionNote: result.reason,
    };
    this.store.put('proposals', updated.id, updated);
    if (result.promote) this.applyProposalEffect(updated, at);
    return { proposal: updated, promote: result.promote, reason: result.reason };
  }

  promoteProposal(id: string, userId: string, note: string): AdaptationProposal {
    const proposal = this.store.get('proposals', id);
    if (proposal === null || proposal.ownerId !== userId) throw new Error(`unknown proposal ${id}`);
    const at = this.clock();
    const updated: AdaptationProposal = { ...proposal, status: 'promoted', decidedAt: at, decisionNote: note, updatedAt: at };
    this.store.put('proposals', updated.id, updated);
    this.applyProposalEffect(updated, at);
    return updated;
  }

  rejectProposal(id: string, userId: string, note: string): AdaptationProposal {
    const proposal = this.store.get('proposals', id);
    if (proposal === null || proposal.ownerId !== userId) throw new Error(`unknown proposal ${id}`);
    const at = this.clock();
    const updated: AdaptationProposal = { ...proposal, status: 'rejected', decidedAt: at, decisionNote: note, updatedAt: at };
    this.store.put('proposals', updated.id, updated);
    this.log(userId, 'proposal_rejected', proposal.title, note, proposal.evidenceIds, null, at);
    return updated;
  }

  private applyProposalEffect(proposal: AdaptationProposal, at: number): void {
    if (proposal.kind === 'preference_belief' && proposal.target.beliefId !== null) {
      const belief = this.store.get('beliefs', proposal.target.beliefId);
      if (belief !== null) {
        this.store.put('beliefs', belief.id, {
          ...belief,
          status: 'active',
          confidence: Math.max(belief.confidence, this.store.learningPolicy.runtimeConfidence),
          lastValidatedAt: at,
          updatedAt: at,
        });
      }
    }
    if (proposal.kind === 'recipe' && proposal.target.recipeId === null) {
      for (const recipe of this.store.list('recipes', proposal.ownerId)) {
        if (recipe.status !== 'candidate' || recipe.taskType !== proposal.scope.taskType) continue;
        this.store.put('recipes', recipe.id, transitionRecipe(recipe, 'evaluated', at, `promoted with proposal ${proposal.id}`));
      }
    }
    this.log(proposal.ownerId, 'proposal_promoted', proposal.title, proposal.decisionNote ?? 'promoted', proposal.evidenceIds, null, at);
  }

  // ── Rollback ───────────────────────────────────────────────────────────

  rollbackBelief(beliefId: string, userId: string): PreferenceBelief | null {
    const belief = this.store.get('beliefs', beliefId);
    if (belief === null || belief.ownerId !== userId || belief.history.length < 2) return null;
    const previous = belief.history[belief.history.length - 2];
    const at = this.clock();
    const rolled: PreferenceBelief = {
      ...belief,
      value: previous.value,
      confidence: previous.confidence,
      updatedAt: at,
      revision: belief.revision + 1,
      history: [...belief.history, {
        at,
        value: previous.value,
        confidence: previous.confidence,
        reason: `rollback to revision ${belief.revision - 1}`,
        evidenceIds: previous.evidenceIds,
        policyVersion: this.store.learningPolicy.version,
      }].slice(-30),
    };
    this.store.put('beliefs', belief.id, rolled);
    this.log(userId, 'rolled_back', `Rolled back ${belief.dimension}`, `${belief.value} → ${previous.value}`, [], null, at);
    return rolled;
  }

  /** Retract every policy created after `policyId`, restoring that one. */
  rollbackToPolicy(policyId: string, userId: string): BehaviourPolicySnapshot | null {
    const target = this.store.get('policies', policyId);
    if (target === null || target.ownerId !== userId) return null;
    const at = this.clock();
    let retracted = 0;
    for (const policy of this.store.list('policies', userId)) {
      if (policy.version <= target.version) continue;
      if (policy.retractedAt !== null) continue;
      this.store.put('policies', policy.id, retractPolicy(policy, at));
      retracted += 1;
    }
    this.log(userId, 'rolled_back', `Restored policy v${target.version}`, `${retracted} later policy snapshot(s) retracted. The target snapshot is unchanged.`, [], target.id, at);
    return target;
  }

  // ── Read models ────────────────────────────────────────────────────────

  overview(userId: string): ApniOverview {
    const beliefs = this.store.list('beliefs', userId);
    const relationships = this.store.list('relationships', userId);
    const episodes = this.store.list('episodes', userId);
    const proposals = this.store.list('proposals', userId);
    const recipes = this.store.list('recipes', userId);
    const policies = this.store.list('policies', userId);
    const latest = latestActivePolicy(policies);
    const verifiedEpisodes = episodes.filter((episode) => episode.outcome.verified).length;
    return {
      mode: this.store.controls.mode,
      beliefs: {
        total: beliefs.length,
        active: beliefs.filter((belief) => belief.status === 'active').length,
        candidate: beliefs.filter((belief) => belief.status === 'candidate').length,
        disputed: beliefs.filter((belief) => belief.status === 'disputed').length,
        explicit: beliefs.filter((belief) => belief.origin === 'explicit').length,
      },
      competenceCells: this.store.list('competence', userId).length,
      relationships: {
        total: relationships.length,
        active: relationships.filter((relationship) => relationship.status === 'active').length,
        associational: relationships.filter((relationship) => relationship.causal === 'association').length,
        verified: relationships.filter((relationship) => relationship.causal === 'verified').length,
      },
      episodes: episodes.length,
      verifiedEpisodes,
      proposals: {
        candidate: proposals.filter((proposal) => proposal.status === 'candidate' || proposal.status === 'evaluating').length,
        promoted: proposals.filter((proposal) => proposal.status === 'promoted').length,
        rejected: proposals.filter((proposal) => proposal.status === 'rejected').length,
      },
      recipes: { total: recipes.length, active: recipes.filter((recipe) => recipe.status === 'active').length },
      friction: this.store.list('friction', userId).length,
      policies: policies.length,
      lastPolicyId: latest?.id ?? null,
      note: episodes.length === 0
        ? 'No completed turns yet. APNI learns only from real runs, so every panel stays empty until then.'
        : `${episodes.length} episode(s) recorded; ${verifiedEpisodes} verified.`,
    };
  }

  userIntelligence(userId: string): UserIntelligenceView {
    const at = this.clock();
    const beliefs = this.store.list('beliefs', userId);
    const feedback = this.store.list('feedback', userId);
    const globalQuery = { dimension: 'detail_level' as const, scope: GLOBAL_SCOPE, at };
    const resolved = resolvePreferences(globalQuery, beliefs, this.store.learningPolicy, this.store.controls.disabledDimensions);
    const drift: { beliefId: string; dimension: PreferenceDimension; from: string; to: string; reason: string }[] = [];
    for (const belief of beliefs) {
      if (belief.origin === 'explicit') continue;
      const observations = extractDriftObservations(belief, feedback);
      const signal = detectDrift(belief, observations, at, this.store.learningPolicy);
      if (signal.drifted) drift.push({ beliefId: belief.id, dimension: belief.dimension, from: signal.from, to: signal.to, reason: signal.reason });
    }
    return {
      resolved,
      beliefs,
      conflicts: findConflicts(beliefs),
      drift,
      note: beliefs.length === 0
        ? 'No preference beliefs yet. State a preference or complete a few turns.'
        : 'Beliefs are contextual: each one declares the task, project, mode and stage it applies to.',
    };
  }

  /**
   * Rank swarm/delegation specialist roles for a task using empirical child
   * outcomes and independent verification rates. Never grants authority.
   */
  rankDelegationRoles(
    userId: string,
    taskType: ApniTaskType,
    projectId: string | null = null,
    candidateRoles?: readonly string[],
  ): { readonly role: string; readonly samples: number; readonly verifiedRate: number; readonly lowerBound: number; readonly meanCostUsd: number | null; readonly meanLatencyMs: number | null; readonly note: string }[] {
    const children = this.store.list('children', userId).filter((child) => child.taskType === taskType
      && (projectId === null || child.projectId === projectId));
    const roles = [...new Set([...(candidateRoles ?? []), ...children.map((child) => child.role)])];
    const ranking = rankComponents(
      this.store.list('competence', userId),
      { kind: 'strategy', taskType, projectId },
      roles.map((role) => `delegate:${role}:swarm_child`),
      { activationSamples: this.store.learningPolicy.activationSamples, now: this.clock() },
    );
    return roles.map((role) => {
      const subset = children.filter((child) => child.role === role);
      const verified = subset.filter((child) => child.completed && child.independentlyVerified).length;
      const cell = ranking.find((entry) => entry.componentId === `delegate:${role}:swarm_child`);
      return {
        role,
        samples: subset.length,
        verifiedRate: subset.length === 0 ? 0 : round(verified / subset.length),
        lowerBound: cell ? cell.estimate.lower : 0,
        meanCostUsd: subset.length === 0 ? null : round(subset.reduce((sum, child) => sum + child.costUsd, 0) / subset.length, 6),
        meanLatencyMs: subset.length === 0 ? null : Math.round(subset.reduce((sum, child) => sum + child.latencyMs, 0) / subset.length),
        note: subset.length === 0
          ? 'No child delegation outcomes recorded yet for this role.'
          : `${verified}/${subset.length} independently verified child run(s).`,
      };
    }).sort((a, b) => b.lowerBound - a.lowerBound || b.verifiedRate - a.verifiedRate || a.role.localeCompare(b.role));
  }

  /**
   * Measured health snapshot of APNI-X's closed loops and calibration. Zero
   * fabricated scores: every rate is null when no relevant evidence exists.
   */
  healthReport(userId: string): {
    readonly loopClosure: {
      readonly lessonsApplied: number;
      readonly lessonsHelped: number;
      readonly lessonsHurt: number;
      readonly lessonEffectiveness: number | null;
      readonly metaBanditTrials: number;
    };
    readonly verifier: ReturnType<typeof verificationReliability>;
    readonly staleBeliefs: number;
    readonly disputedBeliefs: number;
    readonly verifiedRelationships: number;
    readonly activeRecipes: number;
    readonly note: string;
  } {
    const at = this.clock();
    const lessons = this.store.list('experiential', userId);
    const lessonsApplied = lessons.reduce((sum, lesson) => sum + lesson.appliedCount, 0);
    const lessonsHelped = lessons.reduce((sum, lesson) => sum + lesson.helpedCount, 0);
    const lessonsHurt = lessons.reduce((sum, lesson) => sum + lesson.hurtCount, 0);
    const judgedLessons = lessonsHelped + lessonsHurt;
    const metaTrials = this.store.list('meta', userId).reduce((sum, entry) => sum + entry.trials, 0);
    const verifierMerged = this.store.list('competence', userId)
      .filter((record) => record.componentKind === 'verification')
      .reduce((acc, record) => ({
        checked: acc.checked + record.verification.checked,
        falseAcceptances: acc.falseAcceptances + record.verification.falseAcceptances,
        falseRejections: acc.falseRejections + record.verification.falseRejections,
      }), { checked: 0, falseAcceptances: 0, falseRejections: 0 });
    const beliefs = this.store.list('beliefs', userId);
    const staleMs = this.store.learningPolicy.beliefHalfLifeDays * 86_400_000;
    const staleBeliefs = beliefs.filter((belief) => belief.origin !== 'explicit' && belief.status === 'active' && at - belief.updatedAt > staleMs).length;
    const disputedBeliefs = beliefs.filter((belief) => belief.status === 'disputed').length;
    const verifiedRelationships = this.store.list('relationships', userId).filter((rel) => rel.causal === 'verified').length;
    const activeRecipes = this.store.list('recipes', userId).filter((recipe) => recipe.status === 'active').length;
    return {
      loopClosure: {
        lessonsApplied,
        lessonsHelped,
        lessonsHurt,
        lessonEffectiveness: judgedLessons === 0 ? null : round(lessonsHelped / judgedLessons),
        metaBanditTrials: metaTrials,
      },
      verifier: verificationReliability(verifierMerged),
      staleBeliefs,
      disputedBeliefs,
      verifiedRelationships,
      activeRecipes,
      note: 'Measured directly from retained APNI records; null means insufficient judged evidence.',
    };
  }

  latestPolicy(userId: string): BehaviourPolicySnapshot | null {
    return latestActivePolicy(this.store.list('policies', userId));
  }

  policies(userId: string): BehaviourPolicySnapshot[] {
    return this.store.list('policies', userId).sort((a, b) => b.version - a.version);
  }

  timeline(userId: string, limit = 60): PolicyHistoryEntry[] {
    return this.store.journalFor(userId, limit).slice().reverse();
  }

  relationships(userId: string): SynapticRelationship[] {
    return this.store.list('relationships', userId).sort((a, b) => b.lastEvaluatedAt - a.lastEvaluatedAt);
  }

  competence(userId: string): CompetenceRecord[] {
    return this.store.list('competence', userId).sort((a, b) => b.observations - a.observations);
  }

  episodes(userId: string): InteractionEpisode[] {
    return this.store.list('episodes', userId).sort((a, b) => b.endedAt - a.endedAt);
  }

  proposals(userId: string): AdaptationProposal[] {
    return this.store.list('proposals', userId).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  proposalCount(userId: string): number {
    return this.store.list('proposals', userId).length;
  }

  friction(userId: string): { events: FrictionEvent[]; trends: ReturnType<typeof frictionTrends>; proposals: ReturnType<typeof frictionProposals> } {
    const at = this.clock();
    const events = this.store.list('friction', userId).sort((a, b) => b.at - a.at);
    const trends = frictionTrends(events, at);
    return { events, trends, proposals: frictionProposals(trends) };
  }

  recipes(userId: string): CapabilityRecipe[] {
    return this.store.list('recipes', userId).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  promoteRecipe(id: string, userId: string, evaluation: { samples: number; successes: number; failures: number }): CapabilityRecipe {
    const recipe = this.store.get('recipes', id);
    if (recipe === null || recipe.ownerId !== userId) throw new Error(`unknown recipe ${id}`);
    const at = this.clock();
    const result = evaluateRecipe(recipe, {
      ...evaluation,
      minimumSamples: this.store.learningPolicy.relationshipSamples,
      minimumSuccessRate: 0.7,
    }, at);
    this.store.put('recipes', recipe.id, result.recipe);
    this.log(userId, result.promoted ? 'proposal_promoted' : 'proposal_rejected', `Recipe ${recipe.name}`, result.reason, recipe.evidenceIds, null, at);
    return result.recipe;
  }

  proactiveFor(userId: string, surface: InteractionSurface, at = this.clock()): ProactiveSuggestion[] {
    const result = admitSuggestions({
      ownerId: userId,
      now: at,
      consent: this.store.controls.consent,
      controls: this.store.controls,
      recipes: this.store.list('recipes', userId),
      trends: frictionTrends(this.store.list('friction', userId), at),
      episodes: this.store.list('episodes', userId),
      surface,
    });
    return [...result.admitted];
  }

  dismissSuggestion(userId: string, id: string): ApniControlState {
    const next = dismissSuggestion(this.store.controls, id, this.clock());
    this.store.setControls(next);
    this.log(userId, 'consent_changed', 'Suggestion dismissed', `Suggestion ${id} will not be shown again.`, [], null, this.clock());
    return next;
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private banditFor(userId: string, at: number): MetaBanditState[] {
    const states: MetaBanditState[] = [];
    for (const action of COGNITIVE_ACTIONS) {
      const stored = this.store.get('meta', banditKey(userId, action));
      states.push(stored ?? banditState(userId, action, at));
    }
    return states;
  }

  /** Record a real outcome for a meta action, which is how the bandit learns. */
  recordMetaOutcome(userId: string, action: MetaDecision['action'], reward: number): void {
    const at = this.clock();
    const key = banditKey(userId, action);
    const existing = this.store.get('meta', key) ?? banditState(userId, action, at);
    this.store.put('meta', key, updateBandit(existing, reward, at));
  }

  /** The actions the controller would consider, for the Control Center. */
  metaPreview(userId: string, uncertainty = 0.6, risk = 0.25): ReturnType<typeof evaluateActions> {
    const episodes = this.store.list('episodes', userId);
    const proposals = this.store.list('proposals', userId);
    return evaluateActions({
      ownerId: userId,
      mode: this.store.controls.mode,
      preferenceUncertainty: uncertainty,
      evidenceCount: episodes.length,
      decisionSensitivity: 0.6,
      risk,
      episodesSinceConsolidation: countEpisodesSinceConsolidation(episodes, proposals),
      pendingProposals: proposals.filter((proposal) => proposal.status === 'candidate').length,
      prefersClarification: false,
      budgetRemaining: 1,
      memoryConsent: this.store.controls.consent.preferenceLearning,
      proactiveConsent: this.store.controls.consent.proactive,
      rlmEligible: false,
      rlmBenefit: 0,
      prefersAlternatives: false,
      explorationConsent: this.store.controls.consent.executionLearning,
      blocked: {},
    });
  }

  episodesSinceConsolidation(userId: string): number {
    return countEpisodesSinceConsolidation(
      this.store.list('episodes', userId),
      this.store.list('proposals', userId),
    );
  }

  private log(
    ownerId: string,
    kind: PolicyHistoryEntry['kind'],
    summary: string,
    detail: string,
    evidenceIds: readonly string[],
    policyId: string | null,
    at: number,
  ): void {
    this.store.journal({
      id: newId('history', `${ownerId}:${kind}:${at}`),
      ownerId,
      at,
      kind,
      summary,
      detail,
      evidenceIds,
      policyId,
    });
  }
}

function latestActivePolicy(policies: readonly BehaviourPolicySnapshot[]): BehaviourPolicySnapshot | null {
  let latest: BehaviourPolicySnapshot | null = null;
  for (const policy of policies) {
    if (policy.retractedAt !== null) continue;
    if (!latest || policy.version > latest.version) latest = policy;
  }
  return latest;
}

function countEpisodesSinceConsolidation(
  episodes: readonly InteractionEpisode[],
  proposals: readonly AdaptationProposal[],
): number {
  let lastCreatedAt = -Infinity;
  for (const proposal of proposals) {
    if (proposal.kind === 'capability_gap') continue;
    if (proposal.createdAt > lastCreatedAt) lastCreatedAt = proposal.createdAt;
  }
  if (lastCreatedAt === -Infinity) return episodes.length;
  let count = 0;
  for (const episode of episodes) {
    if (episode.endedAt > lastCreatedAt) count += 1;
  }
  return count;
}

/** Exported for tests and the evaluation harness. */
export const APNI_DEFAULT_POLICY = DEFAULT_LEARNING_POLICY;

/** A belief applies to this scope exactly. */
export function beliefApplies(belief: PreferenceBelief, scope: BeliefScope): boolean {
  return matchScope(belief.scope, scope) !== null;
}

/** Canonical token for a dimension, exported so the UI can validate input. */
export function canonicalPreference(dimension: PreferenceDimension, value: string): string | null {
  return normalizePreferenceValue(dimension, value);
}

/** Round helper re-exported for the Control Center's read-only formatting. */
export const formatRatio = (value: number): string => `${round(clamp01(value) * 100)}%`;
