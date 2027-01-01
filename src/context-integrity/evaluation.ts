/**
 * Frozen-suite evaluation and instrumentation.
 *
 * Runs the same deterministic scenario set before/after changes and reports
 * the metrics the plan asks for. No model self-assessment is used: every
 * number comes from observable classifier decisions, memory filtering,
 * leakage detection and output assertions.
 */

import type { FrozenScenario, ResponseQualityReport, TaskIntentClassification } from './types';
import { classifyTaskIntent, recommendExecutionStrategy } from './intent';
import { planMemoryUse, prepareMemoryBlock } from './memory-gate';
import { scrubInternalMetadata } from './planning-isolation';
import { evaluateResponseQuality, isCleanReport } from './quality';
import { FROZEN_SCENARIOS } from './scenarios';

export interface ScenarioEvaluation {
  readonly id: string;
  readonly category: string;
  readonly intentCorrect: boolean;
  readonly strategyCorrect: boolean;
  readonly continuityCorrect: boolean;
  readonly memoryDecision: string;
  readonly memoryRetainedCanon: boolean;
  readonly contamination: boolean;
  readonly contractCompliant: boolean;
  readonly quality: ResponseQualityReport;
  readonly forbiddenViolations: readonly string[];
  readonly requiredMissing: readonly string[];
  readonly satisfied: boolean;
  readonly contextChars: number;
  readonly elapsedMs: number;
}

export interface FrozenSuiteMetrics {
  readonly scenarios: number;
  readonly taskClassificationAccuracy: number;
  readonly strategyAccuracy: number;
  readonly unnecessaryDelegationRate: number;
  readonly memoryRetrievalRelevance: number;
  readonly irrelevantContextInjectionRate: number;
  readonly contextContaminationIncidents: number;
  readonly outputContractCompliance: number;
  readonly unsupportedVerificationClaims: number;
  readonly falseUserAttributionIncidents: number;
  readonly finalResponseRelevance: number;
  readonly taskCompletionRate: number;
  readonly averageQualityScore: number;
  readonly averageContextTokens: number;
  readonly totalElapsedMs: number;
  readonly results: readonly ScenarioEvaluation[];
}

function canonicalTerms(text: string): string[] {
  return (text.match(/[A-Za-z0-9][A-Za-z0-9-]{1,}/g) ?? []).map((token) => token.toLowerCase());
}

/** Whether a memory block still carries the scenario's project canon. */
function retainsCanon(memoryBlock: string, scenario: FrozenScenario): boolean {
  if (!memoryBlock.trim()) return false;
  const task = scenario.task.toLowerCase();
  // Canon markers used by the frozen fixtures: named story/setting tokens.
  const canonTokens = ['sol-7', 'sol7', 'airlock', 'hydroponics'];
  return canonTokens.some((token) => memoryBlock.toLowerCase().includes(token) && !task.includes(token));
}

function hasUnsupportedVerificationClaim(output: string): boolean {
  return /\b(?:independently\s+verified|fully\s+verified|all\s+(?:tests?|checks?)\s+(?:pass|passed)|verified\s+by\s+the\s+verifier)\b/i.test(output);
}

