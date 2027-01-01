// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FAILURE_CATEGORIES,
  FAILURE_TAXONOMY_VERSION,
  diagnoseExecution,
  diagnoseAndPersistRun,
  diagnosePatterns,
  reconstructTrajectory,
  type DiagnosisInput,
  type FailureDiagnosis,
  type ProviderFailureObservation,
} from '../execution/failure-diagnosis';
import {
  promoteDiagnosisLearning,
  promoteStoredDiagnosis,
  diagnosisLearningStats,
} from '../execution/diagnosis-learning';
import { ExecutionStore, type RunRow } from '../execution/store';
import { OperationalStore } from '../execution/operational-store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { WorkspaceChangeService } from '../server/execution/change-set-service';
import { ContentObjectStore } from '../server/execution/object-store';
import { ContextObservatoryService } from '../server/execution/observatory';
import { compileContext, makeCandidate } from '../context-intelligence';
import type { AttemptRecord, EvidenceRecord, FailureInfo, JournalEntry } from '../execution/types';
import type { ChangeSetEntry, ChangeSetState, WorkspaceChangeSet } from '../execution/workspace-changes';

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

function makeRun(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: 'run_diag_1',
    userId: 'user_1',
    status: 'FAILED',
    intent: {
      originalRequest: 'Write reports/alpha.json',
      normalizedObjective: 'Write reports/alpha.json',
      acceptanceCriteria: [],
      constraints: [],
      deliverables: [],
      budgets: {},
      riskClass: 'low',
    } as unknown as RunRow['intent'],
    spec: {} as RunRow['spec'],
    verdict: 'UNVERIFIED',
    verdictReport: null,
    error: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    parentRunId: null,
    parentNodeId: null,
    hostOwner: null,
    hostFence: 0,
    version: 1,
    ...overrides,
  };
}

function journalEntry(seq: number, kind: JournalEntry['kind'], payload: Record<string, unknown> = {}): JournalEntry {
  return {
    seq,
    runSeq: seq,
    runId: 'run_diag_1',
    ts: 1_000 + seq * 10,
    kind,
    causationId: null,
    correlationId: null,
    payload,
  };
}

function fail(message: string, overrides: Partial<FailureInfo> = {}): FailureInfo {
  return { class: 'permanent', message, retryable: false, at: 2_000, ...overrides };
}

function makeAttempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: `att_${overrides.id ?? '1'}`,
    runId: 'run_diag_1',
    revisionId: 'rev_1',
    nodeId: 'node_1',
    logicalActionId: 'action_1',
    workerId: 'worker',
    fencingToken: 1,
    toolId: 'write_file',
    toolVersion: '1',
    idempotencyKey: 'key',
    inputHash: 'hash',
    input: {},
    envelopeRef: 'env',
    approvalRef: null,
    effect: 'side_effect',
    status: 'ABORTED',
    iteration: 0,
    dispatch: { state: 'not_dispatched', at: null, externalRef: null },
    result: { state: 'none', ref: null, outputHash: null, output: null } as AttemptRecord['result'],
    failure: fail('boom'),
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as AttemptRecord;
}

function makeEvidence(overrides: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: `ev_${overrides.id ?? '1'}`,
    runId: 'run_diag_1',
    nodeId: null,
    criterionId: 'crit_1',
    requirementId: null,
    source: 'execution_result',
    observationType: 'file_check',
    artifactRef: 'reports/alpha.json',
    expected: 'json_keys: name',
    observed: 'missing key',
    method: 'json_keys',
    verifierId: 'json_keys',
    verifierVersion: '1',
    observedAt: 2_000,
    result: 'fail',
    confidence: 1,
    provenance: { trust: 'trusted', derivedFrom: [] },
    ...overrides,
  } as EvidenceRecord;
}

function makeChangeSet(state: ChangeSetState, overrides: Partial<WorkspaceChangeSet> = {}): WorkspaceChangeSet {
  return {
    schemaVersion: 1,
    id: 'cs_diag',
    runId: 'run_diag_1',
    workspaceId: 'run:run_diag_1',
    objective: 'edit',
    state,
    baseRevisionId: 'wrev_1',
    resultRevisionId: 'wrev_2',
    rollbackOfChangeSetId: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    verification: { build: 'not_run', tests: 'not_run', mandatoryPassed: false },
    conflictDetail: state === 'CONFLICTED' ? 'report.md changed after the change set' : null,
    metadata: {},
    ...overrides,
  };
}

