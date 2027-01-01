import { useState } from 'react';
import styles from '../../pages/SettingsPage.module.css';
import { Toggle } from '../../pages/settings/ui';
import { checkRelayHealth, normalizeRelayEndpoint } from '../../agent/topology/http-relay';
import {
  loadRelayConfig,
  saveRelayConfig,
  type StoredRelayConfig,
} from '../../agent/topology/relay-config';

/**
 * Tier 1 connection settings. The bearer token stays session-scoped so users
 * can distinguish temporary runner auth from vaulted provider keys.
 */
export function RemoteRelaySettings({
  onConfigSaved,
}: {
  onConfigSaved?: (config: StoredRelayConfig) => void;
} = {}) {
  const [config, setConfig] = useState<StoredRelayConfig>(() => loadRelayConfig());
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const update = (patch: Partial<StoredRelayConfig>) => setConfig((current) => ({ ...current, ...patch }));

  const save = () => {
    try {
      if (config.endpoint.trim()) normalizeRelayEndpoint(config.endpoint);
      saveRelayConfig(config);
      onConfigSaved?.(config);
      setMessage(
        config.enabled
          ? 'Saved. Tier 1 routing is active for new runs.'
          : 'Saved. Tier 1 is off; requests that need sockets or a compiler will be refused.',
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const test = async () => {
    setBusy(true);
    setMessage('Checking…');
    try {
      const health = await checkRelayHealth(config);
      setMessage(health.detail);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.sectionBlock}>
      <span className={styles.sectionLabel}>Tier 1 — Remote Execution Relay</span>
      <div className={styles.relayBlock}>
        <div className={styles.relayHeaderRow}>
          <div className={styles.relayHeaderText}>
            <span className={styles.optionLabel}>Sockets, POSIX processes and compilers</span>
            <p className={styles.relayHint}>
              The browser sandbox cannot open sockets, spawn native processes or compile TypeScript.
              Point this at a runner you control. Local Python and JavaScript stay in the browser.
            </p>
          </div>
          <Toggle
            on={config.enabled}
            onToggle={() => update({ enabled: !config.enabled })}
          />
        </div>

        <div className={styles.relayGrid}>
          <label className={styles.relayLabel} htmlFor="relay-endpoint">Endpoint</label>
          <input
            id="relay-endpoint"
            className={styles.relayInput}
            value={config.endpoint}
            placeholder="https://relay.example.dev"
            spellCheck={false}
            onChange={(event) => update({ endpoint: event.target.value })}
          />

          <label className={styles.relayLabel} htmlFor="relay-token">Token</label>
          <input
            id="relay-token"
            className={styles.relayInput}
            type="password"
            value={config.token}
            placeholder="Optional bearer token"
            autoComplete="off"
            onChange={(event) => update({ token: event.target.value })}
          />

          <label className={styles.relayLabel} htmlFor="relay-timeout">Timeout (s)</label>
          <input
            id="relay-timeout"
            className={styles.relayInput}
            type="number"
            inputMode="numeric"
            min={5}
            max={300}
            value={Math.round(config.timeoutMs / 1000)}
            onChange={(event) => update({
              timeoutMs: Math.max(5, Math.min(300, Number(event.target.value) || 120)) * 1000,
            })}
          />
        </div>

        <div className={styles.relayFooter}>
          <span className={styles.relayHint}>
            HTTPS required, except loopback. Token stays in this tab only.
          </span>
          <div className={styles.relayActions}>
            <button
              type="button"
              className={styles.actionBtnSmall}
              onClick={test}
              disabled={busy || config.endpoint.trim().length === 0}
            >
              {busy ? 'Testing…' : 'Test'}
            </button>
            <button type="button" className={styles.relaySaveBtn} onClick={save}>
              Save
            </button>
          </div>
        </div>

        {message && <p className={styles.relayHint} role="status">{message}</p>}
      </div>
    </div>
  );
}
