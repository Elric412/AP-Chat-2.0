/**
 * Deterministic artifact synthesis from structured diagnoses and competing
 * hypotheses. Every generated draft targets a registered, supported surface
 * and produces a payload for that surface's real consumer. Class C source
 * patches are produced only through an explicit patch-proposer callback; the
 * engine never fabricates a code diff.
 */

import type { TaskCategory, Weakness } from '../types';
import type {
  ArtifactDraft,
  ImprovementArtifactPayload,
  RoutingRecommendationPayload,
  InstructionPayload,
  ContextPolicyPayload,
  RlmPolicyPayload,
  VerificationPolicyPayload,
  SkillDefinitionPayload,
  WorkflowRecipePayload,
  ResearchStrategyPayload,
  SwarmRecipePayload,
  MetaPolicyPayload,
  SourcePatchPayload,
  BehaviorPatchPayload,
} from './artifacts';
import type { DiagnosisRecord, HypothesisSpec, ImprovementOpportunity } from './diagnosis';
import { getImprovementTarget, type ImprovementArtifactType } from './targets';

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'item';
}

function shortHash(text: string): string {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = Math.imul(31, hash) + text.charCodeAt(index) | 0;
  return (hash >>> 0).toString(36).slice(0, 6);
}

function primaryCategory(weakness: Weakness | undefined, diagnosis: DiagnosisRecord): TaskCategory {
  return weakness?.categories[0] ?? 'coding';
}

function diagnosticRule(kind: DiagnosisRecord['weaknessKind']): { rule: string; instruction: string } {
  switch (kind) {
    case 'verification_skipped':
      return {
        rule: 'After editing files, run the focused check or read the changed output back, and report the observed result before claiming completion.',
        instruction: 'After edits, verify the changed surface with a focused check or read-back and report the observed result; never claim completion without evidence.',
      };
    case 'tool_failure_rate':
    case 'invalid_arguments':
      return {
        rule: 'When a tool call fails, inspect the error category and argument schema, then change the next call instead of retrying the same arguments.',
        instruction: 'Treat tool errors as feedback: inspect the error and schema, fix the arguments, and form the next call differently from the failed one.',
      };
    case 'repeated_identical_calls':
      return {
        rule: 'Before repeating a tool call, check whether the previous result already answered it; retry only with changed arguments or a new approach.',
        instruction: 'Never repeat an identical tool call after seeing its result; inspect the result, then either finish or change the call.',
      };
    case 'budget_exhausted':
      return {
        rule: 'Start with the smallest targeted read or test, finish that step, and avoid broad repeated calls that consume the budget.',
        instruction: 'Work in small verified steps: start from the narrowest call, finish one step, then expand only when evidence requires it.',
      };
    case 'rlm_overhead':
      return {
        rule: 'Prefer direct execution for small, well-structured contexts; only externalize and recurse when context pressure clearly exceeds the threshold.',
        instruction: 'Use direct execution when the needed evidence fits easily; recurse only when context pressure justifies the extra calls.',
      };
    case 'rlm_underused':
      return {
        rule: 'For wide multi-source contexts, externalize the material and inspect or delegate subproblems rather than loading everything at once.',
        instruction: 'When a corpus is wide, externalize it and inspect or delegate focused subproblems; aggregate cited findings.',
      };
    case 'search_thin':
    case 'research_depth_insufficient':
      return {
        rule: 'Decompose the question, search with distinct queries, open and inspect sources, and verify each citation before synthesizing.',
        instruction: 'Research thoroughly: split the question, query multiple angles, open sources instead of trusting snippets, and verify citations.',
      };
    case 'slow_runs':
      return {
        rule: 'Avoid rescanning the whole workspace; inspect only the changed or referenced surface and reuse results from earlier steps.',
        instruction: 'Keep work targeted: inspect the smallest relevant surface, reuse earlier results, and avoid redundant broad scans.',
      };
    case 'category_degradation':
      return {
        rule: 'Check the task category requirements, verify the output against them, and close gaps before finishing.',
        instruction: 'For this category, start by naming the concrete completion checks, then satisfy and verify each one before finishing.',
      };
    case 'user_correction_rate':
      return {
        rule: 'Restate the user constraint in the working state, check the final output against it, and correct mismatches before replying.',
        instruction: 'Before replying, compare the result against the stated user constraints and fix any mismatch instead of restating an assumption.',
      };
    case 'token_bloat':
      return {
        rule: 'Keep the answer concise: lead with the result, include only the evidence needed, and avoid restating the prompt.',
        instruction: 'Answer concisely: state the result first, include only necessary evidence, and avoid long restatements.',
      };
    case 'provider_failures':
      return {
        rule: 'For provider-facing tasks, follow the provider tool/call schema strictly and keep fallback selection explicit.',
        instruction: 'Respect the selected provider and model: use schema-compatible calls and never assume hidden credentials or a different model.',
      };
    case 'integration_contract_failure':
      return {
        rule: 'After writing state across a boundary, read the persisted/streamed value back and verify the consumer contract fields match.',
        instruction: 'Validate cross-subsystem boundaries: write the value, read it back through the consumer contract, and report mismatches.',
      };
  }
}

