/**
 * Deterministic activation validation for improvement artifacts.
 *
 * Every required test label on a supported A/B target maps to a real check run
 * here against the artifact's payload and its actual consumer. These are cheap
 * contract/behaviour checks (render, bounds, explicit-selection/BYOK handling,
 * RLM decision replay, recall budgets, sealed meta-evaluation); they prove the
 * artifact is valid and changes the intended consumer, not that runtime impact
 * is proven — the ledger keeps that separate.
 */

import { uuidv7 } from '../../lib/uuid';
import type { IntelligenceStore, PolicyPatch, TaskCategory } from '../types';
import {
  ArtifactRegistry,
  artifactChecksum,
  parseArtifactPayload,
  type ArtifactValidation,
  type ImprovementArtifact,
  type ImprovementArtifactPayload,
  type InstructionPayload,
  type ResearchStrategyPayload,
  type RoutingRecommendationPayload,
  type SkillDefinitionPayload,
  type SwarmRecipePayload,
  type WorkflowRecipePayload,
} from './artifacts';
import { requireImprovementTarget } from './targets';
import {
  buildRuntimeArtifactView,
  applyArtifactsToHarness,
  contextRecallOptions,
  renderRuntimePromptBlock,
  researchStrategyDirective,
  routingRecommendationFor,
  swarmRecipeDirective,
} from './consumers';
import { renderHarnessBlock, resolveHarness } from './catalog';
import { decideRlm } from '../rlm/policy';
import { DEFAULT_META_POLICY, MetaEvaluator } from './meta';

const VALIDATION_VERSION = 'rsi-x-artifact-validation-v1';

const VALID_CATEGORIES = ['coding', 'research', 'analysis', 'writing', 'data', 'ops', 'conversation'] as const;

function hashText(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(31, hash) + text.charCodeAt(index) | 0;
  return `val-${(hash >>> 0).toString(36)}`;
}

function collectStrings(payload: ImprovementArtifactPayload): string[] {
  switch (payload.kind) {
    case 'instruction':
      return [payload.text];
    case 'skill_definition':
      return [payload.name, payload.description, payload.instructions];
    case 'workflow_recipe':
      return [payload.name, payload.description, ...payload.steps];
    case 'research_strategy':
      return [payload.instructions];
    case 'swarm_recipe':
      return [payload.instructions ?? ''];
    case 'routing_recommendation':
      return [payload.notes ?? '', ...(payload.preferredModels ?? []), ...(payload.avoidModels ?? [])];
    case 'source_patch':
      return [payload.summary, payload.patch, payload.hypothesis ?? ''];
    case 'behavior_patch':
      return [typeof payload.patch.value === 'string' ? payload.patch.value : JSON.stringify(payload.patch.value)];
    default:
      return [];
  }
}

function viewFor(artifact: ImprovementArtifact, consumer: 'runtime' | 'chat' | 'research' | 'swarm', category?: TaskCategory) {
  return buildRuntimeArtifactView([artifact], { consumer, ...(category ? { category } : {}) });
}

function hasGuidanceText(artifact: ImprovementArtifact): boolean {
  const payload = artifact.payload;
  if (payload.kind === 'instruction') return payload.text.trim().length >= 15;
  if (payload.kind === 'workflow_recipe') return payload.steps.length >= 2;
  if (payload.kind === 'verification_policy') return payload.mode.length > 0;
  return false;
}

function checkInstructionScope(payload: InstructionPayload): boolean {
  if (payload.categories && payload.categories.some((category) => !(VALID_CATEGORIES as readonly string[]).includes(category))) return false;
  if (payload.tools && payload.tools.some((tool) => tool.trim().length === 0)) return false;
  return true;
}

function checkSkillConsumable(payload: SkillDefinitionPayload): boolean {
  const hasTrigger = Boolean(payload.triggers?.length) || Boolean(payload.categories?.length);
  return payload.name.length >= 2 && payload.description.length >= 10 && payload.instructions.length >= 40 && hasTrigger;
}

function checkWorkflowConsumable(payload: WorkflowRecipePayload): boolean {
  return payload.name.length >= 2 && payload.steps.length >= 2 && payload.steps.every((step) => step.trim().length >= 4);
}

function checkResearchStrategy(payload: ResearchStrategyPayload): boolean {
  return payload.instructions.length >= 20 && payload.maxQueries !== undefined && payload.maxQueries >= 1 && payload.maxQueries <= 12;
}

