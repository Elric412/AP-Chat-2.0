import { describe, expect, it } from 'vitest';
import { ExecutionStore } from '../execution/store';
import { checkCandidateActivatable, EvolutionError, EvolutionLedger } from '../server/infrastructure/evolution-ledger';
import { MaintenanceError, MaintenanceLedger } from '../server/infrastructure/maintenance-ledger';
import { detectObservationSignals } from '../infrastructure/evolution';
import { VERIFICATION_CHECKS, type VerificationResult } from '../infrastructure/maintenance';
import type { EventEnvelopeInput } from '../infrastructure/events';

function setup() {
  const execution = ExecutionStore.openMemory();
  const emitted: EventEnvelopeInput[] = [];
  const onEvent = (input: EventEnvelopeInput) => {
    emitted.push(input);
  };
  return {
    execution,
    emitted,
    evolution: new EvolutionLedger({ ...execution.durableHandle(), onEvent }),
    maintenance: new MaintenanceLedger({ ...execution.durableHandle(), onEvent }),
    close: () => execution.close(),
  };
}

const hypothesisInput = {
  tenantId: 'tenant-a',
  weakness: 'Tool X fails repeatedly on JSON inputs',
  traceEventIds: ['event-failure-1', 'event-failure-2'],
  affectedComponent: 'tool:x-parser',
  taskCategory: 'data-extraction',
  rootCause: 'Parser rejects trailing commas before validation',
  proposedChange: 'Normalize trailing commas before schema validation',
  expectedBenefit: 'Raise task success rate on data-extraction tasks',
  potentialRegressions: ['looser parsing could accept malformed payloads'],
  risk: 'low' as const,
  evaluationPlan: {
    datasetVersion: 'dataset-v1',
    metrics: ['successRate'],
    minSamples: 10,
    minImprovementPoints: 5,
    maxRegressionPoints: 2,
    maxCostMultiplier: 2,
    maxLatencyMultiplier: 2,
  },
  rollbackPlan: 'Restore the previous artifact revision and profile',
};

const baseline = {
  successRate: 70,
  avgCostUsd: 1,
  avgLatencyMs: 1_000,
  sampleSize: 20,
  otherCategoryRegressions: 0,
  safetyRegressions: 0,
};

const passing = {
  successRate: 80,
  avgCostUsd: 1.1,
  avgLatencyMs: 1_100,
  sampleSize: 20,
  otherCategoryRegressions: 0,
  safetyRegressions: 0,
};

