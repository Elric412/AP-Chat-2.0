/**
 * Plugin platform microbenchmarks.
 *
 * Measures deterministic host paths with synthetic manifests. No network or
 * model calls. Prints latency and throughput as JSON and a small table.
 */
import { performance } from 'node:perf_hooks';
import { migratePluginManifest, validatePluginManifest } from '../src/plugin/schema';
import { detectContributionCollisions, resolvePluginDependencies } from '../src/plugin/dependencies';
import { requiredPermissionsForTool } from '../src/plugin/permissions';
import { PluginHookRuntime } from '../src/plugin/hooks';
import { normalizePluginResourcePath } from '../src/plugin/resources';
import {
  grantPluginPermission,
  installPlugin,
  installedPlugins,
  pluginCapabilityCatalog,
  setPluginEnabled,
  uninstallPlugin,
  updatePlugin,
} from '../src/plugin/runtime';

const mem = new Map<string, string>();
if (typeof globalThis.localStorage === 'undefined') {
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => mem.get(key) ?? null,
      setItem: (key: string, value: string) => { mem.set(key, String(value)); },
      removeItem: (key: string) => { mem.delete(key); },
      clear: () => { mem.clear(); },
    },
    configurable: true,
  });
}

const PLUGINS = Number(process.env.PLUGIN_BENCH_PLUGINS ?? 60);
const VALIDATE_ROUNDS = Number(process.env.PLUGIN_BENCH_VALIDATIONS ?? 2_000);
const RESOLVE_ROUNDS = Number(process.env.PLUGIN_BENCH_RESOLUTIONS ?? 500);

function manifest(index: number, version = '1.0.0', dependency?: string) {
  return {
    manifestVersion: 2,
    id: `bench-plugin-${index}`,
    name: `Bench plugin ${index}`,
    version,
    description: 'Synthetic benchmark plugin with one HTTP tool, a skill and a hook.',
    category: 'general',
    permissions: [
      { permission: 'capability.invoke', reason: 'Run plugin tools', required: true },
      { permission: 'network.access', reason: 'Fetch docs', required: true },
      { permission: 'ui.contribute', reason: 'Render a status surface', required: true },
    ],
    ...(dependency ? { dependencies: [{ id: dependency, version: '^1.0.0' }] } : {}),
    contributions: {
      tools: [{
        kind: 'http',
        name: `bench_tool_${index}`,
        description: 'Fetch a fixture endpoint.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        request: { method: 'GET', url: 'https://example.com/resource' },
      }],
      skills: [{ name: `Bench skill ${index}`, description: 'Benchmark skill.', instructions: 'Follow the fixture.' }],
      commands: [],
      panels: [{ id: 'bench-panel', title: 'Bench panel', sections: [{ title: 'Info', body: 'Fixture panel.' }] }],
      prompt: [],
      hooks: [{ id: 'record-complete', event: 'tool.execution.completed', action: { type: 'record', message: 'done' }, timeoutMs: 100 }],
      ui: [{ id: 'bench-status', kind: 'status-item', title: 'Bench', description: 'Fixture status' }],
    },
  };
}

function time(label: string, rounds: number, fn: () => void): { label: string; rounds: number; totalMs: number; perOpMs: number; opsPerSec: number } {
  const started = performance.now();
  for (let i = 0; i < rounds; i += 1) fn();
  const totalMs = performance.now() - started;
  return {
    label,
    rounds,
    totalMs: Number(totalMs.toFixed(2)),
    perOpMs: Number((totalMs / rounds).toFixed(4)),
    opsPerSec: Math.round((rounds / totalMs) * 1000),
  };
}

