import React, { useMemo } from 'react';
import {
  Fingerprint,
  Lock,
  KeyRound,
  Clock,
  Trash2,
  Eye,
  Globe,
} from 'lucide-react';
import { useAppStore } from '../../store';
import type { SecurityPrefs } from './types';
import { Toggle, OptionRow, SliderOption } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

export function SecurityTab({
  security,
  updateSecurity,
  vaultStatus,
  vaultAutoPrompt,
  toggleVaultAutoPrompt,
}: {
  security: SecurityPrefs;
  updateSecurity: (p: Partial<SecurityPrefs>) => void;
  vaultStatus: string;
  vaultAutoPrompt: boolean;
  toggleVaultAutoPrompt: () => void;
}) {
  const lockVault = useAppStore((s) => s.lockVault);
  const unlocked = vaultStatus === 'unlocked';

  const safeguards = useMemo(() => [
    { label: 'AES-256-GCM vault', active: true },
    { label: 'Idle auto-lock', active: security.autoLock },
    { label: 'Log key redaction', active: security.redactSensitive },
    { label: 'Block 3P telemetry', active: security.disableExternalRequests },
  ], [security]);

  const activeCount = safeguards.filter((s) => s.active).length;

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Security posture</span>
        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Client-side safeguard layers</span>
              <span className={cc.panelSub}>
                {activeCount} of {safeguards.length} protections active · Vault is {unlocked ? 'unlocked' : 'locked'}.
              </span>
            </div>
            <span className={cc.monoMetric}>{Math.round((activeCount / safeguards.length) * 100)}%</span>
          </div>
          <div className={cc.meterTrack}>
            <div
              className={cc.meterFill}
              data-tone={activeCount >= 3 ? 'success' : 'warning'}
              style={{ width: `${Math.round((activeCount / safeguards.length) * 100)}%` }}
            />
          </div>
          <div className={cc.capMatrix}>
            {safeguards.map((item) => (
              <div key={item.label} className={cc.capCell} data-supported={item.active}>
                <span className={cc.capDot} />
                <span>{item.label}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Key vault</span>
        <div className={styles.securityCard}>
          <div className={styles.securityHeader}>
            <Fingerprint size={16} className={styles.securityIcon} />
            <span className={styles.securityTitle}>Encrypted on this device</span>
            <div className={styles.securityBadge} data-state={unlocked ? 'on' : 'off'}>
              {unlocked ? 'Unlocked' : 'Locked'}
            </div>
          </div>
          <span className={styles.securityDesc}>
            Your provider keys are encrypted with AES-256-GCM and stay in this browser. Nothing is
            stored on a server.
          </span>
          {unlocked && (
            <button className={styles.actionBtn} onClick={lockVault} type="button">
              <Lock size={13} />
              Lock now
            </button>
          )}
        </div>

        <OptionRow
          icon={KeyRound}
          label="Ask for a passphrase on launch"
          description="Require a master passphrase before the vault opens."
        >
          <Toggle on={vaultAutoPrompt} onToggle={toggleVaultAutoPrompt} />
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Locking</span>
        <OptionRow icon={Clock} label="Lock when idle" description="Close the vault after a period without activity.">
          <Toggle on={security.autoLock} onToggle={() => updateSecurity({ autoLock: !security.autoLock })} />
        </OptionRow>

        {security.autoLock && (
          <SliderOption
            icon={Clock}
            label="Idle time before locking"
            description="Minutes with no activity."
            value={security.autoLockMinutes}
            displayValue={`${security.autoLockMinutes} min`}
            min={1}
            max={60}
            step={1}
            onChange={(v) => updateSecurity({ autoLockMinutes: v })}
          />
        )}

        <OptionRow
          icon={Trash2}
          label="Clear session when the tab closes"
          description="Remove temporary session data instead of keeping it for next time."
        >
          <Toggle on={security.clearOnClose} onToggle={() => updateSecurity({ clearOnClose: !security.clearOnClose })} />
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Privacy</span>
        <OptionRow
          icon={Eye}
          label="Hide keys in error messages"
          description="Scrub API keys and tokens from stack traces and error text."
        >
          <Toggle on={security.redactSensitive} onToggle={() => updateSecurity({ redactSensitive: !security.redactSensitive })} />
        </OptionRow>

        <OptionRow
          icon={Globe}
          label="Block third-party requests"
          description="Stop analytics and other external calls. Chat still reaches your AI provider."
        >
          <Toggle on={security.disableExternalRequests} onToggle={() => updateSecurity({ disableExternalRequests: !security.disableExternalRequests })} />
        </OptionRow>
      </div>
    </div>
  );
}
