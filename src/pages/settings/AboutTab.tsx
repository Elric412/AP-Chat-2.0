import React from 'react';
import { CheckCircle2, Sparkles } from 'lucide-react';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

export function AboutTab({
  totalModels,
  providerCount,
  totalConversations,
  configuredProviders,
}: {
  totalModels: number;
  providerCount: number;
  totalConversations: number;
  configuredProviders: number;
}) {
  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Workspace</span>
        <div className={cc.kpiStrip}>
          <div className={cc.kpiCell}>
            <span className={cc.kpiValue}>{providerCount}</span>
            <span className={cc.kpiLabel}>Providers</span>
          </div>
          <div className={cc.kpiCell}>
            <span className={cc.kpiValue}>{totalModels}</span>
            <span className={cc.kpiLabel}>Models</span>
          </div>
          <div className={cc.kpiCell} data-tone={configuredProviders > 0 ? 'success' : undefined}>
            <span className={cc.kpiValue}>{configuredProviders}</span>
            <span className={cc.kpiLabel}>Keys added</span>
          </div>
          <div className={cc.kpiCell}>
            <span className={cc.kpiValue}>{totalConversations}</span>
            <span className={cc.kpiLabel}>Chats</span>
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Architecture</span>
        <div className={cc.panel}>
          <div className={cc.capMatrix}>
            {[
              'Local AES-256 Vault',
              'IndexedDB Transcripts',
              'Palimpsest Memory',
              'WebWorker Sandbox',
              'APX Plugin Kernel',
              'RSI + RLM Harness',
            ].map((subsystem) => (
              <div key={subsystem} className={cc.capCell} data-supported="true">
                <span className={cc.capDot} />
                <span>{subsystem}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Privacy</span>
        <div className={styles.securityCard}>
          <div className={styles.securityHeader}>
            <CheckCircle2 size={16} className={styles.securityIcon} />
            <span className={styles.securityTitle}>Private by design</span>
          </div>
          <span className={styles.securityDesc}>
            This app runs entirely in your browser. Requests go straight from you to the AI provider
            with your own key — no middleman, no tracking, and no server copy of your chats.
          </span>
        </div>
      </div>

      <div className={styles.infoNote}>
        <Sparkles size={13} />
        <span>
          <strong>BYOK Chat</strong> — React 18, Web Crypto, and Tailwind CSS.
          {' '}Search interface by{' '}
          <a href="https://www.rareui.com" target="_blank" rel="noreferrer noopener">Rare UI</a>.
        </span>
      </div>
    </div>
  );
}
