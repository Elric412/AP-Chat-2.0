import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertCircle,
  ArrowUpDown,
  ChevronRight,
  FileText,
  Layers,
  Palette,
  PauseCircle,
  Pin,
  Radio,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { SegmentedTabs } from '../workspace/SegmentedTabs';
import { DesignSystemDetail } from './DesignSystemDetail';
import { useMediaQuery } from '../../hooks/use-media-query';
import { useAppStore } from '../../store';
import { EASE_OUT, getAnimSpeedProfile } from '../../lib/motion';
import { showToast } from '../../lib/toasts';
import type {
  DesignSystem,
  DesignSystemSettings,
  DesignSystemSummary,
} from '../../types/design-systems';
import {
  listBundledDesignSystems,
  loadBundledDesignSystem,
  loadBundledDesignSystemRaw,
} from '../../design-systems/browser-repository';
import {
  loadDesignSystemSettings,
  saveDesignSystemSettings,
  subscribeDesignSystemSettings,
} from '../../design-systems/settings-repo';
import {
  formatTokenCount,
  getDistinctiveTags,
  getSourceStem,
  getTotalEstimatedTokens,
} from '../../design-systems/specimen';
import styles from './DesignSystemsWorkspace.module.css';

type StatusFilter = 'all' | 'enabled' | 'disabled';
type FacetFilter =
  | 'all'
  | 'preferred'
  | 'motion'
  | 'dark-mode'
  | 'light-mode'
  | 'accessibility'
  | 'declared'
  | 'minimal';
type SortOption = 'name' | 'sections' | 'tokens' | 'enabled';

interface CatalogRowMeta {
  ds: DesignSystemSummary;
  stem: string;
  totalTokens: number;
  distinctiveTags: string[];
  searchable: string;
}

function matchesQuery(searchable: string, query: string): boolean {
  if (!query) return true;
  const tokens = query.split(/\s+/).filter(Boolean);
  return tokens.every((token) => searchable.includes(token));
}

function matchesFacet(
  ds: DesignSystemSummary,
  facet: FacetFilter,
  settings: DesignSystemSettings,
): boolean {
  if (facet === 'all') return true;
  if (facet === 'preferred') {
    return settings.pinnedId === ds.id || settings.projectDefaultId === ds.id;
  }
  if (facet === 'declared') return ds.metadataQuality === 'declared';
  if (facet === 'minimal') return ds.metadataQuality === 'minimal';
  return ds.tags.includes(facet);
}

interface DesignSystemRowProps {
  item: CatalogRowMeta;
  selected: boolean;
  enabled: boolean;
  pinned: boolean;
  isProjectDefault: boolean;
  onSelect: (id: string) => void;
  onPin: (id: string) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  registerRef: (id: string, el: HTMLButtonElement | null) => void;
}

