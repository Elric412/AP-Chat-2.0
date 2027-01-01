/**
 * APNI-X integration and ablation harness.
 *
 * Deterministic simulated workloads exercise the real APNI engine, its RLM and
 * context adapters, experiential memory, continual-learning bridge, child
 * outcomes and the RSI hypothesis bridge. No LLM provider is called: execution
 * results are scripted per step, while every adaptive decision under test is
 * read from the engine's actual compiled policy and recorded state.
 *
 * Configurations differ only by which integration is enabled. Each ablation
 * removes one integration from the full configuration. All numbers are
 * produced from these runs; none are hard-coded.
 */

import { ApniEngine, type BeginTurnResult, type CompleteTurnRlmInput } from './engine';
import { MemoryApniStore } from './store';
import { STATIC_DEFAULTS } from './compile';
import { createContinualLearningBridge } from './continual';
import { proposeImprovements } from './rsi-bridge';
import { MemoryIntelligenceStore } from '../intelligence/store';
import type {
  ApniContextSourceKind,
  ApniTaskType,
  FrictionKind,
  InteractionSurface,
  RlmStrategy,
} from './types';

export interface AblationFeatures {
  readonly policy: boolean;
  readonly feedback: boolean;
  readonly competenceRouting: boolean;
  readonly experiential: boolean;
  readonly contextAdaptation: boolean;
  readonly continual: boolean;
  readonly rlm: boolean;
  readonly crossAgent: boolean;
  readonly rsi: boolean;
}

const ALL_ON: AblationFeatures = Object.freeze({
  policy: true,
  feedback: true,
  competenceRouting: true,
  experiential: true,
  contextAdaptation: true,
  continual: true,
  rlm: true,
  crossAgent: true,
  rsi: true,
});

const BASELINE: AblationFeatures = Object.freeze({
  policy: false,
  feedback: false,
  competenceRouting: false,
  experiential: false,
  contextAdaptation: false,
  continual: false,
  rlm: false,
  crossAgent: false,
  rsi: false,
});

export interface AblationConfiguration {
  readonly name: string;
  readonly label: string;
  readonly features: AblationFeatures;
}

function config(name: string, label: string, patch: Partial<AblationFeatures>): AblationConfiguration {
  return { name, label, features: Object.freeze({ ...BASELINE, ...patch }) };
}

export const CONFIGURATIONS: readonly AblationConfiguration[] = Object.freeze([
  config('baseline_no_apni', 'Baseline without APNI', {}),
  config('apni_current', 'APNI core policy only', { policy: true }),
  config('apni_continual', 'APNI + Continual Learning', { policy: true, continual: true }),
  config('apni_memory_context', 'APNI + Memory and Context Intelligence', { policy: true, contextAdaptation: true }),
  config('apni_rlm', 'APNI + RLM', { policy: true, rlm: true }),
  config('apni_intelligence_os', 'APNI + Intelligence OS', { policy: true, continual: true, crossAgent: true, rsi: true }),
  { name: 'apni_full', label: 'Full integrated APNI-X', features: ALL_ON },
]);

function without(feature: keyof AblationFeatures): AblationConfiguration {
  return { name: `without_${feature}`, label: `Full minus ${feature}`, features: Object.freeze({ ...ALL_ON, [feature]: false }) };
}

export const ABLATION_CONFIGURATIONS: readonly AblationConfiguration[] = Object.freeze([
  without('continual'),
  without('contextAdaptation'),
  without('rlm'),
  without('competenceRouting'),
  without('experiential'),
  without('crossAgent'),
  without('feedback'),
  without('rsi'),
]);

interface StepRlm {
  readonly strategy: RlmStrategy;
  readonly recursiveOps: number;
  readonly modelCalls: number;
  readonly costUsd: number;
  readonly tokens: number;
  readonly verified: boolean;
  readonly completion: 'completed' | 'failed' | 'aborted';
}

interface ScriptedChild {
  readonly role: string;
  readonly verified: boolean;
  readonly completed: boolean;
}

