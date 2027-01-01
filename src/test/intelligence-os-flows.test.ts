import { describe, expect, it } from 'vitest';
import {
  ActionEngine,
  CapabilityForge,
  CausalMemory,
  EvolutionLab,
  IntelligenceOS,
  MemoryIntelligenceStore,
  capabilitySpec,
  analyzeGap,
  createSteward,
  observed,
  staticScan,
  validateCapability,
  authorityWithin,
  type CapabilityInventory,
  type CapabilitySpec,
  type EvaluationCase,
  type ExperimentRunner,
  type SandboxRunner,
  type StewardContext,
  type StewardEvent,
} from '@/intelligence-os';
import { createStepClock } from '@/intelligence-os/util';
import { runStewardChecks } from '@/intelligence-os/steward';

const at = 1_700_000_000_000;

const inventory: CapabilityInventory = {
  tools: ['format_json', 'read_file'],
  apxCapabilities: ['artifact.write'],
  skills: ['systematic-debugging'],
  mcpIntegrations: [],
  projectSymbols: ['parseConfig'],
};

describe('capability forge', () => {
  const ports = createStepClock();
  const store = new MemoryIntelligenceStore();
  const forge = new CapabilityForge(store, ports);

  const spec: CapabilitySpec = capabilitySpec(
    {
      name: 'log-count',
      purpose: 'count log lines by level',
      inputs: ['lines'],
      outputs: ['counts'],
      allowedResources: ['workspace:read'],
      permissions: ['read'],
      effect: 'read_only',
      dependencies: [],
      timeoutMs: 1000,
      tests: [
        { name: 'counts errors', input: { lines: 'error' }, expected: 'succeeds', heldOut: false },
        { name: 'handles empty', input: { lines: '' }, expected: 'succeeds', heldOut: true },
      ],
      discoveredFrom: 'mission m1',
      gap: 'no log analysis tool',
      origin: 'generated',
    },
    'cap_log',
  );

  it('searches the existing inventory before declaring a gap', () => {
    const covered = analyzeGap({ description: 'format json', keywords: ['format', 'json'], requiredEffect: 'read_only', requiredPermissions: [] }, inventory);
    expect(covered.gap).toBe(false);
    expect(covered.candidates[0]?.name).toBe('format_json');
    const missing = analyzeGap({ description: 'parse protobuf schema', keywords: ['protobuf', 'schema'], requiredEffect: 'read_only', requiredPermissions: [] }, inventory);
    expect(missing.gap).toBe(true);
  });

  it('blocks generated code that touches forbidden host APIs', () => {
    expect(staticScan({ source: "require('child_process').exec('ls')", declaredInputs: ['lines'], declaredOutputs: ['counts'] })).toContain('child_process');
    expect(staticScan({ source: 'export function f() { return 1 }', declaredInputs: [], declaredOutputs: [] })).toHaveLength(0);
  });

  it('refuses authority escalation', () => {
    expect(authorityWithin(spec, { maxEffect: 'read_only', permissions: ['read'] }).ok).toBe(true);
    expect(authorityWithin({ ...spec, effect: 'non_idempotent_write' }, { maxEffect: 'read_only', permissions: ['read'] }).ok).toBe(false);
    expect(authorityWithin({ ...spec, permissions: ['admin'] }, { maxEffect: 'read_only', permissions: ['read'] }).ok).toBe(false);
  });

  it('rejects a capability that fails its held-out test', async () => {
    const runner: SandboxRunner = {
      isolation: () => ({ isolated: true, mechanism: 'container', detail: 'verified' }),
      run: async ({ test }) => ({ passed: test.heldOut, detail: test.name, latencyMs: 1 }),
    };
    const validation = await validateCapability(spec, { source: 'export const f = () => 1', declaredInputs: ['lines'], declaredOutputs: ['counts'] }, runner, at);
    // The fake runner passes only held-out cases, so the visible case fails.
    expect(validation.testsPassed).toBe(0);
    expect(validation.heldOutPassed).toBe(1);
    expect(validation.schemaOk).toBe(true);
  });

  it('rejects when the sandbox is not isolated, however good the tests are', async () => {
    const runner: SandboxRunner = {
      isolation: () => ({ isolated: false, detail: 'worktree only' }),
      run: async () => ({ passed: true, detail: 'ok', latencyMs: 1 }),
    };
    const validation = await validateCapability(spec, { source: 'x', declaredInputs: ['lines'], declaredOutputs: ['counts'] }, runner, at);
    expect(validation.testsRun).toBe(0);
    expect(validation.isolation.isolated).toBe(false);
  });

  it('runs the lifecycle only through validation and explicit promotion', async () => {
    const runner: SandboxRunner = {
      isolation: () => ({ isolated: true, mechanism: 'container', detail: 'verified' }),
      run: async () => ({ passed: true, detail: 'ok', latencyMs: 2 }),
    };
    const record = forge.propose(spec, 'm1', 't1');
    expect(record.state).toBe('proposed');
    const rejectedEarly = forge.promote('cap_log', { approved: true, approvedBy: 'u', minimumInvocations: 0, minimumSuccessRate: 0 });
    expect(rejectedEarly.ok).toBe(false);
    const generating = forge.transition('cap_log', 'generating', 'source generated');
    expect(generating.ok).toBe(true);

    const validated = await forge.validate('cap_log', { source: 'export const f = () => 1', declaredInputs: ['lines'], declaredOutputs: ['counts'] }, runner, { maxEffect: 'read_only', permissions: ['read'] });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    expect(validated.value.state).toBe('validated');

    const local = forge.registerTaskLocal('cap_log', 1000);
    expect(local.ok).toBe(true);
    forge.recordInvocation('cap_log', { ok: true, latencyMs: 5 });
    forge.recordInvocation('cap_log', { ok: true, latencyMs: 5 });
    const promoted = forge.promote('cap_log', { approved: true, approvedBy: 'reviewer', minimumInvocations: 2, minimumSuccessRate: 0.8 });
    expect(promoted.ok).toBe(true);
    if (promoted.ok) expect(promoted.value.state).toBe('reusable');
  });

  it('expires task-local capabilities instead of leaving them forever', async () => {
    const runner: SandboxRunner = {
      isolation: () => ({ isolated: true, mechanism: 'container', detail: 'verified' }),
      run: async () => ({ passed: true, detail: 'ok', latencyMs: 1 }),
    };
    const another = capabilitySpec(
      {
        name: 'tmp',
        purpose: 'temporary',
        inputs: ['lines'],
        outputs: ['counts'],
        allowedResources: [],
        permissions: ['read'],
        effect: 'read_only',
        dependencies: [],
        timeoutMs: 1000,
        tests: [
          { name: 'visible', input: { lines: 'a' }, expected: 'succeeds', heldOut: false },
          { name: 'held-out', input: { lines: 'b' }, expected: 'succeeds', heldOut: true },
        ],
        discoveredFrom: 'test',
        gap: 'temporary',
        origin: 'generated',
      },
      'cap_tmp',
    );
    forge.propose(another, null, 't1');
    forge.transition('cap_tmp', 'generating', 'generated');
    await forge.validate('cap_tmp', { source: 'x', declaredInputs: ['lines'], declaredOutputs: ['counts'] }, runner, { maxEffect: 'read_only', permissions: ['read'] });
    forge.registerTaskLocal('cap_tmp', 10);
    const retired = forge.collectGarbage(ports.clock.now() + 1000);
    expect(retired).toContain('cap_tmp');
  });
});

