/**
 * Self-diagnosis over execution history.
 *
 * Every weakness is a measured rate with its evidence attached, not a model's
 * opinion of a transcript. The analyzer is deliberately conservative: a
 * pattern needs at least two occurrences before it is reported, because a
 * single bad run says nothing about the harness.
 *
 * Aggregate inputs never include conversation text. The analyzer reads counts,
 * tool names, error categories and durations.
 */

import type {
  ExperimentRecord,
  HarnessKnob,
  HarnessPolicy,
  ImprovementCandidate,
  RunExperience,
  TaskCategory,
  Weakness,
  WeaknessKind,
} from '../types';
import { isObservedTool, touchedWorkspace } from '../learning/collector';
import { isCleanCompletion, isVerifiedSuccess } from '../outcome';

export interface DiagnoseOptions {
  minOccurrences?: number;
  now?: number;
  /** Ignore experiences older than this when computing current state. */
  windowMs?: number;
}

export interface DiagnosticDigest {
  sampleSize: number;
  overallCleanRate: number;
  overallVerifiedRate: number;
  medianDurationMs: number;
  medianTokens: number;
  categoryBreakdown: Array<{
    category: TaskCategory;
    runs: number;
    cleanRate: number;
    verifiedRate: number;
    failures: number;
  }>;
  topFailureSignatures: Array<{
    signature: string;
    count: number;
    categories: TaskCategory[];
  }>;
  rlmComparison: {
    withRlmRuns: number;
    withRlmCleanRate: number;
    withoutRlmRuns: number;
    withoutRlmCleanRate: number;
  };
  weaknesses: Weakness[];
  activePatches: Array<{ knob: HarnessKnob; value: unknown }>;
  priorOutcomes: Array<{
    knob: HarnessKnob;
    value: unknown;
    status: ImprovementCandidate['status'];
    verdict?: string;
    lift?: number;
    reason?: string;
  }>;
}

const DEFAULT_MIN_OCCURRENCES = 2;
const DEFAULT_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function severity(rate: number, occurrences: number): Weakness['severity'] {
  if (rate >= 0.4 && occurrences >= 3) return 'high';
  if (rate >= 0.2 || occurrences >= 4) return 'medium';
  return 'low';
}

function categoriesOf(experiences: readonly RunExperience[]): TaskCategory[] {
  return [...new Set(experiences.map((experience) => experience.category))];
}