export interface AblationStep {
  readonly label: string;
  readonly prompt: string;
  readonly taskType: ApniTaskType;
  readonly projectId: string | null;
  readonly complexity: 'low' | 'medium' | 'high';
  readonly surface?: InteractionSurface;
  readonly strategy?: string;
  readonly externalChars?: number;
  readonly contextWindowTokens?: number;
  readonly sourceCount?: number;
  readonly independentRegions?: number;
  readonly sources?: readonly ApniContextSourceKind[];
  readonly requireContextOrder?: boolean;
  readonly requireRecommendedRlm?: boolean;
  readonly forbidRlm?: boolean;
  readonly needsTool?: string;
  readonly needsLesson?: boolean;
  readonly scriptedVerified?: boolean;
  readonly scriptedCompleted?: boolean;
  readonly failureKinds?: readonly FrictionKind[];
  readonly correction?: string;
  readonly userCorrected?: boolean;
  readonly usedTools?: readonly string[];
  readonly expectPreference?: string | null;
  readonly rlmOutcome?: StepRlm;
  readonly childAgents?: readonly ScriptedChild[];
  readonly research?: boolean;
  readonly swarm?: boolean;
  readonly generalization?: boolean;
  readonly control?: boolean;
  readonly baseTokens?: number;
  readonly baseCostUsd?: number;
  readonly baseLatencyMs?: number;
}

export interface AblationScenario {
  readonly name: string;
  readonly description: string;
  readonly steps: readonly AblationStep[];
}

const baseStep: Omit<AblationStep, 'label' | 'prompt' | 'taskType'> = {
  projectId: null,
  complexity: 'medium',
  surface: 'agent',
  strategy: 'plan_and_execute',
  expectPreference: null,
};

function step(label: string, prompt: string, taskType: ApniTaskType, patch: Partial<AblationStep>): AblationStep {
  return { ...baseStep, label, prompt, taskType, ...patch };
}

const rlmDirectFail: StepRlm = { strategy: 'direct', recursiveOps: 0, modelCalls: 0, costUsd: 0.002, tokens: 1500, verified: false, completion: 'completed' };
const rlmHierSuccess: StepRlm = { strategy: 'hierarchical', recursiveOps: 3, modelCalls: 3, costUsd: 0.012, tokens: 9000, verified: true, completion: 'completed' };

function codingFailures(count: number, prompt: string): AblationStep[] {
  return Array.from({ length: count }, (_, index) => step(
    `failure-${index + 1}`,
    `${prompt} attempt ${index + 1}`,
    'implement',
    { scriptedVerified: false, scriptedCompleted: true, failureKinds: ['strategy_problem'], usedTools: ['run_tests'], baseTokens: 900 },
  ));
}

