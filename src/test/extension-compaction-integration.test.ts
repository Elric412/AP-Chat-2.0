// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { grantPluginPermission, installPlugin, installedPlugins, pluginSkills, pluginToolRefs, pluginUiSurfaces, reloadPlugin, setPluginConfig, setPluginEnabled, uninstallPlugin, updatePlugin } from '../plugin/runtime';
import { validatePluginManifest } from '../plugin/schema';
import { resolvePluginDependencies, detectContributionCollisions } from '../plugin/dependencies';
import { requiredPermissionsForTool } from '../plugin/permissions';
import { migratePluginManifest } from '../plugin/schema';
import { normalizePluginResourcePath } from '../plugin/resources';
import { migratePluginConfig, validatePluginConfig } from '../plugin/config';
import { PluginHookRuntime } from '../plugin/hooks';
import { executePluginControlTool } from '../plugin/tool';
import { compactHistory } from '../engine/compaction';
import { MemoryContextArchiveStore, parseArchiveQueryArgs, restoreArchivedContext } from '../context/archive';
import { compactResearchContext } from '../research/compaction';
import { getToolSpec } from '../tools/registry';
import { findModel } from '../constants/model-registry';
import type { MessageNode } from '../types/messages';
import type { WorkspacePlugin } from '../plugin/types';
import type { ResearchClaim, ResearchRunState, ResearchSource } from '../research/types';

function call(name: string, args: Record<string, unknown> = {}) {
  return { id: `call_${name}`, toolName: name, arguments: args, status: 'executing' as const };
}

function manifest(id: string, overrides: Partial<WorkspacePlugin> = {}): WorkspacePlugin {
  return {
    id,
    name: id,
    version: '1.0.0',
    description: 'Integration fixture plugin.',
    category: 'general',
    contributions: {
      tools: [
        {
          kind: 'http',
          name: `${id.replace(/-/g, '_')}_tool`,
          description: 'Fetch a fixture page.',
          inputSchema: { type: 'object', properties: {} },
          request: { method: 'GET', url: 'https://example.com' },
        },
      ],
      skills: [{ name: `${id} skill`, description: 'Fixture skill.', instructions: 'Use carefully.' }],
      commands: [],
      panels: [],
      prompt: [],
    },
    ...overrides,
  };
}

const cleanup = new Set<string>();

beforeEach(() => localStorage.clear());
afterEach(() => {
  for (const id of cleanup) uninstallPlugin(id);
  cleanup.clear();
});

function install(plugin: WorkspacePlugin) {
  cleanup.add(plugin.id);
  return installPlugin(plugin, 'authoring');
}

