/**
 * Structured root-cause diagnosis, competing hypotheses and opportunity
 * prioritisation.
 *
 * Existing `diagnose()` finds symptoms (weakness kinds with evidence). RSI-X
 * does not jump from a symptom straight to a prompt edit: it builds a
 * diagnosis record with affected runtime paths, competing causal hypotheses,
 * evidence and counter-signals, selects the most likely cause, estimates impact
 * and recurrence, names the smallest suitable intervention, and defines how
 * that intervention will be tested.
 */

import { uuidv7 } from '../../lib/uuid';
import type { RunExperience, TaskCategory, Weakness, WeaknessKind } from '../types';
import { isObservedTool } from '../learning/collector';
import { getImprovementTarget, type ImprovementDomain } from './targets';

export interface CompetingHypothesis {
  id: string;
  targetId: string;
  cause: string;
  mechanism: string;
  confidence: number;
  supportingSignals: string[];
  contradictingSignals: string[];
}

export interface DiagnosisTestPlan {
  method: string;
  requiredTests: string[];
  benchmarkTasks: string[];
  minimumSamples: number;
}

export interface DiagnosisRecord {
  id: string;
  weaknessId: string;
  weaknessKind: WeaknessKind;
  symptom: string;
  affectedRuntimePaths: string[];
  evidence: {
    experienceIds: string[];
    tools: string[];
    failureSignatures: string[];
    sampleSize: number;
  };
  competingHypotheses: CompetingHypothesis[];
  selectedCause: CompetingHypothesis;
  impact: number;
  recurrence: number;
  confidence: number;
  smallestIntervention: {
    targetId: string;
    intervention: string;
    rationale: string;
  };
  testPlan: DiagnosisTestPlan;
  createdAt: number;
}

export interface HypothesisSpec {
  id: string;
  diagnosisId: string;
  weaknessId: string;
  problem: string;
  why: string;
  intervention: string;
  targetId: string;
  expectedBenefit: string;
  benchmark: string;
  potentialRegressions: string[];
  requiredEvidence: string[];
  deploymentStrategy: string;
  confidence: number;
  createdAt: number;
}

export type BacklogWeights = {
  frequency: number;
  severity: number;
  impact: number;
  confidence: number;
  cost: number;
};

export const DEFAULT_BACKLOG_WEIGHTS: BacklogWeights = {
  frequency: 0.2,
  severity: 0.2,
  impact: 0.25,
  confidence: 0.2,
  cost: 0.15,
};

export interface ImprovementOpportunity {
  id: string;
  domain: ImprovementDomain;
  targetId: string;
  weaknessIds: string[];
  diagnosisIds: string[];
  title: string;
  summary: string;
  score: number;
  frequency: number;
  severity: number;
  userImpact: number;
  reliabilityImpact: number;
  recurrence: number;
  improvementPotential: number;
  implementationCost: number;
  evaluationCost: number;
  regressionRisk: number;
  confidence: number;
  createdAt: number;
}

export interface DiagnosisOptions {
  now?: number;
  windowMs?: number;
  weights?: Partial<BacklogWeights>;
  activeTargets?: readonly string[];
  maxDiagnoses?: number;
}

const DEFAULT_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

interface CauseTemplate {
  targetId: string;
  cause: string;
  mechanism: string;
  baseConfidence: number;
  intervention: string;
  regressions: string[];
}

interface WeaknessPlaybook {
  paths: string[];
  benchmarkTasks: string[];
  hypotheses: CauseTemplate[];
}