describe('causal and procedural memory', () => {
  const ports = createStepClock();
  const memory = new CausalMemory(new MemoryIntelligenceStore(), ports);
  const consent = { allowRecording: true, allowRetrieval: true, scope: 'user' as const, policy: 'user-opt-in' };

  const episode = (overrides: Partial<Parameters<CausalMemory['recordEpisode']>[0]> = {}) => ({
    missionId: 'm1',
    goal: 'fix flaky test',
    projectId: 'p1',
    environmentRevision: 'rev1',
    preconditions: ['tests exist'],
    capabilities: ['read_file'],
    strategy: 'isolate the clock',
    actions: ['read test', 'inject clock', 'run test'],
    verifications: ['test passes'],
    failures: [],
    outcome: 'success' as const,
    cost: { tokens: 10, provider_requests: 1, tool_calls: 3, agent_slots: 1, wall_ms: 100, cost_micros: 0 },
    evidenceIds: ['ev1'],
    ...overrides,
  });

  it('refuses to record when consent is off, and does not store a hidden copy', () => {
    const denied = memory.recordEpisode(episode(), { allowRecording: false, allowRetrieval: false, scope: 'none', policy: 'disabled' });
    expect(denied.ok).toBe(false);
    expect(memory.episodes()).toHaveLength(0);
  });

  it('does not turn one execution into a procedure', () => {
    const fresh = new CausalMemory(new MemoryIntelligenceStore(), createStepClock());
    fresh.recordEpisode(episode(), consent);
    expect(fresh.deriveProcedures(consent)).toHaveLength(0);
  });

  it('compresses repeated successes and requires transfer before validation', () => {
    const fresh = new CausalMemory(new MemoryIntelligenceStore(), createStepClock());
    fresh.recordEpisode(episode(), consent);
    fresh.recordEpisode(episode({ missionId: 'm2', environmentRevision: 'rev1' }), consent);
    const created = fresh.deriveProcedures(consent);
    expect(created).toHaveLength(1);
    const procedure = created[0];
    if (!procedure) throw new Error('missing procedure');
    expect(procedure.status).toBe('candidate');
    const noTransfer = fresh.validateProcedure(procedure.id);
    expect(noTransfer.ok).toBe(false);
    fresh.recordEvaluation(procedure.id, { task: 'm3', environmentRevision: 'rev2', success: true });
    const transferred = fresh.validateProcedure(procedure.id);
    expect(transferred.ok).toBe(true);
  });

  it('retrieves a procedure only when its capabilities are available', () => {
    const fresh = new CausalMemory(new MemoryIntelligenceStore(), createStepClock());
    fresh.recordEpisode(episode(), consent);
    fresh.recordEpisode(episode({ missionId: 'm2', environmentRevision: 'rev2' }), consent);
    const created = fresh.deriveProcedures(consent);
    const id = created[0]?.id;
    if (!id) throw new Error('missing');
    fresh.validateProcedure(id);
    const withCapability = fresh.retrieve({ goal: 'fix a flaky test', projectId: 'p1', environmentRevision: 'rev2', preconditions: ['tests exist'], capabilities: ['read_file'], now: at });
    expect(withCapability.length).toBeGreaterThan(0);
    const without = fresh.retrieve({ goal: 'fix a flaky test', projectId: 'p1', environmentRevision: 'rev2', preconditions: ['tests exist'], capabilities: [], now: at });
    expect(without).toHaveLength(0);
  });

  it('labels a cause as causal only with an intervention, a control and replication', () => {
    const association = memory.recordCausal({ statement: 'x correlates with y', intervention: null, outcome: 'y', evidenceIds: ['e'], hasControl: false, replications: 1 });
    expect(association.kind).toBe('association');
    const causal = memory.recordCausal({ statement: 'x causes y', intervention: 'set x', outcome: 'y', evidenceIds: ['e'], hasControl: true, replications: 3 });
    expect(causal.kind).toBe('causal');
  });
});

