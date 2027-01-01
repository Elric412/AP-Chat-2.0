import { forwardRef, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence, useIsPresent } from 'framer-motion';
import {
  Activity,
  ArrowLeft,
  Brain,
  ChevronRight,
  ChevronUp,
  Columns2,
  Compass,
  Network,
  ScrollText,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { useAppStore } from '../../store';
import { findModel } from '../../constants/model-registry';
import { builtinProfile, DEFAULT_PROFILE_ID } from '../../profiles/builtin';
import { liveInspectorBus } from '../../inspector/live';
import { buildInspectorViewFromEvents, listInspectorRunsFromEvents } from '../../inspector/view';
import { listSessionEvents } from '../../session/log';
import type { SessionEvent } from '../../session/types';
import type { AdaptiveDecision } from '../../profiles/adaptive/types';
import {
  SPRINGS,
  Spring,
  createVelocityTracker,
  getWorkspaceMotion,
  prefersReducedMotion,
  project,
  rubber,
  type NavDirection,
} from '../../lib/motion';
import { AgentProfilePanelView, formatAuthorityLabel } from './workspace/AgentProfilePanelView';
import { InspectPanelView } from './workspace/InspectPanelView';
import { ComparePanelView } from './workspace/ComparePanelView';
import { SwarmPanelView } from './workspace/SwarmPanelView';
import { OrbsPanelView } from './workspace/OrbsPanelView';
import { ParametersPanelContent } from '../parameters/ParametersPanelContent';
import { MemoryPanelContent } from '../chat/MemoryPanelContent';
import { SessionLogPanelContent } from '../chat/SessionLogPanelContent';
import { WorkspaceEnvironment } from '../workspace/WorkspaceEnvironment';
import styles from './WorkspacePanel.module.css';

import type { WorkspaceView } from '../../store/ui-slice';
export type { WorkspaceView } from '../../store/ui-slice';

interface WorkspacePanelProps {
  open: boolean;
  onClose: (restoreFocus?: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  comparisonMode: boolean;
  onToggleComparison: () => void;
  isSwarmActive: boolean;
  onToggleSwarm: () => void;
  onOpenOrbsPlayground?: () => void;
  conversationId?: string | null;
  isStreaming?: boolean;
}

const VIEW_TITLES: Record<WorkspaceView, string> = {
  root: 'Workspace',
  'agent-profile': 'Agent profile',
  inspect: 'Inspect',
  compare: 'Parallel compare',
  swarm: 'Agent swarm',
  parameters: 'Parameters',
  memory: 'Chat memory',
  'session-log': 'Session log',
  orbs: 'Orbs gallery',
  workspace: 'Execution workspace',
};

type WorkspaceMotion = ReturnType<typeof getWorkspaceMotion>;

const WorkspaceBackButton = forwardRef<
  HTMLButtonElement,
  { motionConfig: WorkspaceMotion; onBack: () => void }
>(function WorkspaceBackButton({ motionConfig, onBack }, ref) {
  const isPresent = useIsPresent();
  return (
    <motion.button
      ref={ref}
      type="button"
      className={`${styles.backButton} t-tap hit-44`}
      onClick={onBack}
      aria-label="Back to workspace"
      aria-hidden={!isPresent || undefined}
      tabIndex={isPresent ? 0 : -1}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      variants={motionConfig.backButton}
      initial="initial"
      animate="animate"
      exit="exit"
      whileTap={motionConfig.tapMicro}
    >
      <ArrowLeft size={16} aria-hidden="true" />
    </motion.button>
  );
});

const WorkspaceViewFrame = forwardRef<
  HTMLDivElement,
  { navDir: NavDirection; motionConfig: WorkspaceMotion; children: ReactNode }
>(function WorkspaceViewFrame({ navDir, motionConfig, children }, ref) {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};
  return (
    <motion.div
      ref={ref}
      className={styles.viewFrame}
      custom={navDir}
      variants={motionConfig.pageVariants}
      initial="initial"
      animate="animate"
      exit="exit"
      aria-hidden={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
});

export function WorkspacePanel({
  open,
  onClose,
  triggerRef,
  comparisonMode,
  onToggleComparison,
  isSwarmActive,
  onToggleSwarm,
  onOpenOrbsPlayground,
  conversationId,
  isStreaming = false,
}: WorkspacePanelProps): JSX.Element | null {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const wasOpenRef = useRef(false);
  const subPopoverOpenRef = useRef(false);

  const [modesOpen, setModesOpen] = useState(true);
  const [agentOpen, setAgentOpen] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(true);
  const activeView = useAppStore((s) => s.workspaceView);
  const setActiveView = useAppStore((s) => s.setWorkspaceView);
  const [navDir, setNavDir] = useState<NavDirection>('forward');

  const animSpeed = useAppStore((s) => s.animSpeed);
  const comparisonModelIds = useAppStore((s) => s.comparisonModelIds);
  const swarmPreferences = useAppStore((s) => s.swarmPreferences);
  const swarmRunning = useAppStore((s) => s.running);
  const swarmAgentRuns = useAppStore((s) => s.agentRuns);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const inferenceParams = useAppStore((s) => s.inferenceParams);
  const memoryEnabled = useAppStore((s) => s.memoryEnabled);
  const profileMode = useAppStore((s) => s.profileMode);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const taskProfileOverrides = useAppStore((s) => s.taskProfileOverrides);
  const selectedInspectRunId = useAppStore((s) => s.selectedInspectRunId);
  const storeConversationId = useAppStore((s) => s.activeConversationId);
  const effectiveConversationId =
    conversationId !== undefined ? conversationId : storeConversationId;

  const [persistedEvents, setPersistedEvents] = useState<readonly SessionEvent[]>([]);
  const [liveEvents, setLiveEvents] = useState<readonly SessionEvent[]>(() =>
    liveInspectorBus.getLiveEvents(effectiveConversationId),
  );
  const [liveDecision, setLiveDecision] = useState<AdaptiveDecision | null>(() =>
    liveInspectorBus.getLatestAdaptiveDecision(effectiveConversationId),
  );

  useEffect(() => {
    setLiveEvents(liveInspectorBus.getLiveEvents(effectiveConversationId));
    setLiveDecision(liveInspectorBus.getLatestAdaptiveDecision(effectiveConversationId));
    setPersistedEvents([]);
    if (!open || !effectiveConversationId) return undefined;

    let cancelled = false;
    void listSessionEvents(effectiveConversationId)
      .then((events) => {
        if (!cancelled) setPersistedEvents(events);
      })
      .catch(() => {
        if (!cancelled) setPersistedEvents([]);
      });

    const unsubscribe = liveInspectorBus.subscribe(effectiveConversationId, (update) => {
      if (cancelled) return;
      setLiveEvents(update.events);
      if (update.adaptiveDecision) setLiveDecision(update.adaptiveDecision);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [open, effectiveConversationId]);

  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const rafId = requestAnimationFrame(() => {
        closeBtnRef.current?.focus({ preventScroll: true });
      });
      wasOpenRef.current = true;
      return () => cancelAnimationFrame(rafId);
    }
    if (!open) {
      wasOpenRef.current = false;
      setActiveView('root');
      setNavDir('forward');
      subPopoverOpenRef.current = false;
    }
    return undefined;
  }, [open, setActiveView]);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [activeView]);

  const navigateTo = useCallback((view: WorkspaceView) => {
    setNavDir(view === 'root' ? 'back' : 'forward');
    setActiveView(view);
  }, [setActiveView]);

  const handleClose = useCallback(() => {
    onClose(true);
    requestAnimationFrame(() => {
      triggerRef.current?.focus({ preventScroll: true });
    });
  }, [onClose, triggerRef]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || subPopoverOpenRef.current) return;
      event.preventDefault();
      handleClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, handleClose]);

  // Right-edge swipe-to-dismiss gesture for touch and coarse pointers.
  useEffect(() => {
    const panelEl = panelRef.current;
    if (!open || !panelEl || prefersReducedMotion()) {
      if (panelEl) panelEl.style.transform = '';
      return;
    }

    const xSpring = new Spring(0, {
      ...SPRINGS.smooth,
      precision: 0.05,
      onUpdate: (v) => {
        panelEl.style.transform = v === 0 ? '' : `translate3d(${v}px, 0, 0)`;
      },
    });
    const vt = createVelocityTracker();
    let pointerActive = false;
    let lockedHorizontal = false;
    let pointerId = -1;
    let startX = 0;
    let startY = 0;
    let grabX = 0;

    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary || e.pointerType === 'mouse') return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [role="slider"]')) return;
      pointerActive = true;
      lockedHorizontal = false;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      grabX = xSpring.value;
      vt.reset();
      vt.add(e.clientX, e.clientY);
    };

    const onMove = (e: PointerEvent) => {
      if (!pointerActive || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!lockedHorizontal) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx) || dx < -8) {
          pointerActive = false;
          return;
        }
        lockedHorizontal = true;
        xSpring.stop();
        grabX = xSpring.value;
        try {
          panelEl.setPointerCapture?.(e.pointerId);
        } catch {
          /* ignore */
        }
      }
      vt.add(e.clientX, e.clientY);
      const width = panelEl.offsetWidth || 380;
      const raw = grabX + dx;
      xSpring.set(raw < 0 ? rubber(raw, width, 0.25) : Math.min(width, raw));
    };

    const finishDrag = (e: PointerEvent) => {
      if (!pointerActive || e.pointerId !== pointerId) return;
      pointerActive = false;
      if (!lockedHorizontal) return;
      lockedHorizontal = false;
      try {
        if (panelEl.hasPointerCapture?.(e.pointerId)) {
          panelEl.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* ignore */
      }
      const vx = vt.get().x;
      const flick = Math.abs(vx) > 450;
      const width = panelEl.offsetWidth || 380;
      const lands = xSpring.value + project(vx);
      if (lands > width * 0.4) {
        panelEl.style.transform = '';
        onClose(true);
      } else {
        xSpring.to(0, { velocity: vx, config: flick ? SPRINGS.snappy : SPRINGS.smooth });
      }
    };

    panelEl.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    return () => {
      xSpring.dispose();
      panelEl.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      panelEl.style.transform = '';
    };
  }, [open, onClose]);

  const compareSummary = useMemo(() => {
    if (comparisonModelIds.length === 0) {
      return comparisonMode ? 'Pick 2–4 models' : 'Side-by-side models';
    }
    if (comparisonModelIds.length === 1) {
      return '1 model · pick 1 more';
    }
    return `${comparisonModelIds.length} models assigned`;
  }, [comparisonMode, comparisonModelIds.length]);

  const swarmSummary = useMemo(() => {
    if (swarmRunning && swarmAgentRuns) {
      if (swarmAgentRuns.tasksTotalCount > 0) {
        return `Running · ${Math.min(swarmAgentRuns.tasksCompletedCount, swarmAgentRuns.tasksTotalCount)}/${swarmAgentRuns.tasksTotalCount} tasks`;
      }
      return swarmAgentRuns.spawnedAgentCount > 0
        ? `Running · ${swarmAgentRuns.spawnedAgentCount} agents`
        : 'Running';
    }
    const countPart =
      swarmPreferences.agentCountMode === 'custom'
        ? `${swarmPreferences.customAgentCount} agents`
        : 'Auto (2–8)';
    return isSwarmActive ? `Active · ${countPart}` : countPart;
  }, [swarmRunning, swarmAgentRuns, isSwarmActive, swarmPreferences.agentCountMode, swarmPreferences.customAgentCount]);

  const paramsSummary = useMemo(() => {
    const modelName = findModel(selectedModelId)?.displayName ?? selectedModelId;
    const temp = inferenceParams.temperature !== undefined ? ` · T ${inferenceParams.temperature}` : '';
    return `${modelName}${temp}`;
  }, [selectedModelId, inferenceParams.temperature]);

  const agentProfileMeta = useMemo(() => {
    const overrideId = effectiveConversationId ? taskProfileOverrides[effectiveConversationId] ?? null : null;
    if (overrideId) {
      const profile = builtinProfile(overrideId);
      const label = profile ? profile.displayName : overrideId;
      return { subtitle: `Pinned · ${label}`, tone: 'override' as const };
    }
    if (profileMode === 'adaptive') {
      if (liveDecision) {
        return {
          subtitle: `Adaptive · ${liveDecision.selectedDisplayName}`,
          tone: 'adaptive' as const,
        };
      }
      return { subtitle: 'Adaptive · Auto-routing', tone: 'adaptive' as const };
    }
    const manual = builtinProfile(selectedProfileId) ?? builtinProfile(DEFAULT_PROFILE_ID);
    const name = manual?.displayName ?? selectedProfileId;
    const auth = manual ? formatAuthorityLabel(manual.permissions.maxAuthority) : 'Read only';
    return { subtitle: `${name} · ${auth}`, tone: 'manual' as const };
  }, [effectiveConversationId, taskProfileOverrides, profileMode, liveDecision, selectedProfileId]);

  const inspectMeta = useMemo(() => {
    const merged: SessionEvent[] = [...persistedEvents];
    const seenIds = new Set(persistedEvents.map((e) => e.id));
    for (const evt of liveEvents) {
      if (!seenIds.has(evt.id)) merged.push(evt);
    }
    if (!effectiveConversationId || merged.length === 0) {
      return { subtitle: '— · No run recorded', tone: 'idle' as const };
    }
    const runs = listInspectorRunsFromEvents(merged);
    const targetRunId =
      selectedInspectRunId && runs.some((r) => r.runId === selectedInspectRunId)
        ? selectedInspectRunId
        : runs[0]?.runId ?? null;
    const view = buildInspectorViewFromEvents(merged, { runId: targetRunId });
    const adv = view.advanced;
    const running = adv.run.status === 'running' || isStreaming;
    const ctxText = adv.context.available && adv.context.pressurePct !== null
      ? `Ctx ${adv.context.pressurePct}%`
      : 'Ctx —';
    const errorCount = (adv.run.error ? 1 : 0) + adv.tools.filter((t) => t.outcome === 'error').length;
    if (running) {
      return { subtitle: `Running · ${ctxText}`, tone: 'running' as const };
    }
    if (adv.run.status === 'failed' || errorCount > 0) {
      return {
        subtitle: `${ctxText} · ${errorCount > 0 ? `${errorCount} err` : 'Failed'}`,
        tone: 'error' as const,
      };
    }
    const statusText =
      adv.run.status === 'completed'
        ? 'Completed'
        : adv.run.status === 'cancelled'
          ? 'Cancelled'
          : 'Recorded';
    return {
      subtitle: `${ctxText} · ${statusText}`,
      tone: adv.run.status === 'completed' ? ('ok' as const) : ('idle' as const),
    };
  }, [persistedEvents, liveEvents, effectiveConversationId, selectedInspectRunId, isStreaming]);

  if (typeof document === 'undefined') return null;

  const inertProps: Record<string, string> = !open ? { inert: '' } : {};

  const renderView = () => {
    switch (activeView) {
      case 'agent-profile':
        return (
          <AgentProfilePanelView
            conversationId={effectiveConversationId}
            motionConfig={wsMotion}
          />
        );
      case 'inspect':
        return (
          <InspectPanelView
            conversationId={effectiveConversationId}
            isStreaming={isStreaming}
            motionConfig={wsMotion}
          />
        );
      case 'compare':
        return <ComparePanelView onToggleComparison={onToggleComparison} />;
      case 'swarm':
        return (
          <SwarmPanelView
            isSwarmActive={isSwarmActive}
            onToggleSwarm={onToggleSwarm}
            onPopoverOpenChange={(isOpen) => {
              subPopoverOpenRef.current = isOpen;
            }}
          />
        );
      case 'parameters':
        return (
          <div className={styles.subViewPadded}>
            <p className={styles.subViewLead}>
              Active model: {findModel(selectedModelId)?.displayName ?? selectedModelId}
            </p>
            <ParametersPanelContent className={styles.paramsContent} />
          </div>
        );
      case 'memory':
        return (
          <div className={styles.subViewFill}>
            <MemoryPanelContent active={open && activeView === 'memory'} />
          </div>
        );
      case 'session-log':
        return (
          <div className={styles.subViewFill}>
            <SessionLogPanelContent active={open && activeView === 'session-log'} />
          </div>
        );
      case 'workspace':
        return (
          <div className={styles.subViewFill}>
            <WorkspaceEnvironment
              conversationId={effectiveConversationId}
              active={open && activeView === 'workspace'}
            />
          </div>
        );
      case 'orbs':
        return (
          <OrbsPanelView
            onExpandPlayground={
              onOpenOrbsPlayground
                ? () => {
                    onClose(false);
                    onOpenOrbsPlayground();
                  }
                : undefined
            }
          />
        );
      default:
        return (
          <>
            <section className={styles.section} aria-label="Modes">
              <button
                type="button"
                className={styles.sectionTrigger}
                aria-expanded={modesOpen}
                onClick={() => setModesOpen((prev) => !prev)}
              >
                <span>Modes</span>
                <span className={styles.sectionChevron} data-open={modesOpen} aria-hidden="true">
                  <ChevronUp size={15} />
                </span>
              </button>

              <div
                className="t-disclosure"
                data-open={modesOpen}
                {...(!modesOpen ? { inert: '' } : {})}
              >
                <div className="t-disclosure-inner">
                  <div className={styles.sectionList}>
                    <div className={styles.splitRow} data-active={comparisonMode}>
                      <button
                        type="button"
                        className={styles.splitMain}
                        aria-label="Configure parallel compare"
                        onClick={() => navigateTo('compare')}
                      >
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Columns2 size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Parallel compare</span>
                          <span className={styles.rowSubtitle}>{compareSummary}</span>
                        </span>
                        <ChevronRight
                          size={14}
                          className={`${styles.splitChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-label="Parallel compare"
                        aria-checked={comparisonMode}
                        data-active={comparisonMode}
                        className={styles.switchHit}
                        onClick={onToggleComparison}
                      >
                        <span
                          className={styles.switchTrack}
                          data-on={comparisonMode}
                          aria-hidden="true"
                        >
                          <span className={styles.switchThumb} />
                        </span>
                      </button>
                    </div>

                    <div className={styles.splitRow} data-active={isSwarmActive}>
                      <button
                        type="button"
                        className={styles.splitMain}
                        aria-label="Configure agent swarm"
                        onClick={() => navigateTo('swarm')}
                      >
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Network size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Agent swarm</span>
                          <span className={styles.rowSubtitle}>{swarmSummary}</span>
                        </span>
                        {swarmRunning && (
                          <span
                            className={styles.statusIndicator}
                            data-tone="running"
                            aria-hidden="true"
                          />
                        )}
                        <ChevronRight
                          size={14}
                          className={`${styles.splitChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-label="Agent swarm"
                        aria-checked={isSwarmActive}
                        data-active={isSwarmActive}
                        className={styles.switchHit}
                        onClick={onToggleSwarm}
                      >
                        <span
                          className={styles.switchTrack}
                          data-on={isSwarmActive}
                          aria-hidden="true"
                        >
                          <span className={styles.switchThumb} />
                        </span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <div className={styles.sectionDivider} aria-hidden="true" />

            <section className={styles.section} aria-label="Agent">
              <button
                type="button"
                className={styles.sectionTrigger}
                aria-expanded={agentOpen}
                onClick={() => setAgentOpen((prev) => !prev)}
              >
                <span>Agent</span>
                <span className={styles.sectionChevron} data-open={agentOpen} aria-hidden="true">
                  <ChevronUp size={15} />
                </span>
              </button>

              <div
                className="t-disclosure"
                data-open={agentOpen}
                {...(!agentOpen ? { inert: '' } : {})}
              >
                <div className="t-disclosure-inner">
                  <div className={styles.sectionList}>
                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Agent profile"
                      onClick={() => navigateTo('agent-profile')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Compass size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Agent profile</span>
                          <AnimatePresence mode="wait" initial={false}>
                            <motion.span
                              key={agentProfileMeta.subtitle}
                              className={styles.rowSubtitle}
                              initial={wsMotion.isInstant ? false : { opacity: 0, y: 2 }}
                              animate={{ opacity: 1, y: 0, transition: { duration: 0.14 } }}
                              exit={wsMotion.isInstant ? undefined : { opacity: 0, y: -2, transition: { duration: 0.09 } }}
                            >
                              {agentProfileMeta.subtitle}
                            </motion.span>
                          </AnimatePresence>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <span
                          className={styles.statusIndicator}
                          data-tone={agentProfileMeta.tone}
                          aria-hidden="true"
                        />
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Inspect"
                      onClick={() => navigateTo('inspect')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Activity size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Inspect</span>
                          <span className={styles.rowSubtitle}>{inspectMeta.subtitle}</span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        {inspectMeta.tone !== 'idle' && (
                          <span
                            className={styles.statusIndicator}
                            data-tone={inspectMeta.tone}
                            aria-hidden="true"
                          />
                        )}
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </section>

            <div className={styles.sectionDivider} aria-hidden="true" />

            <section className={styles.section} aria-label="Panels and tools">
              <button
                type="button"
                className={styles.sectionTrigger}
                aria-expanded={toolsOpen}
                onClick={() => setToolsOpen((prev) => !prev)}
              >
                <span>Panels &amp; tools</span>
                <span className={styles.sectionChevron} data-open={toolsOpen} aria-hidden="true">
                  <ChevronUp size={15} />
                </span>
              </button>

              <div
                className="t-disclosure"
                data-open={toolsOpen}
                {...(!toolsOpen ? { inert: '' } : {})}
              >
                <div className="t-disclosure-inner">
                  <div className={styles.sectionList}>
                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Execution workspace"
                      onClick={() => navigateTo('workspace')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Terminal size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Execution workspace</span>
                          <span className={styles.rowSubtitle}>
                            Files · terminal · processes · previews
                          </span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Parameters"
                      onClick={() => navigateTo('parameters')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <SlidersHorizontal size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Parameters</span>
                          <span className={styles.rowSubtitle}>{paramsSummary}</span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Chat memory"
                      onClick={() => navigateTo('memory')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Brain size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Chat memory</span>
                          <span className={styles.rowSubtitle}>
                            {memoryEnabled ? 'Active · Durable recall' : 'Paused'}
                          </span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Session log"
                      onClick={() => navigateTo('session-log')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <ScrollText size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Session log</span>
                          <span className={styles.rowSubtitle}>Events &amp; replay parity</span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      className={styles.navRow}
                      aria-label="Orbs gallery"
                      onClick={() => navigateTo('orbs')}
                    >
                      <span className={styles.rowLead}>
                        <span className={styles.rowIcon} aria-hidden="true">
                          <Sparkles size={16} />
                        </span>
                        <span className={styles.rowCopy}>
                          <span className={styles.rowLabel}>Orbs gallery</span>
                          <span className={styles.rowSubtitle}>9 animated thinking states</span>
                        </span>
                      </span>
                      <span className={styles.rowTrailing}>
                        <ChevronRight
                          size={15}
                          className={`${styles.navChevron} optical-nudge-right`}
                          aria-hidden="true"
                        />
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </>
        );
    }
  };

  return createPortal(
    <>
      <AnimatePresence>
        {open && (
          <motion.div
            className={styles.backdrop}
            onClick={handleClose}
            aria-hidden="true"
            initial={wsMotion.backdrop.initial}
            animate={wsMotion.backdrop.animate}
            exit={wsMotion.backdrop.exit}
          />
        )}
      </AnimatePresence>

      <div
        ref={panelRef}
        className={styles.panel}
        data-open={open}
        data-view={activeView}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={!open}
        {...inertProps}
      >
        {/* Inner wrapper holds data-glass-surface so liquid-glass position rules cannot override fixed positioning. */}
        <div className={styles.panelSurface} data-glass-surface>
          <div className={styles.panelHeader}>
            <div className={styles.panelHeaderRow}>
              <div className={styles.headerLead}>
                <AnimatePresence initial={false} mode="popLayout">
                  {activeView !== 'root' && (
                    <WorkspaceBackButton
                      key="workspace-back"
                      motionConfig={wsMotion}
                      onBack={() => navigateTo('root')}
                    />
                  )}
                </AnimatePresence>
                <h2 className={styles.panelTitle}>
                  <span id={titleId} className={styles.srOnly}>
                    {VIEW_TITLES[activeView]}
                  </span>
                  <span className={styles.titleClip} aria-hidden="true">
                    <AnimatePresence initial={false} mode="popLayout" custom={navDir}>
                      <motion.span
                        key={activeView}
                        custom={navDir}
                        variants={wsMotion.titleVariants}
                        initial="initial"
                        animate="animate"
                        exit="exit"
                        className={styles.titleText}
                      >
                        {VIEW_TITLES[activeView]}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                </h2>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                className={`${styles.closeButton} t-tap hit-44`}
                onClick={handleClose}
                aria-label="Close workspace panel"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div ref={bodyRef} className={styles.panelBody}>
            <AnimatePresence initial={false} mode="popLayout" custom={navDir}>
              <WorkspaceViewFrame
                key={activeView}
                navDir={navDir}
                motionConfig={wsMotion}
              >
                {renderView()}
              </WorkspaceViewFrame>
            </AnimatePresence>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}
