import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  describeStage,
  displayNameOfAgent,
  formatDurationCompact,
} from '../../lib/agent-runs';
import {
  isActiveAgentRunStatus,
  isTerminalAgentRunStatus,
  type AgentRunStatus,
  type AgentRunView,
  type AgentToolActivity,
  type SwarmRunsState,
  type SwarmStage,
  type WaitingReason,
} from '../../types/swarm/agent-runs';
import styles from './AgentRunsCard.module.css';

export interface AgentRunsCardProps {
  state: SwarmRunsState | null;
  loading?: boolean;
  onCancelRun?: () => void;
  onOpenWorkspace?: () => void;
  defaultExpanded?: boolean;
  compact?: boolean;
  hideHeader?: boolean;
}

type CardViewMode = 'list' | 'detail' | 'merged';
type ToolGlyphKind = 's' | 'f' | 'p' | 't';

const ORB_STAGGER = ['0s', '-1.7s', '-3.1s', '-4.4s', '-2.6s'];

const STATUS_LABEL: Record<AgentRunStatus, string> = {
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

const WAITING_REASON_LABEL: Record<WaitingReason, string> = {
  dependency: 'Waiting for dependency',
  tool: 'Waiting for tool',
  approval: 'Waiting for approval',
  input: 'Waiting for input',
  resources: 'Waiting for execution slot',
  child: 'Waiting for sub-agents',
};

function isStageActive(stage: SwarmStage): boolean {
  return (
    stage === 'queued' ||
    stage === 'planning' ||
    stage === 'running' ||
    stage === 'validating' ||
    stage === 'aggregating' ||
    stage === 'synthesizing'
  );
}

function stageTone(stage: SwarmStage): 'active' | 'done' | 'warn' | 'error' {
  switch (stage) {
    case 'completed':
      return 'done';
    case 'partial':
      return 'warn';
    case 'failed':
    case 'aborted':
      return 'error';
    default:
      return 'active';
  }
}

function SvgGlyph({ kind, size = 14 }: { kind: 's' | 'f' | 'p' | 't' | 'k' | 'b' | 'r' | 'l' | 'd' | 'c' | 'e' | 'w' | 'x'; size?: number }): JSX.Element {
  return (
    <svg
      viewBox={size === 14 ? '0 0 14 14' : `0 0 ${size} ${size}`}
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {kind === 's' && (
        <>
          <circle cx="6" cy="6" r="4" />
          <path d="M9.2 9.2 12 12" />
        </>
      )}
      {kind === 'f' && (
        <>
          <path d="M3.5 1.8h4.6l2.9 2.9v7.5h-7.5z" />
          <path d="M8 1.8v3h3" />
        </>
      )}
      {kind === 'p' && (
        <path d="M9.3 2.7l2 2-6.6 6.6-2.7.7.7-2.7z" />
      )}
      {kind === 't' && (
        <path d="M2.5 4l3 3-3 3M7 10.5h4.5" />
      )}
      {kind === 'k' && (
        <>
          <circle cx="7" cy="7" r="6" />
          <path d="M4.4 7.2l1.8 1.8 3.4-3.8" />
        </>
      )}
      {kind === 'b' && (
        <path d="M1.5 7h4M12 3H9.4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2H12M7.4 7H12" />
      )}
      {kind === 'r' && <path d="M5 2.5 8.5 6 5 9.5" />}
      {kind === 'l' && <path d="M8.5 2.5 5 6l3.5 3.5" />}
      {kind === 'd' && <path d="M2.5 4 5 6.5 7.5 4" />}
      {kind === 'c' && <path d="M2.5 6.5 5 9l4.5-5" />}
      {kind === 'e' && (
        <>
          <circle cx="7" cy="7" r="6" />
          <path d="M7 4.2v3.3M7 9.7h.01" />
        </>
      )}
      {kind === 'w' && (
        <>
          <path d="M7 1.8 12.4 11.2H1.6z" />
          <path d="M7 5.2v3M7 9.7h.01" />
        </>
      )}
      {kind === 'x' && (
        <>
          <circle cx="7" cy="7" r="6" />
          <path d="M4.8 4.8l4.4 4.4M9.2 4.8l-4.4 4.4" />
        </>
      )}
    </svg>
  );
}

function classifyToolGlyph(toolName: string): ToolGlyphKind {
  const n = toolName.toLowerCase();
  if (/search|grep|find|list|glob|browse|query/.test(n)) return 's';
  if (/read|open|fetch|view|cat|inspect|get/.test(n)) return 'f';
  if (/write|edit|patch|create|save|plan|draft|update/.test(n)) return 'p';
  return 't';
}

function AgentOrbIcon({
  status,
  settledTone,
  staggerDelay = '0s',
}: {
  status: 'active' | 'waiting' | 'queued' | 'completed' | 'failed' | 'cancelled' | 'partial';
  settledTone?: 'done' | 'warn' | 'error';
  staggerDelay?: string;
}): JSX.Element {
  const settled = status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'partial';
  const tone = settledTone ?? (status === 'failed' || status === 'cancelled' ? 'error' : status === 'partial' ? 'warn' : 'done');
  const settledGlyph = status === 'failed' ? 'e' : status === 'cancelled' ? 'x' : status === 'partial' ? 'w' : 'k';

  return (
    <span className={styles.ic} data-settled={settled ? 'true' : undefined}>
      <span className={`${styles.icLayer} ${styles.icActive}`}>
        <span
          className={styles.av}
          data-state={status}
          style={{ '--d': staggerDelay } as CSSProperties}
        >
          <span className={styles.ey}>
            <i />
            <i />
          </span>
        </span>
      </span>
      <span className={`${styles.icLayer} ${styles.icDone}`} data-tone={tone}>
        <SvgGlyph kind={settledGlyph} />
      </span>
    </span>
  );
}

function HeaderForkIcon({ stage }: { stage: SwarmStage }): JSX.Element {
  const settled = !isStageActive(stage);
  const tone = stage === 'failed' || stage === 'aborted' ? 'error' : stage === 'partial' ? 'warn' : 'done';
  const glyph = stage === 'failed' ? 'e' : stage === 'aborted' ? 'x' : stage === 'partial' ? 'w' : 'k';

  return (
    <span className={styles.ic} data-settled={settled ? 'true' : undefined}>
      <span className={`${styles.icLayer} ${styles.icActive}`}>
        <SvgGlyph kind="b" />
      </span>
      <span className={`${styles.icLayer} ${styles.icDone}`} data-tone={tone}>
        <SvgGlyph kind={glyph} />
      </span>
    </span>
  );
}

function BlurSwap({
  cacheKey,
  children,
  className,
}: {
  cacheKey: string;
  children: ReactNode;
  className?: string;
}): JSX.Element {
  const currentRef = useRef<{ key: string; node: ReactNode }>({ key: cacheKey, node: children });
  const [exiting, setExiting] = useState<{ key: string; node: ReactNode } | null>(null);

  useEffect(() => {
    if (currentRef.current.key !== cacheKey) {
      setExiting(currentRef.current);
      currentRef.current = { key: cacheKey, node: children };
      const timer = setTimeout(() => setExiting(null), 165);
      return () => clearTimeout(timer);
    }
    currentRef.current = { key: cacheKey, node: children };
    return undefined;
  }, [cacheKey, children]);

  return (
    <span className={`${styles.sw} ${className ?? ''}`}>
      {exiting && (
        <span key={`old-${exiting.key}`} className={`${styles.s} ${styles.sOld}`} aria-hidden="true">
          {exiting.node}
        </span>
      )}
      <span key={`cur-${cacheKey}`} className={styles.s}>
        {children}
      </span>
    </span>
  );
}

function formatAgentElapsed(agent: AgentRunView, nowMs: number): string {
  if (!agent.startedAt) return '—';
  const end = isTerminalAgentRunStatus(agent.status)
    ? (agent.completedAt ?? agent.updatedAt ?? nowMs)
    : nowMs;
  return formatDurationCompact(Math.max(0, end - agent.startedAt));
}

function computeProgress(state: SwarmRunsState): {
  pct: number;
  label: string;
} {
  if (state.tasksTotalCount > 0) {
    const doneTasks = Math.min(state.tasksCompletedCount, state.tasksTotalCount);
    const rawPct = Math.round((doneTasks / state.tasksTotalCount) * 100);
    // Keep active post-processing stages under 100% until synthesis finishes.
    const pct =
      state.stage === 'completed' || state.stage === 'partial'
        ? 100
        : isStageActive(state.stage) && rawPct >= 100
          ? 95
          : rawPct;
    return {
      pct,
      label: `${doneTasks}/${state.tasksTotalCount} tasks`,
    };
  }

  if (state.spawnedAgentCount > 0) {
    const terminalCount = state.completedCount + state.failedCount + state.cancelledCount;
    const rawPct = Math.round((terminalCount / state.spawnedAgentCount) * 100);
    const pct =
      state.stage === 'completed' || state.stage === 'partial'
        ? 100
        : isStageActive(state.stage) && rawPct >= 100
          ? 95
          : rawPct;
    return {
      pct,
      label: `${terminalCount}/${state.spawnedAgentCount} done`,
    };
  }

  return {
    pct: state.stage === 'completed' ? 100 : 0,
    label: state.plannedTaskCount > 0 ? `0/${state.plannedTaskCount} planned` : 'Preparing',
  };
}

function summarizeCompactSynthesis(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 280) return cleaned;
  return `${cleaned.slice(0, 277).trimEnd()}…`;
}

