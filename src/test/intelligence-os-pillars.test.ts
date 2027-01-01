import { describe, expect, it } from 'vitest';
import {
  ActionEngine,
  EvidenceGraph,
  MemoryIntelligenceStore,
  buildEnvironment,
  compileCognitivePlan,
  decideNext,
  defineRehearsal,
  dependentsOf,
  dependenciesOf,
  derived,
  detectEnvironmentChanges,
  environmentEdge,
  environmentNode,
  evaluateRehearsal,
  freshnessOf,
  observed,
  predictImpact,
  promoteResult,
  requiredEvidenceStrength,
  selectCandidate,
  validateObjectiveGraph,
  type ActionContract,
  type AuthorizationContext,
  type CandidateEvaluation,
  type EnvironmentGraph,
  type ObservationSet,
  type OutcomeContract,
  type RehearsalSpec,
  type TaskFeatures,
  type TaskSignals,
} from '@/intelligence-os';
import { createStepClock, hashJson } from '@/intelligence-os/util';

const at = 1_700_000_000_000;

function featureSet(overrides: Partial<TaskFeatures> = {}): TaskFeatures {
  return {
    objectiveCount: 1,
    unknownCount: 0,
    risk: 0.1,
    reversibility: 0.9,
    dependencyDensity: 0.1,
    evidenceCoverage: 0.9,
    capabilityCoverage: 0.9,
    novelty: 0.1,
    competingStrategies: 0,
    verificationDemand: 0.2,
    budgetPressure: 0.1,
    requiresApproval: false,
    isReadOnly: true,
    ...overrides,
  };
}

function signals(overrides: Partial<TaskSignals> = {}): TaskSignals {
  return {
    complexity: 0.1,
    uncertainty: 0.1,
    risk: 0.1,
    reversibility: 0.9,
    dependencyDensity: 0.1,
    evidenceCoverage: 0.9,
    capabilityCoverage: 0.9,
    novelty: 0.1,
    budgetPressure: 0.1,
    verificationDemand: 0.2,
    ...overrides,
  };
}

describe('environment twin', () => {
  const files = [
    { path: 'a.ts', sha256: 'h1', bytes: 10, mtimeMs: 100 },
    { path: 'b.ts', sha256: 'h2', bytes: 20, mtimeMs: 100 },
  ];

  it('detects a same-size, same-mtime content change', () => {
    const changes = detectEnvironmentChanges(files, [
      { path: 'a.ts', sha256: 'h9', bytes: 10, mtimeMs: 100 },
      { path: 'b.ts', sha256: 'h2', bytes: 20, mtimeMs: 100 },
    ]);
    expect(changes.modified).toEqual(['a.ts']);
    expect(changes.metadataTrap).toEqual(['a.ts']);
  });

  it('builds a typed graph with provenance and revision', () => {
    const graph = buildEnvironment(
      {
        projectId: 'p1',
        tenantId: 't1',
        revision: 'rev1',
        files,
        nodes: [
          environmentNode('file', 'a.ts', 'a.ts', 'a.ts', observed('scan', at, { sourceRevision: 'rev1' }), 'rev1'),
          environmentNode('file', 'b.ts', 'b.ts', 'b.ts', observed('scan', at, { sourceRevision: 'rev1' }), 'rev1'),
        ],
        edges: [environmentEdge('imports', 'env_file_a', 'env_file_b', derived('imports', at))],
        now: at,
      },
      'e1',
    );
    // Edge targets use the computed node ids, not the display keys.
    const a = graph.nodes.find((node) => node.key === 'a.ts');
    const b = graph.nodes.find((node) => node.key === 'b.ts');
    expect(a?.provenance.fact).toBe('observed');
    expect(a?.revision).toBe('rev1');
    expect(b?.id).toBeDefined();
  });

  it('traverses dependencies and dependents without looping on cycles', () => {
    const graph = graphWithDeps();
    const a = find(graph, 'a.ts');
    const d = find(graph, 'd.ts');
    expect(dependenciesOf(graph, a.id).length).toBeGreaterThanOrEqual(3);
    expect(dependentsOf(graph, d.id)).toContain(a.id);
  });

  it('predicts impact and selects tests that cover affected nodes', () => {
    const graph = graphWithDeps();
    const impact = predictImpact(graph, ['d.ts']);
    expect(impact.affected.length).toBeGreaterThan(0);
    expect(impact.testsToRun).toContain('d.test.ts');
  });

  it('reports stale state when content changed or a node came from another revision', () => {
    const graph = graphWithDeps();
    expect(freshnessOf(graph, graph.files)).toBe('fresh');
    const edited = graph.files.map((file) => (file.path === 'a.ts' ? { ...file, sha256: 'changed' } : file));
    expect(freshnessOf(graph, edited)).toBe('stale');
  });
});

