/**
 * ContextMeter
 *
 * Quiet, human-centered context window gauge + origin-aware inspector.
 * Displays live heuristic usage (`calculateLiveTokenUsage`) and enriches
 * the breakdown with the runner's latest `contextUsage.byKind` snapshot
 * when it applies to the active model. Never fabricates token numbers.
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Brain, ScrollText, Zap } from 'lucide-react';
import { useAppStore } from '../../store';
import { findModel } from '../../constants/model-registry';
import {
  calculateLiveTokenUsage,
  type ContextStrategy,
} from '../../engine/context-engine';
import styles from './ContextMeter.module.css';

type PressureTone = 'calm' | 'warming' | 'tight' | 'critical';

interface SegmentItem {
  id: 'messages' | 'summary' | 'tools' | 'instructions' | 'reserve';
  label: string;
  tokens: number;
  className: string;
  countsAgainstAvailable: boolean;
}

const STRATEGIES: Array<{ id: ContextStrategy; label: string; hint: string }> = [
  {
    id: 'sliding_window',
    label: 'Window',
    hint: 'Drops the oldest turns once the context window fills.',
  },
  {
    id: 'summarize',
    label: 'Summarize',
    hint: 'Condenses older turns so key context stays in view.',
  },
];

const RING_SIZE_SM = 16;
const RING_STROKE_SM = 2;
const RING_RADIUS_SM = (RING_SIZE_SM - RING_STROKE_SM) / 2;
const RING_CIRC_SM = 2 * Math.PI * RING_RADIUS_SM;

const RING_SIZE_LG = 40;
const RING_STROKE_LG = 3.25;
const RING_RADIUS_LG = (RING_SIZE_LG - RING_STROKE_LG) / 2;
const RING_CIRC_LG = 2 * Math.PI * RING_RADIUS_LG;

const INSTRUCTION_KINDS = new Set([
  'system',
  'developer',
  'profile',
  'instructions',
  'plugin-prompt',
  'skill-metadata',
  'skill-body',
  'memory',
]);

const TOOL_KINDS = new Set([
  'tool-results',
  'tool-schemas',
  'plugin-tools',
  'attachments',
  'multimodal',
  'workspace-state',
]);

const MESSAGE_KINDS = new Set(['history', 'user-request']);

function getTone(percent: number): PressureTone {
  if (percent >= 95) return 'critical';
  if (percent >= 85) return 'tight';
  if (percent >= 60) return 'warming';
  return 'calm';
}

function getStatusCopy(percent: number, remaining: number): { label: string; detail: string } {
  const left = formatCompactTokens(Math.max(0, remaining));
  if (percent >= 95) {
    return {
      label: 'Nearly full',
      detail: 'Compact history to keep full recall across the thread.',
    };
  }
  if (percent >= 85) {
    return {
      label: 'Getting tight',
      detail: `About ${left} tokens open. Compacting soon keeps answers sharp.`,
    };
  }
  if (percent >= 65) {
    return {
      label: 'Filling up',
      detail: `About ${left} tokens left. Summarizing preserves key decisions.`,
    };
  }
  if (percent >= 40) {
    return {
      label: 'Comfortable',
      detail: `About ${left} tokens left in this conversation.`,
    };
  }
  return {
    label: 'Plenty of room',
    detail: `About ${left} tokens open before older turns roll off.`,
  };
}

function formatCompactTokens(value: number): string {
  const n = Math.max(0, Math.round(value));
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (n >= 10_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return n.toLocaleString();
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Smoothly eases numeric readouts only while the inspector is open. */
function useAnimatedNumber(target: number, active: boolean): number {
  const [display, setDisplay] = useState(target);
  const currentRef = useRef(target);

  useEffect(() => {
    if (!active || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
      currentRef.current = target;
      setDisplay(target);
      return;
    }

    const from = currentRef.current;
    const delta = target - from;
    if (Math.abs(delta) < 0.5) {
      currentRef.current = target;
      setDisplay(target);
      return;
    }

    const duration = 260;
    let start: number | null = null;
    let rafId = 0;

    const tick = (now: number) => {
      if (start === null) start = now;
      const elapsed = now - start;
      const t = Math.min(1, elapsed / duration);
      // Cubic ease-out matching transition-craft arrival curve
      const eased = 1 - Math.pow(1 - t, 3);
      const next = from + delta * eased;
      currentRef.current = next;
      setDisplay(next);
      if (t < 1) {
        rafId = requestAnimationFrame(tick);
      } else {
        currentRef.current = target;
        setDisplay(target);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [target, active]);

  return display;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function ContextMeter(): JSX.Element | null {
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const contextConfig = useAppStore((s) => s.contextConfig);
  const contextUsage = useAppStore((s) => s.contextUsage);
  const setContextStrategy = useAppStore((s) => s.setContextStrategy);
  const getActiveBranchMessages = useAppStore((s) => s.getActiveBranchMessages);
  // `getActiveBranchMessages` is a stable function ref, so subscribe to
  // `messageMap` identity to recompute live whenever a message is added or streamed.
  const messageMapIdentity = useAppStore((s) => s.messageMap);
  const setMemoryDrawerOpen = useAppStore((s) => s.setMemoryDrawerOpen);
  const setSessionLogOpen = useAppStore((s) => s.setSessionLogOpen);
  const setCompactionDrawerOpen = useAppStore((s) => s.setCompactionDrawerOpen);

  const [open, setOpen] = useState(false);
  const [activeSegment, setActiveSegment] = useState<SegmentItem['id'] | null>(null);
  const [anchorPos, setAnchorPos] = useState<{ top: number; right: number }>({ top: 56, right: 16 });
  const [indicator, setIndicator] = useState<{ x: number; w: number; ready: boolean; instant: boolean }>({
    x: 0,
    w: 0,
    ready: false,
    instant: true,
  });

  const panelId = useId();
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const segGroupRef = useRef<HTMLDivElement | null>(null);
  const segRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hasPlacedIndicatorRef = useRef(false);

  const model = useMemo(() => findModel(selectedModelId), [selectedModelId]);

  const budget = useMemo(() => {
    if (!model || messageMapIdentity.size === 0) return null;
    const messages = getActiveBranchMessages();
    if (messages.length === 0) return null;
    return calculateLiveTokenUsage(messages, model, contextConfig);
  }, [model, contextConfig, getActiveBranchMessages, messageMapIdentity]);

  // Only enrich breakdown with the runner snapshot if it was captured for this model.
  const matchedSnapshot = useMemo(() => {
    if (!contextUsage || !model) return null;
    const keyMatches =
      contextUsage.modelKey === model.id ||
      contextUsage.modelKey.endsWith(`:${model.id}`) ||
      contextUsage.modelKey.includes(model.id);
    if (!keyMatches || contextUsage.totalTokens <= 0) return null;
    return contextUsage;
  }, [contextUsage, model]);

  const segments = useMemo<SegmentItem[]>(() => {
    if (!budget) return [];
    const list: SegmentItem[] = [];

    if (matchedSnapshot) {
      let messagesTok = 0;
      let summaryTok = 0;
      let toolsTok = 0;
      let instructionsTok = 0;

      for (const [kind, raw] of Object.entries(matchedSnapshot.byKind)) {
        const tokens = Math.max(0, Math.round(raw));
        if (tokens === 0) continue;
        if (MESSAGE_KINDS.has(kind)) {
          messagesTok += tokens;
        } else if (kind === 'summary') {
          summaryTok += tokens;
        } else if (TOOL_KINDS.has(kind)) {
          toolsTok += tokens;
        } else if (INSTRUCTION_KINDS.has(kind)) {
          instructionsTok += tokens;
        } else {
          messagesTok += tokens;
        }
      }

      if (messagesTok > 0) {
        list.push({
          id: 'messages',
          label: 'Conversation',
          tokens: messagesTok,
          className: styles.segMessages,
          countsAgainstAvailable: true,
        });
      }
      if (summaryTok > 0) {
        list.push({
          id: 'summary',
          label: 'Summary',
          tokens: summaryTok,
          className: styles.segSummary,
          countsAgainstAvailable: true,
        });
      }
      if (toolsTok > 0) {
        list.push({
          id: 'tools',
          label: 'Tools & files',
          tokens: toolsTok,
          className: styles.segTools,
          countsAgainstAvailable: true,
        });
      }
      if (instructionsTok > 0) {
        list.push({
          id: 'instructions',
          label: 'Instructions & skills',
          tokens: instructionsTok,
          className: styles.segInstructions,
          countsAgainstAvailable: false,
        });
      }
    } else {
      if (budget.used > 0) {
        list.push({
          id: 'messages',
          label: 'Messages',
          tokens: Math.round(budget.used),
          className: styles.segMessages,
          countsAgainstAvailable: true,
        });
      }
      if (budget.summaryUsed > 0) {
        list.push({
          id: 'summary',
          label: 'Summary',
          tokens: Math.round(budget.summaryUsed),
          className: styles.segSummary,
          countsAgainstAvailable: true,
        });
      }
      if (budget.systemReserve > 0) {
        list.push({
          id: 'instructions',
          label: 'System reserve',
          tokens: Math.round(budget.systemReserve),
          className: styles.segInstructions,
          countsAgainstAvailable: false,
        });
      }
    }

    if (budget.outputReserve > 0) {
      list.push({
        id: 'reserve',
        label: 'Reply reserve',
        tokens: Math.round(budget.outputReserve),
        className: styles.segReserve,
        countsAgainstAvailable: false,
      });
    }

    return list;
  }, [budget, matchedSnapshot]);

  const updateAnchorPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const top = Math.max(8, Math.round(rect.bottom + 8));
    const right = Math.max(12, Math.round(window.innerWidth - rect.right));
    setAnchorPos({ top, right });
  }, []);

  // Keep panel anchored cleanly on open, resize, or scroll
  useLayoutEffect(() => {
    if (!open) return;
    updateAnchorPosition();
    const handleReposition = () => updateAnchorPosition();
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);
    return () => {
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [open, updateAnchorPosition]);

  // Outside click & Escape dismissal with focus return
  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown, { passive: true });
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  // Clear hover highlight when closing
  useEffect(() => {
    if (!open) {
      setActiveSegment(null);
    }
  }, [open]);

  // R6 sliding pill indicator measurement (snaps on first paint / resize)
  const measureIndicator = useCallback((instant: boolean) => {
    const activeIndex = STRATEGIES.findIndex((s) => s.id === contextConfig.strategy);
    const btn = segRefs.current[activeIndex >= 0 ? activeIndex : 0];
    if (!btn || btn.offsetWidth === 0) return;
    setIndicator({
      x: btn.offsetLeft,
      w: btn.offsetWidth,
      ready: true,
      instant,
    });
  }, [contextConfig.strategy]);

  useLayoutEffect(() => {
    if (!open) return;
    const isFirst = !hasPlacedIndicatorRef.current;
    measureIndicator(isFirst || prefersReducedMotion());
    if (isFirst) {
      hasPlacedIndicatorRef.current = true;
    }
  }, [open, contextConfig.strategy, measureIndicator]);

  useEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return;
    const container = segGroupRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => measureIndicator(true));
    observer.observe(container);
    return () => observer.disconnect();
  }, [open, measureIndicator]);

  const rawPercent = budget ? clampPct(budget.usagePercent) : 0;
  const animatedPercent = useAnimatedNumber(rawPercent, open);
  const animatedUsed = useAnimatedNumber(budget ? budget.used : 0, open);

  const handleOpenDrawer = useCallback((drawer: 'compact' | 'memory' | 'log') => {
    setOpen(false);
    if (drawer === 'compact') {
      setCompactionDrawerOpen(true);
    } else if (drawer === 'memory') {
      setMemoryDrawerOpen(true);
    } else {
      setSessionLogOpen(true);
    }
  }, [setCompactionDrawerOpen, setMemoryDrawerOpen, setSessionLogOpen]);

  if (!model || !budget) return null;

  const roundedPct = Math.round(rawPercent);
  const tone = getTone(rawPercent);
  const status = getStatusCopy(rawPercent, budget.remaining);
  const activeStrategy =
    STRATEGIES.find((s) => s.id === contextConfig.strategy) ?? STRATEGIES[0];

  const smOffset = RING_CIRC_SM * (1 - rawPercent / 100);
  const lgOffset = RING_CIRC_LG * (1 - rawPercent / 100);

  // Denominator for segment bar uses full model window so reserve segments sit honestly beside history
  const barTotal = Math.max(
    1,
    budget.total,
    segments.reduce((sum, seg) => sum + seg.tokens, 0),
  );

  const ariaLabel = `Token usage: ${Math.round(budget.used)} of ${Math.round(budget.available)} (${roundedPct}%)`;

  const panelContent = (
    <>
      <div
        className={styles.scrim}
        data-open={open ? 'true' : 'false'}
        aria-hidden="true"
        onClick={() => setOpen(false)}
      />
      <div
        ref={panelRef}
        id={panelId}
        role="dialog"
        aria-labelledby={titleId}
        aria-hidden={!open}
        data-open={open ? 'true' : 'false'}
        data-tone={tone}
        className={styles.panel}
        style={{ top: anchorPos.top, right: anchorPos.right }}
      >
        <div className={styles.sheetHandle} aria-hidden="true" />
        <div className={styles.body}>
          {/* Calm human-centered headline */}
          <div className={styles.hero}>
            <div className={styles.heroCopy}>
              <div className={styles.heroTitleRow}>
                <span className={styles.heroPct}>
                  {Math.round(animatedPercent)}%
                </span>
                <span id={titleId} className={styles.heroState} data-tone={tone}>
                  {status.label}
                </span>
              </div>
              <span className={styles.heroSubtitle}>{status.detail}</span>
            </div>

            <span className={styles.heroRingWrap} aria-hidden="true">
              <svg width={RING_SIZE_LG} height={RING_SIZE_LG} viewBox={`0 0 ${RING_SIZE_LG} ${RING_SIZE_LG}`}>
                <circle
                  cx={RING_SIZE_LG / 2}
                  cy={RING_SIZE_LG / 2}
                  r={RING_RADIUS_LG}
                  fill="none"
                  strokeWidth={RING_STROKE_LG}
                  className={styles.heroRingTrack}
                />
                <circle
                  cx={RING_SIZE_LG / 2}
                  cy={RING_SIZE_LG / 2}
                  r={RING_RADIUS_LG}
                  fill="none"
                  strokeWidth={RING_STROKE_LG}
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRC_LG}
                  strokeDashoffset={lgOffset}
                  transform={`rotate(-90 ${RING_SIZE_LG / 2} ${RING_SIZE_LG / 2})`}
                  className={styles.heroRingProgress}
                />
              </svg>
            </span>
          </div>

          {/* Segmented proportional allocation */}
          <div className={styles.allocationSection}>
            <div className={styles.barTrack} role="presentation">
              {segments.map((seg) => (
                <div
                  key={seg.id}
                  className={`${styles.barSegment} ${seg.className}`}
                  data-dimmed={activeSegment !== null && activeSegment !== seg.id ? 'true' : 'false'}
                  style={{ flexGrow: Math.max(0.4, (seg.tokens / barTotal) * 100) }}
                />
              ))}
              <div style={{ flexGrow: Math.max(0, 100 - (segments.reduce((s, x) => s + x.tokens, 0) / barTotal) * 100) }} />
            </div>

            <div className={styles.totalsLine}>
              <span>
                <span className={styles.totalsPrimary}>
                  {Math.round(animatedUsed).toLocaleString()}
                </span>
                {' / '}
                {Math.round(budget.available).toLocaleString()} tokens
              </span>
              <span className={styles.totalsMeta}>
                {formatCompactTokens(budget.total)} window
              </span>
            </div>

            <div className={styles.legend} role="list" aria-label="Context breakdown">
              {segments.map((seg) => {
                const segPct = Math.round((seg.tokens / barTotal) * 100);
                const isActive = activeSegment === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    role="listitem"
                    className={styles.legendRow}
                    data-active={isActive ? 'true' : 'false'}
                    tabIndex={open ? 0 : -1}
                    onMouseEnter={() => setActiveSegment(seg.id)}
                    onMouseLeave={() => setActiveSegment(null)}
                    onFocus={() => setActiveSegment(seg.id)}
                    onBlur={() => setActiveSegment(null)}
                  >
                    <span className={styles.legendLeft}>
                      <span className={`${styles.legendDot} ${seg.className}`} aria-hidden="true" />
                      <span>{seg.label}</span>
                    </span>
                    <span className={styles.legendRight}>
                      <span className={styles.legendValue}>{seg.tokens.toLocaleString()}</span>
                      <span className={styles.legendPct}>{segPct}%</span>
                    </span>
                  </button>
                );
              })}
            </div>

            {matchedSnapshot?.warnings && matchedSnapshot.warnings.length > 0 && (
              <p className={styles.warningNote} role="status">
                {matchedSnapshot.warnings[0]}
              </p>
            )}

            <div className={styles.provenance}>
              <span>
                {matchedSnapshot ? 'Breakdown from last turn' : 'Live estimate'}
              </span>
              <span>
                {formatCompactTokens(budget.remaining)} open
              </span>
            </div>
          </div>

          <hr className={styles.divider} />

          {/* R6 sliding strategy switcher */}
          <div className={styles.strategyBlock}>
            <div className={styles.strategyHeader}>
              <span className={styles.strategyLabel}>When context fills</span>
            </div>
            <div
              ref={segGroupRef}
              className={styles.segmented}
              role="radiogroup"
              aria-label="Context management strategy"
            >
              <span
                className={styles.segIndicator}
                data-ready={indicator.ready ? 'true' : 'false'}
                data-instant={indicator.instant ? 'true' : 'false'}
                style={{
                  transform: `translate3d(${indicator.x}px, 0, 0)`,
                  width: indicator.w > 0 ? `${indicator.w}px` : undefined,
                }}
                aria-hidden="true"
              />
              {STRATEGIES.map((strategy, idx) => {
                const checked = contextConfig.strategy === strategy.id;
                return (
                  <button
                    key={strategy.id}
                    ref={(el) => {
                      segRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={open ? 0 : -1}
                    className={styles.segBtn}
                    onClick={() => setContextStrategy(strategy.id)}
                  >
                    {strategy.label}
                  </button>
                );
              })}
            </div>
            <p className={styles.strategyHint}>{activeStrategy.hint}</p>
          </div>

          {/* Contextual workspace actions */}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.actionBtn}
              data-emphasis={rawPercent >= 75 ? 'true' : 'false'}
              tabIndex={open ? 0 : -1}
              onClick={() => handleOpenDrawer('compact')}
            >
              <Zap size={12} aria-hidden="true" />
              <span>Compact</span>
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              tabIndex={open ? 0 : -1}
              onClick={() => handleOpenDrawer('memory')}
            >
              <Brain size={12} aria-hidden="true" />
              <span>Memory</span>
            </button>
            <button
              type="button"
              className={styles.actionBtn}
              tabIndex={open ? 0 : -1}
              onClick={() => handleOpenDrawer('log')}
            >
              <ScrollText size={12} aria-hidden="true" />
              <span>Log</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={styles.trigger}
        data-tone={tone}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={panelId}
        title={`Context window: ${roundedPct}% used`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className={styles.ringWrap} aria-hidden="true">
          <svg width={RING_SIZE_SM} height={RING_SIZE_SM} viewBox={`0 0 ${RING_SIZE_SM} ${RING_SIZE_SM}`}>
            <circle
              cx={RING_SIZE_SM / 2}
              cy={RING_SIZE_SM / 2}
              r={RING_RADIUS_SM}
              fill="none"
              strokeWidth={RING_STROKE_SM}
              className={styles.ringTrack}
            />
            <circle
              cx={RING_SIZE_SM / 2}
              cy={RING_SIZE_SM / 2}
              r={RING_RADIUS_SM}
              fill="none"
              strokeWidth={RING_STROKE_SM}
              strokeLinecap="round"
              strokeDasharray={RING_CIRC_SM}
              strokeDashoffset={smOffset}
              transform={`rotate(-90 ${RING_SIZE_SM / 2} ${RING_SIZE_SM / 2})`}
              className={styles.ringProgress}
            />
          </svg>
        </span>
        <span className={styles.triggerPct}>{roundedPct}%</span>
      </button>
      {typeof document !== 'undefined' ? createPortal(panelContent, document.body) : null}
    </>
  );
}
