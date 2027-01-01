import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { X } from 'lucide-react';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import { useAppStore } from '../store';
import { getAnimSpeedProfile, getTabSlideMotion } from '../lib/motion';
import {
  INTELLIGENCE_PERSPECTIVES,
  resolvePerspectiveFromParam,
  type IntelligencePerspectiveId,
} from '../components/intelligence-os/types';
import {
  useIntelligenceWorkspace,
  type RuntimeTarget,
} from '../components/intelligence-os/useIntelligenceWorkspace';
import {
  StatusIndicatorDot,
  useSlidingIndicator,
} from '../components/intelligence-os/MotionPrimitives';
import { OverviewCockpit } from '../components/intelligence-os/OverviewCockpit';
import { MissionWorkspace } from '../components/intelligence-os/MissionWorkspace';
import { EnvironmentWorkspace } from '../components/intelligence-os/EnvironmentWorkspace';
import { CapabilitiesWorkspace } from '../components/intelligence-os/CapabilitiesWorkspace';
import { EvolutionWorkspace } from '../components/intelligence-os/EvolutionWorkspace';
import styles from '../components/intelligence-os/IntelligenceCommand.module.css';

const PERSPECTIVE_ORDER: Readonly<Record<IntelligencePerspectiveId, number>> = {
  overview: 0,
  missions: 1,
  environment: 2,
  capabilities: 3,
  evolution: 4,
};

