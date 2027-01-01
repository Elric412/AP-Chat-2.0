import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FocusEvent } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { useAppStore } from '../../store';
import {
  EMPTY_AGENT_PLAN,
  buildAgentPlan,
  extractPlanRuntimeContext,
  resolvePlanOutcome,
  type AgentPlan,
  type AgentPlanGroup,
  type AgentPlanOutcome,
  type AgentPlanStatus,
  type AgentPlanTask,
} from '../../lib/agent-plan';
import { EASE_OUT } from '../../lib/motion';
import styles from './AgentPlanPanel.module.css';

const COLLAPSE_DELAY_MS = 4000;
const COMPLETION_HOLD_MS = 1500;
const ANNOUNCE_DELAY_MS = 900;

interface PanelState {
  expanded: boolean;
  pinned: boolean;
  dismissed: boolean;
}

const INITIAL_PANEL_STATE: PanelState = { expanded: false, pinned: false, dismissed: false };
const PANEL_STATES = new Map<string, PanelState>();

function readPanelState(conversationId: string): PanelState {
  return PANEL_STATES.get(conversationId) ?? INITIAL_PANEL_STATE;
}

function statusLabel(task: AgentPlanTask): string {
  switch (task.status) {
    case 'done':
      return 'Completed';
    case 'active':
      return 'In progress';
    case 'waiting':
      return 'Waiting for approval';
    case 'failed':
      return task.failureReason ? `Failed: ${task.failureReason}` : 'Failed';
    case 'skipped':
      return 'Skipped';
    case 'cancelled':
      return 'Stopped';
    case 'interrupted':
      return 'Ended before completion';
    default:
      return 'Pending';
  }
}

function outcomeBadgeLabel(outcome: AgentPlanOutcome): string {
  switch (outcome) {
    case 'not_started':
      return 'Not started';
    case 'preparing':
      return 'Preparing';
    case 'running':
      return 'Running';
    case 'waiting_for_approval':
      return 'Approval required';
    case 'paused':
      return 'Paused';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'interrupted':
      return 'Interrupted';
    case 'cancelled':
      return 'Stopped';
  }
}

function dependencyLabel(status: AgentPlanStatus): string {
  switch (status) {
    case 'done':
      return 'done';
    case 'active':
      return 'in progress';
    case 'waiting':
      return 'waiting for approval';
    case 'failed':
      return 'failed';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
      return 'stopped';
    case 'interrupted':
      return 'not finished';
    default:
      return 'pending';
  }
}

function stepBreakdown(plan: AgentPlan): string {
  const parts: string[] = [`${plan.done} of ${plan.total} done`];
  if (plan.activeCount > 0) parts.push(`${plan.activeCount} active`);
  if (plan.waitingCount > 0) parts.push(`${plan.waitingCount} waiting`);
  if (plan.failedCount > 0) parts.push(`${plan.failedCount} failed`);
  if (plan.interruptedCount > 0) parts.push(`${plan.interruptedCount} interrupted`);
  if (plan.pendingCount > 0) parts.push(`${plan.pendingCount} pending`);
  return parts.join(' · ');
}

function describeProgress(plan: AgentPlan, outcome: AgentPlanOutcome, swarm: boolean): string {
  if (plan.total === 0) return '';
  const base = `${plan.done} of ${plan.total} steps completed`;
  if (outcome === 'failed') {
    return `${base}. ${plan.failedCount} step${plan.failedCount === 1 ? '' : 's'} failed.`;
  }
  if (outcome === 'waiting_for_approval') {
    return `${base}. Waiting for approval.`;
  }
  if (outcome === 'paused') {
    return `${base}. Execution paused.`;
  }
  if (outcome === 'interrupted') {
    return `${base}. Run ended before all steps finished.`;
  }
  if (outcome === 'cancelled') return `${base}. Execution was stopped.`;
  if (outcome === 'not_started') return `${plan.total} steps queued.`;
  if (outcome === 'preparing') return `Preparing ${plan.total} steps.`;
  if (swarm && plan.agentsWorking > 0) {
    return `${base}. ${plan.agentsWorking} agent${plan.agentsWorking === 1 ? '' : 's'} working.`;
  }
  return base;
}

