import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { X } from 'lucide-react';
import { browserApni } from '../apni';
import { APNI_LOCAL_IDENTITY } from '../apni/browser';
import type { ApniMode } from '../apni/types';
import { useAppStore } from '../store';
import { getAnimSpeedProfile, getTabSlideMotion } from '../lib/motion';
import { TabSlidePanel } from '../components/workspace/TabSlidePanel';
import {
  MODE_DESCRIPTIONS,
  OBSERVATORY_LENSES,
  resolveLensFromParam,
  resolveSectionAnchorFromParam,
  type ApniObservatoryView,
  type ControlsSectionAnchor,
  type ObservatoryLens,
} from '../components/apni/apni-types';
import { useSlidingIndicator } from '../components/apni/MotionPrimitives';
import { ObservatoryOverview } from '../components/apni/ObservatoryOverview';
import { IntelligenceFieldViz } from '../components/apni/IntelligenceFieldViz';
import { CompetenceMapViz } from '../components/apni/CompetenceMapViz';
import { EvolutionView } from '../components/apni/EvolutionView';
import { RulesAndControlsView } from '../components/apni/RulesAndControlsView';
import styles from '../components/apni/ApniObservatory.module.css';

const MODES: readonly ApniMode[] = ['off', 'shadow', 'advisory', 'adaptive'];

const EMPTY_INTELLIGENCE: ApniObservatoryView['intelligence'] = {
  resolved: {
    resolved: [],
    unresolvedDimensions: [],
  },
  beliefs: [],
  conflicts: [],
  drift: [],
  note: '',
};
const EMPTY_FRICTION: ApniObservatoryView['friction'] = { events: [], trends: [], proposals: [] };

function lensBadgeCount(
  lens: ObservatoryLens,
  overview: ApniObservatoryView['overview'],
  latest: ApniObservatoryView['latest'],
  proposalCount: number,
): string | null {
  switch (lens) {
    case 'field':
      return overview.relationships.total > 0 ? String(overview.relationships.total) : null;
    case 'competence':
      return overview.competenceCells > 0 ? String(overview.competenceCells) : null;
    case 'evolution': {
      const count = overview.episodes + proposalCount;
      return count > 0 ? String(count) : null;
    }
    case 'controls': {
      if (overview.beliefs.total > 0) return String(overview.beliefs.total);
      if (overview.policies > 0) return `v${latest?.version ?? overview.policies}`;
      return null;
    }
    default:
      return null;
  }
}

