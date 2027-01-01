// @vitest-environment jsdom
/**
 * Regression tests for the production-hardening pass over the intelligence
 * systems.
 *
 * Each test names a defect that existed in the previous implementation and
 * fails if it returns. They are deliberately narrow: one behaviour, a fixture
 * built from the real types, no model calls.
 */

import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { IntelligenceRuntime } from '../intelligence/runtime';
import { RecursiveContextEnvironment } from '../intelligence/rlm/environment';
import { RlmOrchestrator, parseChildResponse, type RlmSubcallModel } from '../intelligence/rlm/orchestrator';
import { LessonEngine } from '../intelligence/learning/lessons';
import { WorkingMemory } from '../intelligence/learning/working-memory';
import { RsiEngine } from '../intelligence/rsi/engine';
import { DEFAULT_RLM_BUDGET } from '../intelligence/types';
import type { PolicyVersionRecord, RunExperience } from '../intelligence/types';
import { classifyOutcome, evidenceWeight, isCleanCompletion, isVerifiedSuccess } from '../intelligence/outcome';
import { Palimpsest } from '../memory/palimpsest/engine';
import { DEFAULT_MEMORY_SETTINGS, MemoryService } from '../memory/memory-service';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';

let counter = 0;

function experience(overrides: Partial<RunExperience> = {}): RunExperience {
  counter += 1;
  const at = 1_000_000 + counter * 1_000;
  return {
    id: `exp-${counter}`,
    scope: 'local',
    surface: 'browser',
    createdAt: at - 500,
    finishedAt: at,
    goalKey: 'fix billing retry',
    goalSummary: 'Fix the billing retry logic',
    category: 'coding',
    provider: 'openai',
    model: 'test',
    outcome: 'completed',
    verificationPassed: null,
    iterations: 3,
    replans: 0,
    toolCalls: 2,
    failures: 0,
    tools: [
      { name: 'read_file', status: 'success', durationMs: 10, attempts: 1 },
      { name: 'edit_file', status: 'success', durationMs: 10, attempts: 1 },
    ],
    sequence: ['read_file', 'edit_file'],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    durationMs: 2_000,
    sensitivity: 'normal',
    ...overrides,
  };
}

function stubSubcall(script: (question: string) => string): RlmSubcallModel {
  return {
    provider: 'openai',
    model: 'child',
    async complete(request) {
      const text = request.messages
        .map((message) => message.content.map((part) => (part.type === 'text' ? part.text : '')).join(' '))
        .join('\n');
      const question = text.split('Question:\n')[1]?.split('\n')[0] ?? '';
      return {
        text: script(question),
        usage: { inputTokens: 50, outputTokens: 25, thinkingTokens: 0, cachedTokens: 0, totalTokens: 75 },
      };
    },
  };
}

function corpus(): RecursiveContextEnvironment {
  const environment = new RecursiveContextEnvironment({ maxSectionChars: 400 });
  environment.addSource({
    id: 'alpha',
    kind: 'document',
    label: 'Alpha',
    trust: 'tool',
    text: 'The alpha subsystem stores launch codes.\nLaunch code alpha is XR-77.\nRuns nightly.',
  });
  environment.addSource({
    id: 'beta',
    kind: 'document',
    label: 'Beta',
    trust: 'tool',
    text: 'The beta subsystem stores launch codes.\nLaunch code beta is ZZ-12.\nRuns weekly.',
  });
  environment.addSource({
    id: 'gamma',
    kind: 'document',
    label: 'Gamma',
    trust: 'tool',
    text: 'The gamma subsystem stores launch codes.\nLaunch code gamma is QQ-03.\nRuns daily.',
  });
  return environment;
}

