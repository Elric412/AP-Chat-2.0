/**
 * Chat-facing plugin controls.
 *
 * These are the tools that let the assistant extend its own workspace. They
 * only ever install validated manifests, so the same request that creates a
 * plugin cannot widen the set of executable operations beyond the registry.
 */

import type { ToolCall, ToolResult } from '../types/messages';
import {
  catalogWithInstallState,
  exportPlugins,
  importPlugins,
  installCatalogPlugin,
  installPlugin,
  installedPlugins,
  pluginSkills,
  pluginToolRefs,
  setPluginEnabled,
  uninstallPlugin,
} from './runtime';
import { parsePluginManifestJson, validatePluginManifest } from './schema';
import { requiredPermissionsForTool } from './permissions';
import { detectContributionCollisions, resolvePluginDependencies } from './dependencies';
import type { WorkspacePlugin } from './types';

function contributionSummary(manifest: WorkspacePlugin): string {
  const { tools, skills, commands, panels, prompt } = manifest.contributions;
  const parts = [
    tools.length ? `${tools.length} tool${tools.length === 1 ? '' : 's'}` : '',
    skills.length ? `${skills.length} skill${skills.length === 1 ? '' : 's'}` : '',
    commands.length ? `${commands.length} command${commands.length === 1 ? '' : 's'}` : '',
    panels.length ? `${panels.length} panel${panels.length === 1 ? '' : 's'}` : '',
    prompt.length ? `${prompt.length} prompt fragment${prompt.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return parts.join(', ');
}

function installedSummary(): string {
  const plugins = installedPlugins();
  if (plugins.length === 0) return 'No workspace plugins are installed.';
  return plugins
    .map((entry) => {
      const tools = entry.manifest.contributions.tools.map((tool) => tool.name);
      const state = entry.enabled ? 'enabled' : 'disabled';
      return `- ${entry.manifest.name} (${entry.manifest.id}@${entry.manifest.version}) — ${state}${
        tools.length > 0 ? `, tools: ${tools.join(', ')}` : ''
      }`;
    })
    .join('\n');
}

function resolveManifest(value: unknown): unknown {
  if (typeof value === 'string') return parsePluginManifestJson(value);
  return value;
}

export async function executePluginControlTool(call: ToolCall): Promise<ToolResult> {
  try {
    switch (call.toolName) {
      case 'create_plugin':
        return createPlugin(call);
      case 'manage_plugins':
        return managePlugins(call);
      default:
        return {
          toolCallId: call.id,
          output: `"${call.toolName}" is not a plugin control tool.`,
          isError: true,
        };
    }
  } catch (error) {
    return {
      toolCallId: call.id,
      output: `Plugin operation failed: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}

function createPlugin(call: ToolCall): ToolResult {
  const raw = call.arguments.manifest ?? call.arguments.plugin ?? call.arguments;
  let manifestInput: unknown;
  try {
    manifestInput = resolveManifest(raw);
  } catch (error) {
    return {
      toolCallId: call.id,
      output: `The manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }

  const result = installPlugin(manifestInput, 'authoring');
  if (!result.ok || !result.manifest) {
    return {
      toolCallId: call.id,
      output: [
        'The plugin was not installed. Fix these and call create_plugin again:',
        ...result.errors.map((error) => `- ${error}`),
      ].join('\n'),
      isError: true,
    };
  }

  const manifest = result.manifest;
  const tools = manifest.contributions.tools.map((tool) => tool.name);
  return {
    toolCallId: call.id,
    output: [
      `Installed "${manifest.name}" (${manifest.id}@${manifest.version}): ${contributionSummary(manifest)}.`,
      tools.length > 0
        ? `New tools: ${tools.join(', ')}. Their schemas are available from the next assistant turn.`
        : '',
      result.warnings.length > 0 ? `Warnings:\n${result.warnings.map((warning) => `- ${warning}`).join('\n')}` : '',
      'The plugin is enabled and persisted for this workspace.',
    ]
      .filter(Boolean)
      .join('\n'),
    isError: false,
  };
}

function managePlugins(call: ToolCall): ToolResult {
  const action = String(call.arguments.action ?? 'list');
  const id = typeof call.arguments.id === 'string' ? call.arguments.id : '';

  if (action === 'validate') {
    const raw = call.arguments.manifest ?? call.arguments.plugin;
    if (raw === undefined) {
      return { toolCallId: call.id, output: 'action "validate" needs the manifest in "manifest".', isError: true };
    }
    let input: unknown;
    try {
      input = resolveManifest(raw);
    } catch (error) {
      return { toolCallId: call.id, output: `The manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
    const validation = validatePluginManifest(input);
    if (!validation.ok || !validation.manifest) {
      return {
        toolCallId: call.id,
        output: ['Manifest is invalid:', ...validation.errors.map((error) => `- ${error}`)].join('\n'),
        isError: true,
      };
    }
    const manifest = validation.manifest;
    const others = installedPlugins()
      .filter((entry) => entry.manifest.id !== manifest.id)
      .map((entry) => entry.manifest);
    const manifests = new Map(others.map((item) => [item.id, item]));
    if ((manifest.dependencies ?? []).some((dep) => dep.id === manifest.id)) manifests.set(manifest.id, manifest);
    const deps = resolvePluginDependencies([manifest.id], new Map([...manifests, [manifest.id, manifest]]));
    const collisions = detectContributionCollisions(manifest, others);
    const permissions = new Set<string>();
    for (const tool of manifest.contributions.tools) {
      for (const permission of requiredPermissionsForTool(tool)) permissions.add(permission);
    }
    for (const hook of manifest.contributions.hooks ?? []) {
      for (const permission of hook.requiredPermissions ?? []) permissions.add(permission);
    }
    for (const permission of manifest.permissions ?? []) permissions.add(permission.permission);
    const lines = [
      `Manifest v${manifest.manifestVersion ?? 2} for "${manifest.name}" (${manifest.id}@${manifest.version}) is valid.`,
      `Contributions: ${contributionSummary(manifest)}${manifest.contributions.ui?.length ? `, ${manifest.contributions.ui.length} UI surface(s)` : ''}${manifest.contributions.hooks?.length ? `, ${manifest.contributions.hooks.length} hook(s)` : ''}${manifest.contributions.mcp?.length ? `, ${manifest.contributions.mcp.length} MCP server(s)` : ''}.`,
      permissions.size > 0 ? `Permissions the host will request: ${[...permissions].sort().join(', ')}` : 'Permissions: none requested beyond the base capability invoke.',
      ...(deps.errors.length > 0 ? ['Dependency errors:', ...deps.errors.map((error) => `- ${error}`)] : ['Dependencies: resolved against installed plugins.']),
      ...(deps.warnings.length > 0 ? ['Dependency warnings:', ...deps.warnings.map((warning) => `- ${warning}`)] : []),
      ...(collisions.length > 0 ? ['Contribution conflicts:', ...collisions.map((collision) => `- ${collision}`)] : ['No contribution name collisions with installed plugins.']),
      ...(validation.warnings.length > 0 ? ['Warnings:', ...validation.warnings.map((warning) => `- ${warning}`)] : []),
      'Nothing was installed. Use create_plugin or action "import" to install it.',
    ];
    return {
      toolCallId: call.id,
      output: lines.join('\n'),
      isError: deps.errors.length > 0 || collisions.length > 0,
    };
  }

  if (action === 'list') {
    const catalog = catalogWithInstallState();
    const available = catalog.filter((plugin) => !plugin.installed).map((plugin) => `- ${plugin.id} — ${plugin.name}: ${plugin.description}`);
    return {
      toolCallId: call.id,
      output: [
        'Installed plugins:',
        installedSummary(),
        '',
        pluginToolRefs().length > 0
          ? `Plugin tools available now: ${pluginToolRefs().map((ref) => ref.tool.name).join(', ')}`
          : 'No plugin tools are currently available.',
        pluginSkills().length > 0
          ? `Plugin skills: ${pluginSkills().map((skill) => skill.name).join(', ')}`
          : '',
        '',
        'Catalog (not installed):',
        available.length > 0 ? available.join('\n') : 'Every catalog plugin is installed.',
        `\nExport: call manage_plugins with action "export" to get the manifests as JSON.`,
      ]
        .filter((line) => line !== '')
        .join('\n'),
      isError: false,
    };
  }

  if (action === 'export') {
    return { toolCallId: call.id, output: exportPlugins(), isError: false };
  }

  if (action === 'import') {
    const raw = call.arguments.manifest ?? call.arguments.manifests;
    if (typeof raw !== 'string') {
      return { toolCallId: call.id, output: 'action "import" needs the exported JSON in "manifest".', isError: true };
    }
    const results = importPlugins(raw);
    const failures = results.filter((result) => !result.ok);
    return {
      toolCallId: call.id,
      output:
        failures.length === 0
          ? `Imported ${results.filter((result) => result.ok).length} plugin(s).\n${installedSummary()}`
          : failures.map((result) => `Import failed: ${result.errors.join('; ')}`).join('\n'),
      isError: failures.length > 0,
    };
  }

  if (!id) {
    return { toolCallId: call.id, output: `action "${action}" needs a plugin id.`, isError: true };
  }

  if (action === 'install') {
    const result = installCatalogPlugin(id);
    if (!result.ok || !result.manifest) {
      return { toolCallId: call.id, output: `Could not install "${id}":\n${result.errors.join('\n')}`, isError: true };
    }
    return {
      toolCallId: call.id,
      output: `Installed "${result.manifest.name}" (${id}): ${contributionSummary(result.manifest)}.`,
      isError: false,
    };
  }

  if (action === 'enable' || action === 'disable') {
    const result = setPluginEnabled(id, action === 'enable');
    if (!result.ok) {
      return { toolCallId: call.id, output: `Could not ${action} "${id}":\n${result.errors.join('\n')}`, isError: true };
    }
    return { toolCallId: call.id, output: `${action === 'enable' ? 'Enabled' : 'Disabled'} "${id}".`, isError: false };
  }

  if (action === 'uninstall') {
    const removed = uninstallPlugin(id);
    return {
      toolCallId: call.id,
      output: removed ? `Uninstalled "${id}" and withdrew its contributions.` : `Plugin "${id}" is not installed.`,
      isError: !removed,
    };
  }

  return {
    toolCallId: call.id,
    output: `Unknown action "${action}". Use list, validate, install, enable, disable, uninstall, export or import.`,
    isError: true,
  };
}