export const ABLATION_SCENARIOS: readonly AblationScenario[] = Object.freeze([
  {
    name: 'repeated_coding_task',
    description: 'A repeated coding task with prior failure history; after the failure lesson is active the next attempt follows it.',
    steps: [
      ...codingFailures(2, 'Refactor the billing module'),
      step('with-lesson-1', 'Refactor the billing module with the learned prevention', 'implement', { needsLesson: true, usedTools: ['write_file', 'run_tests'] }),
      step('with-lesson-2', 'Refactor the invoice module with the learned prevention', 'implement', { needsLesson: true, usedTools: ['write_file', 'run_tests'] }),
    ],
  },
  {
    name: 'extensive_documentation',
    description: 'A project with extensive documentation: noisy memory and a useful project-brain source teach source priority.',
    steps: [
      step('noise-1', 'Summarise the architecture docs', 'docs', { sources: ['memory'], scriptedVerified: false, scriptedCompleted: false, failureKinds: ['context_failure'] }),
      step('noise-2', 'Summarise the deployment docs', 'docs', { sources: ['memory'], scriptedVerified: false, scriptedCompleted: false, failureKinds: ['context_failure'] }),
      step('noise-3', 'Summarise the testing docs', 'docs', { sources: ['memory'], scriptedVerified: false, scriptedCompleted: false, failureKinds: ['context_failure'] }),
      step('signal-1', 'Explain the cache layer', 'docs', { sources: ['project_brain'], scriptedVerified: true }),
      step('signal-2', 'Explain the queue layer', 'docs', { sources: ['project_brain'], scriptedVerified: true }),
      step('signal-3', 'Explain the storage layer', 'docs', { sources: ['project_brain'], scriptedVerified: true }),
      step('ordered', 'Explain the retry layer using the curated project notes', 'docs', { sources: ['project_brain', 'memory'], requireContextOrder: true, scriptedVerified: true }),
    ],
  },
  {
    name: 'user_correction',
    description: 'A user correction should influence future responses and create a correction lesson.',
    steps: [
      step('initial', 'Always give detailed explanations for architecture reviews. Design the queue.', 'architect', { expectPreference: 'detailed' }),
      step('corrected', 'Actually that is wrong. From now on be concise for architecture reviews. Redo the queue.', 'architect', { correction: 'Actually that is wrong. From now on be concise for architecture reviews.', expectPreference: 'concise' }),
      step('after', 'Review the scheduler design.', 'architect', { expectPreference: 'concise' }),
      step('after-2', 'Review the cache design.', 'architect', { expectPreference: 'concise' }),
    ],
  },
  {
    name: 'new_project_isolation',
    description: 'A new project must not inherit another project\'s preference.',
    steps: [
      step('learn-p1', 'Always give detailed explanations for architecture reviews in this project.', 'architect', { projectId: 'p1', expectPreference: 'detailed' }),
      step('p1-turn', 'Review the p1 event bus.', 'architect', { projectId: 'p1', expectPreference: 'detailed' }),
      step('p2-turn', 'Review the p2 event bus.', 'architect', { projectId: 'p2', expectPreference: null, control: true, generalization: true }),
    ],
  },
  {
    name: 'complex_task_rlm',
    description: 'A complex multi-document task needs learned RLM activation; a simple task must stay direct.',
    steps: [
      ...Array.from({ length: 5 }, (_, index) => step(`direct-fail-${index + 1}`, `Direct attempt ${index + 1} on the audit corpus`, 'research', { rlmOutcome: rlmDirectFail, scriptedVerified: false, scriptedCompleted: true, usedTools: [] })),
      ...Array.from({ length: 5 }, (_, index) => step(`recursive-ok-${index + 1}`, `Recursive attempt ${index + 1} on the audit corpus`, 'research', { rlmOutcome: rlmHierSuccess, scriptedVerified: true, usedTools: ['rlm_outline', 'rlm_search'] })),
      step('complex-doc', 'Inspect the entire 200 page compliance corpus and reconcile every cross-document obligation', 'research', {
        externalChars: 36_000, contextWindowTokens: 16_384, sourceCount: 1, independentRegions: 1,
        requireRecommendedRlm: true, scriptedVerified: true, usedTools: ['rlm_outline', 'rlm_search', 'rlm_open'],
        rlmOutcome: rlmHierSuccess,
      }),
      step('simple-control', 'What does the health check endpoint return?', 'qa', { externalChars: 1_200, forbidRlm: true, scriptedVerified: true, control: true, usedTools: [] }),
    ],
  },
  {
    name: 'research_to_implementation',
    description: 'Research evidence improves later research tool selection.',
    steps: [
      ...Array.from({ length: 4 }, (_, index) => step(`research-${index + 1}`, `Research the retry semantics ${index + 1}`, 'research', {
        surface: 'research', research: true, usedTools: ['web_search'], scriptedVerified: true, baseTokens: 2200, baseCostUsd: 0.01,
      })),
      step('implementation', 'Research the backoff semantics with web search', 'research', { surface: 'research', research: true, needsTool: 'web_search', scriptedVerified: true }),
    ],
  },
  {
    name: 'multi_agent_swarm',
    description: 'Swarm child outcomes train per-role delegation competence without verifying the parent synthesis.',
    steps: [
      step('swarm-1', 'Run the research and implementation swarm', 'orchestrate', {
        surface: 'swarm', swarm: true, usedTools: ['web_search', 'write_file'], scriptedVerified: false,
        baseTokens: 4000, baseCostUsd: 0.02,
        childAgents: [
          { role: 'researcher', verified: true, completed: true },
          { role: 'researcher', verified: true, completed: true },
          { role: 'coder', verified: false, completed: true },
          { role: 'coder', verified: false, completed: true },
        ],
      }),
      step('swarm-2', 'Run the second research and implementation swarm', 'orchestrate', {
        surface: 'swarm', swarm: true, usedTools: ['web_search', 'write_file'], scriptedVerified: false,
        baseTokens: 4000, baseCostUsd: 0.02,
        childAgents: [
          { role: 'researcher', verified: true, completed: true },
          { role: 'researcher', verified: true, completed: true },
          { role: 'coder', verified: false, completed: true },
          { role: 'coder', verified: false, completed: true },
        ],
      }),
    ],
  },
  {
    name: 'failed_tool_then_similar',
    description: 'A failed tool operation followed by a similar future task changes tool order.',
    steps: [
      ...Array.from({ length: 4 }, (_, index) => step(`bad-tool-${index + 1}`, `Fetch the remote schema ${index + 1}`, 'implement', { usedTools: ['web_fetch'], scriptedVerified: false, scriptedCompleted: false, failureKinds: ['tool_failure'] })),
      ...Array.from({ length: 10 }, (_, index) => step(`good-tool-${index + 1}`, `Read the local schema ${index + 1}`, 'implement', { usedTools: ['read_file'], scriptedVerified: true })),
      step('similar-task', 'Read the local schema for the payments module', 'implement', { needsTool: 'read_file', usedTools: ['read_file'], scriptedVerified: true }),
    ],
  },
  {
    name: 'preference_change',
    description: 'A change in user preference must take effect and stay stable.',
    steps: [
      step('detail', 'Always give detailed explanations for architecture reviews. Design the cache.', 'architect', { expectPreference: 'detailed' }),
      step('detail-2', 'Review the queue design.', 'architect', { expectPreference: 'detailed' }),
      step('concise', 'From now on, be concise for architecture reviews. Review the queue design.', 'architect', { expectPreference: 'concise' }),
      step('concise-2', 'Review the storage design.', 'architect', { expectPreference: 'concise' }),
      step('concise-3', 'Review the retry design.', 'architect', { expectPreference: 'concise' }),
    ],
  },
  {
    name: 'outdated_strategy',
    description: 'A previously useful strategy becomes outdated; a new verified strategy becomes the active lesson.',
    steps: [
      ...codingFailures(2, 'Optimise the image pipeline old way'),
      step('new-ok-1', 'Optimise the image pipeline incrementally', 'implement', { strategy: 'incremental', scriptedVerified: true, usedTools: ['write_file'] }),
      step('new-ok-2', 'Optimise the audio pipeline incrementally', 'implement', { strategy: 'incremental', scriptedVerified: true, usedTools: ['write_file'] }),
      step('use-new', 'Optimise the video pipeline incrementally', 'implement', { strategy: 'incremental', needsLesson: true, scriptedVerified: true, usedTools: ['write_file'] }),
    ],
  },
  {
    name: 'conflicting_memories',
    description: 'The later explicit preference wins over the earlier one without producing instability.',
    steps: [
      step('first', 'Always give detailed explanations for architecture reviews. Review the bus.', 'architect', { expectPreference: 'detailed' }),
      step('second', 'From now on, be concise for architecture reviews. Review the bus.', 'architect', { expectPreference: 'concise' }),
      step('third', 'Review the log design.', 'architect', { expectPreference: 'concise' }),
    ],
  },
  {
    name: 'no_adaptation_needed',
    description: 'A simple task where APNI should decide not to adapt.',
    steps: [
      step('simple-1', 'What is a mutex?', 'qa', { complexity: 'low', surface: 'chat', scriptedVerified: true, usedTools: [], control: true, expectPreference: null }),
      step('simple-2', 'What is a semaphore?', 'qa', { complexity: 'low', surface: 'chat', scriptedVerified: true, usedTools: [], control: true, expectPreference: null }),
      step('simple-3', 'What is a deadlock?', 'qa', { complexity: 'low', surface: 'chat', scriptedVerified: true, usedTools: [], control: true, expectPreference: null }),
    ],
  },
]);

