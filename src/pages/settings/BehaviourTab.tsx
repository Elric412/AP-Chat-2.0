import React, { useMemo, useState } from 'react';
import {
  Check,
  Cpu,
  Search,
  Sliders,
  Sparkles,
  Zap,
} from 'lucide-react';
import { getAllPresets, type Preset } from '../../constants/presets';
import { MODEL_REGISTRY, findModel } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import { useAvailableProviders } from '../../hooks/use-available-providers';
import { isModelAvailable } from '../../lib/model-availability';
import { ProviderIcon } from '../../components/models/ProviderIcon';
import { useAppStore } from '../../store';
import { SystemPromptEditor } from '../../components/system-prompt/SystemPromptEditor';
import type { InferenceParameters } from '../../types/parameters';
import type { ModelEntry, ProviderId } from '../../types/models';
import type { BehaviourPrefs } from './types';
import { Toggle, OptionRow, SliderOption } from './ui';
import styles from '../SettingsPage.module.css';
import cc from './ControlCenter.module.css';

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function formatPrice(model: ModelEntry): string {
  if (model.isFreeTier || (model.pricing.inputPerMillionTokens === 0 && model.pricing.outputPerMillionTokens === 0)) {
    return 'Free';
  }
  return `$${model.pricing.inputPerMillionTokens} / $${model.pricing.outputPerMillionTokens}`;
}