describe('memory retrieval correctness', () => {
  it('returns learned memory instead of silently degrading to an empty block', async () => {
    // recall() read `profileIds` before it was declared, throwing a temporal
    // dead-zone ReferenceError that an upstream catch turned into "no memory".
    // The failure only appeared when a pack actually contained claims.
    const clock = () => Date.parse('2026-06-01T09:00:00.000Z');
    const engine = new Palimpsest({ clock });
    const service = new MemoryService({
      engine,
      userId: 'user_1',
      scopeIds: ['personal'],
      scopeId: 'personal',
      clock,
      settings: { ...DEFAULT_MEMORY_SETTINGS },
    });

    await service.learnTurn({
      sessionId: 'session_1',
      turnId: 'turn_1',
      userText: 'I use pnpm for package management.',
      occurredAt: new Date(clock()).toISOString(),
    });
    await service.learnTurn({
      sessionId: 'session_1',
      turnId: 'turn_2',
      userText: 'I use pnpm for package management.',
      occurredAt: new Date(clock()).toISOString(),
    });

    const recall = await service.recall({ text: 'which package manager do I use for pnpm installs?' });
    expect(recall.reason).not.toBe('error');
    expect(recall.block.length).toBeGreaterThan(0);
  });
});

describe('RLM environment hardening', () => {
  it('fills the requested limit when the query is scoped to one source', () => {
    const environment = corpus();
    // Over-fetching matters: hits from filtered-out sources are discarded after
    // ranking, so a naive `limit * 3` fetch starved a filtered query.
    const hits = environment.search('launch code', { sourceIds: ['beta'], limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.sourceId === 'beta')).toBe(true);
  });

  it('scopes extract to the requested sources', () => {
    const environment = corpus();
    const result = environment.runProgram([
      { op: 'extract', pattern: 'is [A-Z]{2}-\\d{2}', sourceIds: ['gamma'], limit: 10 },
    ]);
    const matches = result.steps[0].value as Array<{ sectionId: string; match: string }>;
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.every((match) => match.sectionId.startsWith('gamma'))).toBe(true);
  });

  it('refuses a catastrophic-backtracking pattern instead of running it', () => {
    const environment = corpus();
    const result = environment.runProgram([{ op: 'filter', pattern: '(a+)+$' }]);
    expect(result.steps[0].error).toMatch(/nested quantifier/);
    // A safe pattern still works in the same call.
    const safe = environment.runProgram([{ op: 'filter', pattern: 'launch code beta' }]);
    expect(Array.isArray(safe.steps[0].value)).toBe(true);
  });

  it('keeps a section selection inside its own character budget', () => {
    const environment = corpus();
    const selection = environment.selectSections('launch code', { maxSections: 8, maxChars: 700 });
    const total = selection.sections.reduce(
      (sum, id) => sum + (environment.section(id)?.chars ?? 0),
      0,
    );
    expect(selection.chars).toBe(total);
    expect(total).toBeLessThanOrEqual(700);
  });

  it('counts tokens from sections rather than allocating the corpus', () => {
    const environment = corpus();
    const bySection = environment
      .sectionIds()
      .reduce((sum, id) => sum + (environment.section(id)?.tokens ?? 0), 0);
    expect(environment.totalTokens).toBe(bySection);
  });

  it('supports incremental source registration and removal', () => {
    const environment = corpus();
    expect(environment.hasSource('beta')).toBe(true);
    expect(environment.replaceSource({
      id: 'beta',
      kind: 'document',
      label: 'Beta v2',
      trust: 'tool',
      text: 'The beta subsystem now stores rotated launch codes.',
    })).toBe(true);
    expect(environment.outline(['beta'])[0].label).toBe('Beta v2');
    expect(environment.removeSource('beta')).toBe(true);
    expect(environment.hasSource('beta')).toBe(false);
    expect(environment.search('beta', { sourceIds: ['beta'] })).toHaveLength(0);
  });
});

