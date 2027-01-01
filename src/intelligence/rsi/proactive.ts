/**
 * Proactive RSI discovery.
 *
 * The existing analyzer detects weaknesses that already cross a threshold.
 * This module looks at operational telemetry for weaker but earlier signals
 * (latency growth, token growth, repeated repairs, abandoned plans, provider
 * mismatch, unproductive loops) and proposes prioritised, evidence-backed
 * opportunities. A proposal is never an activation: every finding names the
 * expected improvement, cost, regression risk and reversibility, and is
 * filtered through the supported target registry.
 */

import { uuidv7 } from '../../lib/uuid';
import type { RunExperience, TaskCategory } from '../types';
import { getImprovementTarget } from './targets';

export type ProactiveSignalKind =
  | 'low_verification_coverage'
  | 'latency_growth'
  | 'token_growth'
  | 'repeated_tool_repairs'
  | 'user_corrections'
  | 'abandoned_plans'
  | 'unproductive_delegation'
  | 'provider_model_mismatch'
  | 'reasoning_without_progress'
  | 'unproductive_recursion';

export interface ProactiveFinding {
  readonly id: string;
  readonly kind: ProactiveSignalKind;
  readonly targetId: string;
  readonly title: string;
  readonly summary: string;
  readonly categories: readonly TaskCategory[];
  readonly evidenceIds: readonly string[];
  readonly frequency: number;
  readonly severity: number;
  readonly confidence: number;
  readonly expectedQualityGain: number;
  readonly implementationComplexity: number;
  readonly regressionRisk: number;
  readonly evaluationCost: number;
  readonly reversibility: number;
  readonly priority: number;
  readonly createdAt: number;
}

export interface ProactiveDiscoveryInput {
  readonly experiences: readonly RunExperience[];
  readonly now?: number;
  readonly windowMs?: number;
  readonly activeTargets?: readonly string[];
}

const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function median(values: readonly number[]): number {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const middle = Math.floor(clean.length / 2);
  return clean.length % 2 === 0 ? (clean[middle - 1] + clean[middle]) / 2 : clean[middle];
}

interface FindingSpec {
  readonly kind: ProactiveSignalKind;
  readonly targetId: string;
  readonly title: string;
  readonly summary: string;
  readonly evidence: RunExperience[];
  readonly universe: number;
  readonly severity: number;
  readonly confidence: number;
  readonly expectedQualityGain: number;
}

const COST_BY_RISK: Record<'A' | 'B' | 'C', { complexity: number; regressionRisk: number; evaluationCost: number }> = {
  A: { complexity: 0.2, regressionRisk: 0.2, evaluationCost: 0.25 },
  B: { complexity: 0.45, regressionRisk: 0.45, evaluationCost: 0.5 },
  C: { complexity: 0.85, regressionRisk: 0.75, evaluationCost: 0.9 },
};

function isProviderFailure(experience: RunExperience): boolean {
  const errors = experience.tools.filter((tool) => tool.status === 'error' || tool.status === 'timeout');
  const signature = (experience.failureSignature ?? '').toLowerCase();
  return errors.some((tool) => tool.errorCategory === 'provider' || tool.errorCategory === 'rate_limit' || tool.errorCategory === 'auth' || tool.errorCategory === 'network')
    || ['provider', 'rate limit', 'rate_limit', 'outage', 'network'].some((marker) => signature.includes(marker));
}

/**
 * Discover prioritised findings. Every finding must map to a supported target;
 * unsupported or active targets are dropped rather than silently suggested.
 */
