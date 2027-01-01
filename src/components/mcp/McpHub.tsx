import { useCallback, useEffect, useMemo, useState } from 'react';
import { HookDiagnostics } from './HookDiagnostics';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  MessageSquare,
  Plug,
  PlugZap,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Terminal,
  Wrench,
} from 'lucide-react';
import { apiClient } from '../../lib/api-client';
import styles from './McpHub.module.css';

interface McpServerView {
  id: string;
  name: string;
  description: string;
  transport: 'streamable-http' | 'stdio' | 'http-sse-legacy';
  endpoint: string;
  publisher: string | null;
  enabled: boolean;
  status: string;
  health: { status: string; latencyMs: number; consecutiveFailures: number; lastError: string | null };
  lastConnectedAt: number | null;
  lastError: string | null;
  protocolVersion: string | null;
  protocolEra?: 'modern' | 'legacy' | null;
  scope?: string | null;
  serverName: string | null;
  counts: { tools: number; resources: number; resourceTemplates: number; prompts: number };
  changedCapabilities: Array<{ kind: string; name: string; current: string; previous: string }>;
  approved: boolean;
  hasCredential: boolean;
}

interface McpCapabilityView {
  serverId: string;
  serverName: string;
  kind: 'tool' | 'resource' | 'prompt';
  name: string;
  namespacedName: string | null;
  title: string;
  description: string;
  fingerprint: string;
  changed: boolean;
  approved: boolean;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | null;
  annotations?: Record<string, unknown>;
  mimeType?: string | null;
  arguments?: Array<{ name: string; required: boolean; description?: string | null }>;
  apxCapabilityId: string | null;
}

interface McpDiagnostic {
  at: number;
  level: 'info' | 'warn' | 'error';
  serverId: string;
  message: string;
}

interface McpState {
  stdioAllowed: boolean;
  servers: McpServerView[];
  capabilities: McpCapabilityView[];
  diagnostics: McpDiagnostic[];
}

interface InstallResult {
  ok: boolean;
  reasons: string[];
  capabilityCount: number;
  generationId: string | null;
}

const EMPTY_STATE: McpState = { stdioAllowed: false, servers: [], capabilities: [], diagnostics: [] };