const PLAYBOOKS: Record<WeaknessKind, WeaknessPlaybook> = {
  verification_skipped: {
    paths: ['src/intelligence/runtime.ts', 'src/agent/runner.ts', 'src/intelligence/rsi/catalog.ts'],
    benchmarkTasks: ['coding:fix-with-check', 'coding:multi-file-edit', 'verification:claim-with-evidence'],
    hypotheses: [
      {
        targetId: 'harness.prompt.verification',
        cause: 'Verification guidance is missing or too weak in the rendered harness prompt.',
        mechanism: 'Runs that mutated files do not receive an explicit read-back or check step before completion.',
        baseConfidence: 0.55,
        intervention: 'Tighten the verification prompt setting or add a verification policy artifact.',
        regressions: ['Extra verification tokens', 'Longer runs'],
      },
      {
        targetId: 'verification.policy',
        cause: 'Completion criteria do not require evidence before claiming success.',
        mechanism: 'The runtime treats a closed turn as complete without a passing command or read-back.',
        baseConfidence: 0.32,
        intervention: 'Adopt a verification policy that requires concrete evidence before completion claims.',
        regressions: ['More tool calls', 'Longer latency'],
      },
      {
        targetId: 'verification.test_selection',
        cause: 'Agents do not know which targeted checks to run for the edited surface.',
        mechanism: 'Prompt guidance lacks a mapping from changed files to focused tests.',
        baseConfidence: 0.22,
        intervention: 'Add focused test-selection guidance for common change surfaces.',
        regressions: ['Narrow tests can miss cross-module regressions'],
      },
      {
        targetId: 'source.agent_runner',
        cause: 'Agent Runner lifecycle closes before the verification step completes.',
        mechanism: 'Execution-state handling drops the pending-check state.',
        baseConfidence: 0.12,
        intervention: 'Propose a reviewable patch to the runner lifecycle; never hot-patch.',
        regressions: ['Runner changes affect every task'],
      },
    ],
  },
  tool_failure_rate: {
    paths: ['src/intelligence/runtime.ts', 'src/agent/runner.ts', 'src/server/tools', 'src/lib/tool-router.ts'],
    benchmarkTasks: ['tools:invalid-args-recovery', 'tools:transient-retry', 'agent:file-edit-loop'],
    hypotheses: [
      {
        targetId: 'tools.guidance',
        cause: 'Tool usage guidance does not tell the agent to inspect errors before retrying.',
        mechanism: 'Agents retry failing calls with the same shape instead of changing arguments.',
        baseConfidence: 0.45,
        intervention: 'Add tool-scoped instruction guidance for error inspection and repair.',
        regressions: ['Longer tool loops', 'More tokens'],
      },
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'The prompt.tool_use harness setting is poorly matched to the failing tool.',
        mechanism: 'Rendered tool instructions do not cover argument validation or sequencing.',
        baseConfidence: 0.38,
        intervention: 'Adjust the tool-use harness prompt slot.',
        regressions: ['Over-constrained tool use'],
      },
      {
        targetId: 'harness.retry.repeat_advice',
        cause: 'Repeat-call advisory is too late or too weak.',
        mechanism: 'Loops are only flagged after the budget is already stressed.',
        baseConfidence: 0.2,
        intervention: 'Change the repeat-advice threshold.',
        regressions: ['Early advice can interrupt legitimate retries'],
      },
      {
        targetId: 'source.tool_implementation',
        cause: 'The tool implementation or schema rejects valid arguments.',
        mechanism: 'Argument validation in the tool adapter is stricter than the schema description.',
        baseConfidence: 0.18,
        intervention: 'Propose a reviewable patch to the tool implementation with regression tests.',
        regressions: ['Tool contract changes affect all callers'],
      },
    ],
  },
  invalid_arguments: {
    paths: ['src/server/tools', 'src/agent/runner.ts', 'src/intelligence/runtime.ts'],
    benchmarkTasks: ['tools:schema-argument-shape', 'tools:required-field-repair'],
    hypotheses: [
      {
        targetId: 'tools.guidance',
        cause: 'Agents lack clear guidance on required arguments and schema shapes.',
        mechanism: 'Tool descriptions and guidance omit constraints that validation enforces.',
        baseConfidence: 0.48,
        intervention: 'Add schema-first tool guidance.',
        regressions: ['More verbose prompts'],
      },
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'Tool-use prompt slot does not emphasise schema validation.',
        mechanism: 'The current tool-use discipline allows speculative calls.',
        baseConfidence: 0.35,
        intervention: 'Switch tool-use discipline to schema-first.',
        regressions: ['Slower first tool call'],
      },
      {
        targetId: 'source.tool_implementation',
        cause: 'Tool input schema and runtime validation disagree.',
        mechanism: 'The adapter expects fields the schema does not document.',
        baseConfidence: 0.25,
        intervention: 'Propose a reviewable patch aligning schema and validation.',
        regressions: ['Contract change across callers'],
      },
    ],
  },
  repeated_identical_calls: {
    paths: ['src/agent/runner.ts', 'src/intelligence/runtime.ts', 'src/agent/execution-state.ts'],
    benchmarkTasks: ['agent:repeated-tool-call-loop', 'agent:state-preserving-retry'],
    hypotheses: [
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'Tool-result classification is not fed back into the next planning step.',
        mechanism: 'The agent repeats a call because it does not recognise the previous result as final.',
        baseConfidence: 0.36,
        intervention: 'Add tool-use guidance to inspect the previous result before repeating a call.',
        regressions: ['Too much narrative before small calls'],
      },
      {
        targetId: 'tools.guidance',
        cause: 'Missing operation identity makes retries look like new operations.',
        mechanism: 'Agents cannot tell a cached result from a fresh failure.',
        baseConfidence: 0.32,
        intervention: 'Add guidance to state the expected result identity before retrying.',
        regressions: ['Prompt growth'],
      },
      {
        targetId: 'harness.retry.repeat_advice',
        cause: 'Weak loop detection / retry advisory.',
        mechanism: 'The repeat threshold is higher than the observed failure loop length.',
        baseConfidence: 0.3,
        intervention: 'Lower the repeat-call advisory threshold.',
        regressions: ['Legitimate retries interrupted'],
      },
      {
        targetId: 'source.agent_runner',
        cause: 'Runner loses execution state between steps, so a completed call is repeated.',
        mechanism: 'Result state is not carried across the loop boundary.',
        baseConfidence: 0.2,
        intervention: 'Propose a reviewable patch that preserves operation identity across steps.',
        regressions: ['Runner-wide behaviour change'],
      },
    ],
  },
  budget_exhausted: {
    paths: ['src/agent/runner.ts', 'src/intelligence/runtime.ts', 'src/context-intelligence/budget.ts'],
    benchmarkTasks: ['agent:budget-aware-tool-loop', 'efficiency:context-budget'],
    hypotheses: [
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'Tool calls are not sequenced from cheapest to most expensive.',
        mechanism: 'Agents spend the budget on broad calls before targeted ones.',
        baseConfidence: 0.45,
        intervention: 'Add tool-use guidance for budget-aware sequencing.',
        regressions: ['Missed broad checks'],
      },
      {
        targetId: 'efficiency.context_budget',
        cause: 'Context/recall allocation is larger than needed.',
        mechanism: 'Fixed recall budgets crowd out reasoning budget.',
        baseConfidence: 0.32,
        intervention: 'Tighten the context retrieval budget policy.',
        regressions: ['Lost relevant context'],
      },
      {
        targetId: 'harness.retry.repeat_advice',
        cause: 'Unnecessary retries consume the step budget.',
        mechanism: 'The repeat threshold allows repeated identical tool calls.',
        baseConfidence: 0.24,
        intervention: 'Adjust repeat-call advisory threshold.',
        regressions: ['Interrupted legitimate retries'],
      },
    ],
  },
  rlm_overhead: {
    paths: ['src/intelligence/rlm', 'src/intelligence/runtime.ts', 'src/intelligence/rsi/catalog.ts'],
    benchmarkTasks: ['rlm:recursive-overhead-vs-direct', 'rlm:context-pressure-selection'],
    hypotheses: [
      {
        targetId: 'harness.rlm.threshold',
        cause: 'RLM pressure threshold is set too low, activating recursion on small contexts.',
        mechanism: 'Direct execution would solve the task cheaper than recursive decomposition.',
        baseConfidence: 0.5,
        intervention: 'Raise the RLM pressure threshold.',
        regressions: ['Large contexts stay on direct execution'],
      },
      {
        targetId: 'rlm.strategy_policy',
        cause: 'RLM recursion budget and decomposition policy are too permissive.',
        mechanism: 'Extra recursive calls do not add evidence and inflate tokens.',
        baseConfidence: 0.44,
        intervention: 'Reduce max depth/calls in the RLM strategy policy.',
        regressions: ['Under-powered recursion on genuinely hard tasks'],
      },
      {
        targetId: 'source.agent_runner',
        cause: 'Context pressure is overestimated by the runner.',
        mechanism: 'A large but well-structured context is misclassified as overloaded.',
        baseConfidence: 0.16,
        intervention: 'Propose a reviewable patch to pressure estimation.',
        regressions: ['Runner-wide change'],
      },
    ],
  },
  rlm_underused: {
    paths: ['src/intelligence/rlm', 'src/intelligence/runtime.ts'],
    benchmarkTasks: ['rlm:multi-source-context-pressure', 'rlm:compare-direct-vs-recursive'],
    hypotheses: [
      {
        targetId: 'harness.rlm.threshold',
        cause: 'RLM pressure threshold is too high for the workspace sizes being served.',
        mechanism: 'Complex multi-source tasks run directly and hit context limits.',
        baseConfidence: 0.5,
        intervention: 'Lower the RLM pressure threshold.',
        regressions: ['Unnecessary recursive calls on simple tasks'],
      },
      {
        targetId: 'rlm.strategy_policy',
        cause: 'RLM strategy does not decompose multi-source tasks effectively.',
        mechanism: 'Direct calls overload the context window when recursion would isolate sources.',
        baseConfidence: 0.36,
        intervention: 'Enable multi-source decomposition in the RLM policy.',
        regressions: ['More calls and tokens on some tasks'],
      },
    ],
  },
  search_thin: {
    paths: ['src/server/executors/research-executor.ts', 'src/research', 'src/intelligence/runtime.ts'],
    benchmarkTasks: ['research:multi-source-evidence', 'research:citation-grounding', 'research:query-breadth'],
    hypotheses: [
      {
        targetId: 'research.strategy',
        cause: 'Research strategy stops after too few sources or does not inspect them.',
        mechanism: 'Searches return snippets, but the run synthesises before opening sources.',
        baseConfidence: 0.5,
        intervention: 'Adopt a research strategy requiring source inspection and broader queries.',
        regressions: ['Higher research cost and latency'],
      },
      {
        targetId: 'harness.prompt.context',
        cause: 'Context-inspection guidance does not encourage reading beyond the snippet.',
        mechanism: 'The agent settles on the first search result page.',
        baseConfidence: 0.28,
        intervention: 'Switch context prompt to search-before-open guidance.',
        regressions: ['More tool calls'],
      },
      {
        targetId: 'source.tool_implementation',
        cause: 'Web search adapter truncates or drops source content.',
        mechanism: 'The retrieval boundary discards evidence before the model sees it.',
        baseConfidence: 0.16,
        intervention: 'Propose a reviewable retrieval patch.',
        regressions: ['Adapter-wide change'],
      },
    ],
  },
  research_depth_insufficient: {
    paths: ['src/server/executors/research-executor.ts', 'src/research', 'src/server/executors/swarm-executor.ts'],
    benchmarkTasks: ['research:deep-continuation', 'research:source-diversity', 'research:citation-verification'],
    hypotheses: [
      {
        targetId: 'research.strategy',
        cause: 'Research plan does not decompose the question or continue after the first pass.',
        mechanism: 'Question decomposition and continuation are left implicit.',
        baseConfidence: 0.52,
        intervention: 'Adopt a research strategy with explicit decomposition and continuation.',
        regressions: ['Higher token use'],
      },
      {
        targetId: 'swarm.recipe',
        cause: 'Parallel research specialists are not coordinated or synthesised.',
        mechanism: 'A single researcher covers all subquestions without handoff rules.',
        baseConfidence: 0.24,
        intervention: 'Use a research swarm recipe with synthesis requirements.',
        regressions: ['More agents do not automatically improve results'],
      },
      {
        targetId: 'harness.prompt.strategy',
        cause: 'No targeted strategy rule rewards deeper evidence collection.',
        mechanism: 'The harness prompt does not state a depth expectation.',
        baseConfidence: 0.22,
        intervention: 'Add a research strategy rule.',
        regressions: ['Prompt growth'],
      },
    ],
  },
  slow_runs: {
    paths: ['src/agent/runner.ts', 'src/intelligence/runtime.ts', 'src/context-intelligence/compiler.ts'],
    benchmarkTasks: ['efficiency:latency-budget', 'agent:tool-sequencing'],
    hypotheses: [
      {
        targetId: 'efficiency.context_budget',
        cause: 'Context preparation allocates more tokens and retrieval work than needed.',
        mechanism: 'Large recall budgets and long prompts slow each step.',
        baseConfidence: 0.4,
        intervention: 'Tighten context retrieval budget while preserving quality guardrails.',
        regressions: ['Lost relevant context'],
      },
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'Tool calls are broad and repeated instead of targeted.',
        mechanism: 'The agent rescans the workspace instead of inspecting changed files.',
        baseConfidence: 0.36,
        intervention: 'Add targeted tool-use guidance.',
        regressions: ['Missed context'],
      },
      {
        targetId: 'source.agent_runner',
        cause: 'Runner performs redundant work between steps.',
        mechanism: 'Execution state is rebuilt instead of reused.',
        baseConfidence: 0.14,
        intervention: 'Propose a reviewable runner patch.',
        regressions: ['Runner-wide change'],
      },
    ],
  },
  category_degradation: {
    paths: ['src/intelligence/runtime.ts', 'src/intelligence/rsi/catalog.ts', 'src/server/executors/chat-executor.ts'],
    benchmarkTasks: ['chat:category-quality', 'skills:category-selection', 'workflow:category-procedure'],
    hypotheses: [
      {
        targetId: 'harness.prompt.strategy',
        cause: 'No targeted strategy rule covers the degraded category.',
        mechanism: 'Generic instructions do not address the category-specific failure pattern.',
        baseConfidence: 0.44,
        intervention: 'Add a category-scoped strategy rule or instruction artifact.',
        regressions: ['Rule may overfit one category'],
      },
      {
        targetId: 'skills.skill_definition',
        cause: 'No relevant skill is available or selected for this category.',
        mechanism: 'The skill composer has no matching trigger or versioned definition.',
        baseConfidence: 0.3,
        intervention: 'Stage a versioned skill definition for held-out evaluation.',
        regressions: ['Skill may be selected too broadly'],
      },
      {
        targetId: 'skills.workflow_recipe',
        cause: 'The workflow procedure for this category is missing steps.',
        mechanism: 'Runs skip verification or synthesis stages.',
        baseConfidence: 0.28,
        intervention: 'Stage a workflow recipe covering the missing stages.',
        regressions: ['Rigid steps may not fit every task'],
      },
    ],
  },
  user_correction_rate: {
    paths: ['src/intelligence/runtime.ts', 'src/intelligence/learning/memory.ts', 'src/agent/runner.ts'],
    benchmarkTasks: ['chat:follow-up-correction', 'memory:recall-relevant-preference', 'chat:instruction-clarity'],
    hypotheses: [
      {
        targetId: 'harness.instruction',
        cause: 'Instruction clarity is insufficient for the corrected task type.',
        mechanism: 'Repeated corrections target a missing rule that the prompt never states.',
        baseConfidence: 0.4,
        intervention: 'Add a bounded instruction artifact addressing the recurring correction.',
        regressions: ['Prompt growth', 'Overfitting to one correction'],
      },
      {
        targetId: 'memory.context_retrieval_policy',
        cause: 'Relevant facts or lessons are not recalled into context.',
        mechanism: 'The recall policy drops facts/lessons or uses too small a budget.',
        baseConfidence: 0.34,
        intervention: 'Adjust recall policy to include relevant lessons/facts within bounds.',
        regressions: ['Irrelevant context'],
      },
      {
        targetId: 'harness.prompt.strategy',
        cause: 'A targeted strategy rule for the corrected category is missing.',
        mechanism: 'The same avoidable mistake recurs across runs in this category.',
        baseConfidence: 0.26,
        intervention: 'Add a strategy rule for the category.',
        regressions: ['Category overfit'],
      },
    ],
  },
  token_bloat: {
    paths: ['src/intelligence/runtime.ts', 'src/context-intelligence/compiler.ts', 'src/intelligence/learning/memory.ts'],
    benchmarkTasks: ['efficiency:token-budget', 'context:compiler-compression'],
    hypotheses: [
      {
        targetId: 'efficiency.context_budget',
        cause: 'Recall and context compilation admit more material than needed.',
        mechanism: 'Token use grows without a corresponding quality gain.',
        baseConfidence: 0.46,
        intervention: 'Tighten recall/context policy within bounded limits.',
        regressions: ['Missing context', 'Quality loss on complex tasks'],
      },
      {
        targetId: 'harness.prompt.strategy',
        cause: 'The strategy prompt encourages overly verbose output.',
        mechanism: 'Responses include long restatements before the answer.',
        baseConfidence: 0.3,
        intervention: 'Add a concise-output strategy rule.',
        regressions: ['Under-explained answers'],
      },
      {
        targetId: 'rlm.strategy_policy',
        cause: 'RLM recursion adds tokens without improving outcomes.',
        mechanism: 'Recursive calls repeat work already done directly.',
        baseConfidence: 0.24,
        intervention: 'Reduce RLM recursion budget.',
        regressions: ['Weaker recursive reasoning'],
      },
    ],
  },
  provider_failures: {
    paths: ['src/models/router.ts', 'src/adapters', 'src/intelligence/runtime.ts'],
    benchmarkTasks: ['provider:fallback-compatibility', 'provider:byok-respected', 'provider:retry-bounded'],
    hypotheses: [
      {
        targetId: 'routing.recommendation',
        cause: 'The current model recommendation is a poor fit for the failing category.',
        mechanism: 'The selected model fails or rejects calls for this task shape.',
        baseConfidence: 0.46,
        intervention: 'Stage a category-scoped routing recommendation; explicit user model choices still win.',
        regressions: ['Wrong recommendation sends work to an unsuitable model'],
      },
      {
        targetId: 'source.provider_adapter',
        cause: 'The provider adapter mishandles an error or response shape.',
        mechanism: 'Retries or error classification do not match the provider contract.',
        baseConfidence: 0.34,
        intervention: 'Propose a reviewable adapter patch with contract tests.',
        regressions: ['Adapter change affects all calls to that provider'],
      },
      {
        targetId: 'harness.prompt.tool_use',
        cause: 'Tool-call format is not adapted to the provider capabilities.',
        mechanism: 'Calls fail validation on providers with stricter tool schemas.',
        baseConfidence: 0.2,
        intervention: 'Adjust tool-use guidance for schema-first calls.',
        regressions: ['Prompt overhead'],
      },
    ],
  },
  integration_contract_failure: {
    paths: ['src/server', 'src/browser', 'src/intelligence/runtime.ts', 'src/intelligence/outcome.ts'],
    benchmarkTasks: ['integration:browser-server-parity', 'integration:contract-consumption', 'integration:event-projection'],
    hypotheses: [
      {
        targetId: 'integration.contract_patch',
        cause: 'Producer and consumer disagree on a persisted or streamed contract.',
        mechanism: 'A field is renamed or omitted between runtimes, so consumption silently fails.',
        baseConfidence: 0.5,
        intervention: 'Propose a reviewable contract patch with parity tests; never auto-activate.',
        regressions: ['Cross-runtime change requires CI and human review'],
      },
      {
        targetId: 'skills.workflow_recipe',
        cause: 'The workflow step that verifies the projection contract is missing.',
        mechanism: 'Runs do not read back the persisted projection after writing it.',
        baseConfidence: 0.26,
        intervention: 'Add a workflow step that verifies the contract projection.',
        regressions: ['Extra verification cost'],
      },
      {
        targetId: 'harness.instruction',
        cause: 'Execution guidance does not say to validate the contract boundary.',
        mechanism: 'Agents assume a write succeeded without reading it back.',
        baseConfidence: 0.24,
        intervention: 'Add an integration-boundary instruction artifact.',
        regressions: ['Prompt growth'],
      },
    ],
  },
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function confidenceOfHypothesis(value: number): number {
  return Math.round(clamp01(value) * 100) / 100;
}

