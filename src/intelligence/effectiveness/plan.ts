/**
 * Plans effectiveness records from what the runtime actually decided.
 *
 * The plan is built at preparation time from the composed execution contract
 * and the retrieved RSI/harness state. It describes what was proposed, what
 * became eligible, and what applied. Behavioral difference is never set here:
 * only the tracker can set it, after observing the run.
 */

import type { TaskCategory } from '../types';
import {
  defaultComparisonKey,
  type DecisionProvenance,
  type EffectivenessLever,
  type EffectivenessSource,
  type EffectivenessSurface,
  type EvidenceClass,
  type InterventionArm,
  type InterventionDraftInput,
  type InterventionState,
} from './types';

export interface ApniAdaptationEntry {
  readonly lever: string;
  readonly decision: 'applied' | 'advisory' | 'not_applied' | 'not_supported' | string;
  readonly detail: string;
}

export interface ApniEffectivenessSnapshot {
  readonly mode: string;
  readonly policyId: string | null;
  readonly policyFingerprint: string | null;
  readonly adaptations: readonly ApniAdaptationEntry[];
  readonly baselineMemoryBudgetChars: number | null;
  readonly memoryBudgetChars: number | null;
  readonly withheldTools: readonly string[];
  readonly recommendedTools: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly recommendedModelId: string | null;
  readonly rlm: { readonly mode: string; readonly strategy: string; readonly thresholdOffset: number } | null;
  readonly planStrategy: string | null;
  readonly verification: { readonly intensity: string; readonly preferredMethod: string; readonly requireIndependentReview: boolean } | null;
  readonly delegation: { readonly recommendation: string } | null;
  readonly contextNote: string | null;
}

export interface HarnessArtifactSnapshot {
  readonly artifactId: string;
  readonly targetId: string;
  readonly version: number | string;
  readonly artifactType: string;
}

export interface RlmEffectivenessSnapshot {
  readonly decisionMode: string;
  readonly strategy: string;
  readonly thresholdOffset?: number;
  readonly depth?: number;
  readonly policyId?: string | null;
  readonly note?: string;
}

export interface EffectivenessRunContext {
  readonly scope?: string;
  readonly runId?: string | null;
  readonly logicalRunId?: string | null;
  readonly surface: EffectivenessSurface;
  readonly surfaceIdentity?: string | null;
  readonly projectId?: string | null;
  readonly taskCategory?: TaskCategory;
  readonly complexity?: 'low' | 'medium' | 'high';
  readonly evidenceClass?: EvidenceClass;
  readonly apni?: ApniEffectivenessSnapshot | null;
  readonly harness?: {
    readonly version: string;
    readonly appliedKnobs: readonly string[];
    readonly artifacts: readonly HarnessArtifactSnapshot[];
  } | null;
  readonly recall?: {
    readonly lessonIds: readonly string[];
    readonly procedureIds: readonly string[];
  } | null;
  readonly rlm?: RlmEffectivenessSnapshot | null;
}

export interface EffectivenessPlanRecord {
  readonly record: InterventionDraftInput;
  readonly effectKind: 'contract_lever' | 'harness_knob' | 'artifact' | 'procedure' | 'lesson';
  /** Lever that can later become BEHAVIOR_CHANGED; false means exposure only. */
  readonly behaviorObservable: boolean;
  readonly detail: string;
  readonly procedureSteps?: readonly string[];
}

const LEVER_BY_APNI: Readonly<Record<string, EffectivenessLever>> = Object.freeze({
  directive: 'directive',
  memory_budget: 'memory_budget',
  tool_withholding: 'tool_withholding',
  tool_ordering: 'tool_ordering',
  context_retrieval: 'context_retrieval',
  model_route: 'model_route',
  rlm_strategy: 'rlm_strategy',
  skills: 'skills',
  plan_strategy: 'planning',
  verification: 'verification',
  delegation: 'delegation',
});

