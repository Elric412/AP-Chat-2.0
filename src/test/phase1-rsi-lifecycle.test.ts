import { describe, expect, it } from 'vitest';
import { MemoryIntelligenceStore } from '../intelligence/store';
import { ExperimentQueue, type ExperimentQueueItem } from '../intelligence/rsi/triggers';
import { RsiEngine } from '../intelligence/rsi/engine';
import { ArtifactRegistry } from '../intelligence/rsi/artifacts';
import { targetIdForKnob } from '../intelligence/rsi/targets';
import type { RunExperience } from '../intelligence/types';

let counter = 0;

function experience(overrides: Partial<RunExperience> = {}): RunExperience {
  counter += 1;
  const finishedAt = overrides.finishedAt ?? 9_900_000 + counter * 10;
  return {
    id: `p1-exp-${counter}`,
    scope: 'local',
    surface: 'server',
    createdAt: finishedAt - 500,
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

function interleaved(count = 8): RunExperience[] {
  const out: RunExperience[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = 9_800_000 + index * 100;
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('P1 RSI durable queue state machine, budget and recovery', () => {
  it('distinguishes cancelling, cancelled, interrupted, resumable, validated and completed states', async () => {
    let clock = 10_000_000;
    const store = new MemoryIntelligenceStore();
    const queue = new ExperimentQueue(store, 'local', () => clock);

    const queuedCancel = await queue.enqueue({ triggerKind: 'repeated_task_failures', targetId: 'harness.prompt.verification', score: 0.7, dedupe: false });
    const cancelled = await queue.cancel(queuedCancel.item.id, 'not needed');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('not needed');
    expect((await queue.get(queuedCancel.item.id))?.status).toBe('cancelled');
    await expect(queue.retry(queuedCancel.item.id)).rejects.toThrow(/cancelled/i);

    const running = await queue.enqueue({ triggerKind: 'repeated_task_failures', targetId: 'harness.prompt.verification', score: 0.8, dedupe: false });
    const claimed = await queue.claimNext({ workerId: 'w1', leaseMs: 1000 });
    expect(claimed?.status).toBe('running');
    const cancelling = await queue.cancel(running.item.id, 'operator request');
    expect(cancelling.status).toBe('cancelling');
    expect(cancelling.cancelRequested).toBe(true);
    expect(cancelling.cancelReason).toBe('operator request');
    const checkpointed = await queue.checkpoint(running.item.id, { checkpoint: { stage: 'candidate-evaluate' } });
    expect(checkpointed.status).toBe('cancelled');
    const completeAfterCancel = await queue.complete(running.item.id, { verdict: 'activated', summary: 'must not promote' });
    expect(completeAfterCancel.status).toBe('cancelled');
    expect(completeAfterCancel.result?.verdict).toBe('cancelled');

    // Stale no-checkpoint run returns to queued; stale cancelling becomes cancelled;
    // stale checkpointed run becomes interrupted and resumable.
    const noCheckpoint = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.4, maxAttempts: 2, dedupe: false });
    const c1 = await queue.claimNext({ workerId: 'w1', leaseMs: 500 });
    expect(c1?.id).toBe(noCheckpoint.item.id);
    clock += 2000;
    const recoveredQueued = await queue.recoverStale(500);
    expect(recoveredQueued[0]?.status).toBe('queued');
    expect(recoveredQueued[0]?.recoveryCount).toBe(1);
    await queue.cancel(noCheckpoint.item.id, 'test cleanup');

    const checkpointedItem = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.6, maxAttempts: 2, dedupe: false });
    const c2 = await queue.claimNext({ workerId: 'w1', leaseMs: 500 });
    expect(c2?.id).toBe(checkpointedItem.item.id);
    await queue.checkpoint(checkpointedItem.item.id, { checkpoint: { stage: 'candidate-evaluate' }, evaluationsDelta: 0, leaseMs: 500 });
    clock += 2000;
    const recoveredInterrupted = await queue.recoverStale(500);
    const interrupted = recoveredInterrupted.find((item) => item.id === checkpointedItem.item.id)!;
    expect(interrupted.status).toBe('interrupted');
    expect(interrupted.resumable).toBe(true);
    expect(interrupted.recoveryCount).toBe(1);
    await queue.cancel(checkpointedItem.item.id, 'test cleanup');

    const staleCancel = await queue.enqueue({ triggerKind: 'repeated_task_failures', targetId: 'harness.prompt.verification', score: 0.5, dedupe: false });
    const c3 = await queue.claimNext({ workerId: 'w1', leaseMs: 500 });
    expect(c3?.id).toBe(staleCancel.item.id);
    await queue.cancel(staleCancel.item.id, 'stop');
    clock += 2000;
    const recoveredCancelled = await queue.recoverStale(500);
    expect(recoveredCancelled.find((item) => item.id === staleCancel.item.id)?.status).toBe('cancelled');

    const exhausted = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.3, maxAttempts: 1, dedupe: false });
    const c4 = await queue.claimNext({ workerId: 'w1', leaseMs: 500 });
    expect(c4?.id).toBe(exhausted.item.id);
    await queue.checkpoint(exhausted.item.id, { checkpoint: { stage: 'candidate-evaluate' }, evaluationsDelta: 0, leaseMs: 500 });
    clock += 2000;
    const recoveredFailed = await queue.recoverStale(500);
    expect(recoveredFailed.find((item) => item.id === exhausted.item.id)?.status).toBe('failed');

    const validatedItem = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.9, dedupe: false });
    const claimedValidated = await queue.claimNext({ workerId: 'w2', leaseMs: 500 });
    expect(claimedValidated?.id).toBe(validatedItem.item.id);
    const validated = await queue.markValidated(validatedItem.item.id, { stage: 'validated', candidatesCreated: 1 });
    expect(validated.status).toBe('validated');
    expect(validated.leaseUntil).not.toBeNull();
    const completed = await queue.complete(validatedItem.item.id, { verdict: 'staged', summary: 'validated and finished' });
    expect(completed.status).toBe('completed');
    await expect(queue.retry(validatedItem.item.id)).rejects.toThrow(/completed/i);
    await expect(queue.pause(validatedItem.item.id)).rejects.toThrow(/while completed/i);
  });

  it('prevents duplicate claims and concurrent budget overspend, and retry preserves consumed budget', async () => {
    const clock = 10_000_000;
    const store = new MemoryIntelligenceStore();
    const queue = new ExperimentQueue(store, 'local', () => clock);

    const single = await queue.enqueue({ triggerKind: 'repeated_task_failures', targetId: 'harness.prompt.verification', score: 0.5, evaluationBudget: 5 });
    const claims = await Promise.all([
      queue.claimNext({ workerId: 'a', leaseMs: 60_000 }),
      queue.claimNext({ workerId: 'b', leaseMs: 60_000 }),
      queue.claimNext({ workerId: 'c', leaseMs: 60_000 }),
    ]);
    expect(claims.filter((item) => item !== null)).toHaveLength(1);
    expect(claims.find((item) => item !== null)?.id).toBe(single.item.id);
    expect((await queue.get(single.item.id))?.attempts).toBe(1);

    const tight = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.8, evaluationBudget: 1, dedupe: false });
    const claimedTight = await queue.claimNext({ workerId: 'w1', leaseMs: 60_000 });
    expect(claimedTight?.id).toBe(tight.item.id);
    const reservations = await Promise.all([
      queue.reserveEvaluation(tight.item.id, { units: 1, stage: 'candidate-evaluate' }),
      queue.reserveEvaluation(tight.item.id, { units: 1, stage: 'candidate-evaluate' }),
    ]);
    expect(reservations.map((item) => item.status).sort()).toEqual(['budget_exhausted', 'running']);
    expect(reservations.every((item) => item.evaluationsUsed <= 1)).toBe(true);
    const tightFinal = await queue.get(tight.item.id);
    expect(tightFinal?.status).toBe('budget_exhausted');
    expect(tightFinal?.evaluationsUsed).toBe(1);
    await expect(queue.retry(tight.item.id)).rejects.toThrow(/budget|exhausted/i);
    const failedAfter = await queue.fail(tight.item.id, 'should not overwrite budget state');
    expect(failedAfter.status).toBe('budget_exhausted');
    const completedAfter = await queue.complete(tight.item.id, { verdict: 'activated', summary: 'must not overwrite' });
    expect(completedAfter.status).toBe('budget_exhausted');

    const retriable = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.4, evaluationBudget: 2, maxAttempts: 2, dedupe: false });
    const first = await queue.claimNext({ workerId: 'r1', leaseMs: 60_000 });
    expect(first?.id).toBe(retriable.item.id);
    const spent = await queue.reserveEvaluation(retriable.item.id, { units: 1, stage: 'candidate-evaluate' });
    expect(spent.evaluationsUsed).toBe(1);
    const requeued = await queue.fail(retriable.item.id, 'transient crash', true);
    expect(requeued.status).toBe('queued');
    expect(requeued.evaluationsUsed).toBe(1);
    expect(requeued.checkpoint?.evaluationsUsed).toBe(1);
    const second = await queue.claimNext({ workerId: 'r2', leaseMs: 60_000 });
    expect(second?.attempts).toBe(2);
    expect(second?.evaluationsUsed).toBe(1);
    const secondSpend = await queue.reserveEvaluation(retriable.item.id, { units: 1, stage: 'canary-start' });
    expect(secondSpend.evaluationsUsed).toBe(2);
    const thirdSpend = await queue.reserveEvaluation(retriable.item.id, { units: 1, stage: 'artifact-stage' });
    expect(thirdSpend.status).toBe('budget_exhausted');
    expect(thirdSpend.evaluationsUsed).toBe(2);

    const stats = await queue.stats();
    expect(stats.budgetExhausted).toBe(2);
  });

  it('refuses invalid checkpoint transitions and retains observability fields in persisted records', async () => {
    const store = new MemoryIntelligenceStore();
    const queue = new ExperimentQueue(store, 'local', () => 10_000_000);
    const { item } = await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      diagnosisIds: ['diag-1'],
      score: 0.9,
      priority: 8,
      evaluationBudget: 7,
      autonomyMode: 'controlled_adaptive',
    });
    await expect(queue.checkpoint(item.id, { checkpoint: { stage: 'x' } })).rejects.toThrow(/queued/i);
    const claimed = await queue.claimNext({ workerId: 'obs-worker' });
    expect(claimed?.policyConstraints).toMatchObject({
      targetIds: ['harness.prompt.verification'],
      diagnosisIds: ['diag-1'],
      autonomyMode: 'controlled_adaptive',
    });
    const reserved = await queue.reserveEvaluation(item.id, { units: 1, stage: 'reflector' });
    expect(reserved.stage).toBe('reflector');
    expect(reserved.checkpoint).toMatchObject({ stage: 'reflector', evaluationsUsed: 1 });
    expect(reserved.history.at(-1)).toMatchObject({ status: 'running', stage: 'reflector' });
    expect(reserved.history.at(-1)?.note).toMatch(/Reserved 1 evaluation unit/);
    const cancelled = await queue.cancel(item.id, 'observability cancel');
    expect(cancelled.cancelReason).toBe('observability cancel');
    const persisted = await store.list<ExperimentQueueItem>('experiment_queue');
    const raw = persisted.find((row) => row.id === item.id)!;
    expect(raw.status).toBe('cancelling');
    expect(raw.cancelRequested).toBe(true);
    expect(raw.stage).toBe('reflector');
    expect(Array.isArray(raw.history)).toBe(true);
    expect(raw.history.length).toBeGreaterThanOrEqual(3);
  });
});