describe('improvement experiment ledger', () => {
  it('promotes only candidates that clear the evaluation criteria and records every experiment', () => {
    const h = setup();
    const hypothesis = h.evolution.createHypothesis(hypothesisInput);
    const candidate = h.evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'tool',
      baseRevision: 'abc123',
      isolatedRef: 'worktree/x-parser-fix',
      description: 'Normalize trailing commas in the parser',
    });
    expect(candidate.status).toBe('isolated');
    expect(() => h.evolution.startCanary('tenant-a', candidate.id)).toThrow(EvolutionError);

    const promoted = h.evolution.recordExperiment({
      tenantId: 'tenant-a',
      candidateId: candidate.id,
      baseline,
      candidate: passing,
    });
    expect(promoted.evaluation.decision).toBe('promote_candidate');
    expect(promoted.evaluation.improvementPoints).toBe(10);
    expect(promoted.candidate.status).toBe('eligible');

    const canary = h.evolution.startCanary('tenant-a', candidate.id);
    expect(canary.status).toBe('canary');
    const activated = h.evolution.markActivated('tenant-a', candidate.id, 'op-1');
    expect(activated.status).toBe('activated');
    const rolledBack = h.evolution.rollback('tenant-a', candidate.id, 'regression observed in canary');
    expect(rolledBack.status).toBe('rolled_back');

    const types = h.emitted.map((event) => event.type);
    expect(types).toContain('candidate.created');
    expect(types).toContain('rsi.candidate.evaluated');
    expect(types).toContain('rsi.canary.started');
    expect(types).toContain('improvement.activated');
    expect(types).toContain('improvement.rolled_back');
    h.close();
  });

  it('rejects inferior candidates, preserves the failed experiment and blocks repeats without new evidence', () => {
    const h = setup();
    const hypothesis = h.evolution.createHypothesis(hypothesisInput);
    const candidate = h.evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'prompt',
      baseRevision: 'base-rev',
      isolatedRef: 'branch/tiny-gain',
      description: 'Small prompt tweak',
    });
    const inferior = h.evolution.recordExperiment({
      tenantId: 'tenant-a',
      candidateId: candidate.id,
      baseline,
      candidate: { ...passing, successRate: 71 },
    });
    expect(inferior.evaluation.decision).toBe('reject');
    expect(inferior.evaluation.reasons.join(' ')).toContain('below the required');
    expect(inferior.candidate.status).toBe('rejected');
    expect(h.evolution.listExperiments('tenant-a', { candidateId: candidate.id })).toHaveLength(1);

    let repeatError: unknown = null;
    try {
      h.evolution.createCandidate({
        tenantId: 'tenant-a',
        hypothesisId: hypothesis.id,
        kind: 'prompt',
        baseRevision: 'base-rev',
        isolatedRef: 'branch/tiny-gain',
        description: 'Try the same failed change again',
      });
    } catch (caught) {
      repeatError = caught;
    }
    expect(repeatError).toBeInstanceOf(EvolutionError);
    expect((repeatError as EvolutionError).code).toBe('conflict');

    const retried = h.evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'prompt',
      baseRevision: 'base-rev',
      isolatedRef: 'branch/tiny-gain',
      description: 'Retry with new evidence',
      newEvidence: 'New failure trace shows a second parse path',
    });
    expect(retried.status).toBe('isolated');

    const regression = h.evolution.recordExperiment({
      tenantId: 'tenant-a',
      candidateId: retried.id,
      baseline,
      candidate: { ...passing, successRate: 95, safetyRegressions: 1 },
    });
    expect(regression.evaluation.decision).toBe('reject');
    expect(regression.evaluation.regressionDetected).toBe(true);
    expect(regression.candidate.status).toBe('rejected');
    h.close();
  });

  it('reports insufficient evidence as inconclusive rather than a verified improvement', () => {
    const h = setup();
    const hypothesis = h.evolution.createHypothesis(hypothesisInput);
    const candidate = h.evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'skill',
      baseRevision: 'base-rev',
      isolatedRef: 'worktree/skill-patch',
      description: 'Patch a skill',
    });
    const result = h.evolution.recordExperiment({
      tenantId: 'tenant-a',
      candidateId: candidate.id,
      baseline,
      candidate: { ...passing, sampleSize: 3 },
    });
    expect(result.evaluation.decision).toBe('inconclusive');
    expect(result.candidate.status).toBe('isolated');
    expect(() => h.evolution.startCanary('tenant-a', candidate.id)).toThrow(EvolutionError);
    h.close();
  });

  it('isolates tenants and rejects mismatched dataset versions', () => {
    const h = setup();
    const hypothesis = h.evolution.createHypothesis(hypothesisInput);
    const candidate = h.evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'routing',
      baseRevision: 'base-rev',
      isolatedRef: 'worktree/routing',
      description: 'Adjust routing',
    });
    expect(h.evolution.getCandidate('tenant-b', candidate.id)).toBeNull();
    expect(h.evolution.getHypothesis('tenant-b', hypothesis.id)).toBeNull();
    expect(() =>
      h.evolution.recordExperiment({
        tenantId: 'tenant-a',
        candidateId: candidate.id,
        datasetVersion: 'dataset-v2',
        baseline,
        candidate: passing,
      }),
    ).toThrow(EvolutionError);
    expect(() => h.evolution.markActivated('tenant-b', candidate.id)).toThrow(EvolutionError);
    h.close();
  });

  it('blocks guardian activation until the candidate passes evaluation', () => {
    const execution = ExecutionStore.openMemory();
    const handle = execution.durableHandle();
    const evolution = new EvolutionLedger(handle);
    const maintenance = new MaintenanceLedger({
      ...handle,
      verifyCandidate: (tenantId, candidateId) => checkCandidateActivatable(evolution, tenantId, candidateId),
    });
    const hypothesis = evolution.createHypothesis(hypothesisInput);
    const candidate = evolution.createCandidate({
      tenantId: 'tenant-a',
      hypothesisId: hypothesis.id,
      kind: 'source_code',
      baseRevision: 'abc123',
      isolatedRef: 'worktree/candidate',
      description: 'Source change candidate',
    });
    const request = (key: string) => maintenanceRequest({
      idempotencyKey: key,
      operation: 'activate_build',
      candidateId: candidate.id,
      candidateRevision: 'rev-candidate',
      baseRevision: 'abc123',
    });

    expect(() => maintenance.requestOperation(request('blocked-1'))).toThrow(MaintenanceError);

    evolution.recordExperiment({ tenantId: 'tenant-a', candidateId: candidate.id, baseline, candidate: passing });
    expect(maintenance.requestOperation(request('allowed-1')).operation.status).toBe('queued');
    expect(() => evolution.markActivated('tenant-a', candidate.id)).not.toThrow();
    execution.close();
  });

  it('derives observation signals from stored evidence counts', () => {
    const signals = detectObservationSignals({
      eventCounts: { 'tool.failed': 4, 'model.retry': 3 },
      failedToolEventIds: ['e1', 'e2', 'e3', 'e4'],
      retryEventIds: ['r1', 'r2', 'r3'],
      traceEventIds: ['e1', 'e2'],
      totalCostUsd: 6,
      modelCallCount: 20,
    });
    expect(signals.map((signal) => signal.signal).sort()).toEqual(
      ['cost_overrun', 'model_calls', 'retry_storm', 'tool_failures'].sort(),
    );
    expect(detectObservationSignals({
      eventCounts: {},
      failedToolEventIds: [],
      retryEventIds: [],
      traceEventIds: [],
      totalCostUsd: 0,
      modelCallCount: 1,
    })).toEqual([]);
  });
});