export function McpHub(): JSX.Element {
  const [state, setState] = useState<McpState>(EMPTY_STATE);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<'servers' | 'capabilities' | 'diagnostics' | 'hooks'>('servers');
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'tool' | 'resource' | 'prompt'>('all');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [installNotice, setInstallNotice] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: '',
    transport: 'streamable-http' as 'streamable-http' | 'stdio',
    url: '',
    token: '',
    command: '',
    args: '',
    allowPrivateNetwork: false,
  });

  const applyPayload = useCallback((payload: Partial<McpState>) => {
    setState({
      stdioAllowed: payload.stdioAllowed ?? false,
      servers: payload.servers ?? [],
      capabilities: payload.capabilities ?? [],
      diagnostics: payload.diagnostics ?? [],
    });
    setError(null);
  }, []);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/mcp/state', { headers: apiClient.getAuthHeaders() });
      const text = await response.text();
      const payload = text ? (JSON.parse(text) as Partial<McpState> & { error?: { message?: string } }) : {};
      if (!response.ok) throw new Error(payload.error?.message ?? `MCP state request failed (${response.status})`);
      applyPayload(payload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [applyPayload]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = useCallback(
    async (key: string, path: string, init: RequestInit = {}) => {
      setBusy(key);
      setError(null);
      setInstallNotice(null);
      try {
        const response = await fetch(path, {
          ...init,
          headers: { ...apiClient.getAuthHeaders(), 'content-type': 'application/json', ...(init.headers ?? {}) },
        });
        const text = await response.text();
        const payload = text ? JSON.parse(text) : {};
        if (!response.ok) {
          const message = payload?.error?.message ?? payload?.error ?? `request failed (${response.status})`;
          throw new Error(typeof message === 'string' ? message : JSON.stringify(message));
        }
        if (payload?.state) applyPayload(payload.state);
        else await load();
        return payload as Record<string, unknown>;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [applyPayload, load],
  );

  const addServer = async (): Promise<void> => {
    if (!form.name.trim()) return;
    let credentialRef: string | null = null;
    if (form.token.trim()) {
      credentialRef = `MCP_TOKEN_${form.name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`.slice(0, 100);
      const stored = await act('credentials', '/api/mcp/credentials', {
        method: 'POST',
        body: JSON.stringify({ ref: credentialRef, value: form.token.trim() }),
      });
      if (stored === null) return;
    }
    const body =
      form.transport === 'stdio'
        ? {
            name: form.name,
            transport: 'stdio',
            command: form.command,
            args: form.args.split(/\s+/).filter(Boolean),
          }
        : {
            name: form.name,
            transport: 'streamable-http',
            url: form.url,
            credentialRef,
            allowPrivateNetwork: form.allowPrivateNetwork,
          };
    const created = await act('add', '/api/mcp/servers', { method: 'POST', body: JSON.stringify(body) });
    if (created) setForm({ ...form, name: '', url: '', token: '', command: '', args: '' });
  };

  const install = async (server: McpServerView): Promise<void> => {
    const result = (await act(`install-${server.id}`, `/api/mcp/servers/${server.id}/install`, { method: 'POST' })) as
      | { result?: InstallResult }
      | null;
    if (result?.result) {
      const payload = result.result;
      setInstallNotice(
        payload.ok
          ? `Installed ${payload.capabilityCount} MCP tool(s) into APX${payload.generationId ? ` (generation ${payload.generationId})` : ''}.`
          : `APX rejected the install: ${payload.reasons.join('; ')}`,
      );
    }
  };

  const connected = state.servers.filter((server) => server.status === 'connected').length;
  const totalTools = state.servers.reduce((sum, server) => sum + server.counts.tools, 0);
  const pendingApproval = state.servers.filter((server) => server.counts.tools > 0 && !server.approved).length;
  const changed = state.servers.reduce((sum, server) => sum + server.changedCapabilities.length, 0);

  const capabilities = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return state.capabilities.filter((capability) => {
      if (kindFilter !== 'all' && capability.kind !== kindFilter) return false;
      if (!needle) return true;
      return `${capability.name} ${capability.title} ${capability.description} ${capability.serverName}`.toLowerCase().includes(needle);
    });
  }, [state.capabilities, query, kindFilter]);

  return (
    <section className={styles.hub} aria-label="MCP ecosystem hub">
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>
            <Plug size={13} aria-hidden="true" /> External capabilities
          </span>
          <h3 className={styles.title}>MCP Hub</h3>
          <p className={styles.subtitle}>
            Connected Model Context Protocol servers contribute tools to APX as external providers. Every call runs
            through the execution kernel with the grants below.
          </p>
        </div>
        <button type="button" className={styles.action} onClick={() => void load()} disabled={busy !== null}>
          <RefreshCw size={14} /> Refresh
        </button>
      </header>

      <div className={styles.metrics}>
        <div className={styles.metric}>
          <span className={styles.metricValue}>{state.servers.length}</span>
          <span className={styles.metricLabel}>servers</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricValue}>{connected}</span>
          <span className={styles.metricLabel}>connected</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricValue}>{totalTools}</span>
          <span className={styles.metricLabel}>tools</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricValue}>{pendingApproval}</span>
          <span className={styles.metricLabel}>awaiting approval</span>
        </div>
        <div className={styles.metric}>
          <span className={styles.metricValue}>{changed}</span>
          <span className={styles.metricLabel}>changed caps</span>
        </div>
      </div>

      {error ? (
        <p className={styles.error}>
          <AlertTriangle size={14} /> {error}
        </p>
      ) : null}
      {installNotice ? <p className={styles.notice}>{installNotice}</p> : null}

      <nav className={styles.tabs} aria-label="MCP hub sections">
        {(['servers', 'capabilities', 'diagnostics', 'hooks'] as const).map((entry) => (
          <button
            key={entry}
            type="button"
            className={entry === tab ? styles.tabActive : styles.tab}
            onClick={() => setTab(entry)}
          >
            {entry === 'servers' ? 'Servers' : entry === 'capabilities' ? 'Capabilities' : 'Diagnostics'}
          </button>
        ))}
      </nav>

      {tab === 'servers' ? (
        <>
          <div className={styles.list}>
            {state.servers.length === 0 ? (
              <p className={styles.muted}>No MCP server is configured yet. Add one below to discover its capabilities.</p>
            ) : (
              state.servers.map((server) => (
                <article key={server.id} className={styles.server}>
                  <div className={styles.serverHead}>
                    <div>
                      <div className={styles.serverTitle}>
                        {server.transport === 'stdio' ? <Terminal size={14} /> : <PlugZap size={14} />}
                        {server.name}
                        <span className={statusClass(server.status, styles)}>{server.status}</span>
                        {server.approved ? (
                          <span className={styles.approved}>
                            <ShieldCheck size={12} /> approved
                          </span>
                        ) : server.counts.tools > 0 ? (
                          <span className={styles.unapproved}>not approved</span>
                        ) : null}
                      </div>
                      <p className={styles.serverMeta}>
                        {server.serverName ? `${server.serverName} · ` : ''}
                        {server.protocolVersion ?? 'no protocol negotiated'}{server.protocolEra ? ` (${server.protocolEra})` : ''}{server.scope ? ` · ${server.scope}` : ''} · {server.counts.tools} tools ·{' '}
                        {server.counts.resources} resources · {server.counts.prompts} prompts
                      </p>
                      <code className={styles.endpoint}>{server.endpoint}</code>
                      {server.lastError ? <p className={styles.errorLine}>{server.lastError}</p> : null}
                      {server.changedCapabilities.length > 0 ? (
                        <p className={styles.warningLine}>
                          <AlertTriangle size={12} /> {server.changedCapabilities.length} capability change(s) since the
                          approved surface: {server.changedCapabilities.map((entry) => entry.name).join(', ')}
                        </p>
                      ) : null}
                    </div>
                    <div className={styles.serverActions}>
                      <button
                        type="button"
                        className={styles.small}
                        disabled={busy !== null}
                        onClick={() => void act(`connect-${server.id}`, `/api/mcp/servers/${server.id}/connect`, { method: 'POST' })}
                      >
                        {server.status === 'connected' ? 'Reconnect' : 'Connect'}
                      </button>
                      <button
                        type="button"
                        className={styles.small}
                        disabled={busy !== null || server.status !== 'connected'}
                        onClick={() => void act(`refresh-${server.id}`, `/api/mcp/servers/${server.id}/refresh`, { method: 'POST' })}
                      >
                        Refresh caps
                      </button>
                      <button
                        type="button"
                        className={styles.small}
                        disabled={busy !== null || server.counts.tools === 0}
                        onClick={() => void act(`approve-${server.id}`, `/api/mcp/servers/${server.id}/approve`, { method: 'POST' })}
                      >
                        {server.approved ? 'Re-approve' : 'Approve'}
                      </button>
                      <button
                        type="button"
                        className={styles.small}
                        disabled={busy !== null || !server.approved}
                        onClick={() => void install(server)}
                      >
                        Install into APX
                      </button>
                      <button
                        type="button"
                        className={styles.small}
                        disabled={busy !== null}
                        onClick={() =>
                          void act(`toggle-${server.id}`, `/api/mcp/servers/${server.id}/enabled`, {
                            method: 'POST',
                            body: JSON.stringify({ enabled: !server.enabled }),
                          })
                        }
                      >
                        {server.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className={styles.danger}
                        disabled={busy !== null}
                        onClick={() => void act(`remove-${server.id}`, `/api/mcp/servers/${server.id}`, { method: 'DELETE' })}
                      >
                        <Trash2 size={12} /> Remove
                      </button>
                    </div>
                  </div>
                </article>
              ))
            )}
          </div>

          <div className={styles.addForm}>
            <h4 className={styles.formTitle}>Add a server</h4>
            <div className={styles.formRow}>
              <label className={styles.field}>
                <span>Name</span>
                <input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Linear" />
              </label>
              <label className={styles.field}>
                <span>Transport</span>
                <select
                  value={form.transport}
                  onChange={(event) => setForm({ ...form, transport: event.target.value as 'streamable-http' | 'stdio' })}
                >
                  <option value="streamable-http">Streamable HTTP</option>
                  <option value="stdio" disabled={!state.stdioAllowed}>
                    stdio (Node host{state.stdioAllowed ? '' : ' — disabled'})
                  </option>
                </select>
              </label>
            </div>
            {form.transport === 'stdio' ? (
              <div className={styles.formRow}>
                <label className={styles.field}>
                  <span>Command</span>
                  <input value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} placeholder="node" />
                </label>
                <label className={styles.field}>
                  <span>Arguments</span>
                  <input value={form.args} onChange={(event) => setForm({ ...form, args: event.target.value })} placeholder="/opt/mcp/server.js" />
                </label>
              </div>
            ) : (
              <>
                <label className={styles.field}>
                  <span>Endpoint URL</span>
                  <input value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} placeholder="https://mcp.example.com/mcp" />
                </label>
                <div className={styles.formRow}>
                  <label className={styles.field}>
                    <span>Bearer token (optional, stored server-side)</span>
                    <input
                      type="password"
                      value={form.token}
                      onChange={(event) => setForm({ ...form, token: event.target.value })}
                      placeholder="never sent to the model"
                    />
                  </label>
                  <label className={styles.checkbox}>
                    <input
                      type="checkbox"
                      checked={form.allowPrivateNetwork}
                      onChange={(event) => setForm({ ...form, allowPrivateNetwork: event.target.checked })}
                    />
                    <span>Allow a self-hosted private address</span>
                  </label>
                </div>
              </>
            )}
            <button type="button" className={styles.primary} onClick={() => void addServer()} disabled={busy !== null || !form.name.trim()}>
              <Plug size={14} /> Add server
            </button>
            <p className={styles.muted}>
              A server is not trusted by being added: its tools are discovered, fingerprinted and stay unavailable to
              agents until you approve that exact surface.
            </p>
          </div>
        </>
      ) : null}

      {tab === 'capabilities' ? (
        <>
          <div className={styles.filters}>
            <label className={styles.search}>
              <Search size={14} />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search capabilities" />
            </label>
            <select value={kindFilter} onChange={(event) => setKindFilter(event.target.value as typeof kindFilter)}>
              <option value="all">All kinds</option>
              <option value="tool">Tools</option>
              <option value="resource">Resources</option>
              <option value="prompt">Prompts</option>
            </select>
          </div>
          {capabilities.length === 0 ? (
            <p className={styles.muted}>No capability matches. Connect a server and refresh its capabilities.</p>
          ) : (
            <div className={styles.capList}>
              {capabilities.map((capability) => {
                const key = `${capability.serverId}:${capability.kind}:${capability.name}`;
                const isOpen = expanded === key;
                const Icon = capability.kind === 'tool' ? Wrench : capability.kind === 'resource' ? Database : MessageSquare;
                return (
                  <article key={key} className={styles.capability}>
                    <button type="button" className={styles.capHead} onClick={() => setExpanded(isOpen ? null : key)}>
                      {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <Icon size={14} />
                      <span className={styles.capName}>{capability.name}</span>
                      <span className={styles.capServer}>{capability.serverName}</span>
                      {capability.changed ? <span className={styles.unapproved}>changed</span> : null}
                      {capability.approved ? (
                        <span className={styles.approved}>
                          <Check size={11} /> approved
                        </span>
                      ) : (
                        <span className={styles.unapproved}>unapproved</span>
                      )}
                    </button>
                    {isOpen ? (
                      <div className={styles.capBody}>
                        <p>{capability.description || 'No description was provided by the server.'}</p>
                        {capability.namespacedName ? (
                          <p className={styles.muted}>
                            Model-facing name <code>{capability.namespacedName}</code>
                            {capability.apxCapabilityId ? (
                              <>
                                {' '}
                                · APX capability <code>{capability.apxCapabilityId}</code>
                              </>
                            ) : null}
                          </p>
                        ) : null}
                        <p className={styles.muted}>Fingerprint <code>{capability.fingerprint.slice(0, 16)}…</code></p>
                        {capability.arguments?.length ? (
                          <ul className={styles.args}>
                            {capability.arguments.map((argument) => (
                              <li key={argument.name}>
                                <code>{argument.name}</code> {argument.required ? '(required)' : '(optional)'}{' '}
                                {argument.description ?? ''}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {capability.inputSchema ? (
                          <details>
                            <summary>Input schema</summary>
                            <pre className={styles.code}>{JSON.stringify(capability.inputSchema, null, 2)}</pre>
                          </details>
                        ) : null}
                        {capability.kind === 'resource' ? (
                          <p className={styles.muted}>
                            <FileText size={12} /> {capability.mimeType ?? 'unknown type'} — resources are fetched on
                            demand, never injected automatically.
                          </p>
                        ) : null}
                        {capability.kind === 'prompt' ? (
                          <p className={styles.muted}>
                            External prompts are untrusted content. They cannot change system policy or grant permissions.
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </>
      ) : null}

      {tab === 'diagnostics' ? (
        <div className={styles.diagnostics}>
          {state.diagnostics.length === 0 ? (
            <p className={styles.muted}>No connection activity has been recorded.</p>
          ) : (
            <ul>
              {state.diagnostics.toReversed().map((entry, index) => (
                <li key={`${entry.at}-${index}`} className={entry.level === 'error' ? styles.errorLine : entry.level === 'warn' ? styles.warningLine : styles.muted}>
                  <time>{new Date(entry.at).toLocaleTimeString()}</time> <code>{entry.serverId}</code> {entry.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {tab === 'hooks' ? (
        <div className={styles.diagnostics}>
          <HookDiagnostics />
        </div>
      ) : null}
    </section>
  );
}

function statusClass(status: string, module: Record<string, string>): string {
  if (status === 'connected') return module.statusOk;
  if (status === 'failed' || status === 'degraded') return module.statusBad;
  return module.statusIdle;
}