const CONSUMER_BY_LEVER: Readonly<Record<EffectivenessLever, string>> = Object.freeze({
  planning: 'src/intelligence/runtime.ts: preparation.plan + src/agent/runner.ts: taskPlan',
  tool_ordering: 'src/execution/contract.ts: orderToolsForContract',
  tool_withholding: 'src/execution/contract.ts: composeApni (authorized tool set)',
  delegation: 'src/execution/contract.ts: swarm capability and budget caps',
  verification: 'src/agent/runner.ts: gym verification policy',
  context_retrieval: 'src/intelligence/runtime.ts: MemoryRetriever.recall',
  memory_budget: 'src/intelligence/runtime.ts: MemoryRetriever.recall maxChars',
  rlm_strategy: 'src/intelligence/runtime.ts: RlmOrchestrator',
  rlm_activation: 'src/intelligence/runtime.ts: RlmOrchestrator',
  procedure: 'src/intelligence/runtime.ts: preparation.taskPlan (procedure steps)',
  lesson: 'src/intelligence/runtime.ts: learned guidance in preparation prompt',
  harness_knob: 'src/intelligence/harness: applied knob in preparation',
  artifact: 'src/intelligence/rsi/consumers.ts: active artifact',
  model_route: 'host model routing',
  skills: 'src/execution/contract.ts: orderSkillsForContract',
  directive: 'src/agent/runner.ts: preparation.promptBlock',
  research_strategy: 'src/server/executors/research-executor.ts: activeResearchStrategy',
  swarm_recipe: 'src/server/executors/swarm-executor.ts: activeSwarmRecipe',
});

/** Execution levers that can be observed changing behavior by this contract. */
const BEHAVIOR_OBSERVABLE_APNI: ReadonlySet<string> = new Set([
  'tool_ordering',
  'tool_withholding',
  'memory_budget',
  'context_retrieval',
  'rlm_strategy',
  'planning',
  'verification',
  'delegation',
  'skills',
]);

function complexityFor(context: EffectivenessRunContext): 'low' | 'medium' | 'high' {
  return context.complexity ?? 'medium';
}

function classificationFor(context: EffectivenessRunContext) {
  return {
    scope: context.scope ?? 'default',
    surface: context.surface,
    surfaceIdentity: context.surfaceIdentity ?? null,
    taskCategory: context.taskCategory ?? ('conversation' as TaskCategory),
    complexity: complexityFor(context),
    runId: context.runId ?? null,
    logicalRunId: context.logicalRunId ?? null,
    evidenceClass: context.evidenceClass ?? ('runtime' as EvidenceClass),
  };
}

function apniBaseline(lever: string, apni: ApniEffectivenessSnapshot): string {
  switch (lever) {
    case 'memory_budget':
      return `memory recall budget ${apni.baselineMemoryBudgetChars ?? 'baseline'} chars`;
    case 'tool_withholding':
      return 'all authorized tools available';
    case 'tool_ordering':
      return 'authorized tools in baseline order';
    case 'context_retrieval':
      return 'baseline context retrieval policy';
    case 'model_route':
      return 'baseline model selection';
    case 'rlm_strategy':
      return 'baseline RLM activation policy';
    case 'skills':
      return 'validated skills in baseline order';
    case 'plan_strategy':
      return 'baseline planning workflow';
    case 'verification':
      return 'contract verification policy';
    case 'delegation':
      return 'contract delegation ceiling';
    case 'directive':
    default:
      return 'no adaptive policy directive';
  }
}

