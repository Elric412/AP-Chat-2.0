/**
 * Plugin center — install, inspect and author workspace plugins.
 *
 * The page renders only what the runtime reports: mounted plugins, the tools
 * they actually registered, and the panels and commands they contribute to the
 * interface. Nothing here believes a plugin is active because it is enabled.
 */

import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  KeyRound,
  Layers,
  LayoutPanelTop,
  Package,
  Power,
  Puzzle,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react';
import { usePluginRuntime } from '../../hooks/use-plugins';
import { useBuiltinPluginState } from '../../hooks/use-builtin-plugins';
import {
  BUILTIN_PACKAGES,
  isBuiltinPackageEffectivelyEnabled,
  isBuiltinSkillEffectivelyEnabled,
} from '../../builtins/catalog-bridge';
import { SegmentedTabs, type SegmentedTabItem } from '../workspace/SegmentedTabs';
import { BuiltinPluginsSection } from './BuiltinPluginsSection';
import {
  catalogWithInstallState,
  exportPlugins,
  getPluginConfig,
  grantPluginPermission,
  importPlugins,
  installCatalogPlugin,
  installPlugin,
  listPluginPermissionGrants,
  pluginCommands,
  pluginDiagnostics,
  pluginKernelInspection,
  pluginPanels,
  pluginResources,
  pluginUiSurfaces,
  pluginSkills,
  pluginToolRefs,
  readPluginResource,
  reloadPlugin,
  revokePluginPermission,
  setPluginConfig,
  setPluginEnabled,
  uninstallPlugin,
  type InstalledPluginView,
  type PluginPanelView,
} from '../../plugin/runtime';
import { parsePluginManifestJson } from '../../plugin/schema';
import type { PluginConfigValue, WorkspacePlugin } from '../../plugin/types';
import type { PermissionId } from '../../apx/types';
import styles from './PluginCenter.module.css';

type Tab = 'discover' | 'installed' | 'workspace' | 'build';

const TABS: ReadonlyArray<SegmentedTabItem<Tab>> = [
  { id: 'discover', label: 'Discover', icon: Download },
  { id: 'installed', label: 'Installed', icon: Layers },
  { id: 'workspace', label: 'Workspace', icon: LayoutPanelTop },
  { id: 'build', label: 'Build', icon: Wrench },
];

const AUTHORING_PROMPT =
  'Create a workspace plugin for this app using create_plugin. First describe what it will add, then install it. ' +
  'Give it a stable kebab-case id, a short description, and at least one contribution: a composite tool that chains ' +
  'tools you already have, a skill with reusable instructions, a command, a panel, a hook, a declarative UI surface, or a prompt fragment. ' +
  'Use manifestVersion 2 and declare any permissions it needs; validate it with manage_plugins action "validate" before installing. Keep it specific to my workflow.';

const MANIFEST_EXAMPLE = JSON.stringify(
  {
    manifestVersion: 2,
    id: 'my-plugin',
    name: 'My plugin',
    version: '1.0.0',
    description: 'What this plugin adds, in one sentence.',
    category: 'general',
    contributions: {
      tools: [],
      skills: [
        {
          name: 'My skill',
          description: 'When to apply this skill.',
          instructions: 'The reusable instructions the assistant should follow.',
        },
      ],
      commands: [{ id: 'open-plugins', label: 'Open plugins', action: { type: 'panel', panelId: 'my-panel' } }],
      panels: [
        {
          id: 'my-panel',
          title: 'My panel',
          sections: [{ title: 'Notes', body: 'Anything worth keeping in view.' }],
        },
      ],
      prompt: [],
    },
  },
  null,
  2,
);

