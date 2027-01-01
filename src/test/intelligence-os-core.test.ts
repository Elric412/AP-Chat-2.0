import { describe, expect, it } from 'vitest';
import {
  BudgetAllocator,
  LocalStorageIntelligenceStore,
  MemoryIntelligenceStore,
  MissionEngine,
  budget,
  compileMission,
  missionEvidenceGate,
  objectiveReadiness,
  transitionMission,
  type EvidenceRecord,
  type KeyValueStorage,
  type Mission,
  type MissionDraft,
} from '@/intelligence-os';
import { createStepClock } from '@/intelligence-os/util';

function draft(overrides: Partial<MissionDraft> = {}): MissionDraft {
  return {
    title: 'Ship the ledger',
    desiredOutcome: 'The ledger is durable and verified',
    successConditions: [
      { description: 'A ledger file exists', kind: 'artifact', minimumEvidence: 'deterministic', mandatory: true },
      { description: 'Human review complete', kind: 'human_confirm', minimumEvidence: 'human', mandatory: false },
    ],
    objectives: [
      { key: 'design', title: 'Design the schema', acceptance: ['schema reviewed'] },
      { key: 'write', title: 'Write the ledger', dependsOn: ['design'], acceptance: ['file present'] },
    ],
    ...overrides,
  };
}

function evidence(overrides: Partial<EvidenceRecord>): EvidenceRecord {
  return {
    id: 'ev1',
    missionId: 'm1',
    objectiveId: null,
    actionId: null,
    kind: 'verification',
    trust: 'trusted',
    method: 'test',
    expected: 'x',
    observed: 'x',
    result: 'pass',
    strength: 'deterministic',
    conditionIds: [],
    at: 1,
    derivedFrom: [],
    ...overrides,
  };
}

describe('store', () => {
  it('round-trips a snapshot and keeps the event sequence monotonic', () => {
    const store = new MemoryIntelligenceStore();
    store.put('procedures', 'p1', {
      id: 'p1',
      name: 'p',
      version: 1,
      goalPattern: 'g',
      preconditions: [],
      applicability: [],
      steps: [],
      requiredCapabilities: [],
      expectedEffects: [],
      verification: [],
      failureModes: [],
      evidenceIds: [],
      confidence: 0.5,
      createdAt: 1,
      lastValidatedAt: 1,
      evaluations: [],
      status: 'candidate',
    });
    store.journal({ at: 1, kind: 'note', summary: 'a', missionId: null, correlationId: null, payload: {} });
    const snapshot = store.snapshot();
    const restored = new MemoryIntelligenceStore();
    restored.restore(snapshot);
    expect(restored.get('procedures', 'p1')?.name).toBe('p');
    expect(restored.events(10)).toHaveLength(1);
    const next = restored.journal({ at: 2, kind: 'note', summary: 'b', missionId: null, correlationId: null, payload: {} });
    expect(next.seq).toBe(2);
  });

  it('refuses a snapshot from an unknown schema version', () => {
    const store = new MemoryIntelligenceStore();
    expect(() => store.restore({ schemaVersion: 99, savedAt: 0, collections: {}, events: [] })).toThrow(/schema/);
  });

  it('discards a corrupt localStorage snapshot instead of starting broken', () => {
    const map = new Map<string, string>();
    const storage: KeyValueStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
    map.set('ap-intelligence-os/v1', '{not json');
    const store = new LocalStorageIntelligenceStore(storage);
    expect(store.size()).toBe(0);
    expect(map.has('ap-intelligence-os/v1')).toBe(false);
  });

  it('persists through localStorage on write', () => {
    const map = new Map<string, string>();
    const storage: KeyValueStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
    const store = new LocalStorageIntelligenceStore(storage);
    store.journal({ at: 1, kind: 'note', summary: 'persisted', missionId: null, correlationId: null, payload: {} });
    expect(map.get('ap-intelligence-os/v1')).toContain('persisted');
    const reloaded = new LocalStorageIntelligenceStore(storage);
    expect(reloaded.events(1)[0]?.summary).toBe('persisted');
  });
});

