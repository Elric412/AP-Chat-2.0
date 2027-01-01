// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { ExperienceLedger, buildExperience, type CollectExperienceInput } from '../intelligence/learning/collector';
import { LessonEngine, detectCorrectionSignal, detectObservations } from '../intelligence/learning/lessons';
import { MemoryRetriever, consolidate, upsertFact } from '../intelligence/learning/memory';
import { WorkingMemory, isWorkingStateFresh } from '../intelligence/learning/working-memory';
import type { RunExperience } from '../intelligence/types';

let sequence = 0;

function experience(overrides: Partial<CollectExperienceInput> = {}): RunExperience {
  sequence += 1;
  const now = 1_000_000 + sequence * 1_000;
  return buildExperience({
    scope: 'local',
    surface: 'browser',
    goal: 'Fix the billing service retry logic',
    provider: 'openai',
    model: 'gpt-test',
    startedAt: now - 5_000,
    finishedAt: now,
    outcome: 'completed',
    verificationPassed: null,
    iterations: 4,
    replans: 0,
    invocations: [
      { toolName: 'read_file', status: 'success', durationMs: 40, attempts: 1 },
      { toolName: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
    ],
    usage: { inputTokens: 900, outputTokens: 300, totalTokens: 1_200 },
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    ...overrides,
  });
}

describe('experience collection', () => {
  it('records structure, provenance and failure signatures rather than a transcript', () => {
    const record = experience({
      invocations: [
        { toolName: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
        { toolName: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 900, attempts: 2 },
      ],
      outcome: 'failed',
      goal: 'Please must use tabs, never spaces, in the config',
    });
    expect(record.sequence).toEqual(['edit_file', 'run_shell']);
    expect(record.failures).toBe(1);
    expect(record.failureSignature).toBe('run_shell:execution');
    expect(record.constraints.some((constraint) => /tabs/i.test(constraint))).toBe(true);
    expect(record.category).toBe('ops');
    expect(JSON.stringify(record)).not.toContain('transcript');
  });

  it('isolates ledgers by scope', async () => {
    const store = new MemoryIntelligenceStore();
    const mine = new ExperienceLedger(store, 'user:alice');
    const theirs = new ExperienceLedger(store, 'user:bob');
    await mine.record({ ...experience(), scope: 'user:alice' });
    await theirs.record({ ...experience(), scope: 'user:bob' });
    expect(await mine.list()).toHaveLength(1);
    expect((await theirs.list())[0].scope).toBe('user:bob');
    await expect(mine.record({ ...experience(), scope: 'user:bob' })).rejects.toThrow();
  });
});

describe('lesson extraction', () => {
  it('does not turn a single failure into an adopted rule', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    const single = experience({ outcome: 'failed', invocations: [
      { toolName: 'write_file', status: 'success', durationMs: 5, attempts: 1 },
    ] });
    const report = await engine.extract([single]);
    const verification = report.created.find((lesson) => lesson.signature === 'verification_skipped');
    expect(verification?.status).toBe('pending');
    expect(await engine.adopted()).toHaveLength(0);
  });

  it('adopts a rule once the same mechanism recurs', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    const runs = [
      experience({ outcome: 'failed', invocations: [
        { toolName: 'write_file', status: 'success', durationMs: 5, attempts: 1 },
      ] }),
      experience({ outcome: 'completed', invocations: [
        { toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 },
      ] }),
    ];
    await engine.extract(runs);
    const adopted = await engine.adopted();
    expect(adopted.map((lesson) => lesson.signature)).toContain('verification_skipped');
    expect(adopted[0].confidence).toBeGreaterThan(0.3);
    expect(adopted[0].rule).toMatch(/checks/i);
  });

  it('learns a successful tool sequence as procedural memory only after repetition', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    const good = (index: number) => experience({ outcome: 'verified', verificationPassed: true, goal: `Task ${index} fix billing retry`, invocations: [
      { toolName: 'read_file', status: 'success', durationMs: 5, attempts: 1 },
      { toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 },
      { toolName: 'run_shell', status: 'success', durationMs: 5, attempts: 1 },
    ] });

    await engine.extract([good(1), good(2)]);
    let procedures = await store.list<{ status: string }>('procedures');
    expect(procedures.every((procedure) => procedure.status === 'candidate')).toBe(true);

    await engine.extract([good(1), good(2), good(3)]);
    procedures = await store.list<{ status: string }>('procedures');
    expect(procedures.some((procedure) => procedure.status === 'adopted')).toBe(true);
  });

  it('retires a rule that correlates with worse outcomes', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    await engine.extract([
      experience({ outcome: 'failed', invocations: [{ toolName: 'write_file', status: 'success', durationMs: 1, attempts: 1 }] }),
      experience({ outcome: 'failed', invocations: [{ toolName: 'write_file', status: 'success', durationMs: 1, attempts: 1 }] }),
    ]);
    const lesson = (await engine.adopted())[0];
    for (let index = 0; index < 3; index += 1) await engine.applyOutcome([lesson.id], false);
    const after = (await engine.list()).find((item) => item.id === lesson.id);
    expect(after?.status).toBe('retired');
  });

  it('recognizes corrections from structure, not sentiment', () => {
    expect(detectCorrectionSignal('No, use tabs instead of spaces')).toBe(true);
    expect(detectCorrectionSignal('I meant the other file')).toBe(true);
    expect(detectCorrectionSignal('Now add a test for it')).toBe(false);
  });

  it('maps each observed mechanism to one signature', () => {
    const observations = detectObservations([experience({
      outcome: 'failed',
      iterations: 10,
      invocations: [
        { toolName: 'run_code', status: 'error', errorCategory: 'validation', durationMs: 5, attempts: 1 },
        { toolName: 'run_code', status: 'error', errorCategory: 'validation', durationMs: 5, attempts: 1 },
      ],
    })]);
    const signatures = observations.map((observation) => observation.signature);
    expect(signatures).toContain('invalid_arguments:run_code');
    expect(new Set(signatures).size).toBe(signatures.length);
  });
});

