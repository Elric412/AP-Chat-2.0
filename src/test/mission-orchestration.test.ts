import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { IntelligenceOS } from '../intelligence-os/orchestrator';
import { createStepClock } from '../intelligence-os/util';
import { decideMissionIntent, type IntentContext } from '../intelligence-os/intent';
import { createAutomaticMission } from '../server/intelligence-os/intent-service';
import { SqliteIntelligenceStore } from '../server/intelligence-os/sqlite-store';
import { MissionOrchestrator, type KernelRunView } from '../server/intelligence-os/orchestrator';
import { dispatchIdempotencyKey, deterministicRunId } from '../server/intelligence-os/intent-service';
import type { StartRun } from '../server/intelligence-os/dispatch';

const dirs: string[] = [];
const stores: ExecutionStore[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-db-'));
  dirs.push(dir);
  return path.join(dir, 'kernel.db');
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function execution(file = ':memory:'): ExecutionStore {
  const store = new ExecutionStore(file);
  stores.push(store);
  return store;
}

interface Harness {
  readonly store: SqliteIntelligenceStore;
  readonly os: IntelligenceOS;
  readonly orchestrator: MissionOrchestrator;
  readonly runs: Map<string, KernelRunView>;
  readonly started: string[];
  readonly missionId: string;
}

function harness(options: { file?: string; executionStore?: ExecutionStore; maxConcurrent?: number } = {}): Harness {
  const executionStore = options.executionStore ?? execution(options.file);
  const store = new SqliteIntelligenceStore(executionStore.durableHandle());
  const ports = createStepClock();
  const os = new IntelligenceOS({
    store,
    ports,
    authorizer: { authorize: () => ({ allowed: true, reason: 'test' }) },
    sandbox: { isolation: () => ({ isolated: false, detail: 'test' }), run: async () => { throw new Error('unused'); } },
    experimentRunner: { run: async () => ({ passed: true, costMicros: 0, verified: true }) },
    evaluatorDigest: 'test/1',
  });
  const ctx: IntentContext = {
    tenantId: 'tenant-a',
    userId: 'tenant-a',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    text: 'Build a complete application with authentication, a database and deployment. Then test every flow and verify it works. Finally produce a release.',
    recentTurns: [],
    missions: [],
    hasDurableHost: true,
  };
  const decision = decideMissionIntent(ctx);
  if (decision.decision !== 'create_mission') throw new Error(`router did not create a mission: ${decision.decision}`);
  const created = createAutomaticMission({ store, ports, decision, context: ctx, identity: { ownerId: 'tenant-a', tenantId: 'tenant-a' } });
  if (!created.ok || !created.mission) throw new Error(created.detail);
  // Deployment requires approval by policy; the operator grants it here so the
  // orchestration path can run. Approval gating itself is tested separately.
  for (const approval of created.mission.pendingApprovals) {
    os.missions.approve(created.mission.id, 'tenant-a', approval);
  }
  const runs = new Map<string, KernelRunView>();
  const started: string[] = [];
  const startRun: StartRun = async (input) => {
    const runId = input.runId ?? `run_${started.length + 1}`;
    started.push(runId);
    runs.set(runId, { id: runId, status: 'RUNNING', verdict: null, error: null });
    return { ok: true, runId };
  };
  const orchestrator = new MissionOrchestrator({
    os,
    store,
    kernel: { getRun: (runId) => runs.get(runId) ?? null },
    startRun,
    hostId: 'host-a',
    maxConcurrentObjectives: options.maxConcurrent ?? 2,
  });
  return { store, os, orchestrator, runs, started, missionId: created.mission.id };
}

function mission(h: Harness) {
  const found = h.os.missions.get(h.missionId, 'tenant-a');
  if (!found.ok) throw new Error(found.detail);
  return found.value;
}

describe('automatic mission compilation and orchestration', () => {
  it('creates one durable mission per intent, even when called twice', () => {
    const h = harness();
    const ctx: IntentContext = {
      tenantId: 'tenant-a', userId: 'tenant-a', conversationId: 'conv-1', messageId: 'msg-1',
      text: 'Build a complete application with authentication, a database and deployment. Then test every flow and verify it works. Finally produce a release.',
      recentTurns: [], missions: [], hasDurableHost: true,
    };
    const decision = decideMissionIntent(ctx);
    const again = createAutomaticMission({ store: h.store, ports: createStepClock(), decision, context: ctx, identity: { ownerId: 'tenant-a', tenantId: 'tenant-a' } });
    expect(again.ok).toBe(true);
    expect(again.created).toBe(false);
    expect(again.mission?.id).toBe(h.missionId);
    expect(h.store.listMissionMeta('tenant-a')).toHaveLength(1);
    expect(h.store.getMissionMeta(h.missionId)?.origin).toBe('automatic');
  });

  it('waits for required approvals before any dispatch', async () => {
    const h = harness();
    const ctx: IntentContext = {
      tenantId: 'tenant-a', userId: 'tenant-a', conversationId: 'conv-2', messageId: 'msg-2',
      text: 'Build a complete application with authentication, a database and deployment. Then test every flow and verify it works. Finally produce a release.',
      recentTurns: [], missions: [], hasDurableHost: true,
    };
    const decision = decideMissionIntent(ctx);
    const created = createAutomaticMission({ store: h.store, ports: createStepClock(), decision, context: ctx, identity: { ownerId: 'tenant-a', tenantId: 'tenant-a' } });
    if (!created.ok || !created.mission) throw new Error(created.detail);
    expect(created.mission.status).toBe('awaiting_approval');
    expect(created.mission.pendingApprovals).toContain('production_deploy');
    const report = await h.orchestrator.tick('tenant-a');
    expect(report.dispatched).toHaveLength(0);
  });

  it('compiles a validated objective graph with sequential dependencies', () => {
    const h = harness();
    const created = mission(h);
    expect(created.objectives.length).toBeGreaterThan(1);
    expect(created.status).toBe('ready');
    expect(created.objectives[0]?.dependsOn).toEqual([]);
    for (let index = 1; index < created.objectives.length; index += 1) {
      expect(created.objectives[index]?.dependsOn).toHaveLength(1);
    }
    const last = created.objectives.at(-1);
    expect(last?.acceptanceConditionIds.length).toBeGreaterThan(0);
  });

  it('dispatches without manual steps and completes only with verified evidence', async () => {
    const h = harness();
    const first = await h.orchestrator.tick('tenant-a');
    expect(first.dispatched).toHaveLength(1);
    expect(first.dispatched[0]?.ok).toBe(true);
    const afterFirst = mission(h);
    expect(afterFirst.status).toBe('running');
    expect(afterFirst.objectives[0]?.state).toBe('running');

    // One run at a time: the second objective must wait for a dependency.
    expect(afterFirst.objectives[1]?.state).toBe('pending');

    let guard = 0;
    while (mission(h).status !== 'completed' && guard < 12) {
      guard += 1;
      const running = mission(h).objectives.filter((objective) => objective.state === 'running');
      for (const objective of running) {
        const link = h.os.missions.listRuns(h.missionId).find((item) => item.objectiveId === objective.id && item.endedAt === null);
        if (!link) continue;
        h.runs.set(link.runId, { id: link.runId, status: 'SUCCEEDED', verdict: 'VERIFIED', error: null });
      }
      await h.orchestrator.tick('tenant-a');
    }
    const completed = mission(h);
    expect(completed.status).toBe('completed');
    expect(completed.objectives.every((objective) => objective.state === 'succeeded')).toBe(true);
    expect(completed.evidenceIds.length).toBeGreaterThan(0);
    const evidence = h.store.get('evidence', completed.evidenceIds[0] ?? '');
    expect(evidence?.trust).toBe('trusted');
    expect(evidence?.result).toBe('pass');
  });

  it('never promotes an unverified run to mission completion', async () => {
    const h = harness();
    await h.orchestrator.tick('tenant-a');
    const running = mission(h).objectives.find((objective) => objective.state === 'running');
    if (!running) throw new Error('no running objective');
    const link = h.os.missions.listRuns(h.missionId).find((item) => item.objectiveId === running.id && item.endedAt === null);
    if (!link) throw new Error('no run link');
    h.runs.set(link.runId, { id: link.runId, status: 'SUCCEEDED', verdict: 'PARTIALLY_VERIFIED', error: null });
    const report = await h.orchestrator.tick('tenant-a');
    expect(report.completed).toHaveLength(0);
    const after = mission(h);
    expect(after.status).not.toBe('completed');
    expect(['ready', 'running']).toContain(after.objectives.find((objective) => objective.id === running.id)?.state);
    expect(h.store.list('evidence').filter((record) => record.missionId === h.missionId)).toHaveLength(0);
  });

  it('bounds retries and blocks the mission after the attempt limit', async () => {
    const h = harness();
    const objectiveId = mission(h).objectives[0]?.id;
    if (!objectiveId) throw new Error('no objective');
    let guard = 0;
    while (mission(h).status !== 'blocked' && guard < 10) {
      guard += 1;
      for (const run of h.runs.values()) h.runs.set(run.id, { ...run, status: 'FAILED', verdict: null, error: 'provider unavailable' });
      await h.orchestrator.tick('tenant-a');
      const link = h.os.missions.listRuns(h.missionId).find((item) => item.objectiveId === objectiveId && item.endedAt === null);
      if (link) h.runs.set(link.runId, { id: link.runId, status: 'FAILED', verdict: null, error: 'provider unavailable' });
      await h.orchestrator.tick('tenant-a');
    }
    const after = mission(h);
    expect(after.status).toBe('blocked');
    expect(after.objectives[0]?.state).toBe('failed');
    expect(after.objectives[0]?.attempts).toBeLessThanOrEqual(after.objectives[0]?.maxAttempts ?? 2);
  });

  it('pauses, resumes and refuses new dispatch while paused', async () => {
    const h = harness();
    expect(h.orchestrator.pause(h.missionId, 'tenant-a').ok).toBe(true);
    const report = await h.orchestrator.tick('tenant-a');
    expect(report.dispatched).toHaveLength(0);
    expect(h.started).toHaveLength(0);
    expect(h.orchestrator.resume(h.missionId, 'tenant-a').ok).toBe(true);
    const next = await h.orchestrator.tick('tenant-a');
    expect(next.dispatched).toHaveLength(1);
  });

  it('cancels without claiming effects were reversed', async () => {
    const h = harness();
    await h.orchestrator.tick('tenant-a');
    const result = h.orchestrator.cancel(h.missionId, 'tenant-a', 'user stopped the work');
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('not reported as reversed');
    expect(mission(h).status).toBe('cancelled');
    const report = await h.orchestrator.tick('tenant-a');
    expect(report.dispatched).toHaveLength(0);
  });

  it('recovers a committed dispatch intent that never created its run', async () => {
    const h = harness();
    const created = mission(h);
    const objective = created.objectives[0];
    if (!objective) throw new Error('no objective');
    const key = dispatchIdempotencyKey(created.id, objective.id, 1);
    const runId = deterministicRunId(key);
    h.store.transaction(() => {
      h.store.insertDispatchIntent({
        id: 'dsp_recovery',
        idempotencyKey: key,
        missionId: created.id,
        tenantId: created.tenantId,
        objectiveId: objective.id,
        attempt: 1,
        runId,
        state: 'pending',
        detail: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      const begun = h.os.missions.beginObjective(created.id, created.tenantId, objective.id, { runId, runtime: 'agent', correlationId: key });
      if (!begun.ok) throw new Error(begun.detail);
      h.store.enqueueOutbox('mission_dispatch', { intentId: 'dsp_recovery', runId });
    });
    expect(h.store.getDispatchIntent('dsp_recovery')?.state).toBe('pending');
    await h.orchestrator.tick('tenant-a');
    expect(h.started.filter((id) => id === runId)).toHaveLength(1);
    expect(h.store.getDispatchIntent('dsp_recovery')?.state).toBe('linked');
    const runs = h.os.missions.listRuns(created.id).filter((link) => link.objectiveId === objective.id);
    expect(new Set(runs.map((link) => link.runId)).size).toBe(1);
  });

  it('does not create a second run when a completed dispatch is replayed', async () => {
    const h = harness();
    await h.orchestrator.tick('tenant-a');
    const objective = mission(h).objectives[0];
    if (!objective) throw new Error('no objective');
    const key = dispatchIdempotencyKey(h.missionId, objective.id, 1);
    const intent = h.store.findDispatchIntentByKey(key);
    expect(intent?.state).toBe('linked');
    const before = h.started.length;
    // Inserting the same intent again must not create a new run.
    const replay = h.store.insertDispatchIntent({
      ...intent!,
      id: 'dsp_replay',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    expect(replay.created).toBe(false);
    expect(h.started.length).toBe(before);
  });

  it('skips a tick while another worker holds the orchestration lease', async () => {
    const h = harness();
    const lease = h.store.claimLease('mission-orchestrator', 'other-host', 30_000);
    expect(lease).not.toBeNull();
    const report = await h.orchestrator.tick('tenant-a');
    expect(report.skipped).toBe(true);
    expect(report.dispatched).toHaveLength(0);
    h.store.releaseLease('mission-orchestrator', 'other-host', lease!.fence);
  });

  it('keeps mission state across a restart and never duplicates it', async () => {
    const file = tempDb();
    const first = execution(file);
    const h = harness({ executionStore: first });
    await h.orchestrator.tick('tenant-a');
    const snapshot = mission(h);
    first.close();

    const second = execution(file);
    const reopened = new SqliteIntelligenceStore(second.durableHandle());
    const restored = reopened.get('missions', h.missionId);
    expect(restored?.title).toBe(snapshot.title);
    expect(reopened.getMissionMeta(h.missionId)?.origin).toBe('automatic');
    expect(reopened.listDispatchIntents({ missionId: h.missionId }).length).toBe(1);
  });

  it('rolls back a partially written mission transaction', () => {
    const h = harness();
    const missionRecord = mission(h);
    expect(() =>
      h.store.transaction(() => {
        h.store.put('missions', missionRecord.id, { ...missionRecord, title: 'changed' });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(h.store.get('missions', missionRecord.id)?.title).toBe(missionRecord.title);
  });

  it('imports a legacy snapshot once and never deletes the source', () => {
    const h = harness();
    const base = h.store.snapshot();
    const legacy = {
      ...base,
      collections: {
        ...base.collections,
        missions: [
          {
            id: 'msn_legacy',
            value: {
              ...mission(h),
              id: 'msn_legacy',
              title: 'Legacy mission',
              createdAt: 1,
              updatedAt: 1,
            },
          },
        ],
      },
      events: [],
    };
    const first = h.store.importLegacy(legacy as unknown as Parameters<typeof h.store.importLegacy>[0], 'digest-1');
    expect(first.importedMissions).toBe(1);
    const second = h.store.importLegacy(legacy as unknown as Parameters<typeof h.store.importLegacy>[0], 'digest-1');
    expect(second.skipped).toBe(true);
    expect(h.store.get('missions', 'msn_legacy')?.title).toBe('Legacy mission');
    expect(h.store.getMissionMeta('msn_legacy')?.origin).toBe('manual');
  });

  it('reports durable orchestration metrics from real tables', async () => {
    const h = harness();
    await h.orchestrator.tick('tenant-a');
    const metrics = h.orchestrator.metrics('tenant-a');
    expect(metrics.missions).toBe(1);
    expect(metrics.objectivesRunning).toBe(1);
    expect(metrics.pendingDispatchIntents).toBe(0);
    expect(metrics.linkedDispatchIntents).toBe(1);
    expect(metrics.schedulerFence).not.toBeNull();
  });
});