describe('plugin platform contracts', () => {
  it('migrates v1 manifests to v2 and validates dependency conflicts', () => {
    const legacy = { ...manifest('legacy-plugin'), manifestVersion: 1, schemaVersion: 1 };
    delete (legacy as { manifestVersion?: number }).manifestVersion;
    const migrated = migratePluginManifest(legacy);
    expect((migrated as { manifestVersion?: number }).manifestVersion).toBe(2);

    const base = manifest('dep-base');
    const consumer = manifest('dep-consumer', { dependencies: [{ id: 'dep-base', version: '^2.0.0' }] });
    const missing = resolvePluginDependencies(['dep-consumer'], new Map([['dep-consumer', consumer]]));
    expect(missing.errors.join(' ')).toMatch(/missing|required/i);

    const mismatch = resolvePluginDependencies(
      ['dep-consumer'],
      new Map([['dep-base', base], ['dep-consumer', consumer]]),
    );
    expect(mismatch.errors.join(' ')).toMatch(/version|requires/i);
  });

  it('detects contribution collisions, duplicate perms and traversal paths', () => {
    const a = install(manifest('collision-a'));
    const b = install(manifest('collision-b'));
    expect(a.ok && b.ok).toBe(true);
    const other = manifest('collision-c', {
      contributions: {
        ...manifest('collision-c').contributions,
        tools: [{ ...manifest('collision-c').contributions.tools[0], name: 'collision_a_tool' }],
      },
    });
    expect(detectContributionCollisions(other, installedPlugins().map((entry) => entry.manifest)).join(' ')).toMatch(/already provided/);
    expect(normalizePluginResourcePath('../secret.txt')).toBeNull();
    expect(normalizePluginResourcePath('C:\\secret.txt')).toBeNull();
    expect(normalizePluginResourcePath('docs/guide.md')).toBe('docs/guide.md');
    expect(requiredPermissionsForTool(manifest('perm').contributions.tools[0])).toEqual(expect.arrayContaining(['capability.invoke', 'network.access']));
  });

  it('validate action checks a manifest without installing it', async () => {
    const draft = manifest('validate-only', {
      permissions: [
        { permission: 'capability.invoke', reason: 'Run plugin tools', required: true },
        { permission: 'network.access', reason: 'Fetch docs', required: true },
      ],
    });
    const result = await executePluginControlTool(call('manage_plugins', { action: 'validate', manifest: JSON.stringify(draft) }));
    expect(result.isError).toBe(false);
    expect(String(result.output)).toMatch(/valid/i);
    expect(String(result.output)).toMatch(/network\.access/);
    expect(installedPlugins().some((entry) => entry.manifest.id === 'validate-only')).toBe(false);
  });

  it('updates atomically, withdraws old tools, and preserves disabled state', () => {
    install(manifest('update-me'));
    expect(getToolSpec('update_me_tool')).toBeTruthy();
    const updated = updatePlugin('update-me', manifest('update-me', {
      version: '2.0.0',
      contributions: {
        ...manifest('update-me').contributions,
        tools: [{ ...manifest('update-me').contributions.tools[0], name: 'update_me_v2_tool' }],
      },
    }));
    expect(updated.ok).toBe(true);
    expect(getToolSpec('update_me_tool')).toBeUndefined();
    expect(getToolSpec('update_me_v2_tool')).toBeTruthy();
    expect(pluginToolRefs().some((ref) => ref.tool.name === 'update_me_v2_tool')).toBe(true);

    expect(setPluginEnabled('update-me', false).ok).toBe(true);
    expect(getToolSpec('update_me_v2_tool')).toBeUndefined();
    const disabledUpdate = updatePlugin('update-me', manifest('update-me', { version: '2.1.0' }));
    expect(disabledUpdate.ok).toBe(true);
    expect(installedPlugins().find((entry) => entry.manifest.id === 'update-me')?.enabled).toBe(false);
    expect(getToolSpec('update_me_tool')).toBeUndefined();
  });

  it('rejects a bad update without dropping the working version', () => {
    install(manifest('rollback-me'));
    const bad = updatePlugin('rollback-me', { ...manifest('rollback-me'), version: '2.0.0', contributions: { tools: [{ kind: 'http', name: 'bad_tool', description: 'bad', inputSchema: { type: 'object', properties: {} }, request: { method: 'GET', url: 'http://localhost/internal' } }], skills: [], commands: [], panels: [], prompt: [] } });
    expect(bad.ok).toBe(false);
    expect(getToolSpec('rollback_me_tool')).toBeTruthy();
    expect(installedPlugins().find((entry) => entry.manifest.id === 'rollback-me')?.manifest.version).toBe('1.0.0');
  });

  it('validates and migrates configuration without treating credentials as values', () => {
    const schema = {
      version: 2,
      fields: {
        endpoint: { type: 'string' as const, description: 'API endpoint', required: true, default: 'https://api.example.com', restartRequired: false },
        tokenRef: { type: 'credential-ref' as const, description: 'Credential reference', required: false, restartRequired: true },
      },
      migrations: [{ from: 1, to: 2, rename: { url: 'endpoint' } }],
    };
    const migrated = migratePluginConfig(schema, { __version: 1, url: 'https://new.example.com' });
    expect(migrated.endpoint).toBe('https://new.example.com');
    expect(validatePluginConfig(schema, { endpoint: 'https://new.example.com', tokenRef: 'vault:service-token' }).ok).toBe(true);
    expect(validatePluginConfig(schema, { endpoint: 'https://new.example.com', tokenRef: 'sk-live-secret value' }).ok).toBe(false);
  });

  it('exposes UI surfaces only while active and clears them on disable', () => {
    install(manifest('ui-plugin', {
      contributions: {
        ...manifest('ui-plugin').contributions,
        ui: [{ id: 'status-pill', kind: 'status-item', title: 'Fixture status', description: 'Active', body: 'All good', tone: 'info' }],
      },
    }));
    expect(pluginUiSurfaces('status-item').some((surface) => surface.pluginId === 'ui-plugin')).toBe(true);
    setPluginEnabled('ui-plugin', false);
    expect(pluginUiSurfaces('status-item').some((surface) => surface.pluginId === 'ui-plugin')).toBe(false);
  });

  it('supports validated config in runtime and ignores credentials in stored config', () => {
    const installed = install(manifest('config-plugin', {
      config: {
        version: 1,
        fields: {
          endpoint: { type: 'string', description: 'Endpoint', required: true, default: 'https://ok.example', restartRequired: false },
          tokenRef: { type: 'credential-ref', description: 'Ref', required: false, restartRequired: false },
        },
      },
    }));
    expect(installed.ok, installed.errors.join('; ')).toBe(true);
    const bad = setPluginConfig('config-plugin', { endpoint: 'https://ok.example', tokenRef: 'not a ref!' });
    expect(bad.ok).toBe(false);
    const good = setPluginConfig('config-plugin', { endpoint: 'https://ok.example', tokenRef: 'vault:plugin-token' });
    expect(good.ok, good.errors.join('; ')).toBe(true);
    expect(reloadPlugin('config-plugin').ok).toBe(true);
    expect(pluginSkills().some((skill) => skill.name === 'config-plugin skill')).toBe(true);
  });

  it('dispatches hooks in priority order and isolates timeouts with policy', async () => {
    const runtime = new PluginHookRuntime();
    const order: string[] = [];
    const failures: string[] = [];
    runtime.register({
      id: 'slow', pluginId: 'p1', event: 'tool.execution.completed', priority: 10, timeoutMs: 15, failurePolicy: 'continue',
      handler: async () => { await new Promise((resolve) => setTimeout(resolve, 80)); },
    });
    runtime.register({
      id: 'fast', pluginId: 'p2', event: 'tool.execution.completed', priority: 1, timeoutMs: 100, failurePolicy: 'continue',
      handler: () => { order.push('fast'); },
    });
    const report = await runtime.dispatch('tool.execution.completed', { toolName: 'x' }, { onFailure: (failure) => failures.push(failure.hookId) });
    expect(order).toEqual(['fast']);
    expect(failures).toEqual(['slow']);
    expect(report.failures[0]?.error).toMatch(/timed out/);
    expect(report.executed.map((entry) => entry.hookId)).toEqual(['slow', 'fast']);
  });

  it('stages permission-requesting plugins disabled until grants are approved', () => {
    const id = 'permission-plugin';
    cleanup.add(id);
    const declared = manifest(id, {
      permissions: [
        { permission: 'capability.invoke', reason: 'Run plugin tools', required: true },
        { permission: 'network.access', reason: 'Fetch docs', required: true },
      ],
    });
    const installed = installPlugin(declared, 'authoring');
    expect(installed.ok).toBe(true);
    expect(installed.status).toBe('PERMISSION_REVIEW');
    expect(installedPlugins().find((entry) => entry.manifest.id === id)?.enabled).toBe(false);
    expect(getToolSpec(`${id.replace(/-/g, '_')}_tool`)).toBeUndefined();

    // Granting alone does not activate or mount tools.
    expect(grantPluginPermission(id, 'capability.invoke').ok).toBe(true);
    expect(grantPluginPermission(id, 'network.access').ok).toBe(true);
    expect(getToolSpec(`${id.replace(/-/g, '_')}_tool`)).toBeUndefined();
    const enabled = setPluginEnabled(id, true);
    expect(enabled.ok).toBe(true);
    expect(enabled.status).toBe('ACTIVE');
    expect(getToolSpec(`${id.replace(/-/g, '_')}_tool`)).toBeTruthy();
  });

  it('rejects manifest permission claims that widen host permissions', () => {
    const validation = validatePluginManifest({ ...manifest('bad-claims'), permissions: [{ permission: 'not.a.real.permission', reason: 'x', required: true }] });
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(' ')).toMatch(/permission/i);
  });
});