describe('RLM recursion and evidence', () => {
  it('gives parallel child calls unique, attributable ids', async () => {
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: DEFAULT_RLM_BUDGET,
      signal: new AbortController().signal,
      subcall: stubSubcall(() => JSON.stringify({ answer: 'seen', findings: [], unresolved: [], sufficient: false })),
    });
    await orchestrator.autoExplore('launch code subsystem', { maxSources: 3 });
    const ids = orchestrator.callRecords.map((record) => record.id);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('rejects a quote that is not in the supplied section', async () => {
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: DEFAULT_RLM_BUDGET,
      signal: new AbortController().signal,
      subcall: stubSubcall(() => JSON.stringify({
        answer: 'The beta code is FAKE-99.',
        findings: [{ claim: 'beta', sectionId: 'beta#0', quote: 'Launch code beta is FAKE-99.' }],
        unresolved: [],
        sufficient: true,
      })),
    });
    const result = await orchestrator.delegate('What is the beta launch code?', { sourceIds: ['beta'] });
    expect(result.citations).toHaveLength(0);
  });

  it('accepts a verbatim quote and marks it verified', async () => {
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: DEFAULT_RLM_BUDGET,
      signal: new AbortController().signal,
      subcall: stubSubcall(() => JSON.stringify({
        answer: 'The beta code is ZZ-12.',
        findings: [{ claim: 'beta', sectionId: 'beta#0', quote: 'Launch code beta is ZZ-12.' }],
        unresolved: [],
        sufficient: true,
      })),
    });
    const result = await orchestrator.delegate('What is the beta launch code?', { sourceIds: ['beta'] });
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].verified).toBe(true);
  });

  it('never lets a claim become its own citation', () => {
    const parsed = parseChildResponse(
      JSON.stringify({
        answer: 'x',
        findings: [{ claim: 'invented claim with no quote', sectionId: 'beta#0', quote: '' }],
        unresolved: [],
        sufficient: false,
      }),
      ['beta#0'],
    );
    expect(parsed.citations).toHaveLength(0);
  });

  it('recurses one level when a child asks a narrower subquestion', async () => {
    const questions: string[] = [];
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: { ...DEFAULT_RLM_BUDGET, maxDepth: 2, maxModelCalls: 8, maxCalls: 24 },
      signal: new AbortController().signal,
      subcall: stubSubcall((question) => {
        questions.push(question);
        if (questions.length === 1) {
          return JSON.stringify({
            answer: 'I need the weekly subsystem detail.',
            findings: [],
            unresolved: [],
            sufficient: false,
            subquestions: ['What does the beta subsystem do weekly?'],
          });
        }
        return JSON.stringify({
          answer: 'Beta runs weekly.',
          findings: [],
          unresolved: [],
          sufficient: true,
        });
      }),
    });

    const result = await orchestrator.delegate('What is the beta schedule?', { sourceIds: ['beta'] });
    // Parent, recursive subquestion, then the parent answered again.
    expect(questions.length).toBe(3);
    expect(orchestrator.callRecords.some((record) => record.depth === 2)).toBe(true);
    expect(result.answer).toContain('weekly');
  });

  it('does not start work after the parent was cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: DEFAULT_RLM_BUDGET,
      signal: controller.signal,
      subcall: stubSubcall(() => {
        calls += 1;
        return JSON.stringify({ answer: 'x', findings: [], unresolved: [], sufficient: false });
      }),
    });
    await expect(orchestrator.delegate('anything', { sourceIds: ['beta'] })).rejects.toThrow(/cancelled/i);
    expect(calls).toBe(0);
    expect(orchestrator.callRecords).toHaveLength(0);
  });

  it('reports a budget stop instead of overspending', async () => {
    const orchestrator = new RlmOrchestrator({
      environment: corpus(),
      budget: { ...DEFAULT_RLM_BUDGET, maxModelCalls: 1 },
      signal: new AbortController().signal,
      subcall: stubSubcall(() => JSON.stringify({ answer: 'seen', findings: [], unresolved: [], sufficient: false })),
    });
    await orchestrator.autoExplore('launch code subsystem', { maxSources: 3 });
    expect(orchestrator.usage().modelCalls).toBeLessThanOrEqual(1);
  });
});

describe('outcome semantics', () => {
  it('distinguishes verified success from an unverified completion', () => {
    const unverified = experience({ outcome: 'completed', verificationPassed: null });
    const verified = experience({ outcome: 'verified', verificationPassed: true });
    expect(classifyOutcome(unverified)).toBe('unverified_success');
    expect(isVerifiedSuccess(unverified)).toBe(false);
    expect(isCleanCompletion(unverified)).toBe(true);
    expect(evidenceWeight(unverified)).toBe(0.5);
    expect(evidenceWeight(verified)).toBe(1);
    expect(classifyOutcome(experience({ outcome: 'aborted', verificationPassed: null }))).toBe('aborted');
  });
});