interface OrderedAgentRow {
  agent: AgentRunView;
  indentLevel: number;
}

function orderAgentsHierarchically(state: SwarmRunsState): OrderedAgentRow[] {
  const orderedIds = state.agentOrder.filter((id) => Boolean(state.agentsByTaskId[id]));
  const visible = orderedIds.map((id) => state.agentsByTaskId[id]);
  const byTaskId = new Map<string, AgentRunView>();
  for (const agent of visible) byTaskId.set(agent.taskId, agent);

  const childrenMap = new Map<string, AgentRunView[]>();
  const roots: AgentRunView[] = [];

  for (const agent of visible) {
    const parentTid =
      (agent.parentTaskId && byTaskId.has(agent.parentTaskId) ? agent.parentTaskId : undefined) ??
      (agent.parentAgentId ? state.taskIdByAgentId[agent.parentAgentId] : undefined);

    if (parentTid && parentTid !== agent.taskId && byTaskId.has(parentTid)) {
      const list = childrenMap.get(parentTid) ?? [];
      list.push(agent);
      childrenMap.set(parentTid, list);
    } else {
      roots.push(agent);
    }
  }

  const result: OrderedAgentRow[] = [];
  const visited = new Set<string>();

  const walk = (agent: AgentRunView, indentLevel: number) => {
    if (visited.has(agent.taskId)) return;
    visited.add(agent.taskId);
    result.push({ agent, indentLevel: Math.min(indentLevel, 3) });
    for (const child of childrenMap.get(agent.taskId) ?? []) {
      walk(child, indentLevel + 1);
    }
  };

  for (const root of roots) walk(root, 0);
  for (const agent of visible) walk(agent, 0);
  return result;
}