const DesignSystemRow = memo(function DesignSystemRow({
  item,
  selected,
  enabled,
  pinned,
  isProjectDefault,
  onSelect,
  onPin,
  onToggleEnabled,
  registerRef,
}: DesignSystemRowProps) {
  const { ds, stem, totalTokens, distinctiveTags } = item;
  const showStem = stem.toLowerCase() !== ds.name.toLowerCase();
  const isDeclared = ds.metadataQuality === 'declared';

  return (
    <div
      role="listitem"
      className={styles.entry}
      data-selected={selected}
      data-disabled={!enabled}
      data-pinned={pinned}
    >
      <button
        ref={(el) => registerRef(ds.id, el)}
        type="button"
        className={styles.entryMain}
        onClick={() => onSelect(ds.id)}
        aria-pressed={selected}
        aria-label={`Inspect ${ds.name} design system`}
      >
        <span className={styles.specMark} aria-hidden="true">
          {pinned ? (
            <Pin size={14} />
          ) : isDeclared ? (
            <Layers size={14} />
          ) : (
            <FileText size={14} />
          )}
        </span>

        <span className={styles.entryBody}>
          <span className={styles.entryTitleRow}>
            <span className={styles.entryName}>{ds.name}</span>
            {showStem && <span className={styles.entryStem}>{stem}</span>}
            {pinned && <span className={styles.entryFlag}>Preferred</span>}
            {!pinned && isProjectDefault && (
              <span className={styles.entryFlag} data-kind="default">
                Project default
              </span>
            )}
            {!enabled && (
              <span className={styles.entryFlag} data-kind="disabled">
                Disabled
              </span>
            )}
          </span>

          <p className={styles.entryDesc}>{ds.description}</p>

          <span className={styles.entryMeta}>
            <span>{ds.sectionOutline.length} sections</span>
            <span className={styles.metaDot} aria-hidden="true">·</span>
            <span>~{formatTokenCount(totalTokens)} tokens</span>
            <span className={styles.metaDot} aria-hidden="true">·</span>
            <span>{isDeclared ? 'Token spec' : 'Markdown'}</span>
            {distinctiveTags.slice(0, 2).map((tag) => (
              <span key={tag} className={styles.entryMetaTag}>
                <span className={styles.metaDot} aria-hidden="true">·</span>{' '}
                {tag}
              </span>
            ))}
          </span>
        </span>
      </button>

      <div className={styles.entryActions}>
        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.pinBtn}
            data-on={pinned}
            onClick={() => onPin(ds.id)}
            aria-pressed={pinned}
            aria-label={pinned ? `Unpin ${ds.name}` : `Pin ${ds.name} as preferred`}
            title={pinned ? 'Unpin preferred' : 'Pin as preferred'}
          >
            <Pin size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            className={styles.switch}
            onClick={() => onToggleEnabled(ds.id, !enabled)}
            aria-label={enabled ? `Disable ${ds.name}` : `Enable ${ds.name}`}
            title={enabled ? `Disable ${ds.name}` : `Enable ${ds.name}`}
          >
            <span className={styles.switchThumb} aria-hidden="true" />
          </button>
        </div>

        <span className={styles.inspectHint} aria-hidden="true">
          <span>Inspect</span>
          <ChevronRight size={11} />
        </span>
      </div>
    </div>
  );
});

