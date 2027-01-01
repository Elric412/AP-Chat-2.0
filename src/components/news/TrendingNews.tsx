import { useState, useEffect, useRef, useCallback, useMemo, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Flame,
  RotateCw,
  ExternalLink,
  MessageSquarePlus,
  Microscope,
  SlidersHorizontal,
  X,
  Search,
  Check,
  AlertCircle,
  Radio,
  Sparkles,
  Plus,
  Link2,
} from 'lucide-react';
import { setComposerDraft } from '../../lib/composer-draft';
import { fetchClientTrendingNews } from '../../lib/client-trending-news';
import { getDecryptedKey } from '../../vault/vault-manager';
import { apiClient } from '../../lib/api-client';
import { useAppStore } from '../../store';
import { findModel } from '../../constants/model-registry';
import type { ProviderId } from '../../types/models';
import { EASE_OUT } from '../../lib/motion';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip';
import styles from './TrendingNews.module.css';

export interface TrendingHeadline {
  id: string;
  title: string;
  summary: string;
  source: string;
  url?: string;
  category: string;
  timeAgo: string;
  score?: number;
  commentsCount?: number;
  whyForYou?: string;
  personalizedFor?: string[];
}

interface TrendingNewsData {
  headlines: TrendingHeadline[];
  grounded: boolean;
  searchQueries: string[];
  fetchedAt: number;
  source: 'live-search-grounding' | 'live-feed' | 'ai-synthesized' | 'cache' | 'curated-fallback';
  provider?: string;
  model?: string;
  personalizedTopics?: string[];
}

interface NewsPreferencesState {
  topics: string[];
  customInterests: string[];
}

const CATEGORIES = ['All', 'For You', 'AI & ML', 'Software & Dev', 'Hardware & Chips', 'Cybersecurity', 'Cloud & Systems'];
const PRESET_INTERESTS = [
  'AI Agents',
  'LLMs & Reasoning',
  'Systems & Rust',
  'TypeScript & Web',
  'GPUs & Silicon',
  'Cybersecurity',
  'Open Source',
  'Databases',
];
const LOCAL_PREFS_KEY = 'freebuff_news_prefs_v1';

const TAB_SPRING = { type: 'spring' as const, stiffness: 540, damping: 38, mass: 0.72 };

function loadLocalPrefs(): NewsPreferencesState {
  try {
    const raw = localStorage.getItem(LOCAL_PREFS_KEY);
    if (!raw) return { topics: [], customInterests: [] };
    const parsed = JSON.parse(raw) as Partial<NewsPreferencesState>;
    return {
      topics: Array.isArray(parsed.topics) ? parsed.topics.map(String) : [],
      customInterests: Array.isArray(parsed.customInterests) ? parsed.customInterests.map(String) : [],
    };
  } catch {
    return { topics: [], customInterests: [] };
  }
}

