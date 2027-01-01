// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PluginContext } from '../plugin/context';
import { PluginHost } from '../plugin/host';
import { PLUGIN_CATALOG } from '../plugin/catalog';
import { validatePluginManifest } from '../plugin/schema';
import { runPluginTool } from '../plugin/execute';
import { exportInstalledPlugins, importInstalledPlugins, readInstalledPlugins } from '../plugin/store';
import {
  executePluginTool,
  exportPlugins,
  getPluginSnapshot,
  importPlugins,
  installPlugin,
  installedPlugins,
  pluginCommands,
  pluginPanels,
  pluginPromptFragments,
  pluginSkills,
  pluginToolRefs,
  setPluginEnabled,
  uninstallPlugin,
} from '../plugin/runtime';
import { executePluginControlTool } from '../plugin/tool';
import { allToolDefinitions, getToolSpec } from '../tools/registry';
import { getToolDefinitions } from '../engine/tool-executor';
import { shouldExposeTools, textWantsPluginWork } from '../lib/tool-router';
import type { ToolCall } from '../types/messages';
import type { WorkspacePlugin } from '../plugin/types';

function call(toolName: string, args: Record<string, unknown> = {}): ToolCall {
  return { id: `call-${toolName}`, toolName, arguments: args, status: 'executing' };
}

function manifest(overrides: Partial<WorkspacePlugin> = {}): WorkspacePlugin {
  return {
    id: 'test-plugin',
    name: 'Test plugin',
    version: '1.0.0',
    description: 'A plugin used by the workspace runtime tests.',
    category: 'general',
    contributions: {
      tools: [],
      skills: [],
      commands: [],
      panels: [],
      prompt: [],
    },
    ...overrides,
  };
}

const cleanupIds = new Set<string>();

function install(plugin: WorkspacePlugin) {
  cleanupIds.add(plugin.id);
  return installPlugin(plugin, 'authoring');
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  for (const id of cleanupIds) uninstallPlugin(id);
  cleanupIds.clear();
});

describe('cordis host lifecycle', () => {
  it('parks a plugin until its declared service exists, then activates it', () => {
    const host = new PluginHost();
    let applied = 0;
    host.mount({
      name: 'consumer',
      inject: ['workspaceState'],
      apply: () => {
        applied += 1;
      },
    });
    expect(host.stateOf('consumer')).toBe('pending');
    expect(host.inspect()[0]?.waitingFor).toEqual(['workspaceState']);

    host.root.provide('workspaceState', { ready: true });
    expect(applied).toBe(1);
    expect(host.isActive('consumer')).toBe(true);
    host.dispose();
  });

  it('parks a consumer again when the provider is unmounted', () => {
    const host = new PluginHost();
    host.mount({ name: 'provider', apply: (ctx) => ctx.provide('svc', 1) });
    host.mount({ name: 'consumer', inject: ['svc'], apply: () => {} });
    expect(host.isActive('consumer')).toBe(true);

    host.unmount('provider');
    expect(host.stateOf('consumer')).toBe('pending');

    host.mount({ name: 'provider', apply: (ctx) => ctx.provide('svc', 2) });
    expect(host.isActive('consumer')).toBe(true);
    host.dispose();
  });

  it('supports prepend listeners and parallel dispatch', async () => {
    const ctx = new PluginContext();
    const order: string[] = [];
    ctx.on('event', () => order.push('normal'));
    ctx.on('event', () => order.push('prepended'), { prepend: true });
    ctx.emit('event');
    expect(order).toEqual(['prepended', 'normal']);

    await ctx.parallel('work', 1);
    ctx.dispose();
  });

  it('reloads a plugin with the same config', () => {
    const host = new PluginHost();
    const seen: unknown[] = [];
    host.mount(
      {
        name: 'configured',
        apply: (_ctx, config) => {
          seen.push(config);
        },
      },
      { mode: 'a' },
    );
    host.reload('configured');
    expect(seen).toEqual([{ mode: 'a' }, { mode: 'a' }]);
    host.dispose();
  });
});

