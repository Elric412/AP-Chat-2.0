import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Database,
  RefreshCw,
  Trash2,
  Download,
  RotateCcw,
} from 'lucide-react';
import {
  listToolSpills,
  clearToolSpills,
  deleteToolSpill,
  type ToolSpillRecord,
} from '../../db/tool-spills-repo';
import { downloadFile } from '../../engine/export-engine';
import { useAppStore } from '../../store';
import { DEFAULT_PARAMETERS } from '../../constants/default-parameters';
import { soundManager } from '../../lib/sound';
import {
  type AnimSpeed,
  type GlassLevel,
  type BehaviourPrefs,
  type SecurityPrefs,
  defaultBehaviour,
  defaultSecurity,
  getStoredBehaviour,
  getStoredSecurity,
  getStoredAnimSpeed,
  ANIM_SPEED_KEY,
  GLASS_KEY,
  VAULT_PROMPT_KEY,
  BEHAVIOUR_KEY,
  SECURITY_KEY,
} from './types';
import { OptionRow } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

export function DataStorageTab({
  conversationsCount,
  keyRecordsCount,
  setAnimSpeed,
  setGlassLevel,
  setBehaviourState,
  setSecurityState,
  setVaultAutoPromptState,
  onOpenSpill,
}: {
  conversationsCount: number;
  keyRecordsCount: number;
  setAnimSpeed: (s: AnimSpeed) => void;
  setGlassLevel: (l: GlassLevel) => void;
  setBehaviourState: (b: BehaviourPrefs) => void;
  setSecurityState: (s: SecurityPrefs) => void;
  setVaultAutoPromptState: (v: boolean) => void;
  onOpenSpill?: (spill: ToolSpillRecord) => void;
}) {
  const conversations = useAppStore((s) => s.conversations);
  const [confirmClearChats, setConfirmClearChats] = useState(false);
  const [confirmResetSettings, setConfirmResetSettings] = useState(false);
  const [confirmClearSpills, setConfirmClearSpills] = useState(false);
  const [toolSpills, setToolSpills] = useState<ToolSpillRecord[]>([]);
  const [refreshingSpills, setRefreshingSpills] = useState(false);

  const loadSpills = useCallback(async () => {
    setRefreshingSpills(true);
    try {
      const records = await listToolSpills();
      setToolSpills(records);
    } catch (err) {
      console.warn('Failed to list tool spills:', err);
    } finally {
      setRefreshingSpills(false);
    }
  }, []);

  useEffect(() => {
    void loadSpills();
  }, [loadSpills]);

  const handleClearSpills = useCallback(async () => {
    try {
      await clearToolSpills();
      await loadSpills();
      useAppStore.getState().addToast({
        type: 'info',
        title: 'Tool output cache cleared',
        duration: 2500,
        dismissible: true,
      });
      setConfirmClearSpills(false);
    } catch (err) {
      console.error('Failed to clear tool spills:', err);
    }
  }, [loadSpills]);

  const handleDeleteSpill = useCallback(async (id: string) => {
    try {
      await deleteToolSpill(id);
      await loadSpills();
      useAppStore.getState().addToast({
        type: 'info',
        title: 'Cached output deleted',
        duration: 2000,
        dismissible: true,
      });
    } catch (err) {
      console.error('Failed to delete tool spill:', err);
    }
  }, [loadSpills]);

  const totalSpillChars = useMemo(
    () => toolSpills.reduce((sum, s) => sum + (s.text?.length || 0), 0),
    [toolSpills],
  );

  const ledger = useMemo(() => {
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let totalCost = 0;
    for (const conv of conversations) {
      inputTokens += conv.totalTokens?.input ?? 0;
      outputTokens += conv.totalTokens?.output ?? 0;
      thinkingTokens += conv.totalTokens?.thinking ?? 0;
      totalCost += conv.totalCost ?? 0;
    }
    const allTokens = inputTokens + outputTokens + thinkingTokens;
    return {
      inputTokens,
      outputTokens,
      thinkingTokens,
      allTokens,
      totalCost,
      inPct: allTokens > 0 ? Math.round((inputTokens / allTokens) * 100) : 0,
      outPct: allTokens > 0 ? Math.round((outputTokens / allTokens) * 100) : 0,
      thinkPct: allTokens > 0 ? Math.max(0, 100 - Math.round((inputTokens / allTokens) * 100) - Math.round((outputTokens / allTokens) * 100)) : 0,
    };
  }, [conversations]);

  const handleExportSettings = useCallback(() => {
    const data = {
      exportedAt: new Date().toISOString(),
      format: 'byok-settings-backup-v1',
      behaviour: getStoredBehaviour(),
      security: getStoredSecurity(),
      animSpeed: getStoredAnimSpeed(),
      sound: soundManager.getPreferences(),
    };
    downloadFile(JSON.stringify(data, null, 2), `byok-settings-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
    soundManager.play('action.success');
    useAppStore.getState().addToast({
      type: 'success',
      title: 'Settings exported',
      duration: 2500,
      dismissible: true,
    });
  }, []);

  const handleExportAllChats = useCallback(() => {
    const convs = useAppStore.getState().conversations;
    const data = {
      exportedAt: new Date().toISOString(),
      format: 'byok-all-chats-backup-v1',
      conversationsCount: convs.length,
      conversations: convs,
    };
    downloadFile(JSON.stringify(data, null, 2), `byok-all-chats-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
    soundManager.play('action.success');
    useAppStore.getState().addToast({
      type: 'success',
      title: `Exported ${convs.length} conversations`,
      duration: 2500,
      dismissible: true,
    });
  }, []);

  const handleClearAllChats = useCallback(async () => {
    const convs = useAppStore.getState().conversations;
    for (const c of convs) {
      await useAppStore.getState().deleteConversation(c.id);
    }
    useAppStore.getState().addToast({
      type: 'info',
      title: 'Conversation history cleared',
      duration: 3000,
      dismissible: true,
    });
    setConfirmClearChats(false);
  }, []);

  const handleResetSettings = useCallback(() => {
    localStorage.removeItem(ANIM_SPEED_KEY);
    localStorage.removeItem(GLASS_KEY);
    localStorage.removeItem(VAULT_PROMPT_KEY);
    localStorage.removeItem(BEHAVIOUR_KEY);
    localStorage.removeItem(SECURITY_KEY);
    localStorage.removeItem('byok-theme');
    localStorage.removeItem('byok-density');

    useAppStore.getState().setTheme('dark');
    useAppStore.getState().setDensity('comfortable');
    useAppStore.getState().setInferenceParams({
      ...DEFAULT_PARAMETERS,
      temperature: 0.7,
      topP: 1,
      maxOutputTokens: null,
      frequencyPenalty: 0,
      presencePenalty: 0,
      thinkingEnabled: false,
      thinkingLevel: 'medium',
    });
    setAnimSpeed('normal');
    setGlassLevel('standard');
    setBehaviourState(defaultBehaviour);
    setSecurityState(defaultSecurity);
    setVaultAutoPromptState(false);
    soundManager.resetPreferences();
    soundManager.play('action.success');

    useAppStore.getState().addToast({
      type: 'info',
      title: 'Settings restored to defaults',
      duration: 3000,
      dismissible: true,
    });
    setConfirmResetSettings(false);
  }, [setAnimSpeed, setGlassLevel, setBehaviourState, setSecurityState, setVaultAutoPromptState]);

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>On this device</span>
        <div className={cc.panel}>
          <div className={cc.kpiStrip}>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{conversationsCount}</span>
              <span className={cc.kpiLabel}>Chats</span>
            </div>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{keyRecordsCount}</span>
              <span className={cc.kpiLabel}>API keys</span>
            </div>
            <div className={cc.kpiCell}>
              <span className={cc.kpiValue}>{toolSpills.length}</span>
              <span className={cc.kpiLabel}>Cached outputs</span>
              <span className={cc.kpiHint}>{(totalSpillChars / 1024).toFixed(1)} KB</span>
            </div>
            <div className={cc.kpiCell} data-tone="info">
              <span className={cc.kpiValue}>${ledger.totalCost.toFixed(2)}</span>
              <span className={cc.kpiLabel}>Recorded usage</span>
              <span className={cc.kpiHint}>{ledger.allTokens.toLocaleString()} tok</span>
            </div>
          </div>

          {ledger.allTokens > 0 && (
            <>
              <div className={cc.stackTrack} aria-label="Token usage breakdown">
                <div className={cc.stackSegment} data-tone="info" style={{ width: `${ledger.inPct}%` }} />
                <div className={cc.stackSegment} data-tone="success" style={{ width: `${ledger.outPct}%` }} />
                {ledger.thinkPct > 0 && (
                  <div className={cc.stackSegment} data-tone="amber" style={{ width: `${ledger.thinkPct}%` }} />
                )}
              </div>
              <div className={cc.legendRow}>
                <span className={cc.legendItem}>
                  <span className={cc.legendSwatch} data-tone="info" />
                  Input ({ledger.inputTokens.toLocaleString()})
                </span>
                <span className={cc.legendItem}>
                  <span className={cc.legendSwatch} data-tone="success" />
                  Output ({ledger.outputTokens.toLocaleString()})
                </span>
                {ledger.thinkingTokens > 0 && (
                  <span className={cc.legendItem}>
                    <span className={cc.legendSwatch} data-tone="amber" />
                    Thinking ({ledger.thinkingTokens.toLocaleString()})
                  </span>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <div className={cc.sectionHeadingRow}>
          <span className={styles.sectionLabel}>Tool output cache</span>
          <button
            type="button"
            className={styles.actionBtnSmall}
            onClick={() => void loadSpills()}
            disabled={refreshingSpills}
            title="Refresh tool spills"
          >
            <RefreshCw size={12} className={refreshingSpills ? 'animate-spin' : ''} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>

        <OptionRow
          icon={Database}
          label="Cached tool output"
          description={`Large tool results are kept here instead of filling the chat. ${toolSpills.length} saved · ~${(totalSpillChars / 1024).toFixed(1)} KB.`}
        >
          {toolSpills.length > 0 && (
            confirmClearSpills ? (
              <div className={styles.spillActions}>
                <button className={styles.dangerBtnSmall} onClick={() => void handleClearSpills()} type="button">
                  Confirm
                </button>
                <button className={styles.actionBtnSmall} onClick={() => setConfirmClearSpills(false)} type="button">
                  Cancel
                </button>
              </div>
            ) : (
              <button className={styles.dangerBtnSmall} onClick={() => setConfirmClearSpills(true)} type="button">
                Clear cache
              </button>
            )
          )}
        </OptionRow>

        {toolSpills.length > 0 && (
          <div className={styles.memoryCardList}>
            {toolSpills.map((spill) => (
              <div key={spill.id} className={styles.spillItemRow}>
                <div className={styles.spillMeta}>
                  <span className={styles.spillId}>{spill.id}</span>
                  <span className={styles.spillSub}>
                    {spill.text?.length?.toLocaleString() ?? 0} chars · {new Date(spill.createdAt).toLocaleString()}
                  </span>
                </div>
                <div className={styles.spillActions}>
                  {onOpenSpill && (
                    <button
                      type="button"
                      className={styles.actionBtnSmall}
                      onClick={() => onOpenSpill(spill)}
                    >
                      View
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.memoryDeleteBtn}
                    onClick={() => void handleDeleteSpill(spill.id)}
                    title="Delete this spill record"
                    aria-label="Delete cached output"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Export</span>
        <OptionRow icon={Download} label="Export settings" description="Download your preferences as a JSON file.">
          <button className={styles.actionBtnSmall} onClick={handleExportSettings} type="button">
            Export JSON
          </button>
        </OptionRow>

        <OptionRow icon={Download} label="Export all chats" description="Download every conversation with usage and dates.">
          <button className={styles.actionBtnSmall} onClick={handleExportAllChats} type="button">
            Export Chats
          </button>
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Danger zone</span>
        <OptionRow
          icon={Trash2}
          label="Delete all chats"
          description="Permanently remove every conversation from this browser."
        >
          {confirmClearChats ? (
            <div className={styles.memoryFormRow}>
              <button className={styles.dangerBtnSmall} onClick={handleClearAllChats} type="button">
                Confirm Delete
              </button>
              <button className={styles.actionBtnSmall} onClick={() => setConfirmClearChats(false)} type="button">
                Cancel
              </button>
            </div>
          ) : (
            <button className={styles.dangerBtnSmall} onClick={() => setConfirmClearChats(true)} type="button">
              Delete all chats
            </button>
          )}
        </OptionRow>

        <OptionRow
          icon={RotateCcw}
          label="Reset all settings"
          description="Restore models, themes, and preferences to their defaults."
        >
          {confirmResetSettings ? (
            <div className={styles.memoryFormRow}>
              <button className={styles.dangerBtnSmall} onClick={handleResetSettings} type="button">
                Confirm Reset
              </button>
              <button className={styles.actionBtnSmall} onClick={() => setConfirmResetSettings(false)} type="button">
                Cancel
              </button>
            </div>
          ) : (
            <button className={styles.dangerBtnSmall} onClick={() => setConfirmResetSettings(true)} type="button">
              Reset
            </button>
          )}
        </OptionRow>
      </div>
    </div>
  );
}