function makeEntry(overrides: Partial<ChangeSetEntry> = {}): ChangeSetEntry {
  return {
    id: 'chg_1',
    changeSetId: 'cs_diag',
    runId: 'run_diag_1',
    attemptId: 'att_1',
    nodeId: 'node_1',
    workspaceId: 'run:run_diag_1',
    path: 'report.md',
    previousPath: null,
    operation: 'modify',
    baseRevision: 'wrev_1',
    beforeHash: 'a'.repeat(64),
    afterHash: 'b'.repeat(64),
    beforeRef: 'blob_before',
    afterRef: 'blob_after',
    bytes: 10,
    mime: 'text/markdown',
    binary: false,
    createdAt: 1_000,
    provenance: { tool: 'write_file', process: null, surface: 'server' },
    verification: 'unverified',
    ...overrides,
  };
}

function baseInput(overrides: Partial<DiagnosisInput> = {}): DiagnosisInput {
  return {
    run: makeRun(),
    graph: null,
    nodeStates: {},
    attempts: [],
    journal: [],
    evidence: [],
    artifacts: [],
    spans: [],
    childRuns: [],
    providerFailures: [],
    contextRequests: [],
    changeSets: [],
    now: 5_000,
    ...overrides,
  };
}

function makeOperational(dir = tempDir('failure-intel-')) {
  const store = new ExecutionStore(path.join(dir, 'kernel.db'));
  const operational = new OperationalStore(store);
  operational.ensureSchema();
  const blobs = new ContentObjectStore(path.join(dir, 'operational'));
  const changes = new WorkspaceChangeService(operational, blobs, { onError: () => {} });
  const observatory = new ContextObservatoryService(operational);
  return { dir, store, operational, blobs, changes, observatory };
}

function makeManifestRequest(
  observatory: ContextObservatoryService,
  runId: string,
  options: { requestId: string; budget?: boolean; omitFile?: boolean; providerFailure?: string } = { requestId: 'req_1' },
) {
  const snapshot = compileContext({
    snapshotId: `snap_${options.requestId}`,
    runId,
    turnId: `turn_${options.requestId}`,
    executionMode: 'agent',
    providerId: 'openai',
    modelId: 'gpt-4o',
    contextLimit: options.budget ? 2_500 : 32_000,
    outputReserve: 500,
    safetyMargin: 100,
    candidates: [
      makeCandidate({
        id: 'system',
        sourceType: 'system-instruction',
        content: 'system',
        provenance: 'test',
        trust: 'trusted-system',
        mandatory: true,
        tokens: 100,
      }),
      makeCandidate({
        id: options.omitFile ? 'reports/alpha-requirements.md' : 'memory:notes',
        sourceType: 'memory',
        content: 'requirement details',
        provenance: 'palimpsest',
        trust: 'retrieved-source',
        freshness: 'stale',
        mandatory: false,
        tokens: options.budget ? 8_000 : 200,
        relevance: 0.4,
      }),
    ],
    toolSchemaFingerprint: 'tools-v1',
    toolNames: ['write_file'],
    expectedTurns: 2,
    supportsCaching: false,
  }).snapshot;
  observatory.recordCompiled({
    snapshot,
    executionSurface: 'server-agent',
    objective: 'Write reports/alpha',
    userId: 'user_1',
    requestId: options.requestId,
  });
  if (options.providerFailure) {
    observatory.recordFailure(options.requestId, {
      phase: 'provider',
      kind: options.providerFailure,
      message: `${options.providerFailure} from provider`,
      uncertain: false,
    });
  }
  return snapshot;
}

