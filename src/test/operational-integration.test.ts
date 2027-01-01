// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionStore } from '../execution/store';
import { OperationalStore } from '../execution/operational-store';
import { ExecutionKernel } from '../execution/kernel';
import { ToolRegistry } from '../execution/tools';
import { VerifierRegistry } from '../execution/verification';
import { compileTask } from '../execution/compiler';
import { ContentObjectStore } from '../server/execution/object-store';
import { WorkspaceChangeService } from '../server/execution/change-set-service';
import { ContextObservatoryService } from '../server/execution/observatory';
import { diagnoseAndPersistRun, type FailureDiagnosis } from '../execution/failure-diagnosis';
import { promoteDiagnosisLearning } from '../execution/diagnosis-learning';
import { compileContext, makeCandidate } from '../context-intelligence';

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

describe('Operational Intelligence — end-to-end lifecycle', () => {
  it('connects context, provider request, workspace change, verification, diagnosis, promotion, rollback and durable reload', async () => {
    const dir = tempDir('operational-e2e-');
    const store = new ExecutionStore(path.join(dir, 'kernel.db'));
    const operational = new OperationalStore(store);
    operational.ensureSchema();
    const blobs = new ContentObjectStore(path.join(dir, 'operational'));
    const changes = new WorkspaceChangeService(operational, blobs, { onError: () => {} });
    const observatory = new ContextObservatoryService(operational);
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store,
      tools,
      verifiers: new VerifierRegistry(),
      dataDir: dir,
      hostId: 'test-host',
      workspaceChanges: changes,
      approvalTtlMs: 60 * 60_000,
    });

    const compiled = compileTask({
      userId: 'user_test',
      request: {
        request: 'Create reports/alpha.json with name and qty.',
        deliverables: [
          { path: 'reports/alpha.json', content: '{"name":"Alpha","qty":3}', criterion: 'json_keys: name, qty' },
        ],
      },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    expect(compiled.status).toBe('compiled');
    const run = kernel.createRun(compiled);

    // Context Observatory: compiled → dispatched → provider response, keyed to this run.
    const snapshot = compileContext({
      snapshotId: 'snap_e2e',
      runId: run.runId,
      turnId: 'turn_1',
      executionMode: 'agent',
      providerId: 'openai',
      modelId: 'gpt-4o',
      contextLimit: 32_000,
      outputReserve: 1_000,
      safetyMargin: 100,
      candidates: [
        makeCandidate({
          id: 'system',
          sourceType: 'system-instruction',
          content: 'Write accurate JSON deliverables.',
          provenance: 'system',
          trust: 'trusted-system',
          mandatory: true,
          tokens: 80,
        }),
        makeCandidate({
          id: 'project:alpha-spec',
          sourceType: 'project-brain',
          content: 'Alpha requires name and qty fields.',
          provenance: 'project-brain',
          trust: 'retrieved-source',
          mandatory: false,
          tokens: 40,
        }),
      ],
      toolSchemaFingerprint: 'tools-e2e',
      toolNames: ['write_file'],
      expectedTurns: 2,
      supportsCaching: false,
    }).snapshot;
    observatory.recordCompiled({
      snapshot,
      executionSurface: 'server-agent',
      objective: 'Create reports/alpha.json',
      userId: 'user_test',
      conversationId: 'conv_e2e',
      requestId: 'req_e2e',
    });
    observatory.recordDispatch('req_e2e', {
      providerId: 'openai',
      modelId: 'gpt-4o',
      messages: [{ role: 'user', content: 'Create the report' }],
      tools: [{ type: 'function', function: { name: 'write_file' } }],
    });
    observatory.recordResponse('req_e2e', { inputTokens: 180, outputTokens: 22, finishReason: 'tool_calls' });
    expect(observatory.get('req_e2e')?.manifest.measurement.label).toBe('provider_reported');

    // Execute through the real kernel; workspace mutations are captured around the tool attempt.
    await kernel.pump('worker-a', { maxSteps: 50 });
    const snapshotRun = kernel.snapshot(run.runId)!;
    expect(snapshotRun.run.status).toBe('SUCCEEDED');
    expect(snapshotRun.run.verdict).toBe('VERIFIED');
    expect(snapshotRun.artifacts.map((artifact) => artifact.path)).toContain('reports/alpha.json');

    const changeSets = changes.listChangeSets({ runId: run.runId });
    expect(changeSets.length).toBeGreaterThan(0);
    const changeSet = changeSets[0]!;
    const view = changes.inspect(changeSet.id)!;
    expect(view.entries.some((entry) => entry.path === 'reports/alpha.json' && entry.operation === 'create')).toBe(true);
    const attemptResult = snapshotRun.journal.find((entry) => entry.kind === 'attempt_result');
    expect(attemptResult?.payload.changeSetId).toBe(changeSet.id);

    // Diagnosis uses the recorded evidence and links all three capabilities.
    const diagnosis = diagnoseAndPersistRun(store, operational, run.runId, { now: 1_700_000_100_000 })!;
    expect(diagnosis.outcomeKind).toBe('verified_success');
    expect(diagnosis.primaryCause).toBeNull();
    expect(diagnosis.boundaryLinks.providerRequestIds).toContain('req_e2e');
    expect(diagnosis.boundaryLinks.contextSnapshotIds).toContain('snap_e2e');
    expect(diagnosis.boundaryLinks.changeSetIds).toContain(changeSet.id);
    expect(diagnosis.policy.automaticActions).toEqual([]);
    expect(diagnosis.trajectory.steps.some((step) => step.kind === 'provider_request')).toBe(true);
    expect(diagnosis.trajectory.steps.some((step) => step.kind === 'change_set')).toBe(true);

    // Promotion requires verification; promote staged run workspace into an isolated project target.
    const target = path.join(dir, 'project');
    fs.mkdirSync(path.join(target, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(target, 'README.md'), '# Project\n');
    const refused = changes.promote(changeSet.id, { targetRoot: target });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('VERIFICATION_REQUIRED');

    changes.updateVerification(changeSet.id, {
      build: 'passed', tests: 'passed', mandatoryPassed: true
    });
    const promoted = changes.promote(changeSet.id, { targetRoot: target });
    expect(promoted.ok).toBe(true);
    expect(promoted.code).toBe('PROMOTED');
    expect(JSON.parse(fs.readFileSync(path.join(target, 'reports', 'alpha.json'), 'utf8'))).toEqual({ name: 'Alpha', qty: 3 });

    // Newer user work is protected; the rollback conflict is recorded and visible to diagnosis.
    fs.writeFileSync(path.join(target, 'reports', 'alpha.json'), '{"name":"Alpha","qty":4,"reviewed":true}');
    const rollback = changes.rollback(changeSet.id, { allowThreeWayMerge: false });
    expect(rollback.ok).toBe(false);
    expect(rollback.code).toBe('CONFLICT');
    expect(rollback.changeSet.state).toBe('CONFLICTED');
    expect(fs.readFileSync(path.join(target, 'reports', 'alpha.json'), 'utf8')).toContain('"reviewed":true');
    expect(kernel.readRunArtifact(run.runId, 'reports/alpha.json')).toContain('"name":"Alpha"');

    const afterConflict = diagnoseAndPersistRun(store, operational, run.runId, { now: 1_700_000_120_000 })!;
    expect(afterConflict.hypotheses.some((item) => item.categoryId === 'workspace.rollback_conflict')).toBe(true);
    expect(afterConflict.outcomeKind).toBe('verified_success');

    // Simulated server restart: every operational record is still readable from the same store.
    store.close();
    const reopenedStore = new ExecutionStore(path.join(dir, 'kernel.db'));
    const reopenedOperational = new OperationalStore(reopenedStore);
    reopenedOperational.ensureSchema();
    const reopenedObservatory = new ContextObservatoryService(reopenedOperational);
    const reopenedBlobs = new ContentObjectStore(path.join(dir, 'operational'));
    const reopenedChanges = new WorkspaceChangeService(reopenedOperational, reopenedBlobs, { onError: () => {} });
    expect(reopenedObservatory.get('req_e2e')?.manifest.identity.runId).toBe(run.runId);
    expect(reopenedOperational.listDiagnoses<FailureDiagnosis>(run.runId).length).toBeGreaterThanOrEqual(1);
    expect(reopenedChanges.inspect(changeSet.id)?.changeSet.state).toBe('CONFLICTED');
    expect(reopenedChanges.listChangeSets({ runId: run.runId }).length).toBeGreaterThan(0);
    expect(reopenedOperational.listChangeSets({ state: ['CONFLICTED'] }).some((row) => row.id === changeSet.id)).toBe(true);
    expect(reopenedBlobs.get(view.entries[0]!.afterRef!)).toBeTruthy();
    expect(reopenedChanges.recover()).toEqual([]);
    reopenedStore.close();
  });

  it('does not promote a verified success diagnosis into failure learning', async () => {
    const dir = tempDir('operational-e2e-2-');
    const store = new ExecutionStore(path.join(dir, 'kernel.db'));
    const operational = new OperationalStore(store);
    operational.ensureSchema();
    const tools = new ToolRegistry();
    const kernel = new ExecutionKernel({
      store, tools, verifiers: new VerifierRegistry(), dataDir: dir, hostId: 'test-host', approvalTtlMs: 60_000,
    });
    const compiled = compileTask({
      userId: 'user_test',
      request: { request: 'Write report.', deliverables: [{ path: 'report.md', content: '# Report\n', criterion: 'contains: Report' }] },
      tools: tools.descriptors(),
      now: 1_700_000_000_000,
    });
    const run = kernel.createRun(compiled);
    await kernel.pump('worker-a');
    const diagnosis = diagnoseAndPersistRun(store, operational, run.runId, { now: 5_000 })!;
    expect(diagnosis.outcomeKind).toBe('verified_success');
    operational.confirmDiagnosis(diagnosis.id, {
      confirmed: true, correctedPrimaryCategory: null, note: null, confirmedBy: 'user_test', confirmedAt: 6_000,
    });
    const result = promoteDiagnosisLearning(operational, diagnosis.id);
    expect(result.promoted).toBe(false);
    if (!result.promoted) expect(result.reason).toBe('ineligible_outcome');
    store.close();
  });
});