export function diagnose(
  experiences: readonly RunExperience[],
  options: DiagnoseOptions = {},
): Weakness[] {
  const minOccurrences = options.minOccurrences ?? DEFAULT_MIN_OCCURRENCES;
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const scoped = experiences.filter((experience) => now - experience.finishedAt <= windowMs);
  if (scoped.length === 0) return [];
  const weaknesses: Weakness[] = [];

  const push = (input: Omit<Weakness, 'id' | 'signature'> & { signature?: string }): void => {
    if (input.occurrences < minOccurrences) return;
    weaknesses.push({
      ...input,
      id: `weakness:${input.kind}${input.signature ? `:${input.signature}` : ''}`,
      signature: input.signature ?? input.kind,
      rate: Number(input.rate.toFixed(3)),
    });
  };

  /* Tool reliability, per tool — a global failure rate hides which tool is bad. */
  const toolStats = new Map<string, { calls: number; failures: number; evidence: string[] }>();
  for (const experience of scoped) {
    for (const tool of experience.tools) {
      if (!isObservedTool(tool)) continue;
      const entry = toolStats.get(tool.name) ?? { calls: 0, failures: 0, evidence: [] };
      entry.calls += 1;
      if (tool.status === 'error' || tool.status === 'timeout') {
        entry.failures += 1;
        entry.evidence.push(experience.id);
      }
      toolStats.set(tool.name, entry);
    }
  }
  for (const [toolName, entry] of toolStats) {
    if (entry.calls < 3 || entry.failures < minOccurrences) continue;
    const rate = entry.failures / entry.calls;
    if (rate < 0.3) continue;
    push({
      kind: 'tool_failure_rate',
      signature: toolName,
      description: `${toolName} fails in ${Math.round(rate * 100)}% of calls (${entry.failures}/${entry.calls}).`,
      occurrences: entry.failures,
      opportunities: entry.calls,
      rate,
      severity: severity(rate, entry.failures),
      categories: categoriesOf(scoped.filter((experience) => experience.sequence.includes(toolName))),
      evidence: [...new Set(entry.evidence)].slice(-12),
    });
  }

  /* Invalid arguments: a schema/adapter problem, not a reasoning problem. */
  const validationFailures = scoped.flatMap((experience) =>
    experience.tools
      .filter((tool) => isObservedTool(tool) && tool.errorCategory === 'validation')
      .map((tool) => ({ experience, tool })),
  );
  if (validationFailures.length >= minOccurrences) {
    push({
      kind: 'invalid_arguments',
      description: `${validationFailures.length} tool calls were rejected for invalid arguments.`,
      occurrences: validationFailures.length,
      opportunities: scoped.reduce((sum, experience) => sum + experience.toolCalls, 0),
      rate: validationFailures.length / Math.max(1, scoped.reduce((sum, experience) => sum + experience.toolCalls, 0)),
      severity: severity(0.25, validationFailures.length),
      categories: categoriesOf(validationFailures.map((entry) => entry.experience)),
      evidence: validationFailures.map((entry) => entry.experience.id).slice(-12),
    });
  }

  /* Verification skipped after mutations. */
  const mutating = scoped.filter(touchedWorkspace);
  const unverified = mutating.filter(
    (experience) =>
      experience.outcome !== 'aborted'
      && experience.outcome !== 'interrupted'
      && experience.outcome !== 'partial'
      && experience.outcome !== 'unknown'
      && experience.verificationPassed !== true
      && experience.outcome !== 'verified',
  );
  if (unverified.length >= minOccurrences && mutating.length > 0) {
    push({
      kind: 'verification_skipped',
      description: `${unverified.length} of ${mutating.length} runs that changed files finished without a passing check.`,
      occurrences: unverified.length,
      opportunities: mutating.length,
      rate: unverified.length / mutating.length,
      severity: severity(unverified.length / mutating.length, unverified.length),
      categories: categoriesOf(unverified),
      evidence: unverified.map((experience) => experience.id).slice(-12),
    });
  }

  /*
   * Repeated tool use. Only count repeats where the repeated tool actually
   * failed so normal iterative read-edit cycles are not misclassified as loops.
   */
  const repetitive = scoped.filter((experience) => {
    const counts = new Map<string, number>();
    for (const name of experience.sequence) counts.set(name, (counts.get(name) ?? 0) + 1);
    const failed = new Set(
      experience.tools
        .filter((tool) => isObservedTool(tool) && tool.status !== 'success' && tool.status !== 'reused')
        .map((tool) => tool.name),
    );
    return [...counts.entries()].some(([name, count]) => count >= 3 && failed.has(name));
  });
  if (repetitive.length >= minOccurrences) {
    push({
      kind: 'repeated_identical_calls',
      description: `${repetitive.length} runs repeated a failing tool three or more times.`,
      occurrences: repetitive.length,
      opportunities: scoped.length,
      rate: repetitive.length / scoped.length,
      severity: severity(repetitive.length / scoped.length, repetitive.length),
      categories: categoriesOf(repetitive),
      evidence: repetitive.map((experience) => experience.id).slice(-12),
    });
  }

  /* Budget exhaustion / strategy churn. */
  const budgetMisses = scoped.filter(
    (experience) => experience.replans >= 2 || experience.tools.some((tool) => isObservedTool(tool) && tool.errorCategory === 'budget'),
  );
  if (budgetMisses.length >= minOccurrences) {
    push({
      kind: 'budget_exhausted',
      description: `${budgetMisses.length} runs exhausted their tool budget or had to be told twice to change strategy.`,
      occurrences: budgetMisses.length,
      opportunities: scoped.length,
      rate: budgetMisses.length / scoped.length,
      severity: severity(budgetMisses.length / scoped.length, budgetMisses.length),
      categories: categoriesOf(budgetMisses),
      evidence: budgetMisses.map((experience) => experience.id).slice(-12),
    });
  }

  /* Research that searched but never opened a source. */
  const researchRuns = scoped.filter((experience) => experience.category === 'research');
  const thinResearch = researchRuns.filter((experience) => {
    const searched = experience.sequence.includes('web_search');
    const opened = experience.sequence.includes('web_open') || experience.sequence.includes('web_find');
    return searched && !opened;
  });
  if (thinResearch.length >= minOccurrences) {
    push({
      kind: 'search_thin',
      description: `${thinResearch.length} research runs searched without opening a source.`,
      occurrences: thinResearch.length,
      opportunities: researchRuns.length,
      rate: thinResearch.length / Math.max(1, researchRuns.length),
      severity: severity(thinResearch.length / Math.max(1, researchRuns.length), thinResearch.length),
      categories: ['research'],
      evidence: thinResearch.map((experience) => experience.id).slice(-12),
    });
  }

  /* Recursive exploration that cost more than it returned. */
  const rlmRuns = scoped.filter((experience) => experience.rlm.used);
  const rlmMisses = rlmRuns.filter(
    (experience) => experience.rlm.modelCalls >= 3 && experience.outcome === 'failed',
  );
  if (rlmMisses.length >= minOccurrences) {
    push({
      kind: 'rlm_overhead',
      description: `${rlmMisses.length} runs spent three or more recursive model calls and still failed.`,
      occurrences: rlmMisses.length,
      opportunities: rlmRuns.length,
      rate: rlmMisses.length / Math.max(1, rlmRuns.length),
      severity: severity(rlmMisses.length / Math.max(1, rlmRuns.length), rlmMisses.length),
      categories: categoriesOf(rlmMisses),
      evidence: rlmMisses.map((experience) => experience.id).slice(-12),
    });
  }

  /* Context-heavy tasks that failed without recursive exploration. */
  const contextHeavy = scoped.filter(
    (experience) =>
      !experience.rlm.used
      && (
        (experience.signals?.contextPressure ?? 0) >= 0.55
        || (experience.signals?.externalChars ?? 0) >= 16_000
      ),
  );
  const rlmUnderused = contextHeavy.filter(
    (experience) => experience.outcome === 'failed' || experience.failures > 0 || experience.replans > 0,
  );
  if (rlmUnderused.length >= minOccurrences) {
    push({
      kind: 'rlm_underused',
      description: `${rlmUnderused.length} context-heavy runs struggled or failed without recursive exploration.`,
      occurrences: rlmUnderused.length,
      opportunities: contextHeavy.length,
      rate: rlmUnderused.length / Math.max(1, contextHeavy.length),
      severity: severity(rlmUnderused.length / Math.max(1, contextHeavy.length), rlmUnderused.length),
      categories: categoriesOf(rlmUnderused),
      evidence: rlmUnderused.map((experience) => experience.id).slice(-12),
    });
  }

  /* Repeated user corrections indicate recurring quality mismatch. */
  const corrected = scoped.filter((experience) => experience.feedback === 'correction');
  if (corrected.length >= minOccurrences) {
    push({
      kind: 'user_correction_rate',
      description: `${corrected.length} runs were immediately corrected by the user.`,
      occurrences: corrected.length,
      opportunities: scoped.length,
      rate: corrected.length / scoped.length,
      severity: severity(corrected.length / scoped.length, corrected.length),
      categories: categoriesOf(corrected),
      evidence: corrected.map((experience) => experience.id).slice(-12),
    });
  }

  /* Category-level clean-rate degradation when overall stats hide local failures. */
  for (const category of categoriesOf(scoped)) {
    const group = scoped.filter((experience) => experience.category === category);
    if (group.length < Math.max(3, minOccurrences + 1)) continue;
    const failedGroup = group.filter((experience) => !isCleanCompletion(experience));
    const failRate = failedGroup.length / group.length;
    if (failedGroup.length >= minOccurrences && failRate >= 0.35) {
      push({
        kind: 'category_degradation',
        signature: category,
        description: `${category} tasks failed or errored in ${Math.round(failRate * 100)}% of runs (${failedGroup.length}/${group.length}).`,
        occurrences: failedGroup.length,
        opportunities: group.length,
        rate: failRate,
        severity: severity(failRate, failedGroup.length),
        categories: [category],
        evidence: failedGroup.map((experience) => experience.id).slice(-12),
      });
    }
  }

  /* Slow runs: well above this workspace's own median, not an absolute guess. */
  const durations = scoped.map((experience) => experience.durationMs);
  const typical = median(durations);
  const slow = scoped.filter(
    (experience) => typical > 0 && experience.durationMs > typical * 2.5 && experience.iterations >= 6,
  );
  if (slow.length >= minOccurrences) {
    push({
      kind: 'slow_runs',
      description: `${slow.length} runs took more than 2.5× the median duration with six or more steps.`,
      occurrences: slow.length,
      opportunities: scoped.length,
      rate: slow.length / scoped.length,
      severity: severity(slow.length / scoped.length, slow.length),
      categories: categoriesOf(slow),
      evidence: slow.map((experience) => experience.id).slice(-12),
    });
  }

  /* Token bloat on inefficient multi-step failing runs. */
  const tokenCounts = scoped.map((experience) => experience.usage.inputTokens + experience.usage.outputTokens);
  const typicalTokens = median(tokenCounts);
  const bloated = scoped.filter((experience) => {
    const total = experience.usage.inputTokens + experience.usage.outputTokens;
    return typicalTokens > 0 && total > typicalTokens * 2.5 && experience.iterations >= 5 && !isCleanCompletion(experience);
  });
  if (bloated.length >= minOccurrences) {
    push({
      kind: 'token_bloat',
      description: `${bloated.length} runs spent >2.5× median tokens over ${5}+ turns without clean completion.`,
      occurrences: bloated.length,
      opportunities: scoped.length,
      rate: bloated.length / scoped.length,
      severity: severity(bloated.length / scoped.length, bloated.length),
      categories: categoriesOf(bloated),
      evidence: bloated.map((experience) => experience.id).slice(-12),
    });
  }

  /* Provider-facing failures: repeated provider errors or rejected calls. */
  const providerRuns = scoped.filter((experience) =>
    /provider/i.test(experience.failureSignature ?? '')
    || experience.tools.some((tool) => tool.errorCategory === 'provider'),
  );
  const providerFailed = providerRuns.filter(
    (experience) => experience.outcome === 'failed' || experience.outcome === 'aborted' || experience.failures > 0,
  );
  if (providerFailed.length >= minOccurrences && providerRuns.length >= 3) {
    const rate = providerFailed.length / providerRuns.length;
    if (rate >= 0.25) {
      push({
        kind: 'provider_failures',
        description: `${providerFailed.length} of ${providerRuns.length} provider-facing runs failed (${Math.round(rate * 100)}%).`,
        occurrences: providerFailed.length,
        opportunities: providerRuns.length,
        rate,
        severity: severity(rate, providerFailed.length),
        categories: categoriesOf(providerFailed),
        evidence: providerFailed.map((experience) => experience.id).slice(-12),
      });
    }
  }

  /* Cross-subsystem contract failures: persisted/streamed shapes disagreeing. */
  const contractRuns = scoped.filter((experience) =>
    /integration|contract|parity|projection/i.test(experience.failureSignature ?? ''),
  );
  const contractFailed = contractRuns.filter(
    (experience) => experience.outcome === 'failed' || experience.outcome === 'aborted' || experience.failures > 0,
  );
  if (contractFailed.length >= minOccurrences) {
    const rate = contractFailed.length / Math.max(1, contractRuns.length);
    push({
      kind: 'integration_contract_failure',
      description: `${contractFailed.length} run(s) failed across an integration contract boundary.`,
      occurrences: contractFailed.length,
      opportunities: Math.max(1, contractRuns.length),
      rate,
      severity: severity(rate, contractFailed.length),
      categories: categoriesOf(contractFailed),
      evidence: contractFailed.map((experience) => experience.id).slice(-12),
    });
  }

  /* Research that ran but ended without verified, open-source evidence. */
  const deepResearch = researchRuns.filter((experience) =>
    (experience.outcome !== 'verified' || experience.verificationPassed !== true)
    && (experience.sequence.includes('web_search') || /research|search/i.test(experience.failureSignature ?? '')),
  );
  if (deepResearch.length >= minOccurrences && researchRuns.length >= 3) {
    const rate = deepResearch.length / researchRuns.length;
    if (rate >= 0.4) {
      push({
        kind: 'research_depth_insufficient',
        description: `${deepResearch.length} of ${researchRuns.length} research runs finished without verified evidence-backed depth.`,
        occurrences: deepResearch.length,
        opportunities: researchRuns.length,
        rate,
        severity: severity(rate, deepResearch.length),
        categories: ['research'],
        evidence: deepResearch.map((experience) => experience.id).slice(-12),
      });
    }
  }

  return weaknesses.sort((left, right) => {
    const order = { high: 0, medium: 1, low: 2 } as const;
    return order[left.severity] - order[right.severity] || right.occurrences - left.occurrences;
  });
}

