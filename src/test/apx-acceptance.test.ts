/**
 * The APX acceptance gate (mission §20).
 *
 * Every step runs against the real supervisor, registry, kernel, SQLite journal
 * and on-disk APX inventory. No execution, permission or lifecycle behaviour is
 * mocked.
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

afterEach(cleanupApxHarnesses);

describe('APX acceptance gate', () => {
  it('activates, executes, disables, disposes, re-enables, restarts and revokes safely', async () => {
    const harness = createHarness();

    // 1–3. A built-in plugin provides a service and a tool; a declarative
    // plugin depends on that service and contributes a workflow.
    const { nativeInstanceId, workflowInstanceId, echoModule: echo } = await setupEchoWorkflow(harness);
    expect(harness.supervisor.workflows('agent')).toHaveLength(1);
    expect(harness.supervisor.workflows('research')).toHaveLength(0);

    // 4–8. Agent-only, standard kernel pipeline, validated, persisted with a
    // version-complete snapshot.
    const first = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'hello' },
    });
    expect(first.ok).toBe(true);
    expect(first.verdict).toBe('VERIFIED');
    const snapshot = readApxSnapshot(harness.kernel.store, first.runId!);
    expect(snapshot).not.toBeNull();
    expect(snapshot!.plugins.map((plugin) => `${plugin.pluginId}@${plugin.version}`)).toEqual(
      expect.arrayContaining(['apx.echo@1.0.0', 'apx.workflows.echo@1.0.0']),
    );
    expect(snapshot!.providers[0].kernelToolId).toBe(
      providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'),
    );
    expect(harness.kernel.store.listAttempts(first.runId!)).toHaveLength(2);

    // 9–10. Disabling the declarative plugin withdraws its contribution.
    expect((await harness.supervisor.disable(workflowInstanceId)).ok).toBe(true);
    expect(harness.supervisor.workflows('agent')).toHaveLength(0);
    const blocked = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'hello' },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.runId).toBeNull();
    expect(harness.supervisor.activeGeneration()!.providers.map((provider) => provider.capability.id)).not.toContain(
      'apx.workflows.echo',
    );

    // 11. Disposing the built-in plugin runs its reversible effects, publishes
    // a generation without its service and leaves exactly one registration when
    // it is activated again.
    expect((await harness.supervisor.disable(nativeInstanceId)).ok).toBe(true);
    expect(echo.disposals()).toBe(1);
    expect(
      harness.supervisor.activeGeneration()!.services.some((service) => service.name === 'echo.service'),
    ).toBe(false);
    expect(harness.kernel.tools.get(providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'))).toBeNull();

    expect((await harness.supervisor.enable(nativeInstanceId)).ok).toBe(true);
    expect(echo.disposals()).toBe(1);
    expect(
      harness.supervisor
        .activeGeneration()!
        .providers.filter(
          (provider) => provider.capability.id === 'apx.echo.transform' && provider.instanceId === nativeInstanceId,
        ),
    ).toHaveLength(1);
    expect(
      harness.supervisor.activeGeneration()!.services.some((service) => service.name === 'echo.service'),
    ).toBe(true);

    // 12–13. Re-enabling the declarative plugin restores exactly one active
    // contribution and it executes again.
    expect((await harness.supervisor.enable(workflowInstanceId)).ok).toBe(true);
    expect(
      harness.supervisor.workflows('agent').filter((entry) => entry.instanceId === workflowInstanceId),
    ).toHaveLength(1);
    const second = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'again' },
    });
    expect(second.ok).toBe(true);

    // A paused run exists before the restart; it must resume on its pinned
    // compatible implementation afterwards.
    const previous = await harness.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'pinned' },
    });
    expect(previous.ok).toBe(true);
    expect(harness.kernel.pause(previous.runId!)).toBe(true);
    expect(harness.supervisor.configure(nativeInstanceId, { prefix: 'recovered:' }).ok).toBe(true);

    // 14–15. Restart with the same durable stores; config and activation state
    // recover without reinstalling or re-approving anything.
    const restarted = restartHarness(harness, [echoModule(), echoWorkflowModule()]);
    const recovery = await restarted.runtime.recover();
    expect(recovery).toMatchObject({ recovered: 2, failed: 0 });
    expect(restarted.supervisor.getInstance(nativeInstanceId)?.status).toBe('ACTIVE');
    expect(restarted.supervisor.getInstance(nativeInstanceId)?.config.prefix).toBe('recovered:');
    expect(restarted.supervisor.getInstance(workflowInstanceId)?.status).toBe('ACTIVE');
    expect(restarted.supervisor.workflows('agent')).toHaveLength(1);

    const afterRestart = await restarted.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'hello' },
    });
    expect(afterRestart.ok).toBe(true);
    expect(restarted.kernel.store.listAttempts(afterRestart.runId!)[0].result.output).toMatchObject({
      result: { text: 'recovered:hello' },
    });

    // 16–17. Resume the previous run on the pinned implementation.
    const resumed = await restarted.host.resumeRun(previous.runId!);
    expect(resumed.ok).toBe(true);
    const pinnedSnapshot = readApxSnapshot(restarted.kernel.store, previous.runId!);
    const previousAttempts = restarted.kernel.store.listAttempts(previous.runId!);
    expect(previousAttempts).toHaveLength(2);
    expect(previousAttempts.every((attempt) => attempt.toolId === pinnedSnapshot!.providers[0].kernelToolId)).toBe(
      true,
    );
    expect(previousAttempts.every((attempt) => attempt.toolVersion === '1.0.0')).toBe(true);

    // 18–19. Revoking a permission denies a later invocation of the older run
    // and of brand-new runs.
    const beforeRevoke = await restarted.host.startWorkflowRun({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'revoked' },
    });
    expect(beforeRevoke.ok).toBe(true);
    expect(restarted.kernel.pause(beforeRevoke.runId!)).toBe(true);
    for (const grant of restarted.supervisor.grantsFor(nativeInstanceId)) {
      expect(restarted.supervisor.revokePermission(grant.id)).toBe(true);
    }

    const denied = await restarted.host.resumeRun(beforeRevoke.runId!);
    expect(denied.ok).toBe(true);
    expect(denied.result?.ok).toBe(false);
    expect(restarted.kernel.getRun(beforeRevoke.runId!)?.status).toBe('FAILED');
    expect(
      restarted.kernel.store
        .listJournal(beforeRevoke.runId!)
        .some((entry) => JSON.stringify(entry.payload).includes('authorization denied')),
    ).toBe(true);

    const fresh = await restarted.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'denied' },
    });
    expect(fresh.ok).toBe(false);
    expect(fresh.runId).toBeNull();
    expect(fresh.reasons.join(' ')).toContain('permission');
  });
});
