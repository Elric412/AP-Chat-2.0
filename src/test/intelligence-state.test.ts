import { describe, expect, it } from 'vitest';
import { summarizeIntelligenceState } from '../intelligence/state';
import type { HarnessEntry } from '../intelligence/harness/types';
import type {
  ImprovementCandidate,
  IntelligenceMeta,
  Lesson,
  PolicyVersionRecord,
  Procedure,
  RunExperience,
  SemanticFact,
} from '../intelligence/types';

const scope = 'user:alice';

function experience(overrides: Partial<RunExperience> = {}): RunExperience {
  return {
    id: 'exp-1',
    scope,
    surface: 'chat',
    createdAt: 1_000,
    finishedAt: 2_000,
    goalKey: 'goal',
    goalSummary: 'Fix a bug',
    category: 'coding',
    provider: 'openrouter',
    model: 'model-a',
    outcome: 'success',
    verificationPassed: true,
    iterations: 1,
    replans: 0,
    toolCalls: 2,
    failures: 0,
    tools: [],
    sequence: [],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, depth: 0, delegates: 0 },
    ...overrides,
  } as unknown as RunExperience;
}

function lesson(overrides: Partial<Lesson> = {}): Lesson {
  return {
    id: 'lesson-1',
    scope,
    kind: 'failure',
    signature: 'sig',
    mechanism: 'tool_misuse',
    observation: 'observed',
    rule: 'Read the file before editing it.',
    trigger: { category: 'coding' },
    evidence: ['exp-1'],
    occurrences: 3,
    confidence: 0.8,
    status: 'adopted',
    appliedCount: 4,
    helpedCount: 3,
    hurtCount: 0,
    version: 1,
    ...overrides,
  } as unknown as Lesson;
}

function candidate(overrides: Partial<ImprovementCandidate> = {}): ImprovementCandidate {
  return {
    id: 'cand-1',
    scope,
    createdAt: 10,
    updatedAt: 20,
    problem: 'Tool calls fail on missing paths',
    hypothesis: 'Prompt the model to list first',
    knob: 'prompt_note',
    patch: { notes: [] },
    expectedBenefit: 'fewer retries',
    risks: [],
    evaluation: 'clean rate',
    rollback: null,
    risk: 'low',
    status: 'promoted',
    baseline: { label: 'clean rate', value: 0.6, samples: 12 },
    result: {
      metric: 'clean rate',
      baseline: 0.6,
      candidate: 0.75,
      lift: 0.15,
      samples: 12,
      passed: true,
      regression: false,
      detail: '',
      verdict: 'lift',
    },
    approvedBy: null,
    promotedAt: 20,
    rolledBackAt: null,
    version: 2,
    weaknessId: null,
    ...overrides,
  } as unknown as ImprovementCandidate;
}

function harnessEntry(overrides: Partial<HarnessEntry> = {}): HarnessEntry {
  return {
    id: 'h-1',
    scope,
    kind: 'prompt',
    name: 'check-paths',
    description: 'Check paths before writing',
    body: 'Always list the directory first.',
    trigger: { category: 'coding' },
    status: 'active',
    confidence: 0.7,
    successCount: 3,
    failureCount: 1,
    evidence: ['exp-1'],
    provenance: 'refine',
    version: 1,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  } as unknown as HarnessEntry;
}

