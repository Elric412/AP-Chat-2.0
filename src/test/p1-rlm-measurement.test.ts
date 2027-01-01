import { describe, it, expect } from 'vitest';
import { createAdapterSubcall } from '../intelligence/rlm/adapter-subcall';
import type { RlmCompletionRequest } from '../intelligence/rlm/orchestrator';
import { RlmBudgetExceeded, RlmResourceLedger } from '../intelligence/rlm/budget';
import {
  assessRlmApplicability,
  independentRegionCount,
  planRlmDecision,
  type RlmApplicabilityInput,
} from '../intelligence/rlm/policy';
import { evaluateRlmAdaptation, RLM_ADAPT_MIN_SAMPLES } from '../intelligence/rlm/adaptation';
import { IntelligenceRuntime } from '../intelligence/runtime';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { DEFAULT_RLM_BUDGET } from '../intelligence/types';
import type { RunExperience } from '../intelligence/types';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { ProviderAdapter } from '../adapters/types';
import type { NormalizedStreamEvent } from '../types/adapters';

function scriptedAdapter(events: Partial<NormalizedStreamEvent>[]): ProviderAdapter {
  return {
    providerId: 'openai',
    async *stream() {
      for (const event of events) yield event as NormalizedStreamEvent;
    },
    async validateKey() {
      return true;
    },
  };
}

const request: RlmCompletionRequest = {
  purpose: 'test',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize the billing retry section.' }] }],
  signal: new AbortController().signal,
};

describe('P1 subcall usage provenance', () => {
  it('marks character-based usage as estimated and reports a consistent total', async () => {
    const subcall = createAdapterSubcall({
      provider: 'openai',
      model: 'gpt-test',
      parameters: DEFAULT_PARAMETERS,
      resolveApiKey: async () => 'key',
      signal: new AbortController().signal,
      adapter: scriptedAdapter([{ type: 'delta_text', content: 'A grounded answer about retries.' }]),
    });
    const completion = await subcall.complete(request);
    expect(completion.usageProvenance).toBe('estimated');
    expect(completion.usage.inputTokens).toBeGreaterThan(0);
    expect(completion.usage.outputTokens).toBeGreaterThan(0);
    expect(completion.usage.totalTokens).toBe(completion.usage.inputTokens + completion.usage.outputTokens);
  });

  it('keeps provider-reported usage distinct and never double-counts cached or thinking tokens', async () => {
    const subcall = createAdapterSubcall({
      provider: 'openai',
      model: 'gpt-test',
      parameters: DEFAULT_PARAMETERS,
      resolveApiKey: async () => 'key',
      signal: new AbortController().signal,
      adapter: scriptedAdapter([
        { type: 'delta_text', content: 'Answer.' },
        {
          type: 'usage',
          usage: { inputTokens: 120, outputTokens: 30, thinkingTokens: 12, cachedTokens: 40, totalTokens: 0 },
        },
      ]),
    });
    const completion = await subcall.complete(request);
    expect(completion.usageProvenance).toBe('provider_reported');
    expect(completion.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      thinkingTokens: 12,
      cachedTokens: 40,
      totalTokens: 150,
    });
  });

  it('charges a provider total that lacks a breakdown instead of dropping it', async () => {
    const subcall = createAdapterSubcall({
      provider: 'openai',
      model: 'gpt-test',
      parameters: DEFAULT_PARAMETERS,
      resolveApiKey: async () => 'key',
      signal: new AbortController().signal,
      adapter: scriptedAdapter([
        { type: 'delta_text', content: 'Answer.' },
        { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, totalTokens: 80 } },
      ]),
    });
    const completion = await subcall.complete(request);
    expect(completion.usage.inputTokens).toBe(80);
    expect(completion.usage.totalTokens).toBe(80);
    expect(completion.usageProvenance).toBe('provider_reported');
  });
});