function apniApplied(lever: string, detail: string, apni: ApniEffectivenessSnapshot): string {
  switch (lever) {
    case 'tool_ordering':
      return apni.recommendedTools.length > 0 ? `recommended tool order: ${apni.recommendedTools.join(' > ')}` : detail;
    case 'tool_withholding':
      return apni.withheldTools.length > 0 ? `withheld tools: ${apni.withheldTools.join(', ')}` : detail;
    case 'memory_budget':
      return `memory recall budget ${apni.memoryBudgetChars ?? 'unchanged'} chars`;
    case 'context_retrieval':
      return apni.contextNote ?? 'learned context retrieval policy';
    case 'rlm_strategy':
      return apni.rlm ? `RLM strategy ${apni.rlm.strategy} (mode ${apni.rlm.mode})` : detail;
    case 'plan_strategy':
      return `planning strategy ${apni.planStrategy ?? 'default'}`;
    case 'verification':
      return apni.verification
        ? `verification intensity ${apni.verification.intensity}, method ${apni.verification.preferredMethod}${apni.verification.requireIndependentReview ? ', independent review required' : ''}`
        : detail;
    case 'delegation':
      return apni.delegation ? `delegation recommendation ${apni.delegation.recommendation}` : detail;
    case 'skills':
      return apni.recommendedSkills.length > 0 ? `skills ordered first: ${apni.recommendedSkills.join(', ')}` : detail;
    case 'model_route':
      return apni.recommendedModelId ? `model recommendation ${apni.recommendedModelId}` : detail;
    default:
      return detail;
  }
}

function planKey(runId: string | null, suffix: string): string {
  return `${runId ?? 'noderun'}:${suffix}`;
}

function planApni(context: EffectivenessRunContext, runKey: string): EffectivenessPlanRecord[] {
  const apni = context.apni;
  if (!apni) return [];
  const base = classificationFor(context);
  const records: EffectivenessPlanRecord[] = [];
  const provenance: DecisionProvenance = {
    policyId: apni.policyId,
    policyFingerprint: apni.policyFingerprint,
    version: apni.policyFingerprint,
    why: 'APNI-X adaptive policy composed into the execution contract',
    evidenceIds: [`apni:${apni.policyId ?? 'nopolicy'}:${apni.mode}`],
  };

  apni.adaptations.forEach((entry, index) => {
    const lever = LEVER_BY_APNI[entry.lever] ?? 'artifact';
    const applied = entry.decision === 'applied';
    const advisory = entry.decision === 'advisory';
    // Match against the mapped lever: APNI adaptation names (plan_strategy) differ from effectiveness levers (planning).
    const observable = BEHAVIOR_OBSERVABLE_APNI.has(lever);
    let state: InterventionState = 'PROPOSED';
    let arm: InterventionArm = 'control';
    if (applied) {
      state = 'APPLIED';
      arm = observable ? 'treated' : 'unassigned';
    } else if (advisory) {
      state = 'ELIGIBLE';
      arm = 'control';
    } else if (entry.decision === 'not_supported') {
      state = 'PROPOSED';
      arm = 'unassigned';
    }
    const idempotencyKey = planKey(runKey, `apni:${entry.lever}:${index}`);
    records.push({
      effectKind: 'contract_lever',
      behaviorObservable: observable,
      detail: entry.detail,
      record: {
        ...base,
        idempotencyKey,
        interventionId: `apni:${apni.policyId ?? 'policy'}:${entry.lever}`,
        comparisonKey: defaultComparisonKey({ source: 'apni', lever, surface: base.surface, taskCategory: base.taskCategory }),
        state,
        arm,
        source: 'apni',
        lever,
        policyArtifactId: apni.policyId,
        policyVersion: apni.policyFingerprint,
        decisionProvenance: provenance,
        baselineBehavior: apniBaseline(entry.lever, apni),
        appliedBehavior: applied || advisory ? apniApplied(entry.lever, entry.detail, apni) : null,
        runtimeConsumer: CONSUMER_BY_LEVER[lever] ?? null,
        attributionConfidence: applied ? (observable ? 0.4 : 0.2) : 0.1,
        note: `APNI mode ${apni.mode}: ${entry.lever} decision ${entry.decision} — ${entry.detail}`,
        at: Date.now(),
      },
    });
  });
  return records;
}

const EXECUTION_KNOBS: ReadonlySet<string> = new Set([
  'tool.preference',
  'retry.repeat_advice',
  'rlm.threshold',
]);