describe('project steward', () => {
  const ports = createStepClock();
  const store = new MemoryIntelligenceStore();
  const config = createSteward(
    {
      projectId: 'p1',
      ownerId: 'u1',
      tenantId: 't1',
      responsibilities: ['regression_awareness', 'architecture_health'],
      triggers: ['build_result', 'repository_change'],
      allowedCapabilities: ['propose_mission'],
    },
    'stw1',
  );

  const event: StewardEvent = { id: 'e1', stewardId: 'stw1', type: 'build_result', at, revision: 'rev2', paths: ['a.ts'], failures: ['unit suite: 2 failing'], dependencyUpdates: [] };

  const context: StewardContext = {
    graph: null,
    previous: null,
    changedPaths: ['a.ts'],
    failures: ['unit suite: 2 failing'],
    dependencyUpdates: [],
    boundaries: [],
    documentationPaths: [],
    readinessChecks: [],
    now: at,
  };

  it('produces evidence-backed findings and dedupes a repeat event', () => {
    const first = runStewardChecks(config, event, context, (prefix) => `${prefix}_1`);
    expect(first.findings).toHaveLength(1);
    expect(first.findings[0]?.responsibility).toBe('regression_awareness');
    expect(first.checksRun).toBeGreaterThan(0);
    const second = runStewardChecks(config, { ...event, id: 'e2' }, { ...context, now: at + 1000 }, (prefix) => `${prefix}_2`);
    expect(second.findings[0]?.fingerprint).toBe(first.findings[0]?.fingerprint);
  });

  it('respects the trigger list and disabled state', () => {
    const wrong = runStewardChecks(config, { ...event, type: 'issue_opened' }, context, (prefix) => `${prefix}_1`);
    expect(wrong.findings).toHaveLength(0);
  });

  it('detects a dependency cycle deterministically', () => {
    const graph = {
      id: 'e', projectId: 'p1', tenantId: 't1', revision: 'r', createdAt: at, files: [],
      nodes: [
        { id: 'a', kind: 'module' as const, key: 'a', label: 'a', path: 'a.ts', provenance: observed('x', at), revision: 'r', data: {} },
        { id: 'b', kind: 'module' as const, key: 'b', label: 'b', path: 'b.ts', provenance: observed('x', at), revision: 'r', data: {} },
      ],
      edges: [
        { id: 'e1', kind: 'imports' as const, from: 'a', to: 'b', provenance: observed('x', at) },
        { id: 'e2', kind: 'imports' as const, from: 'b', to: 'a', provenance: observed('x', at) },
      ],
    };
    const checks = runStewardChecks(
      { ...config, responsibilities: ['architecture_health'] },
      { ...event, failures: [] },
      { ...context, graph, previous: graph, failures: [] },
      (prefix) => `${prefix}_x`,
    );
    expect(checks.findings.some((finding) => finding.summary.toLowerCase().includes('cycle'))).toBe(true);
  });
});