describe('P1 resource ledger integrity', () => {
  const pricing = { inputPerMillionTokens: 1, outputPerMillionTokens: 2 };

  it('separates estimated and provider-reported tokens and keeps mixed provenance explicit', () => {
    const ledger = new RlmResourceLedger({ budget: { ...DEFAULT_RLM_BUDGET }, pricing });
    ledger.recordUsage(100, 50, { provenance: 'estimated' });
    ledger.recordUsage(200, 100, { provenance: 'provider_reported', thinkingTokens: 25, cachedTokens: 500 });
    const usage = ledger.usage(0);
    expect(usage.inputTokens).toBe(300);
    expect(usage.outputTokens).toBe(150);
    expect(usage.totalTokens).toBe(450);
    expect(usage.usageProvenance).toBe('mixed');
    expect(usage.providerReported).toMatchObject({ inputTokens: 200, outputTokens: 100, totalTokens: 300 });
    expect(usage.estimated).toMatchObject({ inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    // Cached tokens are a subset of input and thinking tokens never inflate the total.
    expect(usage.cachedTokens).toBe(500);
    expect(usage.thinkingTokens).toBe(25);
    expect(usage.costEstimated).toBe(true);
  });

  it('rejects invalid measurements without reducing usage and then fails closed', () => {
    const ledger = new RlmResourceLedger({ budget: { ...DEFAULT_RLM_BUDGET }, pricing });
    ledger.recordUsage(100, 40);
    ledger.recordUsage(-50, Number.NaN, { provenance: 'provider_reported' });
    const usage = ledger.usage(0);
    expect(usage.inputTokens).toBe(100);
    expect(usage.outputTokens).toBe(40);
    expect(usage.invalidMeasurements).toBe(1);
    expect(() => ledger.reserveModelCall(1)).toThrow(RlmBudgetExceeded);
  });

  it('normalizes an invalid budget to conservative defaults instead of disabling limits', () => {
    const ledger = new RlmResourceLedger({
      budget: { ...DEFAULT_RLM_BUDGET, maxModelCalls: Number.NaN, maxCalls: -3 },
      pricing,
    });
    expect(ledger.budget.maxModelCalls).toBe(DEFAULT_RLM_BUDGET.maxModelCalls);
    expect(ledger.budget.maxCalls).toBe(DEFAULT_RLM_BUDGET.maxCalls);
  });

  it('ignores invalid pricing and never reports a fabricated cost', () => {
    const ledger = new RlmResourceLedger({
      budget: { ...DEFAULT_RLM_BUDGET },
      pricing: { inputPerMillionTokens: Number.NaN, outputPerMillionTokens: 2 },
    });
    ledger.recordUsage(1_000, 1_000);
    const usage = ledger.usage(0);
    expect(usage.costUsd).toBe(0);
    expect(usage.costEstimated).toBe(true);
  });
});

describe('P1 RLM source independence', () => {
  const base: RlmApplicabilityInput = {
    goal: 'Compare how the execution pipeline, persistence layer and tool system interact across this unfamiliar repository',
    category: 'coding',
    historyTokens: 6000,
    externalChars: 50_000,
    largestSourceChars: 12_000,
    contextWindowTokens: 8_192,
    subcallAvailable: true,
    mode: 'agent',
    requested: 'auto',
    sourceCount: 4,
    complexity: 'high',
  };

  it('treats unknown independence as unknown instead of deriving regions from source count', () => {
    const applicability = assessRlmApplicability(base);
    expect(independentRegionCount(base)).toBe(0);
    expect(applicability.regionFactor).toBe(0);
    expect(applicability.reasons.join(' ')).toMatch(/independence was not established/i);
    const decision = planRlmDecision(base);
    expect(decision.strategy).not.toBe('map_reduce');
    expect(decision.strategy).not.toBe('cross_source_synthesis');
  });

  it('counts only distinct independence groups when provenance is supplied', () => {
    expect(independentRegionCount({ sourceIndependenceGroups: ['project-a', 'project-a', 'project-b'] })).toBe(2);
    const groups = ['github.com', 'github.com', 'docs.example.com', 'blog.example.com'];
    expect(independentRegionCount({ sourceIndependenceGroups: groups })).toBe(3);
    const decision = planRlmDecision({ ...base, sourceIndependenceGroups: groups });
    expect(['map_reduce', 'cross_source_synthesis', 'evidence_aggregation', 'hierarchical']).toContain(decision.strategy);
  });
});

function adaptationRun(input: {
  used: boolean;
  outcome: 'verified' | 'completed' | 'failed';
  verificationPassed: boolean | null;
  failures?: number;
  externalChars?: number;
  id: string;
}): RunExperience {
  return {
    id: input.id,
    scope: 'local',
    surface: 'browser',
    createdAt: 1000,
    finishedAt: 2000,
    goalKey: 'g',
    goalSummary: 'g',
    category: 'coding',
    provider: 'openai',
    model: 'm',
    outcome: input.outcome,
    verificationPassed: input.verificationPassed,
    iterations: 1,
    replans: 0,
    toolCalls: 0,
    failures: input.failures ?? 0,
    tools: [],
    sequence: [],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: input.used, calls: input.used ? 1 : 0, modelCalls: input.used ? 1 : 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    durationMs: 1000,
    sensitivity: 'normal',
    signals: {
      rlmDecision: input.used ? 'recommended' : 'off',
      contextPressure: 0.5,
      externalChars: input.externalChars ?? 20_000,
      historyTokens: 0,
      repeatWarnings: 0,
      verificationAsked: false,
      contextGuidance: false,
      preferredToolsApplied: false,
    },
  };
}

describe('P1 RLM adaptive policy evidence', () => {
  const options = { now: 10_000 };

  it('does not move the threshold on fewer than the minimum samples', () => {
    const runs = [
      ...Array.from({ length: RLM_ADAPT_MIN_SAMPLES - 1 }, (_, index) => adaptationRun({ id: `w${index}`, used: true, outcome: 'verified', verificationPassed: true })),
      ...Array.from({ length: RLM_ADAPT_MIN_SAMPLES }, (_, index) => adaptationRun({ id: `c${index}`, used: false, outcome: 'failed', verificationPassed: false })),
    ];
    const result = evaluateRlmAdaptation(runs, {}, options);
    expect(result.coding?.thresholdOffset).toBe(0);
  });

  it('does not count unverified completions as verified failures', () => {
    const runs = [
      ...Array.from({ length: RLM_ADAPT_MIN_SAMPLES }, (_, index) => adaptationRun({ id: `w${index}`, used: true, outcome: 'verified', verificationPassed: true })),
      ...Array.from({ length: RLM_ADAPT_MIN_SAMPLES }, (_, index) => adaptationRun({ id: `c${index}`, used: false, outcome: 'completed', verificationPassed: null, failures: 0 })),
    ];
    const result = evaluateRlmAdaptation(runs, {}, options);
    expect(result.coding?.withoutRlmVerified).toBe(0);
    expect(result.coding?.withoutRlmUnverified).toBe(RLM_ADAPT_MIN_SAMPLES);
    expect(result.coding?.thresholdOffset).toBe(0);
  });

  it('does not react to statistically weak differences', () => {
    const runs = [
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `w${index}`, used: true, outcome: index < 4 ? 'verified' : 'failed', verificationPassed: index < 4 })),
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `c${index}`, used: false, outcome: index < 3 ? 'verified' : 'failed', verificationPassed: index < 3 })),
    ];
    const result = evaluateRlmAdaptation(runs, {}, options);
    expect(result.coding?.thresholdOffset).toBe(0);
  });

  it('does not compare runs from different task-size cohorts', () => {
    const runs = [
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `w${index}`, used: true, outcome: 'verified', verificationPassed: true, externalChars: 2_000 })),
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `c${index}`, used: false, outcome: 'failed', verificationPassed: false, externalChars: 80_000 })),
    ];
    const result = evaluateRlmAdaptation(runs, {}, options);
    expect(result.coding?.thresholdOffset).toBe(0);
    expect(result.coding?.windowFrom).toBeUndefined();
  });

  it('moves within bounds when a comparable cohort shows a clear verified difference', () => {
    const runs = [
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `w${index}`, used: true, outcome: 'verified', verificationPassed: true })),
      ...Array.from({ length: 6 }, (_, index) => adaptationRun({ id: `c${index}`, used: false, outcome: 'failed', verificationPassed: false })),
    ];
    let previous: Parameters<typeof evaluateRlmAdaptation>[1] = {};
    for (let step = 0; step < 12; step += 1) {
      previous = evaluateRlmAdaptation(runs, previous, options);
    }
    const entry = previous.coding;
    expect(entry?.thresholdOffset).toBe(-0.2);
    expect(entry?.windowFrom).toBe(2000);
    expect(entry?.windowTo).toBe(2000);
    expect(entry?.withRlmLower).toBeGreaterThan(0.5);
  });
});

describe('P1 run duration separation', () => {
  it('records total duration from the run start rather than reconstructing it from RLM time', async () => {
    let clock = 1_000;
    const store = new MemoryIntelligenceStore();
    const runtime = new IntelligenceRuntime({
      store,
      scope: 'local',
      surface: 'browser',
      provider: 'openai',
      model: 'gpt-test',
      contextWindowTokens: 8_000,
      parameters: DEFAULT_PARAMETERS,
      signal: new AbortController().signal,
      settings: { learning: true, rsi: false, rlm: 'off' },
      subcall: null,
      now: () => clock,
    });
    await runtime.prepare({ goal: 'Fix the billing retry logic', toolNames: ['read_file'], mode: 'agent' });
    clock = 5_000;
    const report = await runtime.finishUnsuccessful('failed', { reason: 'provider outage' });
    expect(report.experience).not.toBeNull();
    expect(report.experience?.durationMs).toBe(4_000);
    expect(report.experience?.verificationPassed).toBe(false);
  });
});