describe('budget allocator', () => {
  const make = () => new BudgetAllocator('root', budget({ tokens: 100, tool_calls: 10 }), () => `res_${Math.random()}`, () => 1);

  it('refuses a reservation larger than the pool', () => {
    const allocator = make();
    const result = allocator.reserve('root', { tokens: 101 });
    expect(result.ok).toBe(false);
  });

  it('prevents two siblings from over-committing one parent pool', () => {
    const allocator = make();
    expect(allocator.defineScope('a', 'root', budget({ tokens: 100, tool_calls: 10 })).ok).toBe(true);
    expect(allocator.defineScope('b', 'root', budget({ tokens: 100, tool_calls: 10 })).ok).toBe(true);
    expect(allocator.reserve('a', { tokens: 60 }).ok).toBe(true);
    expect(allocator.reserve('b', { tokens: 60 }).ok).toBe(false);
    expect(allocator.reserve('b', { tokens: 40 }).ok).toBe(true);
  });

  it('charges actual usage and returns the unused reservation', () => {
    const allocator = make();
    const reserved = allocator.reserve('root', { tokens: 50, tool_calls: 5 });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(allocator.available('root').tokens).toBe(50);
    const consumed = allocator.consume(reserved.reservation.id, { tokens: 20, tool_calls: 2 });
    expect(consumed.ok).toBe(true);
    expect(allocator.available('root').tokens).toBe(80);
    expect(allocator.available('root').tool_calls).toBe(8);
  });

  it('hydrates a persisted tree with the same ceilings', () => {
    const allocator = make();
    const result = allocator.reserve('root', { tokens: 30 });
    expect(result.ok).toBe(true);
    const snapshot = allocator.snapshot();
    const restored = BudgetAllocator.hydrate(snapshot, (prefix) => `${prefix}_1`, () => 1);
    expect(restored.available('root').tokens).toBe(70);
    expect(restored.snapshot().reservations).toHaveLength(1);
  });
});