describe('server intelligence state summary', () => {
  it('reports what the server actually learned for this scope', () => {
    const state = summarizeIntelligenceState({
      scope,
      experiences: [experience(), experience({ id: 'exp-2', failures: 2, outcome: 'failed' })],
      lessons: [lesson(), lesson({ id: 'lesson-2', status: 'pending', confidence: 0.2 })],
      procedures: [
        { id: 'p-1', scope, status: 'adopted' } as unknown as Procedure,
        { id: 'p-2', scope, status: 'candidate' } as unknown as Procedure,
      ],
      facts: [
        { id: 'f-1', scope, status: 'active' } as unknown as SemanticFact,
        { id: 'f-2', scope, status: 'superseded' } as unknown as SemanticFact,
      ],
    });

    expect(state.learning.experiences).toBe(2);
    expect(state.learning.cleanExperiences).toBe(1);
    expect(state.learning.cleanRate).toBe(0.5);
    expect(state.learning.lessons).toBe(2);
    expect(state.learning.adoptedLessons).toBe(1);
    expect(state.learning.adoptedProcedures).toBe(1);
    expect(state.learning.facts).toBe(2);
    expect(state.learning.activeFacts).toBe(1);
    expect(state.learning.topLessons).toEqual([
      { rule: 'Read the file before editing it.', confidence: 0.8, occurrences: 3 },
    ]);
  });

  it('never mixes another scope into the summary', () => {
    const state = summarizeIntelligenceState({
      scope,
      experiences: [experience(), experience({ id: 'other', scope: 'user:bob' })],
      lessons: [lesson({ id: 'other', scope: 'user:bob' })],
      candidates: [candidate({ id: 'other', scope: 'user:bob' })],
      harness: [harnessEntry({ id: 'other', scope: 'user:bob' })],
      meta: { id: 'meta-bob', scope: 'user:bob', lastRsiAt: 5 } as unknown as IntelligenceMeta,
    });

    expect(state.learning.experiences).toBe(1);
    expect(state.learning.lessons).toBe(0);
    expect(state.rsi.candidates).toEqual([]);
    expect(state.harness.entries).toBe(0);
    expect(state.maintenance.lastRsiAt).toBeNull();
  });

  it('surfaces RSI candidates, the policy version and active harness entries', () => {
    const state = summarizeIntelligenceState({
      scope,
      candidates: [
        candidate(),
        candidate({ id: 'cand-2', status: 'testing', updatedAt: 30, result: null }),
        candidate({ id: 'cand-3', status: 'rolled_back', updatedAt: 5 }),
      ],
      versions: [
        {
          id: 'v-1',
          version: '3',
          createdAt: 40,
          candidateId: 'cand-1',
          action: 'promote',
          patches: [{ notes: ['a'] }, { notes: ['b'] }],
          note: 'promoted after canary',
          scope,
        } as unknown as PolicyVersionRecord,
        {
          id: 'v-0',
          version: '2',
          createdAt: 10,
          candidateId: null,
          action: 'baseline',
          patches: [],
          note: 'baseline',
          scope,
        } as unknown as PolicyVersionRecord,
      ],
      harness: [harnessEntry(), harnessEntry({ id: 'h-2', status: 'candidate', confidence: 0.9 })],
      meta: {
        id: 'meta',
        scope,
        lastConsolidationAt: 100,
        lastRsiAt: 200,
        runsSinceConsolidation: 2,
        runsSinceRsi: 4,
      } as unknown as IntelligenceMeta,
    });

    expect(state.rsi.candidates.map((row) => row.id)).toEqual(['cand-2', 'cand-1', 'cand-3']);
    expect(state.rsi.open).toBe(1);
    expect(state.rsi.promoted).toBe(1);
    expect(state.rsi.rolledBack).toBe(1);
    expect(state.rsi.latestVersion).toEqual({
      version: '3',
      action: 'promote',
      at: 40,
      note: 'promoted after canary',
      patches: 2,
    });
    expect(state.rsi.activePatches).toBe(2);
    expect(state.rsi.candidates.find((row) => row.id === 'cand-1')?.result)
      .toBe('0.6 → 0.75 on clean rate (lift, 12 samples)');
    expect(state.harness.active).toEqual([
      { id: 'h-1', name: 'check-paths', kind: 'prompt', confidence: 0.7 },
    ]);
    expect(state.maintenance).toEqual({
      lastConsolidationAt: 100,
      lastRsiAt: 200,
      runsSinceConsolidation: 2,
      runsSinceRsi: 4,
    });
  });

  it('shows the most recent recovery evidence first', () => {
    const state = summarizeIntelligenceState({
      scope,
      incidents: [
        {
          fingerprint: 'old',
          title: 'Old failure',
          level: 'error',
          status: 'resolved',
          component: 'runner',
          operation: 'run.finish',
          occurrenceCount: 1,
          lastSeenAt: 10,
        },
        {
          fingerprint: 'new',
          title: 'Provider stall',
          level: 'error',
          status: 'open',
          component: 'agent-runner',
          operation: 'model.request',
          occurrenceCount: 3,
          lastSeenAt: 90,
        },
        {
          fingerprint: 'warn',
          title: 'Slow but progressing',
          level: 'warn',
          status: 'open',
          component: 'progress-monitor',
          operation: 'slow_but_progressing',
          occurrenceCount: 2,
          lastSeenAt: 50,
        },
      ],
    });

    expect(state.recovery.incidents.map((row) => row.fingerprint)).toEqual(['new', 'warn', 'old']);
    expect(state.recovery.open).toBe(2);
    expect(state.recovery.errors).toBe(2);
  });

  it('reports an empty store as zeroes rather than as missing state', () => {
    const state = summarizeIntelligenceState({ scope });

    expect(state.learning.experiences).toBe(0);
    expect(state.learning.cleanRate).toBe(0);
    expect(state.rsi.latestVersion).toBeNull();
    expect(state.harness.active).toEqual([]);
    expect(state.recovery.incidents).toEqual([]);
  });
});