function evidenceExperiences(
  weakness: Weakness,
  experiences: readonly RunExperience[],
  windowMs: number,
  now: number,
): RunExperience[] {
  const inWindow = experiences.filter((experience) => now - experience.finishedAt <= windowMs);
  const ids = new Set(weakness.evidence);
  const direct = inWindow.filter((experience) => ids.has(experience.id));
  return direct.length > 0 ? direct : inWindow.filter((experience) => experience.category && weakness.categories.includes(experience.category));
}

function adjustConfidences(
  weakness: Weakness,
  evidence: readonly RunExperience[],
  templates: readonly CauseTemplate[],
): CompetingHypothesis[] {
  const total = Math.max(1, evidence.length);
  const failed = evidence.filter((experience) => experience.outcome === 'failed' || experience.outcome === 'aborted').length;
  const verified = evidence.filter((experience) => experience.verificationPassed === true || experience.outcome === 'verified').length;
  const corrections = evidence.filter((experience) => experience.feedback === 'correction' || experience.feedback === 'rejection').length;
  const toolErrors = evidence.reduce((sum, experience) => sum + experience.tools.filter((tool) => isObservedTool(tool) && tool.status !== 'success' && tool.status !== 'reused').length, 0);
  const validationErrors = evidence.reduce((sum, experience) => sum + experience.tools.filter((tool) => isObservedTool(tool) && tool.errorCategory === 'validation').length, 0);
  const researchRuns = evidence.filter((experience) => experience.category === 'research').length;
  const repeatRuns = evidence.filter((experience) => experience.sequence.some((tool, index) => index > 0 && tool === experience.sequence[index - 1])).length;
  const rlmRuns = evidence.filter((experience) => experience.rlm.used).length;
  const rlmTokens = evidence.reduce((sum, experience) => sum + experience.rlm.tokens, 0);
  const totalTokens = evidence.reduce((sum, experience) => sum + experience.usage.totalTokens, 0);

  return templates.map((template) => {
    let confidence = template.baseConfidence;
    const supporting: string[] = [];
    const contradicting: string[] = [];
    switch (weakness.kind) {
      case 'verification_skipped':
        if (verified === 0) supporting.push('No evidence run has a passing verification record.');
        else contradicting.push(`${verified} evidence runs were verified, so guidance exists in some paths.`);
        break;
      case 'tool_failure_rate':
      case 'invalid_arguments':
        if (validationErrors > 0) supporting.push(`${validationErrors} tool calls failed schema validation.`);
        if (toolErrors === 0) contradicting.push('No tool-level errors were recorded in the evidence sample.');
        if (template.targetId === 'tools.guidance' || template.targetId === 'harness.prompt.tool_use') {
          if (validationErrors > 0) confidence += 0.08;
        }
        if (template.targetId === 'source.tool_implementation' && validationErrors === 0) confidence -= 0.08;
        break;
      case 'repeated_identical_calls':
      case 'budget_exhausted':
        if (repeatRuns > 0) supporting.push(`${repeatRuns}/${total} evidence runs repeated adjacent tool calls.`);
        if (template.targetId === 'harness.retry.repeat_advice') confidence += repeatRuns / total * 0.1;
        break;
      case 'search_thin':
      case 'research_depth_insufficient':
        if (researchRuns > 0) supporting.push(`${researchRuns}/${total} evidence runs came from the research surface.`);
        if (template.targetId === 'research.strategy') confidence += (researchRuns / total) * 0.14;
        break;
      case 'rlm_overhead':
        if (rlmRuns > 0 && totalTokens > 0) supporting.push(`RLM consumed ${Math.round((rlmTokens / totalTokens) * 100)}% of sampled tokens.`);
        if (rlmRuns === 0) contradicting.push('No evidence run used RLM.');
        break;
      case 'rlm_underused':
        if (rlmRuns === 0) supporting.push('No evidence run activated RLM despite pressure.');
        else contradicting.push(`${rlmRuns} evidence runs already used RLM.`);
        break;
      case 'user_correction_rate':
        if (corrections > 0) supporting.push(`${corrections}/${total} evidence runs received a correction or rejection signal.`);
        break;
      case 'slow_runs':
      case 'token_bloat':
        if (failed > 0) supporting.push(`${failed}/${total} evidence runs failed before completing.`);
        break;
      case 'provider_failures':
        if (failed > 0) supporting.push(`${failed}/${total} evidence runs failed in provider-facing paths.`);
        break;
      case 'integration_contract_failure':
        if (failed > 0) supporting.push(`${failed}/${total} evidence runs failed across a contract boundary.`);
        break;
      default:
        break;
    }
    if (template.targetId === 'harness.prompt.verification' && weakness.kind === 'verification_skipped') {
      confidence += 0.06;
    }
    if (template.targetId === 'memory.context_retrieval_policy' && corrections > 0) confidence += 0.05;
    return {
      id: uuidv7(),
      targetId: template.targetId,
      cause: template.cause,
      mechanism: template.mechanism,
      confidence: confidenceOfHypothesis(confidence),
      supportingSignals: supporting,
      contradictingSignals: contradicting,
    };
  }).sort((left, right) => right.confidence - left.confidence);
}