export function BehaviourTab({
  behaviour,
  updateBehaviour,
  inferenceParams,
  setInferenceParams,
  selectedModelId,
  setSelectedModelId,
  activeConversationId,
}: {
  behaviour: BehaviourPrefs;
  updateBehaviour: (p: Partial<BehaviourPrefs>) => void;
  inferenceParams: Partial<InferenceParameters>;
  setInferenceParams: (p: Partial<InferenceParameters>) => void;
  selectedModelId: string;
  setSelectedModelId: (id: string) => void;
  activeConversationId: string | null;
}) {
  const presets = getAllPresets();
  const activePresetId = behaviour.defaultPreset || 'balanced';
  const availableProviders = useAvailableProviders();

  const [providerFilter, setProviderFilter] = useState<'all' | ProviderId>('all');
  const [modelSearch, setModelSearch] = useState('');
  const [readyOnly, setReadyOnly] = useState(false);

  const models = useMemo(() => MODEL_REGISTRY.filter((m) => !m.deprecated), []);
  const selectedModel = useMemo(
    () => findModel(selectedModelId) ?? models[0],
    [selectedModelId, models],
  );

  const providerTabs = useMemo(() => {
    const counts = new Map<ProviderId, number>();
    for (const m of models) {
      counts.set(m.providerId, (counts.get(m.providerId) ?? 0) + 1);
    }
    return [...counts.entries()].map(([id, count]) => ({
      id,
      label: PROVIDER_META[id]?.displayName ?? id,
      count,
      ready: isModelAvailable(id, availableProviders),
    }));
  }, [models, availableProviders]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return models.filter((m) => {
      if (providerFilter !== 'all' && m.providerId !== providerFilter) return false;
      if (readyOnly && !isModelAvailable(m.providerId, availableProviders)) return false;
      if (!q) return true;
      return (
        m.displayName.toLowerCase().includes(q)
        || m.id.toLowerCase().includes(q)
        || m.family.toLowerCase().includes(q)
        || (PROVIDER_META[m.providerId]?.displayName.toLowerCase().includes(q) ?? false)
      );
    });
  }, [models, providerFilter, readyOnly, availableProviders, modelSearch]);

  const selectModel = (id: string) => {
    setSelectedModelId(id);
    useAppStore.getState().addToast({
      type: 'info',
      title: 'Default model updated',
      duration: 2000,
      dismissible: true,
    });
  };

  const handlePresetSelect = (preset: Preset) => {
    updateBehaviour({ defaultPreset: preset.id });
    setInferenceParams({ ...inferenceParams, ...preset.parameters });
    if (preset.modelId) {
      setSelectedModelId(preset.modelId);
    }
    useAppStore.getState().addToast({
      type: 'info',
      title: `${preset.name} preset applied`,
      duration: 2500,
      dismissible: true,
    });
  };

  const temp = inferenceParams.temperature ?? 0.7;
  const topP = inferenceParams.topP ?? 1.0;
  const maxOut = inferenceParams.maxOutputTokens ?? selectedModel?.maxOutputTokens ?? 4096;
  const freqPenalty = inferenceParams.frequencyPenalty ?? 0.0;
  const presPenalty = inferenceParams.presencePenalty ?? 0.0;

  // Approximate softmax decay across 14 ranked token candidates for the live sampling curve preview.
  const samplingDistribution = useMemo(() => {
    const t = Math.max(0.12, temp);
    const raw = Array.from({ length: 14 }, (_, idx) => Math.exp((-idx * 0.42) / t));
    const total = raw.reduce((a, b) => a + b, 0);
    let cumulative = 0;
    return raw.map((val, idx) => {
      const prob = val / total;
      const inNucleus = cumulative < topP || idx === 0;
      cumulative += prob;
      return { rank: idx + 1, prob, inNucleus };
    });
  }, [temp, topP]);

  const capabilityItems = useMemo(() => {
    if (!selectedModel) return [];
    const c = selectedModel.capabilities;
    return [
      { label: 'Reasoning', supported: c.supportsThinking },
      { label: 'Vision', supported: c.supportsVision },
      { label: 'Tool calls', supported: c.supportsToolUse },
      { label: 'Native web', supported: c.supportsWebSearch },
      { label: 'Structured JSON', supported: c.supportsStructuredOutput || c.supportsJsonMode },
      { label: 'Prompt cache', supported: c.supportsCaching },
      { label: 'Streaming', supported: c.supportsStreaming },
    ];
  }, [selectedModel]);

  const maxProb = Math.max(...samplingDistribution.map((d) => d.prob), 0.05);
  const outputCapRatio = selectedModel
    ? Math.min(100, Math.max(4, Math.round((maxOut / Math.max(1, selectedModel.contextWindow)) * 100)))
    : 12;

  return (
    <div className={styles.section}>
      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Model capability explorer</span>

        {selectedModel && (
          <div className={cc.modelSpotlight}>
            <div className={cc.modelSpotlightHead}>
              <div className={cc.modelIdentity}>
                <ProviderIcon
                  providerId={selectedModel.providerId}
                  family={selectedModel.family}
                  size={20}
                />
                <div>
                  <div className={cc.modelTitle}>{selectedModel.displayName}</div>
                  <div className={cc.modelSubMeta}>
                    {PROVIDER_META[selectedModel.providerId]?.displayName ?? selectedModel.providerId}
                    {' · '}{selectedModel.family}
                    {' · '}{formatContextWindow(selectedModel.contextWindow)} context
                    {' · '}{formatContextWindow(selectedModel.maxOutputTokens)} max out
                    {' · '}{formatPrice(selectedModel)} / 1M
                  </div>
                </div>
              </div>
              <span
                className={cc.statusIndicator}
                data-tone={isModelAvailable(selectedModel.providerId, availableProviders) ? 'ok' : 'warn'}
              >
                {isModelAvailable(selectedModel.providerId, availableProviders)
                  ? 'Provider ready'
                  : 'Key required'}
              </span>
            </div>

            <div className={cc.capMatrix}>
              {capabilityItems.map((cap) => (
                <div key={cap.label} className={cc.capCell} data-supported={cap.supported}>
                  <span className={cc.capDot} />
                  <span>{cap.label}</span>
                </div>
              ))}
            </div>

            <div>
              <div className={cc.sectionHeadingRow}>
                <span className={cc.panelSub}>Context window allocation ratio</span>
                <span className={cc.monoMetric}>
                  Output ceiling {formatContextWindow(maxOut)} of {formatContextWindow(selectedModel.contextWindow)}
                </span>
              </div>
              <div className={cc.stackTrack}>
                <div
                  className={cc.stackSegment}
                  data-tone="info"
                  style={{ width: `${100 - outputCapRatio}%` }}
                />
                <div
                  className={cc.stackSegment}
                  data-tone="amber"
                  style={{ width: `${outputCapRatio}%` }}
                />
              </div>
            </div>
          </div>
        )}

        <div className={cc.panel}>
          <div className={cc.filterRow}>
            <div className={cc.searchField}>
              <Search size={13} aria-hidden="true" />
              <input
                type="text"
                className={cc.searchInput}
                placeholder="Filter models by name, family, or provider"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                aria-label="Filter models"
              />
            </div>
            <button
              type="button"
              className={cc.chipFilterBtn}
              data-active={readyOnly}
              onClick={() => setReadyOnly((v) => !v)}
            >
              Ready providers only
            </button>
          </div>

          <div className={cc.chipFilterBar} role="group" aria-label="Filter models by provider">
            <button
              type="button"
              className={cc.chipFilterBtn}
              data-active={providerFilter === 'all'}
              onClick={() => setProviderFilter('all')}
            >
              All ({models.length})
            </button>
            {providerTabs.map((p) => (
              <button
                key={p.id}
                type="button"
                className={cc.chipFilterBtn}
                data-active={providerFilter === p.id}
                onClick={() => setProviderFilter(p.id)}
              >
                <ProviderIcon providerId={p.id} size={12} />
                <span>{p.label}</span>
              </button>
            ))}
          </div>

          <div className={cc.modelList} role="listbox" aria-label="Available models">
            {filteredModels.map((m) => {
              const selected = m.id === selectedModelId;
              const ready = isModelAvailable(m.providerId, availableProviders);
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={cc.modelOption}
                  data-selected={selected}
                  data-ready={ready}
                  onClick={() => selectModel(m.id)}
                >
                  <span className={cc.modelOptionMain}>
                    <ProviderIcon providerId={m.providerId} family={m.family} size={14} />
                    <span className={cc.modelOptionName}>{m.displayName}</span>
                  </span>
                  <span className={`${cc.modelOptionCell} ${cc.modelOptionHideSm}`}>
                    {formatContextWindow(m.contextWindow)}
                  </span>
                  <span className={cc.modelOptionCell}>
                    {formatPrice(m)}
                  </span>
                  <span
                    className={`${cc.modelOptionCell} ${cc.modelOptionHideSm}`}
                  >
                    {[
                      m.capabilities.supportsThinking ? 'Think' : null,
                      m.capabilities.supportsVision ? 'Vis' : null,
                      m.capabilities.supportsToolUse ? 'Tool' : null,
                    ].filter(Boolean).join(' · ') || 'Text'}
                  </span>
                </button>
              );
            })}
            {filteredModels.length === 0 && (
              <div className={cc.mutedText}>No models match this filter.</div>
            )}
          </div>
        </div>

        <OptionRow
          icon={Cpu}
          label="Model for new chats"
          description="Synchronized quick selector for screen readers and keyboard control."
        >
          <select
            className={styles.select}
            value={selectedModelId}
            onChange={(e) => selectModel(e.target.value)}
            aria-label="Default model select"
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName} ({m.providerId.toUpperCase()})
              </option>
            ))}
          </select>
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Presets</span>
        <div className={styles.presetGrid}>
          {presets.map((preset) => {
            const isSelected = activePresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.presetCard}
                data-active={isSelected}
                onClick={() => handlePresetSelect(preset)}
              >
                <div className={styles.presetTop}>
                  <div className={styles.presetNameRow}>
                    <span className={styles.presetName}>{preset.name}</span>
                    {preset.id === 'balanced' && (
                      <span className={styles.presetDefaultTag}>Default</span>
                    )}
                  </div>
                  {isSelected && (
                    <span className={styles.presetActiveCheck}>
                      <Check size={11} strokeWidth={3} />
                    </span>
                  )}
                </div>
                <p className={styles.presetDesc}>{preset.description}</p>
                <div className={styles.presetParams}>
                  {preset.parameters.temperature != null && (
                    <span className={styles.presetParamBadge}>
                      Temp {preset.parameters.temperature}
                    </span>
                  )}
                  {preset.parameters.topP != null && (
                    <span className={styles.presetParamBadge}>
                      Top P {preset.parameters.topP}
                    </span>
                  )}
                  {preset.parameters.maxOutputTokens != null && (
                    <span className={styles.presetParamBadge}>
                      {(preset.parameters.maxOutputTokens / 1024).toFixed(0)}K tokens
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Sampling</span>

        <div className={cc.panel}>
          <div className={cc.panelHeader}>
            <div className={cc.panelTitleBlock}>
              <span className={cc.panelTitle}>Live sampling profile preview</span>
              <span className={cc.panelSub}>
                Illustrative token-rank probability curve shaped by temperature ({temp.toFixed(2)}) and nucleus Top P ({topP.toFixed(2)}).
              </span>
            </div>
            <span className={cc.monoMetric}>
              {samplingDistribution.filter((d) => d.inNucleus).length}/14 candidates active · Penalties {freqPenalty.toFixed(1)}/{presPenalty.toFixed(1)}
            </span>
          </div>

          <svg
            className={cc.svgCanvas}
            viewBox="0 0 420 96"
            height={96}
            role="img"
            aria-label={`Sampling distribution preview with temperature ${temp.toFixed(2)} and top P ${topP.toFixed(2)}`}
          >
            <line x1={0} y1={76} x2={420} y2={76} className={cc.svgGridLine} />
            <line x1={0} y1={38} x2={420} y2={38} className={cc.svgGridLine} />
            {samplingDistribution.map((bar, idx) => {
              const barW = 22;
              const gap = 8;
              const x = idx * (barW + gap) + 4;
              const h = Math.max(4, Math.round((bar.prob / maxProb) * 66));
              const y = 76 - h;
              return (
                <g key={bar.rank}>
                  <rect
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={3}
                    className={bar.inNucleus ? cc.svgBarFill : cc.svgBarCutoff}
                  />
                  <text x={x + barW / 2} y={90} textAnchor="middle" className={cc.svgAxisText}>
                    #{bar.rank}
                  </text>
                </g>
              );
            })}
          </svg>

          <div className={cc.legendRow}>
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="info" />
              Inside Top-P nucleus
            </span>
            <span className={cc.legendItem}>
              <span className={cc.legendSwatch} data-tone="muted" />
              Pruned tail candidates
            </span>
          </div>
        </div>

        <SliderOption
          icon={Sliders}
          label="Temperature"
          description="Lower is more predictable, higher is more creative."
          value={temp}
          displayValue={temp.toFixed(2)}
          min={0}
          max={2}
          step={0.05}
          onChange={(v) => setInferenceParams({ ...inferenceParams, temperature: v })}
          subtitle="0.0 stays close to the safest answer · 1.0 is balanced · 2.0 takes more risks"
        />

        <SliderOption
          icon={Sliders}
          label="Top P"
          description="Limits each step to the most likely words."
          value={topP}
          displayValue={topP.toFixed(2)}
          min={0}
          max={1}
          step={0.05}
          onChange={(v) => setInferenceParams({ ...inferenceParams, topP: v })}
          subtitle="1.0 considers every option; lower values keep answers tighter"
        />

        <SliderOption
          icon={Sliders}
          label="Max response length"
          description="The longest answer the model may produce."
          value={inferenceParams.maxOutputTokens ?? 4096}
          displayValue={inferenceParams.maxOutputTokens ? `${inferenceParams.maxOutputTokens.toLocaleString()} tokens` : 'Model default'}
          min={1024}
          max={65536}
          step={1024}
          onChange={(v) => setInferenceParams({ ...inferenceParams, maxOutputTokens: v })}
          subtitle="Raise this when you expect long code or detailed reports"
        />

        <SliderOption
          icon={Sliders}
          label="Frequency penalty"
          description="Discourages repeating the same words."
          value={freqPenalty}
          displayValue={freqPenalty.toFixed(2)}
          min={-2}
          max={2}
          step={0.1}
          onChange={(v) => setInferenceParams({ ...inferenceParams, frequencyPenalty: v })}
        />

        <SliderOption
          icon={Sliders}
          label="Presence penalty"
          description="Encourages the model to move on to new ideas."
          value={presPenalty}
          displayValue={presPenalty.toFixed(2)}
          min={-2}
          max={2}
          step={0.1}
          onChange={(v) => setInferenceParams({ ...inferenceParams, presencePenalty: v })}
        />
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Replies</span>
        <OptionRow icon={Zap} label="Stream replies" description="Show each word as it arrives instead of waiting for the full answer.">
          <Toggle on={behaviour.streamResponses} onToggle={() => updateBehaviour({ streamResponses: !behaviour.streamResponses })} />
        </OptionRow>

        <OptionRow icon={Sparkles} label="Show thinking" description="Display the model's reasoning before its answer, when the model shares it.">
          <Toggle on={behaviour.showThinking} onToggle={() => updateBehaviour({ showThinking: !behaviour.showThinking })} />
        </OptionRow>
      </div>

      <div className={styles.sectionBlock}>
        <span className={styles.sectionLabel}>Your instructions</span>
        <SystemPromptEditor conversationId={activeConversationId} />
      </div>
    </div>
  );
}
