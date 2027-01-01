import { useState, useCallback, useRef, lazy, Suspense } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { ChevronDown, PanelRight, Columns2, Menu, MoreHorizontal } from 'lucide-react';
import { useAppStore } from '../../store';
import { findModel } from '../../constants/model-registry';
import { PROVIDER_META } from '../../constants/provider-meta';
import { ProviderIcon } from '../models/ProviderIcon';
import { useMediaQuery } from '../../hooks/use-media-query';
import { getAnimSpeedProfile } from '../../lib/motion';
import { DynamicIsland } from './DynamicIsland';
import { TrendingNewsTrigger } from '../news/TrendingNewsTrigger';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { soundManager } from '../../lib/sound';
import {
  modelSelectorLoader,
  preloadComparison,
  thinkingOrbsPlaygroundLoader,
  workspacePanelLoader,
} from '../../lib/route-preload';

const ModelSelector = lazy(modelSelectorLoader.load);
const ThinkingOrbsPlayground = lazy(thinkingOrbsPlaygroundLoader.load);
const WorkspacePanel = lazy(workspacePanelLoader.load);
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import styles from './Header.module.css';

export function Header(): JSX.Element {
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [selectorEverOpened, setSelectorEverOpened] = useState(false);
  const [selectorAnchor, setSelectorAnchor] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [playgroundOpen, setPlaygroundOpen] = useState(false);
  const [workspaceEverOpened, setWorkspaceEverOpened] = useState(false);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const paramDrawerOpen = useAppStore((s) => s.paramDrawerOpen);
  const canvasOpen = useAppStore((s) => s.canvasOpen);
  const toggleCanvas = useAppStore((s) => s.toggleCanvas);
  const comparisonMode = useAppStore((s) => s.comparisonMode);
  const setComparisonMode = useAppStore((s) => s.setComparisonMode);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const swarmMode = useAppStore((s) => s.swarmMode);
  const setSwarmMode = useAppStore((s) => s.setSwarmMode);
  const interactionMode = useAppStore((s) => s.interactionMode);
  const setInteractionMode = useAppStore((s) => s.setInteractionMode);
  const isSwarmActive = swarmMode || interactionMode === 'swarm';
  const workspaceOpen = useAppStore((s) => s.workspaceOpen);
  const setWorkspaceOpen = useAppStore((s) => s.setWorkspaceOpen);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const animSpeed = useAppStore((s) => s.animSpeed);
  const reduced = Boolean(useReducedMotion());
  const motionProfile = getAnimSpeedProfile(animSpeed);
  const isInstant = animSpeed === 'instant';
  const noSpatial = isInstant || reduced;
  const swapEnterSec = isInstant ? 0.001 : noSpatial ? 0.09 : Math.max(0.13, (motionProfile.enterMs / 1000) * 0.8);
  const swapExitSec = isInstant ? 0.001 : noSpatial ? 0.06 : Math.max(0.075, (motionProfile.exitMs / 1000) * 0.75);

  const isMobile = useMediaQuery('(max-width: 768px)');
  // Below this width the header cannot hold its secondary actions at a
  // touch-safe size, so they collapse into one overflow menu (A11Y-001).
  const isCompact = useMediaQuery('(max-width: 480px)');

  const model = findModel(selectedModelId);

  const handleToggleSelector = useCallback(() => {
    soundManager.play('ui.click');
    setSelectorEverOpened(true);
    setSelectorOpen((prev) => {
      const next = !prev;
      if (next && modelTriggerRef.current) {
        const r = modelTriggerRef.current.getBoundingClientRect();
        setSelectorAnchor({ left: r.left, top: r.top, width: r.width, height: r.height });
      }
      return next;
    });
  }, []);

  const handleToggleComparison = useCallback(() => {
    soundManager.play('ui.select');
    const next = !comparisonMode;
    if (next && isSwarmActive) {
      setSwarmMode(false);
      setInteractionMode('chat');
    }
    setComparisonMode(next);
  }, [comparisonMode, isSwarmActive, setComparisonMode, setSwarmMode, setInteractionMode]);

  const handleToggleSwarm = useCallback(() => {
    soundManager.play('ui.select');
    // Swarm and comparison are mutually exclusive routing modes.
    const next = !isSwarmActive;
    if (next && comparisonMode) setComparisonMode(false);
    setSwarmMode(next);
    setInteractionMode(next ? 'swarm' : 'chat');
  }, [isSwarmActive, comparisonMode, setSwarmMode, setInteractionMode, setComparisonMode]);

  const providerDisplayName = model ? (PROVIDER_META[model.providerId]?.displayName ?? model.providerId) : null;
  const modelCapabilitiesSummary = model
    ? [
        model.contextWindow >= 1_000_000
          ? `${Math.round(model.contextWindow / 1_000_000)}M ctx`
          : model.contextWindow >= 1_000
            ? `${Math.round(model.contextWindow / 1_000)}k ctx`
            : null,
        model.capabilities?.supportsThinking ? 'Reasoning' : null,
        model.capabilities?.supportsVision ? 'Vision' : null,
        model.capabilities?.supportsFunctionCalling ? 'Tools' : null,
      ].filter(Boolean).join(' · ')
    : '';
  const fullModelLabel = model && providerDisplayName
    ? `${providerDisplayName} · ${model.displayName}`
    : (model?.displayName ?? 'Select model');
  const modelTooltip = modelCapabilitiesSummary
    ? `${fullModelLabel} (${modelCapabilitiesSummary})`
    : fullModelLabel;

  return (
    <>
      <header className={styles.header} data-glass-surface>
        <AnimatePresence>
          {isMobile && !sidebarOpen && (
            <Tooltip>
              <TooltipTrigger asChild>
                <motion.button
                  className={`${styles.menuBtn} t-tap`}
                  type="button"
                  onClick={() => setSidebarOpen(true)}
                  aria-label="Open sidebar"
                  initial={isInstant ? false : { opacity: 0, scale: noSpatial ? 1 : 0.96 }}
                  animate={{ opacity: 1, scale: 1, transition: { duration: swapEnterSec, ease: motionProfile.easeOut } }}
                  exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, scale: noSpatial ? 1 : 0.96, transition: { duration: swapExitSec, ease: motionProfile.easeOut } }}
                >
                  <Menu size={18} aria-hidden="true" />
                </motion.button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Open sidebar</TooltipContent>
            </Tooltip>
          )}
        </AnimatePresence>

        <Tooltip>
          <TooltipTrigger asChild>
            <button
              ref={modelTriggerRef}
              className={`${styles.modelTrigger} t-tap`}
              type="button"
              aria-label={`Select model: ${fullModelLabel}`}
              aria-expanded={selectorOpen}
              onPointerEnter={modelSelectorLoader.preload}
              onFocus={modelSelectorLoader.preload}
              onClick={handleToggleSelector}
            >
              {model && (
                <span className={styles.headerProviderBadge} aria-hidden="true">
                  <ProviderIcon providerId={model.providerId} family={model.family} size={13} />
                </span>
              )}
              {providerDisplayName && (
                <span className={styles.providerPrefix} aria-hidden="true">
                  {providerDisplayName}
                </span>
              )}
              <span className={styles.modelNameSlot}>
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={model?.id ?? 'none'}
                    className={styles.modelName}
                    initial={isInstant ? false : { opacity: 0, y: noSpatial ? 0 : 3 }}
                    animate={{ opacity: 1, y: 0, transition: { duration: swapEnterSec, ease: motionProfile.easeOut } }}
                    exit={isInstant ? { opacity: 0, transition: { duration: 0.001 } } : { opacity: 0, y: noSpatial ? 0 : -3, transition: { duration: swapExitSec, ease: motionProfile.easeOut } }}
                  >
                    {model?.displayName ?? 'Select model'}
                  </motion.span>
                </AnimatePresence>
              </span>
              <span
                className={styles.chevronWrapper}
                data-open={selectorOpen ? 'true' : 'false'}
                aria-hidden="true"
              >
                <ChevronDown size={12} className={styles.chevron} />
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{modelTooltip}</TooltipContent>
        </Tooltip>

        <ErrorBoundary fallback={null}>
          <TrendingNewsTrigger />
        </ErrorBoundary>

        <DynamicIsland />

        <div className={styles.spacer} />

        <div className={styles.headerActions}>
          <span className={styles.divider} />

          {!isCompact && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  className={`${styles.headerAction} t-tap`}
                  type="button"
                  aria-label="Toggle parallel compare"
                  data-active={comparisonMode}
                  onPointerEnter={preloadComparison}
                  onFocus={preloadComparison}
                  onClick={handleToggleComparison}
                >
                  <Columns2 size={16} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Parallel compare</TooltipContent>
            </Tooltip>
          )}
          {!isMobile && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  className={`${styles.headerAction} t-tap`}
                  type="button"
                  aria-label="Toggle canvas"
                  data-active={canvasOpen}
                  onClick={() => {
                    soundManager.play('ui.click');
                    toggleCanvas();
                  }}
                >
                  <PanelRight size={16} aria-hidden="true" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Toggle canvas</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                ref={overflowTriggerRef}
                className={`${styles.headerAction} t-tap`}
                type="button"
                aria-label="More actions"
                aria-haspopup="dialog"
                aria-expanded={workspaceOpen}
                data-active={
                  workspaceOpen
                  || (isCompact && (comparisonMode || isSwarmActive || paramDrawerOpen))
                  || undefined
                }
                onPointerEnter={workspacePanelLoader.preload}
                onFocus={workspacePanelLoader.preload}
                onClick={() => {
                  soundManager.play('ui.click');
                  setWorkspaceEverOpened(true);
                  setWorkspaceOpen(!workspaceOpen);
                }}
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Workspace controls</TooltipContent>
          </Tooltip>
        </div>
      </header>
      <Suspense fallback={null}>
        {(workspaceEverOpened || workspaceOpen) && (
          <WorkspacePanel
            open={workspaceOpen}
            onClose={() => setWorkspaceOpen(false)}
            triggerRef={overflowTriggerRef}
            comparisonMode={comparisonMode}
            onToggleComparison={handleToggleComparison}
            isSwarmActive={isSwarmActive}
            onToggleSwarm={handleToggleSwarm}
            conversationId={activeConversationId}
            onOpenOrbsPlayground={() => {
              soundManager.play('ui.click');
              setPlaygroundOpen(true);
            }}
          />
        )}
        {(selectorEverOpened || selectorOpen) && (
          <ModelSelector open={selectorOpen} onClose={() => setSelectorOpen(false)} anchorRect={selectorAnchor} />
        )}
        {playgroundOpen && (
          <ThinkingOrbsPlayground isOpen={playgroundOpen} onClose={() => setPlaygroundOpen(false)} />
        )}
      </Suspense>
    </>
  );
}