function domainOfTarget(targetId: string): ImprovementDomain {
  return getImprovementTarget(targetId)?.domain ?? 'harness';
}

export function analyzeWeaknesses(
  weaknesses: readonly Weakness[],
  experiences: readonly RunExperience[],
  options: DiagnosisOptions = {},
): DiagnosisRecord[] {
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const records: DiagnosisRecord[] = [];
  for (const weakness of weaknesses) {
    const playbook = PLAYBOOKS[weakness.kind];
    if (!playbook) continue;
    const evidence = evidenceExperiences(weakness, experiences, windowMs, now);
    const hypotheses = adjustConfidences(weakness, evidence, playbook.hypotheses);
    const selected = hypotheses[0];
    if (!selected) continue;
    const target = getImprovementTarget(selected.targetId);
    const severityWeight = weakness.severity === 'high' ? 1 : weakness.severity === 'medium' ? 0.65 : 0.35;
    const recurrence = clamp01(weakness.rate * 0.7 + Math.min(1, weakness.occurrences / 6) * 0.3);
    const impact = clamp01(severityWeight * 0.6 + Math.min(1, weakness.opportunities / 12) * 0.25 + (evidence.length / Math.max(1, weakness.occurrences)) * 0.15);
    const confidence = clamp01(
      selected.confidence * 0.7
      + Math.min(1, evidence.length / 3) * 0.2
      + (1 - selected.contradictingSignals.length * 0.1) * 0.1,
    );
    const record: DiagnosisRecord = {
      id: uuidv7(),
      weaknessId: weakness.id,
      weaknessKind: weakness.kind,
      symptom: weakness.description,
      affectedRuntimePaths: playbook.paths,
      evidence: {
        experienceIds: evidence.slice(0, 12).map((experience) => experience.id),
        tools: [...new Set(evidence.flatMap((experience) => experience.tools.map((tool) => tool.name)))].slice(0, 10),
        failureSignatures: [...new Set(evidence.map((experience) => experience.failureSignature).filter((value): value is string => Boolean(value)))].slice(0, 8),
        sampleSize: evidence.length,
      },
      competingHypotheses: hypotheses,
      selectedCause: selected,
      impact: Number(impact.toFixed(3)),
      recurrence: Number(recurrence.toFixed(3)),
      confidence: Number(confidence.toFixed(3)),
      smallestIntervention: {
        targetId: selected.targetId,
        intervention: playbook.hypotheses.find((entry) => entry.targetId === selected.targetId)?.intervention ?? chosenIntervention(selected.targetId),
        rationale: target?.supported
          ? `Target ${selected.targetId} is a ${target.riskClass}-class registered surface owned by ${target.owner}.`
          : 'Target is not registered as a supported improvement surface.',
      },
      testPlan: {
        method: target?.evaluationMethod ?? 'protected benchmark comparison',
        requiredTests: [...(target?.requiredTests ?? ['contract-validation'])],
        benchmarkTasks: playbook.benchmarkTasks,
        minimumSamples: selected.targetId.startsWith('source.') ? 4 : 6,
      },
      createdAt: now,
    };
    records.push(record);
  }
  const sorted = records.sort((left, right) => (right.impact * right.confidence) - (left.impact * left.confidence));
  return options.maxDiagnoses ? sorted.slice(0, options.maxDiagnoses) : sorted;
}

