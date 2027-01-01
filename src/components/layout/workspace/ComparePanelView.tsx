import { forwardRef, useMemo, useState, type ReactNode } from 'react';
import { motion, AnimatePresence, useIsPresent } from 'framer-motion';
import { Check, Search, X } from 'lucide-react';
import { useAppStore } from '../../../store';
import { MODEL_REGISTRY } from '../../../constants/model-registry';
import { PROVIDER_META } from '../../../constants/provider-meta';
import { ProviderIcon } from '../../models/ProviderIcon';
import { useAvailableProviders } from '../../../hooks/use-available-providers';
import { isModelAvailable } from '../../../lib/model-availability';
import { getWorkspaceMotion } from '../../../lib/motion';
import type { ModelEntry, ProviderId } from '../../../types/models';
import styles from './ComparePanelView.module.css';

const MIN_COMPARE_MODELS = 2;
const MAX_COMPARE_MODELS = 4;

interface ComparePanelViewProps {
  onToggleComparison: () => void;
}

const CompareSlotItem = forwardRef<
  HTMLDivElement,
  {
    className: string;
    wsMotion: ReturnType<typeof getWorkspaceMotion>;
    children: ReactNode;
  }
>(function CompareSlotItem({ className, wsMotion, children }, ref) {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};
  return (
    <motion.div
      ref={ref}
      layout={!wsMotion.isInstant ? 'position' : false}
      className={className}
      variants={wsMotion.item}
      initial="initial"
      animate="animate"
      exit="exit"
      transition={wsMotion.spring}
      aria-hidden={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
});

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export function ComparePanelView({ onToggleComparison }: ComparePanelViewProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const comparisonMode = useAppStore((s) => s.comparisonMode);
  const comparisonModelIds = useAppStore((s) => s.comparisonModelIds);
  const addComparisonModelId = useAppStore((s) => s.addComparisonModelId);
  const removeComparisonModelId = useAppStore((s) => s.removeComparisonModelId);
  const setComparisonModelIds = useAppStore((s) => s.setComparisonModelIds);
  const availableProviders = useAvailableProviders();

  const [query, setQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState<ProviderId | 'all'>('all');

  const textModels = useMemo(
    () =>
      MODEL_REGISTRY.filter(
        (m) => !m.deprecated && !m.modalities.output.includes('image'),
      ),
    [],
  );

  const selectedModels = useMemo(
    () =>
      comparisonModelIds
        .map((id) => MODEL_REGISTRY.find((m) => m.id === id))
        .filter((m): m is ModelEntry => Boolean(m)),
    [comparisonModelIds],
  );

  const providers = useMemo(() => {
    const seen = new Set<ProviderId>();
    for (const m of textModels) seen.add(m.providerId);
    const list = Array.from(seen);
    if (availableProviders === null) return list;
    return list.sort((a, b) => {
      const aReady = isModelAvailable(a, availableProviders) ? 0 : 1;
      const bReady = isModelAvailable(b, availableProviders) ? 0 : 1;
      return aReady - bReady;
    });
  }, [textModels, availableProviders]);

  const groupedModels = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = textModels.filter((model) => {
      if (providerFilter !== 'all' && model.providerId !== providerFilter) return false;
      if (!needle) return true;
      const providerName = PROVIDER_META[model.providerId].displayName.toLowerCase();
      return (
        model.displayName.toLowerCase().includes(needle) ||
        model.id.toLowerCase().includes(needle) ||
        providerName.includes(needle)
      );
    });

    const byProvider = new Map<ProviderId, ModelEntry[]>();
    for (const model of filtered) {
      const list = byProvider.get(model.providerId);
      if (list) list.push(model);
      else byProvider.set(model.providerId, [model]);
    }

    const ordered = Array.from(byProvider, ([providerId, models]) => ({ providerId, models }));
    if (availableProviders === null) return ordered;
    return ordered.sort((a, b) => {
      const aReady = isModelAvailable(a.providerId, availableProviders) ? 0 : 1;
      const bReady = isModelAvailable(b.providerId, availableProviders) ? 0 : 1;
      return aReady - bReady;
    });
  }, [textModels, providerFilter, query, availableProviders]);

  const slotIndexById = useMemo(() => {
    const map = new Map<string, number>();
    comparisonModelIds.forEach((id, idx) => map.set(id, idx + 1));
    return map;
  }, [comparisonModelIds]);

  const handleToggleModel = (modelId: string) => {
    if (slotIndexById.has(modelId)) {
      removeComparisonModelId(modelId);
    } else if (comparisonModelIds.length < MAX_COMPARE_MODELS) {
      addComparisonModelId(modelId);
    }
  };

  const atLimit = comparisonModelIds.length >= MAX_COMPARE_MODELS;
  const needsMore = Math.max(0, MIN_COMPARE_MODELS - selectedModels.length);
  const slotCount = Math.max(MIN_COMPARE_MODELS, Math.min(MAX_COMPARE_MODELS, selectedModels.length));

  return (
    <div className={styles.root}>
      <div className={styles.modeCard}>
        <div className={styles.modeCopy}>
          <span className={styles.modeTitle}>Parallel compare</span>
          <span className={styles.modeHint}>
            Send one prompt to {MIN_COMPARE_MODELS}–{MAX_COMPARE_MODELS} models side by side.
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={comparisonMode}
          aria-label="Enable parallel compare"
          data-on={comparisonMode}
          className={styles.switchBtn}
          onClick={onToggleComparison}
        >
          <span className={styles.switchThumb} />
        </button>
      </div>

      <section className={styles.section} aria-label="Comparison columns">
        <div className={styles.sectionHead}>
          <span className={styles.sectionTitle}>
            Columns ({selectedModels.length}/{MAX_COMPARE_MODELS})
          </span>
          {selectedModels.length > 0 && (
            <button
              type="button"
              className={styles.clearBtn}
              onClick={() => setComparisonModelIds([])}
            >
              Clear
            </button>
          )}
        </div>

        <div className={styles.slotsList}>
          <AnimatePresence initial={false} mode="popLayout">
            {Array.from({ length: slotCount }, (_, idx) => {
              const model = selectedModels[idx];
              const colNum = idx + 1;
              if (!model) {
                return (
                  <CompareSlotItem
                    key={`empty-${colNum}`}
                    className={styles.slotEmpty}
                    wsMotion={wsMotion}
                  >
                    <span className={styles.slotBadge}>Col {colNum}</span>
                    <span className={styles.slotPlaceholder}>Select a model below</span>
                  </CompareSlotItem>
                );
              }
              return (
                <CompareSlotItem
                  key={model.id}
                  className={styles.slotFilled}
                  wsMotion={wsMotion}
                >
                  <span className={styles.slotBadge} data-filled="true">
                    Col {colNum}
                  </span>
                  <span className={styles.slotIcon} aria-hidden="true">
                    <ProviderIcon providerId={model.providerId} family={model.family} size={14} />
                  </span>
                  <span className={styles.slotInfo}>
                    <span className={styles.slotName}>{model.displayName}</span>
                    <span className={styles.slotProvider}>
                      {PROVIDER_META[model.providerId].displayName}
                    </span>
                  </span>
                  <button
                    type="button"
                    className={styles.slotRemove}
                    onClick={() => removeComparisonModelId(model.id)}
                    aria-label={`Remove ${model.displayName}`}
                    title={`Remove from Column ${colNum}`}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </CompareSlotItem>
              );
            })}
          </AnimatePresence>
        </div>

        <AnimatePresence initial={false}>
          {comparisonMode && needsMore > 0 && (
            <motion.div
              key="compare-warning"
              className={styles.warningNoteWrap}
              variants={wsMotion.disclosure}
              initial="initial"
              animate="animate"
              exit="exit"
            >
              <p className={styles.warningNote} role="status">
                Pick {needsMore} more {needsMore === 1 ? 'model' : 'models'} to run parallel responses.
              </p>
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      <section className={styles.catalogSection} aria-label="Available models">
        <div className={styles.searchWrap}>
          <Search size={14} className={styles.searchIcon} aria-hidden="true" />
          <input
            type="text"
            className={styles.searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models or providers…"
            aria-label="Search comparison models"
          />
          {query && (
            <button
              type="button"
              className={styles.searchClear}
              onClick={() => setQuery('')}
              aria-label="Clear model search"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.providerTabs} role="tablist" aria-label="Filter by provider">
          <button
            type="button"
            role="tab"
            aria-selected={providerFilter === 'all'}
            data-active={providerFilter === 'all'}
            className={styles.providerTab}
            onClick={() => setProviderFilter('all')}
          >
            {providerFilter === 'all' && (
              <motion.span
                layoutId="compare-provider-pill"
                className={styles.providerTabBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <span className={styles.providerTabLabel}>All</span>
          </button>
          {providers.map((pid) => {
            const active = providerFilter === pid;
            return (
              <button
                key={pid}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active}
                className={styles.providerTab}
                onClick={() => setProviderFilter(pid)}
              >
                {active && (
                  <motion.span
                    layoutId="compare-provider-pill"
                    className={styles.providerTabBg}
                    transition={wsMotion.spring}
                    aria-hidden="true"
                  />
                )}
                <span className={styles.providerTabLabel}>{PROVIDER_META[pid].displayName}</span>
              </button>
            );
          })}
        </div>

        <div className={styles.modelGroups}>
          {groupedModels.length === 0 ? (
            <div className={styles.emptySearch}>
              <span>No models match “{query}”.</span>
              <button
                type="button"
                className={styles.resetFilterBtn}
                onClick={() => {
                  setQuery('');
                  setProviderFilter('all');
                }}
              >
                Reset filters
              </button>
            </div>
          ) : (
            groupedModels.map((group) => {
              const ready = availableProviders === null || isModelAvailable(group.providerId, availableProviders);
              return (
                <div key={group.providerId} className={styles.groupBlock}>
                  <div className={styles.groupHeading}>
                    <span className={styles.groupHeadingLeft}>
                      <ProviderIcon providerId={group.providerId} size={13} />
                      <span>{PROVIDER_META[group.providerId].displayName}</span>
                    </span>
                    {!ready && <span className={styles.noKeyHint}>No key</span>}
                  </div>
                  <div className={styles.groupRows}>
                    {group.models.map((model) => {
                      const col = slotIndexById.get(model.id);
                      const selected = col !== undefined;
                      const disabled = !selected && atLimit;
                      return (
                        <button
                          key={model.id}
                          type="button"
                          className={styles.modelRow}
                          data-selected={selected}
                          aria-pressed={selected}
                          disabled={disabled}
                          title={disabled ? 'Maximum 4 comparison columns selected' : undefined}
                          onClick={() => handleToggleModel(model.id)}
                        >
                          <span className={styles.modelCheck} data-selected={selected} aria-hidden="true">
                            <AnimatePresence initial={false}>
                              {selected && (
                                <motion.span
                                  key="check"
                                  style={{ display: 'inline-flex' }}
                                  initial={wsMotion.isInstant ? { opacity: 1 } : { scale: 0.85, opacity: 0 }}
                                  animate={{
                                    scale: 1,
                                    opacity: 1,
                                    transition: wsMotion.isInstant ? { duration: 0.001 } : wsMotion.spring,
                                  }}
                                  exit={
                                    wsMotion.isInstant
                                      ? { opacity: 0, transition: { duration: 0.001 } }
                                      : {
                                          scale: 0.85,
                                          opacity: 0,
                                          transition: { duration: 0.09, ease: wsMotion.profile.easeOut },
                                        }
                                  }
                                >
                                  <Check size={11} strokeWidth={3} />
                                </motion.span>
                              )}
                            </AnimatePresence>
                          </span>
                          <span className={styles.modelCopy}>
                            <span className={styles.modelName}>{model.displayName}</span>
                            <span className={styles.modelMeta}>
                              {formatContextWindow(model.contextWindow)} ctx · $
                              {model.pricing.inputPerMillionTokens}/${model.pricing.outputPerMillionTokens}
                            </span>
                          </span>
                          {selected && (
                            <span className={styles.colTag}>Col {col}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