function saveLocalPrefs(prefs: NewsPreferencesState): void {
  try {
    localStorage.setItem(LOCAL_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function formatUpdatedAgo(timestamp: number | undefined, now: number): string {
  if (!timestamp) return 'Live';
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 45) return 'Updated just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Updated ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  return `Updated ${diffHr}h ago`;
}

function sourceInitial(source: string): string {
  const clean = source.replace(/^www\./i, '').trim();
  const match = /[a-z0-9]/i.exec(clean);
  return match ? match[0].toUpperCase() : 'W';
}

function scoreRatio(score: number | undefined, maxScore: number): number {
  if (typeof score !== 'number' || score <= 0 || maxScore <= 0) return 0;
  return Math.max(0.14, Math.min(1, score / maxScore));
}

function WireSkeleton() {
  return (
    <div className={styles.skeletonWrap} aria-hidden="true">
      <div className={styles.skelLead}>
        <div className={styles.skelBar} data-size="meta" style={{ width: '34%' }} />
        <div className={`${styles.skelBar} ${styles.skelLeadTitle}`} style={{ width: '88%' }} />
        <div className={styles.skelSummaryGroup}>
          <div className={styles.skelBar} style={{ width: '96%' }} />
          <div className={styles.skelBar} style={{ width: '91%' }} />
          <div className={styles.skelBar} style={{ width: '58%' }} />
        </div>
        <div className={styles.skelBar} data-size="meta" style={{ width: '62%' }} />
        <div className={styles.skelActionRow}>
          <div className={styles.skelBar} data-size="action" style={{ width: '112px' }} />
          <div className={styles.skelBar} data-size="action" style={{ width: '104px' }} />
        </div>
      </div>
      {[0, 1, 2, 3].map((idx) => (
        <div key={idx} className={styles.skelRow}>
          <div className={styles.skelRank} />
          <div className={styles.skelRowBody}>
            <div className={styles.skelBar} data-size="meta" style={{ width: '30%' }} />
            <div className={`${styles.skelBar} ${styles.skelTitle}`} style={{ width: idx % 2 === 0 ? '86%' : '78%' }} />
            <div className={styles.skelRowSummary}>
              <div className={styles.skelBar} style={{ width: '94%' }} />
              <div className={styles.skelBar} style={{ width: idx % 2 === 0 ? '64%' : '72%' }} />
            </div>
            <div className={styles.skelBar} data-size="meta" style={{ width: '52%' }} />
            <div className={styles.skelActionRow}>
              <div className={styles.skelBar} data-size="action" style={{ width: '104px' }} />
              <div className={styles.skelBar} data-size="action" style={{ width: '88px' }} />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function TrendingNews({ defaultOpen = false }: { defaultOpen?: boolean } = {}): JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [data, setData] = useState<TrendingNewsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [tabDirection, setTabDirection] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [prefs, setPrefs] = useState<NewsPreferencesState>(() => loadLocalPrefs());
  const [interestInput, setInterestInput] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [origin, setOrigin] = useState('48px 0px');
  const [popoverCoords, setPopoverCoords] = useState<{ top: number; left: number; width: number } | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const setInteractionMode = useAppStore((s) => s.setInteractionMode);
  const activeModel = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const activeProvider = (activeModel?.providerId || 'google') as ProviderId;
  const prefersReducedMotion = useReducedMotion();

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hasDataRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  const allUserTopics = useMemo(
    () => [...new Set([...prefs.topics, ...prefs.customInterests])],
    [prefs],
  );

  useEffect(() => {
    let cancelled = false;
    fetch('/api/news/preferences', { headers: apiClient.getAuthHeaders() })
      .then((res) => (res.ok ? res.json() : null))
      .then((serverPrefs: { topics?: string[]; customInterests?: string[] } | null) => {
        if (cancelled || !serverPrefs) return;
        const mergedTopics = Array.isArray(serverPrefs.topics) ? serverPrefs.topics : [];
        const mergedCustom = Array.isArray(serverPrefs.customInterests) ? serverPrefs.customInterests : [];
        if (mergedTopics.length > 0 || mergedCustom.length > 0) {
          const next = { topics: mergedTopics, customInterests: mergedCustom };
          setPrefs(next);
          saveLocalPrefs(next);
        }
      })
      .catch(() => {
        // Static hosting or offline: keep localStorage prefs.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const persistPrefs = useCallback((next: NewsPreferencesState) => {
    setPrefs(next);
    saveLocalPrefs(next);
    fetch('/api/news/preferences', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...apiClient.getAuthHeaders(),
      },
      body: JSON.stringify(next),
    }).catch(() => {
      // Non-fatal in static hosting.
    });
  }, []);

  const fetchNews = useCallback(async (forceRefresh = false, topicOverride?: string[]) => {
    if (forceRefresh) {
      setRefreshing(true);
    } else if (!hasDataRef.current) {
      setLoading(true);
    }
    setError(null);

    try {
      const topicsToUse = topicOverride ?? allUserTopics;
      const params = new URLSearchParams();
      if (forceRefresh) params.set('refresh', 'true');
      if (activeProvider) params.set('provider', activeProvider);
      if (activeModel?.id) params.set('model', activeModel.id);
      if (topicsToUse.length > 0) params.set('topics', topicsToUse.join(','));
      if (memoryEnabled === false) params.set('memoryEnabled', 'false');

      const url = `/api/news/trending?${params.toString()}`;
      const [activeKey, googleKey] = await Promise.all([
        getDecryptedKey(activeProvider).catch(() => null),
        activeProvider === 'google' ? Promise.resolve(null) : getDecryptedKey('google').catch(() => null),
      ]);

      const headers: Record<string, string> = {
        ...apiClient.getAuthHeaders(),
        'x-provider': activeProvider,
        'x-model': activeModel?.id || '',
      };
      if (activeKey) headers['x-api-key'] = activeKey;
      if (googleKey) {
        headers['x-goog-api-key'] = googleKey;
      } else if (activeProvider === 'google' && activeKey) {
        headers['x-goog-api-key'] = activeKey;
      }

      const res = await fetch(url, { headers });
      if (!res.ok) {
        throw new Error(`Failed to fetch trending news (status ${res.status})`);
      }
      const json = (await res.json()) as TrendingNewsData;
      hasDataRef.current = true;
      setData(json);
      setNowTick(Date.now());
    } catch (err) {
      console.info('[TrendingNews] Notice:', err instanceof Error ? err.message : String(err));
      const fallback = await fetchClientTrendingNews().catch(() => null);
      if (fallback) {
        hasDataRef.current = true;
        setData(fallback);
        setError(null);
        setNowTick(Date.now());
      } else {
        setError(err instanceof Error ? err.message : 'Could not load live tech headlines.');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [activeProvider, activeModel, allUserTopics, memoryEnabled]);

  useEffect(() => {
    fetchNews(false);
  }, [fetchNews]);

  useEffect(() => {
    if (!open) return;
    setNowTick(Date.now());
    const refreshInterval = window.setInterval(() => {
      if (!document.hidden) fetchNews(false);
    }, 300_000);
    const clockInterval = window.setInterval(() => {
      if (!document.hidden) setNowTick(Date.now());
    }, 30_000);
    return () => {
      window.clearInterval(refreshInterval);
      window.clearInterval(clockInterval);
    };
  }, [open, fetchNews]);

  const updatePopoverPosition = useCallback(() => {
    if (!triggerRef.current || typeof window === 'undefined') return;
    const t = triggerRef.current.getBoundingClientRect();
    const panelWidth = Math.min(520, window.innerWidth - 24);
    const left = Math.max(12, Math.min(t.left, window.innerWidth - panelWidth - 12));
    const top = Math.min(t.bottom + 10, Math.max(12, window.innerHeight - 160));
    const originX = Math.max(24, Math.min(Math.round(t.left - left + t.width / 2), panelWidth - 24));
    setPopoverCoords({ top: Math.round(top), left: Math.round(left), width: Math.round(panelWidth) });
    setOrigin(`${originX}px -10px`);
  }, []);

  useEffect(() => {
    if (!open) return;
    updatePopoverPosition();
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current && !containerRef.current.contains(target)
        && (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (prefsOpen) {
          setPrefsOpen(false);
        } else {
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', updatePopoverPosition);
    window.addEventListener('scroll', updatePopoverPosition, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', updatePopoverPosition);
      window.removeEventListener('scroll', updatePopoverPosition, true);
    };
  }, [open, prefsOpen, updatePopoverPosition]);

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        updatePopoverPosition();
        setActiveIndex(-1);
      }
      return next;
    });
  };

  const handleSelectCategory = (cat: string) => {
    const prevIdx = CATEGORIES.indexOf(selectedCategory);
    const nextIdx = CATEGORIES.indexOf(cat);
    if (nextIdx !== prevIdx) {
      setTabDirection(nextIdx > prevIdx ? 1 : -1);
      setSelectedCategory(cat);
      setActiveIndex(-1);
    }
  };

  const togglePresetTopic = (topic: string) => {
    const exists = prefs.topics.some((t) => t.toLowerCase() === topic.toLowerCase());
    const nextTopics = exists
      ? prefs.topics.filter((t) => t.toLowerCase() !== topic.toLowerCase())
      : [...prefs.topics, topic];
    const next = { ...prefs, topics: nextTopics };
    persistPrefs(next);
    void fetchNews(true, [...new Set([...next.topics, ...next.customInterests])]);
  };

  const addCustomInterest = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = interestInput.trim();
    if (!trimmed) return;
    if (prefs.customInterests.some((t) => t.toLowerCase() === trimmed.toLowerCase())) {
      setInterestInput('');
      return;
    }
    const next = { ...prefs, customInterests: [...prefs.customInterests, trimmed] };
    persistPrefs(next);
    setInterestInput('');
    void fetchNews(true, [...new Set([...next.topics, ...next.customInterests])]);
  };

  const removeCustomInterest = (topic: string) => {
    const next = {
      ...prefs,
      customInterests: prefs.customInterests.filter((t) => t !== topic),
    };
    persistPrefs(next);
    void fetchNews(true, [...new Set([...next.topics, ...next.customInterests])]);
  };

  const handleDiscussInChat = useCallback((headline: TrendingHeadline, mode: 'chat' | 'research' = 'chat') => {
    const promptText = mode === 'research'
      ? `Investigate and verify this recent tech development: "${headline.title}" (${headline.source}).\nReference: ${headline.url || headline.source}\nSummary: ${headline.summary}\n\nGather primary sources, technical benchmarks, independent corroboration, and architecture implications.`
      : `Analyze this trending tech development: "${headline.title}" (${headline.source}).\nSource: ${headline.url || headline.source}\nContext: ${headline.summary}\n\nWhat are the key technical implications, architecture tradeoffs, and impact on engineers?`;

    if (mode === 'research') {
      setInteractionMode('research');
    }
    setComposerDraft(promptText);
    setOpen(false);
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('textarea')?.focus();
    }, 50);
  }, [setInteractionMode]);

  const handleCopyLink = useCallback((headline: TrendingHeadline) => {
    const target = headline.url || `${headline.title} (${headline.source})`;
    navigator.clipboard?.writeText(target).catch(() => {
      // Clipboard may be blocked in restricted iframes.
    });
    setCopiedId(headline.id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId(null);
      copyTimerRef.current = null;
    }, 1600);
  }, []);

  const headlines = useMemo(() => data?.headlines ?? [], [data?.headlines]);
  const searchQueries = data?.searchQueries || [];

  const filteredHeadlines = useMemo(() => {
    const byCategory = (() => {
      if (selectedCategory === 'All') return headlines;
      if (selectedCategory === 'For You') {
        const matched = headlines.filter((h) => Boolean(h.whyForYou) || (h.personalizedFor?.length ?? 0) > 0);
        return matched.length > 0 ? matched : headlines;
      }
      return headlines.filter((h) => h.category.toLowerCase().includes(selectedCategory.toLowerCase()));
    })();

    const q = searchQuery.trim().toLowerCase();
    if (!q) return byCategory;
    return byCategory.filter((h) =>
      h.title.toLowerCase().includes(q)
      || h.summary.toLowerCase().includes(q)
      || h.source.toLowerCase().includes(q)
      || h.category.toLowerCase().includes(q),
    );
  }, [headlines, selectedCategory, searchQuery]);

  const handlePanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === 'INPUT' && e.key !== 'ArrowDown' && e.key !== 'Escape') return;
    if (filteredHeadlines.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filteredHeadlines.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? filteredHeadlines.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeIndex >= 0 && tag !== 'BUTTON' && tag !== 'A') {
      e.preventDefault();
      const target = filteredHeadlines[activeIndex];
      if (target) handleDiscussInChat(target, 'chat');
    }
  };

  const modelDisplayName = activeModel?.displayName || activeProvider.toUpperCase();
  const topicCount = allUserTopics.length;
  const isLiveLoaded = data !== null && !error;
  const triggerTooltip = topicCount > 0
    ? `Live Tech Wire · ${topicCount} followed ${topicCount === 1 ? 'topic' : 'topics'}`
    : 'Live Tech Wire · Real-time tech updates';

  const showLeadStory = (selectedCategory === 'All' || selectedCategory === 'For You')
    && !searchQuery.trim()
    && filteredHeadlines.length > 0;
  const leadHeadline = showLeadStory ? filteredHeadlines[0] : null;
  const listHeadlines = showLeadStory ? filteredHeadlines.slice(1) : filteredHeadlines;

  const listKey = `${selectedCategory}:${searchQuery.trim().toLowerCase()}`;
  const enterOffset = prefersReducedMotion ? 0 : 12 * tabDirection;

  const maxScore = useMemo(
    () => headlines.reduce((max, h) => (typeof h.score === 'number' && h.score > max ? h.score : max), 0),
    [headlines],
  );

  const renderActions = (item: TrendingHeadline, emphasizePrimary: boolean) => {
    const isCopied = copiedId === item.id;
    const monogram = sourceInitial(item.source);
    return (
      <div className={styles.actionRow}>
        {item.url ? (
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer noopener"
            className={styles.sourceLink}
            title={`Read source on ${item.source}`}
          >
            <span className={styles.sourceMonogram} aria-hidden="true">{monogram}</span>
            <span className={styles.sourceLinkText}>{item.source}</span>
            <ExternalLink size={11} aria-hidden="true" />
          </a>
        ) : (
          <span className={styles.sourceLink}>
            <span className={styles.sourceMonogram} aria-hidden="true">{monogram}</span>
            <span className={styles.sourceLinkText}>{item.source}</span>
          </span>
        )}

        <div className={styles.actionCluster}>
          <button
            type="button"
            className={`${styles.actionBtn} ${isCopied ? styles.copyBtnDone : ''}`}
            onClick={() => handleCopyLink(item)}
            aria-label={isCopied ? 'Link copied' : `Copy link for ${item.title}`}
            title={isCopied ? 'Copied' : 'Copy link'}
          >
            <span className={styles.copySwap} aria-hidden="true">
              <span className={isCopied ? styles.copyHidden : styles.copyShown}>
                <Link2 size={12} />
              </span>
              <span className={isCopied ? styles.copyShown : styles.copyHidden}>
                <Check size={12} />
              </span>
            </span>
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={() => handleDiscussInChat(item, 'research')}
            title="Deep Research this story"
          >
            <Microscope size={12} aria-hidden="true" />
            <span>Research</span>
          </button>
          <button
            type="button"
            className={`${styles.actionBtn} ${emphasizePrimary ? styles.actionBtnPrimary : styles.actionBtnSecondary}`}
            onClick={() => handleDiscussInChat(item, 'chat')}
            title={`Discuss with ${modelDisplayName}`}
          >
            <MessageSquarePlus size={12} aria-hidden="true" />
            <span>Discuss</span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <TooltipProvider delayDuration={180}>
      <div className={styles.container} ref={containerRef}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              ref={triggerRef}
              type="button"
              className={styles.triggerBtn}
              data-active={open}
              onClick={toggleOpen}
              aria-expanded={open}
              aria-haspopup="dialog"
              aria-label={triggerTooltip}
            >
              <span className={styles.triggerIcon} aria-hidden="true">
                <Flame size={13} />
              </span>
              <span className={styles.triggerLabelFull}>Live Tech Wire</span>
              <span className={styles.triggerLabelCompact} aria-hidden="true">Wire</span>
              {topicCount > 0 && (
                <>
                  <span className={styles.triggerMetaSep} aria-hidden="true">·</span>
                  <span className={styles.triggerCount} aria-hidden="true">{topicCount}</span>
                </>
              )}
              {isLiveLoaded && <span className={styles.liveDot} aria-hidden="true" />}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{triggerTooltip}</TooltipContent>
        </Tooltip>

        {typeof document !== 'undefined' && createPortal(
          <AnimatePresence>
            {open && (
              <>
                <motion.div
                  key="wire-backdrop"
                  className={styles.mobileBackdrop}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: prefersReducedMotion ? 0.01 : 0.16, ease: EASE_OUT }}
                  onClick={() => setOpen(false)}
                  aria-hidden="true"
                />
                <motion.div
                  key="wire-popover"
                  ref={popoverRef}
                  className={styles.popover}
                  style={{
                    transformOrigin: origin,
                    ...(popoverCoords
                      ? {
                          '--wire-top': `${popoverCoords.top}px`,
                          '--wire-left': `${popoverCoords.left}px`,
                          '--wire-width': `${popoverCoords.width}px`,
                        } as React.CSSProperties
                      : {}),
                  }}
                  role="dialog"
                  aria-label="Live Tech Wire"
                  onKeyDown={handlePanelKeyDown}
                  initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.985 }}
                  transition={{
                    duration: prefersReducedMotion ? 0.08 : 0.24,
                    ease: EASE_OUT,
                  }}
                >
                <div className={styles.popoverGlass} aria-hidden="true" />
                <div className={styles.mastheadAccent} aria-hidden="true" />
                <div className={styles.sheetGrabberWrap} aria-hidden="true">
                  <span className={styles.sheetGrabber} />
                </div>

                <div className={styles.popoverHeader}>
                  <div className={styles.headerTitleGroup}>
                    <h3 className={styles.popoverTitle}>Live Tech Wire</h3>
                    <div className={styles.provenanceLine}>
                      {data?.source === 'live-search-grounding' ? (
                        <span className={styles.provenanceGrounded}>
                          <Check size={12} aria-hidden="true" />
                          <span>Search grounded</span>
                        </span>
                      ) : data?.source === 'ai-synthesized' ? (
                        <span className={styles.provenanceSource}>
                          <Sparkles size={12} aria-hidden="true" />
                          <span>{(data.provider || activeProvider).toUpperCase()} curated</span>
                        </span>
                      ) : (
                        <span className={styles.provenanceSource}>
                          <Radio size={12} aria-hidden="true" />
                          <span>Real-time dispatch</span>
                        </span>
                      )}
                      <span className={styles.metaDot} aria-hidden="true">·</span>
                      <span>{modelDisplayName}</span>
                    </div>
                  </div>

                  <div className={styles.headerActions}>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      data-active={prefsOpen}
                      onClick={() => setPrefsOpen((p) => !p)}
                      aria-expanded={prefsOpen}
                      aria-label="Personalize topics"
                      title="Personalize topics"
                    >
                      <SlidersHorizontal size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      onClick={() => fetchNews(true)}
                      disabled={refreshing}
                      aria-busy={refreshing}
                      aria-label="Refresh headlines"
                      title="Refresh headlines"
                    >
                      <RotateCw size={14} className={refreshing ? styles.spin : undefined} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className={styles.iconBtn}
                      onClick={() => {
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                      aria-label="Close Live Tech Wire"
                      title="Close"
                    >
                      <X size={15} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className={styles.disclosure} data-open={prefsOpen}>
                  <div className={styles.disclosureInner}>
                    <div className={styles.prefsBody}>
                      <div className={styles.prefsHeaderRow}>
                        <span className={styles.prefsLabel}>Followed topics</span>
                        <span className={styles.prefsHint}>
                          {topicCount === 0 ? 'All engineering' : `${topicCount} active`}
                        </span>
                      </div>
                      <div className={styles.presetGrid}>
                        {PRESET_INTERESTS.map((topic) => {
                          const active = prefs.topics.some((t) => t.toLowerCase() === topic.toLowerCase());
                          return (
                            <button
                              key={topic}
                              type="button"
                              className={styles.topicChip}
                              data-active={active}
                              onClick={() => togglePresetTopic(topic)}
                            >
                              {active && <Check size={11} aria-hidden="true" />}
                              <span>{topic}</span>
                            </button>
                          );
                        })}
                        {prefs.customInterests.map((topic) => (
                          <button
                            key={topic}
                            type="button"
                            className={styles.topicChip}
                            data-active="true"
                            onClick={() => removeCustomInterest(topic)}
                            title="Remove topic"
                          >
                            <span>{topic}</span>
                            <X size={11} aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                      <form className={styles.customTopicForm} onSubmit={addCustomInterest}>
                        <input
                          type="text"
                          className={styles.customTopicInput}
                          value={interestInput}
                          onChange={(e) => setInterestInput(e.target.value)}
                          placeholder="Follow a custom topic (e.g. WebGPU, Zig)…"
                          maxLength={40}
                          tabIndex={prefsOpen ? 0 : -1}
                        />
                        <button
                          type="submit"
                          className={styles.addTopicBtn}
                          disabled={!interestInput.trim()}
                          tabIndex={prefsOpen ? 0 : -1}
                        >
                          <Plus size={12} aria-hidden="true" />
                          <span>Follow</span>
                        </button>
                      </form>
                    </div>
                  </div>
                </div>

                <div className={styles.toolbar}>
                  <div className={styles.searchRow}>
                    <span className={styles.searchIcon} aria-hidden="true">
                      <Search size={13} />
                    </span>
                    <input
                      type="text"
                      className={styles.searchInput}
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        setActiveIndex(-1);
                      }}
                      placeholder="Filter stories, sources, or topics…"
                      aria-label="Filter stories"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className={styles.searchClearBtn}
                        onClick={() => setSearchQuery('')}
                        aria-label="Clear filter"
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  <div className={styles.categoryViewport}>
                    <div className={styles.categoryRail} role="tablist" aria-label="Story categories">
                      {CATEGORIES.map((cat) => {
                        const isActive = selectedCategory === cat;
                        return (
                          <button
                            key={cat}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            className={styles.categoryTab}
                            data-active={isActive}
                            onClick={() => handleSelectCategory(cat)}
                          >
                            {isActive && (
                              <motion.span
                                layoutId="wire-category-pill"
                                className={styles.categoryActivePill}
                                transition={prefersReducedMotion ? { duration: 0.01 } : TAB_SPRING}
                                aria-hidden="true"
                              />
                            )}
                            <span className={styles.categoryTabLabel}>{cat}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className={styles.scrollArea}>
                  <AnimatePresence mode="wait" initial={false}>
                    {loading && headlines.length === 0 ? (
                      <motion.div
                        key="wire-loading"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0, filter: prefersReducedMotion ? 'none' : 'blur(2px)' }}
                        transition={{ duration: prefersReducedMotion ? 0.05 : 0.18, ease: EASE_OUT }}
                      >
                        <WireSkeleton />
                      </motion.div>
                    ) : error && headlines.length === 0 ? (
                      <motion.div
                        key="wire-error"
                        className={styles.stateBox}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.16, ease: EASE_OUT }}
                      >
                        <AlertCircle size={20} className={styles.errorIcon} aria-hidden="true" />
                        <span>{error}</span>
                        <button type="button" className={styles.stateActionBtn} onClick={() => fetchNews(true)}>
                          Try again
                        </button>
                      </motion.div>
                    ) : filteredHeadlines.length === 0 ? (
                      <motion.div
                        key="wire-empty"
                        className={styles.stateBox}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.16, ease: EASE_OUT }}
                      >
                        <span>No matching stories right now.</span>
                        <button
                          type="button"
                          className={styles.stateActionBtn}
                          onClick={() => {
                            setSearchQuery('');
                            handleSelectCategory('All');
                          }}
                        >
                          Show all stories
                        </button>
                      </motion.div>
                    ) : (
                      <motion.div
                        key={listKey}
                        className={styles.wireList}
                        initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: enterOffset }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -enterOffset * 0.6 }}
                        transition={{ duration: prefersReducedMotion ? 0.06 : 0.18, ease: EASE_OUT }}
                      >
                        {leadHeadline && (
                          <motion.article
                            className={styles.leadStory}
                            data-selected={activeIndex === 0}
                            onMouseEnter={() => setActiveIndex(0)}
                            initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{ duration: 0.22, ease: EASE_OUT }}
                          >
                            <div className={styles.metaRow}>
                              <span className={styles.metaCategory}>Lead · {leadHeadline.category}</span>
                              <span className={styles.metaDot} aria-hidden="true">·</span>
                              <span>{leadHeadline.timeAgo}</span>
                              {typeof leadHeadline.score === 'number' && leadHeadline.score > 0 && (
                                <>
                                  <span className={styles.metaDot} aria-hidden="true">·</span>
                                  <span>{leadHeadline.score} pts</span>
                                </>
                              )}
                              {typeof leadHeadline.commentsCount === 'number' && leadHeadline.commentsCount > 0 && (
                                <>
                                  <span className={styles.metaDot} aria-hidden="true">·</span>
                                  <span>{leadHeadline.commentsCount} comments</span>
                                </>
                              )}
                            </div>

                            <h4 className={styles.leadTitle}>{leadHeadline.title}</h4>
                            <p className={styles.leadSummary}>{leadHeadline.summary}</p>
                            {leadHeadline.whyForYou && (
                              <div className={styles.whyLine}>
                                <Sparkles size={11} aria-hidden="true" />
                                <span>{leadHeadline.whyForYou}</span>
                              </div>
                            )}
                            {maxScore > 0 && typeof leadHeadline.score === 'number' && leadHeadline.score > 0 && (
                              <div className={styles.signalTrack} aria-hidden="true">
                                <span
                                  className={styles.signalFill}
                                  style={{ transform: `scaleX(${scoreRatio(leadHeadline.score, maxScore)})` }}
                                />
                              </div>
                            )}
                            {renderActions(leadHeadline, true)}
                          </motion.article>
                        )}

                        {listHeadlines.map((item, idx) => {
                          const displayRank = showLeadStory ? idx + 2 : idx + 1;
                          const absoluteIdx = showLeadStory ? idx + 1 : idx;
                          const delay = prefersReducedMotion ? 0 : Math.min(idx * 0.032, 0.22);

                          return (
                            <motion.article
                              key={item.id}
                              className={styles.storyRow}
                              data-selected={activeIndex === absoluteIdx}
                              onMouseEnter={() => setActiveIndex(absoluteIdx)}
                              initial={prefersReducedMotion ? false : { opacity: 0, y: 6 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={{ duration: 0.2, delay, ease: EASE_OUT }}
                            >
                              <div className={styles.rankCol} aria-hidden="true">
                                {String(displayRank).padStart(2, '0')}
                              </div>
                              <div className={styles.storyBody}>
                                <div className={styles.metaRow}>
                                  <span className={styles.metaCategoryMuted}>{item.category}</span>
                                  <span className={styles.metaDot} aria-hidden="true">·</span>
                                  <span>{item.timeAgo}</span>
                                  {typeof item.score === 'number' && item.score > 0 && (
                                    <>
                                      <span className={styles.metaDot} aria-hidden="true">·</span>
                                      <span>{item.score} pts</span>
                                    </>
                                  )}
                                </div>
                                <h4 className={styles.rowTitle}>{item.title}</h4>
                                <p className={styles.rowSummary}>{item.summary}</p>
                                {item.whyForYou && (
                                  <div className={styles.whyLine}>
                                    <Sparkles size={11} aria-hidden="true" />
                                    <span>{item.whyForYou}</span>
                                  </div>
                                )}
                                {maxScore > 0 && typeof item.score === 'number' && item.score > 0 && (
                                  <div className={styles.signalTrackSubtle} aria-hidden="true">
                                    <span
                                      className={styles.signalFillSubtle}
                                      style={{ transform: `scaleX(${scoreRatio(item.score, maxScore)})` }}
                                    />
                                  </div>
                                )}
                                {renderActions(item, false)}
                              </div>
                            </motion.article>
                          );
                        })}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                <div className={styles.popoverFooter}>
                  <span className={styles.footerQuery} title={searchQueries.join(', ')}>
                    {searchQueries.length > 0 ? searchQueries[0] : 'Multi-source engineering wire'}
                  </span>
                  <div className={styles.footerRight}>
                    <span>{formatUpdatedAgo(data?.fetchedAt, nowTick)}</span>
                    <span className={styles.metaDot} aria-hidden="true">·</span>
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={filteredHeadlines.length}
                        className={styles.countRoll}
                        initial={prefersReducedMotion ? false : { opacity: 0, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -5 }}
                        transition={{ duration: prefersReducedMotion ? 0.01 : 0.14, ease: EASE_OUT }}
                      >
                        {filteredHeadlines.length} {filteredHeadlines.length === 1 ? 'story' : 'stories'}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                </div>
                </motion.div>
              </>
            )}
          </AnimatePresence>,
          document.body,
        )}
      </div>
    </TooltipProvider>
  );
}
