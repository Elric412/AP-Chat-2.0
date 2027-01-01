import { useCallback, useEffect, useState } from 'react';
import { Boxes, RefreshCw, ShieldCheck, Workflow, AlertTriangle } from 'lucide-react';
import { apiClient } from '../../lib/api-client';
import { McpHub } from '../mcp/McpHub';
import styles from './ApxFabric.module.css';

interface ApxState {
  administered: boolean;
  generation: {
    id: string;
    sequence: number;
    providers: Array<{ capabilityId: string; providerId: string; version: string }>;
    services: string[];
    configHashes: Record<string, string>;
  } | null;
  generations: Array<{ id: string; sequence: number; createdAt: number; providerCount?: number }>;
  instances: Array<{
    id: string;
    pluginId: string;
    version: string;
    profile: string;
    scopePath: string;
    status: string;
    enabled: boolean;
    services: string[];
    error: string | null;
  }>;
  artifacts: Array<{
    artifactId: string;
    pluginId: string;
    version: string;
    trust: string;
    runtime: string;
    status: string;
    provenance: { source: string };
  }>;
  workflows: Array<{
    instanceId: string;
    pluginId: string;
    workflowId: string;
    profiles: string[];
    steps: number;
  }>;
  diagnostics: Array<{ at: number; level: string; message: string }>;
}

export function ApxFabric(): JSX.Element {
  const [state, setState] = useState<ApxState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/apx/state', { headers: apiClient.getAuthHeaders() });
      if (response.status === 404) {
        setUnavailable(true);
        setError(null);
        setState(null);
        return;
      }
      if (!response.ok) throw new Error(`APX state request failed (${response.status})`);
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        setUnavailable(true);
        setError(null);
        setState(null);
        return;
      }
      const text = await response.text();
      setState((text ? JSON.parse(text) : null) as ApxState);
      setUnavailable(false);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const recover = async () => {
    setBusy(true);
    try {
      const response = await fetch('/api/apx/recover', {
        method: 'POST',
        headers: apiClient.getAuthHeaders(),
      });
      if (response.status === 404) {
        setUnavailable(true);
        setError(null);
        return;
      }
      const text = await response.text();
      let payload: { state?: ApxState; error?: string | { message?: string } } = {};
      if (text) {
        try {
          payload = JSON.parse(text) as typeof payload;
        } catch {
          if (!response.ok) throw new Error(`recovery failed (${response.status})`);
          throw new Error(`unexpected response from recovery (${response.status})`);
        }
      }
      if (!response.ok) {
        const msg =
          typeof payload.error === 'string'
            ? payload.error
            : payload.error?.message ?? `recovery failed (${response.status})`;
        throw new Error(msg);
      }
      if (payload.state) setState(payload.state);
      setUnavailable(false);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.fabric}>
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>Capability fabric</span>
          <h3 className={styles.title}>APX 2.0</h3>
          <p className={styles.subtitle}>
            Kernel-governed providers, immutable registry generations and durable, pinned invocations.
          </p>
        </div>
        <button
          type="button"
          className={styles.action}
          onClick={() => void (unavailable ? load() : recover())}
          disabled={busy}
        >
          <RefreshCw size={14} /> {busy ? 'Recovering…' : unavailable ? 'Retry' : 'Recover'}
        </button>
      </header>

      {error ? (
        <p className={styles.error}>
          <AlertTriangle size={14} /> {error}
        </p>
      ) : null}

      {unavailable ? (
        <p className={styles.muted}>
          APX fabric endpoints are not mounted on this host. Run the full AP-Chat server to inspect plugin generations and lifecycle state.
        </p>
      ) : !state ? (
        <p className={styles.muted}>Loading fabric state…</p>
      ) : (
        <>
          <div className={styles.metrics}>
            <div className={styles.metric}>
              <Boxes size={15} />
              <strong>{(state.instances ?? []).filter((instance) => instance.status === 'ACTIVE').length}</strong>
              <span>active instances</span>
            </div>
            <div className={styles.metric}>
              <ShieldCheck size={15} />
              <strong>{state.generation?.providers?.length ?? 0}</strong>
              <span>pinned providers</span>
            </div>
            <div className={styles.metric}>
              <Workflow size={15} />
              <strong>{(state.workflows ?? []).length}</strong>
              <span>declarative workflows</span>
            </div>
          </div>

          <p className={styles.muted}>
            {state.generation
              ? `Generation ${state.generation.id} · profile-independent registry · ${state.generation.services?.length ?? 0} services`
              : 'No registry generation is active. Chat mode does not load APX providers.'}
          </p>

          {(state.instances ?? []).length > 0 ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Plugin</th>
                    <th>Profile</th>
                    <th>Scope</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(state.instances ?? []).map((instance) => (
                    <tr key={instance.id}>
                      <td>
                        {instance.pluginId}@{instance.version}
                      </td>
                      <td>{instance.profile}</td>
                      <td className={styles.scope}>{instance.scopePath}</td>
                      <td>{instance.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className={styles.muted}>No plugin instances are installed on this host.</p>
          )}

          {(state.diagnostics ?? []).length > 0 ? (
            <ul className={styles.diagnostics}>
              {(state.diagnostics ?? []).slice(-4).map((entry, index) => (
                <li key={`${entry.at}-${index}`} className={entry.level === 'error' ? styles.errorLine : styles.muted}>
                  {entry.message}
                </li>
              ))}
            </ul>
          ) : null}

          {!state.administered ? (
            <p className={styles.muted}>
              Lifecycle changes are host-operator actions. Remote enable/disable stays disabled unless the deployment
              sets <code>APX_ALLOW_REMOTE_ADMIN=true</code>.
            </p>
          ) : null}
        </>
      )}

      <McpHub />
    </div>
  );
}