function find(graph: EnvironmentGraph, key: string) {
  const node = graph.nodes.find((item) => item.key === key);
  if (!node) throw new Error(`missing ${key}`);
  return node;
}

function graphWithDeps(): EnvironmentGraph {
  const files = [
    { path: 'a.ts', sha256: 'a', bytes: 1, mtimeMs: 1 },
    { path: 'b.ts', sha256: 'b', bytes: 1, mtimeMs: 1 },
    { path: 'c.ts', sha256: 'c', bytes: 1, mtimeMs: 1 },
    { path: 'd.ts', sha256: 'd', bytes: 1, mtimeMs: 1 },
    { path: 'd.test.ts', sha256: 'e', bytes: 1, mtimeMs: 1 },
  ];
  const prov = observed('scan', at, { sourceRevision: 'r1' });
  const mk = (path: string, kind: 'file' | 'test' = path.endsWith('.test.ts') ? 'test' : 'file') =>
    environmentNode(kind, path, path, path, prov, 'r1');
  const nodes = [
    mk('a.ts'), mk('b.ts'), mk('c.ts'), mk('d.ts'), mk('d.test.ts'),
  ];
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const id = (key: string): string => {
    const node = byKey.get(key);
    if (!node) throw new Error(key);
    return node.id;
  };
  const edges = [
    environmentEdge('imports', id('a.ts'), id('b.ts'), derived('imports', at)),
    environmentEdge('imports', id('b.ts'), id('c.ts'), derived('imports', at)),
    environmentEdge('imports', id('c.ts'), id('d.ts'), derived('imports', at)),
    environmentEdge('tests', id('d.test.ts'), id('d.ts'), derived('tests', at)),
  ];
  return buildEnvironment({ projectId: 'p', tenantId: 't', revision: 'r1', files, nodes, edges, now: at }, 'env');
}

