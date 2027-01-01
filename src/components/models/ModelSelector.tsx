/**
 * ModelSelector
 * 
 * Dropdown panel and responsive bottom sheet for selecting the active model.
 * Groups by provider, shows rich capability tags, context window, pricing,
 * and quick access to API key management in Settings.
 */

import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Eye, Brain, Wrench, Globe, Star, Search, Check, Sparkles, X, Key, ArrowRight } from 'lucide-react';
import { useAppStore } from '../../store';
import { useServerGeminiConfigured } from '../../hooks/use-available-providers';
import { useMediaQuery } from '../../hooks/use-media-query';
import { MODEL_REGISTRY } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import type { ModelEntry, ProviderId } from '../../types/models';
import {
  EASE_OUT,
  EASE_SILK,
  SPRINGS,
  Spring,
  backdropTransition,
  createVelocityTracker,
  project,
  rubber,
} from '../../lib/motion';
import { ProviderIcon } from './ProviderIcon';
import { preloadSettingsPage } from '../../lib/route-preload';
import styles from './ModelSelector.module.css';

interface ModelSelectorProps {
  open: boolean;
  onClose: () => void;
  anchorRect?: { left: number; top: number; width: number; height: number } | null;
}

// Keep the picker focused on models released within the last model cycle while
// retaining older entries for users who still need them for existing chats.
const LEGACY_CUTOFF = '2025-06-01';

function isLegacyModel(model: ModelEntry): boolean {
  return model.deprecated || Boolean(model.isLegacy) || model.releaseDate < LEGACY_CUTOFF;
}

const panelVariants = {
  hidden: { opacity: 0, y: -6, scale: 0.97 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { duration: 0.18, ease: EASE_OUT },
  },
  exit: {
    opacity: 0,
    y: -3,
    scale: 0.98,
    transition: { duration: 0.12, ease: EASE_OUT },
  },
};

const mobilePanelVariants = {
  hidden: { opacity: 0, y: '100%' },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.36, ease: EASE_SILK },
  },
  exit: {
    opacity: 0,
    y: '100%',
    transition: { duration: 0.22, ease: EASE_SILK },
  },
};