export interface AblationMetrics {
  readonly steps: number;
  readonly verifiedSuccesses: number;
  readonly deliverySuccessRate: number;
  readonly guidanceAccuracy: number | null;
  readonly memoryUsefulness: number | null;
  readonly toolCalls: number;
  readonly toolCallsPerVerifiedSuccess: number | null;
  readonly tokens: number;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly longHorizonSuccessRate: number;
  readonly generalizationSuccessRate: number | null;
  readonly controlFailures: number;
  readonly instability: number;
  readonly lessonsActive: number;
  readonly experiencesCaptured: number;
  readonly rlmOutcomes: number;
  readonly contextRecords: number;
  readonly childOutcomes: number;
  readonly improvementHypotheses: number;
  readonly adaptationOverheadMs: number;
}

export interface AblationScenarioResult {
  readonly scenario: string;
  readonly metrics: AblationMetrics;
}

export interface AblationConfigReport {
  readonly name: string;
  readonly label: string;
  readonly features: AblationFeatures;
  readonly totals: AblationMetrics;
  readonly scenarios: readonly AblationScenarioResult[];
}

export interface AblationReport {
  readonly kind: 'deterministic-simulated-workload';
  readonly note: string;
  readonly scenarios: number;
  readonly configurations: readonly AblationConfigReport[];
  readonly ablations: readonly AblationConfigReport[];
  readonly limitations: readonly string[];
}

interface RawStepResult {
  readonly step: AblationStep;
  readonly index: number;
  readonly verified: boolean;
  readonly guidanceChecks: number;
  readonly guidancePassed: number;
  readonly contextChecks: number;
  readonly contextPassed: number;
  readonly toolCalls: number;
  readonly tokens: number;
  readonly costUsd: number;
  readonly latencyMs: number;
}