describe('manifest validation', () => {
  it('accepts every catalog manifest', () => {
    const availableTools = allToolDefinitions().map((definition) => ({
      name: definition.name,
      requiresApproval: definition.requiresApproval === true,
    }));
    for (const plugin of PLUGIN_CATALOG) {
      const result = validatePluginManifest(plugin, { availableTools });
      expect(result.errors, plugin.id).toEqual([]);
      expect(result.ok).toBe(true);
    }
  });

  it('refuses non-HTTPS and localhost HTTP tools', () => {
    const result = validatePluginManifest(
      manifest({
        contributions: {
          tools: [
            {
              kind: 'http',
              name: 'local_fetch',
              description: 'Fetch a local endpoint.',
              inputSchema: { type: 'object', properties: {} },
              request: { method: 'GET', url: 'http://localhost:3000/data' },
            },
          ],
          skills: [],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/https/i);
  });

  it('refuses composite steps that wrap unknown or approval-gated tools', () => {
    const base = manifest({
      contributions: {
        tools: [
          {
            kind: 'composite',
            name: 'dangerous_chain',
            description: 'Chains a tool.',
            inputSchema: { type: 'object', properties: {} },
            steps: [{ tool: 'reset_sandbox', arguments: {} }],
            output: 'done',
          },
        ],
        skills: [],
        commands: [],
        panels: [],
        prompt: [],
      },
    });
    const result = validatePluginManifest(base, {
      availableTools: allToolDefinitions().map((definition) => ({
        name: definition.name,
        requiresApproval: definition.requiresApproval === true,
      })),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/approval-gated/);
  });

  it('refuses a tool name the registry already owns', () => {
    const result = validatePluginManifest(
      manifest({
        contributions: {
          tools: [
            {
              kind: 'http',
              name: 'web_search',
              description: 'Shadow the built-in search.',
              inputSchema: { type: 'object', properties: {} },
              request: { method: 'GET', url: 'https://example.com' },
            },
          ],
          skills: [],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
      { availableTools: allToolDefinitions().map((definition) => ({ name: definition.name, requiresApproval: false })) },
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/already exists/);
  });

  it('refuses a command that points at a panel the plugin does not declare', () => {
    const result = validatePluginManifest(
      manifest({
        contributions: {
          tools: [],
          skills: [],
          commands: [{ id: 'open-missing', label: 'Open missing', action: { type: 'panel', panelId: 'nope' } }],
          panels: [],
          prompt: [],
        },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/unknown panel/);
  });
});

describe('workspace plugin runtime', () => {
  it('registers tools, skills, commands, panels and prompt fragments on install', () => {
    const result = install(
      manifest({
        id: 'test-contributions',
        contributions: {
          tools: [
            {
              kind: 'composite',
              name: 'test_echo_chain',
              description: 'Echo a value through the web search tool.',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
              steps: [{ tool: 'web_search', arguments: { query: '{{input.query}}' } }],
              output: 'Result: {{steps.0.output}}',
            },
          ],
          skills: [{ name: 'Test skill', description: 'A test skill.', instructions: 'Do the test thing.' }],
          commands: [{ id: 'open-test', label: 'Open test panel', action: { type: 'panel', panelId: 'test-panel' } }],
          panels: [
            {
              id: 'test-panel',
              title: 'Test panel',
              sections: [{ title: 'Stats', stats: [{ label: 'Count', value: '1' }] }],
            },
          ],
          prompt: [{ id: 'test-prompt', text: 'Prefer verified numbers.', when: 'always' }],
        },
      }),
    );

    expect(result.ok).toBe(true);
    expect(getToolSpec('test_echo_chain')?.definition.description).toMatch(/Echo/);
    expect(pluginSkills().some((skill) => skill.name === 'Test skill')).toBe(true);
    expect(pluginCommands().some((command) => command.id === 'open-test')).toBe(true);
    expect(pluginPanels().some((panel) => panel.title === 'Test panel')).toBe(true);
    expect(pluginPromptFragments('chat')).toContain('Prefer verified numbers.');
    expect(pluginToolRefs().some((ref) => ref.tool.name === 'test_echo_chain')).toBe(true);
  });

  it('executes a composite tool through the injected dispatcher', async () => {
    install(
      manifest({
        id: 'test-composite',
        contributions: {
          tools: [
            {
              kind: 'composite',
              name: 'test_composite_flow',
              description: 'Compose a search into a sentence.',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
              steps: [{ tool: 'web_search', arguments: { query: '{{input.query}}' } }],
              output: 'Answer for {{input.query}}: {{steps.0.output}}',
            },
          ],
          skills: [],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
    );

    const result = await executePluginTool('test_composite_flow', call('test_composite_flow', { query: 'closures' }), {
      dispatch: async (nested) => ({
        toolCallId: nested.id,
        output: `searched:${String(nested.arguments.query ?? '')}`,
        isError: false,
      }),
    });

    expect(result.isError).toBe(false);
    expect(result.output).toBe('Answer for closures: searched:closures');
  });

  it('withdraws every contribution when uninstalled or disabled', () => {
    install(
      manifest({
        id: 'test-lifecycle',
        contributions: {
          tools: [
            {
              kind: 'http',
              name: 'test_http_lookup',
              description: 'Fetch JSON.',
              inputSchema: { type: 'object', properties: {} },
              request: { method: 'GET', url: 'https://example.com/data.json' },
            },
          ],
          skills: [{ name: 'Lifecycle skill', description: 'Test.', instructions: 'Test.' }],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
    );
    expect(getToolSpec('test_http_lookup')).toBeDefined();

    setPluginEnabled('test-lifecycle', false);
    expect(getToolSpec('test_http_lookup')).toBeUndefined();
    expect(pluginSkills().some((skill) => skill.name === 'Lifecycle skill')).toBe(false);

    setPluginEnabled('test-lifecycle', true);
    expect(getToolSpec('test_http_lookup')).toBeDefined();

    uninstallPlugin('test-lifecycle');
    expect(getToolSpec('test_http_lookup')).toBeUndefined();
    expect(installedPlugins().some((plugin) => plugin.manifest.id === 'test-lifecycle')).toBe(false);
  });

  it('refuses two plugins that declare the same tool name', () => {
    const first = install(
      manifest({
        id: 'test-duplicate-a',
        contributions: {
          tools: [
            {
              kind: 'http',
              name: 'test_shared_tool',
              description: 'First.',
              inputSchema: { type: 'object', properties: {} },
              request: { method: 'GET', url: 'https://example.com' },
            },
          ],
          skills: [],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
    );
    expect(first.ok).toBe(true);

    const second = install(
      manifest({
        id: 'test-duplicate-b',
        contributions: {
          tools: [
            {
              kind: 'http',
              name: 'test_shared_tool',
              description: 'Second.',
              inputSchema: { type: 'object', properties: {} },
              request: { method: 'GET', url: 'https://example.com' },
            },
          ],
          skills: [],
          commands: [],
          panels: [],
          prompt: [],
        },
      }),
    );
    expect(second.ok).toBe(false);
    expect(second.errors.join(' ')).toMatch(/already exists/);
  });

  it('rejects a duplicate install of the same plugin id', () => {
    const first = install(manifest({ id: 'test-repeat', contributions: { tools: [], skills: [{ name: 'S', description: 'D', instructions: 'I' }], commands: [], panels: [], prompt: [] } }));
    expect(first.ok).toBe(true);
    cleanupIds.add('test-repeat');
    const second = installPlugin(manifest({ id: 'test-repeat', contributions: { tools: [], skills: [{ name: 'S', description: 'D', instructions: 'I' }], commands: [], panels: [], prompt: [] } }), 'authoring');
    expect(second.ok).toBe(false);
    expect(second.errors.join(' ')).toMatch(/already installed/);
  });

  it('persists installed plugins through the store', () => {
    const plugin = manifest({
      id: 'test-persisted',
      contributions: { tools: [], skills: [{ name: 'Persisted', description: 'D', instructions: 'I' }], commands: [], panels: [], prompt: [] },
    });
    expect(installPlugin(plugin, 'authoring').ok).toBe(true);
    const stored = readInstalledPlugins();
    expect(stored.some((entry) => entry.manifest.id === 'test-persisted')).toBe(true);

    const exported = exportPlugins();
    expect(exported).toContain('test-persisted');
    const parsed = importInstalledPlugins(exported);
    expect(parsed.some((entry) => entry.manifest.id === 'test-persisted')).toBe(true);
    expect(importPlugins(exported)).toEqual([]);
    uninstallPlugin('test-persisted');
  });
});

describe('declarative tool execution', () => {
  it('rejects an HTTP tool whose URL is not HTTPS', async () => {
    const result = await runPluginTool(
      {
        kind: 'http',
        name: 'test_bad_http',
        description: 'Bad.',
        inputSchema: { type: 'object', properties: {} },
        request: { method: 'GET', url: '{{input.url}}' },
      },
      call('test_bad_http', { url: 'http://example.com' }),
      { dispatch: async () => ({ toolCallId: 'x', output: '', isError: false }) },
    );
    expect(result.isError).toBe(true);
    expect(String(result.output)).toMatch(/non-HTTPS/);
  });

  it('fails a composite step instead of inventing an output', async () => {
    const result = await runPluginTool(
      {
        kind: 'composite',
        name: 'test_failing_chain',
        description: 'Fails.',
        inputSchema: { type: 'object', properties: {} },
        steps: [{ tool: 'web_search', arguments: { query: 'x' } }],
        output: 'never reached',
      },
      call('test_failing_chain'),
      { dispatch: async () => ({ toolCallId: 'x', output: 'search refused', isError: true }) },
    );
    expect(result.isError).toBe(true);
    expect(String(result.output)).toContain('search refused');
    expect(String(result.output)).not.toContain('never reached');
  });
});

describe('plugin authoring exposure', () => {
  it('offers the control tools only when the turn is about extending the workspace', () => {
    const plain = getToolDefinitions({ webSearchEnabled: true, sandboxEnabled: false }).map((tool) => tool.name);
    expect(plain).not.toContain('create_plugin');

    const authoring = getToolDefinitions({ webSearchEnabled: false, sandboxEnabled: false, pluginAuthoring: true }).map(
      (tool) => tool.name,
    );
    expect(authoring).toContain('create_plugin');
    expect(authoring).toContain('manage_plugins');
  });

  it('exposes a tool loop for a plugin request without sandbox or search', () => {
    expect(textWantsPluginWork('build me a plugin for release notes')).toBe(true);
    expect(textWantsPluginWork('what is a closure?')).toBe(false);
    expect(
      shouldExposeTools({ agentMode: false, webSearchEnabled: false, sandboxEnabled: false, userText: 'add a plugin that summarises my notes' }),
    ).toBe(true);
  });
});

describe('chat plugin controls', () => {
  it('installs a plugin through create_plugin and reports its tools', async () => {
    const plugin = manifest({
      id: 'test-chat-plugin',
      contributions: {
        tools: [
          {
            kind: 'http',
            name: 'test_chat_fetch',
            description: 'Fetch.',
            inputSchema: { type: 'object', properties: {} },
            request: { method: 'GET', url: 'https://example.com' },
          },
        ],
        skills: [],
        commands: [],
        panels: [],
        prompt: [],
      },
    });
    cleanupIds.add('test-chat-plugin');

    const result = await executePluginControlTool(call('create_plugin', { manifest: plugin }));
    expect(result.isError).toBe(false);
    expect(String(result.output)).toContain('test_chat_fetch');
    expect(getToolSpec('test_chat_fetch')).toBeDefined();
    expect(getPluginSnapshot().plugins.some((entry) => entry.manifest.id === 'test-chat-plugin')).toBe(true);
  });

  it('explains validation failures instead of installing', async () => {
    const result = await executePluginControlTool(
      call('create_plugin', {
        manifest: manifest({ id: 'Bad Id', contributions: { tools: [], skills: [], commands: [], panels: [], prompt: [] } }),
      }),
    );
    expect(result.isError).toBe(true);
    expect(String(result.output)).toMatch(/not installed/i);
  });

  it('lists, disables and uninstalls through manage_plugins', async () => {
    const plugin = manifest({
      id: 'test-managed',
      contributions: { tools: [], skills: [{ name: 'Managed skill', description: 'D', instructions: 'I' }], commands: [], panels: [], prompt: [] },
    });
    cleanupIds.add('test-managed');
    expect((await executePluginControlTool(call('create_plugin', { manifest: plugin }))).isError).toBe(false);

    const list = await executePluginControlTool(call('manage_plugins', { action: 'list' }));
    expect(String(list.output)).toContain('test-managed');

    const disabled = await executePluginControlTool(call('manage_plugins', { action: 'disable', id: 'test-managed' }));
    expect(disabled.isError).toBe(false);

    const removed = await executePluginControlTool(call('manage_plugins', { action: 'uninstall', id: 'test-managed' }));
    expect(removed.isError).toBe(false);
    expect(installedPlugins().some((entry) => entry.manifest.id === 'test-managed')).toBe(false);
  });
});

describe('plugin store restore', () => {
  it('restores a composite manifest whose steps call registry tools', () => {
    const research = PLUGIN_CATALOG.find((plugin) => plugin.id === 'research-brief');
    expect(research).toBeDefined();
    localStorage.setItem(
      'byok-workspace-plugins',
      JSON.stringify({
        version: 1,
        plugins: [{ manifest: research, enabled: true, installedAt: 1, source: 'marketplace' }],
      }),
    );
    const restored = readInstalledPlugins();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.manifest.id).toBe('research-brief');
  });

  it('restores a batch where one plugin composes another plugin tool', () => {
    const provider = manifest({
      id: 'test-provider',
      contributions: {
        tools: [
          {
            kind: 'http',
            name: 'test_provider_fetch',
            description: 'Fetch.',
            inputSchema: { type: 'object', properties: {} },
            request: { method: 'GET', url: 'https://example.com' },
          },
        ],
        skills: [],
        commands: [],
        panels: [],
        prompt: [],
      },
    });
    const consumer = manifest({
      id: 'test-consumer',
      contributions: {
        tools: [
          {
            kind: 'composite',
            name: 'test_consumer_chain',
            description: 'Uses the provider tool.',
            inputSchema: { type: 'object', properties: {} },
            steps: [{ tool: 'test_provider_fetch', arguments: {} }],
            output: '{{steps.0.output}}',
          },
        ],
        skills: [],
        commands: [],
        panels: [],
        prompt: [],
      },
    });
    localStorage.setItem(
      'byok-workspace-plugins',
      JSON.stringify({
        version: 1,
        plugins: [
          { manifest: consumer, enabled: true, installedAt: 1, source: 'import' },
          { manifest: provider, enabled: true, installedAt: 1, source: 'import' },
        ],
      }),
    );
    expect(readInstalledPlugins().map((entry) => entry.manifest.id).sort()).toEqual([
      'test-consumer',
      'test-provider',
    ]);
  });
});

describe('plugin store export', () => {
  it('drops records whose manifest no longer validates', () => {
    const valid = manifest({
      id: 'test-store',
      contributions: { tools: [], skills: [{ name: 'Store', description: 'D', instructions: 'I' }], commands: [], panels: [], prompt: [] },
    });
    const exported = exportInstalledPlugins([
      { manifest: valid, enabled: true, installedAt: 1, source: 'import' },
      {
        manifest: { ...valid, id: 'INVALID ID' },
        enabled: true,
        installedAt: 1,
        source: 'import',
      },
    ]);
    expect(importInstalledPlugins(exported)).toHaveLength(1);
  });
});
