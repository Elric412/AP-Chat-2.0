import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginContext } from '../plugin/context';
import { PluginHost, type Plugin } from '../plugin/host';
import {
  getToolSpec,
  mountToolPlugin,
  selectTools,
  unmountToolPlugin,
  TOOLS_SERVICE_NAME,
  type ToolRegistry,
  type ToolSpec,
} from '../tools/registry';

describe('plugin context', () => {
  it('runs disposers in reverse registration order', () => {
    const ctx = new PluginContext();
    const order: string[] = [];
    ctx.effect(() => () => order.push('first'));
    ctx.effect(() => () => order.push('second'));
    ctx.dispose();
    expect(order).toEqual(['second', 'first']);
  });

  it('rejects a duplicate service instead of shadowing it', () => {
    const ctx = new PluginContext();
    ctx.provide('svc', 1);
    expect(() => ctx.provide('svc', 2)).toThrow(/already provided/);
  });

  it('withdraws a provided service on dispose', () => {
    const ctx = new PluginContext();
    ctx.provide('svc', 1);
    ctx.dispose();
    expect(() => ctx.get('svc')).toThrow(/not available/);
  });

  it('fails loud on an unknown service', () => {
    expect(() => new PluginContext().get('missing')).toThrow(/not available/);
  });

  it('resolves services from the parent context', () => {
    const parent = new PluginContext();
    parent.provide('shared', 'value');
    expect(new PluginContext(parent).get('shared')).toBe('value');
  });
});

describe('hooks', () => {
  it('threads a replacement through a waterfall', async () => {
    const ctx = new PluginContext();
    ctx.on('prompt', async (value: string, next: (v?: string) => Promise<string>) => next(`${value}+a`));
    ctx.on('prompt', async (value: string, next: (v?: string) => Promise<string>) => next(`${value}+b`));
    await expect(ctx.waterfall('prompt', 'base')).resolves.toBe('base+a+b');
  });

  it('short-circuits when a listener does not call next', async () => {
    const ctx = new PluginContext();
    const later = vi.fn();
    ctx.on('prompt', async () => 'stopped');
    ctx.on('prompt', later);
    await expect(ctx.waterfall('prompt', 'base')).resolves.toBe('stopped');
    expect(later).not.toHaveBeenCalled();
  });

  it('bails on the first defined answer', async () => {
    const ctx = new PluginContext();
    ctx.on('ask', async () => undefined);
    ctx.on('ask', async () => 'first');
    ctx.on('ask', async () => 'second');
    await expect(ctx.bail('ask')).resolves.toBe('first');
  });

  it('drops listeners on dispose', () => {
    const ctx = new PluginContext();
    const listener = vi.fn();
    ctx.on('event', listener);
    ctx.dispose();
    ctx.emit('event');
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('plugin host', () => {
  it('rejects mounting the same plugin twice', () => {
    const host = new PluginHost();
    const plugin: Plugin = { name: 'a', apply: () => {} };
    host.mount(plugin);
    expect(() => host.mount(plugin)).toThrow(/already mounted/);
    host.dispose();
  });

  it('rolls back a plugin whose apply throws', () => {
    const host = new PluginHost();
    expect(() =>
      host.mount({
        name: 'broken',
        apply(ctx) {
          ctx.provide('leaked', true);
          throw new Error('boom');
        },
      }),
    ).toThrow(/boom/);
    expect(host.isMounted('broken')).toBe(false);
    expect(host.root.has('leaked')).toBe(false);
  });

  it('unmounts in reverse order and is idempotent', () => {
    const host = new PluginHost();
    const order: string[] = [];
    for (const name of ['one', 'two']) {
      host.mount({ name, apply: (ctx) => ctx.effect(() => () => order.push(name)) });
    }
    host.dispose();
    expect(order).toEqual(['two', 'one']);
    host.unmount('one');
    expect(order).toEqual(['two', 'one']);
  });
});

describe('tool registry plugin', () => {
  const spec: ToolSpec = {
    capability: 'system',
    gate: 'sandbox',
    definition: {
      name: 'test_plugin_tool',
      description: 'A tool contributed by a plugin.',
      parameters: { type: 'object', properties: {} },
      requiresApproval: false,
    },
  };

  const toolPlugin = (name: string): Plugin => ({
    name,
    apply(ctx) {
      const registry = ctx.get<ToolRegistry>(TOOLS_SERVICE_NAME);
      ctx.effect(() => registry.register(spec));
    },
  });

  afterEach(() => {
    unmountToolPlugin('test/tools');
    unmountToolPlugin('test/dup-a');
    unmountToolPlugin('test/dup-b');
  });

  it('adds and withdraws a tool with its plugin', () => {
    expect(getToolSpec('test_plugin_tool')).toBeUndefined();
    mountToolPlugin(toolPlugin('test/tools'));
    expect(getToolSpec('test_plugin_tool')?.definition.name).toBe('test_plugin_tool');
    unmountToolPlugin('test/tools');
    expect(getToolSpec('test_plugin_tool')).toBeUndefined();
  });

  it('rejects a duplicate tool name', () => {
    mountToolPlugin(toolPlugin('test/dup-a'));
    expect(() => mountToolPlugin(toolPlugin('test/dup-b'))).toThrow(/already registered/);
    unmountToolPlugin('test/dup-a');
    expect(getToolSpec('test_plugin_tool')).toBeUndefined();
  });

  it('keeps gate authorization intact after the migration', () => {
    const names = (ctx: Parameters<typeof selectTools>[0]) =>
      selectTools(ctx).definitions.map((definition) => definition.name);

    expect(names({ webSearchEnabled: false, sandboxEnabled: false })).not.toContain('run_code');
    expect(names({ webSearchEnabled: true, sandboxEnabled: false })).toContain('web_search');
    expect(names({ webSearchEnabled: false, sandboxEnabled: true })).toContain('run_code');
    expect(names({ webSearchEnabled: false, sandboxEnabled: false, memoryEnabled: false })).not.toContain('memory_write');
    expect(names({ webSearchEnabled: false, sandboxEnabled: false, memoryEnabled: true })).toContain('memory_write');
  });
});
