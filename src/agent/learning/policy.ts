/**
 * Learned execution policy.
 *
 * The policy is derived deterministically from experience records. It only
 * makes a recommendation after a tool has enough observations, and it keeps
 * the evidence (success rate, common failure) alongside the recommendation so
 * the model can apply judgment instead of following a blind rule.
 */

import type {
  AgentExperience,
  LearningAdvice,
  PolicyBenchmark,
  ToolExperience,
} from './types';

export interface ToolPolicyStat {
  name: string;
  calls: number;
  successes: number;
  failures: number;
  successRate: number;
  avgDurationMs: number;
  commonFailure: string | null;
}

export interface TransitionPolicyStat {
  from: string;
  to: string;
  count: number;
  successRate: number;
}

export interface LearnedPolicy {
  version: string;
  sampleCount: number;
  toolStats: ToolPolicyStat[];
  preferred: ToolPolicyStat[];
  avoid: ToolPolicyStat[];
  transitions: TransitionPolicyStat[];
  verificationRate: number | null;
  /** Baseline success rate across all counted calls in the training slice. */
  baselineSuccessRate: number;
  /** Success rate of the preferred tools, or the baseline when none exist. */
  candidateSuccessRate: number;
  /** Candidate lift plus the measured benefit of avoiding failing tools. */
  estimatedLift: number;
  promoted: boolean;
}

function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function countedStatus(tool: ToolExperience): 'success' | 'failure' | 'ignored' {
  if (tool.status === 'success' || tool.status === 'reused') return 'success';
  if (tool.status === 'denied' || tool.status === 'cancelled') return 'ignored';
  return 'failure';
}