function ProgressIcon({
  plan,
  outcome,
  complete,
}: {
  plan: AgentPlan;
  outcome: AgentPlanOutcome;
  complete: boolean;
}) {
  const ratio = complete ? 1 : plan.total > 0 ? plan.done / plan.total : 0;
  return (
    <svg className={styles.prog} viewBox="0 0 16 16" aria-hidden="true" data-outcome={outcome}>
      {outcome === 'running' && (
        <>
          <circle className={styles.dash} cx="8" cy="8" r="6.75" pathLength={28} />
          <circle
            className={styles.pie}
            cx="8"
            cy="8"
            r="2.4"
            pathLength={1}
            style={{ '--p': ratio } as CSSProperties}
          />
        </>
      )}
      {outcome === 'preparing' && (
        <>
          <circle className={styles.progRingMuted} cx="8" cy="8" r="6.75" />
          <circle className={styles.progDot} cx="8" cy="8" r="2.2" />
        </>
      )}
      {outcome === 'not_started' && (
        <circle className={styles.progRingMuted} cx="8" cy="8" r="6.75" />
      )}
      {(outcome === 'waiting_for_approval' || outcome === 'paused') && (
        <>
          <circle className={styles.progRing} cx="8" cy="8" r="6.75" />
          <path className={styles.progGlyph} d="M6.4 5.6v4.8M9.6 5.6v4.8" />
        </>
      )}
      {outcome === 'cancelled' && (
        <>
          <circle className={styles.progRing} cx="8" cy="8" r="6.75" />
          <rect className={styles.progStopBox} x="5.6" y="5.6" width="4.8" height="4.8" rx="0.9" />
        </>
      )}
      {outcome === 'failed' && (
        <>
          <circle className={styles.progRing} cx="8" cy="8" r="6.75" />
          <path className={styles.progGlyph} d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" />
        </>
      )}
      {outcome === 'interrupted' && (
        <>
          <circle className={styles.progRing} cx="8" cy="8" r="6.75" />
          <path className={styles.progGlyph} d="M8 5.2v3.6M8 10.9v.3" />
        </>
      )}
      {outcome === 'completed' && (
        <>
          <circle className={styles.solid} cx="8" cy="8" r="6.75" />
          <path className={styles.progCheck} d="M5.2 8.2l1.9 1.9 3.7-4" />
        </>
      )}
    </svg>
  );
}

function TaskIcon() {
  return (
    <svg className={styles.icon} viewBox="0 0 16 16" aria-hidden="true">
      <circle className={styles.dash} cx="8" cy="8" r="6.75" pathLength={28} />
      <circle className={styles.ring} cx="8" cy="8" r="6.75" />
      <path className={styles.check} d="M5.2 8.2l1.9 1.9 3.7-4" pathLength={1} />
      <g className={styles.arrow}>
        <path d="M4.8 8h6.4M8.6 5.6L11 8l-2.4 2.4" />
      </g>
      <path className={styles.x} d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" pathLength={1} />
      <path className={styles.skip} d="M4.6 11.4L11.4 4.6" />
      <g className={styles.waiting}>
        <path d="M6.3 5.8v4.4M9.7 5.8v4.4" />
      </g>
      <g className={styles.stop}>
        <path d="M8 5.2v3.6M8 10.9v.3" />
      </g>
    </svg>
  );
}