function contributionChips(plugin: WorkspacePlugin): string[] {
  const { tools, skills, commands, panels, prompt } = plugin.contributions;
  const chips: string[] = [];
  if (tools.length) chips.push(`${tools.length} tool${tools.length === 1 ? '' : 's'}`);
  if (skills.length) chips.push(`${skills.length} skill${skills.length === 1 ? '' : 's'}`);
  if (commands.length) chips.push(`${commands.length} command${commands.length === 1 ? '' : 's'}`);
  if (panels.length) chips.push(`${panels.length} panel${panels.length === 1 ? '' : 's'}`);
  if (prompt.length) chips.push(`${prompt.length} prompt`);
  if ((plugin.contributions.resources ?? []).length) chips.push(`${plugin.contributions.resources!.length} resource${plugin.contributions.resources!.length === 1 ? '' : 's'}`);
  if ((plugin.contributions.hooks ?? []).length) chips.push(`${plugin.contributions.hooks!.length} hook${plugin.contributions.hooks!.length === 1 ? '' : 's'}`);
  if ((plugin.contributions.workflows ?? []).length) chips.push(`${plugin.contributions.workflows!.length} workflow${plugin.contributions.workflows!.length === 1 ? '' : 's'}`);
  if ((plugin.contributions.mcp ?? []).length) chips.push(`${plugin.contributions.mcp!.length} MCP`);
  return chips;
}