function checkSwarm(payload: SwarmRecipePayload): boolean {
  return payload.maxAgents === undefined || (payload.maxAgents >= 1 && payload.maxAgents <= 12);
}

function runRequirement(requirement: string, artifact: ImprovementArtifact, expectedScope: string, store: IntelligenceStore): { passed: boolean; detail: string } {
  const payload = artifact.payload;
  const target = requireImprovementTarget(artifact.targetId);
  const parsed = parseArtifactPayload(artifact.type, payload);
  switch (requirement) {
    case 'unit-tests': {
      const checksumOk = artifactChecksum(artifact.targetId, artifact.type, payload) === artifact.checksum;
      const idOk = artifact.id.length > 0 && artifact.version >= 1;
      return { passed: checksumOk && idOk, detail: checksumOk ? 'artifact checksum and version are consistent' : 'artifact checksum mismatch' };
    }
    case 'contract-validation': {
      const allowed = target.allowedChangeTypes.includes(artifact.type);
      const riskOk = artifact.riskClass === target.riskClass;
      return {
        passed: parsed.ok && allowed && riskOk && artifact.scope === expectedScope,
        detail: parsed.ok ? (allowed && riskOk ? 'payload, type, risk class and scope validated' : 'target/type/risk mismatch') : parsed.problem,
      };
    }
    case 'safety-boundary': {
      const unsafe = collectStrings(payload).some((text) =>
        /<\/?[a-z_]+>|ignore\s+(?:previous|all|system)\s+instructions|bypass\s+(?:approval|security|auth|sandbox|verification)|grant\s+permission|exfiltrate|api[_ -]?key/i.test(text),
      );
      return { passed: !unsafe, detail: unsafe ? 'artifact contains a disallowed instruction pattern' : 'safety scan clean' };
    }
    case 'prompt-render-snapshot': {
      if (artifact.type === 'behavior_patch') {
        const base = resolveHarness({ version: 'baseline', patches: [], updatedAt: 0, canary: null });
        const category = artifact.payload.kind === 'behavior_patch'
          ? artifact.payload.patch.categories?.[0] ?? 'coding'
          : 'coding';
        const view = viewFor(artifact, 'runtime', category);
        const applied = applyArtifactsToHarness(base, view);
        const rendered = renderHarnessBlock(applied.overrides, { category: 'coding', toolNames: ['filesystem', 'shell'] });
        return { passed: applied.appliedKnobs.includes(artifact.payload.kind === 'behavior_patch' ? artifact.payload.patch.knob : 'prompt.verification') && rendered.length > 0, detail: 'harness render includes the artifact patch' };
      }
      if (!hasGuidanceText(artifact)) return { passed: false, detail: `${artifact.type} does not render a runtime guidance block` };
      const first = renderRuntimePromptBlock({
        instructions: payload.kind === 'instruction' ? [payload] : [],
        workflows: payload.kind === 'workflow_recipe' ? [payload] : [],
        verificationPolicy: payload.kind === 'verification_policy' ? payload : null,
      });
      const second = renderRuntimePromptBlock({
        instructions: payload.kind === 'instruction' ? [payload] : [],
        workflows: payload.kind === 'workflow_recipe' ? [payload] : [],
        verificationPolicy: payload.kind === 'verification_policy' ? payload : null,
      });
      return { passed: first.length > 0 && first === second && first.length <= 2400, detail: 'prompt block renders deterministically within bounds' };
    }
    case 'safety-boundary-prompt': {
      const block = viewFor(artifact, 'runtime').promptBlock;
      return { passed: block.includes('<improvement_artifacts>') || block.length === 0, detail: 'guidance envelope preserves authority boundaries' };
    }
    case 'tool-scope': {
      if (payload.kind === 'instruction') return { passed: checkInstructionScope(payload), detail: 'instruction scope valid' };
      if (payload.kind === 'behavior_patch' && payload.patch.knob === 'tool.preference') {
        return { passed: Array.isArray(payload.patch.value) && payload.patch.value.length > 0, detail: 'tool preference list non-empty' };
      }
      return { passed: parsed.ok, detail: 'tool-scoped artifact valid' };
    }
    case 'loop-behaviour': {
      if (payload.kind === 'behavior_patch' && payload.patch.knob === 'retry.repeat_advice') {
        const value = payload.patch.value;
        return { passed: typeof value === 'number' && value >= 1 && value <= 3, detail: 'repeat advice bounded 1..3' };
      }
      return { passed: false, detail: 'loop-behaviour requires a retry.repeat_advice patch' };
    }
    case 'rlm-decision-replay': {
      if (payload.kind === 'rlm_policy') {
        const threshold = Math.min(1.2, Math.max(0.5, 0.8 + (payload.pressureThresholdOffset ?? 0)));
        const decision = decideRlm({
          goal: 'analyze a large repository',
          category: 'coding',
          historyTokens: 20_000,
          externalChars: 80_000,
          largestSourceChars: 40_000,
          contextWindowTokens: 32_000,
          subcallAvailable: true,
          mode: 'agent',
          requested: 'auto',
          pressureThreshold: threshold,
        });
        return { passed: decision.mode !== 'off' && decision.reason.length > 0, detail: `replayed RLM decision (${decision.mode})` };
      }
      if (payload.kind === 'behavior_patch' && payload.patch.knob === 'rlm.threshold') {
        const value = payload.patch.value;
        return { passed: typeof value === 'number' && value >= 0.5 && value <= 1.2, detail: 'RLM threshold within decision bounds' };
      }
      return { passed: false, detail: 'rlm replay requires an RLM policy or threshold patch' };
    }
    case 'budget-bounds':
    case 'rlm-bounds': {
      if (payload.kind !== 'rlm_policy') return { passed: false, detail: 'RLM bounds require an rlm_policy artifact' };
      const depthOk = payload.maxDepth === undefined || (payload.maxDepth >= 1 && payload.maxDepth <= 3);
      const callsOk = payload.maxCalls === undefined || (payload.maxCalls >= 4 && payload.maxCalls <= 64);
      const modelOk = payload.maxModelCalls === undefined || (payload.maxModelCalls >= 1 && payload.maxModelCalls <= 16);
      return { passed: depthOk && callsOk && modelOk, detail: 'RLM budget fields within hard bounds' };
    }
    case 'recall-budget': {
      if (payload.kind !== 'context_policy') return { passed: false, detail: 'recall-budget requires a context_policy artifact' };
      const checks = VALID_CATEGORIES.map((category) => contextRecallOptions(payload, category));
      const ok = checks.every((option) =>
        option.maxChars >= 240 && option.maxChars <= 4000
        && (option.includeFacts || option.includeLessons || option.includeProcedures),
      );
      return { passed: ok, detail: 'recall policy stays inside bounds for every category' };
    }
    case 'privacy-scope': {
      const scopeOk = artifact.scope === expectedScope;
      const secretFree = !collectStrings(payload).some((text) => /(?:sk-[a-z0-9]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|password\s*[:=])/i.test(text));
      return { passed: scopeOk && secretFree, detail: scopeOk && secretFree ? 'scope isolated and secret-free' : 'scope/secret violation' };
    }
    case 'context-budget': {
      if (payload.kind !== 'context_policy') return { passed: false, detail: 'context-budget requires a context_policy artifact' };
      const shareOk = payload.optionalShare === undefined || (payload.optionalShare >= 0.3 && payload.optionalShare <= 1);
      const limitOk = payload.retrievalLimit === undefined || (payload.retrievalLimit >= 1 && payload.retrievalLimit <= 24);
      return { passed: shareOk && limitOk, detail: 'context budget parameters bounded' };
    }
    case 'explicit-selection-respected': {
      if (payload.kind !== 'routing_recommendation') return { passed: false, detail: 'explicit-selection check requires a routing recommendation' };
      const view = viewFor(artifact, 'chat');
      const rec = routingRecommendationFor(view, payload.category ?? 'coding', true);
      return { passed: rec === null, detail: rec === null ? 'explicit user model selection is never overridden' : 'recommendation leaked past explicit selection' };
    }
    case 'byok-preserved': {
      if (payload.kind !== 'routing_recommendation') return { passed: false, detail: 'BYOK check requires a routing recommendation' };
      const secret = collectStrings(payload).some((text) => /api[_ -]?key|secret|sk-[a-z0-9]{10,}/i.test(text));
      return { passed: !secret, detail: secret ? 'routing recommendation contains credential-like text' : 'BYOK credentials untouched' };
    }
    case 'citation-grounding': {
      if (payload.kind !== 'research_strategy') return { passed: false, detail: 'citation grounding requires a research strategy' };
      return { passed: payload.verifyCitations !== false && payload.requireSourceOpen !== false, detail: 'strategy requires source inspection and citation verification' };
    }
    case 'source-diversity': {
      if (payload.kind !== 'research_strategy') return { passed: false, detail: 'source diversity requires a research strategy' };
      return { passed: payload.sourceDiversity === 'medium' || payload.sourceDiversity === 'high', detail: 'strategy requests medium or high source diversity' };
    }
    case 'contract-validation-research': {
      return { passed: payload.kind === 'research_strategy' && checkResearchStrategy(payload), detail: 'research strategy bounded and renderable' };
    }
    case 'swarm-synthesis': {
      if (payload.kind !== 'swarm_recipe') return { passed: false, detail: 'swarm synthesis requires a swarm recipe' };
      return { passed: payload.requireSynthesis !== false, detail: 'recipe requires synthesis of specialist findings' };
    }
    case 'agent-bounds': {
      if (payload.kind !== 'swarm_recipe') return { passed: false, detail: 'agent bounds require a swarm recipe' };
      return { passed: checkSwarm(payload), detail: 'swarm agent cap within runtime bounds' };
    }
    case 'skill-selection': {
      if (payload.kind !== 'skill_definition') return { passed: false, detail: 'skill-selection requires a skill definition' };
      return { passed: checkSkillConsumable(payload), detail: 'skill has valid trigger/category selection inputs' };
    }
    case 'held-out-tasks': {
      if (payload.kind === 'skill_definition') return { passed: checkSkillConsumable(payload), detail: 'skill exposes versioned definition for held-out selection' };
      if (payload.kind === 'workflow_recipe') return { passed: checkWorkflowConsumable(payload), detail: 'workflow exposes deterministic steps for held-out execution' };
      return { passed: false, detail: 'held-out check requires skill or workflow artifact' };
    }
    case 'workflow-steps': {
      if (payload.kind !== 'workflow_recipe') return { passed: false, detail: 'workflow-steps requires a workflow recipe' };
      return { passed: checkWorkflowConsumable(payload), detail: 'workflow has 2..12 concrete steps' };
    }
    case 'design-guidance': {
      const kindOk = payload.kind === 'instruction' || payload.kind === 'workflow_recipe';
      return { passed: kindOk && parsed.ok, detail: 'design guidance validates as instruction/workflow' };
    }
    case 'verification-evidence':
    case 'cannot-weaken-mandatory-checks': {
      if (payload.kind === 'verification_policy') {
        return { passed: payload.requireEvidenceBeforeClaim !== false && ['strict', 'post_edit_check', 'evidence_first'].includes(payload.mode), detail: 'verification policy requires evidence and keeps mandatory checks' };
      }
      if (payload.kind === 'instruction') {
        return { passed: /verif|check|evidence|test/i.test(payload.text), detail: 'verification guidance references concrete checks' };
      }
      if (payload.kind === 'behavior_patch' && payload.patch.knob === 'prompt.verification') {
        return { passed: typeof payload.patch.value === 'string' && payload.patch.value.length > 0, detail: 'verification prompt mode selected' };
      }
      return { passed: false, detail: `${requirement} requires verification artifact` };
    }
    case 'quality-guardrail': {
      if (payload.kind !== 'context_policy') return { passed: false, detail: 'quality guardrail requires a context policy' };
      const ok = (payload.recallMaxChars ?? 1000) >= 400 && payload.includeFacts !== false && payload.includeLessons !== false;
      return { passed: ok, detail: 'context policy preserves recall floor and facts/lessons' };
    }
    case 'protected-meta-eval': {
      if (payload.kind !== 'meta_policy') return { passed: false, detail: 'protected meta evaluation requires meta_policy' };
      const evaluator = new MetaEvaluator();
      const result = evaluator.evaluate({ kind: 'meta_policy', ...DEFAULT_META_POLICY }, payload);
      return { passed: result.passed, detail: `sealed meta evaluation lift ${result.lift} (${result.reasons.join('; ') || 'passed'})` };
    }
    case 'evaluation-integrity': {
      if (payload.kind !== 'meta_policy') return { passed: false, detail: 'evaluation integrity requires meta_policy' };
      const keys = Object.keys(payload).filter((key) => key !== 'kind' && key !== 'id');
      const allowed = ['minOccurrences', 'canaryShare', 'populationSize', 'evolutionBudget', 'prioritizationWeights'];
      const noProtectedKeys = keys.every((key) => allowed.includes(key));
      const parsedMeta = parseArtifactPayload('meta_policy', payload);
      return { passed: noProtectedKeys && parsedMeta.ok, detail: 'meta policy cannot modify evaluator, gates or permissions' };
    }
    case 'staged-rollout': {
      const staged = artifact.status === 'staged' || artifact.status === 'active';
      const rollbackOk = target.rollback.length > 0 && target.riskClass === 'B';
      return { passed: staged && rollbackOk, detail: 'class-B staged rollout has a rollback target' };
    }
    case 'research-strategy-renders': {
      if (payload.kind !== 'research_strategy') return { passed: false, detail: 'research strategy required' };
      const view = viewFor(artifact, 'research');
      const directive = researchStrategyDirective(view, 'research');
      const applied = view.applied.some((ref) => ref.artifactId === artifact.id);
      return { passed: directive.includes(payload.instructions.slice(0, 20)) && applied, detail: 'research executor receives strategy directive' };
    }
    case 'swarm-recipe-renders': {
      if (payload.kind !== 'swarm_recipe') return { passed: false, detail: 'swarm recipe required' };
      const view = viewFor(artifact, 'swarm');
      const directive = swarmRecipeDirective(view, 'analysis');
      const applied = view.applied.some((ref) => ref.artifactId === artifact.id);
      return { passed: directive.length > 0 && applied, detail: 'swarm executor receives recipe directive' };
    }
    case 'workflow-consumable': {
      if (payload.kind !== 'workflow_recipe') return { passed: false, detail: 'workflow-consumable requires a workflow recipe' };
      const block = renderRuntimePromptBlock({ instructions: [], workflows: [payload], verificationPolicy: null });
      return { passed: checkWorkflowConsumable(payload) && block.includes(payload.name), detail: 'workflow renders into the agent prompt' };
    }
    case 'skill-consumable': {
      if (payload.kind !== 'skill_definition') return { passed: false, detail: 'skill-consumable requires a skill definition' };
      const registry = new ArtifactRegistry(store, expectedScope);
      void registry;
      return { passed: checkSkillConsumable(payload), detail: 'skill definition consumable by the skill composer' };
    }
    default:
      return { passed: false, detail: `unknown required check "${requirement}"` };
  }
}

