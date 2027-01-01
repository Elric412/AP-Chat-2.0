import { describe, expect, it } from 'vitest';
import { ApniEngine, type BeginTurnInput, type CompleteTurnInput } from '../apni/engine';
import { MemoryApniStore } from '../apni/store';
import { createContinualLearningBridge } from '../apni/continual';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { ExperienceLedger, buildExperience } from '../intelligence/learning/collector';
import { classifyOutcome, isFailure } from '../intelligence/outcome';
import type { EpisodeToolOutcome } from '../apni/types';
import type { RunExperience } from '../intelligence/types';
import { diagnose } from '../intelligence/rsi/analyzer';
import { metricsFromExperiences } from '../intelligence/rsi/pareto';

const DAY = 86_400_000;

function setup() {
  let now = Date.UTC(2026, 11, 1, 9, 0, 0);
  const store = new MemoryApniStore();
  const intelligenceStore = new MemoryIntelligenceStore();
  const bridge = createContinualLearningBridge({ store: intelligenceStore, scope: 'u1', ownerId: 'u1', now: () => now });
  const engine = new ApniEngine({ store, now: () => now, continual: bridge });
  return {
    engine,
    bridge,
    intelligenceStore,
    tick: () => { now += DAY; },
    now: () => now,
  };
}

function beginInput(prompt: string): BeginTurnInput {
  return {
    userId: 'u1', tenantId: 't1', conversationId: 'c1', projectId: null, missionId: null,
    surface: 'agent', stage: 'direct', taskType: 'implement', complexity: 'medium',
    prompt, modelId: 'm1', providerId: 'openai', profileId: 'general',
    availableTools: ['read_file', 'write_file', 'edit_file', 'run_shell'],
    candidateModelIds: ['m1'], baseMemoryBudgetChars: 2000,
    authorizationCeiling: 'workspace_write', memoryConsent: true,
  };
}

function completeInput(
  policyId: string,
  startedAt: number,
  outcome: Partial<CompleteTurnInput['outcome']>,
  toolOutcomes?: readonly EpisodeToolOutcome[],
): CompleteTurnInput {
  return {
    policyId,
    conversationId: 'c1', projectId: null, missionId: null,
    taskType: 'implement', complexity: 'medium', promptDigest: 'digest',
    components: {
      modelId: 'm1', providerId: 'openai', profileId: 'general', skills: [],
      tools: (toolOutcomes ?? []).map((tool) => tool.toolName),
      strategy: 'plan_and_execute', recipeId: null,
    },
    outcome: {
      completed: true, verified: false, verificationMethod: 'none', failureKinds: [],
      userCorrected: false, userAccepted: null, tokens: 1200, latencyMs: 3000, costUsd: 0.004,
      ...outcome,
    },
    ...(toolOutcomes ? { toolOutcomes } : {}),
    startedAt,
  };
}

async function recordEpisode(
  context: ReturnType<typeof setup>,
  label: string,
  outcome: Partial<CompleteTurnInput['outcome']>,
  toolOutcomes?: readonly EpisodeToolOutcome[],
): Promise<RunExperience> {
  context.tick();
  const begun = context.engine.beginTurn(beginInput(`Integrity case ${label}`));
  const result = context.engine.completeTurn(
    completeInput(begun.policy.id, context.now(), outcome, toolOutcomes),
  );
  await context.engine.flushContinual();
  const records = await new ExperienceLedger(context.intelligenceStore, 'u1').list();
  const record = records.find((item) => item.id === result.episode.id);
  if (!record) throw new Error(`episode ${label} was not persisted`);
  return record;
}

