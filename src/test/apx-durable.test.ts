/**
 * APX durable execution integration.
 *
 * All of these tests use the real SQLite kernel. They prove that the snapshot
 * pins implementations, that a restart restores the inventory, that resuming
 * never substitutes a provider, and that revoking a grant applies to an older
 * run at execution time.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_SCOPE,
  RUN_SCOPE,
  cleanupApxHarnesses,
  createHarness,
  echoModule,
  echoWorkflowModule,
  restartHarness,
  setupEchoWorkflow,
} from './apx-fixtures';
import { providerKernelToolId } from '../apx/contracts';
import { readApxSnapshot } from '../apx/execution';
import { scopePath } from '../apx/scopes';

afterEach(cleanupApxHarnesses);

const WORKFLOW_INPUT = { text: 'hello' };

describe('execution snapshots', () => {
  it('journals a version-complete snapshot with the pins the run executed under', async () => {
    const harness = createHarness();
    const { workflowInstanceId } = await setupEchoWorkflow(harness);
    const result = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(result.ok).toBe(true);
    expect(result.verdict).toBe('VERIFIED');

    const snapshot = readApxSnapshot(harness.kernel.store, result.runId!);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.generationId).toMatch(/^gen_/);
    expect(snapshot!.scopePath).toBe(scopePath(RUN_SCOPE));
    expect(snapshot!.plugins.map((plugin) => `${plugin.pluginId}@${plugin.version}`)).toContain(
      'apx.echo@1.0.0',
    );
    expect(snapshot!.plugins.map((plugin) => `${plugin.pluginId}@${plugin.version}`)).toContain(
      'apx.workflows.echo@1.0.0',
    );
    expect(snapshot!.workflow?.id).toBe('echo-chain');
    expect(snapshot!.providers[0].kernelToolId).toBe(
      providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'),
    );
    expect(Object.keys(snapshot!.toolSchemaFingerprints)).toContain(snapshot!.providers[0].kernelToolId);
    expect(snapshot!.plugins.every((plugin) => plugin.configHash.length > 0)).toBe(true);

    const attempts = harness.kernel.store.listAttempts(result.runId!);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((attempt) => attempt.toolVersion === '1.0.0')).toBe(true);
  });
});

describe('restart recovery and pinned resume', () => {
  it('restores installed configuration and activation state, then resumes the pinned implementation', async () => {
    const first = createHarness();
    const { nativeInstanceId, workflowInstanceId } = await setupEchoWorkflow(first);
    const configured = first.supervisor.configure(nativeInstanceId, { prefix: 'recovered:' });
    expect(configured.ok).toBe(true);

    const started = await first.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(started.ok).toBe(true);
    expect(first.kernel.pause(started.runId!)).toBe(true);

    const second = restartHarness(first, [echoModule(), echoWorkflowModule()]);
    const recovery = await second.runtime.recover();
    expect(recovery.recovered).toBe(2);
    expect(recovery.failed).toBe(0);

    const native = second.supervisor.getInstance(nativeInstanceId);
    expect(native?.status).toBe('ACTIVE');
    expect(native?.config.prefix).toBe('recovered:');
    const workflow = second.supervisor.getInstance(workflowInstanceId);
    expect(workflow?.status).toBe('ACTIVE');
    expect(second.supervisor.workflows('agent')).toHaveLength(1);

    const resumed = await second.host.resumeRun(started.runId!);
    expect(resumed.ok).toBe(true);
    expect(resumed.status).toBe('SUCCEEDED');
    const attempts = second.kernel.store.listAttempts(started.runId!);
    expect(attempts).toHaveLength(2);
    expect(attempts.every((attempt) => attempt.toolVersion === '1.0.0')).toBe(true);
    expect(attempts[0].result.output).toMatchObject({
      ok: true,
      result: { text: 'recovered:hello' },
    });
  });

  it('pauses safely when a pinned implementation is unavailable', async () => {
    const harness = createHarness();
    const { workflowInstanceId } = await setupEchoWorkflow(harness);
    const started = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(harness.kernel.pause(started.runId!)).toBe(true);
    // Simulates the implementation not being restored after a restart.
    harness.kernel.tools.unregister(providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'));

    const resumed = await harness.host.resumeRun(started.runId!);
    expect(resumed.ok).toBe(false);
    expect(resumed.paused).toBe(true);
    expect(resumed.missing).toHaveLength(1);
    expect(harness.kernel.getRun(started.runId!)?.status).toBe('SUSPENDED');
    expect(harness.kernel.store.listAttempts(started.runId!)).toHaveLength(0);
  });
});

describe('provider updates and pins', () => {
  it('keeps an older run on its pinned version while new runs use the update', async () => {
    const harness = createHarness();
    const { nativeInstanceId, workflowInstanceId } = await setupEchoWorkflow(harness);
    const oldRun = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(harness.kernel.pause(oldRun.runId!)).toBe(true);

    // Configuration changes are versioned data: the candidate carries them and
    // the live invocation keeps reading the config it was activated with.
    expect(harness.supervisor.configure(nativeInstanceId, { prefix: 'v2:' }).ok).toBe(true);
    const updated = await harness.supervisor.update(nativeInstanceId, echoModule('1.1.0'));
    expect(updated.ok).toBe(true);
    expect(updated.status).toBe('COMMITTED');

    const resumed = await harness.host.resumeRun(oldRun.runId!);
    expect(resumed.ok).toBe(true);
    const oldAttempts = harness.kernel.store.listAttempts(oldRun.runId!);
    expect(oldAttempts.every((attempt) => attempt.toolVersion === '1.0.0')).toBe(true);
    expect(oldAttempts[0].result.output).toMatchObject({ result: { text: 'echo:hello' } });

    const newRun = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(newRun.ok).toBe(true);
    const newAttempts = harness.kernel.store.listAttempts(newRun.runId!);
    expect(newAttempts.every((attempt) => attempt.toolVersion === '1.1.0')).toBe(true);
    expect(newAttempts[0].result.output).toMatchObject({ result: { text: 'v2:hello' } });

    // Once no live run pins the old tool, retention releases it.
    harness.supervisor.releaseUnusedRetained();
    expect(harness.kernel.tools.get(providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'))).toBeNull();
    expect(harness.kernel.tools.get(providerKernelToolId('apx.echo', 'apx.echo.transform', '1.1.0'))).not.toBeNull();
  });
});

describe('revocation and older runs', () => {
  it('denies an older run when its provider permission is revoked before resume', async () => {
    const harness = createHarness();
    const { nativeInstanceId, workflowInstanceId } = await setupEchoWorkflow(harness);
    const started = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(started.ok).toBe(true);
    expect(harness.kernel.pause(started.runId!)).toBe(true);

    for (const grant of harness.supervisor.grantsFor(nativeInstanceId)) {
      expect(harness.supervisor.revokePermission(grant.id)).toBe(true);
    }

    const resumed = await harness.host.resumeRun(started.runId!);
    expect(resumed.ok).toBe(true);
    expect(resumed.result?.ok).toBe(false);
    expect(harness.kernel.getRun(started.runId!)?.status).toBe('FAILED');
    expect(
      harness.kernel.store
        .listJournal(started.runId!)
        .some((entry) => JSON.stringify(entry.payload).includes('authorization denied at execution time')),
    ).toBe(true);
  });
});

describe('read-only inspection', () => {
  it('does not execute or resume a run when its snapshot, progress or journal is read', async () => {
    const harness = createHarness();
    const { workflowInstanceId } = await setupEchoWorkflow(harness);
    const started = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(harness.kernel.pause(started.runId!)).toBe(true);
    const before = harness.kernel.store.listAttempts(started.runId!);
    harness.kernel.snapshot(started.runId!);
    harness.kernel.store.listJournal(started.runId!);
    harness.host.progress(started.runId!);
    readApxSnapshot(harness.kernel.store, started.runId!);
    expect(harness.kernel.store.listAttempts(started.runId!)).toHaveLength(before.length);
    expect(harness.kernel.getRun(started.runId!)?.status).toBe('SUSPENDED');
  });

  it('is idempotent when a completed run is resumed again', async () => {
    const harness = createHarness();
    const { workflowInstanceId } = await setupEchoWorkflow(harness);
    const started = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: WORKFLOW_INPUT,
    });
    expect(harness.kernel.pause(started.runId!)).toBe(true);
    const first = await harness.host.resumeRun(started.runId!);
    expect(first.ok).toBe(true);
    const attempts = harness.kernel.store.listAttempts(started.runId!);
    const second = await harness.host.resumeRun(started.runId!);
    expect(second.ok).toBe(true);
    expect(second.reasons.join(' ')).toContain('already terminal');
    expect(harness.kernel.store.listAttempts(started.runId!)).toHaveLength(attempts.length);
  });
});