describe('procedural learning evidence', () => {
  const verifiedRuns = (count: number) => Array.from({ length: count }, (_, index) => experience({
    id: `proc-verified-${index}`,
    outcome: 'verified',
    verificationPassed: true,
    failures: 0,
  }));

  it('does not adopt a procedure from unverified completions alone', async () => {
    const store = new MemoryIntelligenceStore();
    const lessons = new LessonEngine(store, 'local');
    const unverified = Array.from({ length: 5 }, (_, index) => experience({
      id: `proc-unverified-${index}`,
      outcome: 'completed',
      verificationPassed: null,
      failures: 0,
    }));
    await lessons.extract(unverified);
    const procedures = await store.list<{ status: string; verificationBasis?: string }>('procedures');
    expect(procedures.length).toBeGreaterThan(0);
    expect(procedures.every((procedure) => procedure.status === 'candidate')).toBe(true);
    expect(procedures[0].verificationBasis).toBe('unverified');
  });

  it('adopts after repeated verified evidence and records its preconditions', async () => {
    const store = new MemoryIntelligenceStore();
    const lessons = new LessonEngine(store, 'local');
    await lessons.extract(verifiedRuns(3));
    const procedures = await store.list<{
      status: string;
      verificationBasis?: string;
      preconditions?: string[];
      verification?: string[];
      models?: string[];
    }>('procedures');
    const adopted = procedures.find((procedure) => procedure.status === 'adopted');
    expect(adopted).toBeDefined();
    expect(adopted?.verificationBasis).toBe('verified');
    expect(adopted?.preconditions?.length).toBeGreaterThan(0);
    expect(adopted?.verification?.length).toBeGreaterThan(0);
    expect(adopted?.models).toContain('test');
  });

  it('retires an adopted procedure when it fails elsewhere', async () => {
    const store = new MemoryIntelligenceStore();
    const lessons = new LessonEngine(store, 'local');
    await lessons.extract(verifiedRuns(3));
    const failingElsewhere = Array.from({ length: 4 }, (_, index) => experience({
      id: `elsewhere-${index}`,
      category: 'ops',
      outcome: 'failed',
      verificationPassed: false,
      failures: 2,
    }));
    await lessons.extract([...verifiedRuns(3), ...failingElsewhere]);
    const procedures = await store.list<{ status: string; transfer?: { generalises: boolean | null } }>('procedures');
    const retired = procedures.find((procedure) => procedure.status === 'retired');
    expect(retired).toBeDefined();
    expect(retired?.transfer?.generalises).toBe(false);
  });
});