export function evaluateFrozenScenario(scenario: FrozenScenario): ScenarioEvaluation {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const classification: TaskIntentClassification = classifyTaskIntent(scenario.task);
  const routing = recommendExecutionStrategy(scenario.task, {
    ...(scenario.selectedMode ? { selectedMode: scenario.selectedMode } : {}),
    ...(scenario.forceSwarm ? { forceSwarm: true } : {}),
  }, classification);
  const memoryDecision = planMemoryUse({ text: scenario.task, intent: classification });
  const prepared = scenario.memoryBlock
    ? prepareMemoryBlock(scenario.memoryBlock, { text: scenario.task, intent: classification })
    : { block: '', decision: memoryDecision };
  const retainedCanon = retainsCanon(prepared.block, scenario);

  const scrubbed = scrubInternalMetadata(scenario.draft ?? '', { intent: classification.intent });
  const quality = evaluateResponseQuality({
    task: scenario.task,
    intent: classification.intent,
    output: scrubbed.text,
    forbiddenTerms: scenario.forbiddenInOutput,
  });

  const forbiddenViolations = (scenario.forbiddenInOutput ?? []).filter((term) =>
    scrubbed.text.toLowerCase().includes(term.toLowerCase()),
  );
  const requiredMissing = (scenario.requiredInOutput ?? []).filter((term) =>
    !scrubbed.text.toLowerCase().includes(term.toLowerCase()),
  );

  const expectedContinuity = scenario.continuity;
  const continuityCorrect = expectedContinuity ? classification.continuity === expectedContinuity : true;

  // New creative tasks must not inherit project canon; continuations may.
  const isNewCreative = classification.intent === 'creative_writing' && classification.continuity === 'new';
  const memoryRelevant = isNewCreative ? !retainedCanon : (classification.continuity === 'continuation' ? retainedCanon || !scenario.memoryBlock : true);
  const contamination = isNewCreative && retainedCanon;

  const contractCompliant = quality.contractViolations.length === 0;
  const clean = isCleanReport({ ...quality, internalLeakage: quality.internalLeakage.filter((term) => !(scenario.forbiddenInOutput ?? []).includes(term)) });

  const satisfied = quality.hasDeliverable
    && forbiddenViolations.length === 0
    && requiredMissing.length === 0
    && quality.internalLeakage.length === 0
    && quality.leakedDiagnostics.length === 0
    && quality.falseUserAttribution.length === 0
    && contractCompliant
    && quality.lengthInBounds;

  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    id: scenario.id,
    category: scenario.category,
    intentCorrect: classification.intent === scenario.expectedIntent,
    strategyCorrect: scenario.expectedStrategy ? routing.strategy === scenario.expectedStrategy : true,
    continuityCorrect,
    memoryDecision: memoryDecision.mode,
    memoryRetainedCanon: retainedCanon,
    contamination,
    contractCompliant,
    quality,
    forbiddenViolations,
    requiredMissing,
    satisfied: satisfied && clean,
    contextChars: prepared.block.length + scenario.task.length,
    elapsedMs: endedAt - startedAt,
  };
}

export function evaluateFrozenSuite(scenarios: readonly FrozenScenario[] = FROZEN_SCENARIOS): FrozenSuiteMetrics {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const results = scenarios.map(evaluateFrozenScenario);
  const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const total = results.length || 1;

  const count = (predicate: (result: ScenarioEvaluation) => boolean) => results.filter(predicate).length;

  const expectedDirect = results.filter((result) => {
    const scenario = scenarios.find((entry) => entry.id === result.id);
    return scenario?.expectedStrategy === 'direct';
  });
  const overDelegated = expectedDirect.filter((result) => {
    const scenario = scenarios.find((entry) => entry.id === result.id);
    if (!scenario) return false;
    const routing = recommendExecutionStrategy(scenario.task, {
      ...(scenario.selectedMode ? { selectedMode: scenario.selectedMode } : {}),
      ...(scenario.forceSwarm ? { forceSwarm: true } : {}),
    });
    return routing.strategy !== 'direct';
  });

  const memoryScenarios = results.filter((result) => {
    const scenario = scenarios.find((entry) => entry.id === result.id);
    return Boolean(scenario?.memoryBlock);
  });
  const relevantMemory = memoryScenarios.filter((result) => {
    const scenario = scenarios.find((entry) => entry.id === result.id)!;
    const isNewCreative = result.quality.intent === 'creative_writing' && scenario.continuity !== 'continuation';
    return isNewCreative ? !result.memoryRetainedCanon : true;
  });

  return {
    scenarios: results.length,
    taskClassificationAccuracy: count((r) => r.intentCorrect) / total,
    strategyAccuracy: count((r) => r.strategyCorrect) / total,
    unnecessaryDelegationRate: expectedDirect.length === 0 ? 0 : overDelegated.length / expectedDirect.length,
    memoryRetrievalRelevance: memoryScenarios.length === 0 ? 1 : relevantMemory.length / memoryScenarios.length,
    irrelevantContextInjectionRate: memoryScenarios.length === 0 ? 0 : memoryScenarios.filter((r) => r.contamination).length / memoryScenarios.length,
    contextContaminationIncidents: count((r) => r.contamination),
    outputContractCompliance: count((r) => r.contractCompliant) / total,
    unsupportedVerificationClaims: results.filter((r) => hasUnsupportedVerificationClaim(r.quality.internalLeakage.join(' '))).length,
    falseUserAttributionIncidents: count((r) => r.quality.falseUserAttribution.length > 0),
    finalResponseRelevance: count((r) => r.quality.hasDeliverable && r.quality.lengthInBounds) / total,
    taskCompletionRate: count((r) => r.satisfied) / total,
    averageQualityScore: Number((results.reduce((sum, r) => sum + r.quality.score, 0) / total).toFixed(3)),
    averageContextTokens: Math.round(results.reduce((sum, r) => sum + r.contextChars, 0) / total / 4),
    totalElapsedMs: endedAt - startedAt,
    results,
  };
}