describe('Failure Intelligence — taxonomy and pure diagnosis', () => {
  it('publishes a versioned, extensible taxonomy covering every plan domain', () => {
    expect(FAILURE_TAXONOMY_VERSION).toMatch(/^failure-taxonomy\//);
    const ids = new Set(FAILURE_CATEGORIES.map((category) => category.id));
    const domains = new Set(FAILURE_CATEGORIES.map((category) => category.domain));
    for (const domain of ['intent', 'context', 'model_provider', 'tool', 'orchestration', 'workspace', 'verification', 'persistence']) {
      expect(domains.has(domain as never)).toBe(true);
    }
    for (const id of [
      'intent.misunderstood_objective', 'intent.missing_requirement', 'intent.incorrect_decomposition',
      'intent.invalid_dependency_graph', 'intent.incomplete_task_plan', 'intent.incorrect_execution_strategy',
      'context.missing_required_context', 'context.incorrect_retrieval', 'context.irrelevant_retrieval',
      'context.stale_information', 'context.truncation', 'context.compression_loss', 'context.budget_exhausted',
      'context.conflicting_instructions', 'context.missing_project_knowledge',
      'model.provider_timeout', 'model.authentication_failure', 'model.rate_limit', 'model.insufficient_credits',
      'model.unsupported_model', 'model.malformed_structured_output', 'model.invalid_tool_call',
      'model.tool_call_protocol_mismatch', 'model.capability_mismatch',
      'tool.invalid_arguments', 'tool.unavailable', 'tool.contract_mismatch', 'tool.permission_denied',
      'tool.approval_denied', 'tool.execution_failure', 'tool.retry_exhausted', 'tool.result_parsing_failure',
      'orchestration.premature_stop', 'orchestration.repeated_actions', 'orchestration.deadlock',
      'orchestration.child_agent_failure', 'orchestration.swarm_coordination_failure',
      'orchestration.result_aggregation_error', 'orchestration.budget_exhausted',
      'orchestration.cancellation_propagation_defect',
      'workspace.file_conflict', 'workspace.stale_revision', 'workspace.invalid_path',
      'workspace.partial_mutation', 'workspace.missing_preimage', 'workspace.artifact_persistence_failure',
      'workspace.promotion_failure', 'workspace.concurrent_modification', 'workspace.rollback_conflict',
      'verification.criterion_not_met', 'verification.test_failure', 'verification.missing_evidence',
      'verification.inconclusive', 'verification.false_completion_claim', 'verification.incorrect_evidence_association',
      'persistence.lost_event', 'persistence.duplicate_dispatch', 'persistence.inconsistent_state',
      'persistence.failed_recovery', 'persistence.unknown_external_outcome', 'persistence.lease_conflict',
      'persistence.outbox_failure',
    ]) {
      expect(ids.has(id), `missing category ${id}`).toBe(true);
    }
  });

  it('reconstructs a trajectory and identifies a premature stop at the planning boundary', () => {
    const input = baseInput({
      run: makeRun({ status: 'FAILED', verdict: 'UNVERIFIED' }),
      journal: [
        journalEntry(1, 'run_created'),
        journalEntry(2, 'plan_revision', { revisionId: 'rev_1' }),
        journalEntry(3, 'run_status', { to: 'FAILED' }),
      ],
      attempts: [],
    });
    const diagnosis = diagnoseExecution(input);
    expect(diagnosis.primaryCause?.categoryId).toBe('orchestration.premature_stop');
    expect(diagnosis.primaryCause?.confidence).toBe('strongly_supported');
    expect(diagnosis.primaryCause?.evidence.length).toBeGreaterThan(0);
    expect(diagnosis.outcomeKind).toBe('failure');
    expect(diagnosis.trajectory.steps.map((step) => step.kind)).toContain('plan_revision');
    expect(diagnosis.trajectory.steps.map((step) => step.kind)).toContain('run_status');
    expect(diagnosis.trajectory.likelyFailureBoundary).toMatch(/planning|plan persisted|no execution/i);
    expect(diagnosis.evidenceCoverage.missing.length).toBeGreaterThan(0);
    expect(diagnosis.evidenceCoverage.missing.some((item) => item.includes('context manifests'))).toBe(true);
    expect(diagnosis.policy.advisoryOnly).toBe(true);
    expect(diagnosis.policy.automaticActions).toEqual([]);
    expect(diagnosis.recommendedActions.every((action) =>
      ['safe_diagnostic', 'existing_recovery', 'requires_approval', 'manual'].includes(action.class),
    )).toBe(true);
    expect(diagnosis.recommendedActions.some((action) => action.class === 'safe_diagnostic')).toBe(true);
  });

  it('maps existing provider classifications without generic HTTP guessing', () => {
    const failures: ProviderFailureObservation[] = [
      { id: 'pf_1', kind: 'rate_limit', domain: 'account', providerId: 'openrouter', modelId: 'm', message: '429', at: 1, requestId: 'req_p1' },
    ];
    const rateLimited = diagnoseExecution(baseInput({
      providerFailures: failures,
      contextRequests: [],
    }));
    expect(rateLimited.primaryCause?.categoryId).toBe('model.rate_limit');
    expect(rateLimited.primaryCause?.confidence).toBe('strongly_supported');
    expect(rateLimited.primaryCause?.evidence.some((item) => item.ref.kind === 'provider_failure')).toBe(true);

    const auth = diagnoseExecution(baseInput({
      providerFailures: [{ id: 'pf_a', kind: 'auth', domain: 'auth', providerId: 'p', modelId: 'm', message: 'bad key', at: 1, requestId: null }],
    }));
    expect(auth.primaryCause?.categoryId).toBe('model.authentication_failure');

    const credits = diagnoseExecution(baseInput({
      providerFailures: [{ id: 'pf_c', kind: 'insufficient_credits', domain: 'billing', providerId: 'p', modelId: 'm', message: 'no credit', at: 1, requestId: null }],
    }));
    expect(credits.primaryCause?.categoryId).toBe('model.insufficient_credits');

    const contextLength = diagnoseExecution(baseInput({
      providerFailures: [{ id: 'pf_l', kind: 'context_length', domain: 'request', providerId: 'p', modelId: 'm', message: 'too long', at: 1, requestId: null }],
    }));
    expect(contextLength.primaryCause?.categoryId).toBe('context.budget_exhausted');
    expect(contextLength.primaryCause?.confidence).toBe('strongly_supported');
  });

  it('keeps multiple hypotheses and contributing factors when evidence overlaps', () => {
    const { operational, observatory } = makeOperational();
    makeManifestRequest(observatory, 'run_diag_1', { requestId: 'req_pressure', budget: true, providerFailure: 'context_length' });
    const request = operational.listContextRequests('run_diag_1')[0]!;
    const diagnosis = diagnoseExecution(baseInput({
      contextRequests: [request],
      providerFailures: [{
        id: 'pf_extra', kind: 'context_length', domain: 'request', providerId: 'openai', modelId: 'gpt-4o', message: 'window exceeded', at: 1, requestId: 'req_pressure',
      }],
    }));
    expect(diagnosis.hypotheses.length).toBeGreaterThanOrEqual(1);
    expect(diagnosis.primaryCause).not.toBeNull();
    expect(diagnosis.boundaryLinks.providerRequestIds).toContain('req_pressure');
    expect(diagnosis.boundaryLinks.contextSnapshotIds).toContain('snap_req_pressure');
    expect(diagnosis.hypotheses.some((item) => item.categoryId === 'model.transport_failure' || item.categoryId === 'context.budget_exhausted')).toBe(true);
  });

  it('links an omitted required candidate to a failed attempt only with explicit evidence', () => {
    const { operational, observatory } = makeOperational();
    makeManifestRequest(observatory, 'run_diag_1', { requestId: 'req_omit', budget: true, omitFile: true });
    const request = operational.listContextRequests('run_diag_1')[0]!;
    expect(request.manifest.omitted.some((entry) => entry.omissionReason === 'budget_pressure')).toBe(true);

    const withAttempt = diagnoseExecution(baseInput({
      contextRequests: [request],
      attempts: [makeAttempt({ failure: fail('ENOENT reports/alpha-requirements.md') })],
    }));
    const missing = withAttempt.hypotheses.find((item) => item.categoryId === 'context.missing_required_context');
    expect(missing).toBeDefined();
    expect(missing?.confidence).toBe('strongly_supported');
    expect(missing?.statement).toContain('reports/alpha-requirements.md');
    expect(missing?.evidence.some((item) => item.ref.id === 'req_omit')).toBe(true);

    // Without the failed attempt referencing it, omission stays a hypothesis.
    const alone = diagnoseExecution(baseInput({ contextRequests: [request] }));
    const hypothesis = alone.hypotheses.find((item) => item.categoryId === 'context.missing_required_context');
    expect(hypothesis?.confidence).toBe('hypothesis');
  });

  it('reports stale context and compression integrity as hypotheses only', () => {
    const { operational, observatory } = makeOperational();
    makeManifestRequest(observatory, 'run_diag_1', { requestId: 'req_stale' });
    const request = operational.listContextRequests('run_diag_1')[0]!;
    const diagnosis = diagnoseExecution(baseInput({ contextRequests: [request] }));
    const stale = diagnosis.hypotheses.find((item) => item.categoryId === 'context.stale_information');
    expect(stale?.confidence).toBe('hypothesis');
    expect(diagnosis.recommendedActions.length).toBeGreaterThan(0);
  });

  it('classifies tool failures, retry exhaustion, permissions and approvals', () => {
    const retry = diagnoseExecution(baseInput({
      attempts: [
        makeAttempt({ id: '1', failure: fail('network down', { class: 'transient', retryable: true }) }),
        makeAttempt({ id: '2', failure: fail('network down', { class: 'transient', retryable: true }) }),
      ],
    }));
    expect(retry.primaryCause?.categoryId).toBe('tool.retry_exhausted');
    expect(retry.primaryCause?.confidence).toBe('strongly_supported');

    const denied = diagnoseExecution(baseInput({
      attempts: [makeAttempt({ failure: fail('user denied', { class: 'approval_denied' }) })],
    }));
    expect(denied.primaryCause?.categoryId).toBe('tool.approval_denied');

    const policy = diagnoseExecution(baseInput({
      attempts: [makeAttempt({ failure: fail('blocked by policy', { class: 'policy_denied' }) })],
    }));
    expect(policy.primaryCause?.categoryId).toBe('tool.permission_denied');

    const invalid = diagnoseExecution(baseInput({
      attempts: [makeAttempt({ failure: fail('invalid argument: path is required') })],
    }));
    expect(invalid.primaryCause?.categoryId).toBe('tool.invalid_arguments');
  });

  it('ties failures to workspace change sets with confirmed evidence', () => {
    const rollback = diagnoseExecution(baseInput({
      changeSets: [{
        changeSet: makeChangeSet('CONFLICTED', { rollbackOfChangeSetId: 'cs_original', id: 'cs_comp' }),
        entries: [makeEntry({ changeSetId: 'cs_comp' })],
      }],
    }));
    expect(rollback.primaryCause?.categoryId).toBe('workspace.rollback_conflict');
    expect(rollback.primaryCause?.confidence).toBe('confirmed');
    expect(rollback.primaryCause?.evidence[0]?.ref.kind).toBe('change_set');
    expect(rollback.boundaryLinks.changeSetIds).toContain('cs_comp');
    expect(rollback.recommendedActions.some((action) => action.id.startsWith('rollback-change-set') && action.class === 'requires_approval')).toBe(true);

    const partial = diagnoseExecution(baseInput({
      changeSets: [{ changeSet: makeChangeSet('NEEDS_RECONCILIATION'), entries: [makeEntry()] }],
    }));
    expect(partial.primaryCause?.categoryId).toBe('workspace.promotion_failure');
    expect(partial.primaryCause?.confidence).toBe('confirmed');

    const missingPreimage = diagnoseExecution(baseInput({
      changeSets: [{ changeSet: makeChangeSet('APPLIED'), entries: [makeEntry({ beforeRef: null })] }],
    }));
    expect(missingPreimage.hypotheses.some((item) => item.categoryId === 'workspace.missing_preimage')).toBe(true);
  });

  it('separates verification failures, false completion claims and model-only passes', () => {
    const failedTests = diagnoseExecution(baseInput({
      evidence: [makeEvidence({ method: 'vitest', observationType: 'test_result', result: 'fail' })],
    }));
    expect(failedTests.primaryCause?.categoryId).toBe('verification.test_failure');
    expect(failedTests.primaryCause?.confidence).toBe('confirmed');
    expect(failedTests.recommendedActions.some((action) => action.id === 'rerun-verification')).toBe(true);

    const falseClaim = diagnoseExecution(baseInput({
      run: makeRun({ status: 'SUCCEEDED', verdict: 'FAILED' }),
    }));
    expect(falseClaim.hypotheses.some((item) => item.categoryId === 'verification.false_completion_claim' && item.confidence === 'strongly_supported')).toBe(true);
    expect(falseClaim.outcomeKind).toBe('failure');

    const modelOnly = diagnoseExecution(baseInput({
      run: makeRun({ status: 'SUCCEEDED', verdict: 'INCONCLUSIVE' }),
      evidence: [makeEvidence({ method: 'model_judgment', source: 'model_judgment', result: 'pass' })],
    }));
    expect(modelOnly.hypotheses.some((item) => item.categoryId === 'verification.inconclusive')).toBe(true);
    expect(modelOnly.outcomeKind).toBe('failure');

    const missingEvidence = diagnoseExecution(baseInput({
      run: makeRun({ status: 'SUCCEEDED', verdict: 'UNVERIFIED' }),
      journal: [journalEntry(1, 'verdict', { verdict: 'UNVERIFIED' })],
    }));
    expect(missingEvidence.hypotheses.some((item) => item.categoryId === 'verification.missing_evidence')).toBe(true);
  });

  it('handles unknown telemetry and verified success without inventing causes', () => {
    const unknown = diagnoseExecution(baseInput({
      run: makeRun({ status: 'FAILED', verdict: 'UNVERIFIED' }),
      journal: [],
      attempts: [],
      evidence: [],
      contextRequests: [],
    }));
    expect(unknown.primaryCause?.categoryId).toBe('persistence.lost_event');
    expect(unknown.primaryCause?.confidence).toBe('unknown');
    expect(unknown.insufficientEvidence).toBe(true);
    expect(unknown.outcomeKind).toBe('uncertain');
    expect(unknown.missingTelemetry.join(' ')).toMatch(/journal|context request manifests/);
    expect(unknown.recommendedActions.every((action) => action.class !== 'existing_recovery' || action.id !== 'retry-run')).toBe(true);

    const verified = diagnoseExecution(baseInput({
      run: makeRun({ id: 'run_ok', status: 'SUCCEEDED', verdict: 'VERIFIED' }),
      journal: [journalEntry(1, 'run_created'), journalEntry(2, 'verdict', { verdict: 'VERIFIED' })],
      attempts: [makeAttempt({ id: 'ok', status: 'CLOSED', failure: null })],
    }));
    expect(verified.outcomeKind).toBe('verified_success');
    expect(verified.primaryCause).toBeNull();
    expect(verified.insufficientEvidence).toBe(false);
    expect(verified.policy.automaticActions).toEqual([]);
    expect(verified.observedFailure).toMatch(/verified/i);
  });

  it('records explicit intent and orchestration signals without overriding stronger evidence', () => {
    const explicit = diagnoseExecution(baseInput({
      explicitSignals: [{
        categoryId: 'intent.missing_requirement',
        confidence: 'likely',
        statement: 'The plan omitted the requested CSV export.',
        affectedComponent: 'planner',
      }],
      journal: [journalEntry(1, 'plan_revision')],
    }));
    const intent = explicit.hypotheses.find((item) => item.categoryId === 'intent.missing_requirement');
    expect(intent?.confidence).toBe('likely');
    expect(intent?.domain).toBe('explicit');

    const child = diagnoseExecution(baseInput({
      childRuns: [{ id: 'child_1', status: 'FAILED', verdict: 'UNVERIFIED', error: 'timeout' }],
    }));
    expect(child.hypotheses.some((item) => item.categoryId === 'orchestration.child_agent_failure')).toBe(true);

    const cancelled = diagnoseExecution(baseInput({
      run: makeRun({ status: 'CANCELLED' }),
      attempts: [makeAttempt({ status: 'DISPATCHED' })],
    }));
    expect(cancelled.hypotheses.some((item) => item.categoryId === 'orchestration.cancellation_propagation_defect')).toBe(true);

    const budget = diagnoseExecution(baseInput({
      journal: [journalEntry(1, 'budget', { reason: 'max steps reached' })],
    }));
    expect(budget.hypotheses.some((item) => item.categoryId === 'orchestration.budget_exhausted' && item.confidence === 'confirmed')).toBe(true);
  });

  it('does not claim causation from correlation and keeps trajectory reconstruction honest', () => {
    const reconstructed = reconstructTrajectory({
      run: makeRun({ status: 'SUCCEEDED', verdict: 'VERIFIED' }),
      journal: [journalEntry(1, 'run_created'), journalEntry(2, 'plan_revision'), journalEntry(3, 'attempt_dispatched')],
      attempts: [makeAttempt({ status: 'DISPATCHED', toolId: 'run_shell' } as Partial<AttemptRecord>)],
      spans: [],
      contextRequests: [],
      changeSets: [],
    });
    expect(reconstructed.steps.length).toBeGreaterThan(0);
    expect(reconstructed.steps.map((step) => step.kind)).toContain('attempt_dispatched');
    expect(reconstructed.complete).toBe(false);
    expect(reconstructed.coverage.level).not.toBe('full');
  });
});

describe('Failure Intelligence — durable diagnosis and APNI learning', () => {
  it('persists diagnoses for a real failed run and promotes only confirmed learning once', async () => {
    const { dir, store, operational } = makeOperational();
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'test-host',
      approvalTtlMs: 60 * 60_000,
    });
    const compiled = compileTask({
      userId: 'user_test',
      request: {
        request: 'Write reports/broken.json with name and qty.',
        deliverables: [{ path: 'reports/broken.json', content: 'not-json-at-all', criterion: 'json_keys: name, qty' }],
      },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    expect(compiled.status).toBe('compiled');
    const run = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    expect(kernel.snapshot(run.runId)!.run.status).toBe('FAILED');

    const first = diagnoseAndPersistRun(store, operational, run.runId, { now: 5_000 })!;
    expect(first.primaryCause).not.toBeNull();
    expect(first.policy.automaticActions).toEqual([]);
    expect(operational.listDiagnoses<FailureDiagnosis>(run.runId)).toHaveLength(1);

    // Unconfirmed: nothing is taught to APNI.
    const blocked = promoteDiagnosisLearning(operational, first.id);
    expect(blocked.promoted).toBe(false);
    if (!blocked.promoted) expect(blocked.reason).toBe('not_confirmed');

    // A rejected confirmation is still not a lesson.
    operational.confirmDiagnosis(first.id, {
      confirmed: false,
      correctedPrimaryCategory: null,
      note: 'not the cause',
      confirmedBy: 'user_test',
      confirmedAt: 6_000,
    });
    const rejected = promoteDiagnosisLearning(operational, first.id);
    expect(rejected.promoted).toBe(false);
    if (!rejected.promoted) expect(rejected.reason).toBe('rejected_by_confirmation');

    // Confirm with a corrected category and provenance.
    operational.confirmDiagnosis(first.id, {
      confirmed: true,
      correctedPrimaryCategory: 'verification.criterion_not_met',
      note: 'confirmed by operator',
      confirmedBy: 'user_test',
      confirmedAt: 6_100,
    });
    const promoted = promoteDiagnosisLearning(operational, first.id, {
      eligibility: {
        observe: true,
        retrieve: false,
        recordExperience: true,
        extractLessons: false,
        personalizedRsi: false,
      },
      sampleSize: 3,
      remediationSucceeded: true,
      now: 7_000,
    });
    expect(promoted.promoted).toBe(true);
    if (promoted.promoted) {
      const attrs = promoted.event.attributes ?? {};
      expect(attrs.source).toBe('failure_intelligence');
      expect(attrs.categoryId).toBe('verification.criterion_not_met');
      expect(attrs.confidence).toBe(first.confidence);
      expect(attrs.sampleSize).toBe(3);
      expect(attrs.corrected).toBe(true);
      expect(attrs.confirmedBy).toBe('user_test');
      expect(attrs.remediationSucceeded).toBe(true);
      expect(promoted.event.outcome).toBe('failure');
      expect(promoted.event.evidenceRefs?.some((ref) => ref.startsWith('diagnosis:'))).toBe(true);
      expect(promoted.event.eligibility?.recordExperience).toBe(true);
    }

    const duplicate = promoteDiagnosisLearning(operational, first.id);
    expect(duplicate.promoted).toBe(false);
    if (!duplicate.promoted) expect(duplicate.reason).toBe('duplicate');

    // Reopening the database preserves the single learning record and diagnosis confirmation.
    store.close();
    const reopenedStore = new ExecutionStore(path.join(dir, 'kernel.db'));
    const reopened = new OperationalStore(reopenedStore);
    reopened.ensureSchema();
    const records = reopened.listLearningRecords(run.runId);
    expect(records).toHaveLength(1);
    expect(reopened.getDiagnosis<FailureDiagnosis>(first.id)?.confirmation?.confirmed).toBe(true);
    expect(promoteDiagnosisLearning(reopened, first.id).promoted).toBe(false);
    const stats = diagnosisLearningStats(reopened, 'verification.criterion_not_met');
    expect(stats.promoted).toBe(1);
    expect(stats.corrected).toBe(1);
    expect(stats.experience).toBe(1);
    reopenedStore.close();
  });

  it('does not promote verified successes or diagnoses when learning is not permitted', async () => {
    const { dir, store, operational, observatory } = makeOperational();
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'test-host',
      approvalTtlMs: 60 * 60_000,
    });
    const compiled = compileTask({
      userId: 'user_test',
      request: {
        request: 'Write reports/good.json.',
        deliverables: [{ path: 'reports/good.json', content: '{"name":"Good","qty":1}', criterion: 'json_keys: name, qty' }],
      },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    const run = kernel.createRun(compiled);
    makeManifestRequest(observatory, run.runId, { requestId: 'req_success' });
    await kernel.pump('worker-a');
    expect(kernel.snapshot(run.runId)!.run.verdict).toBe('VERIFIED');

    const success = diagnoseAndPersistRun(store, operational, run.runId, { now: 8_000 })!;
    expect(success.outcomeKind).toBe('verified_success');
    expect(success.primaryCause).toBeNull();
    operational.confirmDiagnosis(success.id, {
      confirmed: true,
      correctedPrimaryCategory: null,
      note: null,
      confirmedBy: 'user_test',
      confirmedAt: 8_100,
    });
    const ineligible = promoteDiagnosisLearning(operational, success.id);
    expect(ineligible.promoted).toBe(false);
    if (!ineligible.promoted) expect(ineligible.reason).toBe('ineligible_outcome');

    // A confirmed failure with observation denied is not stored.
    const failedCompiled = compileTask({
      userId: 'user_other',
      request: {
        request: 'Write reports/bad.json.',
        deliverables: [{ path: 'reports/bad.json', content: 'broken', criterion: 'json_keys: name' }],
      },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    const badRun = kernel.createRun(failedCompiled);
    await kernel.pump('worker-a');
    const diagnosis = diagnoseAndPersistRun(store, operational, badRun.runId, { now: 9_000 })!;
    operational.confirmDiagnosis(diagnosis.id, {
      confirmed: true,
      correctedPrimaryCategory: null,
      note: null,
      confirmedBy: 'user_other',
      confirmedAt: 9_100,
    });
    const denied = promoteStoredDiagnosis(operational, operational.getDiagnosis<FailureDiagnosis>(diagnosis.id)!, {
      eligibility: { observe: false, retrieve: false, recordExperience: false, extractLessons: false, personalizedRsi: false },
    });
    expect(denied.promoted).toBe(false);
    if (!denied.promoted) expect(denied.reason).toBe('learning_not_permitted');
  });

  it('scopes pattern analysis to the requesting user and reports counts without causal claims', async () => {
    const { dir, store, operational } = makeOperational();
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'test-host',
      approvalTtlMs: 60 * 60_000,
    });
    for (const [userId, name] of [['user_a', 'a'], ['user_b', 'b']] as const) {
      const compiled = compileTask({
        userId,
        request: {
          request: `Write reports/${name}.json.`,
          deliverables: [{ path: `reports/${name}.json`, content: 'not-json', criterion: 'json_keys: name' }],
        },
        tools: tools.descriptors(),
        now: 1_700_000_000_000,
      });
      const run = kernel.createRun(compiled);
      await kernel.pump('worker-a');
      diagnoseAndPersistRun(store, operational, run.runId, { now: 10_000 });
    }

    const patternsA = diagnosePatterns(store, operational, { userId: 'user_a', now: 11_000 });
    expect(patternsA.sampleSize).toBe(1);
    expect(patternsA.categories.length).toBeGreaterThan(0);
    expect(patternsA.note).toMatch(/correlation|causal/i);
    const patternsAll = diagnosePatterns(store, operational, { now: 11_000 });
    expect(patternsAll.sampleSize).toBe(2);
  });

  it('keeps unconfirmed re-diagnosis idempotent and appends a new id after confirmation', () => {
    const { store, operational } = makeOperational();
    const run = makeRun({ id: 'run_red', status: 'FAILED', verdict: 'UNVERIFIED' });
    store.insertRun(run);
    const first = diagnoseAndPersistRun(store, operational, run.id, { now: 20_000 })!;
    const second = diagnoseAndPersistRun(store, operational, run.id, { now: 21_000 })!;
    expect(second.id).toBe(first.id);
    operational.confirmDiagnosis(first.id, {
      confirmed: true,
      correctedPrimaryCategory: null,
      note: null,
      confirmedBy: 'user_1',
      confirmedAt: 21_500,
    });
    const third = diagnoseAndPersistRun(store, operational, run.id, { now: 22_000 })!;
    expect(third.id).not.toBe(first.id);
    expect(operational.listDiagnoses(run.id)).toHaveLength(2);
  });
});
