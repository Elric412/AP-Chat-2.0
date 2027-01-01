// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginContext, PluginContextError } from '../plugin/context';
import { PluginHost, PluginHostError } from '../plugin/host';
import { PluginHookError, PluginHookRuntime } from '../plugin/hooks';
import {
  emitPluginLifecycleEvent,
  executePluginTool,
  grantPluginPermission,
  installPlugin,
  installedPlugins,
  setPluginEnabled,
  uninstallPlugin,
} from '../plugin/runtime';
import { getToolSpec } from '../tools/registry';
import type { ToolCall } from '../types/messages';
import type { WorkspacePlugin } from '../plugin/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('PluginHost async activation state machine', () => {
  it('does not report active or mounted before async apply settles', async () => {
    const host = new PluginHost();
    const events: string[] = [];
    host.root.on('internal/plugin', (event: { type: string }) => events.push(event.type));
    const gate = deferred<() => void>();
    let disposed = false;

    host.mount({ name: 'async-plugin', apply: () => gate.promise });

    expect(host.stateOf('async-plugin')).toBe('activating');
    expect(host.isActive('async-plugin')).toBe(false);
    expect(host.isMounted('async-plugin')).toBe(true);
    expect(events).toEqual(['activating']);

    const settled = host.whenSettled('async-plugin');
    gate.resolve(() => {
      disposed = true;
    });
    await expect(settled).resolves.toBe('active');
    expect(host.isActive('async-plugin')).toBe(true);
    expect(events).toEqual(['activating', 'mounted']);

    host.unmount('async-plugin');
    expect(disposed).toBe(true);
    host.dispose();
  });

  it('rolls back and records a typed failure when async apply rejects', async () => {
    const host = new PluginHost();
    const events: string[] = [];
    host.root.on('internal/plugin', (event: { type: string }) => events.push(event.type));
    const gate = deferred<void>();

    host.mount({ name: 'rejecting', apply: () => gate.promise });
    const settled = host.whenSettled('rejecting');
    gate.reject(new Error('async boom'));

    await expect(settled).resolves.toBe('failed');
    expect(host.isMounted('rejecting')).toBe(false);
    expect(host.isActive('rejecting')).toBe(false);
    expect(host.failureLog().map((entry) => entry.message)).toContain('async boom');
    expect(events).not.toContain('mounted');
    host.dispose();
  });

  it('disposes a late async completion after unmount without resurrecting the plugin', async () => {
    const host = new PluginHost();
    const events: string[] = [];
    host.root.on('internal/plugin', (event: { type: string }) => events.push(event.type));
    const gate = deferred<() => void>();
    let disposed = false;

    host.mount({ name: 'late', apply: () => gate.promise });
    const settled = host.whenSettled('late');
    host.unmount('late');
    await expect(settled).resolves.toBeNull();

    gate.resolve(() => {
      disposed = true;
    });
    await tick();

    expect(disposed).toBe(true);
    expect(host.isMounted('late')).toBe(false);
    expect(host.isActive('late')).toBe(false);
    expect(events).not.toContain('mounted');
    host.dispose();
  });

  it('parks an activating plugin again when a required service disappears', async () => {
    const host = new PluginHost();
    const gates: Array<() => void> = [];
    let runs = 0;

    host.mount({ name: 'provider', apply: (ctx) => ctx.provide('svc', 1) });
    host.mount({
      name: 'consumer',
      inject: ['svc'],
      apply: () => {
        runs += 1;
        return new Promise<void>((resolve) => gates.push(resolve));
      },
    });

    expect(runs).toBe(1);
    expect(host.stateOf('consumer')).toBe('activating');

    host.unmount('provider');
    expect(host.stateOf('consumer')).toBe('pending');
    expect(host.inspect().find((entry) => entry.name === 'consumer')?.waitingFor).toEqual(['svc']);

    // Completing the stale activation must not make the plugin active.
    gates[0]!();
    await tick();
    expect(host.stateOf('consumer')).toBe('pending');

    host.mount({ name: 'provider', apply: (ctx) => ctx.provide('svc', 2) });
    expect(runs).toBe(2);
    const settled = host.whenSettled('consumer');
    gates[1]!();
    await expect(settled).resolves.toBe('active');
    host.dispose();
  });

  it('throws typed host and context errors with stable codes', () => {
    const host = new PluginHost();
    host.mount({ name: 'dup', apply: () => {} });
    try {
      host.mount({ name: 'dup', apply: () => {} });
      throw new Error('expected duplicate mount to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginHostError);
      expect((error as PluginHostError).code).toBe('already-mounted');
    }
    try {
      host.reload('missing');
      throw new Error('expected reload to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginHostError);
      expect((error as PluginHostError).code).toBe('not-mounted');
    }

    const ctx = new PluginContext();
    ctx.provide('svc', 1);
    try {
      ctx.provide('svc', 2);
      throw new Error('expected duplicate service to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginContextError);
      expect((error as PluginContextError).code).toBe('service-exists');
    }
    try {
      ctx.get('absent');
      throw new Error('expected missing service to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginContextError);
      expect((error as PluginContextError).code).toBe('service-missing');
    }
    ctx.dispose();
    try {
      ctx.createChild();
      throw new Error('expected disposed context to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(PluginContextError);
      expect((error as PluginContextError).code).toBe('context-disposed');
    }
    host.dispose();
  });
});

describe('PluginHookRuntime failure semantics', () => {
  it('classifies timeout and handler errors and keeps priority order', async () => {
    const runtime = new PluginHookRuntime();
    const order: string[] = [];
    runtime.register({
      id: 'slow', pluginId: 'p1', event: 'tool.execution.completed', priority: 10, timeoutMs: 10, failurePolicy: 'continue',
      handler: () => new Promise<void>((resolve) => setTimeout(resolve, 60)),
    });
    runtime.register({
      id: 'boom', pluginId: 'p2', event: 'tool.execution.completed', priority: 5, timeoutMs: 100, failurePolicy: 'continue',
      handler: () => { throw new Error('handler exploded'); },
    });
    runtime.register({
      id: 'ok', pluginId: 'p3', event: 'tool.execution.completed', priority: 1, timeoutMs: 100, failurePolicy: 'continue',
      handler: () => { order.push('ok'); },
    });

    const failures: Array<{ hookId: string; kind: string; policy: string }> = [];
    const report = await runtime.dispatch(
      'tool.execution.completed',
      { toolName: 'x' },
      { onFailure: (failure) => { failures.push({ hookId: failure.hookId, kind: failure.kind, policy: failure.policy }); } },
    );

    expect(order).toEqual(['ok']);
    expect(report.failures.map((failure) => [failure.hookId, failure.kind])).toEqual([
      ['slow', 'timeout'],
      ['boom', 'error'],
    ]);
    expect(failures).toEqual([
      { hookId: 'slow', kind: 'timeout', policy: 'continue' },
      { hookId: 'boom', kind: 'error', policy: 'continue' },
    ]);
    expect(report.executed.map((entry) => entry.hookId)).toEqual(['slow', 'boom', 'ok']);
  });

  it('awaits an async onFailure before running the next hook or resolving', async () => {
    const runtime = new PluginHookRuntime();
    const order: string[] = [];
    runtime.register({
      id: 'first', pluginId: 'p1', event: 'plugin.disabled', priority: 2, timeoutMs: 100, failurePolicy: 'disable',
      handler: () => { throw new Error('nope'); },
    });
    runtime.register({
      id: 'second', pluginId: 'p2', event: 'plugin.disabled', priority: 1, timeoutMs: 100, failurePolicy: 'continue',
      handler: () => { order.push('second-ran'); },
    });

    let observerDone = false;
    const report = await runtime.dispatch('plugin.disabled', {}, {
      onFailure: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        observerDone = true;
        order.push('observer-settled');
      },
    });

    expect(observerDone).toBe(true);
    expect(order).toEqual(['observer-settled', 'second-ran']);
    expect(report.failures[0]?.policy).toBe('disable');
  });

  it('throws PluginHookError for fail policy with typed failure details', async () => {
    const runtime = new PluginHookRuntime();
    runtime.register({
      id: 'strict', pluginId: 'p1', event: 'tool.invocation.requested', priority: 0, timeoutMs: 50, failurePolicy: 'fail',
      handler: () => { throw new Error('closed'); },
    });
    let caught: unknown;
    try {
      await runtime.dispatch('tool.invocation.requested', { toolName: 'x' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginHookError);
    const failure = (caught as PluginHookError).failure;
    expect(failure).toMatchObject({ hookId: 'strict', pluginId: 'p1', policy: 'fail', kind: 'error' });
  });

  it('skips every hook when the dispatch signal is already aborted', async () => {
    const runtime = new PluginHookRuntime();
    const handler = () => { throw new Error('must not run'); };
    runtime.register({
      id: 'skipped', pluginId: 'p1', event: 'plugin.disabled', priority: 0, timeoutMs: 50, failurePolicy: 'fail', handler,
    });
    const controller = new AbortController();
    controller.abort();
    const report = await runtime.dispatch('plugin.disabled', {}, { signal: controller.signal });
    expect(report.executed).toEqual([]);
    expect(report.skipped.map((entry) => entry.hookId)).toEqual(['skipped']);
  });
});

describe('workspace plugin hook policies', () => {
  const cleanup = new Set<string>();

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    for (const id of cleanup) uninstallPlugin(id);
    cleanup.clear();
  });

  function call(toolName: string): ToolCall {
    return { id: `call-${toolName}`, toolName, arguments: {}, status: 'executing' };
  }

  function hookPlugin(id: string, failurePolicy: 'fail' | 'disable'): WorkspacePlugin {
    const target = `${id.replace(/-/g, '_')}_target`;
    const main = `${id.replace(/-/g, '_')}_main`;
    const base = {
      id,
      name: id,
      version: '1.0.0',
      description: 'Hook policy test plugin.',
      category: 'general' as const,
      permissions: [{ permission: 'capability.invoke' as const, reason: 'Run plugin tools', required: true }],
    };
    const tool = (name: string) => ({
      kind: 'composite' as const,
      name,
      description: 'Composite test tool.',
      inputSchema: { type: 'object', properties: {} },
      steps: [{ tool: 'read_file', arguments: { path: 'a.txt' } }],
      output: '{{steps.0}}',
    });
    return {
      ...base,
      contributions: {
        tools: [tool(target), tool(main)],
        skills: [],
        commands: [],
        panels: [],
        prompt: [],
        hooks: [{
          id: 'on-invoke',
          event: 'tool.invocation.requested',
          action: { type: 'tool', tool: target },
          failurePolicy,
          timeoutMs: 500,
        }],
      },
    };
  }

  function activate(plugin: WorkspacePlugin): void {
    cleanup.add(plugin.id);
    const installed = installPlugin(plugin, 'authoring');
    expect(installed.ok, installed.errors.join('; ')).toBe(true);
    expect(installed.status).toBe('PERMISSION_REVIEW');
    expect(grantPluginPermission(plugin.id, 'capability.invoke').ok).toBe(true);
    const enabled = setPluginEnabled(plugin.id, true);
    expect(enabled.ok, enabled.errors.join('; ')).toBe(true);
    expect(enabled.status).toBe('ACTIVE');
  }

  it('fail policy blocks the tool before its side effect runs', async () => {
    const plugin = hookPlugin('hook-fail-plugin', 'fail');
    activate(plugin);
    const main = 'hook_fail_plugin_main';
    expect(getToolSpec(main)).toBeTruthy();

    const dispatched: string[] = [];
    const result = await executePluginTool(main, call(main), {
      dispatch: async (nested) => {
        dispatched.push(nested.toolName);
        return { toolCallId: nested.id, output: 'dispatching', isError: false };
      },
    });

    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('hook "on-invoke" failed');
    expect(dispatched).toEqual([]);
  });

  it('disable policy is committed before dispatch resolves', async () => {
    const plugin = hookPlugin('hook-disable-plugin', 'disable');
    activate(plugin);
    const main = 'hook_disable_plugin_main';
    expect(getToolSpec(main)).toBeTruthy();

    const report = await emitPluginLifecycleEvent('tool.invocation.requested', { toolName: 'probe' });

    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]).toMatchObject({ policy: 'disable', hookId: 'on-invoke' });
    expect(installedPlugins().find((entry) => entry.manifest.id === plugin.id)?.enabled).toBe(false);
    expect(getToolSpec(main)).toBeUndefined();
  });
});