describe('multi-layer memory', () => {
  it('injects adopted lessons only for a matching task category', async () => {
    const store = new MemoryIntelligenceStore();
    const engine = new LessonEngine(store, 'local');
    await engine.extract([
      experience({ outcome: 'failed', invocations: [{ toolName: 'write_file', status: 'success', durationMs: 1, attempts: 1 }] }),
      experience({ outcome: 'failed', invocations: [{ toolName: 'write_file', status: 'success', durationMs: 1, attempts: 1 }] }),
    ]);
    const retriever = new MemoryRetriever(store, 'local');
    const coding = await retriever.recall({ goal: 'fix the retry logic in the billing module', category: 'coding' });
    expect(coding.lessonIds.length).toBeGreaterThan(0);
    expect(coding.block).toContain('checks');

    const chat = await retriever.recall({ goal: 'tell me a joke about cats', category: 'conversation' });
    expect(chat.lessonIds).toHaveLength(0);
  });

  it('keeps another scope out of recall', async () => {
    const store = new MemoryIntelligenceStore();
    await upsertFact(store, 'user:alice', {
      key: 'preference:format', value: 'Prefers tabs', source: 'user', confidence: 0.9, importance: 1,
    });
    const bob = new MemoryRetriever(store, 'user:bob');
    const recall = await bob.recall({ goal: 'format preference', category: 'coding' });
    expect(recall.factIds).toHaveLength(0);
    const alice = new MemoryRetriever(store, 'user:alice');
    expect((await alice.recall({ goal: 'format preference', category: 'coding' })).factIds.length).toBe(1);
  });

  it('resolves a changed preference by superseding, not silent overwrite', async () => {
    const store = new MemoryIntelligenceStore();
    const first = await upsertFact(store, 'local', { key: 'preference:tabs', value: 'Use tabs', source: 'user', confidence: 0.7 });
    expect(first.action).toBe('created');

    const same = await upsertFact(store, 'local', { key: 'preference:tabs', value: 'Use tabs', source: 'user', confidence: 0.7 });
    expect(same.action).toBe('confirmed');
    expect(same.fact?.confidence).toBeGreaterThan(0.7);

    const changed = await upsertFact(store, 'local', { key: 'preference:tabs', value: 'Use spaces', source: 'user', confidence: 0.9 });
    expect(changed.action).toBe('superseded');
    const facts = await store.list<{ status: string; value: string }>('facts');
    expect(facts.find((fact) => fact.value === 'Use tabs')?.status).toBe('superseded');
    expect(facts.find((fact) => fact.value === 'Use spaces')?.status).toBe('active');
  });

  it('marks comparable conflicting evidence as disputed instead of guessing', async () => {
    const store = new MemoryIntelligenceStore();
    await upsertFact(store, 'local', { key: 'fact:deploy-target', value: 'staging', source: 'derived', confidence: 0.6 });
    const second = await upsertFact(store, 'local', { key: 'fact:deploy-target', value: 'production', source: 'derived', confidence: 0.62 });
    expect(second.action).toBe('disputed');
    const facts = await store.list<{ status: string }>('facts');
    expect(facts.filter((fact) => fact.status === 'disputed')).toHaveLength(2);
  });

  it('consolidates duplicates and prunes facts that stopped being relevant', async () => {
    const store = new MemoryIntelligenceStore();
    const old = Date.now() - 200 * 24 * 60 * 60 * 1000;
    await store.upsert('facts', {
      id: 'f-old', scope: 'local', key: 'note:one', value: 'old note', confidence: 0.6,
      importance: 0.05, status: 'active', source: 'derived', evidence: [], supersedes: null,
      createdAt: old, updatedAt: old,
    });
    await upsertFact(store, 'local', { key: 'note:two', value: 'same value', confidence: 0.6 });
    await upsertFact(store, 'local', { key: 'note:two', value: 'same value', confidence: 0.7 });

    const report = await consolidate(store, 'local');
    expect(report.factsMerged + report.factsPruned).toBeGreaterThan(0);
    const active = (await store.list<{ status: string; key: string }>('facts'))
      .filter((fact) => fact.status === 'active');
    expect(active.filter((fact) => fact.key === 'note:two')).toHaveLength(1);
  });
});