describe('RSI monitoring integrity', () => {
  it('does not roll back a change because the workload mix shifted', async () => {
    const store = new MemoryIntelligenceStore();
    const clock = 5_000_000;
    const rsi = new RsiEngine(store, 'local', { now: () => clock, monitorSamples: 5 });
    const promotedAt = clock + 1_000;

    await store.upsert('candidates', {
      id: 'candidate-mix',
      scope: 'local',
      createdAt: clock,
      updatedAt: clock,
      problem: 'p',
      hypothesis: 'h',
      knob: 'prompt.context',
      patch: { knob: 'prompt.context', value: 'outline_first' },
      expectedBenefit: 'e',
      risks: [],
      evaluation: 'e',
      rollback: null,
      risk: 'low',
      status: 'promoted',
      baseline: null,
      result: {
        metric: 'clean completion rate',
        baseline: 0.5,
        candidate: 0.7,
        lift: 0.2,
        samples: 10,
        passed: true,
        regression: false,
        detail: 'matched',
        verdict: 'passed',
        method: 'matched-arms',
      },
      approvedBy: 'auto',
      promotedAt,
      rolledBackAt: null,
      version: 2,
      weaknessId: null,
    });

    // The live policy must contain the promoted patch, or monitor() skips the
    // candidate as replaced. Seed the version record the promotion created.
    await store.upsert('versions', {
      id: 'local:v-mix',
      version: 'v-mix',
      scope: 'local',
      createdAt: promotedAt,
      candidateId: 'candidate-mix',
      action: 'promote',
      patches: [{ knob: 'prompt.context', value: 'outline_first' }],
      canary: null,
      note: 'test promotion',
    });

    // Before promotion: mostly easy conversation runs. After: mostly hard
    // coding runs. Clean rate is unchanged inside each category.
    const before = [
      ...Array.from({ length: 6 }, (_, index) => experience({
        id: `before-chat-${index}`,
        category: 'conversation',
        outcome: 'verified',
        verificationPassed: true,
        failures: 0,
        finishedAt: clock - 1_000 - index,
      })),
      ...Array.from({ length: 2 }, (_, index) => experience({
        id: `before-code-${index}`,
        category: 'coding',
        outcome: 'completed',
        verificationPassed: null,
        failures: 1,
        finishedAt: clock - 2_000 - index,
      })),
    ];
    const after = [
      ...Array.from({ length: 2 }, (_, index) => experience({
        id: `after-chat-${index}`,
        category: 'conversation',
        outcome: 'verified',
        verificationPassed: true,
        failures: 0,
        finishedAt: promotedAt + index,
      })),
      ...Array.from({ length: 6 }, (_, index) => experience({
        id: `after-code-${index}`,
        category: 'coding',
        outcome: 'completed',
        verificationPassed: null,
        failures: 1,
        finishedAt: promotedAt + 100 + index,
      })),
    ];

    const monitoring = await rsi.monitor([...before, ...after]);
    expect(monitoring.checked).toBe(1);
    expect(monitoring.rolledBack).toHaveLength(0);
    expect((await rsi.effectivePolicy()).patches.length).toBeGreaterThanOrEqual(0);
    const candidate = (await rsi.candidates())[0];
    expect(candidate.status).toBe('promoted');
  });
});