function summarizeRowActivity(agent: AgentRunView): string {
  if (agent.status === 'waiting' && agent.waitingDetail) return agent.waitingDetail;
  if (agent.status === 'waiting' && agent.waitingReason) return WAITING_REASON_LABEL[agent.waitingReason];
  if (agent.status === 'queued') return agent.waitingDetail || 'Waiting for slot';
  if (agent.status === 'failed' && agent.error?.message) return agent.error.message;
  if (agent.status === 'completed' && agent.result?.summary) return agent.result.summary;
  return agent.currentActivity || agent.taskDescription;
}

function formatToolDuration(tool: AgentToolActivity, nowMs: number): string {
  if (tool.durationMs !== undefined) {
    return tool.durationMs < 1000
      ? `${Math.max(1, Math.round(tool.durationMs))}ms`
      : `${(tool.durationMs / 1000).toFixed(1)}s`;
  }
  if (tool.status === 'waiting_approval') return 'approval';
  const startedAt = tool.startedAt ?? nowMs;
  const elapsedSec = Math.max(0, (nowMs - startedAt) / 1000);
  return `${elapsedSec.toFixed(1)}s`;
}

export function AgentRunsCard({
  state,
  loading = false,
  onCancelRun,
  onOpenWorkspace,
  defaultExpanded = true,
  compact = true,
  hideHeader = false,
}: AgentRunsCardProps): JSX.Element {
  const [view, setView] = useState<CardViewMode>('list');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [showMergedAgents, setShowMergedAgents] = useState(false);
  const [showFullOutput, setShowFullOutput] = useState(false);
  const [vpReady, setVpReady] = useState(false);

  const vpRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const fromViewRef = useRef<'list' | 'merged'>('list');
  const autoMergedForRunRef = useRef<string | null>(null);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const backBtnRef = useRef<HTMLButtonElement | null>(null);

  const hasActiveAgent = useMemo(() => {
    if (!state) return false;
    return Object.values(state.agentsByTaskId).some((a) => isActiveAgentRunStatus(a.status));
  }, [state]);

  const activeClock = Boolean(state && (isStageActive(state.stage) || hasActiveAgent));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!activeClock) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [activeClock]);

  useEffect(() => {
    setSelectedTaskId(null);
    setView('list');
    setShowMergedAgents(false);
    setShowFullOutput(false);
    fromViewRef.current = 'list';
  }, [state?.runId]);

  // Auto-morph from live list to merged summary once synthesis/completion settles.
  useEffect(() => {
    if (!state) return;
    const readyForMerged = state.stage === 'completed' || state.stage === 'partial';
    if (readyForMerged && autoMergedForRunRef.current !== state.runId) {
      autoMergedForRunRef.current = state.runId;
      if (view === 'list') {
        setView('merged');
      }
    }
  }, [state, view]);

  const syncViewportHeight = useCallback(() => {
    const vp = vpRef.current;
    const pane = paneRef.current;
    if (!vp || !pane) return;
    const h = pane.offsetHeight;
    // Skip zero-height measurements (e.g. jsdom) so layout never collapses.
    if (h > 0) {
      vp.style.height = `${h}px`;
    }
  }, []);

  useEffect(() => {
    syncViewportHeight();
    let cancelled = false;
    const r1 = requestAnimationFrame(() => {
      if (cancelled) return;
      requestAnimationFrame(() => {
        if (!cancelled) setVpReady(true);
      });
    });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && paneRef.current) {
      ro = new ResizeObserver(() => syncViewportHeight());
      ro.observe(paneRef.current);
    }

    return () => {
      cancelled = true;
      cancelAnimationFrame(r1);
      ro?.disconnect();
    };
  }, [syncViewportHeight, view, showMergedAgents, selectedTaskId, state]);

  useEffect(() => {
    if (view !== 'detail') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        const returningTaskId = selectedTaskId;
        const targetView = fromViewRef.current;
        setSelectedTaskId(null);
        setView(targetView);
        requestAnimationFrame(() => {
          if (returningTaskId && rowRefs.current[returningTaskId]) {
            rowRefs.current[returningTaskId]?.focus({ preventScroll: true });
          }
        });
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [view, selectedTaskId]);

  const orderedRows = useMemo(() => (state ? orderAgentsHierarchically(state) : []), [state]);
  const selectedAgent = selectedTaskId && state ? state.agentsByTaskId[selectedTaskId] ?? null : null;

  const openDetail = (taskId: string, origin: 'list' | 'merged') => {
    fromViewRef.current = origin;
    setSelectedTaskId(taskId);
    setShowFullOutput(false);
    setView('detail');
    requestAnimationFrame(() => backBtnRef.current?.focus({ preventScroll: true }));
  };

  const handleBack = () => {
    const returningTaskId = selectedTaskId;
    const targetView = fromViewRef.current;
    setSelectedTaskId(null);
    setView(targetView);
    requestAnimationFrame(() => {
      if (returningTaskId && rowRefs.current[returningTaskId]) {
        rowRefs.current[returningTaskId]?.focus({ preventScroll: true });
      }
    });
  };

  if (loading && !state) {
    return (
      <section
        className={styles.card}
        data-compact={String(compact)}
        data-active="true"
        data-borderless={hideHeader ? 'true' : undefined}
        aria-label="Agent runs"
      >
        <div className={styles.hd}>
          <AgentOrbIcon status="active" />
          <span className={styles.ht}>
            <span className={styles.shim}>Loading agent runs</span>
          </span>
        </div>
        <div className={styles.pg} aria-hidden="true">
          <i style={{ '--p': 0.25 } as CSSProperties} />
        </div>
      </section>
    );
  }

  if (!state) {
    return (
      <section
        className={styles.card}
        data-compact={String(compact)}
        data-borderless={hideHeader ? 'true' : undefined}
        aria-label="Agent runs"
      >
        <div className={styles.hd}>
          <span className={styles.ic}>
            <SvgGlyph kind="b" />
          </span>
          <span className={styles.ht}>
            <b className={styles.w}>No Swarm run recorded yet</b>
          </span>
        </div>
        <p className={styles.emptyBody}>
          Start an Agent Swarm task to inspect spawned specialists, live reasoning, tool calls, and merged outputs.
        </p>
      </section>
    );
  }

  const tone = stageTone(state.stage);
  const active = isStageActive(state.stage);
  const { pct, label: progressLabel } = computeProgress(state);
  const activeRunners = state.runningCount + state.startingCount;
  const totalElapsedMs =
    state.startedAt != null
      ? Math.max(0, (state.completedAt ?? (active ? nowMs : state.updatedAt)) - state.startedAt)
      : null;

  const hasMerged =
    Boolean(state.synthesis.finalAnswer) ||
    state.stage === 'completed' ||
    state.stage === 'partial';

  const headerSwapKey = `${state.stage}:${activeRunners}:${state.completedCount}:${state.failedCount}`;
  const headerNode = (() => {
    if (state.stage === 'completed') {
      const total = state.completedCount || state.spawnedAgentCount;
      return (
        <>
          <b className={styles.w}>
            Ran {total} agent{total === 1 ? '' : 's'}
          </b>
          {totalElapsedMs !== null && totalElapsedMs > 0 && (
            <span className={styles.mt}> for {formatDurationCompact(totalElapsedMs)}</span>
          )}
        </>
      );
    }
    if (state.stage === 'partial') {
      return (
        <>
          <b className={styles.w}>Completed with caveats</b>
          <span className={styles.mt}>
            {' '}· {state.completedCount}/{state.spawnedAgentCount}
          </span>
        </>
      );
    }
    if (state.stage === 'failed') {
      return (
        <>
          <b className={styles.w}>Run failed</b>
          {state.failedCount > 0 && (
            <span className={styles.mt}> · {state.failedCount} failed</span>
          )}
        </>
      );
    }
    if (state.stage === 'aborted') {
      return state.error ? (
        <>
          <b className={styles.w}>Agent run stopped</b>
          <span className={styles.mt}> · {state.error}</span>
        </>
      ) : (
        <b className={styles.w}>Agent run cancelled</b>
      );
    }
    if (activeRunners > 0) {
      return (
        <span className={styles.shim}>
          {activeRunners} agent{activeRunners === 1 ? '' : 's'} running
        </span>
      );
    }
    return <span className={styles.shim}>{describeStage(state.stage)}</span>;
  })();

  const liveAnnouncement = active
    ? `${activeRunners} of ${state.spawnedAgentCount || state.plannedTaskCount} agents running`
    : state.stage === 'completed'
      ? `Ran ${state.completedCount || state.spawnedAgentCount} agents`
      : state.stage === 'partial'
        ? 'Swarm completed with caveats'
        : state.stage === 'failed'
          ? 'Swarm run failed'
          : describeStage(state.stage);

  const mergedCount = state.synthesis.includedCount || state.completedCount || state.spawnedAgentCount;
  const mergedSummaryText = state.synthesis.finalAnswer
    ? (compact ? summarizeCompactSynthesis(state.synthesis.finalAnswer) : state.synthesis.finalAnswer)
    : state.stage === 'partial'
      ? `${state.completedCount} of ${state.spawnedAgentCount} agents completed with partial coverage.`
      : `${mergedCount} agent${mergedCount === 1 ? '' : 's'} completed cleanly.`;

  return (
    <section
      className={styles.card}
      data-compact={String(compact)}
      data-active={active ? 'true' : undefined}
      data-borderless={hideHeader ? 'true' : undefined}
      aria-label="Agent runs"
    >
      <div
        ref={vpRef}
        className={`${styles.vp} ${vpReady ? styles.vpReady : ''}`}
      >
        <div key={view} ref={paneRef} className={styles.viewPane}>
          {view === 'detail' && selectedAgent ? (
            <AgentDetailView
              agent={selectedAgent}
              state={state}
              nowMs={nowMs}
              backBtnRef={backBtnRef}
              showFullOutput={showFullOutput}
              onToggleFullOutput={() => setShowFullOutput((v) => !v)}
              onBack={handleBack}
            />
          ) : view === 'merged' && hasMerged ? (
            <div className={`${styles.mv} ${showMergedAgents ? styles.mvOpen : ''}`}>
              <div className={styles.hd}>
                <AgentOrbIcon
                  status={state.stage === 'partial' ? 'partial' : 'completed'}
                  settledTone={state.stage === 'partial' ? 'warn' : 'done'}
                />
                <span className={styles.ht}>
                  <b className={styles.w}>
                    {state.stage === 'partial'
                      ? 'Completed with caveats'
                      : `Merged results from ${mergedCount} agent${mergedCount === 1 ? '' : 's'}`}
                  </b>
                </span>
                <div className={styles.hrCluster}>
                  <span className={styles.hr}>{progressLabel}</span>
                  {onOpenWorkspace && !compact && (
                    <button
                      type="button"
                      className={styles.hdrBtn}
                      onClick={onOpenWorkspace}
                      title="Open Swarm workspace"
                    >
                      Workspace
                    </button>
                  )}
                </div>
              </div>

              <p className={styles.sm}>{mergedSummaryText}</p>

              {(state.synthesis.caveats.length > 0 || state.synthesis.failedTaskTitles.length > 0) && (
                <div className={styles.caveats} role="note">
                  <strong>Caveats</strong>
                  <ul>
                    {state.synthesis.caveats.map((caveat, idx) => (
                      <li key={`${caveat}-${idx}`}>{caveat}</li>
                    ))}
                    {state.synthesis.failedTaskTitles.map((taskTitle) => (
                      <li key={taskTitle}>Task did not complete: {taskTitle}</li>
                    ))}
                  </ul>
                </div>
              )}

              {orderedRows.length > 0 && (
                <div className={styles.mergedActions}>
                  <button
                    type="button"
                    className={styles.tg}
                    aria-expanded={showMergedAgents}
                    onClick={() => setShowMergedAgents((v) => !v)}
                  >
                    <BlurSwap cacheKey={showMergedAgents ? 'hide' : 'show'}>
                      <span>{showMergedAgents ? 'Hide runs' : 'Show runs'}</span>
                    </BlurSwap>
                    <SvgGlyph kind="d" size={10} />
                  </button>
                </div>
              )}

              {showMergedAgents && orderedRows.length > 0 && (
                <div className={styles.rl}>
                  <AgentRowsList
                    rows={orderedRows}
                    nowMs={nowMs}
                    rowRefs={rowRefs}
                    onSelect={(taskId) => openDetail(taskId, 'merged')}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className={styles.rows}>
              {!hideHeader && (
                <>
                  <div className={styles.hd}>
                    <HeaderForkIcon stage={state.stage} />
                    <BlurSwap cacheKey={headerSwapKey} className={styles.ht}>
                      <span>{headerNode}</span>
                    </BlurSwap>
                    <div className={styles.hrCluster}>
                      {totalElapsedMs !== null && totalElapsedMs > 0 && active && (
                        <span className={styles.hr}>{formatDurationCompact(totalElapsedMs)}</span>
                      )}
                      <span className={styles.hr}>{progressLabel}</span>
                      {active && onCancelRun && (
                        <button
                          type="button"
                          className={`${styles.hdrBtn} ${styles.hdrBtnStop}`}
                          onClick={onCancelRun}
                          title="Cancel Swarm run"
                        >
                          Stop
                        </button>
                      )}
                      {onOpenWorkspace && !compact && (
                        <button
                          type="button"
                          className={styles.hdrBtn}
                          onClick={onOpenWorkspace}
                          title="Open Swarm workspace"
                        >
                          Workspace
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    className={styles.pg}
                    data-tone={tone}
                    role="progressbar"
                    aria-label="Swarm completion progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                  >
                    <i style={{ '--p': pct / 100 } as CSSProperties} />
                  </div>
                </>
              )}

              {defaultExpanded && (
                <>
                  {hasMerged && (
                    <div className={styles.mergedActions} style={{ marginTop: 6, marginBottom: 6 }}>
                      <button
                        type="button"
                        className={styles.tg}
                        onClick={() => setView('merged')}
                      >
                        View merged result
                      </button>
                    </div>
                  )}

                  {orderedRows.length === 0 ? (
                    <div className={styles.emptyBody}>
                      {state.error
                        ? state.error
                        : state.plannedTaskCount > 0
                          ? `${state.plannedTaskCount} subtask${state.plannedTaskCount === 1 ? '' : 's'} planned — awaiting dispatch.`
                          : state.planningStatus || 'Decomposing request into specialist sub-tasks…'}
                    </div>
                  ) : (
                    <div className={styles.rowsEnter}>
                      <AgentRowsList
                        rows={orderedRows}
                        nowMs={nowMs}
                        rowRefs={rowRefs}
                        onSelect={(taskId) => openDetail(taskId, 'list')}
                      />
                    </div>
                  )}

                  {state.plannedTaskCount > 0 && orderedRows.length > 0 && (
                    <div className={styles.plannedFoot}>
                      +{state.plannedTaskCount} planned task{state.plannedTaskCount === 1 ? '' : 's'} awaiting dispatch
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">
        {liveAnnouncement}
      </span>
    </section>
  );
}

function AgentRowsList({
  rows,
  nowMs,
  rowRefs,
  onSelect,
}: {
  rows: OrderedAgentRow[];
  nowMs: number;
  rowRefs: MutableRefObject<Record<string, HTMLButtonElement | null>>;
  onSelect: (taskId: string) => void;
}): JSX.Element {
  return (
    <>
      {rows.map(({ agent, indentLevel }, idx) => {
        const activity = summarizeRowActivity(agent);
        const active = agent.status === 'running' || agent.status === 'starting';
        const delay = ORB_STAGGER[idx % ORB_STAGGER.length];

        return (
          <button
            key={agent.taskId}
            ref={(el) => {
              rowRefs.current[agent.taskId] = el;
            }}
            type="button"
            className={styles.rw}
            style={{
              '--n': idx,
              paddingLeft: indentLevel > 0 ? `${8 + indentLevel * 12}px` : undefined,
            } as CSSProperties}
            onClick={() => onSelect(agent.taskId)}
          >
            {indentLevel > 0 && <span className={styles.childBranch} aria-hidden="true" />}
            <AgentOrbIcon
              status={agent.status === 'waiting' || agent.status === 'queued'
                ? agent.status
                : agent.status === 'completed' || agent.status === 'failed' || agent.status === 'cancelled'
                  ? agent.status
                  : 'active'}
              staggerDelay={delay}
            />
            <b className={styles.nm}>{displayNameOfAgent(agent)}</b>
            {agent.role && agent.role !== displayNameOfAgent(agent) && (
              <span className={styles.roleMeta}>{agent.role}</span>
            )}
            {agent.attempts > 1 && (
              <span className={styles.retryPill}>#{agent.attempts}</span>
            )}
            <span
              className={styles.st}
              data-tone={agent.status === 'failed' ? 'error' : undefined}
              title={activity}
            >
              <BlurSwap cacheKey={`${agent.status}:${activity}`}>
                <span className={active ? styles.shim : undefined}>{activity}</span>
              </BlurSwap>
            </span>
            <span className={styles.tm}>{formatAgentElapsed(agent, nowMs)}</span>
            <span className={styles.chv}>
              <SvgGlyph kind="r" size={12} />
            </span>
          </button>
        );
      })}
    </>
  );
}

function AgentDetailView({
  agent,
  state,
  nowMs,
  backBtnRef,
  showFullOutput,
  onToggleFullOutput,
  onBack,
}: {
  agent: AgentRunView;
  state: SwarmRunsState;
  nowMs: number;
  backBtnRef: RefObject<HTMLButtonElement>;
  showFullOutput: boolean;
  onToggleFullOutput: () => void;
  onBack: () => void;
}): JSX.Element {
  const parentTaskId =
    agent.parentTaskId ??
    (agent.parentAgentId ? state.taskIdByAgentId[agent.parentAgentId] : undefined);
  const parentAgent = parentTaskId ? state.agentsByTaskId[parentTaskId] : undefined;
  const active = isActiveAgentRunStatus(agent.status);
  const runningStep = agent.status === 'running' || agent.status === 'starting';

  return (
    <div className={styles.dv}>
      <div className={styles.dh}>
        <button
          ref={backBtnRef}
          type="button"
          className={styles.bk}
          onClick={onBack}
          aria-label="Back to agent list"
        >
          <SvgGlyph kind="l" size={12} />
        </button>
        <AgentOrbIcon
          status={agent.status === 'waiting' || agent.status === 'queued'
            ? agent.status
            : agent.status === 'completed' || agent.status === 'failed' || agent.status === 'cancelled'
              ? agent.status
              : 'active'}
          staggerDelay="-2.2s"
        />
        <b className={styles.dn}>{displayNameOfAgent(agent)}</b>
        <span
          className={styles.ds}
          data-tone={agent.status === 'failed' ? 'error' : undefined}
        >
          <BlurSwap cacheKey={agent.status}>
            <span className={runningStep ? styles.shim : undefined}>
              {STATUS_LABEL[agent.status]}
            </span>
          </BlurSwap>
        </span>
        <span className={styles.dt}>{formatAgentElapsed(agent, nowMs)}</span>
      </div>

      {(parentAgent || agent.role || agent.attempts > 1 || (agent.tokensUsed != null && agent.tokensUsed > 0)) && (
        <div className={styles.sub}>
          {parentAgent && (
            <span>
              Subagent of <span className={styles.pill}>@{displayNameOfAgent(parentAgent)}</span>
            </span>
          )}
          {agent.role && agent.role !== displayNameOfAgent(agent) && <span>{agent.role}</span>}
          {agent.taskTitle && <span>{agent.taskTitle}</span>}
          {agent.attempts > 1 && <span>Attempt {agent.attempts}</span>}
          {agent.tokensUsed != null && agent.tokensUsed > 0 && (
            <span>{agent.tokensUsed.toLocaleString()} tok</span>
          )}
        </div>
      )}

      {(agent.status === 'waiting' || agent.status === 'queued') && (
        <div className={styles.calloutWarn}>
          <strong>
            {agent.waitingReason ? WAITING_REASON_LABEL[agent.waitingReason] : 'Queued'}
          </strong>
          {agent.waitingDetail ? ` — ${agent.waitingDetail}` : ''}
        </div>
      )}

      {agent.error && (
        <div className={styles.calloutErr} role="alert">
          <strong>Failure:</strong> {agent.error.message}
        </div>
      )}

      {agent.error?.normalized && (() => {
        const n = agent.error.normalized;
        const facts: Array<{ label: string; value: string }> = [];
        const add = (label: string, value: unknown): void => {
          if (value === null || value === undefined || value === '') return;
          if (typeof value === 'boolean') {
            facts.push({ label, value: value ? 'yes' : 'no' });
            return;
          }
          facts.push({ label, value: String(value) });
        };
        add('Category', typeof n.category === 'string' ? n.category.replace(/_/g, ' ') : undefined);
        add('Component', n.component);
        add('Operation', n.operation);
        add('Stage', n.stage);
        add('Provider', n.provider);
        add('Model', n.model);
        add('Provider code', n.providerCode ?? n.code);
        add('HTTP status', n.httpStatus);
        add('Retryable', n.retryable);
        add('Retry after (ms)', n.retryAfterMs);
        if (n.recovery) {
          add('Recovery', n.recovery.action.replace(/_/g, ' '));
        }
        return (
          <details className={styles.sec}>
            <summary className={styles.diagSummary}>Failure diagnostics</summary>
            {facts.length > 0 && (
              <dl className={styles.diagGrid}>
                {facts.map((fact) => (
                  <div key={fact.label} className={styles.diagRow}>
                    <dt className={styles.diagLabel}>{fact.label}</dt>
                    <dd className={styles.diagValue}>{fact.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {n.recovery?.reason && (
              <p className={styles.diagNote}>{n.recovery.reason}</p>
            )}
            {n.cause && (
              <p className={styles.diagCause}><b>Cause:</b> {n.cause}</p>
            )}
            {n.stack && (
              <details className={styles.diagStackWrap}>
                <summary className={styles.diagSummary}>Stack trace</summary>
                <pre className={styles.diagStack}>{n.stack}</pre>
              </details>
            )}
          </details>
        );
      })()}

      {agent.reasoning && agent.reasoning.trim().length > 0 && (
        <div className={styles.sec}>
          <div className={styles.lb}>Reasoning</div>
          <p className={styles.rt}>
            {agent.reasoning}
            {active && <i className={styles.cur} aria-hidden="true" />}
          </p>
        </div>
      )}

      {agent.toolCalls.length > 0 && (
        <div className={styles.sec}>
          <div className={styles.lb}>Tool calls</div>
          <ul className={styles.tc}>
            {agent.toolCalls.map((tool, idx) => {
              const toolActive = tool.status === 'running' || tool.status === 'assembling';
              const toolFailed = tool.status === 'failed' || tool.status === 'denied';
              return (
                <li
                  key={tool.callId}
                  className={`${styles.pop} ${toolActive ? styles.tcRun : ''}`}
                  style={{ '--j': idx } as CSSProperties}
                  data-failed={toolFailed ? 'true' : undefined}
                >
                  <SvgGlyph kind={classifyToolGlyph(tool.toolName)} />
                  <span className={styles.tl}>
                    <span>{tool.toolName}</span>
                    {tool.summary && (
                      <span className={styles.mt}> · {tool.summary}</span>
                    )}
                    {tool.error && (
                      <span className={styles.toolErrInline}> · {tool.error}</span>
                    )}
                  </span>
                  <span className={styles.tt}>{formatToolDuration(tool, nowMs)}</span>
                  <span className={styles.ck}>
                    <SvgGlyph kind={toolFailed ? 'e' : 'c'} size={12} />
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className={styles.sec}>
        <div className={styles.lb}>Assigned task</div>
        <p className={styles.rt}>{agent.taskDescription}</p>
      </div>

      {(agent.result || agent.resultSubmitted) && (
        <div className={styles.sec}>
          <div className={styles.lb}>Result</div>
          <p className={styles.rs}>
            {showFullOutput && agent.result?.outputPreview
              ? agent.result.outputPreview
              : agent.result?.summary || 'Result submitted to orchestrator'}
          </p>
          {agent.result?.outputPreview &&
            agent.result.outputPreview.length > (agent.result.summary?.length ?? 0) && (
              <button
                type="button"
                className={styles.previewToggle}
                onClick={onToggleFullOutput}
              >
                {showFullOutput ? 'Show summary' : 'Show full output'}
              </button>
            )}
        </div>
      )}

      {agent.verification && agent.verification.status !== 'unverified' && (
        <div className={styles.sec}>
          <div className={styles.lb}>Verification</div>
          <div className={styles.verHead}>
            <span>{agent.verification.status.replace(/_/g, ' ')}</span>
            {agent.verification.score !== undefined && (
              <span className={styles.tt}>{Math.round(agent.verification.score * 100)}%</span>
            )}
          </div>
          {agent.verification.feedback && (
            <p className={styles.rt}>{agent.verification.feedback}</p>
          )}
        </div>
      )}
    </div>
  );
}