describe('P1 RSI cooperative cancellation and scoped execution', () => {
  it('stops before starting, during a reflector call, and reports cancellation in the contract', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    let calls = 0;
    let capturedSignal: AbortSignal | undefined;
    const engine = new RsiEngine(store, 'local', {
      now,
      autonomyMode: 'controlled_adaptive',
      reflector: async (_digest, context) => {
        calls += 1;
        capturedSignal = context?.signal;
        return [];
      },
    });
    const experiences = interleaved();
    const pre = new AbortController();
    pre.abort();
    const preReport = await engine.runFullCycle(experiences, { signal: pre.signal });
    expect(calls).toBe(0);
    expect(preReport.aborted).toBe(true);
    expect(preReport.stopReason).toBe('cancelled');
    expect(preReport.created).toHaveLength(0);
    expect(preReport.evaluated).toHaveLength(0);
    expect(preReport.artifactsStaged ?? []).toHaveLength(0);
    expect(preReport.budget).toMatchObject({ used: 0 });

    const mid = new AbortController();
    const slowEngine = new RsiEngine(store, 'local', {
      now,
      autonomyMode: 'controlled_adaptive',
      reflector: async (_digest, context) => {
        capturedSignal = context?.signal;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5_000);
          context?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
        return [];
      },
    });
    const started = Date.now();
    const midRun = slowEngine.runFullCycle(experiences, { signal: mid.signal });
    setTimeout(() => mid.abort(), 40);
    const midReport = await midRun;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(capturedSignal).toBe(mid.signal);
    expect(midReport.aborted).toBe(true);
    expect(midReport.stopReason).toBe('cancelled');
    expect(midReport.created).toHaveLength(0);
    expect(midReport.evaluated).toHaveLength(0);
    expect(midReport.artifactsActivated ?? []).toHaveLength(0);
    expect(await store.list('candidates')).toHaveLength(0);
    expect(await store.list('artifacts')).toHaveLength(0);
  });

  it('cancels a queued experiment during its reflector call and never promotes it', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const queue = new ExperimentQueue(store, 'local', now);
    const { item } = await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
    });
    const engine = new RsiEngine(store, 'local', {
      now,
      autonomyMode: 'controlled_adaptive',
      reflector: async () => {
        await delay(15);
        await queue.cancel(item.id, 'operator cancelled during reflector');
        return [];
      },
    });
    const result = await engine.runQueuedExperiment('worker-cancel', interleaved());
    expect(result).not.toBeNull();
    expect(result?.report?.aborted).toBe(true);
    expect(result?.report?.stopReason).toBe('cancelled');
    expect(result?.item.status).toBe('cancelled');
    expect(result?.item.cancelRequested).toBe(true);
    expect(result?.item.cancelReason).toBe('operator cancelled during reflector');
    expect(result?.item.result?.verdict).toBe('cancelled');
    expect(result?.item.evaluationsUsed).toBe(1);
    expect(result?.item.evaluationsUsed).toBeLessThanOrEqual(item.evaluationBudget);
    expect(result?.item.history.at(-1)).toMatchObject({ status: 'cancelled' });
    expect(result?.report?.artifactsActivated ?? []).toHaveLength(0);
    expect(await new ArtifactRegistry(store, 'local', now).activeAll()).toHaveLength(0);
    const persisted = await queue.get(item.id);
    expect(persisted?.status).toBe('cancelled');
    expect(persisted?.stage).toBe('cancelled');
  });

  it('enforces evaluation budgets end-to-end and never promotes an exhausted experiment', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const queue = new ExperimentQueue(store, 'local', now);
    const { item } = await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 1,
    });
    const engine = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const result = await engine.runQueuedExperiment('budget-worker', interleaved());
    expect(result).not.toBeNull();
    expect(result?.report?.stopReason).toBe('budget_exhausted');
    expect(result?.item.status).toBe('budget_exhausted');
    expect(result?.item.evaluationsUsed).toBeGreaterThan(0);
    expect(result?.item.evaluationsUsed).toBeLessThanOrEqual(1);
    expect(result?.item.lastError).toMatch(/not success/i);
    expect(result?.report?.budget?.used).toBeLessThanOrEqual(1);
    expect(result?.report?.artifactsActivated ?? []).toHaveLength(0);
    expect(await new ArtifactRegistry(store, 'local', now).activeAll()).toHaveLength(0);
    const persisted = await queue.get(item.id);
    expect(persisted?.status).toBe('budget_exhausted');
    expect(persisted?.checkpoint).toMatchObject({ budgetLimit: 1, budgetUsed: 1 });
    await expect(queue.retry(item.id)).rejects.toThrow(/budget|exhausted/i);
  });

  it('stops immediately before artifact validation/activation when cancellation arrives at a checkpoint', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const controller = new AbortController();
    let abortedAtPending = false;
    const engine = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const report = await engine.runFullCycle(interleaved(), {
      autonomyMode: 'controlled_adaptive',
      targetIds: ['harness.prompt.verification'],
      evaluationBudget: 10,
      signal: controller.signal,
      checkpointUpdate: async (checkpoint) => {
        const pending = String(checkpoint.pendingArtifactIds ?? '');
        if (!abortedAtPending && pending.length > 2) {
          abortedAtPending = true;
          controller.abort();
        }
        return { ok: true };
      },
    });
    expect(abortedAtPending).toBe(true);
    expect(report.aborted).toBe(true);
    expect(report.stopReason).toBe('cancelled');
    expect(report.artifactsActivated ?? []).toHaveLength(0);
    expect(report.artifactsRolledBack ?? []).toHaveLength(0);
    const registry = new ArtifactRegistry(store, 'local', now);
    expect(await registry.activeAll()).toHaveLength(0);
    const artifacts = await registry.list();
    expect(artifacts.length).toBeGreaterThan(0);
    expect(artifacts.every((artifact) => artifact.status !== 'active')).toBe(true);
  });

  it('rolls back an artifact when cancellation is observed immediately after activation', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const registry = new ArtifactRegistry(store, 'local', now);
    const engine = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const report = await engine.runFullCycle(interleaved(), {
      autonomyMode: 'controlled_adaptive',
      targetIds: ['harness.prompt.verification'],
      evaluationBudget: 10,
      shouldCancel: async () => (await registry.activeAll()).length > 0,
    });
    expect(report.aborted).toBe(true);
    expect(report.stopReason).toBe('cancelled');
    expect(report.artifactsActivated ?? []).toHaveLength(0);
    expect(report.artifactsRolledBack?.length ?? 0).toBeGreaterThan(0);
    expect(await registry.activeAll()).toHaveLength(0);
    const rolledBack = (await registry.list()).filter((artifact) => artifact.status === 'rolled_back');
    expect(rolledBack.length).toBeGreaterThan(0);
  });

  it('scopes execution to declared targets and diagnosis ids, and enforces declared autonomy constraints', async () => {
    const experiences = interleaved();
    const scopedStore = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const scopedQueue = new ExperimentQueue(scopedStore, 'local', now);
    const { item } = await scopedQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
    });
    const engine = new RsiEngine(scopedStore, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const scoped = await engine.runQueuedExperiment('scope-worker', experiences);
    expect(scoped?.report?.targetIds).toEqual(['harness.prompt.verification']);
    expect(scoped?.report?.diagnoses?.length ?? 0).toBeGreaterThan(0);
    expect(scoped?.report?.diagnoses?.every((diagnosis) => diagnosis.selectedCause.targetId === 'harness.prompt.verification')).toBe(true);
    expect(scoped?.report?.created.every((candidate) => targetIdForKnob(candidate.knob) === 'harness.prompt.verification')).toBe(true);
    const staged = scoped?.report?.artifactsStaged ?? [];
    expect(staged.length).toBeGreaterThan(0);
    expect(staged.every((artifact) => artifact.targetId === 'harness.prompt.verification')).toBe(true);
    expect(scoped?.report?.metaProposals ?? []).toHaveLength(0);
    expect((await new ArtifactRegistry(scopedStore, 'local', now).list()).every((artifact) => artifact.targetId === 'harness.prompt.verification')).toBe(true);
    expect(scoped?.item.evaluationsUsed).toBe(scoped?.report?.budget?.used);

    const offTargetStore = new MemoryIntelligenceStore();
    const offTargetQueue = new ExperimentQueue(offTargetStore, 'local', now);
    const offItem = await offTargetQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'research.strategy',
      score: 0.9,
      evaluationBudget: 10,
    });
    const offEngine = new RsiEngine(offTargetStore, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const off = await offEngine.runQueuedExperiment('scope-off', experiences);
    expect(off?.report?.created).toHaveLength(0);
    expect(off?.report?.artifactsStaged ?? []).toHaveLength(0);
    expect(off?.item.status).toBe('completed');
    expect(off?.item.result?.verdict).toBe('no-change');
    expect(await new ArtifactRegistry(offTargetStore, 'local', now).list()).toHaveLength(0);
    expect((await offTargetQueue.get(offItem.item.id))?.status).toBe('completed');

    const diagStore = new MemoryIntelligenceStore();
    const diagQueue = new ExperimentQueue(diagStore, 'local', now);
    await diagQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      diagnosisIds: ['diagnosis-that-does-not-exist'],
      score: 0.9,
      evaluationBudget: 10,
    });
    const diagEngine = new RsiEngine(diagStore, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const diagResult = await diagEngine.runQueuedExperiment('scope-diag', experiences);
    expect(diagResult?.report?.diagnosisIds).toEqual(['diagnosis-that-does-not-exist']);
    expect(diagResult?.report?.diagnoses ?? []).toHaveLength(0);
    expect(diagResult?.report?.artifactsStaged ?? []).toHaveLength(0);
    expect(await new ArtifactRegistry(diagStore, 'local', now).list()).toHaveLength(0);

    const suggestStore = new MemoryIntelligenceStore();
    const suggestQueue = new ExperimentQueue(suggestStore, 'local', now);
    await suggestQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
      autonomyMode: 'suggest',
    });
    const controlledEngine = new RsiEngine(suggestStore, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const suggestRun = await controlledEngine.runQueuedExperiment('scope-suggest', experiences);
    expect(suggestRun?.report?.autonomy?.mode).toBe('suggest');
    expect(suggestRun?.report?.artifactsActivated ?? []).toHaveLength(0);
    expect((suggestRun?.report?.artifactsStaged?.length ?? 0)).toBeGreaterThan(0);
    expect(await new ArtifactRegistry(suggestStore, 'local', now).activeAll()).toHaveLength(0);

    const observeStore = new MemoryIntelligenceStore();
    const observeQueue = new ExperimentQueue(observeStore, 'local', now);
    const observeItem = await observeQueue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 10,
      autonomyMode: 'observe',
    });
    const observeEngine = new RsiEngine(observeStore, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const observeResult = await observeEngine.runQueuedExperiment('scope-observe', experiences);
    expect(observeResult?.report).toBeNull();
    expect(observeResult?.item.status).toBe('failed');
    expect(observeResult?.item.lastError).toMatch(/observe|does not permit/i);
    expect((await observeQueue.get(observeItem.item.id))?.status).toBe('failed');
    expect(await new ArtifactRegistry(observeStore, 'local', now).list()).toHaveLength(0);
  }, 20_000);
});