describe('APNI → Continual Learning outcome integrity (persisted path)', () => {
  it('persists a verified success with observed successful tools', async () => {
    const context = setup();
    const record = await recordEpisode(
      context,
      'verified',
      { completed: true, verified: true, verificationMethod: 'tests', lifecycle: 'completed' },
      [
        { invocationId: 'call-1', toolName: 'read_file', status: 'success', observed: true },
        { invocationId: 'call-2', toolName: 'write_file', status: 'success', observed: true },
      ],
    );
    expect(record.outcome).toBe('verified');
    expect(record.verificationPassed).toBe(true);
    expect(record.failures).toBe(0);
    expect(record.tools.map((tool) => ({ status: tool.status, observed: tool.observed }))).toEqual([
      { status: 'success', observed: true },
      { status: 'success', observed: true },
    ]);
    expect(record.provenance).toMatchObject({
      source: 'apni-episode', inferred: false, toolObservations: 'observed', verified: true,
    });
    expect(classifyOutcome(record)).toBe('verified_success');
  });

  it('keeps a completed but unverified task unverified, not failed', async () => {
    const context = setup();
    const record = await recordEpisode(
      context,
      'unverified',
      { completed: true, verified: false, verificationMethod: 'none', lifecycle: 'completed' },
      [{ invocationId: 'call-1', toolName: 'edit_file', status: 'success', observed: true }],
    );
    expect(record.outcome).toBe('completed');
    expect(record.verificationPassed).toBeNull();
    expect(record.failures).toBe(0);
    expect(record.tools[0]?.status).toBe('success');
    expect(classifyOutcome(record)).toBe('unverified_success');
    expect(isFailure(record)).toBe(false);
  });

  it('preserves per-tool observed results when the task fails', async () => {
    const context = setup();
    const record = await recordEpisode(
      context,
      'mixed-failure',
      { completed: false, verified: false, verificationMethod: 'none', lifecycle: 'failed' },
      [
        { invocationId: 'a', toolName: 'ToolA', status: 'success', observed: true },
        { invocationId: 'b', toolName: 'ToolB', status: 'success', observed: true },
        { invocationId: 'c', toolName: 'ToolC', status: 'error', errorCategory: 'validation', observed: true },
        { invocationId: 'd', toolName: 'ToolD', status: 'unobserved', observed: false },
      ],
    );
    expect(record.outcome).toBe('failed');
    expect(record.verificationPassed).toBeNull();
    expect(record.tools.map((tool) => [tool.name, tool.status, tool.observed])).toEqual([
      ['ToolA', 'success', true],
      ['ToolB', 'success', true],
      ['ToolC', 'error', true],
      ['ToolD', 'unobserved', false],
    ]);
    // Only the observed failing tool counts; successes and unobserved tools do not.
    expect(record.failures).toBe(1);
    expect(record.failureSignature).toBe('ToolC:validation');
    expect(record.provenance?.toolObservations).toBe('partial');
    expect(classifyOutcome(record)).toBe('failure');
  });

  it('keeps missing tool observations unobserved instead of inventing tool outcomes', async () => {
    const context = setup();
    context.tick();
    const begun = context.engine.beginTurn(beginInput('No tool observations'));
    const result = context.engine.completeTurn({
      ...completeInput(begun.policy.id, context.now(), {
        completed: true, verified: false, lifecycle: 'completed',
      }),
      components: {
        modelId: 'm1', providerId: 'openai', profileId: 'general', skills: [],
        tools: ['read_file', 'write_file'], strategy: 'chat_loop', recipeId: null,
      },
    });
    await context.engine.flushContinual();
    const records = await new ExperienceLedger(context.intelligenceStore, 'u1').list();
    const record = records.find((item) => item.id === result.episode.id)!;
    expect(record.tools).toHaveLength(2);
    expect(record.tools.every((tool) => tool.status === 'unobserved' && tool.observed === false)).toBe(true);
    expect(record.failures).toBe(0);
    expect(record.outcome).toBe('completed');
    expect(record.verificationPassed).toBeNull();
    expect(record.provenance?.toolObservations).toBe('unobserved');
  });

  it('keeps partial, interrupted and unknown outcomes distinct and non-fabricated', async () => {
    const context = setup();
    const partial = await recordEpisode(
      context,
      'partial',
      { completed: false, verified: false, lifecycle: 'partial' },
      [
        { invocationId: 'p1', toolName: 'read_file', status: 'success', observed: true },
        { invocationId: 'p2', toolName: 'write_file', status: 'unobserved', observed: false },
      ],
    );
    expect(partial.outcome).toBe('partial');
    expect(classifyOutcome(partial)).toBe('partial');
    expect(isFailure(partial)).toBe(false);
    expect(partial.failures).toBe(0);
    expect(partial.verificationPassed).toBeNull();

    const interrupted = await recordEpisode(
      context,
      'interrupted',
      { completed: false, verified: false, lifecycle: 'interrupted' },
      [{ invocationId: 'i1', toolName: 'write_file', status: 'success', observed: true }],
    );
    expect(interrupted.outcome).toBe('interrupted');
    expect(classifyOutcome(interrupted)).toBe('interrupted');
    expect(isFailure(interrupted)).toBe(false);
    expect(interrupted.failures).toBe(0);
    expect(interrupted.verificationPassed).toBeNull();

    context.tick();
    const begun = context.engine.beginTurn(beginInput('Unknown outcome'));
    const unknownEpisode = context.engine.completeTurn(completeInput(begun.policy.id, context.now(), {
      completed: false, verified: false, lifecycle: 'unknown',
    })).episode;
    // The engine intentionally skips aborted/unknown episodes for learning; capture
    // the episode through the adapter to prove persistence preserves the value.
    const captured = await context.bridge.capture(unknownEpisode, { surface: 'server' });
    expect(captured?.outcome).toBe('unknown');
    expect(captured?.verificationPassed).toBeNull();
    expect(captured?.failures).toBe(0);
    expect(classifyOutcome(captured!)).toBe('unknown');
  });

  it('persists aborted executions as aborted with their observed tool results', async () => {
    const context = setup();
    context.tick();
    const begun = context.engine.beginTurn(beginInput('Aborted run'));
    const episode = context.engine.completeTurn(completeInput(begun.policy.id, context.now(), {
      completed: false, verified: false, lifecycle: 'aborted',
    }, [
      { invocationId: 'ab1', toolName: 'write_file', status: 'cancelled', observed: true },
      { invocationId: 'ab2', toolName: 'run_shell', status: 'unobserved', observed: false },
    ])).episode;
    await context.engine.flushContinual();
    // Existing contract: aborted episodes are not auto-learned by the engine.
    expect((await new ExperienceLedger(context.intelligenceStore, 'u1').list()).some((item) => item.id === episode.id)).toBe(false);
    const captured = await context.bridge.capture(episode, { surface: 'server' });
    expect(captured?.outcome).toBe('aborted');
    expect(captured?.verificationPassed).toBeNull();
    expect(captured?.tools.map((tool) => tool.status)).toEqual(['cancelled', 'unobserved']);
    expect(captured?.failures).toBe(0);
  });

  it('normalizes previously persisted legacy records without promoting them to verified evidence', async () => {
    const context = setup();
    const legacyBase = buildExperience({
      scope: 'u1', surface: 'browser', goal: 'legacy run', provider: 'openai', model: 'old',
      startedAt: 1000, finishedAt: 2000, outcome: 'verified', verificationPassed: null,
      iterations: 1, replans: 0,
      invocations: [{ toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    });
    const { provenance: _ignored, ...withoutProvenance } = legacyBase;
    const legacy = { ...withoutProvenance, id: 'legacy-1', schemaVersion: 1 };
    await context.intelligenceStore.upsert('experiences', legacy as RunExperience);
    const listed = await new ExperienceLedger(context.intelligenceStore, 'u1').list();
    const normalized = listed.find((item) => item.id === 'legacy-1')!;
    expect(normalized.outcome).toBe('completed');
    expect(normalized.verificationPassed).toBeNull();
    expect(normalized.schemaVersion).toBe(1);
    expect(normalized.provenance).toMatchObject({ source: 'legacy', inferred: true });
    expect(classifyOutcome(normalized)).toBe('unverified_success');

    const claimed = buildExperience({
      scope: 'u1', surface: 'browser', goal: 'inconsistent verified', provider: 'openai', model: 'new',
      startedAt: 3000, finishedAt: 4000, outcome: 'verified', verificationPassed: null,
      iterations: 1, replans: 0,
      invocations: [{ toolName: 'edit_file', status: 'success', durationMs: 5, attempts: 1 }],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    });
    await new ExperienceLedger(context.intelligenceStore, 'u1').record(claimed);
    const raw = await context.intelligenceStore.list<RunExperience>('experiences');
    const stored = raw.find((item) => item.id === claimed.id)!;
    expect(stored.outcome).toBe('completed');
    expect(stored.verificationPassed).toBeNull();
    expect(stored.provenance?.source).toBe('direct');
  });

  it('keeps unobserved invocations out of RSI tool diagnosis and efficiency metrics', () => {
    const failureExperiences = Array.from({ length: 5 }, (_, index) => buildExperience({
      scope: 'u1', surface: 'server', goal: `unobserved tool failure ${index}`, provider: 'openai', model: 'm',
      startedAt: 9_000_000 + index * 100, finishedAt: 9_000_100 + index * 100,
      outcome: 'failed', verificationPassed: null, iterations: 1, replans: 0,
      invocations: [
        { toolName: 'ToolSuccess', status: 'success', durationMs: 10, attempts: 1, observed: true },
        { toolName: 'ToolUnobserved', status: 'unobserved', durationMs: 0, attempts: 0, observed: false },
      ],
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    }));
    const weaknesses = diagnose(failureExperiences, { minOccurrences: 2, now: 10_000_000 });
    expect(weaknesses.some((weakness) => weakness.kind === 'tool_failure_rate' && weakness.signature === 'ToolUnobserved')).toBe(false);
    expect(weaknesses.some((weakness) => weakness.kind === 'tool_failure_rate' && weakness.signature === 'ToolSuccess')).toBe(false);
    expect(weaknesses.some((weakness) => weakness.kind === 'invalid_arguments')).toBe(false);
    const metrics = metricsFromExperiences(failureExperiences);
    // Only the observed successful invocation counts; the unobserved one is not a failure.
    expect(metrics.raw.toolEfficiency).toBe(1);
  });

  it('extracts lessons from the persisted full path without contaminating tool reliability with unobserved calls', async () => {
    const context = setup();
    const toolOutcomes: EpisodeToolOutcome[] = [
      { invocationId: 'a', toolName: 'ToolA', status: 'success', observed: true },
      { invocationId: 'b', toolName: 'ToolB', status: 'success', observed: true },
      { invocationId: 'c', toolName: 'ToolC', status: 'error', errorCategory: 'validation', observed: true },
      { invocationId: 'd', toolName: 'ToolD', status: 'unobserved', observed: false },
    ];
    const first = await recordEpisode(context, 'lesson-1', {
      completed: false, verified: false, lifecycle: 'failed',
    }, toolOutcomes);
    const second = await recordEpisode(context, 'lesson-2', {
      completed: false, verified: false, lifecycle: 'failed',
    }, toolOutcomes);
    const report = await context.bridge.slowLearn();
    expect(report.extracted).toBeGreaterThan(0);
    const lessons = await new (await import('../intelligence/learning/lessons')).LessonEngine(
      context.intelligenceStore, 'u1',
    ).list();
    const argumentLesson = lessons.find((lesson) => lesson.signature === 'invalid_arguments:ToolC');
    expect(argumentLesson).toBeDefined();
    expect(argumentLesson?.evidence).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(lessonSignatureSet(lessons)).not.toContain('invalid_arguments:ToolD');
    expect(lessonSignatureSet(lessons)).not.toContain('invalid_arguments:ToolA');
    expect(lessonSignatureSet(lessons)).not.toContain('invalid_arguments:ToolB');
    expect(lessons.some((lesson) => lesson.signature.includes('ToolD'))).toBe(false);
  });
});

function lessonSignatureSet(lessons: readonly { signature: string }[]): string[] {
  return lessons.map((lesson) => lesson.signature);
}
