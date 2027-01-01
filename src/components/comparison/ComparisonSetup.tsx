/**
 * ComparisonSetup — Model picker for parallel inference.
 *
 * Design intent: the picker should answer three questions at a glance —
 * which models are selected, in what order, and what they cost. Models are
 * grouped by provider so a comparison can span providers without a wall of
 * unlabelled rows.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Search, X } from 'lucide-react';
import { useAppStore } from '../../store';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import type { ModelEntry, ProviderId } from '../../types/models';
import styles from './ComparisonSetup.module.css';

const MAX_MODELS = 4;
const MIN_MODELS = 2;

interface ComparisonSetupProps {
  open: boolean;
  onClose: () => void;
  onStart: () => void;
}

export function ComparisonSetup({ open, onClose, onStart }: ComparisonSetupProps): JSX.Element | null {
  const comparisonModelIds = useAppStore((s) => s.comparisonModelIds);
  const addComparisonModelId = useAppStore((s) => s.addComparisonModelId);
  const removeComparisonModelId = useAppStore((s) => s.removeComparisonModelId);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const selectedModels = useMemo(
    () =>
      comparisonModelIds
        .map((id) => MODEL_REGISTRY.find((model) => model.id === id))
        .filter((model): model is ModelEntry => Boolean(model)),
    [comparisonModelIds],
  );

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = MODEL_REGISTRY.filter((model) => {
      if (model.deprecated) return false;
      if (!needle) return true;
      return (
        model.displayName.toLowerCase().includes(needle) ||
        PROVIDER_META[model.providerId].displayName.toLowerCase().includes(needle)
      );
    });

    const byProvider = new Map<ProviderId, ModelEntry[]>();
    for (const model of matches) {
      const bucket = byProvider.get(model.providerId);
      if (bucket) bucket.push(model);
      else byProvider.set(model.providerId, [model]);
    }
    return Array.from(byProvider, ([providerId, models]) => ({ providerId, models }));
  }, [query]);

  const toggleModel = useCallback((modelId: string) => {
    if (comparisonModelIds.includes(modelId)) {
      removeComparisonModelId(modelId);
    } else if (comparisonModelIds.length < MAX_MODELS) {
      addComparisonModelId(modelId);
    }
  }, [comparisonModelIds, addComparisonModelId, removeComparisonModelId]);

  if (!open) return null;

  const atLimit = comparisonModelIds.length >= MAX_MODELS;
  const canStart = comparisonModelIds.length >= MIN_MODELS;
  const remaining = MIN_MODELS - comparisonModelIds.length;

  return (
    <div className={styles.setupOverlay}>
      <div className={styles.setupBackdrop} onClick={onClose} aria-hidden="true" />

      <div
        className={styles.setupPanel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="comparison-setup-title"
        aria-describedby="comparison-setup-description"
      >
        <header className={styles.setupHeader}>
          <div className={styles.headerCopy}>
            <h2 className={styles.setupTitle} id="comparison-setup-title">
              Compare models
            </h2>
            <p className={styles.setupSubtitle} id="comparison-setup-description">
              Send one prompt to two to four models and read the answers side by side.
            </p>
          </div>
          <button className={styles.closeBtn} onClick={onClose} type="button" aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className={styles.selectionBar} data-empty={selectedModels.length === 0}>
          {selectedModels.length === 0 ? (
            <span className={styles.selectionEmpty}>No models yet — pick at least two below.</span>
          ) : (
            <ul className={styles.selectionList} aria-label="Selected models">
              {selectedModels.map((model, index) => (
                <li key={model.id} className={styles.selectionChip}>
                  <span className={styles.selectionIndex} aria-hidden="true">{index + 1}</span>
                  <span className={styles.selectionDot} style={{ background: `var(${PROVIDER_META[model.providerId].colorVar})` }} aria-hidden="true" />
                  <span className={styles.selectionName}>{model.displayName}</span>
                  <button
                    type="button"
                    className={styles.selectionRemove}
                    onClick={() => removeComparisonModelId(model.id)}
                    aria-label={`Remove ${model.displayName}`}
                  >
                    <X size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <span className={styles.selectionCount} aria-live="polite">
            {comparisonModelIds.length} / {MAX_MODELS}
          </span>
        </div>

        <div className={styles.searchRow}>
          <Search size={14} className={styles.searchIcon} aria-hidden="true" />
          <input
            className={styles.searchInput}
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search models or providers"
            aria-label="Search models"
            autoFocus
          />
          {query && (
            <button type="button" className={styles.searchClear} onClick={() => setQuery('')} aria-label="Clear search">
              <X size={12} />
            </button>
          )}
        </div>

        <div className={styles.setupBody}>
          {groups.length === 0 ? (
            <div className={styles.noResults}>
              No models match “{query}”.
              <button type="button" className={styles.noResultsReset} onClick={() => setQuery('')}>
                Clear search
              </button>
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.providerId} className={styles.providerGroup}>
                <div className={styles.providerHeading}>
                  <span
                    className={styles.providerDot}
                    style={{ background: `var(${PROVIDER_META[group.providerId].colorVar})` }}
                    aria-hidden="true"
                  />
                  {PROVIDER_META[group.providerId].displayName}
                </div>
                <div className={styles.modelList}>
                  {group.models.map((model) => {
                    const selected = comparisonModelIds.includes(model.id);
                    const disabled = !selected && atLimit;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        className={styles.modelOption}
                        data-selected={selected}
                        aria-pressed={selected}
                        disabled={disabled}
                        title={disabled ? 'Remove a model to choose another' : undefined}
                        onClick={() => toggleModel(model.id)}
                      >
                        <span className={styles.modelCheck} aria-hidden="true">
                          {selected && <Check size={11} strokeWidth={3} />}
                        </span>
                        <span className={styles.modelCopy}>
                          <span className={styles.optionName}>{model.displayName}</span>
                          <span className={styles.optionMeta}>
                            {Math.round(model.contextWindow / 1000).toLocaleString()}K context
                            <span className={styles.metaSeparator}>·</span>
                            ${model.pricing.inputPerMillionTokens} in / ${model.pricing.outputPerMillionTokens} out per 1M
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </div>

        <footer className={styles.setupFooter}>
          <span className={styles.footerHint}>
            {remaining > 0
              ? `Choose ${remaining} more ${remaining === 1 ? 'model' : 'models'} to start.`
              : 'Each model is billed by its provider at list price.'}
          </span>
          <button className={styles.startBtn} onClick={onStart} disabled={!canStart} type="button">
            {comparisonModelIds.length > 0 ? `Compare ${comparisonModelIds.length} models` : 'Start comparison'}
          </button>
        </footer>
      </div>
    </div>
  );
}