describe('working memory', () => {
  it('keeps bounded active-task state instead of replaying history', () => {
    const memory = new WorkingMemory('local', 'Refactor the auth module; must keep the existing API');
    memory.setPlan(['Read auth', 'Extract helpers', 'Run tests']);
    for (let index = 0; index < 30; index += 1) memory.observe(`observation ${index}`);
    memory.question('Which token refresh path is canonical?');
    const rendered = memory.render(600);
    expect(rendered).toContain('Constraints');
    expect(rendered).toContain('Plan');
    expect(rendered).toContain('Unresolved');
    expect(rendered.length).toBeLessThanOrEqual(600);
    expect(memory.state.observations).toHaveLength(12);

    // A continuation of the same task resumes its open questions and plan.
    const revived = new WorkingMemory('local', 'Continue refactoring the auth module', memory.state);
    expect(revived.state.openQuestions).toContain('Which token refresh path is canonical?');
    // Stated constraints are durable and follow the user across tasks.
    const unrelated = new WorkingMemory('local', 'Write a release announcement', memory.state);
    expect(unrelated.state.constraints.length).toBeGreaterThan(0);
    // The previous task's plan, observations and open questions are not context
    // for an unrelated request.
    expect(unrelated.state.openQuestions).toHaveLength(0);
    expect(unrelated.state.plan).toHaveLength(0);
    expect(unrelated.state.observations).toHaveLength(0);
    expect(isWorkingStateFresh(memory.state)).toBe(true);
    expect(isWorkingStateFresh(memory.state, Date.now() + 7 * 60 * 60 * 1000)).toBe(false);
  });
});
