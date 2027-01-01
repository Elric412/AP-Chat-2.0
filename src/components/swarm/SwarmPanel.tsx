/**
 * SwarmPanel — focused observability workspace for an in-flight (or rehydrated)
 * swarm run. Rendered as a modal-class drawer: a dimming backdrop focuses
 * attention on the run, the panel slides in from the right (full-screen sheet
 * on mobile), and the rest of the app stays untouched beneath it.
 *
 * Hosts RunControls + a tabbed surface: Graph · Agents · Board · Messages,
 * plus the synthesized final answer.
 */
import { useState, useEffect, useMemo } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { X, GitBranch, Bot, Table2, MessagesSquare, Network, Sparkles, Clock, Activity } from 'lucide-react';
import { useAppStore } from '../../store';
import { backdropTransition, drawerRightMotion, EASE_OUT } from '../../lib/motion';
import { RunControls } from './RunControls';
import { TaskGraphView } from './TaskGraphView';
import { AgentListView } from './AgentCard';
import { BlackboardView } from './BlackboardView';
import { MessageLogView } from './MessageLogView';
import { SwarmD3Graph } from './SwarmD3Graph';
import { AgentActivityDashboard } from './AgentActivityDashboard';
import styles from './SwarmPanel.module.css';

type Tab = 'activity' | 'graph' | 'agents' | 'blackboard' | 'messages';