export function discoverProactiveFindings(input: ProactiveDiscoveryInput): ProactiveFinding[] {
  const now = input.now ?? Date.now();
  const windowMs = input.windowMs ?? DEFAULT_WINDOW_MS;
  const active = new Set(input.activeTargets ?? []);
  const inWindow = input.experiences
    .filter((experience) => now - experience.finishedAt <= windowMs)
    .sort((left, right) => left.finishedAt - right.finishedAt);
  if (inWindow.length < 4) return [];

  const specs: FindingSpec[] = [];
  const half = Math.floor(inWindow.length / 2);
  const earlier = inWindow.slice(0, half);
  const recent = inWindow.slice(half);

  const verified = recent.filter((experience) => experience.verificationPassed === true || experience.outcome === 'verified').length;
  const codingRuns = recent.filter((experience) => experience.category === 'coding' || experience.category === 'ops' || experience.category === 'data');
  const codingWithTools = codingRuns.filter((experience) => experience.toolCalls > 0);
  if (codingWithTools.length >= 3) {
    const unverified = codingWithTools.filter((experience) => experience.verificationPassed !== true && experience.outcome !== 'verified');
    if (unverified.length / codingWithTools.length >= 0.5) {
      specs.push({
        kind: 'low_verification_coverage',
        targetId: 'harness.prompt.verification',
        title: 'Low verification coverage on coding runs',
        summary: `${unverified.length}/${codingWithTools.length} recent coding runs with tool calls ended without a passing verification.`,
        evidence: unverified,
        universe: codingWithTools.length,
        severity: 0.75,
        confidence: 0.6,
        expectedQualityGain: 0.6,
      });
    }
  }

  if (earlier.length >= 3 && recent.length >= 3) {
    const earlierLatency = median(earlier.map((experience) => experience.durationMs));
    const recentLatency = median(recent.map((experience) => experience.durationMs));
    if (earlierLatency > 0 && recentLatency > earlierLatency * 1.4) {
      specs.push({
        kind: 'latency_growth',
        targetId: 'source.execution_transitions',
        title: 'Latency grew without a matching quality change',
        summary: `Median run latency rose from ${Math.round(earlierLatency)} ms to ${Math.round(recentLatency)} ms across the recent window.`,
        evidence: recent.slice(-5),
        universe: inWindow.length,
        severity: 0.6,
        confidence: 0.45,
        expectedQualityGain: 0.35,
      });
    }
    const earlierTokens = median(earlier.map((experience) => experience.usage.totalTokens));
    const recentTokens = median(recent.map((experience) => experience.usage.totalTokens));
    const earlierVerifiedRate = earlier.filter((experience) => experience.verificationPassed === true).length / earlier.length;
    const recentVerifiedRate = recent.filter((experience) => experience.verificationPassed === true).length / recent.length;
    if (earlierTokens > 0 && recentTokens > earlierTokens * 1.4 && recentVerifiedRate <= earlierVerifiedRate + 0.05) {
      specs.push({
        kind: 'token_growth',
        targetId: 'efficiency.context_budget',
        title: 'Token consumption grew without verified quality gain',
        summary: `Median run tokens rose from ${Math.round(earlierTokens)} to ${Math.round(recentTokens)} while verified rate stayed at ${Math.round(recentVerifiedRate * 100)}%.`,
        evidence: recent.slice(-5),
        universe: inWindow.length,
        severity: 0.55,
        confidence: 0.5,
        expectedQualityGain: 0.3,
      });
    }
  }

  const repairRuns = inWindow.filter((experience) =>
    experience.tools.some((tool) => (tool.attempts ?? 1) > 1 && (tool.status === 'error' || tool.status === 'timeout' || tool.errorCategory === 'validation'))
    || experience.tools.filter((tool) => tool.errorCategory === 'validation').length >= 2);
  if (repairRuns.length >= 2) {
    specs.push({
      kind: 'repeated_tool_repairs',
      targetId: 'harness.tool_repair',
      title: 'Repeated tool-call repairs',
      summary: `${repairRuns.length} recent runs needed tool argument repair; a schema-first repair rule is testable.`,
      evidence: repairRuns.slice(-5),
      universe: inWindow.length,
      severity: 0.55,
      confidence: 0.55,
      expectedQualityGain: 0.5,
    });
  }

  const corrected = inWindow.filter((experience) => experience.feedback === 'correction' || experience.feedback === 'rejection');
  if (corrected.length >= 2) {
    specs.push({
      kind: 'user_corrections',
      targetId: 'memory.effectiveness',
      title: 'Repeated user corrections',
      summary: `${corrected.length} recent runs were corrected or rejected by the user.`,
      evidence: corrected.slice(-5),
      universe: inWindow.length,
      severity: 0.7,
      confidence: 0.55,
      expectedQualityGain: 0.55,
    });
  }

  const abandoned = inWindow.filter((experience) => experience.replans >= 2 || experience.outcome === 'aborted' || experience.outcome === 'partial');
  if (abandoned.length >= 2) {
    specs.push({
      kind: 'abandoned_plans',
      targetId: 'harness.planning_policy',
      title: 'Plans were replanned or abandoned',
      summary: `${abandoned.length} recent runs replanned at least twice or ended partial/aborted; a different planning workflow is testable.`,
      evidence: abandoned.slice(-5),
      universe: inWindow.length,
      severity: 0.6,
      confidence: 0.45,
      expectedQualityGain: 0.5,
    });
  }

  const delegationLike = inWindow.filter((experience) => experience.sequence.some((tool) => /agent|delegate|swarm|spawn/i.test(tool)));
  if (delegationLike.length >= 2) {
    const unproductive = delegationLike.filter((experience) => experience.outcome === 'failed' || experience.verificationPassed === false || experience.failures >= 2);
    if (unproductive.length / delegationLike.length >= 0.5) {
      specs.push({
        kind: 'unproductive_delegation',
        targetId: 'swarm.specialist_allocation',
        title: 'Delegated work is not producing verified results',
        summary: `${unproductive.length}/${delegationLike.length} delegated runs failed or failed verification.`,
        evidence: unproductive.slice(-5),
        universe: delegationLike.length,
        severity: 0.65,
        confidence: 0.45,
        expectedQualityGain: 0.55,
      });
    }
  }

  const providerFaults = inWindow.filter(isProviderFailure);
  if (providerFaults.length >= 2) {
    specs.push({
      kind: 'provider_model_mismatch',
      targetId: 'routing.recommendation',
      title: 'Provider faults cluster on the current model',
      summary: `${providerFaults.length} recent runs failed in provider-facing paths; a category-scoped routing recommendation can be evaluated without overriding explicit choices.`,
      evidence: providerFaults.slice(-5),
      universe: inWindow.length,
      severity: 0.6,
      confidence: 0.35,
      expectedQualityGain: 0.45,
    });
  }

  const stuck = inWindow.filter((experience) => experience.iterations >= 8 && experience.toolCalls <= 1 && (experience.outcome !== 'completed' || experience.verificationPassed === false));
  if (stuck.length >= 2) {
    specs.push({
      kind: 'reasoning_without_progress',
      targetId: 'harness.loop_detection',
      title: 'Long reasoning with little tool progress',
      summary: `${stuck.length} recent runs used many iterations with at most one tool call and did not verify.`,
      evidence: stuck.slice(-5),
      universe: inWindow.length,
      severity: 0.6,
      confidence: 0.45,
      expectedQualityGain: 0.45,
    });
  }

  const recursiveFailures = inWindow.filter((experience) => experience.rlm.used && (experience.outcome === 'failed' || experience.verificationPassed === false));
  const recursiveRuns = inWindow.filter((experience) => experience.rlm.used);
  if (recursiveRuns.length >= 3 && recursiveFailures.length / recursiveRuns.length >= 0.5) {
    specs.push({
      kind: 'unproductive_recursion',
      targetId: 'rlm.decomposition_policy',
      title: 'Recursive exploration rarely verifies',
      summary: `${recursiveFailures.length}/${recursiveRuns.length} RLM runs failed or failed verification; the activation/decomposition policy needs re-evaluation.`,
      evidence: recursiveFailures.slice(-5),
      universe: recursiveRuns.length,
      severity: 0.65,
      confidence: 0.5,
      expectedQualityGain: 0.4,
    });
  }

  const findings: ProactiveFinding[] = [];
  for (const spec of specs) {
    if (active.has(spec.targetId)) continue;
    const target = getImprovementTarget(spec.targetId);
    if (!target || !target.supported || target.riskClass === 'D') continue;
    const costs = COST_BY_RISK[target.riskClass === 'C' ? 'C' : target.riskClass === 'B' ? 'B' : 'A'];
    const frequency = clamp01(spec.evidence.length / Math.max(1, Math.min(spec.universe, 8)));
    const reversibility = target.riskClass === 'C' ? 0.4 : target.riskClass === 'B' ? 0.8 : 1;
    const priority = clamp01(
      spec.expectedQualityGain * 0.25
      + frequency * 0.2
      + spec.severity * 0.15
      + spec.confidence * 0.15
      + reversibility * 0.1
      - costs.complexity * 0.08
      - costs.regressionRisk * 0.07
      - costs.evaluationCost * 0.05,
    );
    findings.push({
      id: uuidv7(),
      kind: spec.kind,
      targetId: spec.targetId,
      title: spec.title,
      summary: spec.summary,
      categories: [...new Set(spec.evidence.map((experience) => experience.category))],
      evidenceIds: spec.evidence.slice(-8).map((experience) => experience.id),
      frequency: Number(frequency.toFixed(3)),
      severity: spec.severity,
      confidence: spec.confidence,
      expectedQualityGain: spec.expectedQualityGain,
      implementationComplexity: costs.complexity,
      regressionRisk: costs.regressionRisk,
      evaluationCost: costs.evaluationCost,
      reversibility,
      priority: Number(priority.toFixed(3)),
      createdAt: now,
    });
  }
  return findings.sort((left, right) => right.priority - left.priority);
}