describe('P1 RSI checkpoint recovery and resumption', () => {
  it('recovers a crashed worker from its lease and resumes within the consumed budget without duplicate claims', async () => {
    let clock = 10_000_000;
    const store = new MemoryIntelligenceStore();
    const queue = new ExperimentQueue(store, 'local', () => clock);
    const { item } = await queue.enqueue({
      triggerKind: 'repeated_task_failures',
      targetId: 'harness.prompt.verification',
      score: 0.9,
      evaluationBudget: 30,
      maxAttempts: 2,
    });
    const w1 = await queue.claimNext({ workerId: 'worker-1', leaseMs: 1000 });
    expect(w1?.id).toBe(item.id);
    const spent = await queue.reserveEvaluation(item.id, { units: 1, stage: 'candidate-evaluate' });
    expect(spent.evaluationsUsed).toBe(1);
    await queue.checkpoint(item.id, {
      checkpoint: { ...(spent.checkpoint ?? {}), lastEvaluatedCandidateId: 'cand-before-crash' },
      evaluationsDelta: 0,
      leaseMs: 500,
    });
    clock += 5000;

    const engine = new RsiEngine(store, 'local', { now: () => clock, autonomyMode: 'controlled_adaptive' });
    const resumed = await engine.runQueuedExperiment('worker-2', interleaved());
    expect(resumed).not.toBeNull();
    expect(resumed?.item.attempts).toBe(2);
    expect(resumed?.item.status).toBe('completed');
    expect(resumed?.item.evaluationsUsed).toBeGreaterThan(1);
    expect(resumed?.item.evaluationsUsed).toBeLessThanOrEqual(30);
    expect(resumed?.item.evaluationsUsed).toBe(resumed?.report?.budget?.used);
    expect(resumed?.item.recoveryCount).toBe(1);
    const notes = (resumed?.item.history ?? []).map((entry) => entry.note).join(' | ');
    expect(notes).toMatch(/worker-1/);
    expect(notes).toMatch(/Lease expired; marked interrupted/i);
    expect(notes).toMatch(/worker-2/);
    expect(resumed?.item.checkpoint).toMatchObject({ stage: 'validated' });
    expect(await queue.claimNext({ workerId: 'worker-3' })).toBeNull();
  });

  it('does not re-evaluate candidates listed as evaluated in a restored checkpoint', async () => {
    const store = new MemoryIntelligenceStore();
    const now = () => 10_000_000;
    const engine = new RsiEngine(store, 'local', { now, autonomyMode: 'controlled_adaptive' });
    const experiences = interleaved();
    const weaknesses = await engine.diagnose(experiences);
    const proposed: import('../intelligence/types').ImprovementCandidate[] = [];
    for (let round = 0; round < 10; round += 1) {
      const batch = await engine.propose(weaknesses, experiences, [], {
        allowedTargets: new Set(['harness.prompt.verification']),
      });
      if (batch.length === 0) break;
      proposed.push(...batch);
    }
    expect(proposed.length).toBeGreaterThan(0);
    const candidate = proposed[0]!;
    const reservedStages: string[] = [];
    const report = await engine.runFullCycle(experiences, {
      autonomyMode: 'suggest',
      targetIds: ['harness.prompt.verification'],
      evaluationBudget: 10,
      evaluationsAlreadyUsed: 1,
      resumeCheckpoint: {
        createdCandidateIds: JSON.stringify(proposed.map((entry) => entry.id)),
        evaluatedCandidateIds: JSON.stringify(proposed.map((entry) => entry.id)),
      },
      reserveEvaluation: async (stage) => {
        reservedStages.push(stage);
        return { ok: true };
      },
    });
    expect(reservedStages).not.toContain('candidate-evaluate');
    expect(report.created).toHaveLength(0);
    const restored = (await store.list<import('../intelligence/types').ImprovementCandidate>('candidates'))
      .find((entry) => entry.id === candidate.id)!;
    expect(restored.result).toBeNull();
    expect(restored.status).toBe('proposed');
    expect(restored.version).toBe(1);
    expect(report.budget?.used).toBeGreaterThanOrEqual(1);
    expect(report.stopReason).not.toBe('cancelled');
  });

  it('marks validated work recoverable when a worker dies before final disposition', async () => {
    let clock = 10_000_000;
    const store = new MemoryIntelligenceStore();
    const queue = new ExperimentQueue(store, 'local', () => clock);
    const { item } = await queue.enqueue({ triggerKind: 'tool_errors', targetId: 'tools.guidance', score: 0.7, maxAttempts: 2 });
    const claimed = await queue.claimNext({ workerId: 'w1', leaseMs: 1000 });
    expect(claimed?.id).toBe(item.id);
    const validated = await queue.markValidated(item.id, { stage: 'validated', budgetUsed: 2, budgetLimit: 30 });
    expect(validated.status).toBe('validated');
    expect(await queue.claimNext({ workerId: 'w2', maxConcurrent: 1, leaseMs: 1000 })).toBeNull();
    clock += 20 * 60 * 1000;
    const recovered = await queue.recoverStale(15 * 60 * 1000);
    expect(recovered[0]?.status).toBe('interrupted');
    expect(recovered[0]?.resumable).toBe(true);
    expect(recovered[0]?.checkpoint).toMatchObject({ stage: 'validated', budgetUsed: 2 });
    const next = await queue.claimNext({ workerId: 'w2' });
    expect(next?.id).toBe(item.id);
    expect(next?.attempts).toBe(2);
    expect(next?.evaluationsUsed).toBeLessThanOrEqual(next?.evaluationBudget ?? 0);
  });
});