function useTicker(active: boolean, intervalMs = 500): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setTick((t) => t + 1), intervalMs);
    return () => clearInterval(id);
  }, [active, intervalMs]);
  return tick;
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem.toString().padStart(2, '0')}s`;
}

export function SwarmPanel(): JSX.Element | null {
  const open = useAppStore((s) => s.panelOpen);
  const setOpen = useAppStore((s) => s.setSwarmPanelOpen);
  const status = useAppStore((s) => s.status);
  const graph = useAppStore((s) => s.graph);
  const nodeStatus = useAppStore((s) => s.nodeStatus);
  const agentStatus = useAppStore((s) => s.agentStatus);
  const blackboard = useAppStore((s) => s.blackboard);
  const messages = useAppStore((s) => s.messages);
  const finalAnswer = useAppStore((s) => s.finalAnswer);
  const running = useAppStore((s) => s.running);
  const runStartedAt = useAppStore((s) => s.runStartedAt);
  const agentRuns = useAppStore((s) => s.agentRuns);

  const reduced = Boolean(useReducedMotion());
  const [tab, setTab] = useState<Tab>('activity');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [open, setOpen]);

  useTicker(running && runStartedAt != null, 500);
  const elapsed = runStartedAt ? Date.now() - runStartedAt : 0;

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

  const activeAgentsCount = useMemo(() => {
    if (agentRuns) {
      return agentRuns.runningCount + agentRuns.startingCount + agentRuns.waitingCount;
    }
    const nodes = graph?.nodes ?? [];
    let count = 0;
    for (const n of nodes) {
      const st = (n.assignedAgentId && agentStatus[n.assignedAgentId]) || nodeStatus[n.id] || n.status;
      if (st === 'running' || st === 'thinking' || st === 'calling_tool' || st === 'awaiting_child') {
        count++;
      }
    }
    return count;
  }, [agentRuns, graph, agentStatus, nodeStatus]);

  const progressPct = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;

  const agentCount = agentRuns?.spawnedAgentCount ?? graph?.nodes?.length ?? 0;
  const bbCount = Object.keys(blackboard || {}).length;
  const hasRun = (graph?.nodes.length ?? 0) > 0 || (agentRuns?.spawnedAgentCount ?? 0) > 0;

  const tabs: { id: Tab; label: string; icon: JSX.Element; count?: number }[] = [
    { id: 'activity', label: 'Live Activity', icon: <Activity size={13} />, count: activeAgentsCount || undefined },
    { id: 'graph', label: 'Graph', icon: <GitBranch size={13} />, count: graph?.nodes.length || undefined },
    { id: 'agents', label: 'Agents', icon: <Bot size={13} />, count: agentCount || undefined },
    { id: 'blackboard', label: 'Board', icon: <Table2 size={13} />, count: bbCount || undefined },
    { id: 'messages', label: 'Messages', icon: <MessagesSquare size={13} />, count: messages.length || undefined },
  ];

  return (
    <AnimatePresence>
      {open && (
        <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="Agent swarm">
          <motion.div
            className={styles.backdrop}
            onClick={() => setOpen(false)}
            {...backdropTransition}
          />

          <motion.aside
            className={styles.panel}
            initial={reduced ? { opacity: 0 } : drawerRightMotion.initial}
            animate={reduced ? { opacity: 1, transition: { duration: 0.1 } } : drawerRightMotion.animate}
            exit={reduced ? { opacity: 0, transition: { duration: 0.08 } } : drawerRightMotion.exit}
          >
            <header className={styles.header}>
              <div className={styles.titleGroup}>
                <span className={styles.titleIcon}>
                  <Network size={16} aria-hidden="true" />
                </span>
                <div className={styles.titleText}>
                  <h2 className={styles.title}>Agent Swarm</h2>
                  <span className={styles.subtitle}>Decompose · dispatch · synthesize</span>
                </div>
              </div>
              <div className={styles.titleGroup}>
                {running && runStartedAt != null && (
                  <span className={styles.elapsed} title="Elapsed time">
                    <Clock size={11} aria-hidden="true" />
                    {formatElapsed(elapsed)}
                  </span>
                )}
                <span className={styles.status} data-status={status}>
                  <span className={styles.statusPulse} aria-hidden="true" />
                  {status}
                </span>
                <button className={styles.iconBtn} onClick={() => setOpen(false)} aria-label="Close swarm panel" type="button">
                  <X size={15} />
                </button>
              </div>
            </header>

            {hasRun && (
              <div className={styles.progressStrip} aria-label="Swarm progress">
                <div className={styles.progressBar}>
                  <div
                    className={styles.progressFill}
                    data-running={running || undefined}
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <div className={styles.progressCounts}>
                  <span className={styles.progressChip} data-tone="done">
                    <span className={styles.progressDot} /> {counts.done} done
                  </span>
                  {counts.running > 0 && (
                    <span className={styles.progressChip} data-tone="running">
                      <span className={styles.progressDot} /> {counts.running} running
                    </span>
                  )}
                  {counts.waiting > 0 && (
                    <span className={styles.progressChip} data-tone="pending">
                      <span className={styles.progressDot} /> {counts.waiting} waiting
                    </span>
                  )}
                  {counts.pending > 0 && (
                    <span className={styles.progressChip} data-tone="pending">
                      <span className={styles.progressDot} /> {counts.pending} planned
                    </span>
                  )}
                  {counts.failed > 0 && (
                    <span className={styles.progressChip} data-tone="failed">
                      <span className={styles.progressDot} /> {counts.failed} failed
                    </span>
                  )}
                  <span className={styles.progressPct}>{progressPct}%</span>
                </div>
              </div>
            )}

            <RunControls />

            <nav className={styles.tabs} role="tablist" aria-label="Swarm views">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  className={styles.tab}
                  data-active={tab === t.id}
                  role="tab"
                  aria-selected={tab === t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                >
                  {t.icon}
                  {t.label}
                  {t.count != null && <span className={styles.tabCount}>{t.count}</span>}
                  {tab === t.id && (
                    <motion.span
                      layoutId={reduced ? undefined : 'swarm-tab-underline'}
                      transition={{ duration: reduced ? 0.01 : 0.22, ease: EASE_OUT }}
                      className={styles.tabUnderline}
                    />
                  )}
                </button>
              ))}
            </nav>

            <div className={styles.scroll}>
              {tab === 'activity' && <AgentActivityDashboard />}
              {tab === 'graph' && (!hasRun ? <WelcomeState onExploreActivity={() => setTab('activity')} /> : <TaskGraphView />)}
              {tab === 'agents' && <AgentListView />}
              {tab === 'blackboard' && <BlackboardView />}
              {tab === 'messages' && <MessageLogView />}
            </div>

            {finalAnswer && (
              <section className={styles.finalSection}>
                <h3 className={styles.sectionTitle}>
                  <Sparkles size={13} /> Final answer
                </h3>
                <div className={styles.finalAnswer}>{finalAnswer}</div>
              </section>
            )}
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
}

const HINTS = [
  'Describe a complex, multi-part task in the box above.',
  'The swarm decomposes it into a dependency graph of sub-tasks.',
  'Specialist agents run in parallel, calling tools when enabled, then synthesize one answer.',
];

function WelcomeState({ onExploreActivity }: { onExploreActivity?: () => void }): JSX.Element {
  return (
    <div className={styles.welcome}>
      <div className="w-full mb-3">
        <SwarmD3Graph />
      </div>
      <span className={styles.welcomeIcon}>
        <Network size={22} aria-hidden="true" />
      </span>
      <h3 className={styles.welcomeTitle}>Run your first swarm</h3>
      <p className={styles.welcomeBody}>
        Hand off a task too big for a single prompt — the swarm plans it, splits it, and runs it across agents.
      </p>
      {onExploreActivity && (
        <button
          type="button"
          onClick={onExploreActivity}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--color-surface-2)] text-[var(--color-text-1)] border border-[var(--color-border-1)] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--color-surface-3)] transition-[background-color,transform] duration-[160ms] [transition-timing-function:cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] active:duration-[90ms] motion-reduce:transform-none my-2"
        >
          <Activity size={13} className="text-[var(--color-info-text)]" />
          <span>Explore Live Activity Indicators</span>
        </button>
      )}
      <ol className={styles.welcomeHints}>
        {HINTS.map((hint, i) => (
          <li key={hint} className={styles.welcomeHint}>
            <span className={styles.welcomeHintNum}>{i + 1}</span>
            <span>{hint}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