/** Build a secret-free aggregate digest for reflective proposal synthesis. */
export function buildDiagnosticDigest(input: {
  experiences: readonly RunExperience[];
  weaknesses: readonly Weakness[];
  policy: HarnessPolicy;
  candidates: readonly ImprovementCandidate[];
  experiments: readonly ExperimentRecord[];
}): DiagnosticDigest {
  const { experiences, weaknesses, policy, candidates, experiments } = input;
  const cleanHits = experiences.filter(isCleanCompletion).length;
  const verifiedHits = experiences.filter(isVerifiedSuccess).length;

  const byCategory = new Map<TaskCategory, RunExperience[]>();
  const failureSigs = new Map<string, { count: number; categories: Set<TaskCategory> }>();
  for (const exp of experiences) {
    const group = byCategory.get(exp.category) ?? [];
    group.push(exp);
    byCategory.set(exp.category, group);
    if (exp.failureSignature) {
      for (const sig of exp.failureSignature.split('|')) {
        const entry = failureSigs.get(sig) ?? { count: 0, categories: new Set<TaskCategory>() };
        entry.count += 1;
        entry.categories.add(exp.category);
        failureSigs.set(sig, entry);
      }
    }
  }

  const withRlm = experiences.filter((exp) => exp.rlm.used);
  const withoutRlm = experiences.filter((exp) => !exp.rlm.used);
  const experimentByCandidate = new Map<string, ExperimentRecord>();
  for (const record of experiments) {
    experimentByCandidate.set(record.candidateId, record);
  }

  return {
    sampleSize: experiences.length,
    overallCleanRate: experiences.length > 0 ? Number((cleanHits / experiences.length).toFixed(3)) : 0,
    overallVerifiedRate: experiences.length > 0 ? Number((verifiedHits / experiences.length).toFixed(3)) : 0,
    medianDurationMs: Math.round(median(experiences.map((exp) => exp.durationMs))),
    medianTokens: Math.round(median(experiences.map((exp) => exp.usage.inputTokens + exp.usage.outputTokens))),
    categoryBreakdown: [...byCategory.entries()].map(([category, group]) => ({
      category,
      runs: group.length,
      cleanRate: Number((group.filter(isCleanCompletion).length / group.length).toFixed(3)),
      verifiedRate: Number((group.filter(isVerifiedSuccess).length / group.length).toFixed(3)),
      failures: group.filter((exp) => !isCleanCompletion(exp)).length,
    })),
    topFailureSignatures: [...failureSigs.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 8)
      .map(([signature, entry]) => ({
        signature,
        count: entry.count,
        categories: [...entry.categories],
      })),
    rlmComparison: {
      withRlmRuns: withRlm.length,
      withRlmCleanRate: withRlm.length > 0
        ? Number((withRlm.filter(isCleanCompletion).length / withRlm.length).toFixed(3))
        : 0,
      withoutRlmRuns: withoutRlm.length,
      withoutRlmCleanRate: withoutRlm.length > 0
        ? Number((withoutRlm.filter(isCleanCompletion).length / withoutRlm.length).toFixed(3))
        : 0,
    },
    weaknesses: weaknesses.slice(0, 8),
    activePatches: policy.patches.map((patch) => ({ knob: patch.knob, value: patch.value })),
    priorOutcomes: candidates.slice(-12).map((candidate) => {
      const exp = experimentByCandidate.get(candidate.id);
      return {
        knob: candidate.knob,
        value: candidate.patch.value,
        status: candidate.status,
        ...(exp ? { verdict: exp.verdict, lift: exp.lift, reason: exp.reason } : {}),
      };
    }),
  };
}

/** Map a measured weakness to the primary knob most likely to address its cause. */
export function knobFor(kind: WeaknessKind): HarnessKnob | null {
  switch (kind) {
    case 'verification_skipped':
      return 'prompt.verification';
    case 'tool_failure_rate':
      return 'prompt.tool_use';
    case 'invalid_arguments':
      return 'prompt.tool_use';
    case 'repeated_identical_calls':
      return 'retry.repeat_advice';
    case 'budget_exhausted':
      return 'prompt.tool_use';
    case 'search_thin':
      return 'prompt.context';
    case 'rlm_overhead':
      return 'rlm.threshold';
    case 'rlm_underused':
      return 'rlm.threshold';
    case 'slow_runs':
      return 'prompt.tool_use';
    case 'category_degradation':
      return 'prompt.strategy';
    case 'user_correction_rate':
      return 'prompt.strategy';
    case 'token_bloat':
      return 'prompt.strategy';
    case 'research_depth_insufficient':
      return 'prompt.strategy';
    case 'provider_failures':
    case 'integration_contract_failure':
    default:
      return null;
  }
}