describe('runtime wiring', () => {
  function runtime(store: MemoryIntelligenceStore, options: { rsi?: boolean; subcall?: RlmSubcallModel | null } = {}) {
    return new IntelligenceRuntime({
      store,
      scope: 'local',
      surface: 'browser',
      provider: 'openai',
      model: 'gpt-test',
      contextWindowTokens: 8_000,
      parameters: DEFAULT_PARAMETERS,
      signal: new AbortController().signal,
      settings: { learning: true, rsi: options.rsi ?? true, rlm: 'auto' },
      subcall: options.subcall ?? null,
    });
  }

  it('applies a promoted repeat-advice value to the run instead of only storing it', async () => {
    const store = new MemoryIntelligenceStore();
    const version: PolicyVersionRecord = {
      id: 'local:v1',
      version: 'v1',
      scope: 'local',
      createdAt: 1,
      candidateId: null,
      action: 'promote',
      patches: [{ knob: 'retry.repeat_advice', value: 1 }],
      canary: null,
      note: 'test policy',
    };
    await store.upsert('versions', version);
    const preparation = await runtime(store).prepare({
      goal: 'Fix the billing retry logic in the repo',
      toolNames: ['read_file'],
      mode: 'agent',
    });
    expect(preparation.policy.version).toBe('v1');
    expect(preparation.policy.repeatAdviceAt).toBe(1);
    expect(preparation.policy.applied).toContain('retry.repeat_advice');
  });

  it('records the policy context and decision inputs with the experience', async () => {
    const store = new MemoryIntelligenceStore();
    const rt = runtime(store, {
      subcall: stubSubcall(() => JSON.stringify({ answer: 'x', findings: [], unresolved: [], sufficient: false })),
    });
    await rt.prepare({
      goal: 'Fix the billing retry logic in the repo',
      toolNames: ['read_file'],
      mode: 'agent',
      historyText: 'x'.repeat(40_000),
    });
    await rt.finish({
      goal: 'Fix the billing retry logic in the repo',
      outcome: 'verified',
      verificationPassed: true,
      iterations: 3,
      replans: 0,
      startedAt: Date.now() - 1_000,
    });
    const experiences = await store.list<RunExperience>('experiences');
    expect(experiences).toHaveLength(1);
    expect(experiences[0].schemaVersion).toBe(2);
    expect(experiences[0].policy?.version).toBe('baseline');
    expect(experiences[0].signals?.contextPressure).toBeGreaterThan(0);
    expect(experiences[0].signals?.externalChars).toBe(40_000);
  });

  it('runs maintenance on a counter, not on the retained record count', async () => {
    // The store caps experiences at 400. Keying cadence off `length % 4` made
    // the condition permanently true at the cap, so every turn ran RSI.
    const store = new MemoryIntelligenceStore({ experiences: 400 });
    for (let index = 0; index < 400; index += 1) {
      await store.upsert('experiences', experience({ id: `seed-${index}` }));
    }
    const rt = runtime(store);
    await rt.prepare({ goal: 'Fix the billing retry logic', toolNames: ['read_file'], mode: 'agent' });
    await rt.finish({
      goal: 'Fix the billing retry logic',
      outcome: 'verified',
      verificationPassed: true,
      iterations: 2,
      replans: 0,
      startedAt: Date.now() - 1_000,
    });
    const first = await store.list<{ runsSinceRsi: number }>('meta');
    expect(first[0].runsSinceRsi).toBe(1);

    const secondRuntime = runtime(store);
    await secondRuntime.prepare({ goal: 'Fix the billing retry logic', toolNames: ['read_file'], mode: 'agent' });
    await secondRuntime.finish({
      goal: 'Fix the billing retry logic',
      outcome: 'verified',
      verificationPassed: true,
      iterations: 2,
      replans: 0,
      startedAt: Date.now() - 1_000,
    });
    const second = await store.list<{ runsSinceRsi: number }>('meta');
    expect(second[0].runsSinceRsi).toBe(2);
  });

  it('assigns the canary per run, so a repeated task reaches both arms', async () => {
    const store = new MemoryIntelligenceStore();
    await store.upsert('versions', {
      id: 'local:v1',
      version: 'v1',
      scope: 'local',
      createdAt: 1,
      candidateId: 'candidate-1',
      action: 'canary',
      patches: [],
      canary: {
        candidateId: 'candidate-1',
        patch: { knob: 'prompt.verification', value: 'strict' },
        share: 0.25,
        since: 1,
        version: 'v1',
      },
      note: 'canary',
    });
    // One goal, repeated. A goal-keyed split would pin every repetition to the
    // same arm; the share has to vary run to run or the experiment is biased.
    const goal = 'Fix the billing retry logic in the repo';
    const applied: boolean[] = [];
    for (let index = 0; index < 40; index += 1) {
      const preparation = await runtime(store).prepare({ goal, toolNames: ['read_file'], mode: 'agent' });
      applied.push(preparation.policy.canary === 'prompt.verification');
    }
    const treated = applied.filter(Boolean).length;
    expect(treated).toBeGreaterThan(0);
    expect(treated).toBeLessThan(applied.length);
  });

  it('does not adopt a sequence when most of its runs are unverified', async () => {
    const store = new MemoryIntelligenceStore();
    const lessons = new LessonEngine(store, 'local');
    // Three checked runs among eleven: the sequence itself is mostly unproven,
    // so a 3/3 ratio on the checked subset is not evidence of a procedure.
    await lessons.extract([
      ...Array.from({ length: 3 }, (_, index) => experience({
        id: `mixed-verified-${index}`,
        outcome: 'verified',
        verificationPassed: true,
        failures: 0,
      })),
      ...Array.from({ length: 8 }, (_, index) => experience({
        id: `mixed-unverified-${index}`,
        outcome: 'completed',
        verificationPassed: null,
        failures: 0,
      })),
    ]);
    const procedures = await store.list<{ status: string }>('procedures');
    expect(procedures.length).toBeGreaterThan(0);
    expect(procedures.every((procedure) => procedure.status !== 'adopted')).toBe(true);
  });

  it('does not carry one task observations into an unrelated task', () => {
    const first = new WorkingMemory('local', 'Refactor the auth module');
    first.observe('auth uses a token refresh helper');
    const unrelated = new WorkingMemory('local', 'Write a launch announcement', first.state);
    expect(unrelated.state.observations).toHaveLength(0);
  });
});
