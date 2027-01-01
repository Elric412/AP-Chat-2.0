import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { IntelligenceRuntime } from '../intelligence/runtime';
import { RsiEngine } from '../intelligence/rsi/engine';
import { ArtifactRegistry } from '../intelligence/rsi/artifacts';
import { ExperimentQueue } from '../intelligence/rsi/triggers';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import { DEFAULT_INTELLIGENCE_SETTINGS, type RsiAutonomyMode } from '../intelligence/settings';
import type { ImprovementCandidate, IntelligenceMeta, RunExperience } from '../intelligence/types';

let counter = 0;

function experience(overrides: Partial<RunExperience> = {}): RunExperience {
  counter += 1;
  const finishedAt = overrides.finishedAt ?? 9_800_000 + counter * 10;
  return {
    id: `p0-exp-${counter}`,
    scope: 'local',
    surface: 'browser',
    createdAt: finishedAt - 400,
    finishedAt,
    goalKey: 'fix verification',
    goalSummary: 'Fix verification workflow',
    category: 'coding',
    provider: 'openai',
    model: 'test',
    outcome: 'completed',
    verificationPassed: true,
    iterations: 3,
    replans: 0,
    toolCalls: 2,
    failures: 0,
    tools: [
      { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
      { name: 'run_shell', status: 'success', durationMs: 20, attempts: 1 },
    ],
    sequence: ['edit_file', 'run_shell'],
    failureSignature: null,
    feedback: 'none',
    constraints: [],
    rlm: { used: false, calls: 0, modelCalls: 0, tokens: 0, costUsd: 0 },
    usage: { inputTokens: 500, outputTokens: 200, totalTokens: 700 },
    durationMs: 2_000,
    sensitivity: 'normal',
    ...overrides,
  };
}

function interleaved(count = 10): RunExperience[] {
  const out: RunExperience[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = 9_900_000 + index * 100;
    out.push(experience({ finishedAt: t, createdAt: t - 400, outcome: 'verified', verificationPassed: true, failures: 0 }));
    out.push(experience({
      finishedAt: t + 50,
      createdAt: t - 350,
      outcome: 'completed',
      verificationPassed: null,
      failures: 1,
      tools: [
        { name: 'edit_file', status: 'success', durationMs: 20, attempts: 1 },
        { name: 'run_shell', status: 'error', errorCategory: 'execution', durationMs: 20, attempts: 1 },
      ],
      sequence: ['edit_file', 'run_shell'],
    }));
  }
  return out;
}

const NOW = 10_000_000;

async function seedMeta(store: MemoryIntelligenceStore, runsSinceRsi: number): Promise<void> {
  const meta: IntelligenceMeta = {
    id: 'local:meta',
    scope: 'local',
    updatedAt: 0,
    runsSinceConsolidation: 0,
    runsSinceRsi,
    lastConsolidationAt: 0,
    lastRsiAt: 0,
    rlm: {},
    canaryAttempts: {},
  };
  await store.upsert('meta', meta);
}

function makeRuntime(store: MemoryIntelligenceStore, settings: Partial<typeof DEFAULT_INTELLIGENCE_SETTINGS>) {
  return new IntelligenceRuntime({
    store,
    scope: 'local',
    surface: 'browser',
    provider: 'openai',
    model: 'test',
    contextWindowTokens: 128_000,
    parameters: DEFAULT_PARAMETERS,
    signal: new AbortController().signal,
    now: () => NOW,
    settings: {
      learning: true,
      rlm: 'off',
      rsi: true,
      continual: false,
      ptc: false,
      orchestration: false,
      longRun: false,
      ...settings,
    },
  });
}

async function runRuntimeTurn(
  store: MemoryIntelligenceStore,
  mode: RsiAutonomyMode | undefined,
  options: { runsSinceRsi?: number } = {},
) {
  await seedMeta(store, options.runsSinceRsi ?? 2);
  const runtime = makeRuntime(store, mode === undefined ? {} : { rsiAutonomyMode: mode });
  await runtime.prepare({
    goal: 'Fix verification workflow',
    toolNames: ['edit_file', 'run_shell'],
    mode: 'agent',
    category: 'coding',
  });
  const report = await runtime.finish({
    goal: 'Fix verification workflow',
    outcome: 'completed',
    verificationPassed: null,
    iterations: 2,
    replans: 0,
    startedAt: NOW - 1_000,
  });
  return { runtime, report };
}

describe('P0 RSI autonomy: runtime integration', () => {
  it('observe diagnoses without proposing, staging or activating anything', async () => {
    const store = new MemoryIntelligenceStore();
    for (const item of interleaved(10)) await store.upsert('experiences', item);
    const { runtime, report } = await runRuntimeTurn(store, 'observe');
    expect(runtime.settings.rsiAutonomyMode).toBe('observe');
    expect(report.rsi).toBeNull();
    expect(await new RsiEngine(store, 'local', { now: () => NOW }).candidates()).toHaveLength(0);
    expect(await new ArtifactRegistry(store, 'local', () => NOW).list()).toHaveLength(0);
    const engine = new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'observe' });
    const observeReport = await engine.runFullCycle(await store.list<RunExperience>('experiences'));
    expect(observeReport.autonomy?.mode).toBe('observe');
    expect(observeReport.diagnoses?.length).toBeGreaterThan(0);
    expect(observeReport.created).toHaveLength(0);
    expect(observeReport.artifactsStaged ?? []).toHaveLength(0);
    expect(observeReport.artifactsActivated ?? []).toHaveLength(0);
    expect(await engine.candidates()).toHaveLength(0);
    expect(await new ArtifactRegistry(store, 'local', () => NOW).list()).toHaveLength(0);
  });

  it('suggest proposes candidates but never stages a canary or activates an artifact', async () => {
    const store = new MemoryIntelligenceStore();
    const experiences = interleaved(10);
    for (const item of experiences) await store.upsert('experiences', item);
    const { runtime, report } = await runRuntimeTurn(store, 'suggest');
    expect(runtime.settings.rsiAutonomyMode).toBe('suggest');
    expect(report.rsi).not.toBeNull();
    expect(report.rsi?.autonomy?.mode).toBe('suggest');
    expect(report.rsi?.autonomy?.canStageCanary).toBe(false);
    expect(report.rsi?.created.length ?? 0).toBeGreaterThan(0);
    expect(report.rsi?.canariesStarted ?? []).toHaveLength(0);
    expect(report.rsi?.promoted ?? []).toHaveLength(0);

    const engine = new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'suggest' });
    expect((await engine.effectivePolicy()).canary).toBeNull();
    expect((await engine.candidates()).some((candidate) => candidate.status === 'canary')).toBe(false);

    const full = await engine.runFullCycle(experiences);
    expect(full.autonomy?.mode).toBe('suggest');
    expect(full.artifactsStaged?.length ?? 0).toBeGreaterThan(0);
    expect(full.artifactsActivated ?? []).toHaveLength(0);
    expect(full.canariesStarted).toHaveLength(0);
    const artifacts = await new ArtifactRegistry(store, 'local', () => NOW).list();
    expect(artifacts.length).toBeGreaterThan(0);
    expect(artifacts.every((artifact) => artifact.status !== 'active')).toBe(true);
  });

  it('research proposes and stages review artifacts but never auto-activates or canaries', async () => {
    const store = new MemoryIntelligenceStore();
    const experiences = interleaved(10);
    for (const item of experiences) await store.upsert('experiences', item);
    const { runtime, report } = await runRuntimeTurn(store, 'research');
    expect(runtime.settings.rsiAutonomyMode).toBe('research');
    expect(report.rsi?.autonomy?.mode).toBe('research');
    expect(report.rsi?.canariesStarted ?? []).toHaveLength(0);
    expect((await new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'research' }).effectivePolicy()).canary).toBeNull();

    const engine = new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'research' });
    const full = await engine.runFullCycle(experiences);
    expect(full.autonomy?.mode).toBe('research');
    expect(full.artifactsStaged?.length ?? 0).toBeGreaterThan(0);
    expect(full.artifactsActivated ?? []).toHaveLength(0);
    expect(await new ArtifactRegistry(store, 'local', () => NOW).activeAll()).toHaveLength(0);
  });

  it('controlled_adaptive keeps guarded adaptation: canary staging and class-A activation only after validation', async () => {
    const store = new MemoryIntelligenceStore();
    const experiences = interleaved(10);
    for (const item of experiences) await store.upsert('experiences', item);
    const { runtime, report } = await runRuntimeTurn(store, 'controlled_adaptive');
    expect(runtime.settings.rsiAutonomyMode).toBe('controlled_adaptive');
    expect(report.rsi?.autonomy?.mode).toBe('controlled_adaptive');
    expect(report.rsi?.autonomy?.canStageCanary).toBe(true);
    expect(report.rsi?.canariesStarted.length ?? 0).toBeGreaterThan(0);
    const policy = await new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'controlled_adaptive' }).effectivePolicy();
    expect(policy.canary).not.toBeNull();

    const fullStore = new MemoryIntelligenceStore();
    const engine = new RsiEngine(fullStore, 'local', { now: () => NOW, autonomyMode: 'controlled_adaptive' });
    const full = await engine.runFullCycle(experiences);
    expect(full.artifactsActivated?.length ?? 0).toBeGreaterThan(0);
    expect(full.artifactsActivated?.every((artifact) => artifact.riskClass === 'A' && artifact.validation?.passed === true)).toBe(true);
  });

  it('persists the configured mode and fails closed on a missing or invalid configuration value', async () => {
    const store = new MemoryIntelligenceStore();
    for (const item of interleaved(10)) await store.upsert('experiences', item);
    await runRuntimeTurn(store, 'suggest');
    const meta = (await store.list<IntelligenceMeta>('meta')).find((record) => record.scope === 'local');
    expect(meta?.rsiAutonomyMode).toBe('suggest');

    const invalidStore = new MemoryIntelligenceStore();
    for (const item of interleaved(10)) await invalidStore.upsert('experiences', item);
    const invalid = makeRuntime(invalidStore, { rsiAutonomyMode: 'root' as RsiAutonomyMode });
    expect(invalid.settings.rsiAutonomyMode).toBe('observe');
    await seedMeta(invalidStore, 2);
    await invalid.prepare({ goal: 'Fix verification workflow', toolNames: ['edit_file'], mode: 'agent', category: 'coding' });
    const invalidReport = await invalid.finish({
      goal: 'Fix verification workflow', outcome: 'completed', verificationPassed: null, iterations: 1, replans: 0, startedAt: NOW - 1_000,
    });
    expect(invalidReport.rsi).toBeNull();
    expect(await new RsiEngine(invalidStore, 'local', { now: () => NOW }).candidates()).toHaveLength(0);

    const missingStore = new MemoryIntelligenceStore();
    for (const item of interleaved(10)) await missingStore.upsert('experiences', item);
    const missing = makeRuntime(missingStore, { rsiAutonomyMode: undefined as unknown as RsiAutonomyMode });
    expect(missing.settings.rsiAutonomyMode).toBe('observe');
  });

  it('applies a mode change between runs: dropping to suggest stops serving and resolving a live canary', async () => {
    const store = new MemoryIntelligenceStore();
    const experiences = interleaved(10);
    for (const item of experiences) await store.upsert('experiences', item);

    const first = await runRuntimeTurn(store, 'controlled_adaptive');
    const started = first.report.rsi?.canariesStarted[0];
    expect(started).toBeDefined();
    expect((await new RsiEngine(store, 'local', { now: () => NOW }).effectivePolicy()).canary).not.toBeNull();

    await seedMeta(store, 2);
    const suggestRuntime = makeRuntime(store, { rsiAutonomyMode: 'suggest' });
    const prep = await suggestRuntime.prepare({
      goal: 'Fix verification workflow',
      toolNames: ['edit_file', 'run_shell'],
      mode: 'agent',
      category: 'coding',
    });
    // The live canary is not served once the mode no longer grants canary authority.
    expect(prep.policy.canary).toBeNull();
    expect(prep.decision.canary).toBeNull();
    const finish = await suggestRuntime.finish({
      goal: 'Fix verification workflow',
      outcome: 'completed',
      verificationPassed: null,
      iterations: 2,
      replans: 0,
      startedAt: NOW - 1_000,
    });
    expect(finish.rsi?.promoted ?? []).toHaveLength(0);
    const policy = await new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'suggest' }).effectivePolicy();
    expect(policy.canary?.candidateId).toBe(started!.id);
    const candidate = (await new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'suggest' }).candidates())
      .find((item) => item.id === started!.id);
    expect(candidate?.status).toBe('canary');
  });
});