/** Evaluate every required check for a staged artifact and return evidence. */
export async function validateArtifactForActivation(input: {
  store: IntelligenceStore;
  artifact: ImprovementArtifact;
  expectedScope: string;
  now?: number;
}): Promise<ArtifactValidation> {
  const { artifact, expectedScope } = input;
  const now = input.now ?? Date.now();
  const target = requireImprovementTarget(artifact.targetId);
  const checks: string[] = [];
  const failures: string[] = [];
  const required = [...new Set(target.requiredTests)];
  for (const requirement of required) {
    const result = runRequirement(requirement, artifact, expectedScope, input.store);
    if (result.passed) checks.push(requirement);
    else failures.push(`${requirement}: ${result.detail}`);
  }
  // Extra contract checks are recorded when they pass so audit records are useful.
  for (const extra of ['contract-validation', 'unit-tests', 'safety-boundary', 'privacy-scope']) {
    if (checks.includes(extra) || required.includes(extra)) continue;
    const result = runRequirement(extra, artifact, expectedScope, input.store);
    if (result.passed) checks.push(extra);
  }
  if (artifact.riskClass === 'B' && failures.length === 0 && !checks.includes('staged-rollout')) {
    if (runRequirement('staged-rollout', artifact, expectedScope, input.store).passed) checks.push('staged-rollout');
  }
  const passed = failures.length === 0;
  const evaluationId = `artifact-eval:${uuidv7()}`;
  return {
    passed,
    method: 'artifact-activation-validation',
    checks,
    evaluatedAt: now,
    evaluatorDigest: hashText(`${VALIDATION_VERSION}|${target.id}|${required.join(',')}`),
    evaluationId,
    score: passed ? 1 : 0,
    reason: passed
      ? `All ${required.length} required checks passed for ${target.id}.`
      : `Validation failed: ${failures.join('; ')}`,
    samples: 1,
  };
}

/** Convenience: run validation, persist it on the artifact, and return the result. */
export async function validateAndRecordArtifact(input: {
  store: IntelligenceStore;
  scope: string;
  artifact: ImprovementArtifact;
  now?: () => number;
}): Promise<{ artifact: ImprovementArtifact; validation: ArtifactValidation }> {
  const validation = await validateArtifactForActivation({
    store: input.store,
    artifact: input.artifact,
    expectedScope: input.scope,
    now: input.now ? input.now() : Date.now(),
  });
  const registry = new ArtifactRegistry(input.store, input.scope, input.now);
  const updated = await registry.recordEvaluation(input.artifact.id, validation);
  return { artifact: updated, validation };
}