function node(id: string, role: 'user' | 'assistant', text: string, index: number, toolResults: MessageNode['toolResults'] = []): MessageNode {
  return {
    id, conversationId: 'conv-compact', parentId: index > 0 ? `m${index - 1}` : null, branchId: 'main', childIds: ['m' + (index + 1)], activeChildIndex: 0,
    role, content: [{ type: 'text', text }], model: null, provider: null, parameters: {} as MessageNode['parameters'],
    tokenCounts: { input: 0, output: 0, thinking: 0, cached: 0 }, costEstimate: { inputCost: 0, outputCost: 0, thinkingCost: 0, cachedDiscount: 0, totalCost: 0 },
    timestamp: index, latency: null, status: 'complete', toolCalls: [], toolResults, thinkingContent: null, attachmentIds: [], webSearchResults: [], artifactRefs: [], comparisonId: null, summaryRefs: [],
    metadata: { pinned: false, bookmarked: false }, _clock: index, _deleted: false,
  };
}

describe('unified compaction integration', () => {
  it('archives raw turns, keeps canonical history untouched, and supports focused retrieval', async () => {
    const archive = new MemoryContextArchiveStore();
    const history = Array.from({ length: 8 }, (_, index) => node(
      `m${index}`,
      index % 2 === 0 ? 'user' : 'assistant',
      `turn ${index} detail `.repeat(40),
      index,
      index === 3 ? [{ toolCallId: 'call_big', output: 'build failed: exit code 1 in module auth', isError: true }] : [],
    ));
    const snapshot = history.map((entry) => entry.id);
    const result = await compactHistory(history, {
      model: findModel('gpt-4o-mini'),
      sessionId: 'conv-compact',
      branchId: 'main',
      leafId: 'm7',
      epoch: 0,
      promptFingerprint: 'prompt-a',
      toolsetFingerprint: 'tools-a',
      workspaceRevision: 'rev-a',
      trigger: 'manual',
      force: true,
      keepRecentMessages: 2,
      persistMemory: false,
      focusInstructions: ['Preserve failed build results'],
      archiveStore: archive,
      facts: {
        goal: 'Fix the auth module build',
        changedFiles: ['src/auth.ts'],
        failedCalls: ['run_shell: build failed'],
        verified: false,
        pluginRefs: [{ pluginId: 'lint-plugin', version: '1.2.0', generation: 3 }],
        skillRefs: [{ id: 'code-review', ownerPluginId: 'lint-plugin' }],
      },
    });
    expect(history.map((entry) => entry.id)).toEqual(snapshot);
    expect(result.report?.status).toBe('applied');
    expect(result.messages.length).toBeLessThan(history.length);
    expect(result.structuredSummary?.objective).toMatch(/auth module build/);
    expect(result.structuredSummary?.fileRevisions?.[0]?.path ?? result.structuredSummary?.files?.[0]).toContain('src/auth.ts');
    expect(result.structuredSummary?.pluginRefs?.some((ref) => ref.pluginId === 'lint-plugin')).toBe(true);
    expect(result.structuredSummary?.constraints?.join(' ')).toMatch(/Preserve failed build results/);
    expect(result.report?.archivedMessageCount).toBeGreaterThan(0);

    const byCall = await restoreArchivedContext('conv-compact', { toolCallId: 'call_big' }, { store: archive });
    expect(byCall.text).toMatch(/build failed: exit code 1/);
    const byQuery = await restoreArchivedContext('conv-compact', { text: 'auth' }, { store: archive });
    expect(byQuery.text).toMatch(/archived context/);
    const otherSession = await restoreArchivedContext('other-conv', { text: 'auth' }, { store: archive });
    expect(otherSession.entries).toHaveLength(0);

    const parsedArgs = parseArchiveQueryArgs({ query: 'auth', limit: 999, maxChars: 1 });
    expect(parsedArgs?.limit).toBe(20);
    expect(parsedArgs?.maxChars).toBe(400);
    expect(parseArchiveQueryArgs({ limit: 3 })).toBeNull();
    expect(getToolSpec('read_archive')?.gate).toBe('none');
  });

  it('rejects a stale prepared candidate without touching newer context', async () => {
    const archive = new MemoryContextArchiveStore();
    const history = Array.from({ length: 6 }, (_, index) => node(`m${index}`, index % 2 === 0 ? 'user' : 'assistant', `turn ${index} `.repeat(50), index));
    const result = await compactHistory(history, {
      model: findModel('gpt-4o-mini'),
      sessionId: 'conv-stale', branchId: 'main', leafId: 'm5', epoch: 1,
      promptFingerprint: 'prompt-a', toolsetFingerprint: 'tools-a', workspaceRevision: 'rev-a',
      trigger: 'automatic', force: true, keepRecentMessages: 2, persistMemory: false, archiveStore: archive,
      candidateState: {
        sessionId: 'conv-stale', branchId: 'other-branch', leafId: 'm5', epoch: 1,
        promptFingerprint: 'prompt-a', toolsetFingerprint: 'tools-a', workspaceRevision: 'rev-a', modelKey: 'openai/gpt-4o-mini',
      },
      candidateId: 'cand_1',
      facts: { goal: 'Continue work', verified: false },
    });
    expect(result.report?.status).toBe('rejected');
    expect(result.summary).toBeNull();
    expect(result.messages.map((entry) => entry.id)).toEqual(history.map((entry) => entry.id));
  });

  it('keeps research claims honest and archives source provenance', async () => {
    const archive = new MemoryContextArchiveStore();
    const now = new Date().toISOString();
    const source: ResearchSource = {
      id: 'src-1', url: 'https://example.org/report', canonicalUrl: 'https://example.org/report', domain: 'example.org', title: 'Example report',
      category: 'reference', trust: 'primary', fetchedAt: 1, accessible: true, contentHash: 'hash', originKey: 'origin', independence: 'independent',
      assessment: [], extractionQuality: 0.9, selfInterested: false,
    };
    const baseClaim = {
      questionId: 'q1', sourceId: 'src-1', passageId: 'p1', charRange: [0, 10] as [number, number], supportingEvidenceIds: ['ev1'],
      contradictingEvidenceIds: [], qualifyingEvidenceIds: [], qualifications: [], corroboratedBySourceIds: [], critical: false, createdAt: now, updatedAt: now,
    };
    const claims: ResearchClaim[] = [
      { ...baseClaim, id: 'c1', statement: 'Verified latency is 12ms.', status: 'verified', confidence: 0.95 },
      { ...baseClaim, id: 'c2', statement: 'Supported but unconfirmed throughput is high.', status: 'supported', confidence: 0.6 },
      { ...baseClaim, id: 'c3', statement: 'Contested claim about retention.', status: 'contested', confidence: 0.3 },
    ];
    const state = {
      runId: 'run-1', projectId: 'proj-1', conversationId: 'conv-research', profile: 'standard', stage: 'synthesizing', version: 4, checkpoint: 7,
      contract: {
        objective: 'Evaluate the report', completionCriteria: [{ id: 'cc1', description: 'Every claim is cited', kind: 'evidence', threshold: 1 }],
        scope: { included: ['latency'], excluded: ['pricing'], temporalBoundary: '2026' },
      },
      evidence: {
        sources: [source], passages: [{ id: 'p1', sourceId: 'src-1', chunkId: 'chunk-1', charRange: [0, 10], text: 'Long raw source evidence '.repeat(80) }],
        claims, edges: [], contradictions: [],
      },
      challenges: [{ id: 'ch1', claimId: 'c3', question: 'Is the sample biased?', kind: 'methodology', status: 'open', createdAt: now }],
      events: [], warnings: ['one fetch failed'], steering: [], usage: { searches: 0, opens: 0, investigations: 0, modelCalls: 0, startedAt: 0 },
      completion: { complete: false, gaps: ['Is the sample biased?'] },
      priorRuns: [], createdAt: 0, updatedAt: 1,
    } as unknown as ResearchRunState;

    const compacted = await compactResearchContext(state, { archiveStore: archive, contextWindow: 20_000 });
    expect(compacted.integrity.ok).toBe(true);
    expect(compacted.archiveIds.length).toBeGreaterThan(0);
    expect(compacted.summary.verifiedFacts?.some((fact) => fact.fact.includes('Verified latency'))).toBe(true);
    expect(compacted.summary.verifiedFacts?.some((fact) => fact.fact.includes('Supported but unconfirmed'))).toBe(false);
    expect(compacted.summary.unverified?.some((claim) => claim.claim.includes('Supported but unconfirmed'))).toBe(true);
    expect(compacted.summary.unverified?.some((claim) => claim.claim.includes('Contested claim'))).toBe(true);
    expect(compacted.summary.openQuestions?.join(' ')).toContain('Is the sample biased?');
    expect(compacted.summary.pendingApprovals?.join(' ')).toContain('adversarial:ch1');
    expect(compacted.report.tokensSaved).toBeGreaterThan(0);
    const retrieved = await restoreArchivedContext('conv-research', { sourceRef: 'https://example.org/report' }, { store: archive });
    expect(retrieved.text).toMatch(/Long raw source evidence/);
  });
});