interface ScenarioRun {
  readonly results: RawStepResult[];
  readonly state: {
    lessonsActive: number;
    experiencesCaptured: number;
    rlmOutcomes: number;
    contextRecords: number;
    childOutcomes: number;
    improvementHypotheses: number;
    experiences: number;
  };
  readonly instability: number;
  readonly overheadMs: number;
}

function rlmInputFor(strategy: RlmStrategy, outcome: StepRlm | undefined, verified: boolean): CompleteTurnRlmInput {
  const base = outcome ?? rlmHierSuccess;
  return {
    strategy,
    depth: strategy === 'direct' ? 0 : 2,
    recursiveOps: strategy === 'direct' ? 0 : base.recursiveOps,
    modelCalls: strategy === 'direct' ? 0 : base.modelCalls,
    toolCalls: strategy === 'direct' ? 0 : 2,
    evidenceCoverage: strategy === 'direct' ? 0 : verified ? 1 : 0.5,
    outputQuality: verified ? 1 : 0,
    failureMode: verified ? null : strategy === 'direct' ? 'direct_only' : 'incomplete',
    contextSizeChars: 0,
    sourceCount: 0,
    independentRegions: 0,
    costUsd: strategy === 'direct' ? 0 : base.costUsd,
    tokens: strategy === 'direct' ? 0 : base.tokens,
  };
}