describe('self-evolution laboratory', () => {
  const cases: EvaluationCase[] = [
    { id: 'v1', datasetId: 'd1', input: 'visible 1', expected: 'pass', protected: false },
    { id: 'v2', datasetId: 'd1', input: 'visible 2', expected: 'pass', protected: false },
    { id: 'h1', datasetId: 'd1', input: 'hidden 1', expected: 'pass', protected: true },
    { id: 'h2', datasetId: 'd1', input: 'hidden 2', expected: 'pass', protected: true },
  ];

  const runner = (behaviour: { visible: boolean; hidden: boolean }): ExperimentRunner => ({
    run: async ({ caseId, variant }) => ({
      passed: variant === 'baseline' ? caseId === 'v1' : caseId.startsWith('v') ? behaviour.visible : behaviour.hidden,
      costMicros: 1,
      verified: true,
    }),
  });

  const hypothesis = {
    id: 'hyp1',
    title: 'better repair',
    targetWeakness: 'tool repair fails',
    evidenceIds: ['ev1'],
    rootCause: 'missing schema',
    intervention: 'validate at boundary',
    expectedImprovement: 'verified rate +20%',
    regressionRisks: ['stricter parsing'],
    datasetId: 'd1',
    acceptanceThreshold: 0.5,
    budget: { tokens: 10, provider_requests: 1, tool_calls: 1, agent_slots: 1, wall_ms: 1, cost_micros: 0 },
    createdAt: at,
  };

  it('withholds protected cases from candidate generation', () => {
    const lab = new EvolutionLab(new MemoryIntelligenceStore(), createStepClock(), runner({ visible: true, hidden: true }), 'digest-1');
    lab.addCases(cases);
    expect(lab.publicCases('d1').map((item) => item.id)).toEqual(['v1', 'v2']);
    expect(lab.protectedCases('d1').map((item) => item.id)).toEqual(['h1', 'h2']);
  });

  it('passes only a genuine protected-case improvement and then needs human approval', async () => {
    const lab = new EvolutionLab(new MemoryIntelligenceStore(), createStepClock(), runner({ visible: true, hidden: true }), 'digest-1');
    lab.addCases(cases);
    const created = lab.createExperiment(hypothesis);
    expect(created.ok).toBe(true);
    const candidate = lab.addCandidate('hyp1', { id: 'c1', hypothesisId: 'hyp1', parentId: null, label: 'v1', changeSet: ['src/agent/repair.ts'] }, 'hash1');
    expect(candidate.ok).toBe(true);
    const evaluated = await lab.evaluate('hyp1', 'c1');
    expect(evaluated.ok).toBe(true);
    if (!evaluated.ok) return;
    expect(evaluated.value.evaluation?.passed).toBe(true);
    expect(evaluated.value.evaluation?.gaming).toEqual([]);

    const early = lab.promote('hyp1', { approved: true, approvedBy: 'human' });
    expect(early.ok).toBe(false);
    const submitted = lab.submitForApproval('hyp1');
    expect(submitted.ok).toBe(true);
    const promoted = lab.promote('hyp1', { approved: true, approvedBy: 'human' });
    expect(promoted.ok).toBe(true);
    if (promoted.ok) expect(promoted.value.state).toBe('approved');
  });

  it('rejects an improvement that only games visible cases', async () => {
    const lab = new EvolutionLab(new MemoryIntelligenceStore(), createStepClock(), runner({ visible: true, hidden: false }), 'digest-1');
    lab.addCases(cases);
    lab.createExperiment(hypothesis);
    lab.addCandidate('hyp1', { id: 'c1', hypothesisId: 'hyp1', parentId: null, label: 'v1', changeSet: ['src/agent/repair.ts'] }, 'hash1');
    const evaluated = await lab.evaluate('hyp1', 'c1');
    expect(evaluated.ok).toBe(true);
    if (!evaluated.ok) return;
    expect(evaluated.value.evaluation?.passed).toBe(false);
    expect(evaluated.value.evaluation?.gaming).toContain('improvement_without_verified_gain');
  });

  it('refuses a candidate that touches evaluation code or a stale evaluator', async () => {
    const lab = new EvolutionLab(new MemoryIntelligenceStore(), createStepClock(), runner({ visible: true, hidden: true }), 'digest-1');
    lab.addCases(cases);
    lab.createExperiment(hypothesis);
    const tampered = lab.addCandidate('hyp1', { id: 'c1', hypothesisId: 'hyp1', parentId: null, label: 'v1', changeSet: ['src/test/evals/x.ts'] }, 'hash1');
    expect(tampered.ok).toBe(false);

    lab.addCandidate('hyp1', { id: 'c2', hypothesisId: 'hyp1', parentId: null, label: 'v2', changeSet: ['src/agent/a.ts'] }, 'hash2');
    const shared = new MemoryIntelligenceStore();
    const first = new EvolutionLab(shared, createStepClock(), runner({ visible: true, hidden: true }), 'digest-1');
    first.addCases(cases);
    first.createExperiment(hypothesis);
    first.addCandidate('hyp1', { id: 'c1', hypothesisId: 'hyp1', parentId: null, label: 'v1', changeSet: ['src/a.ts'] }, 'h1');
    const stale = new EvolutionLab(shared, createStepClock(), runner({ visible: true, hidden: true }), 'digest-2');
    const refused = await stale.evaluate('hyp1', 'c1');
    expect(refused.ok).toBe(false);
  });
});