function topFailure(values: Array<string | undefined>): string | null {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

export function buildLearnedPolicy(
  experiences: readonly AgentExperience[],
  minSamples = 3,
): LearnedPolicy {
  const toolMap = new Map<string, {
    calls: number;
    successes: number;
    failures: number;
    durationMs: number;
    failuresSeen: Array<string | undefined>;
  }>();
  const transitionMap = new Map<string, { count: number; successes: number }>();
  let verificationChecks = 0;
  let verificationPasses = 0;

  for (const experience of experiences) {
    if (experience.verificationPassed !== null) {
      verificationChecks += 1;
      if (experience.verificationPassed) verificationPasses += 1;
    }

    for (const tool of experience.tools) {
      const counted = countedStatus(tool);
      if (counted === 'ignored') continue;
      const current = toolMap.get(tool.toolName) ?? {
        calls: 0,
        successes: 0,
        failures: 0,
        durationMs: 0,
        failuresSeen: [],
      };
      current.calls += 1;
      current.durationMs += Math.max(0, tool.durationMs);
      if (counted === 'success') current.successes += 1;
      else {
        current.failures += 1;
        current.failuresSeen.push(tool.errorCategory);
      }
      toolMap.set(tool.toolName, current);
    }

    for (let index = 0; index + 1 < experience.sequence.length; index += 1) {
      const from = experience.sequence[index];
      const to = experience.sequence[index + 1];
      if (!from || !to || from === to) continue;
      const key = `${from}\u0000${to}`;
      const current = transitionMap.get(key) ?? { count: 0, successes: 0 };
      current.count += 1;
      // Only a completed execution counts as a successful transition: an
      // aborted, interrupted, unknown or failed run did not demonstrate that
      // the sequence works.
      if (experience.outcome === 'completed' || experience.outcome === 'verified') {
        current.successes += 1;
      }
      transitionMap.set(key, current);
    }
  }

  const toolStats: ToolPolicyStat[] = [...toolMap.entries()]
    .map(([name, value]) => ({
      name,
      calls: value.calls,
      successes: value.successes,
      failures: value.failures,
      successRate: value.calls > 0 ? value.successes / value.calls : 0,
      avgDurationMs: value.calls > 0 ? Math.round(value.durationMs / value.calls) : 0,
      commonFailure: topFailure(value.failuresSeen),
    }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

  const preferred = toolStats
    .filter((tool) => tool.calls >= minSamples && tool.successRate >= 0.6)
    .sort((a, b) => b.successRate - a.successRate || b.calls - a.calls || a.avgDurationMs - b.avgDurationMs)
    .slice(0, 4);

  const avoid = toolStats
    .filter((tool) => tool.calls >= minSamples && tool.successRate <= 0.4 && tool.failures > tool.successes)
    .sort((a, b) => a.successRate - b.successRate || b.failures - a.failures)
    .slice(0, 3);

  const transitions = [...transitionMap.entries()]
    .map(([key, value]) => {
      const [from, to] = key.split('\u0000');
      return {
        from,
        to,
        count: value.count,
        successRate: value.successes / value.count,
      };
    })
    .filter((transition) => transition.count >= minSamples)
    .sort((a, b) => b.count - a.count || b.successRate - a.successRate)
    .slice(0, 4);

  const totalCalls = toolStats.reduce((total, tool) => total + tool.calls, 0);
  const totalSuccesses = toolStats.reduce((total, tool) => total + tool.successes, 0);
  const baselineSuccessRate = totalCalls > 0 ? totalSuccesses / totalCalls : 0;
  const preferredCalls = preferred.reduce((total, tool) => total + tool.calls, 0);
  const preferredSuccesses = preferred.reduce((total, tool) => total + tool.successes, 0);
  const candidateSuccessRate = preferredCalls > 0 ? preferredSuccesses / preferredCalls : baselineSuccessRate;
  const avoidLift = totalCalls > 0
    ? avoid.reduce((total, tool) => total + Math.max(0, baselineSuccessRate - tool.successRate) * tool.calls, 0) / totalCalls
    : 0;
  const estimatedLift = (candidateSuccessRate - baselineSuccessRate) + avoidLift;

  const version = fnv1a(JSON.stringify({
    sampleCount: experiences.length,
    tools: toolStats.map((tool) => [tool.name, tool.calls, tool.successes, tool.failures]),
    transitions,
    verificationChecks,
    verificationPasses,
  }));

  return {
    version,
    sampleCount: experiences.length,
    toolStats,
    preferred,
    avoid,
    transitions,
    verificationRate: verificationChecks > 0 ? verificationPasses / verificationChecks : null,
    baselineSuccessRate,
    candidateSuccessRate,
    estimatedLift,
    // A sample count alone is not evidence of improvement. Do not promote a
    // policy that has not measured a positive lift over the baseline.
    promoted: experiences.length >= minSamples
      && (preferred.length > 0 || avoid.length > 0)
      && estimatedLift >= 0.05,
  };
}

/**
 * Evaluate a learned policy on a held-out slice. The candidate rate uses the
 * preferred tools when the policy has any; otherwise it measures the effect of
 * avoiding the failing tools. Promotion requires a measurable lift, not just
 * a plausible story.
 */
export function benchmarkPolicy(
  policy: LearnedPolicy,
  validation: readonly AgentExperience[],
  minSamples = 3,
): PolicyBenchmark {
  const calls: ToolExperience[] = [];
  for (const experience of validation) {
    for (const tool of experience.tools) {
      if (countedStatus(tool) !== 'ignored') calls.push(tool);
    }
  }

  const preferred = new Set(policy.preferred.map((tool) => tool.name));
  const avoid = new Set(policy.avoid.map((tool) => tool.name));
  const candidateCalls = preferred.size > 0
    ? calls.filter((tool) => preferred.has(tool.toolName))
    : calls.filter((tool) => !avoid.has(tool.toolName));
  const baselineSuccesses = calls.filter((tool) => countedStatus(tool) === 'success').length;
  const candidateSuccesses = candidateCalls.filter((tool) => countedStatus(tool) === 'success').length;
  const baselineRate = calls.length > 0 ? baselineSuccesses / calls.length : 0;
  const candidateRate = candidateCalls.length > 0 ? candidateSuccesses / candidateCalls.length : 0;
  const lift = candidateRate - baselineRate;

  return {
    baselineRate,
    candidateRate,
    lift,
    samples: calls.length,
    preferredTools: [...preferred],
    passed: calls.length >= minSamples && candidateCalls.length >= minSamples && lift >= 0.05,
  };
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function adviseFromPolicy(
  policy: LearnedPolicy,
  availableTools: readonly string[] = [],
  apply = true,
): LearningAdvice {
  if (!apply || !policy.promoted) {
    return {
      applied: false,
      sampleCount: policy.sampleCount,
      policyVersion: policy.version,
      preferredTools: [],
      avoidTools: [],
      recommendedFirst: null,
      notes: [],
      validation: null,
      prompt: '',
    };
  }

  const available = new Set(availableTools);
  const isAvailable = (name: string): boolean => available.size === 0 || available.has(name);
  const preferred = policy.preferred.filter((tool) => isAvailable(tool.name));
  const avoid = policy.avoid.filter((tool) => isAvailable(tool.name));
  const notes: string[] = [];

  for (const tool of preferred.slice(0, 3)) {
    const failure = tool.commonFailure ? `; most common failure: ${tool.commonFailure}` : '';
    notes.push(`Prefer \`${tool.name}\` (${percent(tool.successRate)} success over ${tool.calls} calls, ${tool.avgDurationMs}ms average${failure}).`);
  }
  for (const tool of avoid.slice(0, 2)) {
    const failure = tool.commonFailure ? `; most common failure: ${tool.commonFailure}` : '';
    notes.push(`Use \`${tool.name}\` only when necessary (${percent(tool.successRate)} success over ${tool.calls} calls${failure}). Try a safer alternative first.`);
  }
  for (const transition of policy.transitions.slice(0, 2)) {
    if (!isAvailable(transition.from) || !isAvailable(transition.to)) continue;
    notes.push(`After \`${transition.from}\`, \`${transition.to}\` was the next step in ${transition.count} comparable runs (${percent(transition.successRate)} closed successfully).`);
  }
  if (policy.verificationRate !== null && policy.verificationRate < 1) {
    notes.push(`Verification passed in ${percent(policy.verificationRate)} of comparable runs; run the project check after changes before claiming completion.`);
  }

  if (notes.length === 0) {
    return {
      applied: false,
      sampleCount: policy.sampleCount,
      policyVersion: policy.version,
      preferredTools: [],
      avoidTools: [],
      recommendedFirst: null,
      notes: [],
      validation: null,
      prompt: '',
    };
  }

  return {
    applied: true,
    sampleCount: policy.sampleCount,
    policyVersion: policy.version,
    preferredTools: preferred.map((tool) => tool.name),
    avoidTools: avoid.map((tool) => tool.name),
    recommendedFirst: preferred[0]?.name ?? null,
    notes,
    validation: null,
    prompt: [
      '## Learned execution policy',
      'Derived from measured tool outcomes in prior runs. These are priors, not permission: use judgment when the task differs.',
      ...notes.map((note) => `- ${note}`),
    ].join('\n'),
  };
}
