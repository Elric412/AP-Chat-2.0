import React, { useMemo } from 'react';
import { Shield } from 'lucide-react';
import { PROVIDER_META } from '../../constants/provider-meta';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { useAvailableProviders, useServerGeminiConfigured } from '../../hooks/use-available-providers';
import { isKeylessProvider, isModelAvailable } from '../../lib/model-availability';
import { useAppStore } from '../../store';
import { ProviderIcon } from '../../components/models/ProviderIcon';
import { KeyManagement } from '../../components/vault/KeyManagement';
import { SearchKeyManagement } from '../../components/vault/SearchKeyManagement';
import type { ProviderId } from '../../types/models';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

const PROVIDER_ENTRIES = Object.entries(PROVIDER_META) as [ProviderId, typeof PROVIDER_META[ProviderId]][];

export function ApiKeysTab() {
  const keyRecords = useAppStore((s) => s.keyRecords);
  const availableProviders = useAvailableProviders();
  const serverGeminiConfigured = useServerGeminiConfigured();

  const providerCoverage = useMemo(() => {
    const activeModels = MODEL_REGISTRY.filter((m) => !m.deprecated);
    const modelCounts = new Map<ProviderId, number>();
    for (const m of activeModels) {
      modelCounts.set(m.providerId, (modelCounts.get(m.providerId) ?? 0) + 1);
    }

    const recordMap = new Map(keyRecords.map((r) => [r.providerId, r]));

    return PROVIDER_ENTRIES.map(([id, meta]) => {
      const record = recordMap.get(id);
      const ready = isModelAvailable(id, availableProviders);
      const keyless = isKeylessProvider(id);
      const serverManaged = id === 'google' && !record && serverGeminiConfigured;
      const invalid = record?.healthStatus === 'invalid';

      let statusLabel = 'Not added';
      let tone: 'ok' | 'warn' | 'error' | undefined;
      if (invalid) {
        statusLabel = 'Invalid';
        tone = 'error';
      } else if (record?.healthStatus === 'healthy') {
        statusLabel = 'Healthy';
        tone = 'ok';
      } else if (record) {
        statusLabel = 'Saved';
        tone = 'ok';
      } else if (serverManaged) {
        statusLabel = 'Server env';
        tone = 'ok';
      } else if (keyless) {
        statusLabel = 'Local URL';
        tone = 'warn';
      }

      return {
        id,
        name: meta.displayName,
        models: modelCounts.get(id) ?? 0,
        ready,
        invalid,
        statusLabel,
        tone,
      };
    });
  }, [keyRecords, availableProviders, serverGeminiConfigured]);

  const unlockedModelCount = useMemo(
    () => providerCoverage.reduce((sum, p) => sum + (p.ready ? p.models : 0), 0),
    [providerCoverage],
  );
  const totalModelCount = useMemo(
    () => providerCoverage.reduce((sum, p) => sum + p.models, 0),
    [providerCoverage],
  );
  const readyCount = providerCoverage.filter((p) => p.ready).length;

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Provider coverage matrix</span>
        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Connected endpoints & model access</span>
              <span className={cc.panelSub}>
                {readyCount} of {providerCoverage.length} providers reachable · {unlockedModelCount} of {totalModelCount} catalog models unlocked.
              </span>
            </div>
            <span className={cc.monoMetric}>
              {totalModelCount > 0 ? `${Math.round((unlockedModelCount / totalModelCount) * 100)}% coverage` : '0%'}
            </span>
          </div>

          <div className={cc.meterTrack}>
            <div
              className={cc.meterFill}
              data-tone="success"
              style={{
                width: `${totalModelCount > 0 ? Math.round((unlockedModelCount / totalModelCount) * 100) : 0}%`,
              }}
            />
          </div>

          <div className={cc.providerGrid}>
            {providerCoverage.map((p) => (
              <div
                key={p.id}
                className={cc.providerTile}
                data-ready={p.ready}
                data-invalid={p.invalid}
              >
                <div className={cc.providerTileTop}>
                  <span className={cc.providerTileName}>
                    <ProviderIcon providerId={p.id} size={14} />
                    <span>{p.name}</span>
                  </span>
                  <span className={cc.statusIndicator} data-tone={p.tone}>
                    {p.statusLabel}
                  </span>
                </div>
                <span className={cc.modelSubMeta}>{p.models} models</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Provider keys</span>
        <KeyManagement />
      </div>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Web search keys</span>
        <SearchKeyManagement />
      </div>
      <div className={styles.infoNote}>
        <Shield size={13} />
        <span>Keys are encrypted with AES-256-GCM on this device and sent only to the provider you are using.</span>
      </div>
    </div>
  );
}