export function DesignSystemsWorkspace(): JSX.Element {
  const all = useMemo(() => listBundledDesignSystems(), []);
  const catalogMeta = useMemo<CatalogRowMeta[]>(
    () =>
      all.map((ds) => {
        const stem = getSourceStem(ds.sourcePath);
        return {
          ds,
          stem,
          totalTokens: getTotalEstimatedTokens(ds),
          distinctiveTags: getDistinctiveTags(ds, 3),
          searchable: [
            ds.name,
            ds.brandName ?? '',
            ds.id,
            stem,
            ds.description,
            ds.category ?? '',
            ...ds.tags,
            ...ds.aliases,
          ]
            .join(' ')
            .toLowerCase(),
        };
      }),
    [all],
  );
  const metaById = useMemo(
    () => new Map(catalogMeta.map((item) => [item.ds.id, item])),
    [catalogMeta],
  );

  const [settings, setSettings] = useState<DesignSystemSettings>(() => loadDesignSystemSettings());
  const [persistError, setPersistError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [facet, setFacet] = useState<FacetFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('name');
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const selectedIdParam = searchParams.get('system');
  const selectedId = selectedIdParam && metaById.has(selectedIdParam) ? selectedIdParam : null;

  const [selectedDetail, setSelectedDetail] = useState<DesignSystem | null>(null);
  const [selectedRaw, setSelectedRaw] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pushedHistoryRef = useRef(false);
  const lastSelectedIdRef = useRef<string | null>(null);

  const isCompactLayout = useMediaQuery('(max-width: 1023px)');
  const reduced = useReducedMotion();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const motionProfile = getAnimSpeedProfile(animSpeed);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';

  useEffect(() => {
    return subscribeDesignSystemSettings(() => {
      setSettings(loadDesignSystemSettings());
    });
  }, []);

  const registerRowRef = useCallback((id: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(id, el);
    else rowRefs.current.delete(id);
  }, []);

  const commitSettings = useCallback(
    (updater: (current: DesignSystemSettings) => DesignSystemSettings, toastMessage?: string) => {
      setSettings((current) => {
        const next = updater(current);
        const res = saveDesignSystemSettings(next);
        if (!res.ok) {
          const message = res.error ?? 'Could not persist design-system changes.';
          setPersistError(message);
          showToast(message);
          return current;
        }
        setPersistError(null);
        if (toastMessage) showToast(toastMessage);
        return next;
      });
    },
    [],
  );

  const handleModeChange = useCallback(
    (mode: 'auto' | 'off') => {
      commitSettings((current) => ({ ...current, mode }));
    },
    [commitSettings],
  );

  const handleToggleEnabled = useCallback(
    (id: string, enabled: boolean) => {
      commitSettings((current) => {
        const disabled = new Set(current.disabledIds);
        if (enabled) disabled.delete(id);
        else disabled.add(id);
        return { ...current, disabledIds: [...disabled] };
      });
    },
    [commitSettings],
  );

  const handlePin = useCallback(
    (id: string) => {
      const itemName = metaById.get(id)?.ds.name ?? id;
      const willPin = settings.pinnedId !== id;
      commitSettings(
        (current) => ({
          ...current,
          pinnedId: current.pinnedId === id ? null : id,
        }),
        willPin ? `${itemName} pinned as preferred design system.` : 'Preferred design system cleared.',
      );
    },
    [commitSettings, metaById, settings.pinnedId],
  );

  const handleToggleProjectDefault = useCallback(
    (id: string) => {
      const itemName = metaById.get(id)?.ds.name ?? id;
      const willSet = settings.projectDefaultId !== id;
      commitSettings(
        (current) => ({
          ...current,
          projectDefaultId: current.projectDefaultId === id ? null : id,
        }),
        willSet ? `${itemName} set as project default.` : 'Project default cleared.',
      );
    },
    [commitSettings, metaById, settings.projectDefaultId],
  );

  const selectSystem = useCallback(
    (id: string) => {
      if (selectedId === id) {
        if (pushedHistoryRef.current) {
          pushedHistoryRef.current = false;
          navigate(-1);
        } else {
          setSearchParams(
            (prev) => {
              const next = new URLSearchParams(prev);
              next.delete('system');
              return next;
            },
            { replace: true },
          );
        }
        return;
      }
      const replacingExisting = Boolean(selectedId);
      lastSelectedIdRef.current = id;
      if (!replacingExisting) {
        pushedHistoryRef.current = true;
      }
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('system', id);
          return next;
        },
        { replace: replacingExisting },
      );
    },
    [navigate, selectedId, setSearchParams],
  );

  const closeDetail = useCallback(() => {
    const restoreId = lastSelectedIdRef.current ?? selectedId;
    if (pushedHistoryRef.current) {
      pushedHistoryRef.current = false;
      navigate(-1);
    } else {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('system');
          return next;
        },
        { replace: true },
      );
    }
    if (restoreId) {
      requestAnimationFrame(() => {
        rowRefs.current.get(restoreId)?.focus({ preventScroll: true });
      });
    }
  }, [navigate, selectedId, setSearchParams]);

  useEffect(() => {
    if (!selectedId) {
      pushedHistoryRef.current = false;
    }
  }, [selectedId]);

  // Focus search on '/' only when not typing in an editable element.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setSelectedDetail(null);
      setSelectedRaw(null);
      setLoadError(null);
      return;
    }
    lastSelectedIdRef.current = selectedId;
    let cancelled = false;
    setLoadingDetail(true);
    setLoadError(null);

    void Promise.all([loadBundledDesignSystem(selectedId), loadBundledDesignSystemRaw(selectedId)])
      .then(([ds, raw]) => {
        if (cancelled) return;
        if (!ds) {
          setLoadError('This document could not be parsed. Its source Markdown may be malformed.');
          setSelectedDetail(null);
          setSelectedRaw(raw);
          return;
        }
        setSelectedDetail(ds);
        setSelectedRaw(raw);
      })
      .catch(() => {
        if (!cancelled) setLoadError('Could not load this design specification.');
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const disabledSet = useMemo(() => new Set(settings.disabledIds), [settings.disabledIds]);
  const enabledCount = all.length - disabledSet.size;

  const facetOptions = useMemo(() => {
    const hasPreferred = Boolean(settings.pinnedId || settings.projectDefaultId);
    const items: Array<{ id: FacetFilter; label: string }> = [{ id: 'all', label: 'All specs' }];
    if (hasPreferred) items.push({ id: 'preferred', label: 'Pinned / Default' });
    items.push(
      { id: 'dark-mode', label: 'Dark mode' },
      { id: 'light-mode', label: 'Light mode' },
      { id: 'motion', label: 'Motion' },
      { id: 'accessibility', label: 'Accessibility' },
      { id: 'declared', label: 'Token spec' },
      { id: 'minimal', label: 'Markdown only' },
    );
    return items;
  }, [settings.pinnedId, settings.projectDefaultId]);

  // Reset facet to 'all' if user clears the only pinned/projectDefault system while filtering on it
  useEffect(() => {
    if (facet === 'preferred' && !settings.pinnedId && !settings.projectDefaultId) {
      setFacet('all');
    }
  }, [facet, settings.pinnedId, settings.projectDefaultId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = catalogMeta.filter((item) => {
      const enabled = !disabledSet.has(item.ds.id);
      if (statusFilter === 'enabled' && !enabled) return false;
      if (statusFilter === 'disabled' && enabled) return false;
      if (!matchesFacet(item.ds, facet, settings)) return false;
      return matchesQuery(item.searchable, q);
    });

    if (sortBy === 'name') {
      return list.toSorted((a, b) => a.ds.name.localeCompare(b.ds.name));
    }
    if (sortBy === 'sections') {
      return list.toSorted(
        (a, b) => b.ds.sectionOutline.length - a.ds.sectionOutline.length || a.ds.name.localeCompare(b.ds.name),
      );
    }
    if (sortBy === 'tokens') {
      return list.toSorted(
        (a, b) => b.totalTokens - a.totalTokens || a.ds.name.localeCompare(b.ds.name),
      );
    }
    return list.toSorted((a, b) => {
      const aEnabled = !disabledSet.has(a.ds.id) ? 0 : 1;
      const bEnabled = !disabledSet.has(b.ds.id) ? 0 : 1;
      return aEnabled - bEnabled || a.ds.name.localeCompare(b.ds.name);
    });
  }, [catalogMeta, disabledSet, facet, query, settings, sortBy, statusFilter]);

  const hasActiveFilters = query.trim().length > 0 || statusFilter !== 'all' || facet !== 'all';

  const resetFilters = useCallback(() => {
    setQuery('');
    setStatusFilter('all');
    setFacet('all');
    searchInputRef.current?.focus();
  }, []);

  const pinnedItem = settings.pinnedId ? metaById.get(settings.pinnedId)?.ds : undefined;
  const projectDefaultItem = settings.projectDefaultId
    ? metaById.get(settings.projectDefaultId)?.ds
    : undefined;

  const selectedSummary = selectedId ? metaById.get(selectedId)?.ds ?? null : null;

  const entryTransition = isInstant
    ? { duration: 0.001 }
    : { duration: Math.min(0.22, motionProfile.enterMs / 1000), ease: EASE_OUT };

  return (
    <div className={styles.root}>
      <motion.section
        className={styles.libraryBand}
        aria-label="Design Systems library overview and routing mode"
        initial={isInstant ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={entryTransition}
      >
        <div className={styles.bandTop}>
          <div className={styles.introBlock}>
            <div className={styles.introTitleRow}>
              <h2 className={styles.introTitle}>Design System Library</h2>
              <span className={styles.introStats}>
                {enabledCount} of {all.length} enabled
                {settings.pinnedId ? ' · 1 pinned' : ''}
              </span>
            </div>
            <p className={styles.introDesc}>
              Reusable design languages and <code>DESIGN.md</code> references consulted by AP-Chat during interface tasks.
            </p>
          </div>

          <div className={styles.modePanel}>
            <div className={styles.modeHeader}>
              <span
                className={styles.modeStatus}
                data-mode={settings.mode}
                aria-live="polite"
              >
                {settings.mode === 'auto' ? (
                  <>
                    <Radio size={13} aria-hidden="true" />
                    <span>Operational</span>
                  </>
                ) : (
                  <>
                    <PauseCircle size={13} aria-hidden="true" />
                    <span>Paused</span>
                  </>
                )}
              </span>

              <SegmentedTabs
                tabs={[
                  { id: 'auto', label: 'Automatic' },
                  { id: 'off', label: 'Off' },
                ]}
                value={settings.mode}
                onChange={handleModeChange}
                layoutId="design-system-mode"
                size="compact"
                ariaLabel="Design-system routing mode"
              />
            </div>
          </div>
        </div>

        <div className={styles.modeFoot}>
          <div className={styles.modeExplainSlot} aria-live="polite">
            <span className={styles.modeExplainLayer} data-active={settings.mode === 'auto'}>
              Matches explicit brand references in prompts and applies your preferred fallback on general UI tasks.
            </span>
            <span className={styles.modeExplainLayer} data-active={settings.mode === 'off'}>
              Routing is Off — design-system context is bypassed for all prompts until switched back to Automatic.
            </span>
          </div>

          {(pinnedItem || projectDefaultItem) && (
            <div className={styles.defaultsSummary}>
              {pinnedItem && (
                <span className={styles.actionRow}>
                  <Pin size={11} aria-hidden="true" />
                  <span>Preferred:</span>
                  <button
                    type="button"
                    className={styles.defaultLink}
                    onClick={() => selectSystem(pinnedItem.id)}
                  >
                    {pinnedItem.name}
                  </button>
                  <button
                    type="button"
                    className={styles.clearInlineBtn}
                    onClick={() => commitSettings((c) => ({ ...c, pinnedId: null }), 'Preferred design system cleared.')}
                    aria-label={`Clear preferred design system (${pinnedItem.name})`}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              )}
              {projectDefaultItem && projectDefaultItem.id !== pinnedItem?.id && (
                <span className={styles.actionRow}>
                  <span>Project default:</span>
                  <button
                    type="button"
                    className={styles.defaultLink}
                    onClick={() => selectSystem(projectDefaultItem.id)}
                  >
                    {projectDefaultItem.name}
                  </button>
                  <button
                    type="button"
                    className={styles.clearInlineBtn}
                    onClick={() =>
                      commitSettings((c) => ({ ...c, projectDefaultId: null }), 'Project default cleared.')
                    }
                    aria-label={`Clear project default (${projectDefaultItem.name})`}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              )}
            </div>
          )}
        </div>
      </motion.section>

      {persistError && (
        <div className={styles.persistenceAlert} role="alert">
          <div className={styles.persistenceAlertLeft}>
            <AlertCircle size={15} aria-hidden="true" />
            <span>{persistError}</span>
          </div>
          <button
            type="button"
            className={styles.clearInlineBtn}
            onClick={() => setPersistError(null)}
            aria-label="Dismiss storage error"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      {all.length === 0 ? (
        <div className={styles.emptyStage}>
          <Palette size={22} aria-hidden="true" />
          <h3>No design systems found</h3>
          <p>
            The bundled library is empty. Add a <code>DESIGN.md</code> document under{' '}
            <code>src/assets/design-system-library</code> and regenerate the manifest.
          </p>
        </div>
      ) : (
        <>
          <motion.section
            className={styles.toolbar}
            aria-label="Search and filter design systems"
            initial={isInstant ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={
              isInstant
                ? { duration: 0.001 }
                : { duration: Math.min(0.22, motionProfile.enterMs / 1000), delay: 0.03, ease: EASE_OUT }
            }
          >
            <div className={styles.toolbarPrimary}>
              <label className={styles.searchWrap}>
                <Search size={14} className={styles.searchIcon} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  className={styles.searchInput}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && query) {
                      e.stopPropagation();
                      setQuery('');
                    }
                  }}
                  placeholder="Search by name, alias, tag, or description… (/)"
                  aria-label="Search design systems"
                />
                {query && (
                  <button
                    type="button"
                    className={styles.clearSearch}
                    onClick={() => {
                      setQuery('');
                      searchInputRef.current?.focus();
                    }}
                    aria-label="Clear search"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </label>

              <div className={styles.toolbarControls}>
                <SegmentedTabs
                  tabs={[
                    { id: 'all', label: 'All' },
                    { id: 'enabled', label: 'Enabled' },
                    { id: 'disabled', label: 'Disabled' },
                  ]}
                  value={statusFilter}
                  onChange={setStatusFilter}
                  layoutId="design-system-status"
                  size="compact"
                  ariaLabel="Filter design systems by status"
                />

                <label className={styles.sortSelectWrap}>
                  <ArrowUpDown size={12} className={styles.sortIcon} aria-hidden="true" />
                  <select
                    className={styles.sortSelect}
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as SortOption)}
                    aria-label="Sort design systems"
                  >
                    <option value="name">Name A–Z</option>
                    <option value="sections">Most sections</option>
                    <option value="tokens">Token size</option>
                    <option value="enabled">Enabled first</option>
                  </select>
                </label>
              </div>
            </div>

            <div className={styles.toolbarSecondary}>
              <div className={styles.facetStrip} role="group" aria-label="Filter by specification attributes">
                {facetOptions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={styles.facetBtn}
                    data-active={facet === item.id}
                    onClick={() => setFacet(item.id)}
                    aria-pressed={facet === item.id}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <div className={styles.resultMeta}>
                <span className={styles.resultCount} aria-live="polite">
                  {filtered.length === all.length
                    ? `${all.length} systems`
                    : `${filtered.length} of ${all.length}`}
                </span>
                {hasActiveFilters && (
                  <button type="button" className={styles.resetBtn} onClick={resetFilters}>
                    Reset
                  </button>
                )}
              </div>
            </div>
          </motion.section>

          {settings.disabledIds.length === all.length && (
            <div className={styles.infoBanner}>
              <span className={styles.actionRow}>
                <ShieldCheck size={15} aria-hidden="true" />
                <span>
                  All design systems are disabled. Re-enable individual systems below, or keep direction with design skills only.
                </span>
              </span>
              <button
                type="button"
                className={styles.resetBtn}
                onClick={() => commitSettings((c) => ({ ...c, disabledIds: [] }), 'All design systems enabled.')}
              >
                Enable all
              </button>
            </div>
          )}

          <div
            className={styles.layout}
            data-has-selection={Boolean(selectedSummary && !isCompactLayout)}
          >
            <div className={styles.listColumn} data-mode={settings.mode}>
              {filtered.length === 0 ? (
                <div className={styles.emptyStage}>
                  <Search size={20} aria-hidden="true" />
                  <h3>No matching design systems</h3>
                  <p>
                    No entries matched your current search or filter criteria.
                  </p>
                  {hasActiveFilters && (
                    <button type="button" className={styles.emptyBtn} onClick={resetFilters}>
                      Reset all filters
                    </button>
                  )}
                </div>
              ) : (
                <div role="list" className={styles.collection} aria-label="Design systems">
                  {filtered.map((item) => (
                    <DesignSystemRow
                      key={item.ds.id}
                      item={item}
                      selected={selectedId === item.ds.id}
                      enabled={!disabledSet.has(item.ds.id)}
                      pinned={settings.pinnedId === item.ds.id}
                      isProjectDefault={settings.projectDefaultId === item.ds.id}
                      onSelect={selectSystem}
                      onPin={handlePin}
                      onToggleEnabled={handleToggleEnabled}
                      registerRef={registerRowRef}
                    />
                  ))}
                </div>
              )}
            </div>

            {!isCompactLayout && (
              <AnimatePresence mode="wait" initial={false}>
                {selectedSummary && (
                  <DesignSystemDetail
                    key={selectedSummary.id}
                    summary={selectedSummary}
                    detail={selectedDetail}
                    raw={selectedRaw}
                    loading={loadingDetail}
                    error={loadError}
                    settings={settings}
                    isSheet={false}
                    onClose={closeDetail}
                    onToggleEnabled={handleToggleEnabled}
                    onTogglePinned={handlePin}
                    onToggleProjectDefault={handleToggleProjectDefault}
                  />
                )}
              </AnimatePresence>
            )}
          </div>

          {isCompactLayout && selectedSummary && (
            <DesignSystemDetail
              key={`sheet-${selectedSummary.id}`}
              summary={selectedSummary}
              detail={selectedDetail}
              raw={selectedRaw}
              loading={loadingDetail}
              error={loadError}
              settings={settings}
              isSheet={true}
              onClose={closeDetail}
              onToggleEnabled={handleToggleEnabled}
              onTogglePinned={handlePin}
              onToggleProjectDefault={handleToggleProjectDefault}
            />
          )}
        </>
      )}
    </div>
  );
}

export default DesignSystemsWorkspace;