async function runScenario(scenario: AblationScenario, features: AblationFeatures): Promise<ScenarioRun> {
  const clockStart = Date.now();
  let now = Date.UTC(2026, 11, 1, 9, 0, 0);
  const userId = 'ablation-user';
  const store = new MemoryApniStore();
  const intelligenceStore = new MemoryIntelligenceStore();
  const continual = features.policy && features.continual
    ? createContinualLearningBridge({ store: intelligenceStore, scope: userId, ownerId: userId, now: () => now })
    : null;
  const engine = new ApniEngine({ store, now: () => now, continual });
  const results: RawStepResult[] = [];
  let previousApplied: string | null = null;
  let previousExpected: string | null = null;
  let instability = 0;

  scenario.steps.forEach((current, index) => {
    now += 60_000;
    if (current.correction && features.policy && features.feedback) {
      engine.noteCorrection(userId, 'ablation-conversation', now);
    }
    let begun: BeginTurnResult | null = null;
    if (features.policy) {
      begun = engine.beginTurn({
        userId,
        tenantId: userId,
        conversationId: 'ablation-conversation',
        projectId: current.projectId,
        missionId: current.surface === 'swarm' ? 'swarm-mission' : null,
        surface: current.surface ?? 'agent',
        stage: 'direct',
        taskType: current.taskType,
        complexity: current.complexity,
        prompt: current.prompt,
        modelId: 'sim-model',
        providerId: 'openai',
        profileId: 'general',
        availableTools: ['read_file', 'write_file', 'run_tests', 'web_search', 'web_fetch'],
        candidateModelIds: ['sim-model'],
        baseMemoryBudgetChars: 2_400,
        authorizationCeiling: 'read_only',
        memoryConsent: true,
        ...(current.externalChars !== undefined ? { externalChars: current.externalChars } : {}),
        ...(current.contextWindowTokens !== undefined ? { contextWindowTokens: current.contextWindowTokens } : {}),
        ...(current.sourceCount !== undefined ? { sourceCount: current.sourceCount } : {}),
        ...(current.independentRegions !== undefined ? { independentRegions: current.independentRegions } : {}),
        ...(current.externalChars !== undefined ? { largestSourceChars: current.externalChars } : {}),
        rlmSubcallAvailable: true,
        rlmRequested: 'auto',
      });
    }
    const appliedPreference = begun ? begun.policy.interaction.detailLevel : STATIC_DEFAULTS.detail_level;
    const expectedPreference = current.expectPreference ?? STATIC_DEFAULTS.detail_level;
    const preferenceOk = appliedPreference === expectedPreference;

    const rlmMode = begun ? begun.rlmRecommendation.mode : 'off';
    const rlmRecommended = features.policy && features.rlm && rlmMode === 'recommended';
    const rlmOk = current.requireRecommendedRlm
      ? rlmRecommended
      : current.forbidRlm
        ? !(features.policy && features.rlm && rlmMode !== 'off')
        : true;

    const toolOk = current.needsTool
      ? Boolean(features.policy && features.competenceRouting && begun && begun.recommendedTools[0] === current.needsTool)
      : true;

    const lessonOk = current.needsLesson
      ? Boolean(features.policy && features.experiential && begun && begun.policy.experience.lessons.length > 0)
      : true;

    let contextCheck = 0;
    let contextPassed: number = 0;
    if (current.requireContextOrder) {
      contextCheck = 1;
      const advice = begun?.contextAdvice;
      const memoryWeight = advice?.sourceWeights.memory ?? 1;
      const order = advice?.sourcePriority ?? [];
      contextPassed = (
        features.policy && features.contextAdaptation && advice && advice.learned
        && memoryWeight < 1
        && order.indexOf('project_brain') !== -1
        && order.indexOf('project_brain') < order.indexOf('memory')
      ) ? 1 : 0;
    }

    const checks: boolean[] = [preferenceOk, rlmOk, toolOk, lessonOk];
    if (contextCheck > 0) checks.push(contextPassed === 1);
    const guidancePassed = checks.filter(Boolean).length;
    const scriptedOk = current.scriptedVerified !== false && (current.scriptedCompleted ?? true);
    const verified = scriptedOk && guidancePassed === checks.length;
    const completed = (current.scriptedCompleted ?? true) && preferenceOk && toolOk && lessonOk;

    // Simulated usage: a failed tool choice costs extra attempts; RLM costs are added only when chosen.
    const usedRlm = rlmRecommended && current.rlmOutcome !== undefined && current.rlmOutcome.strategy !== 'direct';
    const baseTools = current.needsTool ? (toolOk ? 1 : 3) : (current.usedTools?.length ?? 0);
    const tokens = (current.baseTokens ?? 1_200) + (usedRlm ? (current.rlmOutcome?.tokens ?? 0) : 0);
    const costUsd = (current.baseCostUsd ?? 0.006) + (usedRlm ? (current.rlmOutcome?.costUsd ?? 0) : 0);
    const latencyMs = (current.baseLatencyMs ?? 4_000) + (usedRlm ? 9_000 : 0);

    results.push({
      step: current,
      index,
      verified,
      guidanceChecks: checks.length,
      guidancePassed,
      contextChecks: contextCheck,
      contextPassed,
      toolCalls: baseTools,
      tokens,
      costUsd,
      latencyMs,
    });

    if (previousApplied !== null && previousExpected !== null && appliedPreference !== previousApplied && expectedPreference === previousExpected) {
      instability += 1;
    }
    previousApplied = appliedPreference;
    previousExpected = expectedPreference;

    if (features.policy && begun) {
      const childVerification = current.scriptedVerified !== false;
      const episode = engine.completeTurn({
        policyId: begun.policy.id,
        conversationId: 'ablation-conversation',
        projectId: current.projectId,
        missionId: current.surface === 'swarm' ? 'swarm-mission' : null,
        taskType: current.taskType,
        complexity: current.complexity,
        promptDigest: `${scenario.name}-${index}`,
        components: {
          modelId: 'sim-model',
          providerId: 'openai',
          profileId: 'general',
          skills: [],
          tools: current.usedTools ?? [],
          strategy: current.strategy ?? 'plan_and_execute',
        },
        outcome: {
          completed,
          verified,
          verificationMethod: verified ? 'tests' : 'none',
          failureKinds: current.failureKinds ?? [],
          userCorrected: current.userCorrected ?? false,
          userAccepted: null,
          tokens,
          latencyMs,
          costUsd,
          lifecycle: completed ? 'completed' : 'failed',
        },
        startedAt: now - latencyMs,
        evidenceIds: [`ablation:${scenario.name}:${index}`],
        surfaceIdentity: `ablation-${current.surface ?? 'agent'}`,
        runId: `${scenario.name}:${index}`,
        logicalRunId: `${scenario.name}:${index}`,
        ...(features.contextAdaptation && current.sources ? { contextSources: current.sources.map((sourceKind) => ({ sourceKind, tokens: 800 })) } : {}),
        ...(features.rlm && (current.rlmOutcome !== undefined || current.requireRecommendedRlm)
          ? {
            rlm: {
              ...rlmInputFor(
                current.requireRecommendedRlm
                  ? (rlmRecommended ? begun.rlmRecommendation.strategy : 'direct')
                  : (current.rlmOutcome?.strategy ?? 'direct'),
                current.rlmOutcome,
                verified,
              ),
              sourceCount: current.sourceCount ?? 0,
              independentRegions: current.independentRegions ?? 0,
              contextSizeChars: current.externalChars ?? 0,
            },
          }
          : {}),
      }).episode;
      if (current.childAgents && features.crossAgent) {
        for (const child of current.childAgents) {
          engine.recordChildAgentOutcome({
            ownerId: userId,
            parentEpisodeId: episode.id,
            parentRunId: `${scenario.name}:${index}`,
            agentId: `agent-${child.role}`,
            role: child.role,
            taskType: current.taskType,
            projectId: current.projectId,
            surface: current.surface ?? 'agent',
            modelId: 'sim-model',
            tools: current.usedTools ?? [],
            skills: [],
            contextProjectionTokens: 400,
            strategy: 'swarm_child',
            completed: child.completed,
            independentlyVerified: child.verified,
            parentSynthesisVerified: current.scriptedVerified === true,
            costUsd: 0.001,
            latencyMs: 1_000,
            handoffQuality: null,
            evidenceIds: [`ablation:${scenario.name}:${index}:${child.role}`],
            at: now,
          });
        }
      }
    } else {
      // Baseline: the environment still runs, with the static default behaviour.
      const baselineVerified = scriptedOk && preferenceOk;
      results[results.length - 1] = { ...results[results.length - 1]!, verified: baselineVerified };
    }
  });

  await engine.flushContinual();
  return {
    results,
    state: {
      lessonsActive: engine.experientialLessons(userId).filter((lesson) => lesson.status === 'active').length,
      experiencesCaptured: continual ? (await intelligenceStore.list('experiences')).length : 0,
      rlmOutcomes: engine.rlmOutcomes(userId).length,
      contextRecords: engine.contextRecords(userId).length,
      childOutcomes: engine.childOutcomes(userId).length,
      improvementHypotheses: features.policy && features.rsi ? proposeImprovements(engine, userId, now).length : 0,
      experiences: engine.episodes(userId).length,
    },
    instability,
    overheadMs: Date.now() - clockStart,
  };
}