function chosenIntervention(targetId: string): string {
  const target = getImprovementTarget(targetId);
  return `Apply a validated ${target?.allowedChangeTypes[0] ?? 'artifact'} to ${targetId}.`;
}

export function buildImprovementBacklog(
  diagnoses: readonly DiagnosisRecord[],
  weaknesses: readonly Weakness[],
  options: DiagnosisOptions = {},
): ImprovementOpportunity[] {
  const now = options.now ?? Date.now();
  const weights: BacklogWeights = { ...DEFAULT_BACKLOG_WEIGHTS, ...(options.weights ?? {}) };
  const active = new Set(options.activeTargets ?? []);
  const weaknessById = new Map(weaknesses.map((weakness) => [weakness.id, weakness] as const));
  const grouped = new Map<string, DiagnosisRecord[]>();
  for (const diagnosis of diagnoses) {
    const list = grouped.get(diagnosis.selectedCause.targetId) ?? [];
    list.push(diagnosis);
    grouped.set(diagnosis.selectedCause.targetId, list);
  }
  const opportunities: ImprovementOpportunity[] = [];
  for (const [targetId, records] of grouped) {
    const target = getImprovementTarget(targetId);
    if (!target || !target.supported) continue;
    if (active.has(targetId)) continue;
    const relatedWeaknesses = records
      .map((record) => weaknessById.get(record.weaknessId))
      .filter((weakness): weakness is Weakness => Boolean(weakness));
    const frequency = clamp01(relatedWeaknesses.reduce((sum, weakness) => sum + Math.min(1, weakness.occurrences / 8), 0) / Math.max(1, relatedWeaknesses.length));
    const severity = clamp01(relatedWeaknesses.reduce((sum, weakness) => sum + (weakness.severity === 'high' ? 1 : weakness.severity === 'medium' ? 0.6 : 0.3), 0) / Math.max(1, relatedWeaknesses.length));
    const impact = records.reduce((sum, record) => sum + record.impact, 0) / records.length;
    const confidence = records.reduce((sum, record) => sum + record.confidence, 0) / records.length;
    const recurrence = records.reduce((sum, record) => sum + record.recurrence, 0) / records.length;
    const userImpact = clamp01(impact * 0.8 + severity * 0.2);
    const reliabilityImpact = clamp01(recurrence * 0.6 + severity * 0.4);
    const improvementPotential = clamp01(target.riskClass === 'C' ? 0.55 : 0.8);
    const implementationCost = target.riskClass === 'C' ? 0.85 : target.riskClass === 'B' ? 0.45 : 0.2;
    const evaluationCost = target.riskClass === 'C' ? 0.9 : target.riskClass === 'B' ? 0.55 : 0.3;
    const regressionRisk = target.riskClass === 'C' ? 0.75 : target.riskClass === 'B' ? 0.45 : 0.2;
    const score = clamp01(
      weights.frequency * frequency
      + weights.severity * severity
      + weights.impact * impact
      + weights.confidence * confidence
      + weights.cost * (1 - (implementationCost + evaluationCost) / 2)
      + 0.1 * improvementPotential
      - 0.1 * regressionRisk,
    );
    const first = records[0];
    opportunities.push({
      id: uuidv7(),
      domain: domainOfTarget(targetId),
      targetId,
      weaknessIds: [...new Set(records.map((record) => record.weaknessId))],
      diagnosisIds: records.map((record) => record.id),
      title: `Improve ${targetId} for ${first.weaknessKind.replace(/_/g, ' ')}`,
      summary: `${records.length} diagnosis record(s): ${first.symptom}`,
      score: Number(score.toFixed(3)),
      frequency: Number(frequency.toFixed(3)),
      severity: Number(severity.toFixed(3)),
      userImpact: Number(userImpact.toFixed(3)),
      reliabilityImpact: Number(reliabilityImpact.toFixed(3)),
      recurrence: Number(recurrence.toFixed(3)),
      improvementPotential: Number(improvementPotential.toFixed(3)),
      implementationCost: Number(implementationCost.toFixed(3)),
      evaluationCost: Number(evaluationCost.toFixed(3)),
      regressionRisk: Number(regressionRisk.toFixed(3)),
      confidence: Number(confidence.toFixed(3)),
      createdAt: now,
    });
  }
  return opportunities.sort((left, right) => right.score - left.score);
}