function planHarness(context: EffectivenessRunContext, runKey: string): EffectivenessPlanRecord[] {
  const harness = context.harness;
  if (!harness) return [];
  const base = classificationFor(context);
  const records: EffectivenessPlanRecord[] = [];
  const knobProvenance: DecisionProvenance = {
    policyId: `harness:${harness.version}`,
    policyFingerprint: harness.version,
    version: harness.version,
    why: 'validated harness knobs applied to preparation',
    evidenceIds: [`harness:${harness.version}`],
  };
  harness.appliedKnobs.forEach((knob, index) => {
    const isExecution = EXECUTION_KNOBS.has(knob);
    const isPrompt = knob.startsWith('prompt.') || knob.startsWith('verification.emphasis');
    records.push({
      effectKind: 'harness_knob',
      behaviorObservable: isExecution,
      detail: `applied knob ${knob}`,
      record: {
        ...base,
        idempotencyKey: planKey(runKey, `harness:${knob}:${index}`),
        interventionId: `harness:${harness.version}:${knob}`,
        comparisonKey: defaultComparisonKey({ source: 'harness' as EffectivenessSource, lever: 'harness_knob', surface: base.surface, taskCategory: base.taskCategory }),
        state: 'APPLIED',
        arm: isExecution ? 'treated' : 'unassigned',
        source: 'harness',
        lever: 'harness_knob',
        policyArtifactId: `harness:${harness.version}`,
        policyVersion: harness.version,
        decisionProvenance: { ...knobProvenance, why: `harness knob ${knob}`, evidenceIds: [...knobProvenance.evidenceIds, `knob:${knob}`] },
        baselineBehavior: `harness knob ${knob} at baseline`,
        appliedBehavior: `harness knob ${knob} applied`,
        runtimeConsumer: CONSUMER_BY_LEVER.harness_knob,
        attributionConfidence: isExecution ? 0.35 : 0.2,
        note: isExecution ? 'execution-facing harness knob' : isPrompt ? 'prompt-facing harness knob: exposure only' : 'harness knob applied',
        at: Date.now(),
      },
    });
  });

  harness.artifacts.forEach((artifact, index) => {
    const target = `${artifact.targetId} ${artifact.artifactType}`.toLowerCase();
    let lever: EffectivenessLever = 'artifact';
    const source: EffectivenessSource = 'rsi';
    if (/rlm/.test(target)) lever = 'rlm_strategy';
    else if (/context|retriev/.test(target)) lever = 'context_retrieval';
    else if (/verif/.test(target)) lever = 'verification';
    else if (/plan/.test(target)) lever = 'planning';
    else if (/research/.test(target)) lever = 'research_strategy';
    else if (/swarm|delegat/.test(target)) lever = 'swarm_recipe';
    else if (/rout|model/.test(target)) lever = 'model_route';
    else if (/skill/.test(target)) lever = 'skills';
    const observable = lever !== 'artifact';
    const promptOnly = lever === 'artifact' || lever === 'skills' || lever === 'model_route';
    records.push({
      effectKind: 'artifact',
      behaviorObservable: observable && !promptOnly,
      detail: `${artifact.artifactType} ${artifact.artifactId} v${artifact.version}`,
      record: {
        ...base,
        idempotencyKey: planKey(runKey, `artifact:${artifact.artifactId}:${index}`),
        interventionId: `rsi:${artifact.targetId}:${artifact.artifactId}`,
        comparisonKey: defaultComparisonKey({ source, lever, surface: base.surface, taskCategory: base.taskCategory }),
        state: 'APPLIED',
        arm: promptOnly ? 'unassigned' : 'treated',
        source,
        lever,
        policyArtifactId: artifact.artifactId,
        policyVersion: artifact.version,
        decisionProvenance: {
          policyId: artifact.artifactId,
          policyFingerprint: `${artifact.artifactId}@${artifact.version}`,
          version: artifact.version,
          why: `RSI artifact for ${artifact.targetId} reached an active preparation`,
          evidenceIds: [`artifact:${artifact.artifactId}:v${artifact.version}`],
        },
        baselineBehavior: `no active ${artifact.targetId} artifact`,
        appliedBehavior: `active ${artifact.artifactType} ${artifact.artifactId} v${artifact.version}`,
        runtimeConsumer: CONSUMER_BY_LEVER[lever] ?? CONSUMER_BY_LEVER.artifact,
        attributionConfidence: promptOnly ? 0.2 : 0.4,
        note: promptOnly ? 'prompt-facing artifact: exposure only' : 'execution-facing artifact applied',
        at: Date.now(),
      },
    });
  });
  return records;
}