function verificationResults(overrides: Partial<Record<(typeof VERIFICATION_CHECKS)[number], boolean>> = {}): VerificationResult[] {
  return VERIFICATION_CHECKS.map((check) => ({
    check,
    passed: overrides[check] ?? true,
    exitCode: overrides[check] === false ? 1 : 0,
    detail: overrides[check] === false ? 'failed' : 'ok',
    finishedAt: 1,
  }));
}

function maintenanceRequest(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'tenant-a',
    operation: 'activate_build',
    idempotencyKey: 'op-key-1',
    candidateRevision: 'rev-candidate',
    baseRevision: 'rev-base',
    candidateId: 'candidate-1',
    reason: 'activate verified candidate',
    requestedBy: 'agent-1',
    risk: 'medium',
    autonomyMode: 'controlled_adaptive',
    ...overrides,
  };
}

describe('guardian maintenance ledger', () => {
  it('requires verification before activation, enforces approval policy and records rollback', () => {
    const h = setup();
    const requested = h.maintenance.requestOperation(maintenanceRequest());
    expect(requested.duplicate).toBe(false);
    expect(requested.operation.status).toBe('queued');
    expect(() => h.maintenance.beginActivation('tenant-a', requested.operation.id)).toThrow(MaintenanceError);

    expect(h.maintenance.beginVerification('tenant-a', requested.operation.id).status).toBe('verifying');
    expect(() => h.maintenance.markActive('tenant-a', requested.operation.id)).toThrow(MaintenanceError);

    // Incomplete results are refused.
    expect(() =>
      h.maintenance.recordVerification('tenant-a', requested.operation.id, verificationResults().slice(0, 2)),
    ).toThrow(MaintenanceError);

    const verified = h.maintenance.recordVerification('tenant-a', requested.operation.id, verificationResults());
    expect(verified.status).toBe('approved');

    const activating = h.maintenance.beginActivation('tenant-a', requested.operation.id);
    expect(activating.status).toBe('activating');
    expect(() => h.maintenance.markActive('tenant-a', requested.operation.id)).toThrow(MaintenanceError);

    const unhealthy = h.maintenance.recordHealth('tenant-a', requested.operation.id, { healthy: false, detail: 'probe failed' });
    expect(unhealthy.health?.healthy).toBe(false);
    expect(() => h.maintenance.markActive('tenant-a', requested.operation.id)).toThrow(MaintenanceError);

    h.maintenance.recordHealth('tenant-a', requested.operation.id, { healthy: true, detail: 'probe ok' });
    const active = h.maintenance.markActive('tenant-a', requested.operation.id);
    expect(active.status).toBe('active');

    const rolledBack = h.maintenance.rollback('tenant-a', requested.operation.id, {
      reason: 'error rate rose after activation',
      actor: 'operator-1',
    });
    expect(rolledBack.status).toBe('rolled_back');
    expect(rolledBack.restoredRevision).toBe('rev-base');
    expect(rolledBack.result?.restoredRevision).toBe('rev-base');

    expect(() => h.maintenance.markFailed('tenant-a', requested.operation.id, 'too late')).toThrow(MaintenanceError);

    const types = h.emitted.map((event) => event.type);
    expect(types).toContain('activation.requested');
    expect(types).toContain('guardian.started');
    expect(types).toContain('candidate.verified');
    expect(types).toContain('health.check.completed');
    expect(types).toContain('rollback.performed');
    h.close();
  });

  it('rejects failed verification and blocks unapproved high-risk or non-adaptive activation', () => {
    const h = setup();
    const failing = h.maintenance.requestOperation(maintenanceRequest({ idempotencyKey: 'fail-1' }));
    h.maintenance.beginVerification('tenant-a', failing.operation.id);
    const rejected = h.maintenance.recordVerification(
      'tenant-a',
      failing.operation.id,
      verificationResults({ 'test:unit': false }),
    );
    expect(rejected.status).toBe('rejected');
    expect(() => h.maintenance.beginActivation('tenant-a', failing.operation.id)).toThrow(MaintenanceError);

    const highRisk = h.maintenance.requestOperation(
      maintenanceRequest({ idempotencyKey: 'high-1', risk: 'high', autonomyMode: 'controlled_adaptive' }),
    );
    h.maintenance.beginVerification('tenant-a', highRisk.operation.id);
    const pending = h.maintenance.recordVerification('tenant-a', highRisk.operation.id, verificationResults());
    expect(pending.status).toBe('verifying');
    expect(pending.approvedBy).toBeNull();
    expect(() => h.maintenance.beginActivation('tenant-a', highRisk.operation.id)).toThrow(MaintenanceError);

    expect(() => h.maintenance.approve('tenant-a', highRisk.operation.id, '')).toThrow(MaintenanceError);
    const approved = h.maintenance.approve('tenant-a', highRisk.operation.id, 'operator-1');
    expect(approved.status).toBe('approved');
    expect(approved.approvedBy).toBe('operator-1');
    expect(h.maintenance.beginActivation('tenant-a', highRisk.operation.id).status).toBe('activating');

    const nonAdaptive = h.maintenance.requestOperation(
      maintenanceRequest({ idempotencyKey: 'suggest-1', risk: 'low', autonomyMode: 'suggest' }),
    );
    h.maintenance.beginVerification('tenant-a', nonAdaptive.operation.id);
    expect(h.maintenance.recordVerification('tenant-a', nonAdaptive.operation.id, verificationResults()).status).toBe(
      'verifying',
    );

    const sameRevision = h.maintenance.requestOperation(
      maintenanceRequest({ idempotencyKey: 'same-rev', candidateRevision: 'rev-base', baseRevision: 'rev-base' }),
    );
    h.maintenance.beginVerification('tenant-a', sameRevision.operation.id);
    expect(h.maintenance.recordVerification('tenant-a', sameRevision.operation.id, verificationResults()).status).toBe(
      'approved',
    );
    expect(() => h.maintenance.beginActivation('tenant-a', sameRevision.operation.id)).toThrow(MaintenanceError);

    // Duplicate submission is idempotent.
    const duplicate = h.maintenance.requestOperation(maintenanceRequest({ idempotencyKey: 'fail-1' }));
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.operation.id).toBe(failing.operation.id);
    h.close();
  });

  it('supports rejecting, failing and recovering interrupted activations after a guardian crash', () => {
    const h = setup();
    const op = h.maintenance.requestOperation(maintenanceRequest({ idempotencyKey: 'interrupt-1' })).operation;
    h.maintenance.beginVerification('tenant-a', op.id);
    h.maintenance.recordVerification('tenant-a', op.id, verificationResults());
    h.maintenance.beginActivation('tenant-a', op.id);

    const interrupted = h.maintenance.listInterruptedActivations('tenant-a', Date.now() + 60_000);
    expect(interrupted.map((entry) => entry.id)).toEqual([op.id]);
    const rolledBack = h.maintenance.rollback('tenant-a', op.id, {
      reason: 'guardian restarted during activation',
      actor: 'guardian',
    });
    expect(rolledBack.status).toBe('rolled_back');
    expect(rolledBack.restoredRevision).toBe('rev-base');

    const queued = h.maintenance.requestOperation(maintenanceRequest({ idempotencyKey: 'reject-1' })).operation;
    const rejected = h.maintenance.reject('tenant-a', queued.id, 'operator-1', 'not needed');
    expect(rejected.status).toBe('rejected');

    const other = h.maintenance.requestOperation(maintenanceRequest({ idempotencyKey: 'other-1' })).operation;
    expect(h.maintenance.getOperation('tenant-b', other.id)).toBeNull();
    expect(() => h.maintenance.beginVerification('tenant-b', other.id)).toThrow(MaintenanceError);
    h.close();
  });
});