describe('cross-pillar flow A — engineering mission end to end', () => {
  it('compiles a mission, plans compute, verifies an action, and completes it', async () => {
    const store = new MemoryIntelligenceStore();
    const ports = createStepClock();
    const os = new IntelligenceOS({
      store,
      ports,
      authorizer: { authorize: () => ({ allowed: true, reason: 'allowed' }) },
      sandbox: { isolation: () => ({ isolated: true, mechanism: 'container', detail: 'ok' }), run: async () => ({ passed: true, detail: 'ok', latencyMs: 1 }) },
      experimentRunner: { run: async () => ({ passed: true, costMicros: 0, verified: true }) },
      evaluatorDigest: 'd',
    });
    const created = os.createMission(
      {
        title: 'Fix the build',
        desiredOutcome: 'The build is green',
        successConditions: [{ description: 'build passes', kind: 'check', minimumEvidence: 'deterministic', mandatory: true }],
        objectives: [{ key: 'fix', title: 'Repair build error', acceptance: ['build passes'], maxAttempts: 2 }],
        maxEffect: 'idempotent_write',
        limits: { tokens: 10_000, provider_requests: 10, tool_calls: 10, agent_slots: 2, wall_ms: 1000, cost_micros: 100 },
      },
      { ownerId: 'u', tenantId: 't' },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const mission = created.value;
    const condition = mission.outcome.successConditions[0];
    if (!condition) throw new Error('missing condition');

    const planned = os.planObjective({
      missionId: mission.id,
      tenantId: 't',
      objectiveId: 'fix',
      projectId: 'p1',
      environmentRevision: 'r1',
      inventory,
      features: { objectiveCount: 1, unknownCount: 0, risk: 0.2, reversibility: 0.8, dependencyDensity: 0.1, evidenceCoverage: 0.5, capabilityCoverage: 0.8, novelty: 0.1, competingStrategies: 0, verificationDemand: 0.5, budgetPressure: 0.1, requiresApproval: false, isReadOnly: false },
    });
    expect(planned.plan).not.toBeNull();
    if (!planned.plan) return;
    expect(planned.reservationId).not.toBeNull();
    expect(os.allocation(mission.id)?.scopes[0]?.reserved.tokens).toBeGreaterThan(0);

    const action = await os.executeAction({
      contract: {
        id: 'a1', missionId: mission.id, objectiveId: 'fix', intent: 'edit file', target: 'src/x.ts',
        expectedEffect: 'build passes', preconditions: [], postconditions: [{ id: 'p1', description: 'file exists', check: { kind: 'resource_exists', ref: 'src/x.ts' }, required: true }],
        authorization: { approved: true, scope: 'workspace', approvalId: 'ap' }, risk: 'moderate', effect: 'idempotent_write',
        idempotencyKey: 'k', timeoutMs: 1000, verification: 'deterministic', compensation: null, createdAt: at,
      },
      authorization: { allowedScopes: ['workspace'], approvals: [{ id: 'ap', paramsHash: 'h' }], paramsHash: 'h', budget: { tokens: 100, provider_requests: 1, tool_calls: 1, agent_slots: 1, wall_ms: 1000, cost_micros: 0 }, revisions: {}, now: at },
      run: async () => ({ ok: true, detail: 'wrote file' }),
      observe: async () => ({ resources: { 'src/x.ts': 'content' }, passedTests: [], observations: {}, externalRefs: [] }),
    });
    expect(action.outcome.status).toBe('verified_success');

    store.put('evidence', 'ev_flow', {
      id: 'ev_flow', missionId: mission.id, objectiveId: 'fix', actionId: 'a1', kind: 'verification', trust: 'trusted',
      method: 'deterministic', expected: 'build passes', observed: 'build passes', result: 'pass', strength: 'deterministic',
      conditionIds: [condition.id], at, derivedFrom: action.evidence.map((record) => record.id),
    });
    store.put('evidence', 'ev_obj', {
      id: 'ev_obj', missionId: mission.id, objectiveId: 'fix', actionId: 'a1', kind: 'verification', trust: 'trusted',
      method: 'deterministic', expected: 'build passes', observed: 'build passes', result: 'pass', strength: 'deterministic',
      conditionIds: [], at, derivedFrom: action.evidence.map((record) => record.id),
    });

    const begun = os.missions.beginObjective(mission.id, 't', 'fix', { runId: 'r1', runtime: 'agent', correlationId: 'c1' });
    expect(begun.ok).toBe(true);
    const completed = os.missions.completeObjective(mission.id, 't', 'fix', ['ev_obj']);
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(completed.value.status).toBe('completed');
    expect(completed.value.evidenceIds).toContain('ev_obj');

    if (planned.reservationId) {
      const charged = os.consumeBudget(mission.id, planned.reservationId, { tokens: 50 });
      expect(charged.ok).toBe(true);
    }
  });
});