function instructionPayloadFor(targetId: string, diagnosis: DiagnosisRecord, weakness: Weakness | undefined, category: TaskCategory): InstructionPayload | null {
  const { rule, instruction } = diagnosticRule(diagnosis.weaknessKind);
  const suffix = shortHash(`${targetId}|${diagnosis.weaknessKind}`);
  const base = {
    kind: 'instruction' as const,
    id: `rsi-${slug(targetId)}-${suffix}`.slice(0, 64),
    categories: weakness?.categories.length ? weakness.categories : [category],
  };
  switch (targetId) {
    case 'harness.instruction':
    case 'skills.design_system_retrieval':
    case 'verification.test_selection':
      return { ...base, text: instruction.slice(0, 300) };
    case 'tools.guidance': {
      const tools = diagnosis.evidence.tools.length > 0 ? diagnosis.evidence.tools.slice(0, 4) : undefined;
      return { ...base, text: rule.slice(0, 300), ...(tools ? { tools } : {}) };
    }
    case 'tools.disclosure_policy':
      return {
        ...base,
        text: 'Discover and expose only the tools needed for the current step, then narrow further after each result instead of loading every capability at once.',
      };
    case 'efficiency.context_budget':
      return { ...base, text: instruction.slice(0, 300) };
    default:
      return null;
  }
}

function artifactTypeForTarget(targetId: string): ImprovementArtifactType | null {
  if (targetId === 'harness.instruction' || targetId === 'tools.guidance' || targetId === 'tools.disclosure_policy'
    || targetId === 'verification.test_selection' || targetId === 'skills.design_system_retrieval') {
    return 'instruction';
  }
  if (targetId === 'skills.skill_definition') return 'skill_definition';
  if (targetId === 'skills.workflow_recipe') return 'workflow_recipe';
  if (targetId === 'memory.context_retrieval_policy' || targetId === 'context.compilation_policy' || targetId === 'efficiency.context_budget') return 'context_policy';
  if (targetId === 'rlm.strategy_policy') return 'rlm_policy';
  if (targetId === 'verification.policy') return 'verification_policy';
  if (targetId === 'research.strategy') return 'research_strategy';
  if (targetId === 'swarm.recipe') return 'swarm_recipe';
  if (targetId === 'routing.recommendation') return 'routing_recommendation';
  if (targetId === 'meta.rsi_policy') return 'meta_policy';
  if (targetId.startsWith('source.') || targetId === 'integration.contract_patch') return 'source_patch';
  return null;
}