function planRecall(context: EffectivenessRunContext, runKey: string): EffectivenessPlanRecord[] {
  const recall = context.recall;
  if (!recall) return [];
  const base = classificationFor(context);
  const records: EffectivenessPlanRecord[] = [];
  recall.lessonIds.forEach((lessonId, index) => {
    records.push({
      effectKind: 'lesson',
      behaviorObservable: false,
      detail: `lesson ${lessonId} recalled into learned guidance`,
      record: {
        ...base,
        idempotencyKey: planKey(runKey, `lesson:${lessonId}:${index}`),
        interventionId: `continual_learning:lesson:${lessonId}`,
        comparisonKey: defaultComparisonKey({ source: 'continual_learning', lever: 'lesson', surface: base.surface, taskCategory: base.taskCategory }),
        state: 'APPLIED',
        arm: 'unassigned',
        source: 'continual_learning',
        lever: 'lesson',
        policyArtifactId: lessonId,
        policyVersion: null,
        decisionProvenance: {
          policyId: lessonId,
          policyFingerprint: null,
          version: null,
          why: 'continual learning lesson recalled for this task',
          evidenceIds: [`lesson:${lessonId}`],
        },
        baselineBehavior: 'lesson not recalled',
        appliedBehavior: `lesson ${lessonId} included in learned guidance`,
        runtimeConsumer: CONSUMER_BY_LEVER.lesson,
        attributionConfidence: 0.15,
        note: 'prompt guidance only: exposure, not yet a behavioral difference',
        at: Date.now(),
      },
    });
  });
  recall.procedureIds.forEach((procedureId, index) => {
    records.push({
      effectKind: 'procedure',
      behaviorObservable: true,
      detail: `procedure ${procedureId} eligible for plan seeding`,
      record: {
        ...base,
        idempotencyKey: planKey(runKey, `procedure:${procedureId}:${index}`),
        interventionId: `continual_learning:procedure:${procedureId}`,
        comparisonKey: defaultComparisonKey({ source: 'continual_learning', lever: 'procedure', surface: base.surface, taskCategory: base.taskCategory }),
        state: 'ELIGIBLE',
        arm: 'control',
        source: 'continual_learning',
        lever: 'procedure',
        policyArtifactId: procedureId,
        policyVersion: null,
        decisionProvenance: {
          policyId: procedureId,
          policyFingerprint: null,
          version: null,
          why: 'validated procedure retrieved for this task shape',
          evidenceIds: [`procedure:${procedureId}`],
        },
        baselineBehavior: 'no procedure selected',
        appliedBehavior: `procedure ${procedureId} retrieved as guidance`,
        runtimeConsumer: CONSUMER_BY_LEVER.procedure,
        attributionConfidence: 0.2,
        note: 'procedure retrieved; behavior changes only if its steps are executed',
        at: Date.now(),
      },
    });
  });
  return records;
}

/** Build every planned record for one run. Pure apart from `Date.now()`. */
export function planRunInterventions(context: EffectivenessRunContext, runKey?: string): EffectivenessPlanRecord[] {
  const key = runKey ?? context.runId ?? context.logicalRunId ?? 'noderun';
  return [
    ...planApni(context, key),
    ...planHarness(context, key),
    ...planRecall(context, key),
  ];
}

/** Order in which a consumed action sequence should be checked for a procedure. */
export function countOrderedSubsequence(sequence: readonly string[], steps: readonly string[]): number {
  if (steps.length === 0) return 0;
  let matched = 0;
  let index = 0;
  for (const step of steps) {
    while (index < sequence.length && sequence[index] !== step) index += 1;
    if (index < sequence.length) {
      matched += 1;
      index += 1;
    }
  }
  return matched;
}
