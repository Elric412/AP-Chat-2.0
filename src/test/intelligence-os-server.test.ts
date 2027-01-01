/**
 * Server-side Intelligence OS integration.
 *
 * These tests use the real durable store on a temp directory and the real
 * mission engine. Only the run starter is faked: starting the execution kernel
 * is covered by the kernel's own tests, and a fake keeps this suite fast and
 * deterministic.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DurableStore } from '../server/storage/durable-store';
import { DurableIntelligenceStore } from '../server/intelligence-os/store';
import { dispatchObjective, reconcileMissions } from '../server/intelligence-os/dispatch';
import { IntelligenceOS } from '../intelligence-os/orchestrator';
import { createStepClock } from '../intelligence-os/util';
import type { MissionDraft } from '../intelligence-os/types';

const dirs: string[] = [];
const stores: DurableStore[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-os-'));
  dirs.push(dir);
  return dir;
}

function durable(dir = tempDir()): DurableStore {
  const store = new DurableStore(dir);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function draft(overrides: Partial<MissionDraft> = {}): MissionDraft {
  return {
    title: 'Ship the ledger',
    desiredOutcome: 'The ledger is durable and verified',
    successConditions: [
      { description: 'The ledger file exists', kind: 'check', minimumEvidence: 'observed', mandatory: true },
    ],
    objectives: [
      { key: 'write', title: 'Write the ledger', acceptance: ['The ledger file exists'], maxAttempts: 2 },
    ],
    limits: { tokens: 10_000, provider_requests: 10, tool_calls: 10, agent_slots: 1, wall_ms: 60_000, cost_micros: 10_000 },
    ...overrides,
  };
}

function buildOs(store: DurableIntelligenceStore) {
  const os = new IntelligenceOS({
    store,
    ports: createStepClock(),
    authorizer: { authorize: () => ({ allowed: false, reason: 'test' }) },
    sandbox: { isolation: () => ({ isolated: false, detail: 'test' }), run: async () => { throw new Error('unused'); } },
    experimentRunner: { run: async () => { throw new Error('unused'); } },
    evaluatorDigest: 'test/1',
  });
  return os;
}

function createReadyMission(os: IntelligenceOS, tenantId: string) {
  const created = os.createMission(draft(), { ownerId: tenantId, tenantId });
  if (!created.ok) throw new Error(created.detail);
  return created.value;
}

describe('durable intelligence store', () => {
  it('keeps missions and journal events across a restart', async () => {
    const dir = tempDir();
    const first = durable(dir);
    const store = new DurableIntelligenceStore(first);
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    await first.flush();

    const second = durable(dir);
    const reopened = new DurableIntelligenceStore(second);
    const restored = reopened.get('missions', mission.id);
    expect(restored?.title).toBe('Ship the ledger');
    expect(reopened.events(10).some((event) => event.kind === 'mission_created')).toBe(true);

    // The journal sequence continues instead of restarting at one.
    const before = reopened.events(10).at(-1)?.seq ?? 0;
    reopened.journal({ at: Date.now(), kind: 'note', summary: 'after restart', missionId: null, correlationId: null, payload: {} });
    expect(reopened.events(10).at(-1)?.seq).toBe(before + 1);
  });

  it('round-trips a snapshot with allocation keys', async () => {
    const dir = tempDir();
    const first = durable(dir);
    const store = new DurableIntelligenceStore(first);
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    os.planObjective({
      missionId: mission.id,
      tenantId: 'tenant-a',
      objectiveId: 'write',
      projectId: 'p',
      environmentRevision: 'r1',
      inventory: { tools: [], apxCapabilities: [], skills: [], mcpIntegrations: [], projectSymbols: [] },
      features: {
        objectiveCount: 1, unknownCount: 0, risk: 0.2, reversibility: 0.8, dependencyDensity: 0,
        evidenceCoverage: 0, capabilityCoverage: 0.5, novelty: 0.5, competingStrategies: 0,
        verificationDemand: 0.5, budgetPressure: 0, requiresApproval: false, isReadOnly: true,
      },
    });

    const snapshot = store.snapshot();
    expect(snapshot.collections.missions?.length).toBe(1);
    expect(snapshot.collections.allocations?.length).toBe(1);

    const second = durable();
    const restored = new DurableIntelligenceStore(second);
    restored.restore(snapshot);
    expect(restored.get('missions', mission.id)?.title).toBe('Ship the ledger');
    expect(restored.list('allocations')).toHaveLength(1);
    expect(restored.snapshot().events.length).toBe(snapshot.events.length);
  });
});

describe('objective dispatch', () => {
  it('starts a run and links it to the objective', async () => {
    const store = new DurableIntelligenceStore(durable());
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    let requested = '';
    const result = await dispatchObjective(
      os,
      async (input) => {
        requested = input.request;
        return { ok: true, runId: 'run-1' };
      },
      { missionId: mission.id, tenantId: 'tenant-a', objectiveId: 'write' },
    );

    expect(result.ok).toBe(true);
    expect(requested).toContain('Write the ledger');
    expect(requested).toContain('Acceptance criteria');
    const after = os.missions.get(mission.id, 'tenant-a');
    if (!after.ok) throw new Error(after.detail);
    expect(after.value.status).toBe('running');
    expect(after.value.objectives[0].state).toBe('running');
    expect(after.value.runIds).toContain('run-1');
    expect(os.missions.listRuns(mission.id)[0].runId).toBe('run-1');
  });

  it('refuses a completed objective without starting a run', async () => {
    const store = new DurableIntelligenceStore(durable());
    const os = buildOs(store);
    const created = os.createMission(draft(), { ownerId: 'tenant-a', tenantId: 'tenant-a' });
    if (!created.ok) throw new Error(created.detail);
    os.missions.beginObjective(created.value.id, 'tenant-a', 'write', { runId: 'r0', runtime: 'chat', correlationId: 'c0' });

    let called = false;
    const result = await dispatchObjective(
      os,
      async () => {
        called = true;
        return { ok: true, runId: 'run-2' };
      },
      { missionId: created.value.id, tenantId: 'tenant-a', objectiveId: 'write' },
    );
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });

  it('does not move the mission when the run cannot start', async () => {
    const store = new DurableIntelligenceStore(durable());
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    const result = await dispatchObjective(
      os,
      async () => ({ ok: false, code: 'compile_needs_clarification', detail: 'the request is vague' }),
      { missionId: mission.id, tenantId: 'tenant-a', objectiveId: 'write' },
    );
    expect(result.ok).toBe(false);
    const after = os.missions.get(mission.id, 'tenant-a');
    if (!after.ok) throw new Error(after.detail);
    expect(after.value.status).toBe('ready');
    expect(after.value.objectives[0].state).toBe('ready');
  });

  it('refuses another tenant’s mission', async () => {
    const store = new DurableIntelligenceStore(durable());
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    const result = await dispatchObjective(
      os,
      async () => ({ ok: true, runId: 'run-x' }),
      { missionId: mission.id, tenantId: 'tenant-b', objectiveId: 'write' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('tenant_scope_violation');
  });

  it('marks a mission for reconciliation when its run is gone', async () => {
    const store = new DurableIntelligenceStore(durable());
    const os = buildOs(store);
    const mission = createReadyMission(os, 'tenant-a');
    await dispatchObjective(os, async () => ({ ok: true, runId: 'run-9' }), {
      missionId: mission.id,
      tenantId: 'tenant-a',
      objectiveId: 'write',
    });

    const reconciled = reconcileMissions(os, 'tenant-a', () => false);
    expect(reconciled).toHaveLength(1);
    const after = os.missions.get(mission.id, 'tenant-a');
    if (!after.ok) throw new Error(after.detail);
    expect(after.value.status).toBe('requires_reconciliation');
  });
});