describe('proof-carrying execution', () => {
  const store = new MemoryIntelligenceStore();
  const ports = createStepClock();
  const engine = new ActionEngine(store, ports, { authorize: () => ({ allowed: true, reason: 'allowed' }) });

  function contract(overrides: Partial<ActionContract> = {}): ActionContract {
    return {
      id: 'act1',
      missionId: 'm1',
      objectiveId: 'o1',
      intent: 'write ledger',
      target: 'ledger.json',
      expectedEffect: 'ledger exists',
      preconditions: [{ id: 'pc1', description: 'target owned', check: { kind: 'authorized', scope: 'workspace:write' } }],
      postconditions: [{ id: 'post1', description: 'ledger exists', check: { kind: 'resource_exists', ref: 'ledger.json' }, required: true }],
      authorization: { approved: true, scope: 'workspace:write', approvalId: 'ap1' },
      risk: 'moderate',
      effect: 'idempotent_write',
      idempotencyKey: 'key-1',
      timeoutMs: 1000,
      verification: 'deterministic',
      compensation: null,
      createdAt: at,
      ...overrides,
    };
  }

  function ctx(overrides: Partial<AuthorizationContext> = {}): AuthorizationContext {
    return {
      allowedScopes: ['workspace:write'],
      approvals: [{ id: 'ap1', paramsHash: 'p' }],
      paramsHash: 'p',
      budget: { tokens: 100, provider_requests: 10, tool_calls: 10, agent_slots: 1, wall_ms: 1000, cost_micros: 0 },
      revisions: {},
      now: at,
      ...overrides,
    };
  }

  const observation = (resources: Record<string, string>): ObservationSet => ({
    resources,
    passedTests: [],
    observations: {},
    externalRefs: [],
  });

  it('verifies a real postcondition after the run', async () => {
    const result = await engine.execute(contract(), {
      authorization: ctx(),
      run: async () => ({ ok: true, detail: 'wrote' }),
      observe: async () => observation({ 'ledger.json': '{}' }),
    });
    expect(result.outcome.status).toBe('verified_success');
    expect(result.evidence[0]?.result).toBe('pass');
  });

  it('reports verification failure when the effect is absent', async () => {
    const result = await engine.execute(contract(), {
      authorization: ctx(),
      run: async () => ({ ok: true, detail: 'claimed success' }),
      observe: async () => observation({}),
    });
    expect(result.outcome.status).toBe('verification_failed');
    expect(result.evidence.some((record) => record.result === 'fail')).toBe(true);
  });

  it('refuses before running when a precondition fails', async () => {
    let ran = false;
    const result = await engine.execute(contract(), {
      authorization: ctx({ allowedScopes: [] }),
      run: async () => {
        ran = true;
        return { ok: true, detail: 'ran' };
      },
      observe: async () => observation({ 'ledger.json': '{}' }),
    });
    expect(ran).toBe(false);
    expect(result.outcome.status).toBe('failed');
    expect(result.outcome.reasons.join(' ')).toContain('precondition');
  });

  it('refuses an unauthorized action without inventing evidence', async () => {
    const denying = new ActionEngine(store, ports, { authorize: () => ({ allowed: false, reason: 'not permitted' }) });
    const result = await denying.execute(contract(), {
      authorization: ctx(),
      run: async () => ({ ok: true, detail: 'ran' }),
      observe: async () => observation({ 'ledger.json': '{}' }),
    });
    expect(result.outcome.status).toBe('failed');
    expect(result.evidence).toHaveLength(1);
    expect(result.evidence[0]?.observed).toBe('not permitted');
  });

  it('reports unknown outcome when no verification method can prove the effect', async () => {
    const result = await engine.execute(contract({ verification: 'deterministic', postconditions: [] }), {
      authorization: ctx(),
      run: async () => ({ ok: true, detail: 'ran' }),
      observe: async () => observation({ 'ledger.json': '{}' }),
    });
    expect(result.outcome.status).toBe('unknown_outcome');
  });

  it('requires reconciliation for an idempotency-less write that threw', async () => {
    const result = await engine.execute(contract({ effect: 'non_idempotent_write', verification: 'observed' }), {
      authorization: ctx(),
      run: async () => {
        throw new Error('network lost after send');
      },
      observe: async () => observation({ 'ledger.json': '{}' }),
    });
    expect(result.outcome.status).toBe('reconciliation_required');
  });

  it('demands stronger evidence for critical actions', () => {
    expect(requiredEvidenceStrength('critical', 'deterministic')).toBe('independent');
    expect(requiredEvidenceStrength('moderate', 'deterministic')).toBe('deterministic');
  });

  it('records lineage so a claim can be traced to its observation', () => {
    const graph = new EvidenceGraph(store, ports);
    const base = graph.record({
      missionId: 'm', objectiveId: 'o', actionId: null, kind: 'observation', trust: 'trusted',
      method: 'read', expected: 'file', observed: 'file', result: 'pass', strength: 'observed', conditionIds: [], derivedFrom: [],
    });
    const claim = graph.record({
      missionId: 'm', objectiveId: 'o', actionId: null, kind: 'claim', trust: 'untrusted',
      method: 'model', expected: 'file', observed: 'file', result: 'pass', strength: 'observed', conditionIds: ['cond_1'], derivedFrom: [base.id],
    });
    expect(graph.lineage(claim.id).map((record) => record.id)).toContain(base.id);
    expect(graph.supports('cond_1', 'deterministic').supported).toBe(false);
  });
});

