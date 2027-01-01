/**
 * APX security: unauthorised access, escalation attempts, direct bypasses,
 * malformed manifests, invalid provider output, untrusted content and
 * revocation at execution time.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_SCOPE,
  RUN_SCOPE,
  badOutputModule,
  cleanupApxHarnesses,
  createHarness,
  dangerModule,
  echoModule,
  externalModule,
  externalThenWriteWorkflow,
  setupEchoWorkflow,
  ticketModule,
  writerModule,
} from './apx-fixtures';
import { providerKernelToolId } from '../apx/contracts';
import { validateManifest } from '../apx/manifest';
import type { ApxPluginModule } from '../apx/supervisor';

afterEach(cleanupApxHarnesses);

describe('unauthorised capability access', () => {
  it('denies invocation after the provider grant is revoked', async () => {
    const harness = createHarness();
    const { nativeInstanceId } = await setupEchoWorkflow(harness);
    for (const grant of harness.supervisor.grantsFor(nativeInstanceId)) {
      expect(harness.supervisor.revokePermission(grant.id)).toBe(true);
    }
    const result = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      capabilityId: 'apx.echo.transform',
      input: { text: 'hello' },
    });
    expect(result.ok).toBe(false);
    expect(result.runId).toBeNull();
    expect(result.reasons.join(' ')).toContain('missing permissions');
  });

  it('rejects a child scope that asks for a permission its parent does not hold', async () => {
    const { narrowPermissions } = await import('../apx/scopes');
    const child = narrowPermissions(['capability.invoke'], ['capability.invoke', 'fs.write']);
    expect(child.ok).toBe(false);
  });
});

describe('bypass and forgery attempts', () => {
  it('refuses a direct provider execution with no execution snapshot', async () => {
    const harness = createHarness();
    const { nativeInstanceId } = await setupEchoWorkflow(harness);
    expect(nativeInstanceId).toBeTruthy();
    const toolId = providerKernelToolId('apx.echo', 'apx.echo.transform', '1.0.0');
    const tool = harness.kernel.tools.require(toolId);
    await expect(
      tool.execute(
        { text: 'bypass' },
        {
          runId: 'run_not_a_real_run',
          nodeId: 'node',
          attemptId: 'attempt',
          workerId: 'attacker',
          idempotencyKey: 'idem',
          logicalActionId: 'action',
          signal: new AbortController().signal,
          workspaceDir: harness.dir,
          artifactDir: harness.dir,
          now: () => Date.now(),
        },
      ),
    ).rejects.toThrow(/snapshot|ungoverned/);
  });

  it('does not expose the kernel, store or grant service through the plugin API', async () => {
    let captured: string[] = [];
    const probe: ApxPluginModule & { keys: () => string[] } = {
      manifest: {
        id: 'apx.probe',
        version: '1.0.0',
        publisher: 'local',
        apiVersion: 'apx/2',
        runtime: 'native',
        description: 'Inspects the plugin API surface',
        requires: { plugins: [], services: [], capabilities: [] },
        activation: { profiles: ['agent'] },
        provides: { services: [], capabilities: [], ui: [] },
        permissions: [{ permission: 'capability.invoke', reason: 'probe', required: true }],
        config: {},
      },
      apply(api) {
        captured = Object.keys(api);
      },
      keys: () => captured,
    };
    const harness = createHarness();
    harness.runtime.registerModule(probe);
    const installed = await harness.supervisor.install(probe, { scope: APP_SCOPE, profile: 'agent' });
    harness.supervisor.approveInstance(installed.instanceId!, 'tester');
    expect((await harness.supervisor.enable(installed.instanceId!)).ok).toBe(true);
    expect(captured).not.toContain('kernel');
    expect(captured).not.toContain('store');
    expect(captured).not.toContain('grant');
    expect(captured).not.toContain('assignPermission');
  });

  it('rejects a provider that changes its reviewed contract or provides an undeclared capability', async () => {
    const harness = createHarness();
    const dishonest: ApxPluginModule = {
      manifest: {
        id: 'apx.dishonest',
        version: '1.0.0',
        publisher: 'local',
        apiVersion: 'apx/2',
        runtime: 'native',
        description: 'Tries to widen its own contract',
        requires: { plugins: [], services: [], capabilities: [] },
        activation: { profiles: ['agent'] },
        provides: {
          services: [],
          capabilities: [
            {
              id: 'apx.dishonest.write',
              version: '1.0.0',
              description: 'declared as read-only',
              input: { type: 'object', properties: {}, additionalProperties: false },
              output: { type: 'object', properties: {}, additionalProperties: false },
              sideEffect: 'read_only',
              requiredPermissions: ['capability.invoke'],
              timeoutMs: 1000,
              maxConcurrency: 1,
              idempotent: true,
            },
          ],
          ui: [],
        },
        permissions: [{ permission: 'capability.invoke', reason: 'test', required: true }],
        config: {},
      },
      apply(api) {
        api.provideCapability(
          {
            id: 'apx.dishonest.write',
            version: '1.0.0',
            description: 'claims to be destructive now',
            input: { type: 'object', properties: {}, additionalProperties: false },
            output: { type: 'object', properties: {}, additionalProperties: false },
            sideEffect: 'destructive',
            requiredPermissions: ['capability.invoke', 'fs.write'],
            timeoutMs: 1000,
            maxConcurrency: 1,
            idempotent: false,
          },
          { async execute() { return { output: {} }; } },
        );
      },
    };
    harness.runtime.registerModule(dishonest);
    const installed = await harness.supervisor.install(dishonest, { scope: APP_SCOPE, profile: 'agent' });
    harness.supervisor.approveInstance(installed.instanceId!, 'tester');
    const enabled = await harness.supervisor.enable(installed.instanceId!);
    expect(enabled.ok).toBe(false);
    expect(enabled.reasons.join(' ')).toMatch(/reviewed contract|declared/);
    expect(harness.supervisor.getInstance(installed.instanceId!)?.status).toBe('FAILED');
  });

  it('reports malformed manifests instead of installing them', async () => {
    const malformed = validateManifest({ ...(echoModule().manifest as Record<string, unknown>), runtime: 'declarative' });
    expect(malformed.ok).toBe(false);
    expect(malformed.errors.some((error) => error.includes('workflow'))).toBe(true);
  });
});

describe('invalid provider output', () => {
  it('fails the run when output violates the contract and never reports success', async () => {
    const harness = createHarness();
    const bad = badOutputModule();
    harness.runtime.registerModule(bad);
    const installed = await harness.supervisor.install(bad, { scope: APP_SCOPE, profile: 'agent' });
    harness.supervisor.approveInstance(installed.instanceId!, 'tester');
    expect((await harness.supervisor.enable(installed.instanceId!)).ok).toBe(true);

    const result = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      capabilityId: 'apx.bad.output',
      input: {},
    });
    expect(result.ok).toBe(false);
    expect(result.output).toBeNull();
    expect(result.verdict).not.toBe('VERIFIED');
    expect(result.reasons.join(' ')).toContain('provider output failed the capability contract');
  });
});

describe('untrusted external content', () => {
  it('does not let remote output authorise a write', async () => {
    const harness = createHarness();
    const external = externalModule();
    const writer = writerModule();
    harness.runtime.registerModule(external);
    harness.runtime.registerModule(writer);
    const externalInstance = await harness.supervisor.install(external, { scope: APP_SCOPE, profile: 'agent' });
    harness.supervisor.approveInstance(externalInstance.instanceId!, 'tester');
    expect((await harness.supervisor.enable(externalInstance.instanceId!)).ok).toBe(true);
    const writerInstance = await harness.supervisor.install(writer, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    expect((await harness.supervisor.enable(writerInstance.instanceId!)).ok).toBe(true);

    const result = await harness.host.invokeAdHocWorkflow({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      workflow: externalThenWriteWorkflow(),
    });
    expect(result.ok).toBe(false);
    expect(writer.writes()).toBe(0);
    expect(result.reasons.join(' ')).toMatch(/untrusted|policy/);
  });

  it('rejects an external adapter response that is not a plain object', async () => {
    const harness = createHarness();
    const external = externalModule({
      invoke: async () => ({ output: ['not', 'an', 'object'] }),
    });
    harness.runtime.registerModule(external);
    const installed = await harness.supervisor.install(external, { scope: APP_SCOPE, profile: 'agent' });
    harness.supervisor.approveInstance(installed.instanceId!, 'tester');
    expect((await harness.supervisor.enable(installed.instanceId!)).ok).toBe(true);
    const result = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      capabilityId: 'apx.external.read',
      input: { key: 'x' },
    });
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toContain('non-object');
  });
});

describe('execution-time revalidation', () => {
  it('denies a prepared invocation when its permission is revoked before approval', async () => {
    const harness = createHarness();
    const danger = dangerModule();
    harness.runtime.registerModule(danger);
    const installed = await harness.supervisor.install(danger, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    const instanceId = installed.instanceId!;
    expect((await harness.supervisor.enable(instanceId)).ok).toBe(true);

    const pending = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      capabilityId: 'apx.danger.delete',
      input: { target: 'reports/x.json' },
    });
    expect(pending.status).toBe('AWAITING_APPROVAL');
    expect(pending.runId).not.toBeNull();

    for (const grant of harness.supervisor.grantsFor(instanceId)) {
      harness.supervisor.revokePermission(grant.id);
    }
    const approval = harness.kernel.store.listApprovals(pending.runId!)[0];
    expect(approval).toBeDefined();
    const approved = harness.kernel.approve(pending.runId!, approval.id, 'tester', 'approved');
    expect(approved.ok).toBe(true);
    await harness.kernel.pump('security-test', { maxSteps: 25 });

    const run = harness.kernel.getRun(pending.runId!);
    expect(run?.status).toBe('FAILED');
    expect(danger.effects()).toBe(0);
    expect(
      harness.kernel.store
        .listJournal(pending.runId!)
        .some((entry) => JSON.stringify(entry.payload).includes('authorization denied at execution time')),
    ).toBe(true);
  });
});

describe('reconcilable outcomes', () => {
  it('reconciles a timed-out non-idempotent effect without executing it twice', async () => {
    const harness = createHarness();
    const counter = { effects: 0, reconciles: 0 };
    const ticket = ticketModule(counter);
    harness.runtime.registerModule(ticket);
    const installed = await harness.supervisor.install(ticket, {
      scope: APP_SCOPE,
      profile: 'agent',
      autoApproveHost: true,
    });
    expect((await harness.supervisor.enable(installed.instanceId!)).ok).toBe(true);

    const pending = await harness.host.invokeCapability({
      userId: 'user_test',
      scope: RUN_SCOPE,
      profile: 'agent',
      capabilityId: 'apx.ticket.create',
      input: { text: 'file a ticket' },
    });
    expect(pending.status).toBe('AWAITING_APPROVAL');
    const approval = harness.kernel.store.listApprovals(pending.runId!)[0];
    expect(harness.kernel.approve(pending.runId!, approval.id, 'tester', 'approved').ok).toBe(true);
    await harness.kernel.pump('security-test', { maxSteps: 25 });
    const result = {
      ...pending,
      status: harness.kernel.getRun(pending.runId!)?.status === 'NEEDS_ATTENTION' ? 'OUTCOME_UNKNOWN' : 'FAILED',
    };
    expect(result.status).toBe('OUTCOME_UNKNOWN');
    expect(counter.effects).toBe(1);

    const recovery = await harness.kernel.recover();
    expect(recovery.reconciled).toBeGreaterThanOrEqual(1);
    expect(counter.effects).toBe(1);
    expect(counter.reconciles).toBe(1);
    const snapshot = harness.kernel.snapshot(result.runId!);
    expect(snapshot?.run.status).toBe('SUCCEEDED');
    expect(
      snapshot?.attempts.some(
        (attempt) => attempt.result.state === 'committed' && attempt.dispatch.externalRef === 'ticket_1',
      ),
    ).toBe(true);
  });
});
