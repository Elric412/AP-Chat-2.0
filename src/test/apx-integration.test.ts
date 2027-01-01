// @vitest-environment jsdom
/**
 * APX integration with existing ap-chat systems.
 *
 * These tests deliberately import the model-facing tool registry and the
 * existing replay engine: APX must compose with them, not shadow them.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_SCOPE,
  RUN_SCOPE,
  cleanupApxHarnesses,
  createHarness,
  echoModule,
  echoWorkflow,
  setupEchoWorkflow,
} from './apx-fixtures';
import { createCompositionFactory } from '../apx/composition';
import { allToolDefinitions, getToolSpec, mountedToolPlugins } from '../tools/registry';
import { reconstructRun, simulateRun } from '../execution/replay';
import { providerKernelToolId } from '../apx/contracts';

afterEach(cleanupApxHarnesses);

describe('Chat mode', () => {
  it('does not activate the extension ecosystem and leaves the model tool registry untouched', async () => {
    const harness = createHarness();
    const builtinPlugins = mountedToolPlugins();
    const builtinTools = allToolDefinitions().length;
    const webSearch = getToolSpec('web_search');

    const echo = echoModule();
    const rejected = await harness.supervisor.install(echo, {
      scope: APP_SCOPE,
      profile: 'chat',
      autoApproveHost: true,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.join(' ')).toContain('not active in profile chat');

    const invocation = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'chat',
      capabilityId: 'apx.echo.transform',
      input: { text: 'hi' },
    });
    expect(invocation.ok).toBe(false);
    expect(invocation.runId).toBeNull();

    expect(harness.supervisor.listInstances()).toHaveLength(0);
    expect(harness.supervisor.activeGeneration()).toBeNull();
    expect(harness.kernel.tools.get(providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0'))).toBeNull();

    expect(mountedToolPlugins()).toEqual(builtinPlugins);
    expect(allToolDefinitions()).toHaveLength(builtinTools);
    expect(getToolSpec('web_search')).toBe(webSearch);
  });
});

describe('Dynamic Capability Factory', () => {
  it('runs a temporary composition through the kernel, then saves a validated extension', async () => {
    const harness = createHarness();
    await setupEchoWorkflow(harness);
    const factory = createCompositionFactory({ host: harness.host, supervisor: harness.supervisor });
    const artifactsBefore = harness.supervisor.listArtifacts().length;

    // Level 1 — run-scoped, never installed.
    const composed = factory.composeRunScoped({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      workflow: echoWorkflow(),
    });
    expect(composed.ok).toBe(true);
    const run = await composed.composition!.execute({ text: 'composed' });
    expect(run.ok).toBe(true);
    expect(run.verdict).toBe('VERIFIED');
    expect(harness.kernel.store.listAttempts(run.runId!)).toHaveLength(2);
    expect(harness.supervisor.listArtifacts()).toHaveLength(artifactsBefore);
    composed.composition!.dispose();
    await expect(composed.composition!.execute({ text: 'gone' })).rejects.toThrow(/no longer available/);

    // Level 1 is refused in Chat mode.
    const chatComposition = factory.composeRunScoped({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'chat',
      workflow: echoWorkflow(),
    });
    expect(chatComposition.ok).toBe(false);
    expect(chatComposition.problems.join(' ')).toContain('inactive');

    // Level 2 — approval is mandatory, then the existing capability factory
    // validates schemas and contract tests before a normal install.
    const saved = factory.composeRunScoped({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      workflow: echoWorkflow(),
    });
    expect(saved.ok).toBe(true);
    const unapproved = await factory.saveAsExtension({
      compositionId: saved.composition!.id,
      principal: 'agent',
      approvedBy: null,
    });
    expect(unapproved.ok).toBe(false);
    expect(unapproved.problems.join(' ')).toContain('approval');

    const approved = await factory.saveAsExtension({
      compositionId: saved.composition!.id,
      principal: 'agent',
      approvedBy: 'operator',
    });
    expect(approved.ok).toBe(true);
    const entries = harness.supervisor.workflows('agent');
    expect(entries.length).toBeGreaterThanOrEqual(2);
    const savedEntry = entries.find((entry) => entry.instanceId === approved.install?.instanceId);
    expect(savedEntry).toBeDefined();
    const savedRun = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: savedEntry!.instanceId,
      input: { text: 'saved' },
    });
    expect(savedRun.ok).toBe(true);
  });

  it('refuses a composition that references an unknown capability', () => {
    const harness = createHarness();
    const factory = createCompositionFactory({ host: harness.host, supervisor: harness.supervisor });
    const unknown = echoWorkflow();
    unknown.steps[0].capability = { id: 'apx.not.installed' };
    const composed = factory.composeRunScoped({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      workflow: unknown,
    });
    expect(composed.ok).toBe(false);
    expect(composed.problems.join(' ')).toContain('apx.not.installed');
  });
});

describe('Observability and replay', () => {
  it('reconstructs and simulates an APX run without executing anything', async () => {
    const harness = createHarness();
    const { workflowInstanceId } = await setupEchoWorkflow(harness);
    const result = await harness.host.invokeWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      instanceId: workflowInstanceId,
      input: { text: 'replay' },
    });
    expect(result.ok).toBe(true);
    const attemptsBefore = harness.kernel.store.listAttempts(result.runId!);

    const reconstruction = reconstructRun(harness.kernel.store, result.runId!);
    expect(reconstruction).not.toBeNull();
    expect(reconstruction!.compatibility.status).toBe('compatible');
    expect(reconstruction!.timeline.some((entry) => entry.kind === 'apx_snapshot')).toBe(true);

    const simulation = simulateRun(harness.kernel.store, result.runId!, {
      verifiers: harness.kernel.verifiers,
    });
    expect(simulation).not.toBeNull();
    expect(simulation!.executedToolCalls).toBe(0);
    expect(simulation!.verdict).toBe('VERIFIED');
    expect(harness.kernel.store.listAttempts(result.runId!)).toHaveLength(attemptsBefore.length);
  });
});