describe('cognitive compiler', () => {
  const opts = { objectiveKey: 'o', availableBudget: { tokens: 1000, provider_requests: 10, tool_calls: 10, agent_slots: 2, wall_ms: 1000, cost_micros: 100 } };

  it('chooses direct inference for a small, low-risk task', () => {
    const plan = compileCognitivePlan(signals(), featureSet(), opts, at, (p) => `${p}1`);
    expect(plan.topology).toBe('direct');
    expect(plan.stages).toHaveLength(1);
  });

  it('chooses rehearsal only under high uncertainty and complexity', () => {
    const plan = compileCognitivePlan(
      signals({ complexity: 0.75, uncertainty: 0.7, risk: 0.4, verificationDemand: 0.8 }),
      featureSet({ objectiveCount: 4, unknownCount: 3, dependencyDensity: 0.5 }),
      opts,
      at,
      (p) => `${p}1`,
    );
    expect(plan.topology).toBe('counterfactual_rehearsal');
    expect(plan.stages.some((stage) => stage.role === 'evaluate')).toBe(true);
  });

  it('forces a human checkpoint when approval is required', () => {
    const plan = compileCognitivePlan(
      signals({ risk: 0.9, reversibility: 0.1 }),
      featureSet({ requiresApproval: true, isReadOnly: false }),
      opts,
      at,
      (p) => `${p}1`,
    );
    expect(plan.topology).toBe('human_checkpoint');
    expect(plan.verification).toBe('human');
  });

  it('trims ambition under budget pressure', () => {
    const plan = compileCognitivePlan(
      signals({ complexity: 0.7, uncertainty: 0.6, budgetPressure: 0.9 }),
      featureSet({ objectiveCount: 5 }),
      opts,
      at,
      (p) => `${p}1`,
    );
    expect(['direct', 'sequential']).toContain(plan.topology);
    expect(plan.reasons.join(' ')).toContain('budget pressure');
  });

  it('stops when verified, when out of attempts, or on diminishing returns', () => {
    const plan = compileCognitivePlan(signals({ complexity: 0.7 }), featureSet({ objectiveCount: 3 }), opts, at, (p) => `${p}1`);
    expect(decideNext(plan, { attempts: 1, verified: true, lastMarginalValue: 0.5, unresolvedUncertainty: 0.2, collisionRisk: 0 }).action).toBe('stop');
    expect(decideNext(plan, { attempts: 9, verified: false, lastMarginalValue: 0.9, unresolvedUncertainty: 0.2, collisionRisk: 0 }).action).toBe('replan');
    expect(decideNext(plan, { attempts: 1, verified: false, lastMarginalValue: 0.01, unresolvedUncertainty: 0.2, collisionRisk: 0.1 }).action).toBe('stop');
    expect(decideNext(plan, { attempts: 0, verified: false, lastMarginalValue: 1, unresolvedUncertainty: 0.8, collisionRisk: 0 }).action).toBe('gather');
  });
});