/** Choose a payload kind for targets that allow more than one artifact type. */
function preferredType(targetId: string, allowed: readonly ImprovementArtifactType[]): ImprovementArtifactType | null {
  const preferred = artifactTypeForTarget(targetId);
  if (preferred && allowed.includes(preferred)) return preferred;
  if (allowed.includes('instruction')) return 'instruction';
  if (allowed.includes('context_policy')) return 'context_policy';
  if (allowed.includes('source_patch')) return 'source_patch';
  return allowed[0] ?? null;
}

function buildPayload(
  targetId: string,
  type: ImprovementArtifactType,
  diagnosis: DiagnosisRecord,
  weakness: Weakness | undefined,
  category: TaskCategory,
): ImprovementArtifactPayload | null {
  const { rule, instruction } = diagnosticRule(diagnosis.weaknessKind);
  const digest = shortHash(`${targetId}|${diagnosis.weaknessKind}|${category}`);
  switch (type) {
    case 'instruction': {
      return instructionPayloadFor(targetId, diagnosis, weakness, category);
    }
    case 'context_policy': {
      if (targetId === 'memory.context_retrieval_policy') {
        const policy: ContextPolicyPayload = {
          kind: 'context_policy',
          recallMaxChars: 1000,
          includeFacts: true,
          includeLessons: true,
          includeProcedures: true,
          categoryOverrides: weakness?.categories.length
            ? { [category]: { recallMaxChars: 1000, includeFacts: true, includeLessons: true } }
            : undefined,
        };
        return policy;
      }
      if (targetId === 'context.compilation_policy') {
        return {
          kind: 'context_policy',
          optionalShare: 0.85,
          retrievalLimit: 6,
          compilationMode: 'baseline',
        } satisfies ContextPolicyPayload;
      }
      return {
        kind: 'context_policy',
        recallMaxChars: 1000,
        includeFacts: true,
        includeLessons: true,
        includeProcedures: false,
      } satisfies ContextPolicyPayload;
    }
    case 'rlm_policy': {
      const offset = diagnosis.weaknessKind === 'rlm_overhead' ? 0.05 : -0.05;
      return {
        kind: 'rlm_policy',
        id: `rsi-rlm-${digest}`.slice(0, 64),
        pressureThresholdOffset: offset,
        maxDepth: 2,
        maxCalls: 10,
        maxModelCalls: 6,
        decompose: diagnosis.weaknessKind === 'rlm_underused' ? 'multi_source' : 'auto',
      } satisfies RlmPolicyPayload;
    }
    case 'verification_policy': {
      return {
        kind: 'verification_policy',
        id: `rsi-verify-${digest}`.slice(0, 64),
        mode: diagnosis.weaknessKind === 'verification_skipped' ? 'evidence_first' : 'post_edit_check',
        requireEvidenceBeforeClaim: true,
        categories: weakness?.categories.length ? weakness.categories : [category],
      } satisfies VerificationPolicyPayload;
    }
    case 'research_strategy': {
      return {
        kind: 'research_strategy',
        id: `rsi-research-${digest}`.slice(0, 64),
        instructions: 'Decompose the question into subquestions, open and inspect several independent sources, compare conflicts, and verify each citation verbatim before synthesizing.',
        maxQueries: 4,
        requireSourceOpen: true,
        sourceDiversity: 'high',
        verifyCitations: true,
        categories: ['research'],
      } satisfies ResearchStrategyPayload;
    }
    case 'swarm_recipe': {
      return {
        kind: 'swarm_recipe',
        id: `rsi-swarm-${digest}`.slice(0, 64),
        specialists: ['researcher', 'synthesizer', 'verifier'],
        maxAgents: 4,
        requireSynthesis: true,
        instructions: 'Assign independent subproblems, share bounded findings with provenance, and synthesize with explicit verification of conflicting claims.',
        categories: weakness?.categories.length ? weakness.categories : ['analysis'],
      } satisfies SwarmRecipePayload;
    }
    case 'skill_definition': {
      const tag = `${slug(diagnosis.weaknessKind)}-${digest}`.slice(0, 34);
      return {
        kind: 'skill_definition',
        name: `rsi-${tag}`.slice(0, 64),
        description: `Validated procedure for ${diagnosis.weaknessKind.replace(/_/g, ' ')} derived from diagnosed runs.`,
        instructions: `${instruction} Work through the task in small verified steps, inspect tool results before retrying, and finish only after the completion check passes.`,
        triggers: [category, diagnosis.weaknessKind.replace(/_/g, ' ')],
        categories: weakness?.categories.length ? weakness.categories : [category],
      } satisfies SkillDefinitionPayload;
    }
    case 'workflow_recipe': {
      return {
        kind: 'workflow_recipe',
        id: `rsi-workflow-${digest}`.slice(0, 64),
        name: `Verified ${diagnosis.weaknessKind.replace(/_/g, ' ')} workflow`,
        description: `Workflow addressing ${diagnosis.weaknessKind.replace(/_/g, ' ')} with explicit verification.`,
        steps: [
          'State the concrete completion criteria and the smallest affected surface.',
          'Make the smallest change or gather the smallest evidence that addresses it.',
          'Verify the result with a focused check or read-back and record what was observed.',
          'Report the outcome and remaining uncertainty without overclaiming.',
        ],
        categories: weakness?.categories.length ? weakness.categories : [category],
      } satisfies WorkflowRecipePayload;
    }
    case 'routing_recommendation': {
      return {
        kind: 'routing_recommendation',
        id: `rsi-routing-${digest}`.slice(0, 64),
        category,
        reasoningEffort: diagnosis.weaknessKind === 'slow_runs' || diagnosis.weaknessKind === 'token_bloat' ? 'low' : 'medium',
        notes: `Advisory recommendation for ${diagnosis.weaknessKind.replace(/_/g, ' ')}; explicit user model choices and BYOK stay authoritative.`,
      } satisfies RoutingRecommendationPayload;
    }
    case 'behavior_patch': {
      const categories = weakness?.categories.length ? weakness.categories : [category];
      switch (targetId) {
        case 'harness.prompt.verification':
          return {
            kind: 'behavior_patch',
            patch: {
              knob: 'prompt.verification',
              value: diagnosis.weaknessKind === 'verification_skipped' ? 'evidence_first' : 'post_edit_check',
              categories,
            },
          } satisfies BehaviorPatchPayload;
        case 'harness.prompt.tool_use':
          return {
            kind: 'behavior_patch',
            patch: {
              knob: 'prompt.tool_use',
              value: diagnosis.weaknessKind === 'invalid_arguments' ? 'schema_first' : 'inspect_before_retry',
              categories,
            },
          } satisfies BehaviorPatchPayload;
        case 'harness.prompt.context':
          return {
            kind: 'behavior_patch',
            patch: {
              knob: 'prompt.context',
              value: diagnosis.weaknessKind === 'search_thin' ? 'search_before_open' : 'outline_first',
              categories,
            },
          } satisfies BehaviorPatchPayload;
        case 'harness.prompt.strategy':
          return {
            kind: 'behavior_patch',
            patch: {
              knob: 'prompt.strategy',
              value: {
                id: `rsi-strategy-${digest}`.slice(0, 64),
                rule: rule.slice(0, 320),
                categories,
              },
              categories,
            },
          } satisfies BehaviorPatchPayload;
        case 'harness.retry.repeat_advice':
          return {
            kind: 'behavior_patch',
            patch: { knob: 'retry.repeat_advice', value: 2, categories },
          } satisfies BehaviorPatchPayload;
        case 'harness.rlm.threshold':
          return {
            kind: 'behavior_patch',
            patch: {
              knob: 'rlm.threshold',
              value: diagnosis.weaknessKind === 'rlm_underused' ? 0.65 : 0.95,
              categories,
            },
          } satisfies BehaviorPatchPayload;
        default:
          return null;
      }
    }
    case 'meta_policy':
      return null;
    case 'source_patch':
      return null;
  }
  return null;
}