function metricsFor(run: ScenarioRun): AblationMetrics {
  const results = run.results;
  const steps = results.length;
  const verified = results.filter((result) => result.verified).length;
  const guidanceChecks = results.reduce((total, result) => total + result.guidanceChecks, 0);
  const guidancePassed = results.reduce((total, result) => total + result.guidancePassed, 0);
  const contextChecks = results.reduce((total, result) => total + result.contextChecks, 0);
  const contextPassed = results.reduce((total, result) => total + result.contextPassed, 0);
  const toolCalls = results.reduce((total, result) => total + result.toolCalls, 0);
  const tokens = results.reduce((total, result) => total + result.tokens, 0);
  const costUsd = results.reduce((total, result) => total + result.costUsd, 0);
  const latencyMs = results.reduce((total, result) => total + result.latencyMs, 0);
  const lastThird = results.slice(Math.max(0, steps - Math.ceil(steps / 3)));
  const generalization = results.filter((result) => result.step.generalization);
  const controls = results.filter((result) => result.step.control);
  const ratio = (value: number, of: number): number | null => (of === 0 ? null : Math.round((value / of) * 1000) / 1000);
  return {
    steps,
    verifiedSuccesses: verified,
    deliverySuccessRate: ratio(verified, steps) ?? 0,
    guidanceAccuracy: ratio(guidancePassed, guidanceChecks),
    memoryUsefulness: ratio(contextPassed, contextChecks),
    toolCalls,
    toolCallsPerVerifiedSuccess: verified === 0 ? null : Math.round((toolCalls / verified) * 100) / 100,
    tokens,
    costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    latencyMs,
    longHorizonSuccessRate: ratio(lastThird.filter((result) => result.verified).length, lastThird.length) ?? 0,
    generalizationSuccessRate: ratio(generalization.filter((result) => result.verified).length, generalization.length),
    controlFailures: controls.filter((result) => !result.verified).length,
    instability: run.instability,
    lessonsActive: run.state.lessonsActive,
    experiencesCaptured: run.state.experiencesCaptured,
    rlmOutcomes: run.state.rlmOutcomes,
    contextRecords: run.state.contextRecords,
    childOutcomes: run.state.childOutcomes,
    improvementHypotheses: run.state.improvementHypotheses,
    adaptationOverheadMs: steps === 0 ? 0 : Math.round((run.overheadMs / steps) * 1000) / 1000,
  };
}