function formatContext(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M ctx`;
  }
  return `${Math.round(tokens / 1_000)}K ctx`;
}

export function ModelSelector({ open, onClose, anchorRect }: ModelSelectorProps): JSX.Element | null {
  const navigate = useNavigate();
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const setSelectedModelId = useAppStore((s) => s.setSelectedModelId);
  const keyRecords = useAppStore((s) => s.keyRecords);
  const serverGeminiConfigured = useServerGeminiConfigured();
  const [search, setSearch] = useState('');
  const [selectedProvider, setSelectedProvider] = useState<string>('all');
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('chat_favorite_models');
      return saved ? JSON.parse(saved) : ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.1-pro-preview'];
    } catch {
      return ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.1-pro-preview'];
    }
  });

  const searchRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const mobileHeaderRef = useRef<HTMLDivElement>(null);
  const dragClosingRef = useRef(false);
  const [desktopOrigin, setDesktopOrigin] = useState<string>('50% 0%');
  const isMobile = useMediaQuery('(max-width: 768px)');

  // Compute desktop transform-origin anchored to trigger button center
  useLayoutEffect(() => {
    if (!open || isMobile || !anchorRect || !panelRef.current) {
      if (!isMobile) setDesktopOrigin('50% 0%');
      return;
    }
    const p = panelRef.current.getBoundingClientRect();
    if (p.width > 0 && p.height > 0) {
      const ox = anchorRect.left + anchorRect.width / 2 - p.left;
      const oy = anchorRect.top + anchorRect.height / 2 - p.top;
      setDesktopOrigin(`${ox}px ${oy}px`);
    }
  }, [open, isMobile, anchorRect]);

  // R12 velocity-preserving mobile sheet swipe-to-dismiss
  useEffect(() => {
    if (!open || !isMobile) {
      dragClosingRef.current = false;
      return;
    }
    dragClosingRef.current = false;
    const headerEl = mobileHeaderRef.current;
    const panelEl = panelRef.current;
    if (!headerEl || !panelEl) return;

    const ySpring = new Spring(0, {
      ...SPRINGS.smooth,
      precision: 0.05,
      onUpdate: (v) => {
        panelEl.style.transform = `translate3d(0, ${v}px, 0)`;
        const backdropEl = backdropRef.current;
        const h = panelEl.offsetHeight || 400;
        if (backdropEl) {
          backdropEl.style.opacity = String(Math.max(0, Math.min(1, 1 - Math.max(0, v) / h)));
        }
      },
    });
    const vt = createVelocityTracker();
    let dragging = false;
    let pointerId = -1;
    let startY = 0;
    let grabY = 0;
    let closeTimer: number | undefined;

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      if ((e.target as HTMLElement)?.closest('button')) return;
      dragging = true;
      pointerId = e.pointerId;
      headerEl.setPointerCapture?.(e.pointerId);
      ySpring.stop();
      startY = e.clientY;
      grabY = ySpring.value;
      vt.reset();
      vt.add(e.clientX, e.clientY);
    };

    const onMove = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      vt.add(e.clientX, e.clientY);
      const raw = grabY + (e.clientY - startY);
      ySpring.set(raw < 0 ? rubber(raw, window.innerHeight || 800) : raw);
    };

    const onRelease = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      dragging = false;
      try {
        if (headerEl.hasPointerCapture?.(e.pointerId)) headerEl.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      const vy = vt.get().y;
      const flick = Math.abs(vy) > 500;
      const panelH = panelEl.offsetHeight || 400;
      const lands = ySpring.value + project(vy);
      if (lands > panelH * 0.45) {
        dragClosingRef.current = true;
        ySpring.to(panelH + 32, { velocity: vy, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
        closeTimer = window.setTimeout(onClose, 180);
      } else {
        ySpring.to(0, { velocity: vy, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
      }
    };

    headerEl.addEventListener('pointerdown', onDown);
    headerEl.addEventListener('pointermove', onMove);
    headerEl.addEventListener('pointerup', onRelease);
    headerEl.addEventListener('pointercancel', onRelease);

    return () => {
      if (closeTimer) clearTimeout(closeTimer);
      ySpring.dispose();
      headerEl.removeEventListener('pointerdown', onDown);
      headerEl.removeEventListener('pointermove', onMove);
      headerEl.removeEventListener('pointerup', onRelease);
      headerEl.removeEventListener('pointercancel', onRelease);
    };
  }, [open, isMobile, onClose]);

  const toggleFavorite = (e: React.MouseEvent, modelId: string) => {
    e.stopPropagation();
    setFavorites((prev) => {
      const next = prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId];
      try {
        localStorage.setItem('chat_favorite_models', JSON.stringify(next));
      } catch {
        /* ignore localStorage errors */
      }
      return next;
    });
  };

  const providerHasKey = useMemo(() => {
    const set = new Set<ProviderId>();
    for (const r of keyRecords) set.add(r.providerId);
    return set;
  }, [keyRecords]);

  /* Focus search input when opened */
  useEffect(() => {
    if (open) {
      setSearch('');
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  /* Close on Escape */
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose]);

  const filteredModels = useMemo(() => {
    let list = MODEL_REGISTRY;
    if (selectedProvider !== 'all' && selectedProvider !== 'favorites') {
      list = list.filter((m) => m.providerId === selectedProvider);
    } else if (selectedProvider === 'favorites') {
      list = list.filter((m) => favorites.includes(m.id));
    }

    if (!search.trim()) return list;
    const q = search.toLowerCase();
    return list.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (PROVIDER_META[m.providerId]?.displayName ?? '').toLowerCase().includes(q)
    );
  }, [search, selectedProvider, favorites]);

  const { currentModels, legacyModels } = useMemo(() => {
    const current: ModelEntry[] = [];
    const legacy: ModelEntry[] = [];
    for (const m of filteredModels) {
      if (isLegacyModel(m)) legacy.push(m);
      else current.push(m);
    }
    const newestFirst = (a: ModelEntry, b: ModelEntry) => b.releaseDate.localeCompare(a.releaseDate);
    current.sort(newestFirst);
    legacy.sort(newestFirst);
    return { currentModels: current, legacyModels: legacy };
  }, [filteredModels]);

  const currentGrouped = useMemo(() => {
    const map = new Map<ProviderId, ModelEntry[]>();
    for (const m of currentModels) {
      const list = map.get(m.providerId) ?? [];
      list.push(m);
      map.set(m.providerId, list);
    }
    return map;
  }, [currentModels]);

  const legacyGrouped = useMemo(() => {
    const map = new Map<ProviderId, ModelEntry[]>();
    for (const m of legacyModels) {
      const list = map.get(m.providerId) ?? [];
      list.push(m);
      map.set(m.providerId, list);
    }
    return map;
  }, [legacyModels]);

  const [showLegacy, setShowLegacy] = useState(false);

  const activeModel = useMemo(
    () => MODEL_REGISTRY.find((m) => m.id === selectedModelId),
    [selectedModelId]
  );

  const handleSelect = useCallback((modelId: string) => {
    setSelectedModelId(modelId);
    onClose();
  }, [setSelectedModelId, onClose]);

  const providerFilterOptions = useMemo(() => {
    const currentRegistry = MODEL_REGISTRY.filter((m) => !isLegacyModel(m));
    const activeProviders = Array.from(new Set(currentRegistry.map((m) => m.providerId)));
    const totalCount = currentRegistry.length;
    return [
      { id: 'all', label: 'All', count: totalCount },
      { id: 'favorites', label: 'Favorites', count: favorites.length },
      ...activeProviders.map((p) => ({
        id: p,
        label: PROVIDER_META[p]?.displayName ?? p,
        providerId: p,
        count: currentRegistry.filter((m) => m.providerId === p).length,
      })),
    ];
  }, [favorites.length]);

  const visibleModelList = useMemo(() => {
    return [...currentModels, ...(showLegacy ? legacyModels : [])];
  }, [currentModels, legacyModels, showLegacy]);

  const [highlightedIndex, setHighlightedIndex] = useState(0);

  // Reset highlight index when filter or search changes
  useEffect(() => {
    setHighlightedIndex(0);
  }, [search, selectedProvider]);

  // Smoothly scroll active highlighted model into view
  useEffect(() => {
    if (visibleModelList[highlightedIndex]) {
      const id = `model-opt-${visibleModelList[highlightedIndex].id}`;
      const el = document.getElementById(id);
      el?.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedIndex, visibleModelList]);

  const handleKeyDownNav = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightedIndex((prev) => Math.min(prev + 1, visibleModelList.length - 1));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightedIndex((prev) => Math.max(prev - 1, 0));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const activeItem = visibleModelList[highlightedIndex];
        if (activeItem) {
          handleSelect(activeItem.id);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    },
    [visibleModelList, highlightedIndex, handleSelect, onClose]
  );

  return (
    <AnimatePresence>
      {open && (
        <div className={styles.overlay} onKeyDown={handleKeyDownNav}>
          <motion.div
            ref={backdropRef}
            className={styles.backdrop}
            onClick={onClose}
            aria-hidden="true"
            initial={backdropTransition.initial}
            animate={backdropTransition.animate}
            exit={dragClosingRef.current ? { opacity: 0, transition: { duration: 0.05 } } : backdropTransition.exit}
          />
          <motion.div
            ref={panelRef}
            className={styles.panel}
            data-glass-surface
            role="listbox"
            aria-label="Model selector"
            style={!isMobile ? { transformOrigin: desktopOrigin } : undefined}
            variants={isMobile ? mobilePanelVariants : panelVariants}
            initial="hidden"
            animate="visible"
            exit={dragClosingRef.current ? { opacity: 0, transition: { duration: 0.05 } } : 'exit'}
          >
            {/* Mobile Header with Drag Pill and Title */}
            {isMobile && (
              <div ref={mobileHeaderRef} className={styles.mobileHeader}>
                <div className={styles.mobileDragHandle} aria-hidden="true" />
                <div className={styles.mobileTitleRow}>
                  <span className={styles.mobileTitle}>Select Model</span>
                  <button
                    type="button"
                    className={`${styles.mobileCloseBtn} t-tap`}
                    onClick={onClose}
                    aria-label="Close model selector"
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            )}

            {/* Search Input Bar — Apple Spotlight style */}
            <div className={styles.searchWrapper}>
              <div className={styles.searchInner}>
                <Search size={14} className={styles.searchIcon} aria-hidden="true" />
                <input
                  ref={searchRef}
                  className={styles.searchInput}
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search models, providers, features…"
                  aria-label="Search models"
                />
                <span className={styles.searchKbdHint} aria-hidden="true">ESC</span>
                {search && (
                  <button
                    type="button"
                    className={styles.searchClearBtn}
                    onClick={() => {
                      setSearch('');
                      searchRef.current?.focus();
                    }}
                    aria-label="Clear search"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>

            {/* Provider Filter Chips Bar — Apple Capsule Bar */}
            <div className={styles.chipsContainer}>
              <div className={styles.providerChipsBar}>
                {providerFilterOptions.map((opt) => {
                  const isActive = selectedProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`${styles.providerChip} ${isActive ? styles.activeProviderChip : ''}`}
                      onClick={() => {
                        setSelectedProvider(opt.id);
                        setHighlightedIndex(0);
                      }}
                    >
                      {opt.id === 'all' && <Sparkles size={11} />}
                      {opt.id === 'favorites' && (
                        <Star size={11} fill={isActive ? 'currentColor' : 'none'} />
                      )}
                      {'providerId' in opt && opt.providerId && (
                        <span className={styles.chipIconWrapper}>
                          <ProviderIcon providerId={opt.providerId as ProviderId} size={11} />
                        </span>
                      )}
                      <span>{opt.label}</span>
                      <span className={styles.chipCount}>{opt.count}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Scrollable Model List */}
            <div className={styles.list}>
              {visibleModelList.length === 0 && (
                <motion.div
                  className={styles.emptyState}
                  initial={{ opacity: 0, scale: 0.97 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ duration: 0.2, ease: EASE_OUT }}
                >
                  <div className={styles.emptyIconCircle}>
                    <Search size={20} />
                  </div>
                  <div className={styles.emptyTitle}>No Matching Models</div>
                  <div className={styles.emptySubtitle}>
                    {search ? `No models found matching "${search}".` : 'No models available for the selected filter.'}
                  </div>
                  <div className={styles.emptySuggestions}>
                    {search && (
                      <button
                        type="button"
                        className={styles.suggestionChip}
                        onClick={() => setSearch('')}
                      >
                        Clear search
                      </button>
                    )}
                    {selectedProvider !== 'all' && (
                      <button
                        type="button"
                        className={styles.suggestionChip}
                        onClick={() => setSelectedProvider('all')}
                      >
                        Show all models
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.suggestionChip}
                      onClick={() => {
                        setSelectedProvider('all');
                        setSearch('thinking');
                      }}
                    >
                      <Brain size={10} />
                      Thinking models
                    </button>
                    <button
                      type="button"
                      className={styles.suggestionChip}
                      onClick={() => {
                        setSelectedProvider('all');
                        setSearch('gemini');
                      }}
                    >
                      <Sparkles size={10} />
                      Free tier
                    </button>
                  </div>
                </motion.div>
              )}

              {Array.from(currentGrouped.entries()).map(([providerId, models]) => {
                const meta = PROVIDER_META[providerId];
                const hasKey = providerHasKey.has(providerId);
                const isFreeProvider = providerId === 'google' || providerId === 'ollama';

                return (
                  <div key={providerId} className={styles.providerGroup}>
                    <div className={styles.providerHeaderRow}>
                      <div className={styles.providerHeaderLeft}>
                        <div
                          className={styles.providerBadge}
                          style={{
                            background: meta ? `color-mix(in srgb, var(${meta.colorVar}) 12%, transparent)` : 'var(--overlay-2)',
                            borderColor: meta ? `color-mix(in srgb, var(${meta.colorVar}) 25%, transparent)` : 'var(--overlay-3)',
                          }}
                        >
                          <ProviderIcon providerId={providerId} size={13} />
                        </div>
                        <span className={styles.providerTitle}>{meta?.displayName ?? providerId}</span>
                        <span className={styles.modelCountBadge}>
                          {models.length} {models.length === 1 ? 'model' : 'models'}
                        </span>
                      </div>

                      <div className={styles.providerHeaderRight}>
                        {hasKey ? (
                          <span className={styles.statusPillActive} title="API key configured">
                            <Check size={10} strokeWidth={2.5} />
                            <span>Ready</span>
                          </span>
                        ) : providerId === 'google' && serverGeminiConfigured ? (
                          <span className={styles.statusPillActive} title="Google AI Studio free tier active">
                            <Sparkles size={10} />
                            <span>AI Studio Ready</span>
                          </span>
                        ) : isFreeProvider ? (
                          <span className={styles.statusPillFree} title="Free tier available">
                            <Sparkles size={10} />
                            <span>Free Tier</span>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className={styles.statusPillMissing}
                            onClick={(e) => {
                              e.stopPropagation();
                              onClose();
                              navigate(`/settings?tab=api-keys&provider=${providerId}`);
                            }}
                            title="Configure API key in Settings > API Keys"
                          >
                            <Key size={10} />
                            <span>Set Key</span>
                            <ArrowRight size={10} />
                          </button>
                        )}
                      </div>
                    </div>

                    {models.map((model) => {
                      const isFav = favorites.includes(model.id);
                      const isSelected = model.id === selectedModelId;
                      const isGoogleFree = model.providerId === 'google' && model.isFreeTier === true;
                      const globalIndex = visibleModelList.findIndex((m) => m.id === model.id);
                      const isHighlighted = globalIndex === highlightedIndex;

                      return (
                        <div
                          key={model.id}
                          id={`model-opt-${model.id}`}
                          className={styles.modelItem}
                          data-selected={isSelected}
                          data-highlighted={isHighlighted}
                          onClick={() => handleSelect(model.id)}
                          onMouseEnter={() => setHighlightedIndex(globalIndex)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelect(model.id);
                            }
                          }}
                          role="option"
                          tabIndex={0}
                          aria-selected={isSelected}
                        >
                          <div className={styles.modelInfo}>
                            <div className={styles.modelNameRow}>
                              <ProviderIcon providerId={model.providerId} family={model.family} size={15} />
                              <span className={styles.modelDisplayName}>{model.displayName}</span>
                              {isSelected && (
                                <span className={styles.activeTag}>
                                  <Check size={10} />
                                  <span>Active</span>
                                </span>
                              )}
                            </div>

                            <div className={styles.modelMetaRow}>
                              <span className={styles.ctxBadge}>{formatContext(model.contextWindow)}</span>
                              {model.isFreeTier || isGoogleFree ? (
                                <span className={styles.freeBadge}>
                                  {isGoogleFree ? 'Free (AI Studio)' : 'Free Tier'}
                                </span>
                              ) : (
                                <span className={styles.pricingBadge}>
                                  ${model.pricing.inputPerMillionTokens}/M in
                                </span>
                              )}

                              {model.capabilities.supportsThinking && (
                                <span className={styles.capPill} title="Reasoning / Thinking model">
                                  <Brain size={10} />
                                  <span>Thinking</span>
                                </span>
                              )}
                              {model.capabilities.supportsVision && (
                                <span className={styles.capPill} title="Vision & Multimodal input">
                                  <Eye size={10} />
                                  <span>Vision</span>
                                </span>
                              )}
                              {model.capabilities.supportsToolUse && (
                                <span className={styles.capPill} title="Function & Tool Calling">
                                  <Wrench size={10} />
                                  <span>Tools</span>
                                </span>
                              )}
                              {model.capabilities.supportsWebSearch && (
                                <span className={styles.capPill} title="Web Search Grounding">
                                  <Globe size={10} />
                                  <span>Search</span>
                                </span>
                              )}
                            </div>
                          </div>

                          <button
                            type="button"
                            className={`${styles.favBtn} ${isFav ? styles.favBtnActive : ''}`}
                            onClick={(e) => toggleFavorite(e, model.id)}
                            title={isFav ? 'Remove from favorites' : 'Add to favorites'}
                            aria-label={isFav ? 'Remove from favorites' : 'Add to favorites'}
                          >
                            <Star size={13} fill={isFav ? 'currentColor' : 'none'} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {/* Legacy Models Accordion */}
              {legacyGrouped.size > 0 && (
                <div className={styles.legacySection}>
                  <button
                    className={styles.legacyToggle}
                    onClick={() => setShowLegacy(!showLegacy)}
                    type="button"
                    aria-expanded={showLegacy}
                  >
                    <svg
                      className={styles.chevron}
                      data-open={showLegacy}
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      xmlns="http://www.w3.org/2000/svg"
                    >
                      <path
                        d="M3 4.5L6 7.5L9 4.5"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>Legacy Models</span>
                    <span className={styles.legacyCount}>({legacyModels.length})</span>
                  </button>

                  <div
                    className="t-disclosure"
                    data-open={showLegacy}
                    {...(!showLegacy ? { inert: '' } : {})}
                  >
                    <div className="t-disclosure-inner">
                      {Array.from(legacyGrouped.entries()).map(([providerId, models]) => {
                          const meta = PROVIDER_META[providerId];
                          const hasKey = providerHasKey.has(providerId);
                          const isFreeProvider = providerId === 'google' || providerId === 'ollama';

                          return (
                            <div key={providerId} className={styles.providerGroup}>
                              <div className={styles.providerHeaderRow}>
                                <div className={styles.providerHeaderLeft}>
                                  <div
                                    className={styles.providerBadge}
                                    style={{
                                      background: meta ? `color-mix(in srgb, var(${meta.colorVar}) 12%, transparent)` : 'var(--overlay-2)',
                                      borderColor: meta ? `color-mix(in srgb, var(${meta.colorVar}) 25%, transparent)` : 'var(--overlay-3)',
                                    }}
                                  >
                                    <ProviderIcon providerId={providerId} size={13} />
                                  </div>
                                  <span className={styles.providerTitle}>{meta?.displayName ?? providerId}</span>
                                  <span className={styles.modelCountBadge}>
                                    {models.length} {models.length === 1 ? 'model' : 'models'}
                                  </span>
                                </div>

                                <div className={styles.providerHeaderRight}>
                                  {hasKey ? (
                                    <span className={styles.statusPillActive} title="API key configured">
                                      <Check size={10} strokeWidth={2.5} />
                                      <span>Ready</span>
                                    </span>
                                  ) : providerId === 'google' && serverGeminiConfigured ? (
                                    <span className={styles.statusPillActive} title="Google AI Studio free tier active">
                                      <Sparkles size={10} />
                                      <span>AI Studio Ready</span>
                                    </span>
                                  ) : isFreeProvider ? (
                                    <span className={styles.statusPillFree} title="Free tier available">
                                      <Sparkles size={10} />
                                      <span>Free Tier</span>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className={styles.statusPillMissing}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onClose();
                                        navigate(`/settings?tab=api-keys&provider=${providerId}`);
                                      }}
                                      title="Configure API key in Settings > API Keys"
                                    >
                                      <Key size={10} />
                                      <span>Set Key</span>
                                      <ArrowRight size={10} />
                                    </button>
                                  )}
                                </div>
                              </div>

                              {models.map((model) => {
                                const isSelected = model.id === selectedModelId;
                                const isGoogleFree = model.providerId === 'google' && model.isFreeTier === true;
                                const globalIndex = visibleModelList.findIndex((m) => m.id === model.id);
                                const isHighlighted = globalIndex === highlightedIndex;

                                return (
                                  <div
                                    key={model.id}
                                    id={`model-opt-${model.id}`}
                                    className={styles.modelItem}
                                    data-selected={isSelected}
                                    data-highlighted={isHighlighted}
                                    onClick={() => handleSelect(model.id)}
                                    onMouseEnter={() => setHighlightedIndex(globalIndex)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        handleSelect(model.id);
                                      }
                                    }}
                                    role="option"
                                    tabIndex={0}
                                    aria-selected={isSelected}
                                  >
                                    <div className={styles.modelInfo}>
                                      <div className={styles.modelNameRow}>
                                        <ProviderIcon providerId={model.providerId} family={model.family} size={15} />
                                        <span className={styles.modelDisplayName}>{model.displayName}</span>
                                        {isSelected && (
                                          <span className={styles.activeTag}>
                                            <Check size={10} />
                                            <span>Active</span>
                                          </span>
                                        )}
                                      </div>

                                      <div className={styles.modelMetaRow}>
                                        <span className={styles.ctxBadge}>{formatContext(model.contextWindow)}</span>
                                        {model.isFreeTier || isGoogleFree ? (
                                          <span className={styles.freeBadge}>
                                            {isGoogleFree ? 'Free (AI Studio)' : 'Free Tier'}
                                          </span>
                                        ) : (
                                          <span className={styles.pricingBadge}>
                                            ${model.pricing.inputPerMillionTokens}/M in
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Panel Footer — Apple Inspector Style */}
            <div className={styles.panelFooter}>
              <div className={styles.footerActiveModel}>
                <div className={styles.footerBadge}>
                  <ProviderIcon providerId={activeModel?.providerId ?? 'google'} family={activeModel?.family} size={12} />
                </div>
                <span className={styles.footerLabel}>Active:</span>
                <span className={styles.footerModelName}>
                  {activeModel?.displayName ?? selectedModelId}
                </span>
                {activeModel && (
                  <span className={`${styles.ctxBadge} ${styles.footerCtx}`} style={{ padding: '1px 5px', fontSize: '9.5px' }}>
                    {formatContext(activeModel.contextWindow)}
                  </span>
                )}
              </div>

              <div className={styles.footerKbdGroup}>
                <span className={styles.footerKbd}>↑↓</span>
                <span>navigate</span>
                <span className={styles.footerKbd}>↵</span>
                <span>select</span>
                <span className={styles.footerKbd}>esc</span>
                <span>close</span>
              </div>

              <button
                type="button"
                className={styles.manageKeysBtn}
                onPointerEnter={preloadSettingsPage}
                onFocus={preloadSettingsPage}
                onClick={() => {
                  onClose();
                  navigate('/settings?tab=api-keys');
                }}
                title="Manage API Keys in Settings > API Keys"
              >
                <Key size={11} />
                <span>API Keys</span>
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
