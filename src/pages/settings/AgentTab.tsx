import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Brain,
  Cpu,
  Globe,
  Layers,
  ShieldCheck,
  Sliders,
  Terminal,
} from 'lucide-react';
import { findModel } from '../../constants/model-registry';
import {
  INTERACTION_MODES,
  MODE_BUDGETS,
  RESEARCH_DEPTHS,
  compileTurnCapabilities,
} from '../../lib/interaction-modes';
import {
  buildContextWindow,
  DEFAULT_CONTEXT_LIMITS,
} from '../../engine/context-engine';
import { loadRelayConfig } from '../../agent/topology/relay-config';
import { useAppStore } from '../../store';
import { RemoteRelaySettings } from '../../components/settings/RemoteRelaySettings';
import { Toggle, OptionRow, SliderOption } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

export function AgentTab({
  sandboxEnabled,
  setSandboxEnabled,
  agentModeEnabled,
  setAgentModeEnabled,
  smartSkillRouting,
  setSmartSkillRouting,
  webSearchEnabled,
  setWebSearchEnabled,
  skillLoadingMode,
  setSkillLoadingMode,
  compactionEnabled,
  setCompactionEnabled,
  compactionMaxSummaryTokens,
  setCompactionMaxSummaryTokens,
}: {
  sandboxEnabled: boolean;
  setSandboxEnabled: (e: boolean) => void;
  agentModeEnabled: boolean;
  setAgentModeEnabled: (e: boolean) => void;
  smartSkillRouting: boolean;
  setSmartSkillRouting: (e: boolean) => void;
  webSearchEnabled: boolean;
  setWebSearchEnabled: (e: boolean) => void;
  skillLoadingMode: 'progressive' | 'inline';
  setSkillLoadingMode: (m: 'progressive' | 'inline') => void;
  compactionEnabled: boolean;
  setCompactionEnabled: (e: boolean) => void;
  compactionMaxSummaryTokens: number;
  setCompactionMaxSummaryTokens: (t: number) => void;
}) {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const interactionMode = useAppStore((s) => s.interactionMode);
  const setInteractionMode = useAppStore((s) => s.setInteractionMode);
  const researchDepth = useAppStore((s) => s.researchDepth);
  const setResearchDepth = useAppStore((s) => s.setResearchDepth);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const contextConfig = useAppStore((s) => s.contextConfig);
  const branchMessages = useAppStore((s) => s.getActiveBranchMessages());

  const selectedModel = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const [relayConfig, setRelayConfig] = useState(() => loadRelayConfig());

  const turnCapabilities = useMemo(() => compileTurnCapabilities({
    mode: interactionMode,
    supportsWebSearch: selectedModel?.capabilities.supportsWebSearch ?? false,
    supportsToolUse: selectedModel?.capabilities.supportsToolUse ?? true,
    imageOutput: selectedModel?.modalities.output.includes('image') && !selectedModel?.modalities.output.includes('text'),
    legacyAgentMode: agentModeEnabled,
    legacyWebSearch: webSearchEnabled,
    legacySandbox: sandboxEnabled,
    researchDepth,
    memoryEnabled,
  }), [
    interactionMode,
    selectedModel,
    agentModeEnabled,
    webSearchEnabled,
    sandboxEnabled,
    researchDepth,
    memoryEnabled,
  ]);

  const contextSnapshot = useMemo(() => {
    const limits = selectedModel
      ? { contextWindow: selectedModel.contextWindow, maxOutputTokens: selectedModel.maxOutputTokens }
      : DEFAULT_CONTEXT_LIMITS;
    const effectiveConfig = {
      ...contextConfig,
      strategy: compactionEnabled ? 'summarize' as const : contextConfig.strategy,
      maxSummaryTokens: compactionMaxSummaryTokens,
    };
    return buildContextWindow(branchMessages, limits, effectiveConfig);
  }, [branchMessages, selectedModel, contextConfig, compactionEnabled, compactionMaxSummaryTokens]);

  const budget = contextSnapshot.budget;
  const sysPct = Math.max(1, (budget.systemReserve / budget.total) * 100);
  const usedPct = (budget.used / budget.total) * 100;
  const outPct = Math.max(2, (budget.outputReserve / budget.total) * 100);
  const summaryPct = compactionEnabled ? (compactionMaxSummaryTokens / budget.total) * 100 : 0;
  const freePct = Math.max(0, 100 - sysPct - usedPct - outPct - summaryPct);

  const maxTokenBudgetCap = MODE_BUDGETS.swarm.maxTotalTokens;
  const activeBudgetRatio = Math.min(100, Math.round((turnCapabilities.budgets.maxTotalTokens / maxTokenBudgetCap) * 100));

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Interaction mode & capability resolution</span>
        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Runtime policy for {selectedModel?.displayName ?? selectedModelId}</span>
              <span className={cc.panelSub}>
                Select an execution mode to preview live tool grants, turn budgets, and model compatibility.
              </span>
            </div>
            <span className={cc.monoMetric}>
              Max {turnCapabilities.budgets.maxIterations} turns · {turnCapabilities.budgets.maxToolCalls} tool calls · {fmtTokens(turnCapabilities.budgets.maxTotalTokens)} tokens
            </span>
          </div>

          <div className={cc.modeCards} role="radiogroup" aria-label="Interaction mode">
            {INTERACTION_MODES.map((mode) => {
              const active = interactionMode === mode.id;
              const caps = MODE_BUDGETS[mode.id];
              return (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={cc.modeCard}
                  data-active={active}
                  onClick={() => setInteractionMode(mode.id)}
                >
                  <div className={cc.modeCardTop}>
                    <span className={cc.modeCardTitle}>{mode.label}</span>
                    <span className={cc.modeCardShortcut}>{mode.shortcut}</span>
                  </div>
                  <span className={cc.modeCardMeta}>
                    {caps.maxIterations} iter · {fmtTokens(caps.maxTotalTokens)}
                  </span>
                </button>
              );
            })}
          </div>

          {interactionMode === 'research' && (
            <div className={cc.filterRow}>
              <span className={cc.panelSub}>Research depth:</span>
              <div className={styles.pillGroup}>
                {RESEARCH_DEPTHS.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className={styles.pill}
                    data-active={researchDepth === d.id}
                    onClick={() => setResearchDepth(d.id)}
                  >
                    {d.label} · {d.hint}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className={cc.capMatrix}>
            {[
              { label: 'Tools loop', supported: turnCapabilities.grants.tools },
              { label: 'Web search', supported: turnCapabilities.grants.search },
              { label: 'Code sandbox', supported: turnCapabilities.grants.sandbox },
              { label: 'Local memory', supported: turnCapabilities.grants.memory },
            ].map((grant) => (
              <div key={grant.label} className={cc.capCell} data-supported={grant.supported}>
                <span className={cc.capDot} />
                <span>{grant.label}</span>
              </div>
            ))}
          </div>

          <div>
            <div className={cc.sectionHeadingRow}>
              <span className={cc.panelSub}>Turn token ceiling relative to Swarm maximum</span>
              <span className={cc.monoMetric}>{activeBudgetRatio}% ({fmtTokens(turnCapabilities.budgets.maxTotalTokens)})</span>
            </div>
            <div className={cc.meterTrack}>
              <div className={cc.meterFill} data-tone="info" style={{ width: `${activeBudgetRatio}%` }} />
            </div>
          </div>

          {turnCapabilities.notices.map((notice) => (
            <div key={notice.kind} className={cc.warningText} role="status">
              <AlertTriangle size={12} className="inline mr-1" aria-hidden="true" />
              {notice.message}
            </div>
          ))}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Execution topology</span>
        <div className={cc.panel}>
          <div className={cc.topologyTrack}>
            <div className={cc.topologyNode} data-active={sandboxEnabled}>
              <span className={cc.topologyNodeTitle}>Tier 0 · Browser worker</span>
              <span className={cc.topologyNodeDesc}>
                {sandboxEnabled ? 'Active · isolated Python & JS sandbox' : 'Off · no local code execution'}
              </span>
            </div>
            <span className={cc.topologyArrow} aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <div className={cc.topologyNode} data-active={smartSkillRouting}>
              <span className={cc.topologyNodeTitle}>Skill & tool router</span>
              <span className={cc.topologyNodeDesc}>
                {smartSkillRouting ? 'Auto-matched' : 'Manual'} · {skillLoadingMode === 'progressive' ? 'On-demand load' : 'Inline prompt'}
              </span>
            </div>
            <span className={cc.topologyArrow} aria-hidden="true">
              <ArrowRight size={14} />
            </span>
            <div className={cc.topologyNode} data-active={relayConfig.enabled && Boolean(relayConfig.endpoint)}>
              <span className={cc.topologyNodeTitle}>Tier 1 · Remote relay</span>
              <span className={cc.topologyNodeDesc}>
                {relayConfig.enabled && relayConfig.endpoint
                  ? `Enabled · ${relayConfig.endpoint}`
                  : 'Off · browser sandbox only'}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Code & actions</span>
        <OptionRow
          icon={Terminal}
          label="Run code"
          badge="Sandboxed"
          description="Let the assistant run Python and JavaScript to check results, analyze data, or build files."
        >
          <Toggle on={sandboxEnabled} onToggle={() => setSandboxEnabled(!sandboxEnabled)} />
        </OptionRow>

        <OptionRow
          icon={Bot}
          label="Multi-step tasks"
          badge="Agent"
          description="Let the assistant plan, use tools, and fix its own mistakes over several steps."
        >
          <Toggle on={agentModeEnabled} onToggle={() => setAgentModeEnabled(!agentModeEnabled)} />
        </OptionRow>

        <OptionRow
          icon={Globe}
          label="Live web search"
          description="Allow fresh answers from the web, with sources."
        >
          <Toggle on={webSearchEnabled} onToggle={() => setWebSearchEnabled(!webSearchEnabled)} />
        </OptionRow>
      </div>

      <RemoteRelaySettings onConfigSaved={setRelayConfig} />

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Skills</span>
        <OptionRow
          icon={Cpu}
          label="Pick skills automatically"
          description="Match a relevant skill to each message instead of always loading every skill."
        >
          <Toggle on={smartSkillRouting} onToggle={() => setSmartSkillRouting(!smartSkillRouting)} />
        </OptionRow>

        <OptionRow
          icon={Layers}
          label="How skills load"
          description="On demand keeps prompts small. Full text puts every skill into the prompt up front."
        >
          <div className={styles.pillGroup}>
            <button
              type="button"
              className={styles.pill}
              data-active={skillLoadingMode === 'progressive'}
              onClick={() => setSkillLoadingMode('progressive')}
            >
              On demand
            </button>
            <button
              type="button"
              className={styles.pill}
              data-active={skillLoadingMode === 'inline'}
              onClick={() => setSkillLoadingMode('inline')}
            >
              Full text
            </button>
          </div>
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Long conversations</span>

        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Context window allocation</span>
              <span className={cc.panelSub}>
                Live partition for {selectedModel?.displayName ?? 'default limits'} ({fmtTokens(budget.total)} window).
              </span>
            </div>
            <span className={cc.monoMetric}>
              {fmtTokens(budget.used)} active history · {fmtTokens(budget.remaining)} headroom
            </span>
          </div>

          <div className={cc.stackTrack} aria-label="Context window allocation breakdown">
            <div className={cc.stackSegment} data-tone="violet" style={{ width: `${sysPct}%` }} />
            {summaryPct > 0 && (
              <div className={cc.stackSegment} data-tone="amber" style={{ width: `${summaryPct}%` }} />
            )}
            {usedPct > 0 && (
              <div className={cc.stackSegment} data-tone="info" style={{ width: `${usedPct}%` }} />
            )}
            <div className={cc.stackSegment} data-tone="success" style={{ width: `${outPct}%` }} />
            <div className={cc.stackSegment} data-tone="muted" style={{ width: `${freePct}%` }} />
          </div>

          <div className={cc.legendRow}>
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="violet" />
              System ({fmtTokens(budget.systemReserve)})
            </span>
            {compactionEnabled && (
              <span className={cc.legendItem}>
                <span className={cc.legendSwatch} data-tone="amber" />
                Summary cap ({compactionMaxSummaryTokens})
              </span>
            )}
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="info" />
              Active chat ({fmtTokens(budget.used)})
            </span>
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="success" />
              Output reserve ({fmtTokens(budget.outputReserve)})
            </span>
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="muted" />
              Free ({fmtTokens(budget.remaining)})
            </span>
          </div>
        </div>

        <OptionRow
          icon={Brain}
          label="Summarize old turns"
          description="When a chat gets too long, keep a short summary instead of dropping the history silently."
        >
          <Toggle on={compactionEnabled} onToggle={() => setCompactionEnabled(!compactionEnabled)} />
        </OptionRow>

        <SliderOption
          icon={Sliders}
          label="Summary length"
          description="How much room the summary may take."
          value={compactionMaxSummaryTokens}
          displayValue={`${compactionMaxSummaryTokens} tokens`}
          min={200}
          max={2000}
          step={50}
          disabled={!compactionEnabled}
          onChange={(v) => setCompactionMaxSummaryTokens(v)}
          subtitle="Older messages are summarized first and also saved to memory."
        />
      </div>

      <div className={styles.infoNote}>
        <ShieldCheck size={13} />
        <span>
          Code runs only inside a sandboxed worker in your browser. Large tool output is stored locally
          so it never floods the prompt, and the assistant is warned before repeating the same call.
        </span>
      </div>
    </div>
  );
}