describe('mission compiler', () => {
  it('compiles a valid draft into a ready mission with typed conditions', () => {
    const ports = createStepClock();
    const compiled = compileMission(draft(), ports, { ownerId: 'u1', tenantId: 't1' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.value.status).toBe('ready');
    expect(compiled.value.objectives[0]?.state).toBe('ready');
    expect(compiled.value.objectives[1]?.state).toBe('pending');
    expect(compiled.value.outcome.successConditions[0]?.id).toContain('cond_1');
  });

  it('refuses a dependency cycle with the cycle in the reason', () => {
    const ports = createStepClock();
    const compiled = compileMission(
      draft({
        objectives: [
          { key: 'a', title: 'A', dependsOn: ['b'], acceptance: ['x'] },
          { key: 'b', title: 'B', dependsOn: ['a'], acceptance: ['y'] },
        ],
      }),
      ports,
      { ownerId: 'u', tenantId: 't' },
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.detail).toContain('cycle');
  });

  it('refuses objectives with no acceptance criteria and duplicate work', () => {
    const ports = createStepClock();
    const noCriteria = compileMission(draft({ objectives: [{ key: 'a', title: 'A' }] }), ports, { ownerId: 'u', tenantId: 't' });
    expect(noCriteria.ok).toBe(false);
    const duplicate = compileMission(
      draft({
        objectives: [
          { key: 'a', title: 'Same work', acceptance: ['x'] },
          { key: 'b', title: 'Same work', acceptance: ['y'] },
        ],
      }),
      ports,
      { ownerId: 'u', tenantId: 't' },
    );
    expect(duplicate.ok).toBe(false);
  });

  it('requires approval before a mission with an authorization boundary becomes ready', () => {
    const ports = createStepClock();
    const compiled = compileMission(draft({ requiredApprovals: ['release'] }), ports, { ownerId: 'u', tenantId: 't' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    expect(compiled.value.status).toBe('awaiting_approval');
  });

  it('requires identity', () => {
    const ports = createStepClock();
    const result = compileMission(draft(), ports, { ownerId: '', tenantId: 't' });
    expect(result.ok).toBe(false);
  });
});

describe('mission state machine and evidence gate', () => {
  function mission(): Mission {
    const ports = createStepClock();
    const compiled = compileMission(draft(), ports, { ownerId: 'u', tenantId: 't' });
    if (!compiled.ok) throw new Error(compiled.detail);
    return compiled.value;
  }

  it('refuses an illegal status jump', () => {
    const result = transitionMission(mission(), 'completed', 10, 'skip everything');
    expect(result.ok).toBe(false);
  });

  it('allows ready -> running -> completed', () => {
    const started = transitionMission(mission(), 'running', 10, 'start');
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const done = transitionMission(started.value, 'completed', 11, 'done');
    expect(done.ok).toBe(true);
  });

  it('blocks completion when mandatory evidence is missing or too weak', () => {
    const base = mission();
    const mandatory = base.outcome.successConditions[0];
    if (!mandatory) throw new Error('missing condition');
    const weak = [evidence({ missionId: base.id, conditionIds: [mandatory.id], strength: 'observed' })];
    expect(missionEvidenceGate(base, weak).ok).toBe(false);
    const strong = [evidence({ missionId: base.id, conditionIds: [mandatory.id], strength: 'deterministic' })];
    const gate = missionEvidenceGate(base, strong);
    // Objectives are still unfinished, so completion is still refused.
    expect(gate.ok).toBe(false);
    expect(gate.reasons.join(' ')).toContain('objectives unfinished');
  });

  it('does not treat untrusted or failing evidence as support', () => {
    const base = mission();
    const mandatory = base.outcome.successConditions[0];
    if (!mandatory) throw new Error('missing condition');
    const untrusted = [evidence({ missionId: base.id, conditionIds: [mandatory.id], trust: 'untrusted' })];
    const failing = [evidence({ missionId: base.id, conditionIds: [mandatory.id], result: 'fail' })];
    expect(missionEvidenceGate(base, untrusted).missing).toContain(mandatory.id);
    expect(missionEvidenceGate(base, failing).missing).toContain(mandatory.id);
  });

  it('completes a mission only after objectives and evidence agree', () => {
    const store = new MemoryIntelligenceStore();
    const ports = createStepClock();
    const engine = new MissionEngine(store, ports);
    const created = engine.create(draft(), { ownerId: 'u', tenantId: 't' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const id = created.value.id;
    store.put('evidence', 'e1', evidence({ id: 'e1', missionId: id, objectiveId: 'design', strength: 'deterministic', observed: 'design done' }));
    store.put('evidence', 'e2', evidence({ id: 'e2', missionId: id, objectiveId: 'write', strength: 'deterministic', observed: 'write done' }));
    const first = engine.beginObjective(id, 't', 'design', { runId: 'r1', runtime: 'agent', correlationId: 'c1' });
    expect(first.ok).toBe(true);
    const doneDesign = engine.completeObjective(id, 't', 'design', ['e1']);
    expect(doneDesign.ok).toBe(true);
    const blocked = engine.completeObjective(id, 't', 'design', ['missing']);
    expect(blocked.ok).toBe(false);
    const write = engine.beginObjective(id, 't', 'write', { runId: 'r2', runtime: 'agent', correlationId: 'c2' });
    expect(write.ok).toBe(true);
    if (!write.ok) return;
    expect(objectiveReadiness(write.value).includes('write')).toBe(false);
    const doneWrite = engine.completeObjective(id, 't', 'write', ['e2']);
    expect(doneWrite.ok).toBe(true);
  });

  it('enforces tenant scope on reads', () => {
    const store = new MemoryIntelligenceStore();
    const engine = new MissionEngine(store, createStepClock());
    const created = engine.create(draft(), { ownerId: 'u', tenantId: 't1' });
    if (!created.ok) throw new Error(created.detail);
    const leaked = engine.get(created.value.id, 't2');
    expect(leaked.ok).toBe(false);
  });

  it('replans without changing the desired outcome and keeps finished objectives', () => {
    const engine = new MissionEngine(new MemoryIntelligenceStore(), createStepClock());
    const created = engine.create(draft(), { ownerId: 'u', tenantId: 't' });
    if (!created.ok) throw new Error(created.detail);
    const original = created.value.outcome.desiredOutcome;
    const replanned = engine.replan(
      created.value.id,
      't',
      [
        { ...created.value.objectives[0]!, state: 'succeeded' },
        { ...created.value.objectives[1]!, title: 'Write the ledger twice' },
      ],
      'new evidence',
    );
    expect(replanned.ok).toBe(true);
    if (!replanned.ok) return;
    expect(replanned.value.outcome.desiredOutcome).toBe(original);
    expect(replanned.value.planVersion).toBe(2);
    expect(replanned.value.objectives[0]?.state).toBe('succeeded');
  });

  it('marks unknown outcomes for reconciliation rather than failing silently', () => {
    const engine = new MissionEngine(new MemoryIntelligenceStore(), createStepClock());
    const created = engine.create(draft(), { ownerId: 'u', tenantId: 't' });
    if (!created.ok) throw new Error(created.detail);
    const running = engine.setStatus(created.value.id, 't', 'running', 'start');
    expect(running.ok).toBe(true);
    const reconciled = engine.markReconciliation(created.value.id, 't', 'worker crashed mid-write');
    expect(reconciled.ok).toBe(true);
    if (!reconciled.ok) return;
    expect(reconciled.value.status).toBe('requires_reconciliation');
  });
});