export interface SynthesisInput {
  diagnoses: readonly DiagnosisRecord[];
  hypotheses?: readonly HypothesisSpec[];
  backlog?: readonly ImprovementOpportunity[];
  weaknesses: readonly Weakness[];
  activeTargets?: readonly string[];
  stagedTargets?: readonly string[];
  sourcePatchProposer?: (input: { diagnosis: DiagnosisRecord; hypothesis: HypothesisSpec; targetId: string }) => SourcePatchPayload | null;
  maxDrafts?: number;
}

/**
 * Build at most one draft per candidate target, preferring the selected target
 * of each diagnosis and including competing targets when their payload can be
 * constructed validly. Output is deterministic for the same diagnosis input.
 */
export function synthesizeArtifactDrafts(input: SynthesisInput): ArtifactDraft[] {
  const weaknessById = new Map(input.weaknesses.map((weakness) => [weakness.id, weakness] as const));
  const skip = new Set([...(input.activeTargets ?? []), ...(input.stagedTargets ?? [])]);
  const drafts: ArtifactDraft[] = [];
  const seenTargets = new Set<string>();
  const maxDrafts = Math.min(20, Math.max(1, input.maxDrafts ?? 12));
  const hypothesesByDiagnosis = new Map<string, HypothesisSpec[]>();
  for (const hypothesis of input.hypotheses ?? []) {
    const list = hypothesesByDiagnosis.get(hypothesis.diagnosisId) ?? [];
    list.push(hypothesis);
    hypothesesByDiagnosis.set(hypothesis.diagnosisId, list);
  }

  const pushDraft = (
    targetId: string,
    diagnosis: DiagnosisRecord,
    hypothesis: HypothesisSpec | null,
    origin: 'heuristic' | 'reflective',
  ): void => {
    if (drafts.length >= maxDrafts || seenTargets.has(targetId) || skip.has(targetId)) return;
    const target = getImprovementTarget(targetId);
    if (!target || !target.supported || target.riskClass === 'D' || target.activation === 'forbidden') return;
    const type = preferredType(targetId, target.allowedChangeTypes);
    if (!type) return;
    const weakness = weaknessById.get(diagnosis.weaknessId);
    const category = primaryCategory(weakness, diagnosis);
    if (type === 'source_patch') {
      if (!input.sourcePatchProposer || !hypothesis) return;
      const proposed = input.sourcePatchProposer({ diagnosis, hypothesis, targetId });
      if (!proposed) return;
      drafts.push({
        targetId,
        type,
        payload: proposed,
        note: `Reviewable patch proposed for ${targetId}; requires CI and human approval.`,
        provenance: {
          hypothesisId: hypothesis.id,
          candidateId: null,
          origin,
          parentIds: [],
          generation: 0,
          weaknessId: diagnosis.weaknessId,
          evidenceIds: diagnosis.evidence.experienceIds.slice(0, 8),
        },
      });
      seenTargets.add(targetId);
      return;
    }
    const payload = buildPayload(targetId, type, diagnosis, weakness, category);
    if (!payload) return;
    drafts.push({
      targetId,
      type,
      payload,
      note: hypothesis
        ? `Generated from hypothesis: ${hypothesis.intervention}`
        : `Generated from diagnosis: ${diagnosis.symptom}`,
      provenance: {
        hypothesisId: hypothesis?.id ?? null,
        candidateId: null,
        origin,
        parentIds: [],
        generation: 0,
        weaknessId: diagnosis.weaknessId,
        evidenceIds: diagnosis.evidence.experienceIds.slice(0, 8),
      },
    });
    seenTargets.add(targetId);
  };

  for (const diagnosis of input.diagnoses) {
    const hypotheses = hypothesesByDiagnosis.get(diagnosis.id) ?? [];
    if (hypotheses.length > 0) {
      for (const hypothesis of hypotheses) pushDraft(hypothesis.targetId, diagnosis, hypothesis, 'reflective');
    }
    pushDraft(diagnosis.selectedCause.targetId, diagnosis, null, 'heuristic');
  }
  return drafts;
}

export { artifactTypeForTarget };