export function ApniPage(): JSX.Element {
  const { engine } = useMemo(() => browserApni(), []);
  const userId = APNI_LOCAL_IDENTITY.userId;
  const { tab: tabParam } = useParams<{ tab?: string }>();
  const navigate = useNavigate();
  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = Boolean(useReducedMotion());

  const activeLens = resolveLensFromParam(tabParam);
  const routeAnchor = resolveSectionAnchorFromParam(tabParam);

  const prevLensIndexRef = useRef<number>(OBSERVATORY_LENSES.findIndex((l) => l.id === activeLens));
  const [direction, setDirection] = useState<1 | -1>(1);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState<{ readonly id: number; readonly text: string } | null>(null);
  const [noticeHovered, setNoticeHovered] = useState(false);
  const [focusAnchor, setFocusAnchor] = useState<ControlsSectionAnchor | null>(routeAnchor);
  const [anchorNonce, setAnchorNonce] = useState(0);
  const noticeIdRef = useRef(0);
  const noticeRemainingRef = useRef(0);
  const noticeHoveredRef = useRef(false);

  const modeGroupRef = useRef<HTMLDivElement>(null);
  const lensNavRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    noticeHoveredRef.current = noticeHovered;
  }, [noticeHovered]);

  const refresh = useCallback((): void => {
    setRevision((value) => value + 1);
  }, []);

  const notify = useCallback((message: string): void => {
    noticeIdRef.current += 1;
    noticeRemainingRef.current = 3600;
    setNotice({ id: noticeIdRef.current, text: message });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const tickMs = 250;
    const intervalId = window.setInterval(() => {
      if (noticeHoveredRef.current || document.hidden) return;
      noticeRemainingRef.current -= tickMs;
      if (noticeRemainingRef.current <= 0) {
        setNotice(null);
      }
    }, tickMs);
    return () => window.clearInterval(intervalId);
  }, [notice]);

  useEffect(() => {
    if (routeAnchor) {
      setFocusAnchor(routeAnchor);
      setAnchorNonce((n) => n + 1);
    }
  }, [routeAnchor]);

  const { view, proposalCount } = useMemo(() => {
    void revision;
    const overview = engine.overview(userId);
    const latest = engine.latestPolicy(userId);
    const count = engine.proposalCount(userId);
    const needsOverview = activeLens === 'observatory';
    const needsField = activeLens === 'field';
    const needsCompetence = activeLens === 'competence';
    const needsEvolution = activeLens === 'evolution';
    const needsControls = activeLens === 'controls';

    const nextView: ApniObservatoryView = {
      overview,
      intelligence: needsControls ? engine.userIntelligence(userId) : EMPTY_INTELLIGENCE,
      competence: needsCompetence ? engine.competence(userId) : [],
      relationships: needsField ? engine.relationships(userId) : [],
      timeline: needsOverview || needsEvolution ? engine.timeline(userId, needsOverview ? 5 : 80) : [],
      episodes: needsEvolution ? engine.episodes(userId) : [],
      episodesSinceConsolidation: needsOverview || needsEvolution ? engine.episodesSinceConsolidation(userId) : 0,
      policies: needsControls ? engine.policies(userId) : [],
      latest,
      friction: needsEvolution ? engine.friction(userId) : EMPTY_FRICTION,
      recipes: needsField || needsEvolution || needsControls ? engine.recipes(userId) : [],
      proposals: needsEvolution ? engine.proposals(userId) : [],
      suggestions: needsOverview ? engine.proactiveFor(userId, 'chat') : [],
      controls: engine.controls,
      learningPolicy: engine.learningPolicy,
      meta: needsOverview ? engine.metaPreview(userId) : [],
    };
    return { view: nextView, proposalCount: count };
  }, [activeLens, engine, revision, userId]);

  const navigateLens = useCallback(
    (nextLens: ObservatoryLens, anchor?: ControlsSectionAnchor) => {
      const prevIdx = OBSERVATORY_LENSES.findIndex((l) => l.id === activeLens);
      const nextIdx = OBSERVATORY_LENSES.findIndex((l) => l.id === nextLens);
      setDirection(nextIdx >= prevIdx ? 1 : -1);
      prevLensIndexRef.current = nextIdx;
      setFocusAnchor(anchor ?? null);
      if (anchor) {
        setAnchorNonce((n) => n + 1);
      }
      navigate(nextLens === 'observatory' ? '/apni' : `/apni/${nextLens}`);
    },
    [activeLens, navigate],
  );

  // Sync direction if route param changes via browser history.
  useEffect(() => {
    const nextIdx = OBSERVATORY_LENSES.findIndex((l) => l.id === activeLens);
    if (nextIdx !== prevLensIndexRef.current) {
      setDirection(nextIdx >= prevLensIndexRef.current ? 1 : -1);
      prevLensIndexRef.current = nextIdx;
    }
  }, [activeLens]);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let targetIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      targetIndex = (index + 1) % OBSERVATORY_LENSES.length;
    } else if (event.key === 'ArrowLeft') {
      targetIndex = (index - 1 + OBSERVATORY_LENSES.length) % OBSERVATORY_LENSES.length;
    } else if (event.key === 'Home') {
      targetIndex = 0;
    } else if (event.key === 'End') {
      targetIndex = OBSERVATORY_LENSES.length - 1;
    }
    if (targetIndex === null) return;
    event.preventDefault();
    const nextLens = OBSERVATORY_LENSES[targetIndex];
    navigateLens(nextLens.id);
    const tabs = lensNavRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[targetIndex]?.focus();
  };

  const { indicatorRef: modeSliderRef } = useSlidingIndicator(
    modeGroupRef,
    view.controls.mode,
    '[aria-pressed="true"]',
  );

  const { indicatorRef: lensSliderRef } = useSlidingIndicator(
    lensNavRef,
    activeLens,
    '[aria-selected="true"]',
  );

  const speedProfile = useMemo(() => getAnimSpeedProfile(animSpeed), [animSpeed]);
  const isInstant = reduced || animSpeed === 'instant';

  const tabSlide = useMemo(
    () => getTabSlideMotion(animSpeed, reduced),
    [animSpeed, reduced],
  );

  const currentModeInfo = MODE_DESCRIPTIONS[view.controls.mode];
  const currentLensMeta = OBSERVATORY_LENSES.find((l) => l.id === activeLens) ?? OBSERVATORY_LENSES[0];

  const operationalSummary =
    view.controls.mode === 'off'
      ? 'Learning is paused — every chat uses standard defaults.'
      : view.controls.mode === 'adaptive'
        ? 'Learning is active and applies your confirmed preferences and proven patterns to future replies.'
        : view.controls.mode === 'advisory'
          ? 'Watching runs and preparing helpful recommendations for you to review without changing replies yet.'
          : 'Quietly tracking outcomes while following only the rules you set directly.';

  const renderLensBody = () => {
    switch (activeLens) {
      case 'observatory':
        return <ObservatoryOverview view={view} onNavigateLens={navigateLens} />;
      case 'field':
        return <IntelligenceFieldViz view={view} />;
      case 'competence':
        return <CompetenceMapViz view={view} />;
      case 'evolution':
        return (
          <EvolutionView
            view={view}
            engine={engine}
            userId={userId}
            refresh={refresh}
            onNotify={notify}
          />
        );
      case 'controls':
        return (
          <RulesAndControlsView
            view={view}
            engine={engine}
            userId={userId}
            refresh={refresh}
            onNotify={notify}
            onNavigateLens={navigateLens}
            focusAnchor={focusAnchor}
            anchorNonce={anchorNonce}
          />
        );
    }
  };

  return (
    <div className={styles.page}>
      <div className={styles.shell}>
        <header className={styles.headerBand}>
          <div className={styles.headerTop}>
            <div className={styles.identityBlock}>
              <div className={styles.identityMeta}>
                <span className={styles.statusBeacon} data-mode={view.controls.mode} aria-hidden="true" />
                <span>APNI-X</span>
                <span aria-hidden="true">·</span>
                <span className={styles.inlineSwapSlot}>
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span
                      key={`${view.controls.mode}-label`}
                      initial={isInstant ? false : { opacity: 0, y: 2 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -2 }}
                      transition={{
                        duration: isInstant ? 0 : Math.max(0.11, speedProfile.releaseMs / 1000),
                        ease: speedProfile.easeOut,
                      }}
                    >
                      {currentModeInfo.label} mode
                    </motion.span>
                  </AnimatePresence>
                </span>
                <span aria-hidden="true">·</span>
                <span className={styles.inlineSwapSlot}>
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span
                      key={`${view.controls.mode}-status`}
                      initial={isInstant ? false : { opacity: 0, y: 2 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -2 }}
                      transition={{
                        duration: isInstant ? 0 : Math.max(0.11, speedProfile.releaseMs / 1000),
                        ease: speedProfile.easeOut,
                      }}
                    >
                      {currentModeInfo.shortStatus}
                    </motion.span>
                  </AnimatePresence>
                </span>
              </div>
              <h1 className={styles.pageTitle}>Adaptive Intelligence</h1>
              <div className={styles.summarySwapSlot}>
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.p
                    key={view.controls.mode}
                    className={styles.pageSubtitle}
                    initial={isInstant ? false : { opacity: 0, y: 3 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -2 }}
                    transition={{
                      duration: isInstant ? 0 : Math.max(0.12, speedProfile.enterMs / 1000 * 0.8),
                      ease: speedProfile.easeOut,
                    }}
                  >
                    {operationalSummary}
                  </motion.p>
                </AnimatePresence>
              </div>
            </div>

            <div className={styles.headerActions}>
              <div
                ref={modeGroupRef}
                className={styles.modeSegmented}
                role="group"
                aria-label="Quick APNI mode switcher"
              >
                <span ref={modeSliderRef} className={styles.modeIndicator} aria-hidden="true" />
                {MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={view.controls.mode === mode}
                    className={styles.modeOption}
                    onClick={() => {
                      if (view.controls.mode === mode) return;
                      engine.setMode(mode, userId);
                      refresh();
                      notify(`Mode switched to ${MODE_DESCRIPTIONS[mode].label} (applies on next reply)`);
                    }}
                  >
                    {MODE_DESCRIPTIONS[mode].label}
                  </button>
                ))}
              </div>
              <p className={styles.headerTelemetryLine}>
                {view.overview.policies} rule snapshot(s) · guardrails v{view.learningPolicy.version}
              </p>
            </div>
          </div>

          <div className={styles.lensNavWrap}>
            <nav
              ref={lensNavRef}
              className={styles.lensNav}
              role="tablist"
              aria-label="APNI-X views"
            >
              <span ref={lensSliderRef} className={styles.lensSlider} aria-hidden="true" />
              {OBSERVATORY_LENSES.map((lens, idx) => {
                const count = lensBadgeCount(lens.id, view.overview, view.latest, proposalCount);
                return (
                  <button
                    key={lens.id}
                    type="button"
                    role="tab"
                    aria-selected={activeLens === lens.id}
                    className={styles.lensTab}
                    onClick={() => navigateLens(lens.id)}
                    onKeyDown={(event) => handleTabKeyDown(event, idx)}
                  >
                    <span>{lens.label}</span>
                    {count !== null && <span className={styles.lensCount}>{count}</span>}
                  </button>
                );
              })}
            </nav>
            <div className={styles.summarySwapSlot}>
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.p
                  key={activeLens}
                  className={styles.lensSummary}
                  initial={isInstant ? false : { opacity: 0, y: 2 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={isInstant ? { opacity: 0 } : { opacity: 0, y: -2 }}
                  transition={{
                    duration: isInstant ? 0 : Math.max(0.11, speedProfile.releaseMs / 1000),
                    ease: speedProfile.easeOut,
                  }}
                >
                  {currentLensMeta.summary}
                </motion.p>
              </AnimatePresence>
            </div>
          </div>
        </header>

        <main className={styles.lensStage} aria-label={currentLensMeta.label}>
          {tabSlide.isInstant ? (
            <div key={activeLens} className={styles.lensFrame}>
              {renderLensBody()}
            </div>
          ) : (
            <AnimatePresence mode="sync" custom={direction} initial={false}>
              <TabSlidePanel
                key={activeLens}
                direction={direction}
                variants={tabSlide.variants}
                className={styles.lensFrame}
              >
                {renderLensBody()}
              </TabSlidePanel>
            </AnimatePresence>
          )}
        </main>
      </div>

      <div className={styles.floatingNoticeWrap} aria-live="polite" aria-atomic="true">
        <AnimatePresence>
          {notice && (
            <motion.div
              key={notice.id}
              role="status"
              className={styles.floatingNotice}
              onMouseEnter={() => setNoticeHovered(true)}
              onMouseLeave={() => setNoticeHovered(false)}
              initial={
                tabSlide.isInstant
                  ? { opacity: 1 }
                  : reduced
                    ? { opacity: 0 }
                    : { opacity: 0, y: 10, scale: 0.97 }
              }
              animate={
                tabSlide.isInstant
                  ? { opacity: 1 }
                  : reduced
                    ? { opacity: 1 }
                    : { opacity: 1, y: 0, scale: 1 }
              }
              exit={
                tabSlide.isInstant
                  ? { opacity: 0, transition: { duration: 0 } }
                  : reduced
                    ? { opacity: 0, transition: { duration: 0.08 } }
                    : {
                        opacity: 0,
                        y: 6,
                        scale: 0.98,
                        transition: {
                          duration: Math.max(0.1, speedProfile.exitMs / 1000),
                          ease: speedProfile.easeOut,
                        },
                      }
              }
              transition={{
                duration: tabSlide.isInstant ? 0 : Math.max(0.14, speedProfile.enterMs / 1000),
                ease: speedProfile.easeOut,
              }}
            >
              <span className="flex-1">{notice.text}</span>
              <button
                type="button"
                className={styles.noticeDismiss}
                aria-label="Dismiss notice"
                onClick={() => {
                  setNoticeHovered(false);
                  setNotice(null);
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