export function IntelligencePage(): JSX.Element {
  const { tab: tabParam } = useParams<{ tab?: string }>();
  const navigate = useNavigate();
  const ws = useIntelligenceWorkspace();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = useReducedMotion();

  const activePerspective = resolvePerspectiveFromParam(tabParam);
  const tabDirRef = useRef<{ tab: IntelligencePerspectiveId; dir: 1 | -1 }>({
    tab: activePerspective,
    dir: 1,
  });
  if (tabDirRef.current.tab !== activePerspective) {
    tabDirRef.current = {
      tab: activePerspective,
      dir:
        PERSPECTIVE_ORDER[activePerspective] >= PERSPECTIVE_ORDER[tabDirRef.current.tab] ? 1 : -1,
    };
  }
  const tabDir = tabDirRef.current.dir;
  const tabMotion = useMemo(
    () => getTabSlideMotion(animSpeed, Boolean(reduced)),
    [animSpeed, reduced],
  );

  const navRef = useRef<HTMLDivElement>(null);
  const { indicatorRef: navIndicatorRef } = useSlidingIndicator(
    navRef,
    activePerspective,
    `[data-perspective="${activePerspective}"]`,
  );

  const runtimeRef = useRef<HTMLDivElement>(null);
  const { indicatorRef: runtimeIndicatorRef } = useSlidingIndicator(
    runtimeRef,
    ws.runtimeTarget,
    `[data-runtime="${ws.runtimeTarget}"]`,
  );

  const dismissNotice = ws.dismissNotice;
  const noticeId = ws.notice?.id ?? null;
  const [noticeHovered, setNoticeHovered] = useState(false);
  const noticeHoveredRef = useRef(false);
  noticeHoveredRef.current = noticeHovered;

  const profile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = Boolean(reduced) || animSpeed === 'instant';
  const enterSec = Math.max(0.11, (profile.enterMs / 1000) * 0.9);
  const exitSec = Math.max(0.08, (profile.exitMs / 1000) * 0.72);
  const swapSec = Math.max(0.1, (profile.enterMs / 1000) * 0.75);
  const noticeTravel = isInstant ? 0 : Math.min(8, Math.round(profile.travelPx * 0.9));

  useEffect(() => {
    if (!noticeId) return;
    let remaining = 5500;
    const tick = window.setInterval(() => {
      if (document.hidden || noticeHoveredRef.current) return;
      remaining -= 250;
      if (remaining <= 0) {
        dismissNotice();
      }
    }, 250);
    return () => window.clearInterval(tick);
  }, [dismissNotice, noticeId]);

  const handleNavigate = (next: IntelligencePerspectiveId): void => {
    const meta = INTELLIGENCE_PERSPECTIVES.find((p) => p.id === next);
    navigate(meta?.path ?? '/intelligence');
  };

  if (ws.unavailableError !== null) {
    return (
      <main className={styles.page}>
        <div className={styles.shell}>
          <div className={styles.emptyState}>
            <h1 className={styles.emptyTitle}>Intelligence OS unavailable</h1>
            <p className={styles.emptyBody}>{ws.unavailableError}</p>
          </div>
        </div>
      </main>
    );
  }

  const runningCount = ws.missions.filter((m) => m.status === 'running').length;
  const approvalCount = ws.missions.filter(
    (m) => m.status === 'awaiting_approval' || m.pendingApprovals.length > 0,
  ).length;
  const currentMeta =
    INTELLIGENCE_PERSPECTIVES.find((p) => p.id === activePerspective) ?? INTELLIGENCE_PERSPECTIVES[0];

  const tabCounts: Readonly<Record<IntelligencePerspectiveId, number | undefined>> = {
    overview: ws.attentionQueue.length || undefined,
    missions: ws.missions.length || undefined,
    environment: ws.environments.length || undefined,
    capabilities: ws.capabilities.length || undefined,
    evolution: ws.experiments.length || undefined,
  };

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <header className={styles.headerBand}>
          <div className={styles.headerTop}>
            <div className={styles.identityBlock}>
              <div className={styles.statusRow}>
                <StatusIndicatorDot
                  tone={
                    ws.runtimeTarget === 'server' && ws.serverError
                      ? 'error'
                      : runningCount > 0
                        ? 'success'
                        : approvalCount > 0
                          ? 'warning'
                          : 'brand'
                  }
                  pulse={runningCount > 0}
                />
                <span className={styles.inlineSwapSlot}>
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span
                      key={ws.runtimeTarget}
                      initial={isInstant ? false : { opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={isInstant ? undefined : { opacity: 0 }}
                      transition={{ duration: swapSec, ease: profile.easeOut }}
                    >
                      {ws.runtimeTarget === 'server' ? 'Server Runner' : 'Browser (Local)'}
                    </motion.span>
                  </AnimatePresence>
                </span>
                <span>·</span>
                <span className={styles.tabular}>
                  {runningCount} running · {approvalCount} waiting for approval
                </span>
              </div>

              <h1 className={styles.pageTitle}>Intelligence OS</h1>
              <p className={styles.pageSubtitle}>
                Plan multi-step work, review approvals, verify results with real checks, and keep
                your workspace safe in one place.
              </p>
            </div>

            <div className={styles.headerControls}>
              <div
                ref={runtimeRef}
                role="group"
                aria-label="Where missions run"
                className={styles.segmentedTrack}
              >
                <span
                  ref={runtimeIndicatorRef}
                  className={styles.segmentedIndicator}
                  aria-hidden="true"
                />
                {(
                  [
                    ['local', 'Browser (Local)'],
                    ['server', 'Server Runner'],
                  ] as readonly [RuntimeTarget, string][]
                ).map(([targetId, label]) => (
                  <button
                    key={targetId}
                    type="button"
                    data-runtime={targetId}
                    aria-pressed={ws.runtimeTarget === targetId}
                    className={styles.segmentedOption}
                    onClick={() => ws.setRuntimeTarget(targetId)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className={styles.headerMetaLine}>
                {ws.hostInventory.tools.length} tools ready · {ws.stewards.length} watcher(s) ·{' '}
                {ws.environments.length} workspace scan(s)
              </span>
            </div>
          </div>

          <div className={styles.navWrap}>
            <div
              ref={navRef}
              role="tablist"
              aria-label="Intelligence OS perspectives"
              className={styles.navTrack}
            >
              <span ref={navIndicatorRef} className={styles.navSlider} aria-hidden="true" />
              {INTELLIGENCE_PERSPECTIVES.map((perspective) => {
                const selected = activePerspective === perspective.id;
                const count = tabCounts[perspective.id];
                return (
                  <button
                    key={perspective.id}
                    type="button"
                    role="tab"
                    data-perspective={perspective.id}
                    aria-selected={selected}
                    className={styles.navTab}
                    onClick={() => handleNavigate(perspective.id)}
                  >
                    <span>{perspective.shortLabel}</span>
                    {count !== undefined && <span className={styles.navCount}>{count}</span>}
                  </button>
                );
              })}
            </div>
            <div className={styles.summarySwapSlot}>
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.p
                  key={activePerspective}
                  className={styles.navSummary}
                  initial={isInstant ? false : { opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={isInstant ? undefined : { opacity: 0, y: -2 }}
                  transition={{ duration: swapSec, ease: profile.easeOut }}
                >
                  {currentMeta?.description}
                </motion.p>
              </AnimatePresence>
            </div>
          </div>
        </header>

        <div className={styles.stage}>
          <AnimatePresence mode="sync" initial={false} custom={tabDir}>
            <TabSlidePanel
              key={activePerspective}
              direction={tabDir}
              variants={tabMotion.variants}
              className={styles.stagePanel}
            >
              {activePerspective === 'overview' ? (
                <OverviewCockpit ws={ws} onNavigate={handleNavigate} />
              ) : activePerspective === 'missions' ? (
                <MissionWorkspace ws={ws} onNavigate={handleNavigate} />
              ) : activePerspective === 'environment' ? (
                <EnvironmentWorkspace ws={ws} onNavigate={handleNavigate} />
              ) : activePerspective === 'capabilities' ? (
                <CapabilitiesWorkspace ws={ws} />
              ) : (
                <EvolutionWorkspace ws={ws} />
              )}
            </TabSlidePanel>
          </AnimatePresence>
        </div>
      </div>

      <div className={styles.floatingNoticeWrap} aria-live="polite" aria-atomic="true">
        <AnimatePresence initial={false}>
          {ws.notice && (
            <motion.div
              key={ws.notice.id}
              role="status"
              className={styles.floatingNotice}
              onPointerEnter={() => setNoticeHovered(true)}
              onPointerLeave={() => setNoticeHovered(false)}
              initial={
                isInstant
                  ? { opacity: 0 }
                  : { opacity: 0, y: noticeTravel, scale: 0.97 }
              }
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={
                isInstant
                  ? { opacity: 0, transition: { duration: 0.08, ease: profile.easeOut } }
                  : {
                      opacity: 0,
                      y: Math.round(noticeTravel * 0.6),
                      scale: 0.98,
                      transition: { duration: exitSec, ease: profile.easeOut },
                    }
              }
              transition={{ duration: enterSec, ease: profile.easeOut }}
            >
              <StatusIndicatorDot tone={ws.notice.tone} />
              <span className="flex-1">{ws.notice.text}</span>
              <button
                type="button"
                aria-label="Dismiss notification"
                className={styles.noticeDismiss}
                onClick={ws.dismissNotice}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </main>
  );
}

export default IntelligencePage;