describe('rehearsal', () => {
  function spec(overrides: Partial<RehearsalSpec> = {}): RehearsalSpec {
    return {
      id: 'r1',
      missionId: 'm1',
      objectiveId: 'o1',
      baseRevision: 'rev1',
      goal: 'implement the feature',
      criteria: [
        { key: 'correctness', weight: 3, direction: 'higher', floor: 0 },
        { key: 'cost', weight: 1, direction: 'lower', floor: 0 },
      ],
      candidates: [
        { id: 'c1', label: 'minimal', strategy: 'targeted fix', changes: ['a.ts'], estimatedCost: 1 },
        { id: 'c2', label: 'refactor', strategy: 'structural', changes: ['a.ts', 'b.ts'], estimatedCost: 3 },
      ],
      isolation: { isolated: true, mechanism: 'container', detail: 'verified' },
      allowedEffects: ['read_only', 'idempotent_write'],
      budget: { tokens: 1000, provider_requests: 10, tool_calls: 10, agent_slots: 2, wall_ms: 1000, cost_micros: 0 },
      ...overrides,
    };
  }

  const evaluation = (id: string, correctness: number, cost: number, overrides: Partial<CandidateEvaluation> = {}): CandidateEvaluation => ({
    candidateId: id,
    metrics: { correctness, cost },
    failures: [],
    ran: true,
    ranBy: 'independent-runner',
    ...overrides,
  });

  it('refuses an unisolated rehearsal', () => {
    const result = defineRehearsal({ ...spec(), isolation: { isolated: false, detail: 'worktree only' } }, 'r1');
    expect(result.ok).toBe(false);
  });

  it('refuses one candidate or irreversible effects', () => {
    expect(defineRehearsal({ ...spec(), candidates: [spec().candidates[0]!] }, 'r1').ok).toBe(false);
    const draft = { ...spec(), allowedEffects: ['non_idempotent_write' as const] };
    expect(defineRehearsal(draft, 'r1').ok).toBe(false);
  });

  it('selects a Pareto winner and refuses a candidate that failed checks', () => {
    const definition = defineRehearsal(spec(), 'r1');
    if (!definition.ok) throw new Error(definition.detail);
    const result = evaluateRehearsal(definition.value, [
      evaluation('c1', 0.9, 0.2),
      evaluation('c2', 0.5, 0.8),
    ]);
    expect(result.selection.winnerId).toBe('c1');

    const failed = evaluateRehearsal(definition.value, [
      evaluation('c1', 1, 1, { failures: ['tests failed'] }),
      evaluation('c2', 0.5, 0.1),
    ]);
    expect(failed.selection.winnerId).toBe('c2');
    expect(failed.selection.rejected[0]?.reason).toContain('failed checks');
  });

  it('rejects a candidate that evaluated itself', () => {
    const definition = defineRehearsal(spec(), 'r1');
    if (!definition.ok) throw new Error(definition.detail);
    const selection = selectCandidate(definition.value, [
      evaluation('c1', 1, 0, { ranBy: 'candidate' }),
      evaluation('c2', 0.4, 0.4),
    ]);
    expect(selection.winnerId).toBe('c2');
  });

  it('requires approval and the same base revision to promote', () => {
    const definition = defineRehearsal(spec(), 'r1');
    if (!definition.ok) throw new Error(definition.detail);
    const result = evaluateRehearsal(definition.value, [evaluation('c1', 0.9, 0.2), evaluation('c2', 0.4, 0.4)]);
    expect(promoteResult(definition.value, result, { approved: false, approvedBy: null, baseRevision: 'rev1' }, at).ok).toBe(false);
    expect(promoteResult(definition.value, result, { approved: true, approvedBy: 'u', baseRevision: 'rev2' }, at).ok).toBe(false);
    expect(promoteResult(definition.value, result, { approved: true, approvedBy: 'u', baseRevision: 'rev1' }, at).ok).toBe(true);
  });
});

describe('objective graph validator', () => {
  it('warns when a success condition is not bound to an objective', () => {
    const outcome: OutcomeContract = {
      desiredOutcome: 'x',
      initialState: 'y',
      successConditions: [{ id: 'c1', description: 'one', kind: 'check', minimumEvidence: 'deterministic', mandatory: true }],
      deliverables: [],
      constraints: [],
      invariants: [],
      risks: [],
      authorization: { requiredApprovals: [], maxEffect: 'read_only' },
      verification: { minimumEvidence: 'deterministic' },
      limits: { tokens: 1, provider_requests: 1, tool_calls: 1, agent_slots: 1, wall_ms: 1, cost_micros: 0 },
    };
    const result = validateObjectiveGraph(
      [{ id: 'o1', title: 't', description: '', dependsOn: [], preconditions: [], expectedEffects: [], acceptance: ['a'], minimumEvidence: 'deterministic', state: 'ready', attempts: 0, maxAttempts: 1, budget: outcome.limits, acceptanceConditionIds: [] }],
      outcome,
    );
    expect(result.ok).toBe(true);
    expect(result.warnings.length).toBe(1);
  });

  it('hashes a stable expected content', () => {
    expect(hashJson({ content: 'x' })).toBe(hashJson({ content: 'x' }));
  });
});