describe('P0 RSI autonomy: mutation boundaries and escalation attempts', () => {
  it('rejects a caller-supplied canary mode override that is more permissive than the configured authority', async () => {
    const store = new MemoryIntelligenceStore();
    const experiences = interleaved(10);
    const engine = new RsiEngine(store, 'local', { now: () => NOW, autonomyMode: 'suggest' });
    const report = await engine.run(experiences);
    const candidate = report.created[0] ?? (await engine.candidates())[0];
    expect(candidate).toBeDefined();
    // Even a caller that passes controlled_adaptive cannot grant canary authority.
    const blocked = await engine.startCanary(candidate!.id, undefined, 'controlled_adaptive');
    expect(blocked.status).not.toBe('canary');
    expect((await engine.effectivePolicy()).canary).toBeNull();
    // A more permissive contract on the cycle is clamped as well.
    const clamped = await engine.runFullCycle(experiences, { autonomyMode: 'controlled_adaptive' });
    expect(clamped.autonomy?.mode).toBe('suggest');
    expect(clamped.canariesStarted).toHaveLength(0);
    expect(clamped.artifactsActivated ?? []).toHaveLength(0);
  });

  it('a stale queued job declaring a more permissive mode cannot escalate the current authority', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => NOW;
    const queue = new ExperimentQueue(store, 'local', now);
    await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
      autonomyMode: 'controlled_adaptive',
    });
    const suggestEngine = new RsiEngine(store, 'local', { now, autonomyMode: 'suggest' });
    const result = await suggestEngine.runQueuedExperiment('worker', interleaved(10));
    expect(result?.report?.autonomy?.mode).toBe('suggest');
    expect(result?.report?.artifactsActivated ?? []).toHaveLength(0);
    expect(result?.report?.canariesStarted ?? []).toHaveLength(0);
    expect((result?.report?.artifactsStaged?.length ?? 0)).toBeGreaterThan(0);
    expect(await new ArtifactRegistry(store, 'local', now).activeAll()).toHaveLength(0);
    expect((await suggestEngine.effectivePolicy()).canary).toBeNull();

    const observeStore = new MemoryIntelligenceStore();
    const observeQueue = new ExperimentQueue(observeStore, 'local', now);
    const queued = await observeQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
      autonomyMode: 'controlled_adaptive',
    });
    const observeEngine = new RsiEngine(observeStore, 'local', { now, autonomyMode: 'observe' });
    const refused = await observeEngine.runQueuedExperiment('worker', interleaved(10));
    // Observe authority refuses to claim the job at all; the queued metadata
    // never upgrades it into running experiments.
    expect(refused).toBeNull();
    expect((await observeQueue.get(queued.item.id))?.status).toBe('queued');
    expect(await observeEngine.candidates()).toHaveLength(0);
    expect(await observeEngine.experiments()).toHaveLength(0);
    expect(await new ArtifactRegistry(observeStore, 'local', now).list()).toHaveLength(0);
  });

  it('honors restrictive queued job constraints even under a permissive engine mode', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => NOW;
    const queue = new ExperimentQueue(store, 'local', now);
    await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
      policyConstraints: { canStageCanary: false, canAutoActivateLowRisk: false },
    });
    const engine = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const result = await engine.runQueuedExperiment('worker', interleaved(10));
    expect(result?.report?.artifactsActivated ?? []).toHaveLength(0);
    expect(result?.report?.canariesStarted ?? []).toHaveLength(0);
    expect((result?.report?.artifactsStaged?.length ?? 0)).toBeGreaterThan(0);
    expect(await new ArtifactRegistry(store, 'local', now).activeAll()).toHaveLength(0);
    expect((await engine.effectivePolicy()).canary).toBeNull();
  });

  it('preserves explicit human approval while denying execution the mode does not permit', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => NOW;
    const experiences: RunExperience[] = [];
    for (let index = 0; index < 10; index += 1) {
      const base = 4_000_000 + index * 1_000;
      experiences.push(experience({
        id: `waste-${index}`, createdAt: base, finishedAt: base, outcome: 'failed', failures: 2,
        rlm: { used: true, calls: 6, modelCalls: 4, tokens: 9_000, costUsd: 0.1 },
      }));
      experiences.push(experience({
        id: `ok-${index}`, createdAt: base + 500, finishedAt: base + 500, outcome: 'completed', failures: 0,
        rlm: { used: true, calls: 4, modelCalls: 2, tokens: 3_000, costUsd: 0.02 },
      }));
    }
    const suggest = new RsiEngine(store, 'local', { now, autonomyMode: 'suggest' });
    const weaknesses = await suggest.diagnose(experiences);
    const overhead = weaknesses.find((weakness) => weakness.kind === 'rlm_overhead');
    expect(overhead).toBeDefined();
    const proposed = await suggest.propose([overhead!], experiences);
    expect(proposed[0]?.risk).toBe('medium');

    const approved = await suggest.approve(proposed[0].id, 'reviewer@example.com');
    expect(approved.approvedBy).toBe('reviewer@example.com');
    const blocked = await suggest.startCanary(proposed[0].id);
    expect(blocked.status).toBe('approved');
    expect((await suggest.effectivePolicy()).canary).toBeNull();

    const controlled = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const canaried = await controlled.startCanary(proposed[0].id);
    expect(canaried.status).toBe('canary');
    expect((await controlled.effectivePolicy()).canary?.candidateId).toBe(proposed[0].id);
  });

  it('evaluate and approve are not allowed to mutate state under observe', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => NOW;
    const observe = new RsiEngine(store, 'local', { now, autonomyMode: 'observe' });
    const candidate: ImprovementCandidate = {
      id: 'cand-observe',
      scope: 'local',
      createdAt: NOW - 1_000,
      updatedAt: NOW - 1_000,
      problem: 'repeated failures',
      hypothesis: 'ask for verification',
      knob: 'prompt.verification',
      patch: { knob: 'prompt.verification', value: 'strong', expectedEffect: 'fewer unverified answers' } as ImprovementCandidate['patch'],
      expectedBenefit: 'fewer unverified answers',
      risks: [],
      evaluation: 'held-out',
      rollback: null,
      risk: 'low',
      status: 'proposed',
      baseline: { label: 'clean completion', value: 0, samples: 10 },
      result: null,
      approvedBy: null,
      promotedAt: null,
      rolledBackAt: null,
      version: 1,
      weaknessId: null,
      canaryStartedAt: null,
      canaryShare: null,
      origin: 'heuristic',
    } as ImprovementCandidate;
    await store.upsert('candidates', candidate);
    const evaluated = await observe.evaluate(candidate.id, interleaved(4));
    expect(evaluated.version).toBe(candidate.version);
    expect(evaluated.status).toBe('proposed');
    const persisted = (await observe.candidates()).find((item) => item.id === candidate.id);
    expect(persisted?.status).toBe('proposed');
    expect(persisted?.result).toBeNull();
    expect(await observe.experiments()).toHaveLength(0);
    expect(await observe.evaluateCanaries(interleaved(4))).toMatchObject({ promoted: [], rolledBack: [], expired: [], waiting: [] });
    expect((await observe.effectivePolicy()).canary).toBeNull();
  });
});