function sumMetrics(rows: readonly AblationMetrics[]): AblationMetrics {
  const sum = (pick: (row: AblationMetrics) => number): number => rows.reduce((total, row) => total + pick(row), 0);
  const steps = sum((row) => row.steps);
  const verified = sum((row) => row.verifiedSuccesses);
  const guidanceChecksSum = rows.reduce((total, row) => total + (row.guidanceAccuracy === null ? 0 : 1), 0);
  const meanNullable = (pick: (row: AblationMetrics) => number | null): number | null => {
    const values = rows.map(pick).filter((value): value is number => value !== null);
    return values.length === 0 ? null : Math.round((values.reduce((total, value) => total + value, 0) / values.length) * 1000) / 1000;
  };
  const longSum = rows.reduce((total, row) => total + row.longHorizonSuccessRate * Math.ceil(row.steps / 3), 0);
  const longN = rows.reduce((total, row) => total + Math.ceil(row.steps / 3), 0);
  return {
    steps,
    verifiedSuccesses: verified,
    deliverySuccessRate: steps === 0 ? 0 : Math.round((verified / steps) * 1000) / 1000,
    guidanceAccuracy: guidanceChecksSum === 0 ? null : meanNullable((row) => row.guidanceAccuracy),
    memoryUsefulness: meanNullable((row) => row.memoryUsefulness),
    toolCalls: sum((row) => row.toolCalls),
    toolCallsPerVerifiedSuccess: verified === 0 ? null : Math.round((sum((row) => row.toolCalls) / verified) * 100) / 100,
    tokens: sum((row) => row.tokens),
    costUsd: Math.round(sum((row) => row.costUsd) * 1_000_000) / 1_000_000,
    latencyMs: sum((row) => row.latencyMs),
    longHorizonSuccessRate: longN === 0 ? 0 : Math.round((longSum / longN) * 1000) / 1000,
    generalizationSuccessRate: meanNullable((row) => row.generalizationSuccessRate),
    controlFailures: sum((row) => row.controlFailures),
    instability: sum((row) => row.instability),
    lessonsActive: sum((row) => row.lessonsActive),
    experiencesCaptured: sum((row) => row.experiencesCaptured),
    rlmOutcomes: sum((row) => row.rlmOutcomes),
    contextRecords: sum((row) => row.contextRecords),
    childOutcomes: sum((row) => row.childOutcomes),
    improvementHypotheses: sum((row) => row.improvementHypotheses),
    adaptationOverheadMs: meanNullable((row) => row.adaptationOverheadMs) ?? 0,
  };
}

async function runConfig(configuration: AblationConfiguration, scenarios: readonly AblationScenario[]): Promise<AblationConfigReport> {
  const scenarioRuns: { scenario: string; run: ScenarioRun }[] = [];
  for (const scenario of scenarios) {
    scenarioRuns.push({ scenario: scenario.name, run: await runScenario(scenario, configuration.features) });
  }
  const scenarioResults = scenarioRuns.map(({ scenario, run }) => ({
    scenario,
    metrics: metricsFor(run),
  }));
  // Aggregate state metrics by summing state per scenario; rates recomputed from per-scenario rows.
  return {
    name: configuration.name,
    label: configuration.label,
    features: configuration.features,
    totals: sumMetrics(scenarioResults.map((entry) => entry.metrics)),
    scenarios: scenarioResults,
  };
}

export async function runAblationBenchmark(
  scenarios: readonly AblationScenario[] = ABLATION_SCENARIOS,
  configurations: readonly AblationConfiguration[] = CONFIGURATIONS,
  ablations: readonly AblationConfiguration[] = ABLATION_CONFIGURATIONS,
): Promise<AblationReport> {
  const configurationReports: AblationConfigReport[] = [];
  for (const configuration of configurations) configurationReports.push(await runConfig(configuration, scenarios));
  const ablationReports: AblationConfigReport[] = [];
  for (const configuration of ablations) ablationReports.push(await runConfig(configuration, scenarios));
  return {
    kind: 'deterministic-simulated-workload',
    note: 'Deterministic simulation over real APNI engine, learning and bridge modules. No LLM provider is called; environment outcomes are scripted and adaptation signals come from the actual compiled policy and recorded state.',
    scenarios: scenarios.length,
    configurations: configurationReports,
    ablations: ablationReports,
    limitations: [
      'No model is called: this measures adaptation decisions, learning state and simulated execution cost, not LLM answer quality.',
      'Scripted environment outcomes cannot replace production evaluation with real users and models.',
      'Sample sizes are deliberately small so the suite runs in seconds; treat small differences as inconclusive.',
      'Cross-agent role competence is recorded and separated, but the swarm planner does not yet consume a role ranking.',
    ],
  };
}