function PluginDetails({
  entry,
  report,
}: {
  entry: InstalledPluginView;
  report: (tone: 'ok' | 'error', lines: string[]) => void;
}): JSX.Element {
  const plugin = entry.manifest;
  const configResult = getPluginConfig(plugin.id);
  const [draft, setDraft] = useState<Record<string, PluginConfigValue>>(configResult.values);
  const [resourcePreview, setResourcePreview] = useState<{ title: string; content: string } | null>(null);
  const [busyResource, setBusyResource] = useState<string | null>(null);
  const grants = listPluginPermissionGrants(plugin.id);
  const resources = pluginResources().filter((resource) => resource.pluginId === plugin.id);
  const uiContributions = plugin.contributions.ui ?? [];
  const diagnostics = pluginDiagnostics(plugin.id).slice(-6).reverse();
  const fields = plugin.config?.fields ?? {};
  const requiredPermissions = plugin.permissions ?? [];

  const saveConfig = () => {
    const result = setPluginConfig(plugin.id, draft);
    if (!result.ok) {
      report('error', result.errors);
      return;
    }
    setDraft(result.values);
    report(
      'ok',
      result.restartRequired
        ? [`Saved configuration for “${plugin.name}”. Reload the plugin to apply restart-required changes.`]
        : [`Saved configuration for “${plugin.name}”.`],
    );
  };

  const inspectResource = async (resourceId: string, title: string) => {
    setBusyResource(resourceId);
    try {
      const result = await readPluginResource(plugin.id, resourceId);
      if (!result.ok) {
        report('error', [result.error]);
        setResourcePreview(null);
        return;
      }
      setResourcePreview({ title: result.resource.title, content: result.content ?? '(no inline content)' });
    } finally {
      setBusyResource(null);
    }
  };

  const togglePermission = (permission: PermissionId) => {
    const activeGrant = grants.find(
      (grant) => grant.permission === permission && grant.revokedAt === null && (grant.expiresAt === null || grant.expiresAt > Date.now()),
    );
    if (activeGrant) {
      const result = revokePluginPermission(activeGrant.id);
      report(result.ok ? 'ok' : 'error', result.ok
        ? [result.disabled
            ? `Revoked ${permission}. “${plugin.name}” was disabled because a required permission is now missing.`
            : `Revoked ${permission} from “${plugin.name}”.`]
        : result.errors);
      return;
    }
    const result = grantPluginPermission(plugin.id, permission);
    report(result.ok ? 'ok' : 'error', result.ok
      ? [`Granted ${permission} to “${plugin.name}”. Re-enable the plugin if it was blocked.`]
      : result.errors);
  };

  return (
    <div className={styles.details}>
      <div className={styles.detailMeta}>
        <span><Activity size={13} aria-hidden="true" /> {entry.state}</span>
        {entry.generation !== undefined && <span>generation {entry.generation}</span>}
        <span>
          health {entry.health.status}
          {entry.health.totalInvocations > 0 ? ` · ${entry.health.successfulInvocations}/${entry.health.totalInvocations} ok` : ''}
        </span>
        {entry.restartRequired && <span data-tone="warning">restart required</span>}
      </div>

      {(plugin.dependencies?.length ?? 0) > 0 && (
        <div className={styles.detailSection}>
          <h4>Dependencies</h4>
          <div className={styles.chips}>
            {plugin.dependencies!.map((dependency) => (
              <span key={dependency.id} className={styles.chip}>
                {dependency.id}@{dependency.version}{dependency.optional ? ' · optional' : ''}
              </span>
            ))}
          </div>
        </div>
      )}

      {requiredPermissions.length > 0 && (
        <div className={styles.detailSection}>
          <h4><KeyRound size={13} aria-hidden="true" /> Permissions</h4>
          <ul className={styles.detailList}>
            {requiredPermissions.map((request) => {
              const granted = grants.some(
                (grant) => grant.permission === request.permission && grant.revokedAt === null && (grant.expiresAt === null || grant.expiresAt > Date.now()),
              );
              return (
                <li key={request.permission}>
                  <div>
                    <code>{request.permission}</code>{' '}
                    <span className={styles.muted}>{request.required ? 'required' : 'optional'} · {request.reason}</span>
                  </div>
                  <button type="button" className={styles.ghost} onClick={() => togglePermission(request.permission)}>
                    {granted ? 'Revoke' : 'Grant'}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {Object.keys(fields).length > 0 && (
        <div className={styles.detailSection}>
          <h4><Settings2 size={13} aria-hidden="true" /> Configuration</h4>
          <div className={styles.configGrid}>
            {Object.entries(fields).map(([name, field]) => {
              const value = draft[name] ?? field.default;
              return (
                <label key={name} className={styles.configField}>
                  <span>{name}{field.required ? ' *' : ''}</span>
                  {field.type === 'boolean' ? (
                    <input
                      type="checkbox"
                      checked={value === true}
                      onChange={(event) => setDraft((current) => ({ ...current, [name]: event.target.checked }))}
                    />
                  ) : field.type === 'number' ? (
                    <input
                      type="number"
                      value={typeof value === 'number' ? value : ''}
                      onChange={(event) => setDraft((current) => ({ ...current, [name]: event.target.value === '' ? 0 : Number(event.target.value) }))}
                    />
                  ) : (
                    <input
                      type="text"
                      value={typeof value === 'string' ? value : ''}
                      placeholder={field.type === 'credential-ref' ? 'credential reference' : field.description}
                      onChange={(event) => setDraft((current) => ({ ...current, [name]: event.target.value }))}
                    />
                  )}
                  <small>{field.description}{field.restartRequired ? ' · restart required' : ''}</small>
                </label>
              );
            })}
          </div>
          <div className={styles.detailActions}>
            <button type="button" className={styles.primary} onClick={saveConfig}>Save configuration</button>
            {entry.restartRequired && (
              <button
                type="button"
                className={styles.ghost}
                onClick={() => {
                  const result = reloadPlugin(plugin.id);
                  report(result.ok ? 'ok' : 'error', result.ok ? [`Reloaded “${plugin.name}”.`] : result.errors);
                }}
              >
                <RefreshCw size={13} aria-hidden="true" /> Reload plugin
              </button>
            )}
          </div>
          {!configResult.ok && configResult.errors.length > 0 && (
            <p className={styles.errorLine} role="alert">
              <AlertTriangle size={13} aria-hidden="true" /> {configResult.errors[0]}
            </p>
          )}
        </div>
      )}

      {resources.length > 0 && (
        <div className={styles.detailSection}>
          <h4><FileText size={13} aria-hidden="true" /> Resources</h4>
          <div className={styles.chips}>
            {resources.map((resource) => (
              <button
                key={resource.id}
                type="button"
                className={styles.ghost}
                disabled={busyResource === resource.id}
                onClick={() => void inspectResource(resource.id, resource.title)}
              >
                {resource.title} · {resource.kind}
              </button>
            ))}
          </div>
          {resourcePreview && (
            <div className={styles.resourcePreview}>
              <strong>{resourcePreview.title}</strong>
              <pre>{resourcePreview.content.slice(0, 4_000)}</pre>
            </div>
          )}
        </div>
      )}

      {uiContributions.length > 0 && (
        <div className={styles.detailSection}>
          <h4>Interface contributions</h4>
          <ul className={styles.detailList}>
            {uiContributions.map((ui) => (
              <li key={ui.id}>
                <div>
                  <strong>{ui.title}</strong>{' '}
                  <span className={styles.muted}>{ui.kind}</span>
                  {ui.description && <div className={styles.muted}>{ui.description}</div>}
                  {ui.body && <div className={styles.muted}>{ui.body}</div>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {diagnostics.length > 0 && (
        <div className={styles.detailSection}>
          <h4>Diagnostics</h4>
          <ul className={styles.detailList}>
            {diagnostics.map((diagnostic) => (
              <li key={diagnostic.id}>
                <div>
                  <code>{diagnostic.code}</code>{' '}
                  <span className={styles.muted}>{diagnostic.message}</span>
                </div>
                <span className={styles.muted}>{diagnostic.severity}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function PluginCenter({ initialTab = 'discover' }: { initialTab?: Tab }): JSX.Element {
  const runtime = usePluginRuntime();
  const builtinPluginState = useBuiltinPluginState();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; lines: string[] } | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  const [editor, setEditor] = useState('');
  const [busy, setBusy] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const { activeBuiltinCount, totalBuiltinSkills } = useMemo(() => {
    const packagesById = new Map(BUILTIN_PACKAGES.map((pkg) => [pkg.id, pkg]));
    let active = 0;
    let skillCount = 0;
    for (const pkg of BUILTIN_PACKAGES) {
      if (!isBuiltinPackageEffectivelyEnabled(pkg, builtinPluginState)) continue;
      active += 1;
      for (const skill of pkg.owned.skills) {
        if (isBuiltinSkillEffectivelyEnabled(skill, packagesById, builtinPluginState)) {
          skillCount += 1;
        }
      }
    }
    return { activeBuiltinCount: active, totalBuiltinSkills: skillCount };
  }, [builtinPluginState]);

  // The runtime returns the same arrays until a plugin is mounted or removed,
  // so these reads are cheap and stay referentially stable between renders.
  const catalog = catalogWithInstallState();
  const panels = pluginPanels();
  const commands = pluginCommands();
  const skills = pluginSkills();
  const tools = pluginToolRefs();
  const kernel = pluginKernelInspection();
  const hostSurfaces = [
    ...pluginUiSurfaces('settings-section'),
    ...pluginUiSurfaces('resource-viewer'),
    ...pluginUiSurfaces('contextual-action'),
    ...pluginUiSurfaces('status-item'),
  ];

  const selectedPanelKey = searchParams.get('panel') ?? (panels[0] ? `${panels[0].pluginId}:${panels[0].id}` : '');
  const selectedPanel = panels.find((panel) => `${panel.pluginId}:${panel.id}` === selectedPanelKey) ?? panels[0];

  const activeCount = runtime.plugins.filter((plugin) => plugin.active).length;
  // A plugin can be installed and still fail to mount (a colliding tool name, a
  // manifest a newer runtime no longer accepts). The catalog used to show only
  // "Installed", which hid the reason its contributions were missing.
  const installedState = new Map(
    runtime.plugins.map((entry) => [
      entry.manifest.id,
      { active: entry.active, enabled: entry.enabled, error: entry.error },
    ]),
  );

  const report = (tone: 'ok' | 'error', lines: string[]) => setNotice({ tone, lines });

  /** Uninstall then install: a plugin that is installed but not active has no
   *  other way back, and the catalog button used to be permanently disabled. */
  const repairFromCatalog = (id: string) => {
    uninstallPlugin(id);
    installFromCatalog(id);
  };

  const installFromCatalog = (id: string) => {
    const result = installCatalogPlugin(id);
    report(
      result.ok ? 'ok' : 'error',
      result.ok && result.manifest
        ? [`Installed “${result.manifest.name}”. ${contributionChips(result.manifest).join(', ')} now active.`]
        : result.errors,
    );
  };

  const togglePlugin = (id: string, enabled: boolean) => {
    const result = setPluginEnabled(id, enabled);
    report(result.ok ? 'ok' : 'error', result.ok ? [`${enabled ? 'Enabled' : 'Disabled'} “${id}”.`] : result.errors);
  };

  const removePlugin = (id: string) => {
    if (pendingRemoval !== id) {
      setPendingRemoval(id);
      return;
    }
    setPendingRemoval(null);
    const removed = uninstallPlugin(id);
    report(removed ? 'ok' : 'error', [removed ? `Removed “${id}” and withdrew its contributions.` : `“${id}” was not installed.`]);
  };

  const installFromEditor = () => {
    setBusy(true);
    try {
      const parsed = parsePluginManifestJson(editor);
      const result = installPlugin(parsed, 'authoring');
      if (result.ok && result.manifest) {
        report('ok', [
          `Installed “${result.manifest.name}”. ${contributionChips(result.manifest).join(', ')}.`,
          ...result.warnings,
        ]);
        setEditor('');
      } else {
        report('error', result.errors);
      }
    } catch (error) {
      report('error', [`The manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`]);
    } finally {
      setBusy(false);
    }
  };

  const importFromEditor = () => {
    setBusy(true);
    try {
      const results = importPlugins(editor);
      const failures = results.flatMap((result) => result.errors);
      report(failures.length > 0 ? 'error' : 'ok', failures.length > 0 ? failures : [
        `Imported ${results.filter((result) => result.ok).length} plugin(s).`,
      ]);
      setEditor('');
    } catch (error) {
      report('error', [`Import failed: ${error instanceof Error ? error.message : String(error)}`]);
    } finally {
      setBusy(false);
    }
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      report('ok', [`${label} copied.`]);
    } catch {
      report('error', ['Clipboard access was refused by the browser.']);
    }
  };

  return (
    <div className={styles.container}>
      <div className={styles.summary}>
        {BUILTIN_PACKAGES.length > 0 && (
          <div className={styles.summaryItem}>
            <Package size={16} aria-hidden="true" />
            <span>
              <strong>{activeBuiltinCount}/{BUILTIN_PACKAGES.length}</strong> built-in packages
            </span>
          </div>
        )}
        <div className={styles.summaryItem}>
          <Puzzle size={16} aria-hidden="true" />
          <span>
            <strong>{runtime.plugins.length}</strong> installed
          </span>
        </div>
        <div className={styles.summaryItem}>
          <Power size={16} aria-hidden="true" />
          <span>
            <strong>{activeCount + activeBuiltinCount}</strong> active
          </span>
        </div>
        <div className={styles.summaryItem}>
          <Terminal size={16} aria-hidden="true" />
          <span>
            <strong>{tools.length}</strong> plugin tools
          </span>
        </div>
        <div className={styles.summaryItem}>
          <Sparkles size={16} aria-hidden="true" />
          <span>
            <strong>{skills.length + totalBuiltinSkills}</strong> plugin skills
          </span>
        </div>
        <div className={styles.summaryItem}>
          <LayoutPanelTop size={16} aria-hidden="true" />
          <span>
            <strong>{panels.length}</strong> panels · <strong>{commands.length}</strong> commands
          </span>
        </div>
      </div>

      <BuiltinPluginsSection />

      <SegmentedTabs
        tabs={TABS}
        value={tab}
        onChange={setTab}
        layoutId="plugin-center-tabs"
        size="compact"
        ariaLabel="Plugin center sections"
      />

      {notice && (
        <div
          className={styles.notice}
          data-tone={notice.tone}
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.tone === 'error' ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
          <div className={styles.noticeBody}>
            {notice.lines.map((line, index) => (
              <p key={index}>{line}</p>
            ))}
          </div>
        </div>
      )}

      {tab === 'discover' && (
        <section className={styles.section} aria-label="Plugin catalog">
          <div className={styles.sectionHead}>
            <h2>Catalog</h2>
            <p>Installable plugins that add real tools, skills and surfaces. Installs are local to this browser.</p>
          </div>
          <div className={styles.grid}>
            {catalog.map((plugin) => (
              <article key={plugin.id} className={styles.card}>
                <div className={styles.cardTop}>
                  <span className={styles.pluginIcon} aria-hidden="true">
                    {plugin.icon ?? '🧩'}
                  </span>
                  <div className={styles.cardTitle}>
                    <h3>{plugin.name}</h3>
                    <span className={styles.pluginId}>{plugin.id}</span>
                  </div>
                  {plugin.active ? (
                    <span className={styles.stateChip} data-state="active">
                      Active
                    </span>
                  ) : plugin.installed ? (
                    <span
                      className={styles.stateChip}
                      data-state={installedState.get(plugin.id)?.error ? 'error' : 'installed'}
                    >
                      {installedState.get(plugin.id)?.error
                        ? 'Failed to activate'
                        : installedState.get(plugin.id)?.enabled === false
                          ? 'Disabled'
                          : 'Installed'}
                    </span>
                  ) : null}
                </div>
                <p className={styles.cardDesc}>{plugin.description}</p>
                {installedState.get(plugin.id)?.error && (
                  <p className={styles.errorLine} role="alert">
                    <AlertTriangle size={13} aria-hidden="true" /> {installedState.get(plugin.id)?.error}
                  </p>
                )}
                <div className={styles.chips}>
                  {contributionChips(plugin).map((chip) => (
                    <span key={chip} className={styles.chip}>
                      {chip}
                    </span>
                  ))}
                  <span className={styles.chip} data-muted="true">
                    {plugin.category}
                  </span>
                </div>
                <div className={styles.cardActions}>
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={plugin.active}
                    onClick={() =>
                      plugin.installed ? repairFromCatalog(plugin.id) : installFromCatalog(plugin.id)
                    }
                  >
                    <Download size={14} aria-hidden="true" />
                    {plugin.active ? 'Installed' : plugin.installed ? 'Repair' : 'Install'}
                  </button>
                  {plugin.homepage && (
                    <a className={styles.ghost} href={plugin.homepage} target="_blank" rel="noreferrer">
                      <ExternalLink size={14} aria-hidden="true" /> Docs
                    </a>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {tab === 'installed' && (
        <section className={styles.section} aria-label="Installed plugins">
          <div className={styles.sectionHead}>
            <h2>Workspace plugins</h2>
            <p>Disabling a plugin withdraws its tools and surfaces without deleting the manifest.</p>
          </div>

          {runtime.plugins.length === 0 ? (
            <div className={styles.empty}>
              <Puzzle size={20} aria-hidden="true" />
              <p>No plugins installed yet.</p>
              <button type="button" className={styles.primary} onClick={() => setTab('discover')}>
                Browse the catalog
              </button>
            </div>
          ) : (
            <div className={styles.list}>
              {runtime.plugins.map((entry) => {
                const plugin = entry.manifest;
                const toolNames = plugin.contributions.tools.map((tool) => tool.name);
                return (
                  <article key={plugin.id} className={styles.row} data-disabled={!entry.enabled}>
                    <span className={styles.pluginIcon} aria-hidden="true">
                      {plugin.icon ?? '🧩'}
                    </span>
                    <div className={styles.rowBody}>
                      <div className={styles.rowHead}>
                        <h3>{plugin.name}</h3>
                        <code className={styles.pluginId}>
                          {plugin.id}@{plugin.version}
                        </code>
                        <span className={styles.stateChip} data-state={entry.active ? 'active' : entry.error ? 'error' : 'installed'}>
                          {entry.active ? 'Active' : entry.error ? 'Failed' : entry.enabled ? 'Pending' : 'Disabled'}
                        </span>
                      </div>
                      <p className={styles.cardDesc}>{plugin.description}</p>
                      <div className={styles.chips}>
                        {contributionChips(plugin).map((chip) => (
                          <span key={chip} className={styles.chip}>
                            {chip}
                          </span>
                        ))}
                        <span className={styles.chip} data-muted="true">
                          {entry.source}
                        </span>
                      </div>
                      {toolNames.length > 0 && (
                        <p className={styles.toolNames}>
                          Tools: {toolNames.map((name) => <code key={name}>{name}</code>)}
                        </p>
                      )}
                      {entry.error && (
                        <p className={styles.errorLine} role="alert">
                          <AlertTriangle size={13} aria-hidden="true" /> {entry.error}
                        </p>
                      )}
                      {expandedId === plugin.id && <PluginDetails entry={entry} report={report} />}
                    </div>
                    <div className={styles.rowActions}>
                      <button
                        type="button"
                        className={styles.ghost}
                        aria-expanded={expandedId === plugin.id}
                        onClick={() => setExpandedId((current) => (current === plugin.id ? null : plugin.id))}
                      >
                        {expandedId === plugin.id ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                        Details
                      </button>
                      <button
                        type="button"
                        className={styles.ghost}
                        onClick={() => togglePlugin(plugin.id, !entry.enabled)}
                      >
                        <Power size={14} aria-hidden="true" />
                        {entry.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className={styles.danger}
                        onClick={() => removePlugin(plugin.id)}
                        onBlur={() => setPendingRemoval(null)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {pendingRemoval === plugin.id ? 'Confirm removal' : 'Remove'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <div className={styles.kernel}>
            <div className={styles.sectionHead}>
              <h3>
                <ShieldCheck size={15} aria-hidden="true" /> Plugin kernel
              </h3>
              <p>
                Tool registrations and prompt fragments are effects on the plugin host. Unmounting a plugin disposes
                its effects in reverse order and withdraws the skills, commands and panels it declared; a plugin whose
                activation throws is rolled back before it can leave state behind.
              </p>
            </div>
            {kernel.length === 0 ? (
              <p className={styles.muted}>No workspace plugins are mounted on the host.</p>
            ) : (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Plugin</th>
                      <th scope="col">State</th>
                      <th scope="col">Effects</th>
                      <th scope="col">Waiting for</th>
                    </tr>
                  </thead>
                  <tbody>
                    {kernel.map((row) => (
                      <tr key={row.name}>
                        <td>
                          <code>{row.name}</code>
                        </td>
                        <td>{row.state}</td>
                        <td>{row.effects}</td>
                        <td className={styles.muted}>{row.waitingFor.join(', ') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {tab === 'workspace' && (
        <section className={styles.section} aria-label="Plugin workspace">
          <div className={styles.sectionHead}>
            <h2>Workspace surfaces</h2>
            <p>Panels, commands and skills contributed by active plugins. Commands are also in the command palette.</p>
          </div>

          {panels.length === 0 ? (
            <div className={styles.empty}>
              <LayoutPanelTop size={20} aria-hidden="true" />
              <p>No plugin panels yet. Install one from the catalog, or ask the assistant to build a panel for you.</p>
            </div>
          ) : (
            <div className={styles.surfaceLayout}>
              <nav className={styles.panelList} aria-label="Plugin panels">
                {panels.map((panel) => {
                  const key = `${panel.pluginId}:${panel.id}`;
                  return (
                    <button
                      key={key}
                      type="button"
                      className={styles.panelButton}
                      data-active={selectedPanelKey === key}
                      onClick={() => setSearchParams({ panel: key })}
                    >
                      <span aria-hidden="true">{panel.icon ?? '🧩'}</span>
                      <span>
                        <strong>{panel.title}</strong>
                        <small>{panel.pluginName}</small>
                      </span>
                    </button>
                  );
                })}
              </nav>
              <div className={styles.panelView}>{selectedPanel && <PanelView panel={selectedPanel} />}</div>
            </div>
          )}

          {hostSurfaces.length > 0 && (
            <div className={styles.surfaceMeta} aria-label="Plugin interface contributions">
              <div>
                <h3>Interface contributions</h3>
                <p className={styles.muted}>Host-rendered declarative surfaces. Plugin UI never runs HTML or scripts in the app.</p>
                <ul className={styles.plainList}>
                  {hostSurfaces.map((surface) => (
                    <li key={surface.id}>
                      <strong>{surface.title}</strong>{' '}
                      <span className={styles.muted}>{surface.definition.kind} · {surface.pluginName}</span>
                      {surface.definition.description && <div className={styles.muted}>{surface.definition.description}</div>}
                      {surface.definition.body && <div className={styles.muted}>{surface.definition.body}</div>}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          <div className={styles.surfaceMeta}>
            <div>
              <h3>Commands</h3>
              {commands.length === 0 ? (
                <p className={styles.muted}>No plugin commands active.</p>
              ) : (
                <ul className={styles.plainList}>
                  {commands.map((command) => (
                    <li key={`${command.pluginId}:${command.id}`}>
                      <code>{command.label}</code> <span className={styles.muted}>{command.pluginName}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3>Skills</h3>
              {skills.length === 0 ? (
                <p className={styles.muted}>No plugin skills active.</p>
              ) : (
                <ul className={styles.plainList}>
                  {skills.map((skill) => (
                    <li key={skill.id}>
                      <code>{skill.name}</code> <span className={styles.muted}>{skill.description}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}

      {tab === 'build' && (
        <section className={styles.section} aria-label="Build plugins">
          <div className={styles.sectionHead}>
            <h2>Build a plugin</h2>
            <p>
              Ask the assistant to author one, or write a manifest directly. Manifests are validated before anything is
              mounted; composite tools may only chain tools the workspace already has.
            </p>
          </div>

          <div className={styles.buildActions}>
            <button type="button" className={styles.primary} onClick={() => navigate('/')}>
              <Send size={14} aria-hidden="true" /> Create with chat
            </button>
            <button type="button" className={styles.ghost} onClick={() => void copyToClipboard(AUTHORING_PROMPT, 'Prompt')}>
              <Copy size={14} aria-hidden="true" /> Copy authoring prompt
            </button>
            <button
              type="button"
              className={styles.ghost}
              onClick={() => void copyToClipboard(exportPlugins(), 'Installed plugins')}
            >
              <Download size={14} aria-hidden="true" /> Export installed
            </button>
          </div>

          <label className={styles.editorLabel} htmlFor="plugin-manifest">
            Manifest JSON
          </label>
          <textarea
            id="plugin-manifest"
            className={styles.editor}
            value={editor}
            onChange={(event) => setEditor(event.target.value)}
            placeholder={MANIFEST_EXAMPLE}
            spellCheck={false}
            rows={16}
          />

          <div className={styles.cardActions}>
            <button type="button" className={styles.primary} disabled={busy || editor.trim().length === 0} onClick={installFromEditor}>
              <Upload size={14} aria-hidden="true" /> Install manifest
            </button>
            <button
              type="button"
              className={styles.ghost}
              disabled={busy || editor.trim().length === 0}
              onClick={() => void copyToClipboard(MANIFEST_EXAMPLE, 'Example manifest')}
            >
              <Copy size={14} aria-hidden="true" /> Copy example
            </button>
            <button type="button" className={styles.ghost} disabled={busy || editor.trim().length === 0} onClick={importFromEditor}>
              <Download size={14} aria-hidden="true" /> Import export file
            </button>
          </div>

          <div className={styles.sectionHead}>
            <h3>
              <ShieldCheck size={15} aria-hidden="true" /> What a plugin can do
            </h3>
          </div>
          <ul className={styles.plainList}>
            <li>Composite tools call existing tools in order. They cannot wrap approval-gated tools or plugin control tools.</li>
            <li>HTTP tools make one HTTPS request. No credentials, no localhost, no HTTP.</li>
            <li>Skills load on demand through <code>load_skill</code>; commands and panels extend the interface.</li>
            <li>Prompt fragments are context, never permission. Gates still decide what can run.</li>
          </ul>
        </section>
      )}
    </div>
  );
}

function PanelView({ panel }: { panel: PluginPanelView }): JSX.Element {
  return (
    <article className={styles.panelCard}>
      <header className={styles.panelHead}>
        <span className={styles.pluginIcon} aria-hidden="true">
          {panel.icon ?? '🧩'}
        </span>
        <div>
          <h3>{panel.title}</h3>
          <p className={styles.muted}>{panel.description ?? `Contributed by ${panel.pluginName}.`}</p>
        </div>
      </header>
      {panel.sections.map((section, index) => (
        <section key={index} className={styles.panelSection}>
          {section.title && <h4>{section.title}</h4>}
          {section.body && <p className={styles.panelBody}>{section.body}</p>}
          {section.stats && section.stats.length > 0 && (
            <dl className={styles.stats}>
              {section.stats.map((stat) => (
                <div key={stat.label} className={styles.stat}>
                  <dt>{stat.label}</dt>
                  <dd>{stat.value}</dd>
                </div>
              ))}
            </dl>
          )}
          {section.links && section.links.length > 0 && (
            <ul className={styles.links}>
              {section.links.map((link) => (
                <li key={link.href}>
                  <a href={link.href} target="_blank" rel="noreferrer">
                    {link.label} <ExternalLink size={12} aria-hidden="true" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </article>
  );
}