function TaskRows({ tasks }: { tasks: readonly AgentPlanTask[] }) {
  const reduceMotion = useReducedMotion();
  return (
    <ul role="list" className={styles.list}>
      <AnimatePresence initial={false} mode="popLayout">
        {tasks.map((task, index) => (
          <motion.li
            key={task.id}
            data-task-id={task.id}
            layout={reduceMotion ? false : 'position'}
            className={styles.row}
            data-status={task.status}
            {...(task.status === 'active' ? { 'aria-current': 'step' as const } : {})}
            initial={reduceMotion ? false : { opacity: 0, y: 4 }}
            animate={{
              opacity: 1,
              y: 0,
              transition: { duration: 0.24, ease: EASE_OUT, delay: Math.min(index, 8) * 0.03 },
            }}
            exit={{ opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
            transition={{ duration: 0.24, ease: EASE_OUT }}
          >
            <TaskIcon />
            <span className={styles.textCol}>
              <span className={styles.label}>{task.label}</span>
              {(task.dependsOn?.length ?? 0) > 0 && (
                <span className={styles.deps}>
                  After {task.dependsOn!.map((dependency) => `${dependency.label} (${dependencyLabel(dependency.status)})`).join(', ')}
                </span>
              )}
              {task.failureReason && task.status === 'failed' && (
                <span className={styles.reason}>{task.failureReason}</span>
              )}
            </span>
            <span className={styles.sr}>
              {statusLabel(task)}
              {task.evidenceCount
                ? `, backed by ${task.evidenceCount} recorded tool call${task.evidenceCount === 1 ? '' : 's'}`
                : ''}
            </span>
          </motion.li>
        ))}
      </AnimatePresence>
    </ul>
  );
}

function SwarmGroups({ groups }: { groups: readonly AgentPlanGroup[] }) {
  return (
    <>
      {groups.map((group) => (
        <section key={group.agentId} className={styles.group}>
          <p className={styles.groupHead}>
            <span>{group.agentLabel}</span>
            <span className={styles.groupCount}>
              {group.done} of {group.total}
            </span>
          </p>
          <TaskRows tasks={group.tasks} />
        </section>
      ))}
    </>
  );
}

interface AgentPlanPanelProps {
  conversationId: string;
  onApproveToolCall?: (messageId: string, toolCallId: string) => void;
  onDenyToolCall?: (messageId: string, toolCallId: string) => void;
  onRetry?: (messageId: string) => void;
}

export function AgentPlanPanel({
  conversationId,
  onApproveToolCall,
  onDenyToolCall,
  onRetry,
}: AgentPlanPanelProps): JSX.Element {
  const headingId = useId();
  const listId = useId();

  const mode = useAppStore((s) => s.interactionMode);
  const planSteps = useAppStore((s) => s.getPlanFor(conversationId));
  const graph = useAppStore((s) => s.graph);
  const nodeStatus = useAppStore((s) => s.nodeStatus);
  const messageRevision = useAppStore((s) => {
    const branch = s.getActiveBranchMessages();
    const last = branch[branch.length - 1];
    return `${branch.length}:${last?.id ?? ''}:${last?._clock ?? 0}:${last?.status ?? ''}`;
  });
  const userTurns = useAppStore((s) => {
    let turns = 0;
    for (const message of s.getActiveBranchMessages()) {
      if (message.role === 'user') turns += 1;
    }
    return turns;
  });

  const swarm = mode === 'swarm';
  const modeVisible = mode === 'agent' || mode === 'swarm';

  const runtimeCtx = useMemo(() => {
    return extractPlanRuntimeContext(useAppStore.getState().getActiveBranchMessages());
    // messageRevision triggers transcript re-reads without subscribing to message objects directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messageRevision]);

  const livePlan = useMemo<AgentPlan>(() => {
    return buildAgentPlan({
      mode: swarm ? 'swarm' : 'agent',
      planSteps,
      messages: planSteps.length > 0 ? [] : useAppStore.getState().getActiveBranchMessages(),
      swarm: swarm ? { graph, nodeStatus } : null,
      outcome: runtimeCtx.outcome,
      reason: runtimeCtx.reason,
    });
    // messageRevision triggers transcript fallback reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planSteps, graph, nodeStatus, swarm, messageRevision, runtimeCtx]);

  const [panel, setPanel] = useState<PanelState>(() => readPanelState(conversationId));

  useEffect(() => {
    setPanel(readPanelState(conversationId));
  }, [conversationId]);

  useEffect(() => {
    PANEL_STATES.set(conversationId, panel);
  }, [conversationId, panel]);

  const lastPlan = useRef<AgentPlan>(EMPTY_AGENT_PLAN);
  if (livePlan.total > 0) lastPlan.current = livePlan;
  const plan = modeVisible ? livePlan : lastPlan.current;

  const displayOutcome = resolvePlanOutcome(plan, runtimeCtx);
  const complete = plan.total > 0 && plan.done === plan.total && displayOutcome === 'completed';
  const activeTask = plan.tasks.find((task) => task.status === 'active') ?? null;
  const activeIndex = activeTask ? plan.tasks.indexOf(activeTask) + 1 : 0;
  const waitingTask = plan.tasks.find((task) => task.status === 'waiting') ?? null;
  const waitingIndex = waitingTask ? plan.tasks.indexOf(waitingTask) + 1 : 0;
  const failedTask = plan.tasks.find((task) => task.status === 'failed') ?? null;
  const failedIndex = failedTask ? plan.tasks.indexOf(failedTask) + 1 : 0;
  const visible = modeVisible && plan.total > 0 && !panel.dismissed;

  const timers = useRef<{ collapse: number | null; completion: number | null }>({
    collapse: null,
    completion: null,
  });
  const insideRef = useRef(false);
  const pinnedRef = useRef(panel.pinned);
  pinnedRef.current = panel.pinned;
  const blockingRef = useRef(plan.failedCount > 0 || displayOutcome === 'waiting_for_approval');
  blockingRef.current = plan.failedCount > 0 || displayOutcome === 'waiting_for_approval';
  const activeRef = useRef(plan.activeCount);
  activeRef.current = plan.activeCount;

  const clearTimer = useCallback((key: 'collapse' | 'completion') => {
    const id = timers.current[key];
    if (id !== null) {
      window.clearTimeout(id);
      timers.current[key] = null;
    }
  }, []);

  const armCollapse = useCallback(() => {
    clearTimer('collapse');
    if (pinnedRef.current || blockingRef.current) return;
    timers.current.collapse = window.setTimeout(() => {
      timers.current.collapse = null;
      if (pinnedRef.current || blockingRef.current || activeRef.current > 0) return;
      if (insideRef.current || document.visibilityState === 'hidden') return;
      setPanel((prev) => (prev.pinned ? prev : { ...prev, expanded: false }));
    }, COLLAPSE_DELAY_MS);
  }, [clearTimer]);

  useEffect(
    () => () => {
      clearTimer('collapse');
      clearTimer('completion');
    },
    [clearTimer],
  );

  const previousSignature = useRef<string | null>(null);
  useEffect(() => {
    const signature = plan.signature;
    if (previousSignature.current === signature) return;
    previousSignature.current = signature;
    if (!signature) return;
    setPanel((prev) => (prev.dismissed ? { ...prev, dismissed: false } : prev));
    if (pinnedRef.current || blockingRef.current) return;
    setPanel((prev) => (prev.expanded ? prev : { ...prev, expanded: true }));
    if (plan.activeCount === 0) armCollapse();
  }, [plan.signature, planSteps, plan.activeCount, armCollapse]);

  useEffect(() => {
    if (plan.failedCount === 0 && displayOutcome !== 'waiting_for_approval') return;
    clearTimer('collapse');
    clearTimer('completion');
    setPanel((prev) => (prev.expanded ? prev : { ...prev, expanded: true }));
  }, [plan.failedCount, displayOutcome, clearTimer]);

  const wasComplete = useRef(false);
  useEffect(() => {
    if (wasComplete.current === complete) return;
    wasComplete.current = complete;
    if (!complete) return;
    clearTimer('collapse');
    if (pinnedRef.current) return;
    setPanel((prev) => (prev.expanded ? prev : { ...prev, expanded: true }));
    timers.current.completion = window.setTimeout(() => {
      timers.current.completion = null;
      if (pinnedRef.current) return;
      setPanel((prev) => (prev.expanded ? { ...prev, expanded: false } : prev));
    }, COMPLETION_HOLD_MS);
  }, [complete, clearTimer]);

  useEffect(() => {
    if (displayOutcome === 'running' || displayOutcome === 'waiting_for_approval' || complete) return;
    if (pinnedRef.current || plan.failedCount > 0) return;
    armCollapse();
  }, [displayOutcome, complete, plan.failedCount, armCollapse]);

  const previousTurns = useRef(userTurns);
  useEffect(() => {
    if (previousTurns.current === userTurns) return;
    previousTurns.current = userTurns;
    previousSignature.current = null;
    setPanel((prev) => ({ ...prev, dismissed: true }));
  }, [userTurns]);

  const activeId = activeTask?.id ?? null;
  const scrollerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!panel.expanded || !activeId) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const row = Array.from(scroller.querySelectorAll<HTMLLIElement>('[data-task-id]')).find(
      (el) => el.dataset.taskId === activeId,
    );
    if (!row) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < scroller.scrollTop) scroller.scrollTop = Math.max(0, top - 8);
    else if (bottom > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = bottom - scroller.clientHeight + 8;
    }
  }, [activeId, panel.expanded, plan.signature]);

  const [announcement, setAnnouncement] = useState('');
  useEffect(() => {
    if (!visible || plan.total === 0) {
      setAnnouncement('');
      return;
    }
    const id = window.setTimeout(
      () => setAnnouncement(describeProgress(plan, displayOutcome, swarm)),
      ANNOUNCE_DELAY_MS,
    );
    return () => window.clearTimeout(id);
  }, [visible, plan, displayOutcome, swarm]);

  const toggle = useCallback(() => {
    clearTimer('collapse');
    clearTimer('completion');
    insideRef.current = true;
    setPanel((prev) => ({ ...prev, pinned: true, expanded: !prev.expanded }));
  }, [clearTimer]);

  const handlePointerEnter = useCallback(() => {
    insideRef.current = true;
    clearTimer('collapse');
  }, [clearTimer]);

  const handlePointerLeave = useCallback(() => {
    if (!insideRef.current) return;
    insideRef.current = false;
    if (!pinnedRef.current) armCollapse();
  }, [armCollapse]);

  const handleFocusIn = useCallback(() => {
    insideRef.current = true;
    clearTimer('collapse');
  }, [clearTimer]);

  const handleFocusOut = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget as Node | null;
      if (next && event.currentTarget.contains(next)) return;
      insideRef.current = false;
      if (!pinnedRef.current) armCollapse();
    },
    [armCollapse],
  );

  const headLabel = panel.expanded
    ? 'Plan'
    : activeTask?.label
      ?? waitingTask?.label
      ?? failedTask?.label
      ?? (displayOutcome === 'cancelled'
        ? 'Plan stopped'
        : displayOutcome === 'paused'
          ? 'Plan paused'
          : displayOutcome === 'waiting_for_approval'
            ? 'Approval needed'
            : displayOutcome === 'interrupted'
              ? 'Plan interrupted'
              : displayOutcome === 'failed'
                ? 'Plan failed'
                : displayOutcome === 'preparing'
                  ? 'Preparing plan'
                  : displayOutcome === 'not_started'
                    ? (plan.tasks[0]?.label ?? 'Plan ready')
                    : complete
                      ? 'Plan complete'
                      : plan.tasks.find((task) => task.status === 'pending')?.label ?? 'Plan');

  const metaLabel = panel.expanded
    ? complete
      ? `All ${plan.total} completed`
      : `${plan.done} of ${plan.total} completed`
    : activeTask
      ? `Step ${activeIndex} of ${plan.total}`
      : waitingTask
        ? `Waiting · Step ${waitingIndex} of ${plan.total}`
        : failedTask
          ? `Failed at step ${failedIndex} of ${plan.total}`
          : displayOutcome === 'cancelled' || displayOutcome === 'paused' || displayOutcome === 'interrupted'
            ? `${plan.done} of ${plan.total} done`
            : displayOutcome === 'not_started'
              ? `Not started · ${plan.total} steps`
              : displayOutcome === 'preparing'
                ? `Preparing · ${plan.total} steps`
                : `${plan.done} of ${plan.total} completed`;

  const percent = plan.total > 0 ? Math.round((plan.done / plan.total) * 100) : 0;
  const showMeter =
    (plan.done > 0 || displayOutcome === 'running') &&
    displayOutcome !== 'not_started' &&
    displayOutcome !== 'preparing';

  const statusNote = useMemo(() => {
    if (plan.reason) return plan.reason;
    if (failedTask?.failureReason) return failedTask.failureReason;
    if (displayOutcome === 'cancelled') {
      return plan.done === 0
        ? 'Execution was stopped before any steps completed. Send a new prompt to run again.'
        : `Execution stopped after ${plan.done} of ${plan.total} steps. Send a new prompt to continue.`;
    }
    if (displayOutcome === 'paused') {
      return `Execution paused at ${plan.done} of ${plan.total} steps.`;
    }
    if (displayOutcome === 'interrupted') {
      return `The turn ended after ${plan.done} of ${plan.total} steps without completing the remaining steps.`;
    }
    return null;
  }, [plan.reason, plan.done, plan.total, failedTask, displayOutcome]);

  const canApprove = Boolean(
    displayOutcome === 'waiting_for_approval' &&
    runtimeCtx.pendingApproval &&
    onApproveToolCall &&
    onDenyToolCall,
  );
  const canRetry = Boolean(
    displayOutcome === 'failed' &&
    runtimeCtx.retryableMessageId &&
    onRetry,
  );
  const showSummaryBar =
    panel.expanded &&
    (displayOutcome !== 'running' || Boolean(statusNote) || canApprove || canRetry);

  const eyebrowLabel = !panel.expanded
    ? displayOutcome === 'waiting_for_approval'
      ? 'Action required'
      : displayOutcome === 'failed'
        ? 'Failed'
        : displayOutcome === 'cancelled'
          ? 'Stopped'
          : displayOutcome === 'paused'
            ? 'Paused'
            : displayOutcome === 'interrupted'
              ? 'Interrupted'
              : complete
                ? 'Objective complete'
                : displayOutcome === 'running' || activeTask
                  ? 'Current objective'
                  : 'Plan'
    : null;

  return (
    <div
      className={styles.clip}
      data-visible={visible}
      aria-hidden={!visible}
      ref={(node) => {
        if (node) (node as HTMLElement & { inert: boolean }).inert = !visible;
      }}
    >
      <div className={styles.clipInner}>
        {plan.total > 0 && (
          <section
            className={styles.card}
            data-expanded={panel.expanded}
            data-complete={complete}
            data-outcome={displayOutcome}
            aria-labelledby={headingId}
            onPointerEnter={handlePointerEnter}
            onPointerLeave={handlePointerLeave}
            onFocus={handleFocusIn}
            onBlur={handleFocusOut}
          >
            <h2 id={headingId} className={styles.sr}>
              Agent plan
            </h2>
            <span className={styles.sr} role="status" aria-live="polite">
              {announcement}
            </span>

            <div className={styles.headWrap}>
              <button
                type="button"
                className={styles.head}
                aria-expanded={panel.expanded}
                aria-controls={listId}
                onClick={toggle}
              >
                <ProgressIcon plan={plan} outcome={displayOutcome} complete={complete} />
                <span className={styles.titleSlot}>
                  {eyebrowLabel && (
                    <span className={styles.eyebrow} data-outcome={displayOutcome}>
                      {eyebrowLabel}
                    </span>
                  )}
                  <span className={styles.titleRow}>
                    <AnimatePresence initial={false}>
                      <motion.span
                        key={headLabel}
                        className={styles.title}
                        initial={{ opacity: 0, y: 3 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -3 }}
                        transition={{ duration: 0.18, ease: EASE_OUT }}
                      >
                        {headLabel}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                </span>
                <span className={styles.meta}>{metaLabel}</span>
                <span className={styles.chevron} data-open={panel.expanded} aria-hidden="true">
                  <svg viewBox="0 0 16 16">
                    <path d="M4 6.5L8 10.5l4-4" />
                  </svg>
                </span>
              </button>

              {showMeter && (
                <span className={styles.meter} aria-hidden="true">
                  <span className={styles.meterFill} style={{ width: `${percent}%` }} />
                </span>
              )}
            </div>

            <div id={listId} className={styles.body} aria-hidden={!panel.expanded}>
              <div className={styles.bodyInner}>
                {showSummaryBar && (
                  <div className={styles.summaryBar}>
                    <div className={styles.summaryTop}>
                      <span className={styles.statusTag} data-outcome={displayOutcome}>
                        {outcomeBadgeLabel(displayOutcome)}
                      </span>
                      <span className={styles.breakdown}>{stepBreakdown(plan)}</span>
                    </div>
                    {statusNote && <p className={styles.statusNote}>{statusNote}</p>}
                    {(canApprove || canRetry) && (
                      <div className={styles.summaryActions}>
                        {canApprove && runtimeCtx.pendingApproval && (
                          <>
                            <button
                              type="button"
                              className={`${styles.actionBtn} ${styles.actionPrimary}`}
                              onClick={() =>
                                onApproveToolCall?.(
                                  runtimeCtx.pendingApproval!.messageId,
                                  runtimeCtx.pendingApproval!.toolCallId,
                                )
                              }
                            >
                              Approve {runtimeCtx.pendingApproval.toolName}
                            </button>
                            <button
                              type="button"
                              className={styles.actionBtn}
                              onClick={() =>
                                onDenyToolCall?.(
                                  runtimeCtx.pendingApproval!.messageId,
                                  runtimeCtx.pendingApproval!.toolCallId,
                                )
                              }
                            >
                              Deny
                            </button>
                          </>
                        )}
                        {canRetry && runtimeCtx.retryableMessageId && (
                          <button
                            type="button"
                            className={`${styles.actionBtn} ${styles.actionPrimary}`}
                            onClick={() => onRetry?.(runtimeCtx.retryableMessageId!)}
                          >
                            Retry run
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                <div className={styles.scroller} ref={scrollerRef}>
                  {swarm ? (
                    <SwarmGroups groups={plan.groups} />
                  ) : (
                    <TaskRows tasks={plan.tasks} />
                  )}
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