/** Build concrete, competing hypothesis specs from a diagnosis. */
export function generateHypotheses(diagnosis: DiagnosisRecord, now: number = Date.now()): HypothesisSpec[] {
  const targetCache = new Map<string, ReturnType<typeof getImprovementTarget>>();
  const specs: HypothesisSpec[] = [];
  const seen = new Set<string>();
  for (const hypothesis of diagnosis.competingHypotheses) {
    if (hypothesis.confidence < 0.1) continue;
    const target = targetCache.get(hypothesis.targetId) ?? getImprovementTarget(hypothesis.targetId);
    targetCache.set(hypothesis.targetId, target);
    if (!target || !target.supported) continue;
    const key = `${hypothesis.targetId}|${hypothesis.cause}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const template = PLAYBOOKS[diagnosis.weaknessKind]?.hypotheses.find((entry) => entry.targetId === hypothesis.targetId);
    specs.push({
      id: uuidv7(),
      diagnosisId: diagnosis.id,
      weaknessId: diagnosis.weaknessId,
      problem: diagnosis.symptom,
      why: `${hypothesis.cause} ${hypothesis.mechanism}`.trim(),
      intervention: template?.intervention ?? chosenIntervention(hypothesis.targetId),
      targetId: hypothesis.targetId,
      expectedBenefit: `Reduce ${diagnosis.weaknessKind.replace(/_/g, ' ')} (recurrence ${Math.round(diagnosis.recurrence * 100)}%, impact ${Math.round(diagnosis.impact * 100)}%).`,
      benchmark: diagnosis.testPlan.benchmarkTasks.join(', '),
      potentialRegressions: template?.regressions ?? ['Quality regression on held-out tasks'],
      requiredEvidence: [
        `At least ${diagnosis.testPlan.minimumSamples} paired samples`,
        ...target.requiredTests,
        'no guardrail violations',
      ],
      deploymentStrategy: target.activation === 'review_patch'
        ? 'Reviewable patch: sandboxed tests, CI and human approval; never hot-patched.'
        : target.riskClass === 'B'
          ? 'Staged rollout with approval and automatic rollback on regression.'
          : 'Staged activation with protected evaluation and rollback.',
      confidence: hypothesis.confidence,
      createdAt: now,
    });
  }
  return specs.sort((left, right) => right.confidence - left.confidence);
}

/** Convenience: one pass from weaknesses to diagnoses, hypotheses and backlog. */
export function planImprovements(
  weaknesses: readonly Weakness[],
  experiences: readonly RunExperience[],
  options: DiagnosisOptions = {},
): {
  diagnoses: DiagnosisRecord[];
  hypotheses: HypothesisSpec[];
  backlog: ImprovementOpportunity[];
} {
  const diagnoses = analyzeWeaknesses(weaknesses, experiences, options);
  const hypotheses = diagnoses.flatMap((diagnosis) => generateHypotheses(diagnosis, options.now ?? Date.now()));
  const backlog = buildImprovementBacklog(diagnoses, weaknesses, options);
  return { diagnoses, hypotheses, backlog };
}

export function categoriesForDiagnosis(diagnosis: DiagnosisRecord, weaknesses: readonly Weakness[]): TaskCategory[] {
  return weaknesses.find((weakness) => weakness.id === diagnosis.weaknessId)?.categories ?? [];
}
