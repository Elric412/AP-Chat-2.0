import { forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { motion, AnimatePresence, useIsPresent } from 'framer-motion';
import {
  Activity,
  Bot,
  Check,
  ChevronDown,
  Clock,
  Copy,
  GitBranch,
  MessagesSquare,
  Minus,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Table2,
  X,
} from 'lucide-react';
import { useAppStore } from '../../../store';
import { MODEL_REGISTRY, findModel } from '../../../constants/model-registry';
import { PROVIDER_META } from '../../../constants/provider-meta';
import { MAX_SWARM_AGENTS, MIN_SWARM_AGENTS, clampSwarmAgentCount } from '../../../swarm/preferences';
import { formatDurationCompact } from '../../../lib/agent-runs';
import { ProviderIcon } from '../../models/ProviderIcon';
import { useAvailableProviders } from '../../../hooks/use-available-providers';
import { isModelAvailable } from '../../../lib/model-availability';
import { getWorkspaceMotion } from '../../../lib/motion';
import { RunControls } from '../../swarm/RunControls';
import { AgentRunsCard } from '../../swarm/AgentRunsCard';
import { TaskGraphView } from '../../swarm/TaskGraphView';
import { AgentListView } from '../../swarm/AgentCard';
import { BlackboardView } from '../../swarm/BlackboardView';
import { MessageLogView } from '../../swarm/MessageLogView';
import { VerificationTraceView } from '../../swarm/VerificationTraceView';
import { SwarmD3Graph } from '../../swarm/SwarmD3Graph';
import { copyCodeText } from '../../chat/CodeBlock';
import type { ModelEntry, ProviderId } from '../../../types/models';
import styles from './SwarmPanelView.module.css';

interface SwarmPanelViewProps {
  isSwarmActive: boolean;
  onToggleSwarm: () => void;
  onPopoverOpenChange?: (open: boolean) => void;
}

type RolePopoverTarget = 'planner' | 'worker' | null;
type PageMode = 'workspace' | 'configure';
type WorkspaceSubTab = 'runs' | 'graph' | 'agents' | 'board' | 'messages';

const RolePopoverFrame = forwardRef<
  HTMLDivElement,
  {
    label: string;
    wsMotion: ReturnType<typeof getWorkspaceMotion>;
    children: ReactNode;
  }
>(function RolePopoverFrame({ label, wsMotion, children }, ref) {
  const isPresent = useIsPresent();
  const inertAttr: Record<string, string> = !isPresent ? { inert: '' } : {};
  return (
    <motion.div
      ref={ref}
      className={styles.popover}
      role={isPresent ? 'dialog' : undefined}
      aria-label={isPresent ? label : undefined}
      aria-hidden={!isPresent || undefined}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      variants={wsMotion.popover}
      initial="initial"
      animate="animate"
      exit="exit"
      {...inertAttr}
    >
      {children}
    </motion.div>
  );
});

export function SwarmPanelView({
  isSwarmActive,
  onToggleSwarm,
  onPopoverOpenChange,
}: SwarmPanelViewProps): JSX.Element {
  const animSpeed = useAppStore((s) => s.animSpeed);
  const wsMotion = useMemo(() => getWorkspaceMotion(animSpeed), [animSpeed]);
  const swarmPreferences = useAppStore((s) => s.swarmPreferences);
  const setSwarmPreferences = useAppStore((s) => s.setSwarmPreferences);
  const resetSwarmPreferences = useAppStore((s) => s.resetSwarmPreferences);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const webSearchEnabled = useAppStore((s) => s.webSearchEnabled);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const sandboxEnabled = useAppStore((s) => s.sandboxEnabled);
  const setSandboxEnabled = useAppStore((s) => s.setSandboxEnabled);
  const availableProviders = useAvailableProviders();

  const status = useAppStore((s) => s.status);
  const running = useAppStore((s) => s.running);
  const runStartedAt = useAppStore((s) => s.runStartedAt);
  const graph = useAppStore((s) => s.graph);
  const nodeStatus = useAppStore((s) => s.nodeStatus);
  const blackboard = useAppStore((s) => s.blackboard);
  const messages = useAppStore((s) => s.messages);
  const verdicts = useAppStore((s) => s.verdicts);
  const finalAnswer = useAppStore((s) => s.finalAnswer);
  const agentRuns = useAppStore((s) => s.agentRuns);
  const errorMessage = useAppStore((s) => s.errorMessage);
  const abortSwarmRun = useAppStore((s) => s.abortSwarmRun);

  const hasRun =
    running ||
    Boolean(agentRuns) ||
    (graph?.nodes.length ?? 0) > 0 ||
    Boolean(errorMessage);

  const [pageMode, setPageMode] = useState<PageMode>(() => (hasRun ? 'workspace' : 'configure'));
  const [subTab, setSubTab] = useState<WorkspaceSubTab>('runs');
  const [copiedAnswer, setCopiedAnswer] = useState(false);

  const [openRolePopover, setOpenRolePopover] = useState<RolePopoverTarget>(null);
  const [roleQuery, setRoleQuery] = useState('');
  const [roleProvider, setRoleProvider] = useState<ProviderId | 'all'>('all');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const plannerFieldRef = useRef<HTMLDivElement>(null);
  const workerFieldRef = useRef<HTMLDivElement>(null);
  const plannerTriggerRef = useRef<HTMLButtonElement>(null);
  const workerTriggerRef = useRef<HTMLButtonElement>(null);
  const prevRunningRef = useRef(running);

  // Switch automatically to Workspace when a new Swarm run starts.
  useEffect(() => {
    if (running && !prevRunningRef.current) {
      setPageMode('workspace');
      setSubTab('runs');
    }
    prevRunningRef.current = running;
  }, [running]);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!running || !runStartedAt) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [running, runStartedAt]);

  useEffect(() => {
    onPopoverOpenChange?.(openRolePopover !== null);
  }, [openRolePopover, onPopoverOpenChange]);

  // Dismiss open role popover on outside click or Escape before the parent panel closes.
  useEffect(() => {
    if (!openRolePopover) return;
    const activeField = openRolePopover === 'planner' ? plannerFieldRef : workerFieldRef;
    const activeTrigger = openRolePopover === 'planner' ? plannerTriggerRef : workerTriggerRef;

    const handlePointerDown = (e: PointerEvent) => {
      if (activeField.current && !activeField.current.contains(e.target as Node)) {
        setOpenRolePopover(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpenRolePopover(null);
      requestAnimationFrame(() => activeTrigger.current?.focus({ preventScroll: true }));
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [openRolePopover]);

  const counts = useMemo(() => {
    if (agentRuns && agentRuns.tasksTotalCount > 0) {
      return {
        total: agentRuns.tasksTotalCount,
        done: agentRuns.tasksCompletedCount,
        running: agentRuns.runningCount + agentRuns.startingCount,
        waiting: agentRuns.waitingCount + agentRuns.queuedCount,
        failed: agentRuns.failedCount + agentRuns.cancelledCount,
        pending: agentRuns.plannedTaskCount,
      };
    }
    const nodes = graph?.nodes ?? [];
    let done = 0, runningN = 0, failed = 0, pending = 0;
    for (const n of nodes) {
      const st = nodeStatus[n.id] ?? n.status;
      if (st === 'done') done++;
      else if (st === 'running') runningN++;
      else if (st === 'failed') failed++;
      else pending++;
    }
    return { total: nodes.length, done, running: runningN, waiting: 0, failed, pending };
  }, [agentRuns, graph, nodeStatus]);

  const progressPct = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;
  const elapsedMs =
    agentRuns?.startedAt != null
      ? Math.max(0, (agentRuns.completedAt ?? (running ? nowMs : agentRuns.updatedAt)) - agentRuns.startedAt)
      : runStartedAt
        ? Math.max(0, nowMs - runStartedAt)
        : null;

  const nodeTitles = useMemo(() => {
    const map: Record<string, string> = {};
    for (const n of graph?.nodes ?? []) {
      map[String(n.id)] = n.title;
    }
    return map;
  }, [graph]);

  const activeChatModel = useMemo(() => findModel(selectedModelId), [selectedModelId]);
  const plannerModel = useMemo(
    () => (swarmPreferences.plannerModelId ? findModel(swarmPreferences.plannerModelId) : undefined),
    [swarmPreferences.plannerModelId],
  );
  const workerModel = useMemo(
    () => (swarmPreferences.workerModelId ? findModel(swarmPreferences.workerModelId) : undefined),
    [swarmPreferences.workerModelId],
  );

  const effectiveWorkerModel = workerModel ?? activeChatModel;
  const workerSupportsSearch = effectiveWorkerModel?.capabilities.supportsWebSearch === true;

  const textModels = useMemo(
    () => MODEL_REGISTRY.filter((m) => !m.deprecated && !m.modalities.output.includes('image')),
    [],
  );

  const providerTabs = useMemo(() => {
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

  const filteredRoleModels = useMemo(() => {
    const needle = roleQuery.trim().toLowerCase();
    return textModels.filter((m) => {
      if (roleProvider !== 'all' && m.providerId !== roleProvider) return false;
      if (!needle) return true;
      return (
        m.displayName.toLowerCase().includes(needle) ||
        m.id.toLowerCase().includes(needle) ||
        PROVIDER_META[m.providerId].displayName.toLowerCase().includes(needle)
      );
    });
  }, [textModels, roleQuery, roleProvider]);

  const togglePopover = (target: Exclude<RolePopoverTarget, null>) => {
    setRoleQuery('');
    setRoleProvider('all');
    setOpenRolePopover((prev) => (prev === target ? null : target));
  };

  const renderRolePopover = (target: Exclude<RolePopoverTarget, null>) => {
    const currentId = target === 'planner' ? swarmPreferences.plannerModelId : swarmPreferences.workerModelId;
    const label = target === 'planner' ? 'Coordinator & planner model' : 'Workers & synthesizer model';

    const selectModel = (modelId: string | null) => {
      if (target === 'planner') {
        setSwarmPreferences({ plannerModelId: modelId });
      } else {
        setSwarmPreferences({ workerModelId: modelId });
      }
      setOpenRolePopover(null);
    };

    return (
      <RolePopoverFrame label={label} wsMotion={wsMotion}>
        <div className={styles.popoverSearchWrap}>
          <Search size={13} className={styles.popoverSearchIcon} aria-hidden="true" />
          <input
            type="text"
            className={styles.popoverSearch}
            value={roleQuery}
            onChange={(e) => setRoleQuery(e.target.value)}
            placeholder="Search models…"
            aria-label={`Search ${label}`}
            autoFocus
          />
          {roleQuery && (
            <button
              type="button"
              className={styles.popoverClear}
              onClick={() => setRoleQuery('')}
              aria-label="Clear search"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.providerTabs} role="tablist" aria-label="Filter role models by provider">
          <button
            type="button"
            role="tab"
            aria-selected={roleProvider === 'all'}
            data-active={roleProvider === 'all'}
            className={styles.providerTab}
            onClick={() => setRoleProvider('all')}
          >
            {roleProvider === 'all' && (
              <motion.span
                layoutId="swarm-role-provider-pill"
                className={styles.providerTabBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <span className={styles.providerTabLabel}>All</span>
          </button>
          {providerTabs.map((pid) => {
            const active = roleProvider === pid;
            return (
              <button
                key={pid}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active}
                className={styles.providerTab}
                onClick={() => setRoleProvider(pid)}
              >
                {active && (
                  <motion.span
                    layoutId="swarm-role-provider-pill"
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

        <div className={styles.popoverList}>
          <button
            type="button"
            className={styles.popoverOption}
            data-selected={currentId === null}
            onClick={() => selectModel(null)}
          >
            <span className={styles.popoverOptionMain}>
              <span className={styles.popoverOptionName}>Same as active chat model</span>
              <span className={styles.popoverOptionMeta}>
                {activeChatModel?.displayName ?? selectedModelId}
              </span>
            </span>
            {currentId === null && <Check size={14} className={styles.checkIcon} aria-hidden="true" />}
          </button>

          {filteredRoleModels.length === 0 ? (
            <div className={styles.popoverEmpty}>No matching text models.</div>
          ) : (
            filteredRoleModels.map((model: ModelEntry) => {
              const selected = currentId === model.id;
              const ready = availableProviders === null || isModelAvailable(model.providerId, availableProviders);
              return (
                <button
                  key={model.id}
                  type="button"
                  className={styles.popoverOption}
                  data-selected={selected}
                  onClick={() => selectModel(model.id)}
                >
                  <ProviderIcon providerId={model.providerId} family={model.family} size={14} />
                  <span className={styles.popoverOptionMain}>
                    <span className={styles.popoverOptionName}>{model.displayName}</span>
                    <span className={styles.popoverOptionMeta}>
                      {PROVIDER_META[model.providerId].displayName}
                      {!ready ? ' · No key' : ''}
                    </span>
                  </span>
                  {selected && <Check size={14} className={styles.checkIcon} aria-hidden="true" />}
                </button>
              );
            })
          )}
        </div>
      </RolePopoverFrame>
    );
  };

  const count = swarmPreferences.customAgentCount;
  const maxParallel = Math.min(Math.max(2, count), 6);
  const agentCount = agentRuns?.spawnedAgentCount ?? graph?.nodes.length ?? 0;
  const bbCount = Object.keys(blackboard || {}).length;
  const verdictCount = Object.keys(verdicts || {}).length;
  const activeRunners = counts.running + counts.waiting;

  const subTabs: { id: WorkspaceSubTab; label: string; icon: JSX.Element; count?: number }[] = [
    { id: 'runs', label: 'Runs', icon: <Activity size={13} />, count: activeRunners || agentCount || undefined },
    { id: 'graph', label: 'Graph', icon: <GitBranch size={13} />, count: graph?.nodes.length || undefined },
    { id: 'agents', label: 'Agents', icon: <Bot size={13} />, count: agentCount || undefined },
    { id: 'board', label: 'Board', icon: <Table2 size={13} />, count: bbCount || undefined },
    { id: 'messages', label: 'Messages', icon: <MessagesSquare size={13} />, count: (messages.length + verdictCount) || undefined },
  ];

  const handleCopyAnswer = async () => {
    if (!finalAnswer) return;
    const ok = await copyCodeText(finalAnswer);
    if (ok) {
      setCopiedAnswer(true);
      setTimeout(() => setCopiedAnswer(false), 1800);
    }
  };

  return (
    <div className={styles.root}>
      <div className={styles.topBar}>
        <div className={styles.topBarRow}>
          <div className={styles.topBarMeta}>
            <span className={styles.statusBadge} data-status={status}>
              <span className={styles.statusDot} aria-hidden="true" />
              {status}
            </span>
            {elapsedMs !== null && elapsedMs > 0 && (
              <span className={styles.elapsedPill} title="Run duration">
                <Clock size={11} aria-hidden="true" />
                {formatDurationCompact(elapsedMs)}
              </span>
            )}
          </div>

          <div className={styles.enableControl}>
            <span className={styles.enableLabel}>Chat mode</span>
            <button
              type="button"
              role="switch"
              aria-checked={isSwarmActive}
              aria-label="Enable agent swarm"
              data-on={isSwarmActive}
              className={styles.switchBtn}
              onClick={onToggleSwarm}
            >
              <span className={styles.switchThumb} />
            </button>
          </div>
        </div>

        <div className={styles.pageTabSegment} role="tablist" aria-label="Agent swarm views">
          <button
            type="button"
            role="tab"
            aria-selected={pageMode === 'workspace'}
            data-active={pageMode === 'workspace'}
            className={styles.pageTabBtn}
            onClick={() => setPageMode('workspace')}
          >
            {pageMode === 'workspace' && (
              <motion.span
                layoutId="swarm-page-tab"
                className={styles.segmentBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <Activity size={13} className={styles.pageTabIcon} aria-hidden="true" />
            <span className={styles.segmentLabel}>Workspace</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={pageMode === 'configure'}
            data-active={pageMode === 'configure'}
            className={styles.pageTabBtn}
            onClick={() => setPageMode('configure')}
          >
            {pageMode === 'configure' && (
              <motion.span
                layoutId="swarm-page-tab"
                className={styles.segmentBg}
                transition={wsMotion.spring}
                aria-hidden="true"
              />
            )}
            <SlidersHorizontal size={13} className={styles.pageTabIcon} aria-hidden="true" />
            <span className={styles.segmentLabel}>Configure</span>
          </button>
        </div>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        {pageMode === 'workspace' ? (
          <motion.div
            key="swarm-workspace-tab"
            className={styles.workspaceStack}
            variants={wsMotion.disclosure}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            {(hasRun || counts.total > 0) && (
              <div className={styles.progressCard} aria-label="Swarm progress">
                <div className={styles.progressTrack}>
                  <div
                    className={styles.progressFill}
                    data-tone={status === 'done' ? 'done' : status === 'failed' || status === 'aborted' ? 'error' : 'active'}
                    style={{ transform: `scaleX(${Math.max(0, Math.min(100, progressPct)) / 100})` }}
                  />
                </div>
                <div className={styles.progressMeta}>
                  <span className={styles.progressChip} data-tone="done">
                    <span className={styles.progressChipDot} /> {counts.done} done
                  </span>
                  {counts.running > 0 && (
                    <span className={styles.progressChip} data-tone="running">
                      <span className={styles.progressChipDot} /> {counts.running} running
                    </span>
                  )}
                  {counts.waiting > 0 && (
                    <span className={styles.progressChip} data-tone="waiting">
                      <span className={styles.progressChipDot} /> {counts.waiting} waiting
                    </span>
                  )}
                  {counts.pending > 0 && (
                    <span className={styles.progressChip}>
                      <span className={styles.progressChipDot} /> {counts.pending} planned
                    </span>
                  )}
                  {counts.failed > 0 && (
                    <span className={styles.progressChip} data-tone="failed">
                      <span className={styles.progressChipDot} /> {counts.failed} failed
                    </span>
                  )}
                  <span className={styles.progressPct}>{progressPct}%</span>
                </div>
              </div>
            )}

            <div className={styles.runControlsShell}>
              <RunControls />
            </div>

            <div className={styles.subTabsWrap}>
              <nav className={styles.subTabs} role="tablist" aria-label="Swarm observability views">
                {subTabs.map((t) => {
                  const active = subTab === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-active={active}
                      className={styles.subTab}
                      onClick={() => setSubTab(t.id)}
                    >
                      {t.icon}
                      <span>{t.label}</span>
                      {t.count != null && <span className={styles.subTabCount}>{t.count}</span>}
                      {active && (
                        <motion.span
                          layoutId={wsMotion.isInstant ? undefined : 'swarm-ws-subtab'}
                          transition={wsMotion.spring}
                          className={styles.subTabUnderline}
                        />
                      )}
                    </button>
                  );
                })}
              </nav>

              <div className={styles.subTabBody}>
                {subTab === 'runs' && (
                  <div className={styles.subTabBodyPad}>
                    <AgentRunsCard
                      state={agentRuns}
                      onCancelRun={running ? abortSwarmRun : undefined}
                      defaultExpanded
                      compact={false}
                    />
                  </div>
                )}

                {subTab === 'graph' && (
                  !hasRun ? (
                    <div className={styles.guidedEmpty}>
                      <div style={{ width: '100%' }}>
                        <SwarmD3Graph />
                      </div>
                      <h3 className={styles.guidedTitle}>Run your first swarm</h3>
                      <p className={styles.guidedBody}>
                        Describe a multi-step task above. Specialists spawn in parallel, execute tools, and merge into one verified answer.
                      </p>
                    </div>
                  ) : (
                    <div className={styles.subTabBodyPad}>
                      <TaskGraphView />
                    </div>
                  )
                )}

                {subTab === 'agents' && (
                  <div className={styles.subTabBodyPad}>
                    <AgentListView />
                  </div>
                )}

                {subTab === 'board' && (
                  <div className={styles.subTabBodyPad}>
                    <BlackboardView />
                  </div>
                )}

                {subTab === 'messages' && (
                  <div className={styles.messagesPane}>
                    {verdictCount > 0 && (
                      <div className={styles.messagesVerifierWrap}>
                        <VerificationTraceView verdicts={verdicts} nodeTitles={nodeTitles} />
                      </div>
                    )}
                    <MessageLogView />
                  </div>
                )}
              </div>
            </div>

            {finalAnswer && (
              <section className={styles.finalCard} aria-label="Final answer">
                <div className={styles.finalHeader}>
                  <span className={styles.finalTitle}>
                    <Sparkles size={12} aria-hidden="true" />
                    Final answer
                  </span>
                  <button
                    type="button"
                    className={styles.copyBtn}
                    onClick={() => void handleCopyAnswer()}
                  >
                    {copiedAnswer ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                    <span>{copiedAnswer ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <div className={styles.finalAnswerBody}>{finalAnswer}</div>
              </section>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="swarm-configure-tab"
            className={styles.configStack}
            variants={wsMotion.disclosure}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            <section className={styles.section} aria-label="Agent count">
              <div className={styles.sectionHeader}>
                <span className={styles.sectionTitle}>Agent count</span>
                <span className={styles.sectionMeta}>
                  {swarmPreferences.agentCountMode === 'auto'
                    ? `Auto (${MIN_SWARM_AGENTS}–${MAX_SWARM_AGENTS})`
                    : `${count} agents`}
                </span>
              </div>

              <div className={styles.segmented} role="radiogroup" aria-label="Agent count mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={swarmPreferences.agentCountMode === 'auto'}
                  data-active={swarmPreferences.agentCountMode === 'auto'}
                  className={styles.segmentBtn}
                  onClick={() => setSwarmPreferences({ agentCountMode: 'auto' })}
                >
                  {swarmPreferences.agentCountMode === 'auto' && (
                    <motion.span
                      layoutId="swarm-seg-count"
                      className={styles.segmentBg}
                      transition={wsMotion.spring}
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.segmentLabel}>Auto</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={swarmPreferences.agentCountMode === 'custom'}
                  data-active={swarmPreferences.agentCountMode === 'custom'}
                  className={styles.segmentBtn}
                  onClick={() => setSwarmPreferences({ agentCountMode: 'custom' })}
                >
                  {swarmPreferences.agentCountMode === 'custom' && (
                    <motion.span
                      layoutId="swarm-seg-count"
                      className={styles.segmentBg}
                      transition={wsMotion.spring}
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.segmentLabel}>Custom</span>
                </button>
              </div>

              <AnimatePresence initial={false} mode="popLayout">
                {swarmPreferences.agentCountMode === 'auto' ? (
                  <motion.p
                    key="count-auto-helper"
                    className={styles.helperText}
                    variants={wsMotion.disclosure}
                    initial="initial"
                    animate="animate"
                    exit="exit"
                  >
                    {`The planner inspects prompt complexity and picks ${MIN_SWARM_AGENTS}–${MAX_SWARM_AGENTS} specialists automatically.`}
                  </motion.p>
                ) : (
                  <motion.div
                    key="count-custom-box"
                    className={styles.disclosureWrap}
                    variants={wsMotion.disclosure}
                    initial="initial"
                    animate="animate"
                    exit="exit"
                  >
                    <div className={styles.customCountBox}>
                      <div className={styles.stepperRow}>
                        <button
                          type="button"
                          className={styles.stepperBtn}
                          onClick={() =>
                            setSwarmPreferences({ customAgentCount: clampSwarmAgentCount(count - 1) })
                          }
                          disabled={count <= MIN_SWARM_AGENTS}
                          aria-label="Decrease agent count"
                        >
                          <Minus size={14} aria-hidden="true" />
                        </button>
                        <input
                          type="range"
                          className={styles.rangeSlider}
                          min={MIN_SWARM_AGENTS}
                          max={MAX_SWARM_AGENTS}
                          step={1}
                          value={count}
                          onChange={(e) =>
                            setSwarmPreferences({
                              customAgentCount: clampSwarmAgentCount(Number(e.target.value)),
                            })
                          }
                          aria-label="Custom agent count"
                        />
                        <button
                          type="button"
                          className={styles.stepperBtn}
                          onClick={() =>
                            setSwarmPreferences({ customAgentCount: clampSwarmAgentCount(count + 1) })
                          }
                          disabled={count >= MAX_SWARM_AGENTS}
                          aria-label="Increase agent count"
                        >
                          <Plus size={14} aria-hidden="true" />
                        </button>
                      </div>
                      <span className={styles.helperText}>
                        {count} specialists · up to {maxParallel} running in parallel.
                      </span>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </section>

            <section className={styles.section} aria-label="Agent roles and capabilities">
              <span className={styles.sectionTitle}>Agent configuration</span>

              <div ref={plannerFieldRef} className={styles.roleField}>
                <span className={styles.fieldLabel}>Coordinator &amp; planner</span>
                <button
                  ref={plannerTriggerRef}
                  type="button"
                  className={styles.roleTrigger}
                  aria-expanded={openRolePopover === 'planner'}
                  aria-haspopup="dialog"
                  onClick={() => togglePopover('planner')}
                >
                  <span className={styles.roleTriggerLead}>
                    {plannerModel ? (
                      <ProviderIcon providerId={plannerModel.providerId} family={plannerModel.family} size={14} />
                    ) : (
                      activeChatModel && (
                        <ProviderIcon providerId={activeChatModel.providerId} family={activeChatModel.family} size={14} />
                      )
                    )}
                    <span className={styles.roleTriggerText}>
                      {plannerModel
                        ? plannerModel.displayName
                        : `Same as chat (${activeChatModel?.displayName ?? selectedModelId})`}
                    </span>
                  </span>
                  <ChevronDown
                    size={14}
                    className={styles.roleChevron}
                    data-open={openRolePopover === 'planner'}
                    aria-hidden="true"
                  />
                </button>
                <AnimatePresence initial={false}>
                  {openRolePopover === 'planner' && renderRolePopover('planner')}
                </AnimatePresence>
              </div>

              <div ref={workerFieldRef} className={styles.roleField}>
                <span className={styles.fieldLabel}>Workers &amp; synthesizer</span>
                <button
                  ref={workerTriggerRef}
                  type="button"
                  className={styles.roleTrigger}
                  aria-expanded={openRolePopover === 'worker'}
                  aria-haspopup="dialog"
                  onClick={() => togglePopover('worker')}
                >
                  <span className={styles.roleTriggerLead}>
                    {workerModel ? (
                      <ProviderIcon providerId={workerModel.providerId} family={workerModel.family} size={14} />
                    ) : (
                      activeChatModel && (
                        <ProviderIcon providerId={activeChatModel.providerId} family={activeChatModel.family} size={14} />
                      )
                    )}
                    <span className={styles.roleTriggerText}>
                      {workerModel
                        ? workerModel.displayName
                        : `Same as chat (${activeChatModel?.displayName ?? selectedModelId})`}
                    </span>
                  </span>
                  <ChevronDown
                    size={14}
                    className={styles.roleChevron}
                    data-open={openRolePopover === 'worker'}
                    aria-hidden="true"
                  />
                </button>
                <AnimatePresence initial={false}>
                  {openRolePopover === 'worker' && renderRolePopover('worker')}
                </AnimatePresence>
              </div>

              <div className={styles.fieldBlock}>
                <span className={styles.fieldLabel}>Trigger scope</span>
                <div className={styles.segmented} role="radiogroup" aria-label="Swarm trigger scope">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={swarmPreferences.forceSwarm}
                    data-active={swarmPreferences.forceSwarm}
                    className={styles.segmentBtn}
                    onClick={() => setSwarmPreferences({ forceSwarm: true })}
                  >
                    {swarmPreferences.forceSwarm && (
                      <motion.span
                        layoutId="swarm-seg-scope"
                        className={styles.segmentBg}
                        transition={wsMotion.spring}
                        aria-hidden="true"
                      />
                    )}
                    <span className={styles.segmentLabel}>Always swarm</span>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!swarmPreferences.forceSwarm}
                    data-active={!swarmPreferences.forceSwarm}
                    className={styles.segmentBtn}
                    onClick={() => setSwarmPreferences({ forceSwarm: false })}
                  >
                    {!swarmPreferences.forceSwarm && (
                      <motion.span
                        layoutId="swarm-seg-scope"
                        className={styles.segmentBg}
                        transition={wsMotion.spring}
                        aria-hidden="true"
                      />
                    )}
                    <span className={styles.segmentLabel}>Auto-route</span>
                  </button>
                </div>
                <span className={styles.helperText}>
                  {swarmPreferences.forceSwarm
                    ? 'Every prompt in Swarm mode decomposes across agents.'
                    : 'Simple single-step prompts fast-path to one reply without fan-out overhead.'}
                </span>
              </div>

              <div className={styles.toggleRow}>
                <div className={styles.toggleCopy}>
                  <span className={styles.toggleLabel}>Web search for specialists</span>
                  <span className={styles.toggleHint}>
                    {workerSupportsSearch
                      ? 'Allows specialist agents to run live web queries.'
                      : `${effectiveWorkerModel?.displayName ?? 'Selected worker model'} does not support web search.`}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={webSearchEnabled && workerSupportsSearch}
                  aria-label="Web search for specialists"
                  data-on={webSearchEnabled && workerSupportsSearch}
                  disabled={!workerSupportsSearch}
                  className={styles.switchBtn}
                  onClick={() => setWebSearchEnabled(!webSearchEnabled)}
                >
                  <span className={styles.switchThumb} />
                </button>
              </div>

              <div className={styles.toggleRow}>
                <div className={styles.toggleCopy}>
                  <span className={styles.toggleLabel}>Code &amp; files sandbox</span>
                  <span className={styles.toggleHint}>Grants specialists access to workspace tools.</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={sandboxEnabled}
                  aria-label="Code and files sandbox"
                  data-on={sandboxEnabled}
                  className={styles.switchBtn}
                  onClick={() => setSandboxEnabled(!sandboxEnabled)}
                >
                  <span className={styles.switchThumb} />
                </button>
              </div>
            </section>

            <section className={styles.section} aria-label="Advanced swarm settings">
              <button
                type="button"
                className={styles.accordionBtn}
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                <span>Advanced settings</span>
                <span className={styles.accordionChevron} data-open={advancedOpen} aria-hidden="true">
                  <ChevronDown size={15} />
                </span>
              </button>

              <div
                className="t-disclosure"
                data-open={advancedOpen}
                {...(!advancedOpen ? { inert: '' } : {})}
              >
                <div className="t-disclosure-inner">
                  <div className={styles.advancedBody}>
                    <div className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Execution engine</span>
                      <div className={styles.segmented} role="radiogroup" aria-label="Swarm execution engine">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={swarmPreferences.executionMode === 'oqr'}
                          data-active={swarmPreferences.executionMode === 'oqr'}
                          className={styles.segmentBtn}
                          onClick={() => setSwarmPreferences({ executionMode: 'oqr' })}
                        >
                          {swarmPreferences.executionMode === 'oqr' && (
                            <motion.span
                              layoutId="swarm-seg-engine"
                              className={styles.segmentBg}
                              transition={wsMotion.spring}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.segmentLabel}>Adaptive (OQR)</span>
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={swarmPreferences.executionMode === 'legacy'}
                          data-active={swarmPreferences.executionMode === 'legacy'}
                          className={styles.segmentBtn}
                          onClick={() => setSwarmPreferences({ executionMode: 'legacy' })}
                        >
                          {swarmPreferences.executionMode === 'legacy' && (
                            <motion.span
                              layoutId="swarm-seg-engine"
                              className={styles.segmentBg}
                              transition={wsMotion.spring}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.segmentLabel}>Classic roster</span>
                        </button>
                      </div>
                    </div>

                    <div className={styles.toggleRow}>
                      <div className={styles.toggleCopy}>
                        <span className={styles.toggleLabel}>Verify specialist outputs</span>
                        <span className={styles.toggleHint}>Cross-checks sub-agent answers before synthesis.</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={swarmPreferences.enableVerification}
                        aria-label="Verify specialist outputs"
                        data-on={swarmPreferences.enableVerification}
                        className={styles.switchBtn}
                        onClick={() =>
                          setSwarmPreferences({ enableVerification: !swarmPreferences.enableVerification })
                        }
                      >
                        <span className={styles.switchThumb} />
                      </button>
                    </div>

                    <div className={styles.toggleRow}>
                      <div className={styles.toggleCopy}>
                        <span className={styles.toggleLabel}>Adaptive replanning</span>
                        <span className={styles.toggleHint}>Rewrites remaining tasks if a branch stalls.</span>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={swarmPreferences.enableAdaptiveReplanning}
                        aria-label="Adaptive replanning"
                        data-on={swarmPreferences.enableAdaptiveReplanning}
                        className={styles.switchBtn}
                        onClick={() =>
                          setSwarmPreferences({
                            enableAdaptiveReplanning: !swarmPreferences.enableAdaptiveReplanning,
                          })
                        }
                      >
                        <span className={styles.switchThumb} />
                      </button>
                    </div>

                    <div className={styles.fieldBlock}>
                      <span className={styles.fieldLabel}>Task retries</span>
                      <div className={styles.segmented} role="radiogroup" aria-label="Task retries">
                        {([0, 1, 2, 3] as const).map((r) => {
                          const active = swarmPreferences.maxRetriesPerTask === r;
                          return (
                            <button
                              key={r}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              data-active={active}
                              className={styles.segmentBtn}
                              onClick={() => setSwarmPreferences({ maxRetriesPerTask: r })}
                            >
                              {active && (
                                <motion.span
                                  layoutId="swarm-seg-retries"
                                  className={styles.segmentBg}
                                  transition={wsMotion.spring}
                                  aria-hidden="true"
                                />
                              )}
                              <span className={styles.segmentLabel}>{r}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className={styles.advancedFooter}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={resetSwarmPreferences}
                      >
                        <RotateCcw size={13} aria-hidden="true" />
                        Reset defaults
                      </button>
                      <button
                        type="button"
                        className={styles.monitorBtn}
                        onClick={() => setPageMode('workspace')}
                      >
                        <Activity size={13} aria-hidden="true" />
                        Open workspace
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </section>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