async function main() {
  const manifests = Array.from({ length: PLUGINS }, (_, index) => manifest(index, '1.0.0', index > 0 ? `bench-plugin-${index - 1}` : undefined));
  const manifestMap = new Map(manifests.map((entry) => [entry.id, entry]));

  const validation = time('manifest validate + migrate', VALIDATE_ROUNDS, () => {
    for (let i = 0; i < 10; i += 1) {
      const result = validatePluginManifest(manifests[(i * 7) % manifests.length]);
      if (!result.ok) throw new Error(result.errors.join('; '));
    }
  });
  validation.rounds *= 10;
  validation.perOpMs = Number((validation.totalMs / validation.rounds).toFixed(4));
  validation.opsPerSec = Math.round((validation.rounds / validation.totalMs) * 1000);

  const legacy = { ...manifests[0], manifestVersion: 1, schemaVersion: 1 };
  const migration = time('v1 manifest migration', 5_000, () => {
    const migrated = migratePluginManifest(legacy);
    if ((migrated as { manifestVersion?: number }).manifestVersion !== 2) throw new Error('migration failed');
  });

  const dependency = time('dependency resolution (60-chain)', RESOLVE_ROUNDS, () => {
    const result = resolvePluginDependencies(manifests.map((entry) => entry.id), manifestMap);
    if (result.errors.length > 0) throw new Error(result.errors.join('; '));
  });

  const collisions = time('contribution collision scan', RESOLVE_ROUNDS * 5, () => {
    const errors = detectContributionCollisions(manifests[PLUGINS - 1], manifests.slice(0, PLUGINS - 1));
    if (errors.length > 0) throw new Error(errors.join('; '));
  });

  const permissionCheck = time('permission derivation', 10_000, () => {
    for (const tool of manifests[3].contributions.tools) requiredPermissionsForTool(tool);
  });

  const resourcePath = time('resource path traversal checks', 20_000, () => {
    if (normalizePluginResourcePath('../secret') !== null) throw new Error('traversal allowed');
    if (normalizePluginResourcePath('docs/guide.md') !== 'docs/guide.md') throw new Error('safe path rejected');
  });

  const hookRuntime = new PluginHookRuntime();
  for (let i = 0; i < 5; i += 1) {
    hookRuntime.register({
      id: `bench-hook-${i}`,
      pluginId: `bench-plugin-${i}`,
      event: 'tool.execution.completed',
      priority: 100 - i,
      timeoutMs: 1_000,
      failurePolicy: 'continue',
      handler: () => {},
    });
  }
  const hookStart = performance.now();
  const HOOK_ROUNDS = 300;
  for (let i = 0; i < HOOK_ROUNDS; i += 1) {
    const report = await hookRuntime.dispatch('tool.execution.completed', { toolName: 'bench_tool_0', isError: false });
    if (report.executed.length !== 5) throw new Error('hook dispatch lost a handler');
  }
  const hookMs = performance.now() - hookStart;
  const hookResult = {
    label: 'hook dispatch (5 ordered handlers)',
    rounds: HOOK_ROUNDS,
    totalMs: Number(hookMs.toFixed(2)),
    perOpMs: Number((hookMs / HOOK_ROUNDS).toFixed(4)),
    opsPerSec: Math.round((HOOK_ROUNDS / hookMs) * 1000),
  };

  uninstallPlugin('bench-plugin-0');
  for (const entry of installedPlugins()) uninstallPlugin(entry.manifest.id);
  const installedIds: string[] = [];
  const installStart = performance.now();
  for (const entry of manifests) {
    const result = installPlugin(entry, 'authoring');
    if (!result.ok) throw new Error(`install failed for ${entry.id}: ${result.errors.join('; ')}`);
    for (const request of entry.permissions) {
      const grant = grantPluginPermission(entry.id, request.permission);
      if (!grant.ok) throw new Error(`grant failed for ${entry.id}: ${grant.errors.join('; ')}`);
    }
    installedIds.push(entry.id);
  }
  const installMs = performance.now() - installStart;
  const activationStart = performance.now();
  for (const id of installedIds) {
    const enabled = setPluginEnabled(id, true);
    if (!enabled.ok) throw new Error(`enable failed for ${id}: ${enabled.errors.join('; ')}`);
  }
  const activationMs = performance.now() - activationStart;

  const catalogStart = performance.now();
  let catalogSize = 0;
  for (let i = 0; i < 200; i += 1) catalogSize = pluginCapabilityCatalog().length;
  const catalogMs = performance.now() - catalogStart;

  const updateStart = performance.now();
  for (const id of installedIds) {
    const index = Number(id.split('-').at(-1));
    const result = updatePlugin(id, manifest(index, '1.1.0', index > 0 ? `bench-plugin-${index - 1}` : undefined));
    if (!result.ok) throw new Error(result.errors.join('; '));
  }
  const updateMs = performance.now() - updateStart;
  const generationBefore = installedPlugins().find((entry) => entry.manifest.id === installedIds[0])?.generation;

  const disableStart = performance.now();
  for (const id of installedIds) {
    if (!setPluginEnabled(id, false).ok) throw new Error(`disable failed for ${id}`);
  }
  const disableMs = performance.now() - disableStart;
  const generationAfter = installedPlugins().find((entry) => entry.manifest.id === installedIds[0])?.generation;

  for (const id of installedIds) uninstallPlugin(id);

  const rows = [
    validation,
    migration,
    dependency,
    collisions,
    permissionCheck,
    resourcePath,
    hookResult,
    {
      label: `install + permission review (${PLUGINS} plugins)`,
      rounds: PLUGINS,
      totalMs: Number(installMs.toFixed(2)),
      perOpMs: Number((installMs / PLUGINS).toFixed(4)),
      opsPerSec: Math.round((PLUGINS / installMs) * 1000),
    },
    {
      label: `activation after grants (${PLUGINS} plugins)`,
      rounds: PLUGINS,
      totalMs: Number(activationMs.toFixed(2)),
      perOpMs: Number((activationMs / PLUGINS).toFixed(4)),
      opsPerSec: Math.round((PLUGINS / activationMs) * 1000),
    },
    {
      label: 'capability catalog snapshot',
      rounds: 200,
      totalMs: Number(catalogMs.toFixed(2)),
      perOpMs: Number((catalogMs / 200).toFixed(4)),
      opsPerSec: Math.round((200 / catalogMs) * 1000),
    },
    {
      label: `atomic update (${PLUGINS} plugins)`,
      rounds: PLUGINS,
      totalMs: Number(updateMs.toFixed(2)),
      perOpMs: Number((updateMs / PLUGINS).toFixed(4)),
      opsPerSec: Math.round((PLUGINS / updateMs) * 1000),
    },
    {
      label: `disable + withdraw (${PLUGINS} plugins)`,
      rounds: PLUGINS,
      totalMs: Number(disableMs.toFixed(2)),
      perOpMs: Number((disableMs / PLUGINS).toFixed(4)),
      opsPerSec: Math.round((PLUGINS / disableMs) * 1000),
    },
  ];

  console.log('| Benchmark | Rounds | Total ms | Per op ms | Ops/sec |');
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const row of rows) {
    console.log(`| ${row.label} | ${row.rounds} | ${row.totalMs} | ${row.perOpMs} | ${row.opsPerSec} |`);
  }
  console.log(JSON.stringify({
    plugins: PLUGINS,
    catalogCapabilities: catalogSize,
    generationBeforeDisable: generationBefore,
    generationAfterDisable: generationAfter,
    rows,
  }, null, 2));
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