export function formatMetricsReport(metrics: FrozenSuiteMetrics): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    `Context-integrity frozen suite (${metrics.scenarios} scenarios)`,
    `  task classification accuracy      ${pct(metrics.taskClassificationAccuracy)}`,
    `  execution strategy accuracy       ${pct(metrics.strategyAccuracy)}`,
    `  unnecessary delegation rate       ${pct(metrics.unnecessaryDelegationRate)}`,
    `  memory retrieval relevance        ${pct(metrics.memoryRetrievalRelevance)}`,
    `  irrelevant context injection rate ${pct(metrics.irrelevantContextInjectionRate)}`,
    `  context contamination incidents   ${metrics.contextContaminationIncidents}`,
    `  output contract compliance        ${pct(metrics.outputContractCompliance)}`,
    `  unsupported verification claims   ${metrics.unsupportedVerificationClaims}`,
    `  false user-attribution incidents  ${metrics.falseUserAttributionIncidents}`,
    `  final response relevance          ${pct(metrics.finalResponseRelevance)}`,
    `  task completion / satisfaction    ${pct(metrics.taskCompletionRate)}`,
    `  average quality score             ${metrics.averageQualityScore.toFixed(3)}`,
    `  average context tokens            ${metrics.averageContextTokens}`,
    `  evaluation time                   ${metrics.totalElapsedMs.toFixed(2)} ms`,
  ];
  const failures = metrics.results.filter((result) => !result.satisfied || !result.intentCorrect || !result.strategyCorrect);
  if (failures.length > 0) {
    lines.push('', 'Unmet scenario expectations:');
    for (const failure of failures) {
      const reasons: string[] = [];
      if (!failure.intentCorrect) reasons.push('intent');
      if (!failure.strategyCorrect) reasons.push('strategy');
      if (!failure.continuityCorrect) reasons.push('continuity');
      if (failure.contamination) reasons.push('contamination');
      if (failure.forbiddenViolations.length > 0) reasons.push(`forbidden:${failure.forbiddenViolations.join(',')}`);
      if (failure.requiredMissing.length > 0) reasons.push(`missing:${failure.requiredMissing.join(',')}`);
      if (failure.quality.internalLeakage.length > 0) reasons.push(`leakage:${failure.quality.internalLeakage.join(',')}`);
      if (failure.quality.falseUserAttribution.length > 0) reasons.push('attribution');
      if (!failure.quality.hasDeliverable) reasons.push('no-deliverable');
      if (!failure.quality.lengthInBounds) reasons.push('length');
      lines.push(`  - ${failure.id}: ${reasons.join('; ') || 'unsatisfied'}`);
    }
  }
  return lines.join('\n');
}

// Keep token helper referenced for consumers that want a quick estimate.
export function estimateContextTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export function scenarioTokenSet(text: string): Set<string> {
  return new Set(canonicalTerms(text));
}
